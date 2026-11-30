// Doofbox orders (DIP 0043): quote → CoinPay checkout → paid → sourcing →
// building → deployed (hosted by us) or shipped, with the node linked to the
// buyer's c0mpute account so it earns to them. Everything outside (database,
// CoinPay, the account's enrollment tokens, the clock) comes in as deps so the
// tests run without a network.

import { randomBytes } from "node:crypto";
import { bestForBudget, ConfigError, GOALS, type Goal, MAX_ORDER_USD, quote, readConfig, type Quote } from "./catalog";
import { ORDER_STATUSES, type DoofboxStore, type Order, type OrderStatus } from "./store";

export type CheckoutOpener = (o: {
  amount: number;
  description: string;
  customerEmail: string;
  accountId: string;
  metadata: Record<string, unknown>;
  successUrl: string;
  cancelUrl: string;
}) => Promise<{ id: string; url: string }>;

export type PaidEvent = { paid: boolean; checkoutSessionId: string | null; accountId: string | null; amountUsd: number; metadata: Record<string, unknown> };

export type Buyer = { id: string; coinpay_sub: string | null };

export class DoofboxError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type DoofboxDeps = {
  store: DoofboxStore;
  checkout?: CheckoutOpener;
  /** A one-use enrollment token (c0e_…) that links a node to this account: `c0mpute node link --token`. */
  mintLinkToken?: (userId: string, orderId: string) => Promise<string>;
  siteUrl: string;
  now?: () => Date;
  log?: (msg: string) => void;
};

/** Where an order may go next (admin moves). */
const NEXT: Record<OrderStatus, OrderStatus[]> = {
  awaiting_payment: ["paid", "cancelled"],
  paid: ["sourcing", "refunded"],
  sourcing: ["building", "paid", "refunded"],
  building: ["deployed", "shipped", "sourcing", "refunded"],
  deployed: ["shipped", "building"],
  shipped: ["deployed"],
  cancelled: [],
  refunded: [],
};
/** Unpaid orders one account may hold open at once. */
const MAX_OPEN = 3;
const EMAIL = /^[^\s@<>]{1,64}@[^\s@<>]{1,190}\.[a-z]{2,24}$/i;
const NODE_ID = /^[1-9A-HJ-NP-Za-km-z]{20,64}$/;

const clean = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max) : "");

/** What the buyer sees: no CoinPay subject. */
export const publicOrder = (o: Order) => {
  const { coinpay_sub: _c, ...rest } = o;
  return { ...rest, status_url: `/doofbox/orders/${o.id}` };
};

export function createDoofboxService(deps: DoofboxDeps) {
  const { store } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((m: string) => console.log(`[doofbox] ${m}`));
  const iso = () => now().toISOString();

  const mustOwn = async (user: Buyer, id: string) => {
    const o = await store.get(clean(id, 40));
    if (!o || o.user_id !== user.id) throw new DoofboxError(404, "not_found", "no such order");
    return o;
  };

  const openCheckout = async (o: Order) => {
    if (!deps.checkout) throw new DoofboxError(503, "checkout_unavailable", "payments are not configured on this server");
    const s = await deps.checkout({
      amount: o.price_usd,
      description: `Doofbox ${o.id}: ${o.quote.summary}${o.delivery === "ship" ? " (shipped to you)" : " (hosted by c0mpute)"}`,
      customerEmail: o.contact_email,
      accountId: o.id,
      metadata: { kind: "doofbox_order", order_id: o.id },
      successUrl: `${deps.siteUrl}/doofbox/orders/${o.id}?paid=1`,
      cancelUrl: `${deps.siteUrl}/doofbox/orders/${o.id}`,
    });
    await store.update(o.id, { checkout_session_id: s.id, updated_at: iso() });
    return s;
  };

  const svc = {
    /** Price a config. Public, no account. */
    quote(body: unknown): Quote {
      try {
        return quote(readConfig(body));
      } catch (e) {
        if (e instanceof ConfigError) throw new DoofboxError(400, "bad_config", e.message);
        throw e;
      }
    },

    /** The best build for a budget and goal, with a cheaper and a bigger one. Public. */
    suggest(body: unknown) {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const budget = Number(b.budget_usd);
      if (!Number.isFinite(budget) || budget < 100 || budget > MAX_ORDER_USD) throw new DoofboxError(400, "bad_budget", `budget_usd: 100 to ${MAX_ORDER_USD}`);
      const goal = (GOALS as string[]).includes(String(b.goal)) ? (b.goal as Goal) : "inference";
      const delivery = b.delivery === "ship" ? "ship" : "hosted";
      const r = bestForBudget(budget, goal, delivery);
      if (!r.best) throw new DoofboxError(404, "nothing_fits", `nothing in the catalog fits $${budget}: the smallest box starts higher`, { bigger: r.bigger });
      return { budget_usd: budget, goal, delivery, ...r };
    },

    /** Place an order: priced on the server, then a CoinPay checkout for the total. */
    async create(user: Buyer, body: unknown) {
      if (!user.coinpay_sub) throw new DoofboxError(402, "no_account", "a Doofbox is linked to your c0mpute account so it earns to you: sign in with CoinPay first", { sign_in_url: `${deps.siteUrl}/signin?next=/doofbox` });
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      const q = svc.quote(b);
      const email = clean(b.contact_email, 254);
      if (!EMAIL.test(email)) throw new DoofboxError(400, "bad_email", "contact_email: where we send build updates and the CoinPay receipt");
      const shipTo = clean(b.ship_to, 600);
      if (q.config.delivery === "ship" && shipTo.length < 15) throw new DoofboxError(400, "bad_address", "ship_to: a full shipping address (continental US)");
      const open = (await store.forUser(user.id)).filter((o) => o.status === "awaiting_payment");
      if (open.length >= MAX_OPEN) throw new DoofboxError(429, "too_many_open", `you have ${open.length} unpaid orders: pay or cancel one first`);
      const t = iso();
      const order = await store.insert({
        id: `dbx_${randomBytes(9).toString("base64url")}`,
        user_id: user.id,
        coinpay_sub: user.coinpay_sub,
        status: "awaiting_payment",
        delivery: q.config.delivery,
        quote: q,
        price_usd: q.total_usd,
        cost_usd: q.cost_usd,
        contact_email: email,
        ship_to: q.config.delivery === "ship" ? shipTo : null,
        notes: clean(b.notes, 2000) || null,
        checkout_session_id: null,
        paid_usd: 0,
        paid_at: null,
        node_id: null,
        tracking: null,
        admin_note: null,
        history: [{ at: t, status: "awaiting_payment", note: null }],
        created_at: t,
        updated_at: t,
      });
      log(`order ${order.id}: ${q.summary}, $${q.total_usd}`);
      let checkout_url: string | null = null;
      try {
        checkout_url = (await openCheckout(order)).url;
      } catch (e) {
        // The order stands; the buyer can open the checkout again from its page.
        console.error("doofbox: checkout failed", e);
      }
      return { order: publicOrder((await store.get(order.id))!), checkout_url };
    },

    /** Open (again) the CoinPay checkout of an unpaid order. */
    async pay(user: Buyer, id: string) {
      const o = await mustOwn(user, id);
      if (o.status !== "awaiting_payment") throw new DoofboxError(409, "not_payable", `this order is ${o.status.replace("_", " ")}`);
      return { checkout_url: (await openCheckout(o)).url };
    },

    async list(user: Buyer) {
      return (await store.forUser(user.id)).map(publicOrder);
    },

    async get(user: Buyer, id: string, admin = false) {
      const o = await store.get(clean(id, 40));
      if (!o || (o.user_id !== user.id && !admin)) throw new DoofboxError(404, "not_found", "no such order");
      return admin ? o : publicOrder(o);
    },

    /** The buyer cancels an unpaid order. Paid ones are refunded by a person (write to us). */
    async cancel(user: Buyer, id: string) {
      const o = await mustOwn(user, id);
      if (o.status !== "awaiting_payment") throw new DoofboxError(409, "not_cancellable", "paid orders are refunded by a person: reply to your order email and we refund in full until the parts are bought");
      return publicOrder((await move(o, "cancelled", "cancelled by the buyer"))!);
    },

    /** A verified CoinPay webhook. Returns handled: false for anything not ours. */
    async onPaid(e: PaidEvent): Promise<{ handled: boolean; action: string; order?: string }> {
      if (e.metadata.kind !== "doofbox_order") return { handled: false, action: "not a doofbox payment" };
      if (!e.paid) return { handled: true, action: "ignored: not a payment" };
      const id = (typeof e.metadata.order_id === "string" && e.metadata.order_id) || e.accountId || "";
      let o = id ? await store.get(id) : null;
      if (!o && e.checkoutSessionId) o = await store.byCheckoutSession(e.checkoutSessionId);
      if (!o) return { handled: true, action: "ignored: unknown order" };
      if (o.paid_at) return { handled: true, action: "already settled", order: o.id };
      const short = e.amountUsd > 0 && e.amountUsd < o.price_usd - 0.5;
      const t = iso();
      await store.update(o.id, {
        paid_at: t,
        paid_usd: e.amountUsd || o.price_usd,
        checkout_session_id: e.checkoutSessionId ?? o.checkout_session_id,
        admin_note: short ? `paid $${e.amountUsd}, less than $${o.price_usd}: a person will look` : o.admin_note,
      });
      o = (await store.get(o.id))!;
      if (o.status === "awaiting_payment" || o.status === "cancelled") o = (await move(o, "paid", short ? "underpaid: held for a person" : "payment confirmed"))!;
      log(`order ${o.id} paid $${o.paid_usd}${short ? " (short)" : ""}`);
      return { handled: true, action: short ? "held: underpaid" : "paid", order: o.id };
    },

    /** Every order, newest first (admin). */
    adminList: (status?: string) => store.all({ status: (ORDER_STATUSES as readonly string[]).includes(String(status)) ? (status as OrderStatus) : undefined }),

    /**
     * Admin moves: {status?, note?, node_id?, tracking?, admin_note?, mint_link?: true}.
     * mint_link returns a one-use c0e_ token (7 days) for `c0mpute node link --token` on the box,
     * so the node is the buyer's from its first job. It is shown once and never stored.
     */
    async admin(id: string, body: unknown) {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      let o = await store.get(clean(id, 40));
      if (!o) throw new DoofboxError(404, "not_found", "no such order");
      const patch: Parameters<DoofboxStore["update"]>[1] = {};
      if (b.node_id !== undefined) {
        const n = clean(b.node_id, 64);
        if (n && !NODE_ID.test(n)) throw new DoofboxError(400, "bad_node", "node_id: the node's peer id (12D3KooW…)");
        patch.node_id = n || null;
      }
      if (b.tracking !== undefined) patch.tracking = clean(b.tracking, 200) || null;
      if (b.admin_note !== undefined) patch.admin_note = clean(b.admin_note, 2000) || null;
      if (Object.keys(patch).length) o = (await store.update(o.id, { ...patch, updated_at: iso() }))!;
      if (b.status !== undefined && b.status !== o.status) {
        const to = String(b.status) as OrderStatus;
        if (!NEXT[o.status]?.includes(to)) throw new DoofboxError(409, "bad_move", `${o.status} → ${to} is not allowed (next: ${NEXT[o.status].join(", ") || "none"})`);
        if (to === "deployed" && !o.node_id) throw new DoofboxError(409, "no_node", "set node_id (the linked node) before marking it deployed");
        if (to === "shipped" && o.delivery === "ship" && !o.tracking) throw new DoofboxError(409, "no_tracking", "set tracking before marking it shipped");
        o = (await move(o, to, clean(b.note, 500) || null))!;
      }
      let link_token: string | null = null;
      if (b.mint_link === true) {
        if (!deps.mintLinkToken) throw new DoofboxError(503, "no_tokens", "enrollment tokens are not available on this server");
        if (!["paid", "sourcing", "building", "deployed", "shipped"].includes(o.status)) throw new DoofboxError(409, "not_paid", "mint a link token only for a paid order");
        link_token = await deps.mintLinkToken(o.user_id, o.id);
      }
      return { order: o, ...(link_token ? { link_token, link_command: `c0mpute node link --token ${link_token} --label doofbox-${o.id.slice(4, 10)} --tags doofbox` } : {}) };
    },
  };

  async function move(o: Order, to: OrderStatus, note: string | null) {
    const t = iso();
    return store.update(o.id, { status: to, history: [...o.history, { at: t, status: to, note }], updated_at: t });
  }

  return svc;
}

export type DoofboxService = ReturnType<typeof createDoofboxService>;
