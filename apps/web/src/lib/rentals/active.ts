// Every active rental on c0mpute in one list: boxes, browsers, Macs, cloud GPUs and the
// AI agents. Our own accounts get the full rows; everyone else gets anonymized ones.
// Neither ever carries a password, an SSH key, a token or a connect link.

import type { Sql } from "../chat/store";
import type { GpuRental, GpuRentalsStore } from "../gpu-cloud/store";
import type { Rental, RentalsStore } from "./store";

export type ActiveKind = Rental["kind"] | "gpu" | "builder" | "marketer" | "dbadmin";

/** What an admin sees. */
export type ActiveRental = {
  id: string;
  kind: ActiveKind;
  what: string;
  status: string;
  user_id: string;
  renter: string | null;
  host: string | null;
  address: string | null;
  usd_per_day: number | null;
  charged_usd: number;
  created_at: string;
  started_at: string | null;
  ends_at: string | null;
};

/** What anyone else sees: no id, renter, host, address, money or exact time. */
export type AnonymousRental = { kind: ActiveKind; what: string; status: "running" | "starting"; age: Age };
export type Age = "under an hour" | "under a day" | "under a week" | "over a week";

const AGENTS = [
  { kind: "builder", table: "builders", what: "AI builder" },
  { kind: "marketer", table: "marketers", what: "AI marketer" },
  { kind: "dbadmin", table: "dbadmins", what: "AI database admin" },
] as const;
const ENVS: Record<string, string> = { kde: "KDE", gnome: "GNOME", xfce: "Xfce" };
const NAMES: Record<string, string> = { shell: "Linux shell", w3bs: "W3BS OS box", mac: "Mac", browser: "Browser" };
const cents = (x: number) => Math.round(x * 100) / 100;

const box = (r: Rental): ActiveRental => ({
  id: r.id,
  kind: r.kind,
  what: r.kind === "desktop" ? `${ENVS[r.desktop ?? "xfce"] ?? "Linux"} desktop` : (NAMES[r.kind] ?? r.kind),
  status: r.status,
  user_id: r.user_id,
  renter: null,
  host: r.host_peer,
  address: r.address,
  usd_per_day: r.usd_per_hour > 0 ? cents(r.usd_per_hour * 24) : r.price_usd_per_day > 0 ? r.price_usd_per_day : null,
  charged_usd: r.charged_usd,
  created_at: r.created_at,
  started_at: r.started_at,
  ends_at: r.expires_at,
});

const gpu = (g: GpuRental): ActiveRental => ({
  id: g.id,
  kind: "gpu",
  what: `${g.num_gpus > 1 ? `${g.num_gpus}x ` : ""}${g.gpu_name}`,
  status: g.status,
  user_id: g.user_id,
  renter: null,
  host: g.provider,
  address: g.ssh_host ? `${g.ssh_host}${g.ssh_port ? `:${g.ssh_port}` : ""}` : null,
  usd_per_day: cents(g.price_usd_per_hour * 24),
  charged_usd: g.charged_usd,
  created_at: g.created_at,
  started_at: g.started_at,
  ends_at: g.paid_until,
});

/** All active rentals, newest first. `missing` names any kind that could not be read, so a gap is never shown as "none". */
export async function activeRentals(d: { sql: Sql; rentals: Pick<RentalsStore, "withStatus">; gpus: Pick<GpuRentalsStore, "withStatus"> }): Promise<{ rows: ActiveRental[]; missing: string[] }> {
  const missing: string[] = [];
  const read = async (name: string, f: () => Promise<ActiveRental[]>) => {
    try {
      return await f();
    } catch (e) {
      // An agent's table is made on its first use: no table means none were ever rented.
      if (/no such table/i.test(e instanceof Error ? e.message : String(e))) return [];
      console.error(`active rentals: ${name}:`, e);
      missing.push(name);
      return [];
    }
  };
  const parts = await Promise.all([
    read("boxes", async () => (await d.rentals.withStatus(["pending", "starting", "running", "stopping"])).map(box)),
    read("gpus", async () => (await d.gpus.withStatus(["creating", "running", "stopping"])).map(gpu)),
    ...AGENTS.map((a) =>
      read(a.kind, async () =>
        (await d.sql.all(`SELECT id, user_id, status, spent_usd, created_at FROM ${a.table} WHERE status = 'active'`)).map((r) => ({
          id: String(r.id),
          kind: a.kind,
          what: a.what,
          status: "running",
          user_id: String(r.user_id),
          renter: null,
          host: null,
          address: null,
          usd_per_day: null,
          charged_usd: Number(r.spent_usd ?? 0),
          created_at: String(r.created_at),
          started_at: String(r.created_at),
          ends_at: null,
        })),
      ),
    ),
  ]);
  const rows = parts.flat().sort((a, b) => b.created_at.localeCompare(a.created_at));
  return { rows, missing };
}

/** Fills in each renter's sign-in name (admins only). */
export async function withRenters(sql: Sql, rows: ActiveRental[]): Promise<ActiveRental[]> {
  const ids = [...new Set(rows.map((r) => r.user_id))];
  const names = new Map<string, string>();
  for (let i = 0; i < ids.length; i += 200) {
    const part = ids.slice(i, i + 200);
    for (const u of await sql.all(`SELECT id, username, name FROM chat_users WHERE id IN (${part.map(() => "?").join(", ")})`, part)) {
      const n = u.username ?? u.name;
      if (n) names.set(String(u.id), String(n));
    }
  }
  return rows.map((r) => ({ ...r, renter: names.get(r.user_id) ?? null }));
}

function age(iso: string, now: number): Age {
  const h = (now - Date.parse(iso)) / 3_600_000;
  return h < 1 ? "under an hour" : h < 24 ? "under a day" : h < 168 ? "under a week" : "over a week";
}

/** The rows a regular user gets, built field by field and sorted by type so the order gives no clue to who or when. */
export function anonymize(rows: ActiveRental[], now: number): AnonymousRental[] {
  return rows
    .map((r): AnonymousRental => ({
      kind: r.kind,
      what: r.what,
      status: r.status === "running" || r.status === "stopping" ? "running" : "starting",
      age: age(r.started_at ?? r.created_at, now),
    }))
    .sort((a, b) => `${a.kind} ${a.what} ${a.status} ${a.age}`.localeCompare(`${b.kind} ${b.what} ${b.status} ${b.age}`));
}
