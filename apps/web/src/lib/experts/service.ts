// The Experts store's rules: who may ask which expert. Every account gets a
// few free asks a day; past those an ask is spent from a prepaid ask pack
// (CoinPay checkout), and with none left the answer is a 402 that offers the
// packs. A paid plan or a trial still running covers its experts without
// spending either. Also here: CoinPay checkout and its webhook.
// Pure over its deps (store, checkout, clock) so tests run it on bun:sqlite.

import { expertsConfig, expertPriceUsd, type AskPack, type ExpertsConfig } from "./config";
import type { ExpertManifest } from "./manifest";
import type { ExpertsStore, Subscription, Trial } from "./store";

export type CheckoutOpener = (o: {
  amount: number;
  description: string;
  customerEmail: string;
  accountId: string;
  metadata: Record<string, unknown>;
  successUrl: string;
  cancelUrl: string;
}) => Promise<{ id: string; url: string }>;

export type PaidEvent = {
  paid: boolean;
  checkoutSessionId: string | null;
  accountId: string | null;
  amountUsd: number;
  metadata: Record<string, unknown>;
};

/** Who is asking: the signed-in c0mpute account. Bound by CoinPay sub, never by email. */
export type Asker = { id: string; coinpay_sub: string | null };

export type AccessState =
  /** Inside the free trial. */
  | "trial"
  /** A paid plan covers this expert. */
  | "subscribed"
  /** Has CoinPay, never started the trial: the first question starts it. */
  | "trial_available"
  /** No plan or trial, and some of today's free asks are left. */
  | "free"
  /** Today's free asks are used; the next ask comes off the account's ask pack. */
  | "pack"
  /** No free asks left today and no pack asks: buy a pack or wait for tomorrow. */
  | "out_of_asks";

/** What paid for an ask the gate let through. */
export type PaidBy = "plan" | "trial" | "free" | "pack";

/** Free asks and pack asks an account has right now. */
export type Asks = { free_per_day: number; free_used: number; free_left: number; resets_at: string; pack_asks: number };

/** A gate pass: the access it was let in on, what paid, and how to give the ask back if no answer comes. */
export type GatePass = Access & { paid_by: PaidBy; refund: () => Promise<void> };

export type Access = {
  allowed: boolean;
  state: AccessState;
  trial: { started_at: string; ends_at: string; days_left: number } | null;
  /** The plan that covers this expert ("all" or the slug), and until when. */
  plan: { plan: string; paid_until: string } | null;
};

export const BUNDLE = "all";

export class ExpertsError extends Error {
  constructor(
    message: string,
    public status: number,
    public code: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

const DAY = 86_400_000;

export type ExpertsDeps = {
  store: ExpertsStore;
  catalog: () => ExpertManifest[];
  checkout?: CheckoutOpener;
  site?: string;
  now?: () => Date;
  config?: () => ExpertsConfig;
  log?: (m: string) => void;
};

export function createExpertsService(deps: ExpertsDeps) {
  const now = deps.now ?? (() => new Date());
  const cfg = deps.config ?? (() => expertsConfig());
  const log = deps.log ?? ((m: string) => console.log(`[experts] ${m}`));
  const site = (deps.site ?? "https://c0mpute.com").replace(/\/$/, "");
  const { store } = deps;

  const trialView = (t: Trial | null, at: Date) =>
    t ? { started_at: t.started_at, ends_at: t.ends_at, days_left: Math.max(0, Math.ceil((Date.parse(t.ends_at) - at.getTime()) / DAY)) } : null;

  const covering = (subs: Subscription[], slug: string, at: Date) =>
    subs
      .filter((s) => (s.plan === BUNDLE || s.plan === slug) && Date.parse(s.paid_until) > at.getTime())
      .sort((a, b) => Date.parse(b.paid_until) - Date.parse(a.paid_until))[0] ?? null;

  /** Plan ids a checkout may buy: "all" or an expert's slug. */
  const planPrice = (plan: string): { amount: number; label: string } | null => {
    const c = cfg();
    if (plan === BUNDLE) return { amount: c.bundlePriceUsd, label: "all experts" };
    const m = deps.catalog().find((x) => x.slug === plan);
    return m ? { amount: expertPriceUsd(m.pricing.monthly_usd, c), label: m.name } : null;
  };

  /** Usage rows are keyed by the CoinPay sub when there is one (as before packs), else the account id. */
  const usageKey = (user: Asker) => user.coinpay_sub ?? user.id;

  const packById = (id: string): AskPack | null => cfg().packs.find((p) => p.id === id) ?? null;

  const service = {
    planPrice,

    /** This account's free asks today and pack asks. The free count resets at 00:00 UTC. */
    async asks(user: Asker): Promise<Asks> {
      const at = now();
      const per = Math.max(0, cfg().freeAsksPerDay);
      const [used, pack] = await Promise.all([store.freeUsed(user.id, at), store.askBalance(user.id)]);
      const resets = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1));
      return { free_per_day: per, free_used: Math.min(used, per), free_left: Math.max(0, per - used), resets_at: resets.toISOString(), pack_asks: pack };
    },

    async access(user: Asker, slug: string): Promise<Access> {
      const at = now();
      let t: Access["trial"] = null;
      if (user.coinpay_sub) {
        const [trial, subs] = await Promise.all([store.trial(user.coinpay_sub), store.subscriptions(user.coinpay_sub)]);
        t = trialView(trial, at);
        const p = covering(subs, slug, at);
        if (p) return { allowed: true, state: "subscribed", trial: t, plan: { plan: p.plan, paid_until: p.paid_until } };
        if (trial && Date.parse(trial.ends_at) > at.getTime()) return { allowed: true, state: "trial", trial: t, plan: null };
        if (!trial && cfg().trialDays > 0) return { allowed: false, state: "trial_available", trial: null, plan: null };
      }
      const a = await service.asks(user);
      if (a.free_left > 0) return { allowed: true, state: "free", trial: t, plan: null };
      if (a.pack_asks > 0) return { allowed: true, state: "pack", trial: t, plan: null };
      return { allowed: false, state: "out_of_asks", trial: t, plan: null };
    },

    /** Start this account's one free trial (idempotent: a second call returns the same trial). */
    async startTrial(user: Asker): Promise<{ trial: NonNullable<Access["trial"]>; created: boolean }> {
      if (cfg().trialDays <= 0)
        throw new ExpertsError(`There is no trial to start: every account gets ${cfg().freeAsksPerDay} free asks a day, and ask packs after that.`, 410, "no_trial", { packs: cfg().packs });
      if (!user.coinpay_sub) throw new ExpertsError("Connect CoinPay to start the free trial: one trial per CoinPay account.", 403, "coinpay_required", { connect: `${site}/api/auth/coinpay/login?link=1&next=/experts` });
      const at = now();
      const r = await store.startTrial(user.coinpay_sub, user.id, cfg().trialDays, at);
      if (r.created) log(`trial started for ${user.id} (${cfg().trialDays} days)`);
      return { trial: trialView(r.trial, at)!, created: r.created };
    },

    /**
     * The gate every question passes. A plan or a running trial covers the ask;
     * otherwise it takes one of today's free asks, then one pack ask, and with
     * neither left throws a 402 ExpertsError that lists the packs. The pass
     * says what paid and carries `refund`, which the caller runs when no
     * answer came back, so an ask the network could not serve costs nothing.
     */
    async gate(user: Asker, m: ExpertManifest): Promise<GatePass> {
      const at = now();
      let a = await service.access(user, m.slug);
      if (a.state === "trial_available") {
        await service.startTrial(user);
        a = await service.access(user, m.slug);
      }
      const count = () => store.countAsk(usageKey(user), m.slug, at).catch(() => {});
      if (a.state === "subscribed" || a.state === "trial") {
        count();
        return { ...a, paid_by: a.state === "subscribed" ? "plan" : "trial", refund: async () => {} };
      }
      // access() only read the counters: the take is what decides, so two
      // questions at once cannot both spend the last ask.
      if (await store.takeFree(user.id, at, cfg().freeAsksPerDay)) {
        count();
        return { ...a, allowed: true, state: "free", paid_by: "free", refund: () => store.returnFree(user.id, at) };
      }
      if (await store.takeAsk(user.id, at)) {
        count();
        return { ...a, allowed: true, state: "pack", paid_by: "pack", refund: () => store.returnAsk(user.id, at) };
      }
      const asks = await service.asks(user);
      const c = cfg();
      const cheapest = c.packs[0];
      throw new ExpertsError(
        `You have used today's ${c.freeAsksPerDay} free asks and have no pack asks left. Buy an ask pack to keep asking (${cheapest.asks} asks for $${cheapest.price_usd}; they never expire), or come back after ${asks.resets_at.slice(11, 16)} UTC for ${c.freeAsksPerDay} more.`,
        402,
        "out_of_asks",
        // `subscribe` repeats `buy`: the CLI before ask packs prints that key as the link to follow.
        { buy: `${site}/experts/${m.slug}#packs`, subscribe: `${site}/experts/${m.slug}#packs`, packs: c.packs, free_per_day: c.freeAsksPerDay, resets_at: asks.resets_at },
      );
    },

    /** Free asks taken today across every account (the house pays inference for the first freeHouseAsksPerDay). */
    freeAsksToday: (): Promise<number> => store.freeTotal(now()),

    /**
     * Spend one pack ask without trying the free asks first: for a free ask the
     * network refused because the person's free daily allowance (shared with
     * chat) was already used. Null when the account has no pack asks.
     */
    async takePack(user: Asker): Promise<GatePass | null> {
      const at = now();
      if (!(await store.takeAsk(user.id, at))) return null;
      return { allowed: true, state: "pack", trial: null, plan: null, paid_by: "pack", refund: () => store.returnAsk(user.id, at) };
    },

    /** The account's whole Experts picture (account page, /api/v1/experts/me, CLI). */
    async status(user: Asker) {
      const c = cfg();
      const at = now();
      const base = {
        coinpay: !!user.coinpay_sub,
        prices: { per_expert_usd: Object.fromEntries(deps.catalog().map((m) => [m.slug, expertPriceUsd(m.pricing.monthly_usd, c)])), all_usd: c.bundlePriceUsd, period_days: c.periodDays, trial_days: c.trialDays },
        asks: await service.asks(user),
        packs: c.packs,
      };
      const experts = await Promise.all(deps.catalog().map(async (m) => ({ slug: m.slug, ...(await service.access(user, m.slug)) })));
      if (!user.coinpay_sub)
        return { ...base, trial: null, trial_available: false, subscriptions: [], usage: await store.usage(user.id), experts: experts.map((e) => ({ slug: e.slug, state: e.state, allowed: e.allowed })) };
      const [trial, subs, usage] = await Promise.all([store.trial(user.coinpay_sub), store.subscriptions(user.coinpay_sub), store.usage(user.coinpay_sub)]);
      return {
        ...base,
        trial: trialView(trial, at),
        trial_available: !trial && c.trialDays > 0,
        subscriptions: subs.map((s) => ({ plan: s.plan, paid_until: s.paid_until, active: Date.parse(s.paid_until) > at.getTime() })),
        usage,
        experts: experts.map((e) => ({ slug: e.slug, state: e.state, allowed: e.allowed })),
      };
    },

    /** Open a CoinPay checkout for one period of `plan` ("all" or a slug). */
    async checkout(user: Asker, plan: string, email: string): Promise<{ url: string; checkout_id: string; amount_usd: number; plan: string }> {
      if (!user.coinpay_sub) throw new ExpertsError("Connect CoinPay first: subscriptions are bound to your CoinPay account.", 403, "coinpay_required");
      const price = planPrice(plan);
      if (!price) throw new ExpertsError(`unknown plan "${plan}": use "all" or an expert slug`, 400, "bad_plan");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new ExpertsError("a receipt email is required for CoinPay checkout", 400, "email_required");
      if (!deps.checkout) throw new ExpertsError("checkout is not configured on this server", 503, "checkout_unavailable");
      const c = cfg();
      const at = now();
      const row = await store.createCheckout({ coinpay_sub: user.coinpay_sub, user_id: user.id, plan, amount_usd: price.amount, period_days: c.periodDays }, at);
      const back = plan === BUNDLE ? `${site}/experts` : `${site}/experts/${plan}`;
      const s = await deps.checkout({
        amount: price.amount,
        description: `c0mpute Experts: ${price.label}, ${c.periodDays} days`,
        customerEmail: email,
        accountId: user.coinpay_sub,
        metadata: { kind: "experts_subscription", checkout_id: row.id, plan, period_days: c.periodDays },
        successUrl: `${back}?paid=1`,
        cancelUrl: back,
      });
      await store.setCheckoutSession(row.id, s.id);
      log(`checkout ${row.id} opened: ${plan} $${price.amount}`);
      return { url: s.url, checkout_id: row.id, amount_usd: price.amount, plan };
    },

    /**
     * Open a CoinPay checkout for one ask pack. Any signed-in account may buy:
     * the asks are bound to the c0mpute account id, and the email is only where
     * CoinPay sends the receipt.
     */
    async packCheckout(user: Asker, packId: string, email: string, back = "/experts"): Promise<{ url: string; checkout_id: string; amount_usd: number; pack: string; asks: number }> {
      const pack = packById(packId);
      if (!pack) throw new ExpertsError(`unknown pack "${packId}": use one of ${cfg().packs.map((p) => p.id).join(", ")}`, 400, "bad_pack", { packs: cfg().packs });
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) throw new ExpertsError("a receipt email is required for CoinPay checkout", 400, "email_required");
      if (!deps.checkout) throw new ExpertsError("checkout is not configured on this server", 503, "checkout_unavailable");
      const at = now();
      const row = await store.createPackCheckout({ user_id: user.id, pack: pack.id, asks: pack.asks, amount_usd: pack.price_usd }, at);
      const path = /^\/experts(\/[a-z0-9-]{1,48})?$/.test(back) ? back : "/experts";
      const s = await deps.checkout({
        amount: pack.price_usd,
        description: `c0mpute Experts: ${pack.asks} asks`,
        customerEmail: email,
        accountId: user.coinpay_sub ?? user.id,
        metadata: { kind: "experts_ask_pack", checkout_id: row.id, pack: pack.id, asks: pack.asks },
        successUrl: `${site}${path}?paid=1`,
        cancelUrl: `${site}${path}`,
      });
      await store.setPackCheckoutSession(row.id, s.id);
      log(`pack checkout ${row.id} opened: ${pack.asks} asks $${pack.price_usd}`);
      return { url: s.url, checkout_id: row.id, amount_usd: pack.price_usd, pack: pack.id, asks: pack.asks };
    },

    /** A paid ask pack: credit the asks the checkout was opened for, once. */
    async onPackPaid(e: PaidEvent): Promise<{ handled: boolean; action: string }> {
      if (!e.paid) return { handled: true, action: "ignored: not a payment" };
      const id = typeof e.metadata.checkout_id === "string" ? e.metadata.checkout_id : "";
      let row = id ? await store.packCheckout(id) : null;
      if (!row && e.checkoutSessionId) row = await store.packCheckoutBySession(e.checkoutSessionId);
      if (!row) return { handled: true, action: "ignored: unknown checkout" };
      if (row.paid_at) return { handled: true, action: "already settled" };
      if (e.amountUsd > 0 && e.amountUsd < row.amount_usd - 0.5) {
        log(`pack checkout ${row.id} underpaid: $${e.amountUsd} of $${row.amount_usd}; no asks added`);
        return { handled: true, action: "held: underpaid" };
      }
      const at = now();
      if (!(await store.markPackPaid(row.id, at))) return { handled: true, action: "already settled" };
      // The asks come from the row written at checkout, never from the webhook's metadata.
      const balance = await store.addAsks(row.user_id, row.asks, at);
      log(`pack checkout ${row.id} paid: +${row.asks} asks for ${row.user_id} (now ${balance})`);
      return { handled: true, action: `added ${row.asks} asks (balance ${balance})` };
    },

    /** A verified CoinPay webhook. Ignores anything that is not an Experts payment. */
    async onPaid(e: PaidEvent): Promise<{ handled: boolean; action: string }> {
      if (e.metadata.kind === "experts_ask_pack") return service.onPackPaid(e);
      if (e.metadata.kind !== "experts_subscription") return { handled: false, action: "not an experts payment" };
      if (!e.paid) return { handled: true, action: "ignored: not a payment" };
      const id = typeof e.metadata.checkout_id === "string" ? e.metadata.checkout_id : "";
      let row = id ? await store.checkout(id) : null;
      if (!row && e.checkoutSessionId) row = await store.checkoutBySession(e.checkoutSessionId);
      if (!row) return { handled: true, action: "ignored: unknown checkout" };
      if (row.paid_at) return { handled: true, action: "already settled" };
      if (e.amountUsd > 0 && e.amountUsd < row.amount_usd - 0.5) {
        log(`checkout ${row.id} underpaid: $${e.amountUsd} of $${row.amount_usd}; not extended`);
        return { handled: true, action: "held: underpaid" };
      }
      const at = now();
      if (!(await store.markPaid(row.id, at))) return { handled: true, action: "already settled" };
      const s = await store.extend(row.coinpay_sub, row.plan, row.user_id, row.period_days, at);
      log(`checkout ${row.id} paid: ${row.plan} until ${s.paid_until}`);
      return { handled: true, action: `extended ${row.plan} until ${s.paid_until}` };
    },
  };
  return service;
}

export type ExpertsService = ReturnType<typeof createExpertsService>;
