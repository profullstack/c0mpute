// Rent-a-shell / rent-a-desktop rentals (DIP 0038) and browser sessions
// (DIP 0041) in the site's SQLite Cloud database, against the two-method Sql
// interface (tests run it on bun:sqlite).

import type { Row, Sql } from "../chat/store";

export const RENTALS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS rentals (
     id           TEXT PRIMARY KEY,
     user_id      TEXT NOT NULL,
     coinpay_sub  TEXT NOT NULL,
     kind         TEXT NOT NULL,
     status       TEXT NOT NULL,
     days         INTEGER NOT NULL,
     days_paid    INTEGER NOT NULL DEFAULT 0,
     charged_usd  REAL NOT NULL DEFAULT 0,
     ssh_key      TEXT,
     password     TEXT,
     host_peer    TEXT,
     address      TEXT,
     error        TEXT,
     created_at   TEXT NOT NULL,
     assigned_at  TEXT,
     started_at   TEXT,
     expires_at   TEXT,
     ended_at     TEXT,
     updated_at   TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS idx_rentals_user ON rentals(user_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_rentals_status ON rentals(status, host_peer)`,
  // The last signed poll from each rental host: what it offers and has room for (rent-a-mac availability).
  `CREATE TABLE IF NOT EXISTS rent_hosts (
     peer      TEXT PRIMARY KEY,
     ready     INTEGER NOT NULL DEFAULT 0,
     kinds     TEXT NOT NULL DEFAULT '',
     free      INTEGER NOT NULL DEFAULT 0,
     mac_free  INTEGER NOT NULL DEFAULT 0,
     seen_at   TEXT NOT NULL
   )`,
  // A person's browser plugins (TronBrowser store slugs, {on, off} JSON), copied onto each new browser session.
  `CREATE TABLE IF NOT EXISTS rent_prefs (
     user_id     TEXT PRIMARY KEY,
     extensions  TEXT NOT NULL DEFAULT '',
     updated_at  TEXT NOT NULL
   )`,
  // Rent-a-desktop's free minutes (DIP 0048): minutes granted free per key ("u:<user id>" or
  // "ip:<bucket>") per UTC day.
  `CREATE TABLE IF NOT EXISTS rent_free_minutes (
     key      TEXT NOT NULL,
     day      TEXT NOT NULL,
     minutes  INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (key, day)
   )`,
];

/**
 * Columns added after the table shipped (browser sessions, DIP 0041). Each
 * runs once per process; "duplicate column" means it already ran.
 * minutes: the session's cap; minutes_paid: charged so far; egress: direct.
 */
export const RENTALS_MIGRATIONS = [
  `ALTER TABLE rentals ADD COLUMN minutes INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE rentals ADD COLUMN minutes_paid INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE rentals ADD COLUMN egress TEXT`,
  // Rent-a-mac (DIP 0044): the daily price it was sold at (0 on older rows: $5),
  // and the license terms the renter accepted (version + time).
  `ALTER TABLE rentals ADD COLUMN price_usd_per_day REAL NOT NULL DEFAULT 0`,
  `ALTER TABLE rentals ADD COLUMN terms TEXT`,
  // Browser sessions: the plugins it starts with ({on, off} store slugs JSON; null: the built-in ones).
  `ALTER TABLE rentals ADD COLUMN extensions TEXT`,
  // Metered desktops (DIP 0048): the hourly rate agreed with the host (0 until one takes it), the
  // most the renter will pay per hour, the free minutes granted to this rental so far, and the
  // caller's IP bucket (the second key its free minutes count against).
  `ALTER TABLE rentals ADD COLUMN usd_per_hour REAL NOT NULL DEFAULT 0`,
  `ALTER TABLE rentals ADD COLUMN max_usd_per_hour REAL NOT NULL DEFAULT 0`,
  `ALTER TABLE rentals ADD COLUMN free_minutes INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE rentals ADD COLUMN ip_bucket TEXT`,
  // A host's asking price for a desktop, USD per hour (null: the default rate).
  `ALTER TABLE rent_hosts ADD COLUMN desktop_usd_per_hour REAL`,
  // 1 when the host is one of ours: listed in C0MPUTE_RENT_HOSTS or linked to one of our accounts.
  `ALTER TABLE rent_hosts ADD COLUMN house INTEGER NOT NULL DEFAULT 0`,
  // VM desktops (DIP 0049): the desktop environment the renter picked (null: the container
  // desktop), their user name in the VM, and the environments a host has ready.
  `ALTER TABLE rentals ADD COLUMN desktop TEXT`,
  `ALTER TABLE rentals ADD COLUMN vm_user TEXT`,
  `ALTER TABLE rent_hosts ADD COLUMN desktops TEXT NOT NULL DEFAULT ''`,
  // Whether peers can dial the host directly (1), only through a relay (0), or unknown (null), issue #799.
  `ALTER TABLE rent_hosts ADD COLUMN direct INTEGER`,
  // Where the login details go when the rental is up, and when they went.
  `ALTER TABLE rentals ADD COLUMN notify_email TEXT`,
  `ALTER TABLE rentals ADD COLUMN notified_at TEXT`,
];

/** w3bs: a W3BS OS box, the shell contract on the w3bs.org/os:shell image. */
export type RentalKind = "shell" | "desktop" | "browser" | "mac" | "w3bs";
/**
 * pending: paid for nothing yet, waiting for a host. starting: handed to a
 * host. running: up and charged. stopping: the renter ended it, the host has
 * not confirmed. stopped / expired / failed: over.
 */
export type RentalStatus = "pending" | "starting" | "running" | "stopping" | "stopped" | "expired" | "failed";
export const ACTIVE: RentalStatus[] = ["pending", "starting", "running", "stopping"];

export type Rental = {
  id: string;
  user_id: string;
  /** "" when the renter has no CoinPay account linked (a desktop on free minutes, DIP 0048). */
  coinpay_sub: string;
  kind: RentalKind;
  status: RentalStatus;
  days: number;
  days_paid: number;
  charged_usd: number;
  /**
   * Browser sessions: the cap in minutes, and the minutes charged so far. 0 for boxes.
   * Metered desktops (DIP 0048) use the same pair: the cap, and the minutes granted so far
   * (free and paid); a desktop row with minutes 0 is an older one sold by the day.
   */
  minutes: number;
  minutes_paid: number;
  /** Metered desktops: the agreed hourly rate (0 until a host takes it) and the renter's cap on it. */
  usd_per_hour: number;
  max_usd_per_hour: number;
  /** Metered desktops: free minutes granted to this rental so far. */
  free_minutes: number;
  /** Metered desktops: the IP bucket its free minutes also count against (null: none known). */
  ip_bucket: string | null;
  /** Browser sessions: "direct" (Scallion egress is not offered yet). */
  egress: string | null;
  /** The daily price it was sold at; 0 on rows from before it was stored ($5). */
  price_usd_per_day: number;
  /** Macs: the license terms the renter accepted, "<version>:<time>". */
  terms: string | null;
  /** Browser sessions: the plugins it starts with, {on, off} JSON (see extensions.ts). */
  extensions: string | null;
  /** VM desktops (DIP 0049): "xfce", "kde" or "gnome"; null is the container desktop. */
  desktop: string | null;
  /** The renter's user name on the box: random for each rental (shells, Macs, VM desktops). */
  vm_user: string | null;
  /** The address the renter gave for the login details (null: their confirmed alert address, if any). */
  notify_email: string | null;
  /** When the login details were emailed (null: not yet). */
  notified_at: string | null;
  ssh_key: string | null;
  password: string | null;
  host_peer: string | null;
  address: string | null;
  error: string | null;
  created_at: string;
  assigned_at: string | null;
  started_at: string | null;
  expires_at: string | null;
  ended_at: string | null;
  updated_at: string;
};

const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const toRental = (r: Row): Rental => ({
  id: String(r.id),
  user_id: String(r.user_id),
  coinpay_sub: String(r.coinpay_sub),
  kind: String(r.kind) as RentalKind,
  status: String(r.status) as RentalStatus,
  days: Number(r.days),
  days_paid: Number(r.days_paid ?? 0),
  charged_usd: Number(r.charged_usd ?? 0),
  minutes: Number(r.minutes ?? 0),
  minutes_paid: Number(r.minutes_paid ?? 0),
  usd_per_hour: Number(r.usd_per_hour ?? 0),
  max_usd_per_hour: Number(r.max_usd_per_hour ?? 0),
  free_minutes: Number(r.free_minutes ?? 0),
  ip_bucket: s(r.ip_bucket),
  egress: s(r.egress),
  price_usd_per_day: Number(r.price_usd_per_day ?? 0),
  terms: s(r.terms),
  extensions: s(r.extensions),
  desktop: s(r.desktop),
  vm_user: s(r.vm_user),
  notify_email: s(r.notify_email),
  notified_at: s(r.notified_at),
  ssh_key: s(r.ssh_key),
  password: s(r.password),
  host_peer: s(r.host_peer),
  address: s(r.address),
  error: s(r.error),
  created_at: String(r.created_at),
  assigned_at: s(r.assigned_at),
  started_at: s(r.started_at),
  expires_at: s(r.expires_at),
  ended_at: s(r.ended_at),
  updated_at: String(r.updated_at),
});

const COLS = ["user_id", "coinpay_sub", "kind", "status", "days", "days_paid", "charged_usd", "minutes", "minutes_paid", "usd_per_hour", "max_usd_per_hour", "free_minutes", "ip_bucket", "egress", "price_usd_per_day", "terms", "extensions", "desktop", "vm_user", "notify_email", "notified_at", "ssh_key", "password", "host_peer", "address", "error", "created_at", "assigned_at", "started_at", "expires_at", "ended_at", "updated_at"] as const;

export type RentHost = { peer: string; ready: boolean; kinds: string[]; free: number; mac_free: number; seen_at: string; /** Asking price for a desktop, USD per hour (null: the default). */ desktop_usd_per_hour?: number | null; /** One of ours: listed in C0MPUTE_RENT_HOSTS or linked to one of our accounts. */ house?: boolean; /** VM desktops ready on it (DIP 0049). */ desktops?: string[]; /** Dialable directly (true), only through a relay (false), unknown (null): issue #799. */ direct?: boolean | null };

export function createRentalsStore(sql: Sql) {
  let ready: Promise<void> | null = null;
  const ensure = () =>
    (ready ??= (async () => {
      for (const q of RENTALS_SCHEMA) await sql.run(q);
      for (const q of RENTALS_MIGRATIONS) {
        await sql.run(q).catch((e: unknown) => {
          if (!/duplicate column/i.test(String((e as Error)?.message ?? e))) throw e;
        });
      }
    })().catch((e) => {
      ready = null;
      throw e;
    }));
  const one = async (q: string, p: unknown[]) => {
    const r = await sql.all(q, p);
    return r[0] ? toRental(r[0]) : null;
  };
  return {
    ensure,
    async insert(r: Rental): Promise<Rental> {
      await ensure();
      await sql.run(`INSERT INTO rentals (id, ${COLS.join(", ")}) VALUES (?, ${COLS.map(() => "?").join(", ")})`, [r.id, ...COLS.map((c) => r[c])]);
      return (await this.get(r.id))!;
    },
    async get(id: string): Promise<Rental | null> {
      await ensure();
      return one(`SELECT * FROM rentals WHERE id = ?`, [id]);
    },
    async forUser(userId: string, limit = 50): Promise<Rental[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM rentals WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`, [userId, limit])).map(toRental);
    },
    async withStatus(statuses: RentalStatus[]): Promise<Rental[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM rentals WHERE status IN (${statuses.map(() => "?").join(", ")}) ORDER BY created_at`, statuses)).map(toRental);
    },
    async forHost(peer: string): Promise<Rental[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM rentals WHERE host_peer = ? AND status IN ('starting', 'running', 'stopping') ORDER BY created_at`, [peer])).map(toRental);
    },
    /** Record a host's latest poll. */
    async saveHost(h: RentHost): Promise<void> {
      await ensure();
      await sql.run(
        `INSERT INTO rent_hosts (peer, ready, kinds, free, mac_free, seen_at, desktop_usd_per_hour, house, desktops, direct) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(peer) DO UPDATE SET ready = excluded.ready, kinds = excluded.kinds, free = excluded.free, mac_free = excluded.mac_free, seen_at = excluded.seen_at, desktop_usd_per_hour = excluded.desktop_usd_per_hour, house = excluded.house, desktops = excluded.desktops, direct = excluded.direct`,
        [h.peer, h.ready ? 1 : 0, h.kinds.join(","), h.free, h.mac_free, h.seen_at, h.desktop_usd_per_hour ?? null, h.house ? 1 : 0, (h.desktops ?? []).join(","), h.direct === true ? 1 : h.direct === false ? 0 : null],
      );
    },
    /** A person's saved browser plugins (raw JSON, or null when never set). */
    async prefs(userId: string): Promise<string | null> {
      await ensure();
      const r = await sql.all(`SELECT extensions FROM rent_prefs WHERE user_id = ?`, [userId]);
      return r[0] ? String(r[0].extensions ?? "") || null : null;
    },
    async savePrefs(userId: string, extensions: string): Promise<void> {
      await ensure();
      await sql.run(
        `INSERT INTO rent_prefs (user_id, extensions, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET extensions = excluded.extensions, updated_at = excluded.updated_at`,
        [userId, extensions, new Date().toISOString()],
      );
    },
    async hosts(): Promise<RentHost[]> {
      await ensure();
      return (await sql.all(`SELECT * FROM rent_hosts ORDER BY seen_at DESC LIMIT 200`, [])).map((r) => ({
        peer: String(r.peer),
        ready: Number(r.ready) === 1,
        kinds: String(r.kinds ?? "").split(",").filter(Boolean),
        free: Number(r.free ?? 0),
        mac_free: Number(r.mac_free ?? 0),
        seen_at: String(r.seen_at),
        desktop_usd_per_hour: r.desktop_usd_per_hour === null || r.desktop_usd_per_hour === undefined ? null : Number(r.desktop_usd_per_hour),
        house: Number(r.house ?? 0) === 1,
        desktops: String(r.desktops ?? "").split(",").filter(Boolean),
        direct: r.direct === null || r.direct === undefined ? null : Number(r.direct) === 1,
      }));
    },
    /** Free desktop minutes: add `n` to a key's count for a UTC day; returns the new count. */
    async takeFree(key: string, day: string, n: number): Promise<number> {
      await ensure();
      await sql.run(
        `INSERT INTO rent_free_minutes (key, day, minutes) VALUES (?, ?, ?)
         ON CONFLICT (key, day) DO UPDATE SET minutes = minutes + excluded.minutes`,
        [key, day, n],
      );
      return this.freeUsed(key, day);
    },
    async untakeFree(key: string, day: string, n: number): Promise<void> {
      await ensure();
      await sql.run(`UPDATE rent_free_minutes SET minutes = MAX(0, minutes - ?) WHERE key = ? AND day = ?`, [n, key, day]);
    },
    async freeUsed(key: string, day: string): Promise<number> {
      await ensure();
      const r = await sql.all(`SELECT minutes FROM rent_free_minutes WHERE key = ? AND day = ?`, [key, day]);
      return Number(r[0]?.minutes ?? 0);
    },
    /** Write the changed fields; `expect` (when given) must still be the row's status. */
    async update(id: string, patch: Partial<Omit<Rental, "id">>, expect?: RentalStatus[]): Promise<Rental | null> {
      await ensure();
      const keys = Object.keys(patch).filter((k) => (COLS as readonly string[]).includes(k)) as (typeof COLS)[number][];
      if (!keys.includes("updated_at")) {
        keys.push("updated_at");
        (patch as Record<string, unknown>).updated_at = new Date().toISOString();
      }
      const where = expect?.length ? ` AND status IN (${expect.map(() => "?").join(", ")})` : "";
      await sql.run(`UPDATE rentals SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?${where}`, [...keys.map((k) => (patch as Record<string, unknown>)[k] ?? null), id, ...(expect ?? [])]);
      return this.get(id);
    },
  };
}

export type RentalsStore = ReturnType<typeof createRentalsStore>;
