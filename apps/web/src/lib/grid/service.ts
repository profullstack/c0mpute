// Grid gateway operations shared by the REST API and MCP tools (DIP 0054).
// Pure apart from the deps passed in.

import { GridError, type GridStore } from "./store";
import { DEFAULT_GRID_KEY_CAP_USD, MAX_CAP_USD, monthKey, parsePolicyPatch, resetsAt, totals, type KeyPolicy } from "./policy";

export type KeyInfo = { id: string; label: string; prefix: string; created_at: string; last_used_at: string | null };

export type GridServiceDeps = {
  store: GridStore;
  listKeys: (userId: string) => Promise<KeyInfo[]>;
  createKey: (userId: string, label: string) => Promise<string>;
  /** The key id (first 16 hex of the hash) of a key string. */
  keyIdOf: (key: string) => string;
  now?: () => number;
};

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function parseCap(v: unknown): number | null | undefined | string {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const n = Number(v);
  if (typeof v === "boolean" || !Number.isFinite(n) || n < 0 || n > MAX_CAP_USD) return `monthly_cap_usd: a number from 0 to ${MAX_CAP_USD}, or null for no cap`;
  return round6(n);
}

function parseName(v: unknown): string | undefined | GridError {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !v.trim() || v.trim().length > 80) return new GridError(400, "invalid_request", "name: 1 to 80 characters");
  return v.trim();
}

export function createGridService(d: GridServiceDeps) {
  const month = () => monthKey((d.now ?? Date.now)());
  const bad = (m: string) => new GridError(400, "invalid_request", m);

  async function ownKey(userId: string, keyId: string): Promise<KeyInfo> {
    const k = (await d.listKeys(userId)).find((x) => x.id === keyId);
    if (!k) throw new GridError(404, "not_found", "no such API key on this account (ids are in GET /api/v1/grid/keys)");
    return k;
  }

  async function withSpend(p: KeyPolicy | null, keyId: string) {
    const spent = await d.store.spent(`key:${keyId}`, month());
    return { policy: p, month: month(), spent_usd: round6(spent), remaining_usd: p?.monthly_cap_usd != null ? round6(Math.max(0, p.monthly_cap_usd - spent)) : null, resets_at: resetsAt((d.now ?? Date.now)()) };
  }

  return {
    /** Every key on the account with its policy and this month's spend. */
    async keys(userId: string) {
      const [keys, policies] = await Promise.all([d.listKeys(userId), d.store.policies(userId)]);
      const by = new Map(policies.map((p) => [p.key_id, p]));
      return Promise.all(keys.map(async (k) => ({ ...k, ...(await withSpend(by.get(k.id) ?? null, k.id)) })));
    },

    async key(userId: string, keyId: string) {
      const k = await ownKey(userId, keyId);
      return { ...k, ...(await withSpend(await d.store.policy(keyId), keyId)) };
    },

    /**
     * A new API key with its policy set in the same call (the key is shown
     * once). With no monthly_cap_usd it gets DEFAULT_GRID_KEY_CAP_USD ($25);
     * monthly_cap_usd: null (or "none") makes it uncapped.
     */
    async createKey(userId: string, raw: unknown) {
      const b = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
      const label = typeof b.label === "string" && b.label.trim() ? b.label.trim().slice(0, 80) : "grid key";
      const { label: _l, ...rest } = b;
      const defaulted = !("monthly_cap_usd" in rest);
      const patch = parsePolicyPatch(defaulted ? { ...rest, monthly_cap_usd: DEFAULT_GRID_KEY_CAP_USD } : rest);
      if (typeof patch === "string") throw bad(patch);
      if (patch.org_id && !(await d.store.role(patch.org_id, userId))) throw new GridError(403, "not_a_member", `you are not a member of ${patch.org_id}`);
      const key = await d.createKey(userId, label);
      const keyId = d.keyIdOf(key);
      const policy = await d.store.setPolicy(userId, keyId, patch);
      const capNote =
        policy.monthly_cap_usd == null ? "No monthly cap." : `Monthly cap $${policy.monthly_cap_usd}${defaulted ? " (the default for new keys; pass monthly_cap_usd: null for none, or a number)" : ""}.`;
      return { key, id: keyId, label, policy, default_cap: defaulted, note: `Shown once. Use it as Authorization: Bearer <key> (or x-api-key for /v1/messages). ${capNote}` };
    },

    async setPolicy(userId: string, keyId: string, raw: unknown) {
      await ownKey(userId, keyId);
      const patch = parsePolicyPatch(raw);
      if (typeof patch === "string") throw bad(patch);
      const p = await d.store.setPolicy(userId, keyId, patch);
      return withSpend(p, keyId);
    },

    async clearPolicy(userId: string, keyId: string) {
      await ownKey(userId, keyId);
      return { ok: await d.store.clearPolicy(userId, keyId) };
    },

    /** Per-model usage for a key ("key:<id>") or a team ("org:<id>") in a month (default this one). */
    async usage(userId: string, scope: string, m?: string) {
      const mon = m ?? month();
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mon)) throw bad("month: YYYY-MM");
      let cap: number | null = null;
      if (scope.startsWith("key:")) {
        const id = scope.slice(4);
        await ownKey(userId, id);
        cap = (await d.store.policy(id))?.monthly_cap_usd ?? null;
      } else if (scope.startsWith("org:")) {
        const id = scope.slice(4);
        const role = await d.store.role(id, userId);
        if (!role) throw new GridError(404, "not_found", "no such team");
        cap = (await d.store.org(id))?.monthly_cap_usd ?? null;
      } else if (scope === "account") {
        const keys = await d.listKeys(userId);
        const rows = (await Promise.all(keys.map((k) => d.store.usage(`key:${k.id}`, mon).then((r) => r.map((x) => ({ ...x, key_id: k.id }))))) ).flat();
        return { scope, month: mon, cap_usd: null, models: rows, totals: totals(rows) };
      } else throw bad('scope: "key:<id>", "org:<id>" or "account"');
      const rows = await d.store.usage(scope, mon);
      return { scope, month: mon, cap_usd: cap, models: rows, totals: totals(rows) };
    },

    orgs: (userId: string) => d.store.orgsFor(userId),

    async createOrg(userId: string, raw: unknown) {
      const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const name = parseName(b.name);
      if (name instanceof GridError) throw name;
      if (!name) throw bad("name is required");
      const cap = parseCap(b.monthly_cap_usd);
      if (typeof cap === "string") throw bad(cap);
      return d.store.createOrg(userId, name, cap ?? null);
    },

    async updateOrg(userId: string, orgId: string, raw: unknown) {
      const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const name = parseName(b.name);
      if (name instanceof GridError) throw name;
      const cap = parseCap(b.monthly_cap_usd);
      if (typeof cap === "string") throw bad(cap);
      if (name === undefined && cap === undefined) throw bad("nothing to change: send name or monthly_cap_usd");
      return d.store.updateOrg(userId, orgId, { ...(name !== undefined ? { name } : {}), ...(cap !== undefined ? { monthly_cap_usd: cap } : {}) });
    },

    deleteOrg: async (userId: string, orgId: string) => ({ ok: await d.store.deleteOrg(userId, orgId) }),
    members: (userId: string, orgId: string) => d.store.members(userId, orgId),

    async addMember(userId: string, orgId: string, raw: unknown) {
      const b = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const who = typeof b.user_id === "string" ? b.user_id : typeof b.did === "string" ? b.did : "";
      if (!who.trim() || who.length > 200) throw bad("user_id or did is required");
      const role = b.role === undefined ? "member" : b.role;
      if (role !== "member" && role !== "admin") throw bad('role: "member" or "admin"');
      return d.store.addMember(userId, orgId, who.trim(), role);
    },

    removeMember: async (userId: string, orgId: string, target: string) => ({ ok: await d.store.removeMember(userId, orgId, target) }),
  };
}

export type GridService = ReturnType<typeof createGridService>;
