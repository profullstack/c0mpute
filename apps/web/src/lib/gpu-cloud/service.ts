// Rent-a-GPU on cloud providers (moved here from r4ck.dev, 2026-12-02).
//
// c0mpute rents a GPU box on its own provider account (Vast.ai, Thunder
// Compute) and sells it by the hour from the buyer's c0mpute balance. The
// buyer SSHes in with their own key.
//
// Money, in this order (the house spend model: a customer's payment clears
// before the house buys capacity for it):
//   1. Renting checks the balance covers the first hour and that the house
//      daily cap has room (a dry run); nothing is charged yet.
//   2. The box boots on the provider. Nothing is charged while it boots, and a
//      box that never comes up (BOOT_TIMEOUT_MS) is deleted at no charge.
//   3. When it answers, hour 1 is charged (one idempotent Infernet usage
//      charge, kind rent.gpu), then that hour's provider cost is reserved under
//      the house spend guard against the cleared charge.
//   4. While it runs, the next hour is charged RENEW_LEAD_MS before the paid
//      hour ends, the same way. A charge or a guard refusal ends the box at
//      the end of the hour already paid. The renter's cap (max_hours) does too.
//   5. Stopping deletes the box at once; the rest of the paid hour is not refunded.
// The house's only unpaid exposure is the boot minutes, capped by
// MAX_COST_PER_HOUR and BOOT_TIMEOUT_MS.

import { randomBytes } from "node:crypto";
import type { HouseSpend } from "../billing/house-spend";
import { validSshKey, type Buyer, type Charger } from "../rentals/service";
import { buildDesk, type Desk, type DeskOffer } from "./desk";
import { DEFAULT_IMAGE, IMAGE_INFO, IMAGES, isImage, type GpuOffer, type GpuProvider, type OfferQuery } from "./providers";
import { LIVE, type GpuRental, type GpuRentalsStore } from "./store";

export const HOUR_MS = 3_600_000;
export const MAX_HOURS = 720;
export const MAX_LIVE_PER_USER = 2;
export const BOOT_TIMEOUT_MS = 15 * 60_000;
/** How long a provider may take to answer create() before the rental is given up on. */
export const CREATE_TIMEOUT_MS = 5 * 60_000;
/** How often boxes no rental owns are looked for. */
export const SWEEP_EVERY_MS = 10 * 60_000;
/** The next hour is charged this long before the paid one ends. */
export const RENEW_LEAD_MS = 5 * 60_000;
export const DEFAULT_MARGIN = 0.25;
/** The most the house pays a provider per hour for one rental (exposure while it boots). */
export const DEFAULT_MAX_COST_PER_HOUR = 2;
/** Never rent on a house account holding less than this... */
export const HOUSE_FLOOR_USD = 5;
/** ...or less than this many hours of every live rental. */
export const HOUSE_RUNWAY_HOURS = 6;
export const KIND = "rent.gpu";

export const RENTAL_ID = /^gpu_[A-Za-z0-9_-]{6,34}$/;

export class GpuRentalError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** The hourly price for a provider cost: cost x (1 + margin), rounded up to the cent. */
export function priceFor(cost: number, margin: number): number {
  const raw = Math.round(cost * (1 + Math.max(0, margin)) * 1e6) / 1e6;
  return Math.ceil(Math.round(raw * 1e4) / 100) / 100;
}

const r6 = (n: number) => Math.round(n * 1e6) / 1e6;

export type OfferView = Omit<GpuOffer, "cost_usd_per_hour"> & { provider_label: string; price_usd_per_hour: number; rentable: boolean };

export type GpuDeps = {
  store: GpuRentalsStore;
  providers: GpuProvider[];
  charge: Charger;
  /** The buyer's balance in USD, or null when unknown. */
  balance: (subject: string) => Promise<number | null>;
  /** The house spend guard (lib/billing/house-spend.ts). */
  house: Pick<HouseSpend, "authorize" | "settle">;
  margin?: () => number;
  maxCostPerHour?: () => number;
  topUpUrl: string;
  now?: () => Date;
  log?: (line: string) => void;
};

/** Offer filters from a query string or JSON body. */
export function parseOfferQuery(q: Record<string, unknown>, maxCost: number, margin: number): OfferQuery & { max_price: number } {
  const int = (v: unknown, d: number, lo: number, hi: number) => {
    const x = Number.parseInt(String(v ?? d), 10);
    return Number.isFinite(x) ? Math.min(Math.max(lo, x), hi) : d;
  };
  const maxPriceIn = Number(q.max_usd_per_hour ?? q.max_price ?? Number.NaN);
  const ceiling = priceFor(maxCost, margin);
  const max_price = Number.isFinite(maxPriceIn) && maxPriceIn > 0 ? Math.min(maxPriceIn, ceiling) : ceiling;
  return {
    gpu: q.gpu ? String(q.gpu).slice(0, 40) : null,
    num_gpus: int(q.num_gpus ?? q.gpus, 1, 1, 8),
    min_gpu_ram_gb: Math.max(0, Number(q.min_gpu_ram_gb ?? 0) || 0),
    disk_gb: int(q.disk_gb, 40, 10, 500),
    max_cost_usd_per_hour: Math.min(maxCost, max_price / (1 + Math.max(0, margin))),
    limit: int(q.limit, 20, 1, 64),
    max_price,
  };
}

export function view(r: GpuRental) {
  const live = r.status === "running" && r.ssh_host && r.ssh_port;
  return {
    id: r.id,
    status: r.status,
    provider: r.provider,
    gpu_name: r.gpu_name,
    num_gpus: r.num_gpus,
    gpu_ram_gb: r.gpu_ram_gb,
    location: r.location,
    image: r.image,
    disk_gb: r.disk_gb,
    price_usd_per_hour: r.price_usd_per_hour,
    max_hours: r.max_hours || null,
    hours_paid: r.hours_paid,
    charged_usd: r.charged_usd,
    created_at: r.created_at,
    started_at: r.started_at,
    paid_until: r.paid_until,
    ended_at: r.ended_at,
    connect: live ? `ssh -p ${r.ssh_port} ${r.ssh_user ?? "root"}@${r.ssh_host}` : null,
    ssh: live ? { host: r.ssh_host, port: r.ssh_port, user: r.ssh_user ?? "root" } : null,
    error: r.error,
  };
}
export type GpuRentalView = ReturnType<typeof view>;

export function createGpuService(d: GpuDeps) {
  const now = () => d.now?.() ?? new Date();
  const iso = (t: number) => new Date(t).toISOString();
  const margin = () => d.margin?.() ?? DEFAULT_MARGIN;
  const maxCost = () => d.maxCostPerHour?.() ?? DEFAULT_MAX_COST_PER_HOUR;
  const log = d.log ?? ((l: string) => console.log(l));
  const byId = new Map(d.providers.map((p) => [p.id, p]));
  let sweptAt = 0;

  async function providerOffers(p: GpuProvider, q: OfferQuery): Promise<GpuOffer[]> {
    try {
      return await p.offers(q);
    } catch (e) {
      log(`gpu-cloud: ${p.id} offers failed: ${e instanceof Error ? e.message : e}`);
      return [];
    }
  }

  async function offers(raw: Record<string, unknown> = {}): Promise<{ offers: OfferView[]; providers: { id: string; label: string; rentable: boolean }[] }> {
    const q = parseOfferQuery(raw, maxCost(), margin());
    const want = raw.provider ? String(raw.provider) : null;
    const ps = d.providers.filter((p) => !want || p.id === want);
    const all = (await Promise.all(ps.map((p) => providerOffers(p, q)))).flat();
    const priced = all
      .map(({ cost_usd_per_hour, ...o }) => ({
        ...o,
        provider_label: byId.get(o.provider)?.label ?? o.provider,
        price_usd_per_hour: priceFor(cost_usd_per_hour, margin()),
        rentable: byId.get(o.provider)?.configured() ?? false,
      }))
      .filter((o) => o.price_usd_per_hour <= q.max_price)
      .sort((a, b) => Number(b.rentable) - Number(a.rentable) || a.price_usd_per_hour - b.price_usd_per_hour);
    // One big cheap marketplace (Vast) would fill every row: unless a provider
    // is named or all=1, each provider gets a fair share of the list first.
    const capped = !want && raw.all !== "1" && raw.all !== true && ps.length > 1;
    const share = Math.max(3, Math.ceil(q.limit / ps.length));
    const seen = new Map<string, number>();
    const head = capped ? priced.filter((o) => (seen.set(o.provider, (seen.get(o.provider) ?? 0) + 1).get(o.provider) ?? 0) <= share) : priced;
    const out = (capped && head.length < q.limit ? [...head, ...priced.filter((o) => !head.includes(o))] : head)
      .slice(0, q.limit)
      .sort((a, b) => Number(b.rentable) - Number(a.rentable) || a.price_usd_per_hour - b.price_usd_per_hour);
    return { offers: out, providers: d.providers.map((p) => ({ id: p.id, label: p.label, rentable: p.configured() })) };
  }

  let deskCache: { at: number; offers: DeskOffer[] } | null = null;
  /** The resale desk for the house's operator: offers with our cost, read from the providers at most once a minute. */
  async function desk(viewer: string): Promise<Desk> {
    const t = now().getTime();
    if (!deskCache || t - deskCache.at > 60_000) {
      const q = parseOfferQuery({ limit: 64 }, maxCost(), margin());
      const ps = d.providers.filter((p) => p.configured());
      const all = (await Promise.all(ps.map((p) => providerOffers(p, q)))).flat();
      // A provider that failed to answer must not blank the board.
      if (all.length || !deskCache) {
        deskCache = { at: t, offers: all.map((o) => ({ gpu: o.gpu_name, gpu_ram_gb: o.gpu_ram_gb, provider: byId.get(o.provider)?.label ?? o.provider, cost_usd_per_hour: o.cost_usd_per_hour, price_usd_per_hour: priceFor(o.cost_usd_per_hour, margin()) })) };
      }
    }
    return buildDesk(deskCache.offers, await d.store.latest(), viewer, t);
  }

  /** Why the house may not buy `extra` more an hour on this provider now, or null. */
  async function houseBlock(p: GpuProvider, order: string, cost: number, price: number): Promise<string | null> {
    const dry = await d.house.authorize({ order_id: order, purpose: `${p.id}:check`, cost_usd: cost, cleared_usd: price }, { dry_run: true });
    if (!dry.allowed) return `no GPU capacity can be bought right now (${dry.reason === "daily_cap" ? "the house daily spend cap is reached" : dry.message})`;
    let funds: number | null;
    try {
      funds = await p.funds();
    } catch {
      return `${p.label} cannot be read right now; try again in a minute`;
    }
    if (funds === null) return null;
    const burn = (await d.store.withStatus(["creating", "running"])).filter((r) => r.provider === p.id).reduce((a, r) => a + r.cost_usd_per_hour, 0) + cost;
    if (funds <= HOUSE_FLOOR_USD || funds / burn < HOUSE_RUNWAY_HOURS) return `no ${p.label} capacity can be bought right now (provider credit is low)`;
    return null;
  }

  async function owned(user: Buyer, id: string): Promise<GpuRental> {
    const r = RENTAL_ID.test(id) ? await d.store.get(id) : null;
    if (!r || r.user_id !== user.id) throw new GpuRentalError(404, "not_found", `no GPU rental ${id} on this account`);
    return r;
  }

  /** Delete at the provider; true when it is gone (or never existed). */
  async function destroy(r: GpuRental): Promise<boolean> {
    if (!r.instance_ref) return true;
    const p = byId.get(r.provider);
    if (!p) return true;
    try {
      await p.destroy(r.instance_ref);
      return true;
    } catch (e) {
      log(`gpu-cloud: destroy ${r.id} (${r.provider} ${r.instance_ref}) failed: ${e instanceof Error ? e.message : e}`);
      return false;
    }
  }

  /** End a rental: delete the box; if the delete fails it stays "stopping" and the tick retries. */
  async function end(r: GpuRental, status: "stopped" | "expired" | "failed", error: string | null): Promise<GpuRental> {
    const gone = await destroy(r);
    const t = iso(now().getTime());
    if (!gone) return (await d.store.update(r.id, { status: "stopping", error: error ?? r.error })) ?? r;
    return (await d.store.update(r.id, { status, ended_at: t, error: error ?? r.error })) ?? r;
  }

  /** Charge hour n, then reserve its cost under the house guard. */
  async function chargeHour(r: GpuRental, n: number): Promise<{ ok: true; guarded: boolean } | { ok: false; reason: string }> {
    const idem = `gpu:${r.id}:h${n}`;
    const res = await d.charge(r.coinpay_sub, {
      idem_key: idem,
      kind: KIND,
      cost_usd: r.price_usd_per_hour,
      meta: { rental: r.id, hour: n, provider: r.provider, gpu: r.gpu_name, num_gpus: r.num_gpus, c0mpute_user: r.user_id, cost_usd: r.cost_usd_per_hour },
    });
    if ("error" in res) return { ok: false, reason: res.error };
    if (!res.charged) return { ok: false, reason: res.reason };
    const g = await d.house.authorize({ order_id: idem, purpose: `${r.provider}:${r.gpu_name}:1h`, cost_usd: r.cost_usd_per_hour, cleared_usd: r.price_usd_per_hour, payment_ref: idem });
    if (g.allowed && !g.replay) await d.house.settle(g.id);
    return { ok: true, guarded: g.allowed };
  }

  return {
    offers,
    desk,

    images: () => IMAGES.map((id) => ({ id, label: IMAGE_INFO[id], default: id === DEFAULT_IMAGE })),

    /**
     * Rent one. `internal` is never read from a request: managed fine-tuning
     * (lib/train) passes a boot script and label for the box it rents.
     */
    async create(user: Buyer, body: unknown, internal: { boot?: string; label?: string } = {}): Promise<GpuRentalView> {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      if (!user.coinpay_sub) throw new GpuRentalError(402, "no_account", "GPU rentals are paid from your c0mpute balance: sign in with CoinPay first", { top_up_url: d.topUpUrl });
      if (!validSshKey(b.ssh_key)) throw new GpuRentalError(400, "bad_request", "ssh_key: one OpenSSH public key line (ssh-ed25519 AAAA...)");
      const image = b.image === undefined ? DEFAULT_IMAGE : b.image;
      if (!isImage(image)) throw new GpuRentalError(400, "bad_request", `image: one of ${IMAGES.join(", ")}`);
      const hours = b.hours === undefined || b.hours === null || b.hours === "" ? 0 : Number(b.hours);
      if (!Number.isInteger(hours) || hours < 0 || hours > MAX_HOURS) throw new GpuRentalError(400, "bad_request", `hours: a whole number from 1 to ${MAX_HOURS} (or leave it out to renew hourly until you stop it)`);
      const offerId = String(b.offer_id ?? "");
      const m = /^([a-z0-9-]+):(.{1,80})$/.exec(offerId);
      const p = m ? byId.get(m[1]!) : null;
      if (!m || !p) throw new GpuRentalError(400, "bad_request", "offer_id: an id from GET /api/v1/gpus/offers (provider:offer)");
      if (!p.configured()) throw new GpuRentalError(409, "provider_unavailable", `${p.label} is listed but not rentable yet (no provider account on this site)`);
      if (p.images && !p.images.includes(image)) throw new GpuRentalError(400, "bad_request", `image: ${p.label} boxes run ${p.images.join(", ")}`);
      if (internal.boot && !p.bootScript) throw new GpuRentalError(409, "provider_unavailable", `${p.label} cannot run a boot script`);

      const live = (await d.store.forUser(user.id, 100)).filter((r) => LIVE.includes(r.status));
      if (live.length >= MAX_LIVE_PER_USER) throw new GpuRentalError(429, "too_many", `at most ${MAX_LIVE_PER_USER} GPU rentals at once`);

      // Re-read the offer at the provider, under the cost cap, with the same shape it was listed with.
      const numGpus = Number(/_x(\d+)$/.exec(m[2]!)?.[1] ?? b.num_gpus ?? 1);
      const q = { ...parseOfferQuery({ ...b, num_gpus: numGpus, limit: 64 }, maxCost(), margin()), offer_id: m[2]! };
      const offer = (await providerOffers(p, q)).find((o) => o.id === offerId);
      if (!offer) throw new GpuRentalError(409, "offer_gone", "that offer is gone or over the price cap; list offers again");
      const price = priceFor(offer.cost_usd_per_hour, margin());

      const bal = await d.balance(user.coinpay_sub);
      if (bal !== null && bal < price) {
        throw new GpuRentalError(402, "insufficient_balance", `a GPU rental needs at least one hour ($${price.toFixed(2)}) on your balance (you have $${bal.toFixed(2)})`, { balance_usd: bal, top_up_url: d.topUpUrl });
      }
      const id = `gpu_${randomBytes(12).toString("base64url")}`;
      const blocked = await houseBlock(p, `gpu:${id}:h0`, offer.cost_usd_per_hour, price);
      if (blocked) throw new GpuRentalError(409, "no_capacity", blocked);

      const t = iso(now().getTime());
      const r = await d.store.insert({
        id,
        user_id: user.id,
        coinpay_sub: user.coinpay_sub,
        status: "creating",
        provider: p.id,
        provider_offer_id: offer.provider_offer_id,
        instance_ref: null,
        gpu_name: offer.gpu_name,
        num_gpus: offer.num_gpus,
        gpu_ram_gb: offer.gpu_ram_gb,
        location: offer.location,
        image,
        disk_gb: offer.disk_gb,
        cost_usd_per_hour: r6(offer.cost_usd_per_hour),
        price_usd_per_hour: price,
        max_hours: hours,
        hours_paid: 0,
        charged_usd: 0,
        ssh_key: (b.ssh_key as string).trim(),
        ssh_host: null,
        ssh_port: null,
        ssh_user: null,
        error: null,
        created_at: t,
        started_at: null,
        paid_until: null,
        ended_at: null,
        updated_at: t,
      });
      try {
        const ref = await p.create({ offer, image, ssh_key: r.ssh_key, label: internal.label ? `c0mpute ${r.id} ${internal.label}`.slice(0, 120) : `c0mpute ${r.id}`, ...(internal.boot ? { boot: internal.boot } : {}) });
        const made = (await d.store.update(r.id, { instance_ref: ref }))!;
        // Stopped (or given up on) while the provider was still setting it up: delete what it made.
        if (made.status !== "creating") return view(await end(made, "stopped", made.error));
        return view(made);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await d.store.update(r.id, { status: "failed", ended_at: iso(now().getTime()), error: `the provider refused it (nothing charged): ${msg.slice(0, 200)}` });
        throw new GpuRentalError(409, "provider_refused", `${p.label} refused that offer (taken by someone else?); nothing was charged. List offers and try another.`);
      }
    },

    async list(user: Buyer): Promise<GpuRentalView[]> {
      return (await d.store.forUser(user.id)).map(view);
    },

    async get(user: Buyer, id: string): Promise<GpuRentalView> {
      return view(await owned(user, id));
    },

    /** Stop now: the box is deleted; the rest of the paid hour is not refunded. */
    async stop(user: Buyer, id: string): Promise<GpuRentalView> {
      const r = await owned(user, id);
      if (!LIVE.includes(r.status)) return view(r);
      return view(await end(r, "stopped", r.status === "creating" ? "stopped before it came up (nothing charged)" : null));
    },

    /**
     * One pass over live rentals (every minute): start billing boxes that came
     * up, renew or end running ones, retry failed deletes.
     */
    async tick(): Promise<{ checked: number }> {
      const rows = await d.store.withStatus(LIVE);
      await sweep(rows);
      for (const r of rows) {
        try {
          await step(r);
        } catch (e) {
          log(`gpu-cloud: tick ${r.id} failed: ${e instanceof Error ? e.message : e}`);
        }
      }
      return { checked: rows.length };
    },
  };

  /** Delete boxes on our provider accounts that no live rental owns, so none bills unseen. */
  async function sweep(rows: GpuRental[]): Promise<void> {
    const t = now().getTime();
    if (t - sweptAt < SWEEP_EVERY_MS) return;
    sweptAt = t;
    for (const p of d.providers) {
      if (!p.sweep || !p.configured()) continue;
      try {
        await p.sweep(rows.flatMap((r) => (r.provider === p.id && r.instance_ref ? [r.instance_ref] : [])));
      } catch (e) {
        log(`gpu-cloud: ${p.id} sweep failed: ${e instanceof Error ? e.message : e}`);
      }
    }
  }

  async function step(r: GpuRental): Promise<void> {
    const t = now().getTime();
    const p = byId.get(r.provider);
    if (r.status === "stopping") {
      await end(r, r.paid_until && t >= Date.parse(r.paid_until) - 60_000 ? "expired" : "stopped", null);
      return;
    }
    // The provider is still setting it up (Akash waits for bids): create() finishes or fails it.
    if (p && !r.instance_ref && r.status === "creating" && t - Date.parse(r.created_at) < CREATE_TIMEOUT_MS) return;
    if (!p || !r.instance_ref) {
      await d.store.update(r.id, { status: "failed", ended_at: iso(t), error: r.error ?? "no provider instance (nothing charged)" });
      return;
    }
    if (r.status === "creating") {
      const st = await p.status(r.instance_ref);
      if (st.state === "running" && st.ssh_host && st.ssh_port) {
        const c = await chargeHour(r, 0);
        if (!c.ok) {
          await end(r, "failed", `not charged (${c.reason}); the box was deleted`);
          return;
        }
        await d.store.update(
          r.id,
          {
            status: "running",
            started_at: iso(t),
            paid_until: iso(t + HOUR_MS),
            hours_paid: 1,
            charged_usd: r.price_usd_per_hour,
            ssh_host: st.ssh_host,
            ssh_port: st.ssh_port,
            ssh_user: st.ssh_user ?? "root",
            // The house cap refused this hour's cost: run the paid hour, then stop.
            ...(c.guarded ? {} : { max_hours: 1, error: "the house daily GPU budget is used up: this box ends after its paid hour" }),
          },
          ["creating"],
        );
        return;
      }
      if (st.state === "dead" || st.state === "gone") {
        await end(r, "failed", `the provider could not start it (${st.detail ?? st.state}); nothing charged`);
        return;
      }
      if (t - Date.parse(r.created_at) > BOOT_TIMEOUT_MS) await end(r, "failed", "it did not come up within 15 minutes; deleted, nothing charged");
      return;
    }
    // running
    const until = Date.parse(r.paid_until ?? r.created_at);
    if (t >= until) {
      await end(r, "expired", r.error);
      return;
    }
    const st = await p.status(r.instance_ref);
    if (st.state === "dead" || st.state === "gone") {
      await end(r, "stopped", `the provider stopped the box (${st.detail ?? st.state})`);
      return;
    }
    if (st.state === "running" && st.ssh_host && (st.ssh_host !== r.ssh_host || st.ssh_port !== r.ssh_port)) {
      await d.store.update(r.id, { ssh_host: st.ssh_host, ssh_port: st.ssh_port ?? null });
    }
    if (until - t > RENEW_LEAD_MS) return;
    const capped = (r.max_hours > 0 && r.hours_paid >= r.max_hours) || r.hours_paid >= MAX_HOURS;
    if (capped) return; // ends at paid_until
    const c = await chargeHour(r, r.hours_paid);
    if (!c.ok) {
      await d.store.update(r.id, { max_hours: r.hours_paid, error: `not renewed (${c.reason}); it ends when the paid hour does` }, ["running"]);
      return;
    }
    // The deposit always holds more than this hour, so a failure here is made good at the next one.
    await p.extend?.(r.instance_ref, r.cost_usd_per_hour).catch((e) => log(`gpu-cloud: extend ${r.id} failed: ${e instanceof Error ? e.message : e}`));
    await d.store.update(
      r.id,
      {
        hours_paid: r.hours_paid + 1,
        charged_usd: Math.round((r.charged_usd + r.price_usd_per_hour) * 100) / 100,
        paid_until: iso(until + HOUR_MS),
        ...(c.guarded ? {} : { max_hours: r.hours_paid + 1, error: "the house daily GPU budget is used up: this box ends after its paid hour" }),
      },
      ["running"],
    );
  }
}

export type GpuService = ReturnType<typeof createGpuService>;
