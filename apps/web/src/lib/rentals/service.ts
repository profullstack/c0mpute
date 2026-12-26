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
//
// A desktop is different (DIP 0048): 60 free minutes a day, then metered in
// 5-minute blocks at the host's hourly rate, and it goes to the cheapest ready
// host at or under the renter's price. See the DESKTOP_* constants below.

import { randomBytes } from "node:crypto";
import { DEFAULT_HOUSE_FEE_RATE, splitHouseFee } from "../billing/house-fee";
import { browseLink, controlToken, viewToken } from "./browser";
import { accessToken, desktopLink } from "./desktop";
import { enabledSlugs, type ExtensionPrefs, parsePrefs, readPrefs } from "./extensions";
import { proxyCommand, shellToken, sshCommand } from "./shell";
import { ACTIVE, type RentHost, type Rental, type RentalKind, type RentalsStore } from "./store";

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
/**
 * Kinds reached over SSH with the renter's public key: at a public host:port, and
 * (issue #725) over the c0mpute network through `c0mpute rent ssh-proxy`.
 */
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

// Rent-a-desktop (DIP 0048): free for DESKTOP_FREE_MINUTES_PER_DAY minutes a
// UTC day (counted per account and per IP bucket), then pay as you go at the
// host's hourly rate, in the same 5-minute blocks as a browser session, each
// paid block one idempotent charge (desk:<id>:b<n>). The renter sets a cap in
// minutes and the most they will pay per hour; the cheapest ready host at or
// under that price takes the order and its rate is the price.
export const DESKTOP_FREE_MINUTES_PER_DAY = 60;
/** A host that reports no rate, and a renter who names no price: the old $5/day, rounded. */
export const DESKTOP_DEFAULT_USD_PER_HOUR = 0.2;
export const DESKTOP_BLOCK_MINUTES = BROWSER_BLOCK_MINUTES;
export const DESKTOP_MIN_MINUTES = 5;
export const DESKTOP_MAX_MINUTES = MAX_DAYS * 1440;
export const DESKTOP_DEFAULT_MINUTES = 120;
/**
 * How fresh another host's poll must be to outbid the polling host, and how
 * long an order waits for the cheapest host before any host under the
 * renter's price may take it.
 */
export const DESKTOP_MATCH_MS = 90_000;
/** A usable hourly rate: a finite number above 0 and at most $100. */
export const validRate = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0 && n <= 100;
/** One block at an hourly rate. */
export const desktopBlockUsd = (usdPerHour: number) => round6((usdPerHour / 60) * DESKTOP_BLOCK_MINUTES);
/** A desktop sold by the minute. A desktop row with no minute cap is an older one sold by the day: it keeps the day rules. */
export const metered = (r: Pick<Rental, "kind" | "minutes">) => r.kind === "desktop" && r.minutes > 0;
/** The most this order pays per hour. */
export const desktopCap = (r: Pick<Rental, "max_usd_per_hour">) => (validRate(r.max_usd_per_hour) ? r.max_usd_per_hour : DESKTOP_DEFAULT_USD_PER_HOUR);
/**
 * VM desktops (DIP 0049): the renter picks the environment and gets a whole VM
 * of their own (QEMU/KVM on the host), logged in as a normal user with
 * passwordless sudo. Keep in step with VM_FLAVORS in node c0mpute-core/src/rent.rs.
 */
export const DESKTOP_FLAVORS = ["xfce", "kde", "gnome"] as const;
export type DesktopFlavor = (typeof DESKTOP_FLAVORS)[number];
export const DESKTOP_FLAVOR_INFO: Record<DesktopFlavor, string> = { xfce: "Xfce: light and fast", kde: "KDE Plasma", gnome: "GNOME" };
/** The `desktop` field of an order: a flavor, null for the container desktop, or undefined when it is not one. */
export function desktopFlavor(raw: unknown): DesktopFlavor | null | undefined {
  if (raw === undefined || raw === null || raw === "" || raw === "container") return null;
  return typeof raw === "string" && (DESKTOP_FLAVORS as readonly string[]).includes(raw.toLowerCase()) ? (raw.toLowerCase() as DesktopFlavor) : undefined;
}
/** Names a renter may not take (the node keeps the same list): system and setup accounts on the images and macOS. */
export const RESERVED_USERS = new Set([
  "root", "admin", "administrator", "daemon", "bin", "sys", "sync", "games", "man", "lp", "mail", "news", "uucp", "proxy",
  "www-data", "backup", "list", "irc", "gnats", "nobody", "nogroup", "sshd", "messagebus", "polkitd", "systemd-network",
  "systemd-resolve", "systemd-timesync", "guest", "abc", "operator", "adm", "halt", "shutdown", "ftp", "postfix", "ntp",
  "staff", "wheel", "users", "everyone", "c0mpute",
]);
/**
 * The renter's user name on what they rent (VM desktops, Macs, shells): their
 * account's username when it has one the guest accepts (a lowercase letter, then
 * letters, digits, _ or -, at most 32, not a reserved account), else `c0-` and six
 * characters of their account id. Never the host owner's account, never shared.
 */
/**
 * A user name for one rental: `c0` and six random letters and digits. Random, so
 * no two renters share a name and the host never learns who rented the box.
 */
export function rentalUser(): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  return "c0" + Array.from(randomBytes(6), (b) => abc[b % abc.length]).join("");
}
/** An address for the login details: one plain address, at most 254 characters. */
export function validNotifyEmail(v: unknown): v is string {
  return typeof v === "string" && v.length <= 254 && /^[^\s@<>(),;:"]{1,64}@[a-z0-9.-]+\.[a-z]{2,}$/i.test(v.trim()) && !v.includes("..");
}
export function vmUser(name: string | null | undefined, userId: string): string {
  const clean = (name ?? "").toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32);
  if (/^[a-z]/.test(clean) && !RESERVED_USERS.has(clean)) return clean;
  const tail = userId.toLowerCase().replace(/[^a-z0-9]/g, "").slice(-6);
  return tail ? `c0-${tail}` : USER;
}

/** A host's asking price for a desktop (an older node reports none: the default). */
export const hostDesktopRate = (h: Pick<RentHost, "desktop_usd_per_hour">) => (validRate(h.desktop_usd_per_hour) ? h.desktop_usd_per_hour : DESKTOP_DEFAULT_USD_PER_HOUR);

/** A desktop's minute cap: a whole number in range, rounded up to a whole block. */
export function desktopMinutes(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < DESKTOP_MIN_MINUTES || n > DESKTOP_MAX_MINUTES) return null;
  return Math.ceil(n / DESKTOP_BLOCK_MINUTES) * DESKTOP_BLOCK_MINUTES;
}

/**
 * Whether peers can dial a host directly, from its poll (issue #799): what the
 * node says (`direct`, newer nodes), else true when it declared a public
 * address (`host`), else unknown. A host reached only through a relay carries
 * a desktop's VNC over a circuit with seconds of round trip and a byte cap.
 */
export const hostDirect = (s: Pick<HostState, "direct" | "host">): boolean | null => (typeof s.direct === "boolean" ? s.direct : s.host ? true : null);

/**
 * May the polling host take this pending desktop order? Its rate must be at
 * or under the renter's price, and no other eligible host may beat it.
 * A host peers can dial directly beats one that is relayed or unknown
 * (issue #799: a relayed home host stalled the VNC handshake), and within the
 * same reachability the cheaper host wins (equal rates: first to poll wins).
 * `hosts` are the last polls of the allowed hosts; another host is eligible
 * when it is ready, offers desktops, reported room, polled within
 * DESKTOP_MATCH_MS and is at or under the price. An order that has waited
 * longer than DESKTOP_MATCH_MS goes to any host at or under the price, so a
 * host that never comes back cannot starve it.
 */
export function desktopHostFor(order: Pick<Rental, "created_at" | "max_usd_per_hour">, polling: { peer: string; rate: number; direct?: boolean | null }, hosts: RentHost[], now: number): boolean {
  const cap = desktopCap(order);
  if (!(polling.rate <= cap)) return false;
  if (now - Date.parse(order.created_at) > DESKTOP_MATCH_MS) return true;
  const mine = polling.direct === true;
  return !hosts.some((h) => {
    if (h.peer === polling.peer || !h.ready || !h.kinds.includes("desktop") || h.free <= 0) return false;
    if (now - Date.parse(h.seen_at) > DESKTOP_MATCH_MS) return false;
    const rate = hostDesktopRate(h);
    if (!(rate <= cap)) return false;
    const theirs = h.direct === true;
    if (theirs !== mine) return theirs;
    return rate < polling.rate;
  });
}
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
    blurb: "A macOS VM on a real Apple silicon Mac for building, testing and developer tools, on your phone or in any browser over the c0mpute network.",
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
    specs: "1 vCPU, 2 GiB RAM, TronBrowser 3.24 (tronbrowser.dev build, Chromium engine), CDP over the c0mpute network",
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

/** ip_bucket: the caller's IP bucket (chat/server clientIp), the second key a desktop's free minutes count against. */
export type Buyer = { id: string; coinpay_sub: string | null; ip_bucket?: string | null; /** The account's username, for the user in a VM desktop. */ name?: string | null };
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
  /** Extra hosts that take browser sessions; any host with a public address takes them anyway. */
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
  /**
   * Email the renter their login details once the rental is up: the random user name,
   * the password, the address and how to connect. Called once per rental (notified_at).
   */
  notifyRunning?: (r: Rental, details: RentalView) => Promise<void>;
  /**
   * True when this node is linked (`c0mpute node link`) to one of our own (admin) accounts.
   * Such a node is a house host without being listed in C0MPUTE_RENT_HOSTS, so setting up a
   * new machine of ours needs no change on the site.
   */
  houseOwned?: (peer: string) => Promise<boolean>;
  /** True once Apple has been given the advance notice its license asks of a lessor. */
  macLeasing?: () => boolean;
  /** Free desktop minutes per account (and per IP bucket) per UTC day; 0: no free tier. Default DESKTOP_FREE_MINUTES_PER_DAY. */
  desktopFreeMinutes?: () => number;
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
  // A Mac is reached the same way (its VM's Screen Sharing), signing in as the
  // renter's own user (c0 on a host from before own user names).
  const vnc = r.kind === "desktop" || r.kind === "mac";
  const user = r.kind === "mac" ? (r.vm_user ?? MAC_USER) : undefined;
  const login = sshKind(r.kind) ? (r.vm_user ?? USER) : USER;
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
  // A shell over the c0mpute network (issue #725): its host's peer id and the
  // stream token. Older orders have no secret and keep their public address only.
  const ssh =
    sshKind(r.kind) && live && r.host_peer && r.password
      ? { host: r.host_peer, token: shellToken(r.id, r.password), proxy_command: proxyCommand(r.id), command: sshCommand(r.id, login) }
      : null;
  const connect =
    r.kind === "browser" ? (brow?.link ?? null) : vnc ? (desk?.link ?? null) : !live ? null : h ? `ssh -p ${h.port} ${login}@${h.host}` : (ssh?.command ?? null);
  return {
    id: r.id,
    kind: r.kind,
    status: r.status,
    days: r.days,
    days_paid: r.days_paid,
    price_usd_per_day: metered(r) ? round2(24 * (r.usd_per_hour > 0 ? r.usd_per_hour : desktopCap(r))) : priceOf(r),
    charged_usd: r.charged_usd,
    created_at: r.created_at,
    started_at: r.started_at,
    expires_at: r.expires_at,
    ended_at: r.ended_at,
    address: live ? r.address : null,
    user: user ?? r.vm_user ?? USER,
    // A VM desktop (DIP 0049): which environment, and that the user has root there.
    ...(r.kind === "desktop" ? { desktop_env: r.desktop ?? "xfce", vm: !!r.desktop, sudo: !!r.desktop } : {}),
    connect,
    ...(vnc && ACTIVE.includes(r.status) ? { password: r.password } : {}),
    ...(desk ? { desktop: desk } : {}),
    ...(ssh ? { ssh } : {}),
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
    ...(metered(r)
      ? {
          // The agreed rate (null until a host takes it), the renter's price cap, the minute
          // cap, the minutes granted so far (free and paid) and how many of those were free.
          usd_per_hour: r.usd_per_hour > 0 ? r.usd_per_hour : null,
          max_usd_per_hour: desktopCap(r),
          block_minutes: DESKTOP_BLOCK_MINUTES,
          minutes: r.minutes,
          minutes_paid: r.minutes_paid,
          minutes_cap: r.minutes,
          minutes_used: r.minutes_paid,
          free_minutes_used: r.free_minutes,
          /** Free minutes the caller has left today (set by the service, not stored on the rental). */
          free_minutes_today_left: undefined as number | undefined,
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
  /** Asking prices, USD per hour (DIP 0048); none: the default rate. */
  rates?: { desktop?: number };
  /** VM desktops ready on this host (DIP 0049). */
  desktops?: string[];
  /** This node carries SSH over the c0mpute network (issue #725): it may host shells with no public address. */
  ssh_net?: boolean;
  /** This node gives each renter a user name of their own on shells and Macs (absent on older nodes: c0). */
  users?: boolean;
  /** Peers can dial this node directly (true) or only through a relay (false); absent on older nodes (issue #799). */
  direct?: boolean | null;
  rentals: { id: string; status: string; address?: string | null; expires?: number | null; error?: string | null }[];
};

export function parseHostState(raw: unknown): HostState | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const rentals = Array.isArray(o.rentals) ? o.rentals : [];
  const rates = o.rates && typeof o.rates === "object" ? (o.rates as Record<string, unknown>) : {};
  return {
    ready: o.ready === true,
    reason: typeof o.reason === "string" ? o.reason.slice(0, 300) : null,
    host: typeof o.host === "string" ? o.host.slice(0, 255) : null,
    kinds: Array.isArray(o.kinds) ? o.kinds.filter((k): k is string => typeof k === "string").slice(0, 8) : [],
    free: Math.max(0, Math.min(1000, Number(o.free) || 0)),
    mac_free: Math.max(0, Math.min(1, Number(o.mac_free) || 0)),
    rates: validRate(rates.desktop) ? { desktop: rates.desktop } : {},
    desktops: Array.isArray(o.desktops) ? o.desktops.filter((k): k is string => typeof k === "string" && (DESKTOP_FLAVORS as readonly string[]).includes(k)).slice(0, 8) : [],
    ssh_net: o.ssh_net === true,
    users: o.users === true,
    direct: typeof o.direct === "boolean" ? o.direct : null,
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
  /** VM desktops: the environment to boot. The renter's user name on desktops, Macs and shells. */
  desktop?: string;
  user?: string;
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

  const admin = async (sub: string) => (sub && d.isAdmin ? await d.isAdmin(sub).catch(() => false) : false);

  // Free desktop minutes (DIP 0048), per UTC day, counted against the account
  // and, when known, the IP bucket the order came from.
  const allowance = () => {
    const n = d.desktopFreeMinutes?.() ?? DESKTOP_FREE_MINUTES_PER_DAY;
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  };
  const utcDay = (t: Date) => iso(t).slice(0, 10);
  const ipOf = (user: Buyer) => (typeof user.ip_bucket === "string" && user.ip_bucket && user.ip_bucket !== "unknown" ? user.ip_bucket.slice(0, 64) : null);
  const freeKeys = (userId: string, ip: string | null) => [`u:${userId}`, ...(ip ? [`ip:${ip}`] : [])];
  /** Free minutes left today (a peek: nothing is taken). */
  async function freeLeft(userId: string, ip: string | null, t = now()): Promise<number> {
    const a = allowance();
    if (a <= 0) return 0;
    let used = 0;
    for (const k of freeKeys(userId, ip)) used = Math.max(used, await d.store.freeUsed(k, utcDay(t)));
    return Math.max(0, a - used);
  }
  /** Take one free block: it is free only when every key stays within the allowance; else nothing is taken. */
  async function takeFreeBlock(r: Rental, t: Date): Promise<boolean> {
    const a = allowance();
    if (a <= 0) return false;
    const day = utcDay(t);
    const taken: string[] = [];
    let ok = true;
    for (const k of freeKeys(r.user_id, r.ip_bucket)) {
      taken.push(k);
      if ((await d.store.takeFree(k, day, DESKTOP_BLOCK_MINUTES)) > a) {
        ok = false;
        break;
      }
    }
    if (!ok) for (const k of taken) await d.store.untakeFree(k, day, DESKTOP_BLOCK_MINUTES);
    return ok;
  }
  const noFunds = () => `free minutes used up and no balance: add funds at ${d.topUpUrl} to keep a desktop running`;

  /**
   * Grant a desktop its next 5-minute block: free while today's allowance
   * lasts, else one idempotent charge at the agreed rate. `funds: true` when
   * it failed for want of an account or balance (not a billing outage).
   */
  async function grantDesktopBlock(r: Rental, t: Date): Promise<{ ok: true; free: boolean; usd: number } | { ok: false; reason: string; funds: boolean }> {
    if (await takeFreeBlock(r, t)) return { ok: true, free: true, usd: 0 };
    if (!r.coinpay_sub) return { ok: false, reason: "no CoinPay account linked", funds: true };
    const n = Math.floor(r.minutes_paid / DESKTOP_BLOCK_MINUTES);
    const rate = r.usd_per_hour > 0 ? r.usd_per_hour : DESKTOP_DEFAULT_USD_PER_HOUR;
    const cost = desktopBlockUsd(rate);
    const res = await d.charge(r.coinpay_sub, {
      idem_key: `desk:${r.id}:b${n}`,
      kind: "rent.desktop",
      cost_usd: cost,
      meta: { rental: r.id, block: n, minutes: DESKTOP_BLOCK_MINUTES, usd_per_hour: rate, c0mpute_user: r.user_id, host: r.host_peer },
    });
    if ("error" in res) return { ok: false, reason: res.error, funds: false };
    if (!res.charged) return { ok: false, reason: res.reason, funds: true };
    return { ok: true, free: false, usd: cost };
  }

  /** A metered desktop that came up: its first block (the whole cap for our own accounts). */
  async function startDesktop(r: Rental, t: Date, address: string | null): Promise<void> {
    if (await admin(r.coinpay_sub)) {
      await d.store.update(r.id, { status: "running", started_at: iso(t), minutes_paid: r.minutes, expires_at: iso(t.getTime() + r.minutes * MINUTE_MS), address });
      return;
    }
    const g = await grantDesktopBlock(r, t);
    if (!g.ok) {
      await d.store.update(r.id, { status: "failed", ended_at: iso(t), error: g.funds ? noFunds() : `not charged: ${g.reason}; the desktop was stopped` });
      return;
    }
    await d.store.update(r.id, {
      status: "running",
      started_at: iso(t),
      minutes_paid: DESKTOP_BLOCK_MINUTES,
      free_minutes: g.free ? DESKTOP_BLOCK_MINUTES : 0,
      charged_usd: g.usd,
      expires_at: iso(t.getTime() + DESKTOP_BLOCK_MINUTES * MINUTE_MS),
      address,
      error: null,
    });
  }

  /** A running metered desktop near the end of its granted time: the next block (free first), or stop it. */
  async function topUpDesktop(r: Rental, t: Date): Promise<Rental> {
    const left = Date.parse(r.expires_at ?? "") - t.getTime();
    if (!(left < BROWSER_LEAD_MS) || r.minutes_paid >= r.minutes || !r.started_at) return r;
    const g = await grantDesktopBlock(r, t);
    if (!g.ok) {
      // Billing did not answer: try again on the next poll while granted time is left.
      if (!g.funds && left > 0) return r;
      return (await d.store.update(r.id, { status: "stopping", error: g.funds ? noFunds() : `stopped after ${r.minutes_paid} minutes: ${g.reason}` }, ["running"])) ?? r;
    }
    const paid = r.minutes_paid + DESKTOP_BLOCK_MINUTES;
    return (
      (await d.store.update(r.id, {
        minutes_paid: paid,
        free_minutes: r.free_minutes + (g.free ? DESKTOP_BLOCK_MINUTES : 0),
        charged_usd: round6(r.charged_usd + g.usd),
        expires_at: iso(Date.parse(r.started_at) + paid * MINUTE_MS),
      }, ["running"])) ?? r
    );
  }

  /** A rental as its owner sees it: a metered desktop also says how many free minutes are left today. */
  async function show(user: Buyer, r: Rental, left?: number): Promise<RentalView> {
    const v = view(r);
    if (!metered(r)) return v;
    return { ...v, free_minutes_today_left: left ?? (await freeLeft(user.id, ipOf(user))) };
  }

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

  /** The VM desktop environments some ready host of ours offers right now. */
  async function flavorsOffered(): Promise<DesktopFlavor[]> {
    const t = now().getTime();
    const allowed = d.hosts();
    const have = new Set<string>();
    for (const h of await d.store.hosts()) {
      if (!(allowed.includes(h.peer) || h.house === true) || !h.ready || !h.kinds.includes("desktop") || t - Date.parse(h.seen_at) >= HOST_FRESH_MS) continue;
      for (const f of h.desktops ?? []) have.add(f);
    }
    return DESKTOP_FLAVORS.filter((f) => have.has(f));
  }

  async function owned(user: Buyer, id: string): Promise<Rental> {
    const r = RENTAL_ID.test(id) ? await d.store.get(id) : null;
    if (!r || r.user_id !== user.id) throw new RentalError(404, "not_found", `no rental ${id} on this account`);
    return r;
  }

  return {
    async create(user: Buyer, body: unknown): Promise<RentalView> {
      const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
      if (b.email !== undefined && b.email !== null && b.email !== "" && !validNotifyEmail(b.email)) {
        throw new RentalError(400, "bad_request", "email: one email address, where the login details are sent when the box is up");
      }
      const kind = b.kind;
      // A desktop can start on today's free minutes with no CoinPay account (DIP 0048); it is checked below.
      if (!user.coinpay_sub && kind !== "desktop") throw new RentalError(402, "no_account", "rentals are paid from your c0mpute balance: sign in with CoinPay first", { top_up_url: d.topUpUrl });
      if (kind !== "shell" && kind !== "desktop" && kind !== "browser" && kind !== "mac" && kind !== "w3bs") throw new RentalError(400, "bad_request", "kind: shell, desktop, w3bs, mac or browser");
      const sub = user.coinpay_sub ?? "";
      const browser = kind === "browser";
      const desktop = kind === "desktop";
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
      // A desktop is metered: `days` is only read from an older client, as its cap.
      if (!browser && !(desktop && b.days === undefined) && (!Number.isInteger(days) || days < 1 || days > MAX_DAYS)) throw new RentalError(400, "bad_request", `days: a whole number from 1 to ${MAX_DAYS}`);
      let maxRate = 0;
      const flavor = desktopFlavor(b.desktop);
      if (flavor === undefined || (flavor && !desktop)) throw new RentalError(400, "bad_request", `desktop: ${DESKTOP_FLAVORS.join(", ")} (a desktop only), or leave it out`);
      if (flavor) {
        // A VM desktop runs only where the host has that image and KVM: say so now, not after a 30-minute wait.
        const t0 = now().getTime();
        const allowed = d.hosts();
        const offered = (await d.store.hosts()).some((h) => (allowed.includes(h.peer) || h.house === true) && h.ready && h.kinds.includes("desktop") && (h.desktops ?? []).includes(flavor) && t0 - Date.parse(h.seen_at) < HOST_FRESH_MS);
        if (!offered) throw new RentalError(409, "no_host", `no host has the ${flavor} desktop ready right now (nothing charged); try another one, or leave desktop out for the standard Xfce`, { desktops: await flavorsOffered() });
      }
      if (desktop) {
        const m = desktopMinutes(b.minutes !== undefined ? b.minutes : b.days !== undefined ? days * 1440 : DESKTOP_DEFAULT_MINUTES);
        if (m === null) throw new RentalError(400, "bad_request", `minutes: a whole number from ${DESKTOP_MIN_MINUTES} to ${DESKTOP_MAX_MINUTES} (the longest it may run)`);
        minutes = m;
        maxRate = b.max_usd_per_hour === undefined || b.max_usd_per_hour === null ? DESKTOP_DEFAULT_USD_PER_HOUR : Number(b.max_usd_per_hour);
        if (!validRate(maxRate)) throw new RentalError(400, "bad_request", "max_usd_per_hour: the most you will pay per hour, above 0 and at most 100");
      }
      let sshKey: string | null = null;
      if (sshKind(kind)) {
        if (!validSshKey(b.ssh_key)) throw new RentalError(400, "bad_request", "ssh_key: one OpenSSH public key line (ssh-ed25519 AAAA...)");
        sshKey = (b.ssh_key as string).trim();
      }
      const mine = await d.store.forUser(user.id, 100);
      const house = await admin(sub);
      // Our own accounts run our products on these boxes: only the hosts' room limits them.
      if (!house && mine.filter((r) => ACTIVE.includes(r.status)).length >= MAX_ACTIVE_PER_USER) {
        throw new RentalError(429, "too_many", `at most ${MAX_ACTIVE_PER_USER} rentals at once`);
      }
      const ip = ipOf(user);
      // A desktop needs an account and a balance only once today's free minutes are gone.
      const paidNow = !desktop || (!house && (await freeLeft(user.id, ip)) < DESKTOP_BLOCK_MINUTES);
      if (desktop && paidNow && !sub) {
        throw new RentalError(402, "no_account", "today's free desktop minutes are used up: sign in with CoinPay and add funds to keep going", { top_up_url: d.topUpUrl });
      }
      const bal = house || !paidNow ? null : await d.balance(sub);
      if (desktop && bal !== null && bal < desktopBlockUsd(maxRate)) {
        throw new RentalError(402, "insufficient_balance", `today's free desktop minutes are used up and a desktop needs at least $${desktopBlockUsd(maxRate)} on your balance (you have $${bal.toFixed(2)})`, { balance_usd: bal, top_up_url: d.topUpUrl });
      }
      if (browser && bal !== null && bal < blockUsd()) {
        throw new RentalError(402, "insufficient_balance", `a browser session needs at least $${blockUsd()} on your balance (you have $${bal.toFixed(2)})`, { balance_usd: bal, top_up_url: d.topUpUrl });
      }
      if (!browser && !desktop && bal !== null && bal < price) {
        throw new RentalError(402, "insufficient_balance", `a rental needs at least $${price} on your balance (you have $${bal.toFixed(2)})`, { balance_usd: bal, top_up_url: d.topUpUrl });
      }
      const t = iso(now());
      const r = await d.store.insert({
        id: `rent_${randomBytes(12).toString("base64url")}`,
        user_id: user.id,
        coinpay_sub: sub,
        kind,
        status: "pending",
        days: desktop ? 0 : days,
        days_paid: 0,
        charged_usd: 0,
        minutes,
        minutes_paid: 0,
        usd_per_hour: 0,
        max_usd_per_hour: maxRate,
        free_minutes: 0,
        ip_bucket: desktop ? ip : null,
        egress: browser ? "direct" : null,
        ssh_key: sshKey,
        // A shell's secret derives its network SSH token (issue #725); the host gets it, the renter never sees it.
        password: kind === "desktop" || mac ? randomBytes(12).toString("base64url") : browser || sshKind(kind) ? randomBytes(24).toString("base64url") : null,
        price_usd_per_day: browser || desktop ? 0 : price,
        terms: mac ? `${MAC_TERMS_VERSION}:${t}` : null,
        extensions: extensions && (extensions.on.length || extensions.off.length) ? JSON.stringify(extensions) : null,
        desktop: flavor ?? null,
        // A random user name of the renter's own wherever they log in: VM desktops, Macs and shells.
        vm_user: flavor || mac || sshKind(kind) ? rentalUser() : null,
        notify_email: validNotifyEmail(b.email) ? (b.email as string).trim().toLowerCase() : null,
        notified_at: null,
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
      return show(user, r);
    },

    macStatus,

    /** What a desktop costs this person right now: free minutes left today and the cheapest ready host's rate. */
    async desktopStatus(user: Buyer) {
      const t = now().getTime();
      const allowed = d.hosts();
      const rates = (await d.store.hosts())
        .filter((h) => (allowed.includes(h.peer) || h.house === true) && h.ready && h.kinds.includes("desktop") && t - Date.parse(h.seen_at) < HOST_FRESH_MS)
        .map(hostDesktopRate);
      return {
        free_minutes_per_day: allowance(),
        free_minutes_today_left: await freeLeft(user.id, ipOf(user)),
        usd_per_hour: rates.length ? Math.min(...rates) : DESKTOP_DEFAULT_USD_PER_HOUR,
        default_usd_per_hour: DESKTOP_DEFAULT_USD_PER_HOUR,
        block_minutes: DESKTOP_BLOCK_MINUTES,
        // VM desktops a host has ready now: the environments a renter can pick (DIP 0049).
        desktops: await flavorsOffered(),
      };
    },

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
      const rows = await d.store.forUser(user.id);
      const left = rows.some(metered) ? await freeLeft(user.id, ipOf(user)) : 0;
      return Promise.all(rows.map((r) => show(user, r, left)));
    },

    async get(user: Buyer, id: string): Promise<RentalView> {
      return show(user, await owned(user, id));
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
      if (metered(r)) {
        // Raise the minute cap (an older client's `days` counts as days * 1440); nothing is charged by this.
        const b = (body ?? {}) as Record<string, unknown>;
        const add = b.minutes !== undefined ? Number(b.minutes) : b.days !== undefined ? Number(b.days) * 1440 : DESKTOP_DEFAULT_MINUTES;
        if (!Number.isInteger(add) || add < 1 || r.minutes + add > DESKTOP_MAX_MINUTES) throw new RentalError(400, "bad_request", `minutes: a whole number; a desktop runs at most ${DESKTOP_MAX_MINUTES} minutes (${MAX_DAYS} days)`);
        const cap = Math.ceil((r.minutes + add) / DESKTOP_BLOCK_MINUTES) * DESKTOP_BLOCK_MINUTES;
        if (await admin(r.coinpay_sub)) {
          return show(user, (await d.store.update(r.id, { minutes: cap, minutes_paid: cap, expires_at: iso(Date.parse(r.started_at!) + cap * MINUTE_MS) }))!);
        }
        return show(user, (await d.store.update(r.id, { minutes: cap }))!);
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
      if (r.status === "pending") return show(user, (await d.store.update(r.id, { status: "stopped", ended_at: t, error: "stopped before it started (nothing charged)" }, ["pending"]))!);
      if (r.status === "starting" || r.status === "running") return show(user, (await d.store.update(r.id, { status: "stopping" }, ["starting", "running"]))!);
      return show(user, r);
    },

    /**
     * One host poll: apply its reports (charging boxes that came up), hand it
     * new rentals if it has room, and answer what it should run.
     */
    async hostPoll(peer: string, hostState: HostState): Promise<{ rentals: Desired[] }> {
      let state = hostState;
      // Ours: listed in C0MPUTE_RENT_HOSTS, or linked to one of our own accounts.
      const house = d.hosts().includes(peer) || (d.houseOwned ? await d.houseOwned(peer).catch(() => false) : false);
      if (!house) {
        // A peer's Mac: only Macs, only from a node linked to its owner's account.
        if (!state.kinds.includes("mac") || !(await (d.peerOwner?.(peer) ?? Promise.resolve(null)))) {
          throw new RentalError(403, "not_a_host", "this node is not a rental host: our own nodes are listed in C0MPUTE_RENT_HOSTS or linked to one of our accounts; a Mac can host after `c0mpute node link` and `c0mpute rent host enable mac`");
        }
        state = { ...state, kinds: ["mac"] };
      }
      const t = now();
      // This host's asking price for a desktop (an older node reports none: the default).
      const deskRate = state.rates?.desktop ?? DESKTOP_DEFAULT_USD_PER_HOUR;
      const direct = hostDirect(state);
      await d.store.saveHost({ peer, ready: state.ready, kinds: state.kinds, free: state.free, mac_free: state.mac_free, seen_at: iso(t), desktop_usd_per_hour: state.rates?.desktop ?? null, house, desktops: state.desktops ?? [], direct });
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
        if (metered(r) && r.status === "starting" && rep?.status === "running") {
          await startDesktop(r, t, rep.address ?? null);
          continue;
        }
        if (metered(r) && r.status === "running" && rep?.status === "running") {
          r = await topUpDesktop(r, t);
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
          await d.store.update(r.id, { status: r.status === "stopping" ? "stopped" : expired ? "expired" : "stopped", ended_at: iso(t), error: rep.error ?? (metered(r) && r.status === "stopping" ? r.error : null) });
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
      // The allowed hosts' last polls: what a desktop order is matched against (DIP 0048).
      const allowed = d.hosts();
      const known = (await d.store.hosts()).filter((h) => allowed.includes(h.peer) || h.house === true);
      // Old pending rentals nobody took.
      for (const p of await d.store.withStatus(["pending"])) {
        if (t.getTime() - Date.parse(p.created_at) > PENDING_TIMEOUT_MS) {
          // A desktop whose price was under every desktop host's rate says so.
          const desks = metered(p) ? known.filter((h) => h.ready && h.kinds.includes("desktop") && t.getTime() - Date.parse(h.seen_at) < HOST_FRESH_MS) : [];
          const priced = desks.length > 0 && !desks.some((h) => hostDesktopRate(h) <= desktopCap(p));
          const error = priced
            ? `no host was at or under your price of $${desktopCap(p)}/hour (nothing charged); raise the price and try again`
            : "no host was free (nothing charged); try again";
          await d.store.update(p.id, { status: "failed", ended_at: iso(t), error }, ["pending"]);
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
          // Browsers go to any of our hosts with a public address (it reports `host`), with no
          // list to keep: renters browse from that address, so a home node behind NAT (no host)
          // never takes one. C0MPUTE_BROWSER_HOSTS still adds hosts by peer id.
          if (p.kind === "browser" && !state.host && d.browserHosts && !d.browserHosts().includes(peer)) continue;
          if (p.kind === "mac" && macFree <= 0) continue;
          // A host with no public address (it reports ssh_net and no host) takes a shell only
          // with the secret that admits the renter over the c0mpute network (issue #725):
          // an order from before secrets would have no way in there. Older nodes never
          // report a shell kind without a public address.
          if (sshKind(p.kind) && state.ssh_net && !state.host && !p.password) continue;
          // A metered desktop goes to the cheapest ready host at or under the renter's price.
          const desk = metered(p);
          // A VM desktop goes only to a host that has that environment ready, and competes on price only with such hosts.
          if (p.desktop && !(state.desktops ?? []).includes(p.desktop)) continue;
          const rivals = p.desktop ? known.filter((h) => (h.desktops ?? []).includes(p.desktop!)) : known;
          if (desk && !desktopHostFor(p, { peer, rate: deskRate, direct }, rivals, t.getTime())) continue;
          const until = p.kind === "browser" || desk ? t.getTime() + BROWSER_START_GRACE_MS : t.getTime() + p.days * DAY_MS;
          // A shell going to an older node (no ssh_net) drops its secret: that node cannot admit
          // SSH over the c0mpute network, so the renter is shown its public address only.
          const noNet = sshKind(p.kind) && !state.ssh_net ? { password: null } : {};
          // A shell or Mac going to an older node keeps c0: that node makes no other account,
          // and the renter must be told the name that will actually work.
          const noUser = (sshKind(p.kind) || p.kind === "mac") && !state.users ? { vm_user: null } : {};
          const got = await d.store.update(p.id, { status: "starting", host_peer: peer, assigned_at: iso(t), expires_at: iso(until), ...(desk ? { usd_per_hour: deskRate } : {}), ...noNet, ...noUser }, ["pending"]);
          if (got?.status === "starting" && got.host_peer === peer) {
            free--;
            if (p.kind === "mac") macFree--;
          }
        }
      }
      // Rentals of this host that came up since the last poll: send the login details, once.
      if (d.notifyRunning) {
        for (const r of await d.store.forHost(peer)) {
          if (r.status !== "running" || r.notified_at) continue;
          const marked = await d.store.update(r.id, { notified_at: iso(t) }, ["running"]);
          if (!marked?.notified_at) continue;
          await d.notifyRunning(marked, view(marked)).catch(() => {
            // The details are on the renter's rentals page too; a failed email does not stop the rental.
          });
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
            ...(r.kind === "desktop" && r.desktop ? { desktop: r.desktop, user: r.vm_user ?? USER } : {}),
            ...((r.kind === "mac" || sshKind(r.kind)) && r.vm_user ? { user: r.vm_user } : {}),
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
