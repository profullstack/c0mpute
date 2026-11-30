// Rent-a-shell and rent-a-desktop (DIP 0038): c0mpute.com sells a Linux shell
// (SSH with the buyer's key) or a browser desktop for a flat price per day,
// paid from the buyer's compute balance (bound to their CoinPay sub, never an
// email). Hosts are our own nodes with the `rent` role, listed by peer id in
// C0MPUTE_RENT_HOSTS; they pull their rentals over the signed node poll
// (POST /api/v1/nodes/rentals) and report each box's state in the next poll.
//
// Money: nothing is charged until the host reports the box running. Then the
// days are charged in chunks of at most 10 ($50, Infernet's per-call cap),
// each with an idempotency key, so a retried poll never charges twice. A box
// that never starts costs nothing; a balance that covers only some chunks
// gets those days. Extensions are charged at once. No refunds for days left
// when the renter stops early (said on every surface).

import { randomBytes } from "node:crypto";
import { accessToken, desktopLink } from "./desktop";
import { ACTIVE, type Rental, type RentalKind, type RentalsStore } from "./store";

export const PRICE_USD_PER_DAY = 5;
export const MAX_DAYS = 30;
export const MAX_ACTIVE_PER_USER = 3;
/** Days charged in one call: Infernet caps one usage charge at $50. */
export const CHUNK_DAYS = 10;
const DAY_MS = 86_400_000;
/** A rental no host took within this ends (nothing charged). */
export const PENDING_TIMEOUT_MS = 30 * 60_000;
/** A host that took a rental but never reported it running. */
export const STARTING_TIMEOUT_MS = 15 * 60_000;
export const KINDS: RentalKind[] = ["shell", "desktop"];
export const USER = "c0";

export const KIND_INFO: Record<RentalKind, { title: string; blurb: string; specs: string }> = {
  shell: { title: "Rent-a-shell", blurb: "A Linux shell you SSH into with your own key.", specs: "1 vCPU, 1 GiB RAM, Alpine Linux, OpenSSH" },
  desktop: {
    title: "Rent-a-desktop",
    blurb: "A full Linux desktop (Debian + Xfce) on your phone or in any browser, reached over the c0mpute network.",
    specs: "2 vCPU, 4 GiB RAM, Debian + Xfce, VNC over the c0mpute network",
  },
};

export class RentalError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export type Buyer = { id: string; coinpay_sub: string | null };
export type ChargeResult = { charged: true; balance_usd: number | null } | { charged: false; reason: string; balance_usd: number | null } | { error: string };
export type Charger = (subject: string, body: { idem_key: string; kind: string; cost_usd: number; meta: Record<string, unknown> }) => Promise<ChargeResult>;

export type RentalsDeps = {
  store: RentalsStore;
  charge: Charger;
  /** The buyer's balance in USD, or null when unknown. */
  balance: (subject: string) => Promise<number | null>;
  /** Peer ids allowed to host (C0MPUTE_RENT_HOSTS). */
  hosts: () => string[];
  /** Profullstack's own accounts (by CoinPay sub): house boxes, never charged. */
  isAdmin?: (subject: string) => Promise<boolean>;
  topUpUrl: string;
  now?: () => Date;
};

/** The same OpenSSH public key check as the node (c0mpute-core rent::valid_ssh_key). */
export function validSshKey(k: unknown): k is string {
  if (typeof k !== "string") return false;
  const t = k.trim();
  if (!t || t.length > 2000 || /[\n\r\0]/.test(t)) return false;
  const [ty = "", body = ""] = t.split(/\s+/);
  return (
    ["ssh-ed25519", "ssh-rsa", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521", "sk-ssh-ed25519@openssh.com", "sk-ecdsa-sha2-nistp256@openssh.com"].includes(ty) &&
    body.length >= 40 &&
    /^[A-Za-z0-9+/=]+$/.test(body)
  );
}

export const RENTAL_ID = /^rent_[A-Za-z0-9_-]{6,34}$/;

/** Chunks of days to charge: [10, 10, 5] for 25. */
export function chunks(days: number): number[] {
  const out: number[] = [];
  for (let left = days; left > 0; left -= CHUNK_DAYS) out.push(Math.min(CHUNK_DAYS, left));
  return out;
}

function host(address: string | null): { host: string; port: number } | null {
  if (!address) return null;
  const m = /^\[?([^\]]+?)\]?:(\d+)$/.exec(address);
  return m ? { host: m[1]!, port: Number(m[2]) } : null;
}

/** What the renter sees (the password only to its owner, only while it is up). */
export function view(r: Rental) {
  const h = host(r.address);
  const live = r.status === "running";
  // A desktop has no public address: it is reached over the c0mpute network
  // (the app link, or `c0mpute rent connect`), so it needs the host's peer id.
  const desk =
    r.kind === "desktop" && live && r.host_peer && r.password && r.expires_at
      ? { host: r.host_peer, token: accessToken(r.id, r.password), link: desktopLink({ id: r.id, host: r.host_peer, password: r.password, expiresAt: r.expires_at }) }
      : null;
  const connect = r.kind === "desktop" ? (desk?.link ?? null) : !h || !live ? null : `ssh -p ${h.port} ${USER}@${h.host}`;
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    days: r.days,
    days_paid: r.days_paid,
    price_usd_per_day: PRICE_USD_PER_DAY,
    charged_usd: r.charged_usd,
    created_at: r.created_at,
    started_at: r.started_at,
    expires_at: r.expires_at,
    ended_at: r.ended_at,
    address: live ? r.address : null,
    user: USER,
    connect,
    ...(r.kind === "desktop" && ACTIVE.includes(r.status) ? { password: r.password } : {}),
    ...(desk ? { desktop: desk } : {}),
    error: r.error,
  };
}
export type RentalView = ReturnType<typeof view>;

/** Host poll state (what the node signed). */
export type HostState = {
  ready: boolean;
  reason?: string | null;
  host?: string | null;
  kinds: string[];
  free: number;
  rentals: { id: string; status: string; address?: string | null; expires?: number | null; error?: string | null }[];
};

export function parseHostState(raw: unknown): HostState | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const rentals = Array.isArray(o.rentals) ? o.rentals : [];
  return {
    ready: o.ready === true,
    reason: typeof o.reason === "string" ? o.reason.slice(0, 300) : null,
    host: typeof o.host === "string" ? o.host.slice(0, 255) : null,
    kinds: Array.isArray(o.kinds) ? o.kinds.filter((k): k is string => typeof k === "string").slice(0, 4) : [],
    free: Math.max(0, Math.min(1000, Number(o.free) || 0)),
    rentals: rentals
      .slice(0, 200)
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof (x as Record<string, unknown>).id === "string")
      .map((x) => ({
        id: String(x.id),
        status: String(x.status ?? ""),
        address: typeof x.address === "string" && /^[\w.:\[\]-]{3,300}$/.test(x.address) ? x.address : null,
        expires: Number.isFinite(Number(x.expires)) ? Number(x.expires) : null,
        error: typeof x.error === "string" ? x.error.slice(0, 300) : null,
      })),
  };
}

/** What a host should run: [{id, kind, action, expires (unix s), ssh_key?, password?}]. */
export type Desired = { id: string; kind: RentalKind; action: "run" | "stop"; expires: number; ssh_key?: string; password?: string };

export function createRentalsService(d: RentalsDeps) {
  const now = () => d.now?.() ?? new Date();
  const iso = (t: Date | number) => new Date(t).toISOString();

  /** Charge `days` in chunks; returns the days actually paid and the last reason a chunk failed. */
  async function chargeDays(r: Rental, days: number, tag: string): Promise<{ paid: number; usd: number; reason: string | null; balance: number | null }> {
    if (await admin(r.coinpay_sub)) return { paid: days, usd: 0, reason: null, balance: null };
    let paid = 0;
    let usd = 0;
    let reason: string | null = null;
    let balance: number | null = null;
    for (const [i, n] of chunks(days).entries()) {
      const cost = n * PRICE_USD_PER_DAY;
      const res = await d.charge(r.coinpay_sub, {
        idem_key: `rent:${r.id}:${tag}:${i}`,
        kind: `rent.${r.kind}`,
        cost_usd: cost,
        meta: { rental: r.id, days: n, c0mpute_user: r.user_id },
      });
      if ("error" in res) {
        reason = res.error;
        break;
      }
      balance = res.balance_usd;
      if (!res.charged) {
        reason = res.reason;
        break;
      }
      paid += n;
      usd += cost;
    }
    return { paid, usd, reason, balance };
  }

  const admin = async (sub: string) => (d.isAdmin ? await d.isAdmin(sub).catch(() => false) : false);

  async function owned(user: Buyer, id: string): Promise<Rental> {
    const r = RENTAL_ID.test(id) ? await d.store.get(id) : null;
    if (!r || r.user_id !== user.id) throw new RentalError(404, "not_found", `no rental ${id} on this account`);
    return r;
  }

  return {
    async create(user: Buyer, body: unknown): Promise<RentalView> {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      if (!user.coinpay_sub) throw new RentalError(402, "no_account", "rentals are paid from your c0mpute balance: sign in with CoinPay first", { top_up_url: d.topUpUrl });
      const kind = b.kind;
      if (kind !== "shell" && kind !== "desktop") throw new RentalError(400, "bad_request", "kind: shell or desktop");
      const days = b.days === undefined ? 1 : Number(b.days);
      if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new RentalError(400, "bad_request", `days: a whole number from 1 to ${MAX_DAYS}`);
      let sshKey: string | null = null;
      if (kind === "shell") {
        if (!validSshKey(b.ssh_key)) throw new RentalError(400, "bad_request", "ssh_key: one OpenSSH public key line (ssh-ed25519 AAAA...)");
        sshKey = (b.ssh_key as string).trim();
      }
      const mine = await d.store.forUser(user.id, 100);
      if (mine.filter((r) => ACTIVE.includes(r.status)).length >= MAX_ACTIVE_PER_USER) {
        throw new RentalError(429, "too_many", `at most ${MAX_ACTIVE_PER_USER} rentals at once`);
      }
      const bal = (await admin(user.coinpay_sub)) ? null : await d.balance(user.coinpay_sub);
      if (bal !== null && bal < PRICE_USD_PER_DAY) {
        throw new RentalError(402, "insufficient_balance", `a rental needs at least $${PRICE_USD_PER_DAY} on your balance (you have $${bal.toFixed(2)})`, { balance_usd: bal, top_up_url: d.topUpUrl });
      }
      const t = iso(now());
      const r = await d.store.insert({
        id: `rent_${randomBytes(12).toString("base64url")}`,
        user_id: user.id,
        coinpay_sub: user.coinpay_sub,
        kind,
        status: "pending",
        days,
        days_paid: 0,
        charged_usd: 0,
        ssh_key: sshKey,
        password: kind === "desktop" ? randomBytes(12).toString("base64url") : null,
        host_peer: null,
        address: null,
        error: null,
        created_at: t,
        assigned_at: null,
        started_at: null,
        expires_at: null,
        ended_at: null,
        updated_at: t,
      });
      return view(r);
    },

    async list(user: Buyer): Promise<RentalView[]> {
      return (await d.store.forUser(user.id)).map(view);
    },

    async get(user: Buyer, id: string): Promise<RentalView> {
      return view(await owned(user, id));
    },

    async extend(user: Buyer, id: string, body: unknown): Promise<RentalView> {
      const r = await owned(user, id);
      if (r.status !== "running") throw new RentalError(409, "not_running", `rental ${id} is ${r.status}; only a running rental can be extended`);
      const days = Number((body as Record<string, unknown> | null)?.days ?? 1);
      if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new RentalError(400, "bad_request", `days: a whole number from 1 to ${MAX_DAYS}`);
      const left = Math.max(0, Date.parse(r.expires_at ?? "") - now().getTime());
      if (left + days * DAY_MS > (MAX_DAYS + 1) * DAY_MS) throw new RentalError(400, "too_long", `a rental runs at most ${MAX_DAYS} days ahead`);
      const c = await chargeDays(r, days, `x${r.days_paid}`);
      if (c.paid === 0) throw new RentalError(402, "insufficient_balance", `not enough balance for ${days} more day(s) at $${PRICE_USD_PER_DAY}/day`, { balance_usd: c.balance, top_up_url: d.topUpUrl, reason: c.reason });
      const out = await d.store.update(r.id, {
        days: r.days + c.paid,
        days_paid: r.days_paid + c.paid,
        charged_usd: r.charged_usd + c.usd,
        expires_at: iso(Date.parse(r.expires_at!) + c.paid * DAY_MS),
      });
      return view(out!);
    },

    async stop(user: Buyer, id: string): Promise<RentalView> {
      const r = await owned(user, id);
      const t = iso(now());
      if (r.status === "pending") return view((await d.store.update(r.id, { status: "stopped", ended_at: t, error: "stopped before it started (nothing charged)" }, ["pending"]))!);
      if (r.status === "starting" || r.status === "running") return view((await d.store.update(r.id, { status: "stopping" }, ["starting", "running"]))!);
      return view(r);
    },

    /**
     * One host poll: apply its reports (charging boxes that came up), hand it
     * new rentals if it has room, and answer what it should run.
     */
    async hostPoll(peer: string, state: HostState): Promise<{ rentals: Desired[] }> {
      if (!d.hosts().includes(peer)) throw new RentalError(403, "not_a_host", "this node is not a rental host (C0MPUTE_RENT_HOSTS)");
      const t = now();
      const reported = new Map(state.rentals.map((x) => [x.id, x]));
      for (let r of await d.store.forHost(peer)) {
        const rep = reported.get(r.id);
        if (r.status === "starting" && rep?.status === "running") {
          // Up: charge now (idempotent per chunk), then start the clock.
          const c = await chargeDays(r, r.days, "start");
          if (c.paid === 0) {
            await d.store.update(r.id, { status: "failed", ended_at: iso(t), error: `not charged: ${c.reason ?? "billing refused"}; the box was stopped` });
            continue;
          }
          r = (await d.store.update(r.id, {
            status: "running",
            started_at: iso(t),
            days_paid: c.paid,
            charged_usd: c.usd,
            expires_at: iso(t.getTime() + c.paid * DAY_MS),
            address: rep.address ?? null,
            error: c.paid < r.days ? `only ${c.paid} of ${r.days} days could be charged (${c.reason})` : null,
          }))!;
          continue;
        }
        if (r.status === "starting" && rep?.status === "failed") {
          await d.store.update(r.id, { status: "failed", ended_at: iso(t), error: `the host could not start it: ${rep.error ?? "unknown"} (nothing charged)` });
          continue;
        }
        if (r.status === "starting" && !rep && t.getTime() - Date.parse(r.assigned_at ?? r.created_at) > STARTING_TIMEOUT_MS) {
          await d.store.update(r.id, { status: "failed", ended_at: iso(t), error: "the host did not start it in time (nothing charged)" });
          continue;
        }
        if ((r.status === "running" || r.status === "stopping") && rep && (rep.status === "stopped" || rep.status === "failed")) {
          const expired = r.expires_at && t.getTime() >= Date.parse(r.expires_at) - 60_000;
          await d.store.update(r.id, { status: r.status === "stopping" ? "stopped" : expired ? "expired" : "stopped", ended_at: iso(t), error: rep.error ?? null });
          continue;
        }
        if (r.status === "running" && r.expires_at && t.getTime() >= Date.parse(r.expires_at)) {
          await d.store.update(r.id, { status: "expired", ended_at: iso(t) });
          continue;
        }
        if (r.status === "running" && rep?.status === "running" && rep.address && rep.address !== r.address) {
          await d.store.update(r.id, { address: rep.address });
        }
      }
      // Old pending rentals nobody took.
      for (const p of await d.store.withStatus(["pending"])) {
        if (t.getTime() - Date.parse(p.created_at) > PENDING_TIMEOUT_MS) {
          await d.store.update(p.id, { status: "failed", ended_at: iso(t), error: "no host was free (nothing charged); try again" }, ["pending"]);
        }
      }
      // New work for this host.
      const mine = await d.store.forHost(peer);
      let free = state.ready ? state.free - mine.filter((r) => r.status === "starting").length : 0;
      if (free > 0) {
        for (const p of await d.store.withStatus(["pending"])) {
          if (free <= 0) break;
          if (!state.kinds.includes(p.kind)) continue;
          const got = await d.store.update(p.id, { status: "starting", host_peer: peer, assigned_at: iso(t), expires_at: iso(t.getTime() + p.days * DAY_MS) }, ["pending"]);
          if (got?.status === "starting" && got.host_peer === peer) free--;
        }
      }
      const out: Desired[] = [];
      for (const r of await d.store.forHost(peer)) {
        const exp = Math.floor(Date.parse(r.expires_at ?? iso(t.getTime() + r.days * DAY_MS)) / 1000);
        const base = { id: r.id, kind: r.kind, expires: exp };
        if (r.status === "stopping") out.push({ ...base, action: "stop" });
        else out.push({ ...base, action: "run", ...(r.ssh_key ? { ssh_key: r.ssh_key } : {}), ...(r.password ? { password: r.password } : {}) });
      }
      return { rentals: out };
    },
  };
}

export type RentalsService = ReturnType<typeof createRentalsService>;

/** C0MPUTE_RENT_HOSTS: comma-separated peer ids. */
export function parseHosts(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(s));
}
