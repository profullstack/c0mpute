// Rent-a-shell and rent-a-desktop (DIP 0038), rent-a-mac (DIP 0044): c0mpute.com sells a Linux shell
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
import { DEFAULT_HOUSE_FEE_RATE, splitHouseFee } from "../billing/house-fee";
import { browseLink, controlToken, viewToken } from "./browser";
import { accessToken, desktopLink } from "./desktop";
import { enabledSlugs, type ExtensionPrefs, parsePrefs, readPrefs } from "./extensions";
import { ACTIVE, type Rental, type RentalKind, type RentalsStore } from "./store";

export const PRICE_USD_PER_DAY = 5;
/** A W3BS OS box (an SSH box on the w3bs.org/os:shell image): $1/day. */
export const W3BS_PRICE_USD_PER_DAY = 1;
export const MAX_DAYS = 30;
export const MAX_ACTIVE_PER_USER = 3;
/** Days charged in one call: Infernet caps one usage charge at $50. */
export const CHUNK_DAYS = 10;
const DAY_MS = 86_400_000;
/** A rental no host took within this ends (nothing charged). */
export const PENDING_TIMEOUT_MS = 30 * 60_000;
/** A host that took a rental but never reported it running. */
export const STARTING_TIMEOUT_MS = 15 * 60_000;
export const KINDS: RentalKind[] = ["shell", "desktop", "browser", "mac", "w3bs"];
/** Kinds reached over SSH with the renter's public key (a public host:port). */
export const sshKind = (k: RentalKind) => k === "shell" || k === "w3bs";

// Rent-a-mac (DIP 0044): a macOS VM on a dedicated Mac, by the day, at 2x our
// cost. Our cost is the Mac host's daily cost (C0MPUTE_RENT_MAC_HOST_USD_PER_DAY).
// Default $6: a Scaleway Mac mini M4 (M4-S, 16 GB) is EUR 0.22/hour, about
// $5.70 a day, the cheapest current-generation Mac we could rent by the day.
// Apple's macOS license (section 3) governs every lease: whole days (24-hour
// minimum), one lessee per Mac with sole use for the whole paid period, only
// for software development, building and testing, the lessee agrees to the
// license, and Apple is told before we lease (C0MPUTE_RENT_MAC_APPLE_NOTICE).
export const MAC_HOST_USD_PER_DAY_DEFAULT = 6;
export const MAC_MARKUP = 2;
export const MAC_USER = "c0";
export const APPLE_SLA_URL = "https://www.apple.com/legal/sla/";
export const MAC_TERMS_VERSION = "macos-sla-3:2026-11-30";
/** A Mac host counts as available while its last poll is this fresh. */
export const HOST_FRESH_MS = 3 * 60_000;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** The daily price for a Mac: 2x the host's daily cost (a bad or missing value falls back to the default). */
export function macPriceUsdPerDay(hostUsdPerDay: unknown): number {
  const c = Number(hostUsdPerDay);
  return round2(MAC_MARKUP * (Number.isFinite(c) && c > 0 && c <= 1000 ? c : MAC_HOST_USD_PER_DAY_DEFAULT));
}
export const MAC_UNAVAILABLE =
  "No Mac is available right now: we only lease a Mac when one is free (one renter per Mac, Apple's license). Leave your email at https://c0mpute.com/rent/mac and we will tell you when one is.";

// Browser sessions (DIP 0041): priced per minute, charged in blocks as the
// session runs, each block one idempotent charge (browse:<id>:b<n>). Nothing
// is charged before the host reports the browser up; the cap the renter sets
// is the most a session can cost.
export const BROWSER_PRICE_USD_PER_MINUTE = 0.005;
export const BROWSER_BLOCK_MINUTES = 5;
export const BROWSER_MIN_MINUTES = 5;
export const BROWSER_MAX_MINUTES = 720;
export const BROWSER_DEFAULT_MINUTES = 30;
const MINUTE_MS = 60_000;
/** The next block is charged when less than this is left of the paid time. */
const BROWSER_LEAD_MS = 2 * MINUTE_MS;
/** Expiry handed to the host while a session is starting (nothing paid yet). */
const BROWSER_START_GRACE_MS = 15 * MINUTE_MS;
export const blockUsd = () => round6(BROWSER_BLOCK_MINUTES * BROWSER_PRICE_USD_PER_MINUTE);
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
/**
 * Scallion egress for browser sessions. Off: the Scallion network does not
 * carry client traffic today (no reviewed multi-hop client, carrying is an
 * unreviewed opt-in, `c0mpute scallion doctor` says not ready), so asking for
 * it is refused instead of silently going direct.
 */
export const SCALLION_EGRESS_READY = false;
export const SCALLION_UNAVAILABLE =
  "Scallion egress is not available yet: the Scallion network cannot carry a client's traffic today (the multi-hop client is unreviewed and no exit carries traffic). The session was not started, so nothing went out direct. Start it with egress \"direct\", or wait for Scallion.";

/** A whole number of minutes in range, rounded up to a whole block. */
export function capMinutes(raw: unknown): number | null {
  const n = raw === undefined ? BROWSER_DEFAULT_MINUTES : Number(raw);
  if (!Number.isInteger(n) || n < BROWSER_MIN_MINUTES || n > BROWSER_MAX_MINUTES) return null;
  return Math.ceil(n / BROWSER_BLOCK_MINUTES) * BROWSER_BLOCK_MINUTES;
}
export const USER = "c0";

export const KIND_INFO: Record<RentalKind, { title: string; blurb: string; specs: string }> = {
  shell: { title: "Rent-a-shell", blurb: "A Linux shell you SSH into with your own key.", specs: "1 vCPU, 1 GiB RAM, Alpine Linux, OpenSSH" },
  desktop: {
    title: "Rent-a-desktop",
    blurb: "A full Linux desktop (Debian + Xfce) on your phone or in any browser, reached over the c0mpute network.",
    specs: "2 vCPU, 4 GiB RAM, Debian + Xfce, VNC over the c0mpute network",
  },
  mac: {
    title: "Rent-a-mac",
    blurb: "A macOS VM on a dedicated Apple silicon Mac for building, testing and developer tools, on your phone or in any browser over the c0mpute network.",
    specs: "Apple silicon Mac, one renter per Mac, macOS Screen Sharing over the c0mpute network",
  },
  w3bs: {
    title: "Rent-a-W3BS-OS box",
    blurb: "A W3BS OS box you SSH into with your own key: zsh, the w3bs CLI, node and git, ready to install any package from w3bs.org/packages.",
    specs: "1 vCPU, 1 GiB RAM, W3BS OS (zsh, w3bs CLI, node, git), OpenSSH",
  },
  browser: {
    title: "Remote browser",
    blurb: "TronBrowser running on a c0mpute node: watch and drive it from any device, share it as a live view, or drive it from code over CDP.",
    specs: "1 vCPU, 2 GiB RAM, TronBrowser 3.23 (tronbrowser.dev build, Chromium engine), CDP over the c0mpute network",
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
export type Charger = (subject: string, body: { idem_key: string; kind: string; cost_usd: number; provider?: string; meta: Record<string, unknown> }) => Promise<ChargeResult>;

export type RentalsDeps = {
  store: RentalsStore;
  charge: Charger;
  /** The buyer's balance in USD, or null when unknown. */
  balance: (subject: string) => Promise<number | null>;
  /** The house fee rate recorded on browser charges (default 0.05%). */
  houseFeeRate?: () => number;
  /** Peer ids allowed to host (C0MPUTE_RENT_HOSTS). */
  hosts: () => string[];
  /** The hosts that take browser sessions (default: every host). */
  browserHosts?: () => string[];
  /** Profullstack's own accounts (by CoinPay sub): house boxes, never charged. */
  isAdmin?: (subject: string) => Promise<boolean>;
  /** The Mac host's daily cost in USD (C0MPUTE_RENT_MAC_HOST_USD_PER_DAY); a Mac is 2x this a day. */
  macHostUsdPerDay?: () => number | string | undefined;
  /**
   * Peer Macs: the account a node is linked to (`c0mpute node link`), or null.
   * A node not in C0MPUTE_RENT_HOSTS may host Macs (and only Macs) when it is
   * linked, so the Mac's owner is known and credited.
   */
  peerOwner?: (peer: string) => Promise<string | null>;
  /** True once Apple has been given the advance notice its license asks of a lessor. */
  macLeasing?: () => boolean;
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

/** Chunks of days to charge: [10, 10, 5] for 25 at $5/day; smaller chunks at a higher price so each stays within $50. */
export function chunks(days: number, pricePerDay = PRICE_USD_PER_DAY): number[] {
  const size = Math.max(1, Math.min(CHUNK_DAYS, Math.floor(50 / pricePerDay)));
  const out: number[] = [];
  for (let left = days; left > 0; left -= size) out.push(Math.min(size, left));
  return out;
}

/** The rental's daily price: what it was sold at (older rows: the $5 box price). */
export const priceOf = (r: Pick<Rental, "price_usd_per_day">) => (r.price_usd_per_day > 0 ? r.price_usd_per_day : PRICE_USD_PER_DAY);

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
  // A Mac is reached the same way (its VM's Screen Sharing), signing in as c0.
  const vnc = r.kind === "desktop" || r.kind === "mac";
  const user = r.kind === "mac" ? MAC_USER : undefined;
  const desk =
    vnc && live && r.host_peer && r.password && r.expires_at
      ? {
          host: r.host_peer,
          token: accessToken(r.id, r.password),
          link: desktopLink({ id: r.id, host: r.host_peer, password: r.password, expiresAt: r.expires_at, user }),
          ...(user ? { user } : {}),
        }
      : null;
  const brow =
    r.kind === "browser" && live && r.host_peer && r.password && r.expires_at
      ? {
          host: r.host_peer,
          token: controlToken(r.id, r.password),
          view_token: viewToken(r.id, r.password),
          link: browseLink({ id: r.id, host: r.host_peer, secret: r.password, expiresAt: r.expires_at, mode: "control" }),
          view_link: browseLink({ id: r.id, host: r.host_peer, secret: r.password, expiresAt: r.expires_at, mode: "view" }),
        }
      : null;
  const connect = r.kind === "browser" ? (brow?.link ?? null) : vnc ? (desk?.link ?? null) : !h || !live ? null : `ssh -p ${h.port} ${USER}@${h.host}`;
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    days: r.days,
    days_paid: r.days_paid,
    price_usd_per_day: priceOf(r),
    charged_usd: r.charged_usd,
    created_at: r.created_at,
    started_at: r.started_at,
    expires_at: r.expires_at,
    ended_at: r.ended_at,
    address: live ? r.address : null,
    user: user ?? USER,
    connect,
    ...(vnc && ACTIVE.includes(r.status) ? { password: r.password } : {}),
    ...(desk ? { desktop: desk } : {}),
    ...(r.kind === "browser"
      ? {
          price_usd_per_minute: BROWSER_PRICE_USD_PER_MINUTE,
          minutes: r.minutes,
          minutes_paid: r.minutes_paid,
          max_cost_usd: round6(r.minutes * BROWSER_PRICE_USD_PER_MINUTE),
          egress: r.egress ?? "direct",
          extensions: enabledSlugs(readPrefs(r.extensions)),
          ...(brow ? { browser: brow } : {}),
        }
      : {}),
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
  /** A Mac host: 1 when it can take a lessee now (DIP 0044). */
  mac_free: number;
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
    kinds: Array.isArray(o.kinds) ? o.kinds.filter((k): k is string => typeof k === "string").slice(0, 8) : [],
    free: Math.max(0, Math.min(1000, Number(o.free) || 0)),
    mac_free: Math.max(0, Math.min(1, Number(o.mac_free) || 0)),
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
export type Desired = {
  id: string;
  kind: RentalKind;
  action: "run" | "stop";
  expires: number;
  ssh_key?: string;
  password?: string;
  /** Browser sessions: TronBrowser store plugins to fetch at start, and built-in ones to leave out. */
  extensions?: string[];
  extensions_off?: string[];
};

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
    const price = priceOf(r);
    // A Mac on a peer's machine earns its owner the charge minus the house fee
    // (Infernet node kind rent.mac.peer); a house Mac stays house revenue.
    const peerMac = r.kind === "mac" && !!r.host_peer && !d.hosts().includes(r.host_peer);
    for (const [i, n] of chunks(days, price).entries()) {
      const cost = round2(n * price);
      const res = await d.charge(r.coinpay_sub, {
        idem_key: `rent:${r.id}:${tag}:${i}`,
        kind: peerMac ? "rent.mac.peer" : `rent.${r.kind}`,
        cost_usd: cost,
        ...(peerMac ? { provider: `c0mpute:${r.host_peer}` } : {}),
        meta: { rental: r.id, days: n, c0mpute_user: r.user_id, ...(peerMac ? { host: r.host_peer, peer_mac: true, ...splitHouseFee(cost, d.houseFeeRate?.() ?? DEFAULT_HOUSE_FEE_RATE) } : {}) },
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
      usd = round2(usd + cost);
    }
    return { paid, usd, reason, balance };
  }

  const admin = async (sub: string) => (d.isAdmin ? await d.isAdmin(sub).catch(() => false) : false);

  /**
   * Charge browser block n (minutes n*5 .. n*5+5). Idempotent per block, so a
   * retried or repeated poll never charges a block twice.
   */
  async function chargeBlock(r: Rental, n: number): Promise<{ ok: true; usd: number } | { ok: false; reason: string }> {
    const cost = blockUsd();
    const res = await d.charge(r.coinpay_sub, {
      idem_key: `browse:${r.id}:b${n}`,
      kind: "rent.browser",
      cost_usd: cost,
      meta: { rental: r.id, block: n, minutes: BROWSER_BLOCK_MINUTES, c0mpute_user: r.user_id, host: r.host_peer, ...splitHouseFee(cost, d.houseFeeRate?.() ?? DEFAULT_HOUSE_FEE_RATE) },
    });
    if ("error" in res) return { ok: false, reason: res.error };
    if (!res.charged) return { ok: false, reason: res.reason };
    return { ok: true, usd: cost };
  }

  /** A browser that came up: the first block (all of it for our own accounts). */
  async function startBrowser(r: Rental, t: Date, address: string | null): Promise<void> {
    if (await admin(r.coinpay_sub)) {
      await d.store.update(r.id, { status: "running", started_at: iso(t), minutes_paid: r.minutes, expires_at: iso(t.getTime() + r.minutes * MINUTE_MS), address });
      return;
    }
    const c = await chargeBlock(r, 0);
    if (!c.ok) {
      await d.store.update(r.id, { status: "failed", ended_at: iso(t), error: `not charged: ${c.reason}; the browser was stopped` });
      return;
    }
    await d.store.update(r.id, {
      status: "running",
      started_at: iso(t),
      minutes_paid: BROWSER_BLOCK_MINUTES,
      charged_usd: c.usd,
      expires_at: iso(t.getTime() + BROWSER_BLOCK_MINUTES * MINUTE_MS),
      address,
      error: null,
    });
  }

  /** A running browser near the end of its paid time: the next block, or stop it. */
  async function topUpBrowser(r: Rental, t: Date): Promise<Rental> {
    const left = Date.parse(r.expires_at ?? "") - t.getTime();
    if (!(left < BROWSER_LEAD_MS) || r.minutes_paid >= r.minutes || !r.started_at) return r;
    const c = await chargeBlock(r, Math.floor(r.minutes_paid / BROWSER_BLOCK_MINUTES));
    if (!c.ok) {
      return (await d.store.update(r.id, { status: "stopping", error: `stopped after ${r.minutes_paid} minutes: ${c.reason}` }, ["running"])) ?? r;
    }
    const paid = r.minutes_paid + BROWSER_BLOCK_MINUTES;
    return (
      (await d.store.update(r.id, {
        minutes_paid: paid,
        charged_usd: round6(r.charged_usd + c.usd),
        expires_at: iso(Date.parse(r.started_at) + paid * MINUTE_MS),
      }, ["running"])) ?? r
    );
  }

  const macPrice = () => macPriceUsdPerDay(d.macHostUsdPerDay?.());

  /** Is a Mac free to lease right now (fresh poll, offers mac, room), and are we leasing at all? */
  async function macStatus() {
    const t = now().getTime();
    const seen = (await d.store.hosts()).filter((h) => t - Date.parse(h.seen_at) < HOST_FRESH_MS && h.ready && h.kinds.includes("mac"));
    const leasing = d.macLeasing?.() ?? false;
    // A pending order already has the next free Mac spoken for.
    const pending = (await d.store.withStatus(["pending"])).filter((r) => r.kind === "mac").length;
    const free = Math.max(0, seen.reduce((a, h) => a + h.mac_free, 0) - pending);
    return { leasing, hosts: seen.length, free, available: leasing && free > 0, price_usd_per_day: macPrice(), host_usd_per_day: round2(macPrice() / MAC_MARKUP) };
  }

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
      if (kind !== "shell" && kind !== "desktop" && kind !== "browser" && kind !== "mac" && kind !== "w3bs") throw new RentalError(400, "bad_request", "kind: shell, desktop, w3bs, mac or browser");
      const browser = kind === "browser";
      const mac = kind === "mac";
      const price = mac ? macPrice() : kind === "w3bs" ? W3BS_PRICE_USD_PER_DAY : PRICE_USD_PER_DAY;
      if (mac) {
        if (b.accept_apple_sla !== true) {
          throw new RentalError(400, "terms_required", `a rented Mac is for software development, building and testing only, and you must agree to Apple's macOS Software License Agreement (${APPLE_SLA_URL}): send accept_apple_sla: true`);
        }
        const st = await macStatus();
        if (!st.available) throw new RentalError(409, "no_mac_available", MAC_UNAVAILABLE, { waitlist_url: "https://c0mpute.com/rent/mac#notify" });
      }
      let minutes = 0;
      let extensions: ExtensionPrefs | null = null;
      if (browser) {
        const m = capMinutes(b.minutes);
        if (m === null) throw new RentalError(400, "bad_request", `minutes: a whole number from ${BROWSER_MIN_MINUTES} to ${BROWSER_MAX_MINUTES} (your spend cap)`);
        minutes = m;
        const egress = b.egress ?? "direct";
        if (egress === "scallion" && !SCALLION_EGRESS_READY) throw new RentalError(409, "scallion_unavailable", SCALLION_UNAVAILABLE);
        if (egress !== "direct" && egress !== "scallion") throw new RentalError(400, "bad_request", "egress: direct or scallion");
        // The plugins it starts with: as sent, else the account's saved choice.
        if (b.extensions !== undefined) {
          const p = parsePrefs(b.extensions);
          if (typeof p === "string") throw new RentalError(400, "bad_request", p);
          extensions = p;
        } else extensions = readPrefs(await d.store.prefs(user.id));
      }
      const days = browser ? 0 : b.days === undefined ? 1 : Number(b.days);
      if (!browser && (!Number.isInteger(days) || days < 1 || days > MAX_DAYS)) throw new RentalError(400, "bad_request", `days: a whole number from 1 to ${MAX_DAYS}`);
      let sshKey: string | null = null;
      if (sshKind(kind)) {
        if (!validSshKey(b.ssh_key)) throw new RentalError(400, "bad_request", "ssh_key: one OpenSSH public key line (ssh-ed25519 AAAA...)");
        sshKey = (b.ssh_key as string).trim();
      }
      const mine = await d.store.forUser(user.id, 100);
      if (mine.filter((r) => ACTIVE.includes(r.status)).length >= MAX_ACTIVE_PER_USER) {
        throw new RentalError(429, "too_many", `at most ${MAX_ACTIVE_PER_USER} rentals at once`);
      }
      const bal = (await admin(user.coinpay_sub)) ? null : await d.balance(user.coinpay_sub);
      if (browser && bal !== null && bal < blockUsd()) {
        throw new RentalError(402, "insufficient_balance", `a browser session needs at least $${blockUsd()} on your balance (you have $${bal.toFixed(2)})`, { balance_usd: bal, top_up_url: d.topUpUrl });
      }
      if (!browser && bal !== null && bal < price) {
        throw new RentalError(402, "insufficient_balance", `a rental needs at least $${price} on your balance (you have $${bal.toFixed(2)})`, { balance_usd: bal, top_up_url: d.topUpUrl });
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
        minutes,
        minutes_paid: 0,
        egress: browser ? "direct" : null,
        ssh_key: sshKey,
        password: kind === "desktop" || mac ? randomBytes(12).toString("base64url") : browser ? randomBytes(24).toString("base64url") : null,
        price_usd_per_day: browser ? 0 : price,
        terms: mac ? `${MAC_TERMS_VERSION}:${t}` : null,
        extensions: extensions && (extensions.on.length || extensions.off.length) ? JSON.stringify(extensions) : null,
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

    macStatus,

    /** The browser plugins new sessions start with (TronBrowser store slugs). */
    async extensionPrefs(user: Buyer): Promise<ExtensionPrefs & { enabled: string[] }> {
      const p = readPrefs(await d.store.prefs(user.id));
      return { ...p, enabled: enabledSlugs(p) };
    },
    async saveExtensionPrefs(user: Buyer, body: unknown): Promise<ExtensionPrefs & { enabled: string[] }> {
      const p = parsePrefs(body);
      if (typeof p === "string") throw new RentalError(400, "bad_request", p);
      await d.store.savePrefs(user.id, JSON.stringify(p));
      return { ...p, enabled: enabledSlugs(p) };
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
      if (r.kind === "browser") {
        // Raise the cap; the extra minutes are charged as they run.
        const add = Number((body as Record<string, unknown> | null)?.minutes ?? BROWSER_DEFAULT_MINUTES);
        if (!Number.isInteger(add) || add < 1 || r.minutes + add > BROWSER_MAX_MINUTES) throw new RentalError(400, "bad_request", `minutes: a whole number; a session runs at most ${BROWSER_MAX_MINUTES} minutes`);
        const cap = Math.ceil((r.minutes + add) / BROWSER_BLOCK_MINUTES) * BROWSER_BLOCK_MINUTES;
        if (await admin(r.coinpay_sub)) {
          return view((await d.store.update(r.id, { minutes: cap, minutes_paid: cap, expires_at: iso(Date.parse(r.started_at!) + cap * MINUTE_MS) }))!);
        }
        return view((await d.store.update(r.id, { minutes: cap }))!);
      }
      const days = Number((body as Record<string, unknown> | null)?.days ?? 1);
      if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new RentalError(400, "bad_request", `days: a whole number from 1 to ${MAX_DAYS}`);
      const left = Math.max(0, Date.parse(r.expires_at ?? "") - now().getTime());
      if (left + days * DAY_MS > (MAX_DAYS + 1) * DAY_MS) throw new RentalError(400, "too_long", `a rental runs at most ${MAX_DAYS} days ahead`);
      const c = await chargeDays(r, days, `x${r.days_paid}`);
      if (c.paid === 0) throw new RentalError(402, "insufficient_balance", `not enough balance for ${days} more day(s) at $${priceOf(r)}/day`, { balance_usd: c.balance, top_up_url: d.topUpUrl, reason: c.reason });
      const out = await d.store.update(r.id, {
        days: r.days + c.paid,
        days_paid: r.days_paid + c.paid,
        charged_usd: round2(r.charged_usd + c.usd),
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
    async hostPoll(peer: string, hostState: HostState): Promise<{ rentals: Desired[] }> {
      let state = hostState;
      const house = d.hosts().includes(peer);
      if (!house) {
        // A peer's Mac: only Macs, only from a node linked to its owner's account.
        if (!state.kinds.includes("mac") || !(await (d.peerOwner?.(peer) ?? Promise.resolve(null)))) {
          throw new RentalError(403, "not_a_host", "this node is not a rental host: our own nodes are listed in C0MPUTE_RENT_HOSTS; a Mac can host after `c0mpute node link` and `c0mpute rent host enable mac`");
        }
        state = { ...state, kinds: ["mac"] };
      }
      const t = now();
      await d.store.saveHost({ peer, ready: state.ready, kinds: state.kinds, free: state.free, mac_free: state.mac_free, seen_at: iso(t) });
      const reported = new Map(state.rentals.map((x) => [x.id, x]));
      for (let r of await d.store.forHost(peer)) {
        const rep = reported.get(r.id);
        if (r.kind === "browser" && r.status === "starting" && rep?.status === "running") {
          await startBrowser(r, t, rep.address ?? null);
          continue;
        }
        if (r.kind === "browser" && r.status === "running" && rep?.status === "running") {
          r = await topUpBrowser(r, t);
          if (r.status !== "running") continue;
        }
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
      // Apple SLA: one lessee per Mac, and the host says when it is free (held for a whole paid period).
      let macFree = state.ready && !mine.some((r) => r.kind === "mac") ? state.mac_free : 0;
      if (free > 0) {
        for (const p of await d.store.withStatus(["pending"])) {
          if (free <= 0) break;
          if (!state.kinds.includes(p.kind)) continue;
          if (p.kind === "browser" && d.browserHosts && !d.browserHosts().includes(peer)) continue;
          if (p.kind === "mac" && macFree <= 0) continue;
          const until = p.kind === "browser" ? t.getTime() + BROWSER_START_GRACE_MS : t.getTime() + p.days * DAY_MS;
          const got = await d.store.update(p.id, { status: "starting", host_peer: peer, assigned_at: iso(t), expires_at: iso(until) }, ["pending"]);
          if (got?.status === "starting" && got.host_peer === peer) {
            free--;
            if (p.kind === "mac") macFree--;
          }
        }
      }
      const out: Desired[] = [];
      for (const r of await d.store.forHost(peer)) {
        const exp = Math.floor(Date.parse(r.expires_at ?? iso(t.getTime() + r.days * DAY_MS)) / 1000);
        const base = { id: r.id, kind: r.kind, expires: exp };
        if (r.status === "stopping") out.push({ ...base, action: "stop" });
        else {
          const ext = r.kind === "browser" ? readPrefs(r.extensions) : null;
          out.push({
            ...base,
            action: "run",
            ...(r.ssh_key ? { ssh_key: r.ssh_key } : {}),
            ...(r.password ? { password: r.password } : {}),
            ...(ext?.on.length ? { extensions: ext.on } : {}),
            ...(ext?.off.length ? { extensions_off: ext.off } : {}),
          });
        }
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
