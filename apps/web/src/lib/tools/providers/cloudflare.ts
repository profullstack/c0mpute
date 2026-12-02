// Cloudflare with an API token. API v4: https://developers.cloudflare.com/api/
// Answers are { success, errors[], result, result_info }.

import type { ProviderModule } from "./types";
import { ToolError } from "../errors";
import { arr, limit, matchArg, num, obj, optStr, pick, s, str, i } from "./shared";

const zone = (a: Record<string, unknown>) => matchArg(a, "zone_id", /^[a-f0-9]{32}$/, "a zone id (32 hex characters; list_zones gives it)");
const TYPES = ["A", "AAAA", "CNAME", "TXT", "MX", "NS", "SRV", "CAA", "PTR", "HTTPS", "SVCB"];
const rec = (r: any) => pick(r, ["id", "type", "name", "content", "proxied", "ttl", "priority", "comment", "modified_on"]);

export const cloudflare: ProviderModule = {
  id: "cloudflare",
  name: "Cloudflare",
  blurb: "Zones, DNS records and cache purges on Cloudflare.",
  apiBase: "https://api.cloudflare.com/client/v4",
  hosts: ["api.cloudflare.com"],
  token: { label: "API token", hint: "A Cloudflare API token (not the Global API Key) with Zone:Read and DNS:Edit (and Cache Purge) on the zones it should touch.", docs: "https://dash.cloudflare.com/profile/api-tokens" },
  header: (t) => ({ authorization: `Bearer ${t}` }),
  verify: async (c) => {
    const d = (await c.req("GET", "/user/tokens/verify", { ok: [400, 401, 403] })).data;
    if (d?.result?.status === "active") return "API token (active)";
    // Account-owned tokens verify under their account; a zone listing proves it works too.
    const z = await c.get("/zones", { per_page: 1 });
    if (z?.success) return "API token";
    throw new ToolError("Cloudflare refused this API token", 401, "auth");
  },
  tags: ["infra", "dns"],
  actions: [
    {
      action: "list_zones",
      description: "List Cloudflare zones (domains) the token can see.",
      params: obj({ name: s("Exact domain name to find."), per_page: limit(50, 50), page: i("Page number from 1.", 1, 100) }),
      write: false,
      run: async (a, c) => {
        const d = await c.get("/zones", { name: optStr(a, "name", 253), per_page: num(a, "per_page", 50, 5, 50), page: num(a, "page", 1, 1, 100) });
        return { zones: arr(d?.result).map((z) => ({ ...pick(z, ["id", "name", "status", "paused", "type"]), plan: z?.plan?.name ?? null, account: z?.account?.name ?? null })), total: d?.result_info?.total_count ?? null };
      },
    },
    {
      action: "list_dns_records",
      description: "List DNS records in a Cloudflare zone, optionally by type or name.",
      params: obj({ zone_id: s("Zone id."), type: s("Record type (A, AAAA, CNAME, TXT, MX...)."), name: s("Exact record name (full host)."), per_page: limit(100, 500), page: i("Page number from 1.", 1, 100) }, ["zone_id"]),
      write: false,
      run: async (a, c) => {
        const t = optStr(a, "type", 10)?.toUpperCase();
        const d = await c.get(`/zones/${zone(a)}/dns_records`, { type: t && TYPES.includes(t) ? t : undefined, name: optStr(a, "name", 253), per_page: num(a, "per_page", 100, 5, 500), page: num(a, "page", 1, 1, 100) });
        return { records: arr(d?.result).map(rec), total: d?.result_info?.total_count ?? null };
      },
    },
    {
      action: "create_dns_record",
      description: "Create a DNS record in a Cloudflare zone.",
      params: obj({ zone_id: s("Zone id."), type: s("Record type.", { enum: TYPES }), name: s("Name (full host, or @ for the apex)."), content: s("Value (address, target, text)."), ttl: i("TTL seconds (1 = automatic).", 1, 86400), proxied: { type: "boolean", description: "Proxy through Cloudflare (A/AAAA/CNAME)." }, priority: i("MX priority.", 0, 65535), comment: s("Comment.") }, ["zone_id", "type", "name", "content"]),
      write: true,
      run: async (a, c) => {
        const type = str(a, "type", 10).toUpperCase();
        if (!TYPES.includes(type)) throw new ToolError(`type: one of ${TYPES.join(", ")}`, 400, "bad_args");
        const body: Record<string, unknown> = { type, name: str(a, "name", 253), content: str(a, "content", 4096), ttl: num(a, "ttl", 1, 1, 86400) };
        if (typeof a.proxied === "boolean") body.proxied = a.proxied;
        if (typeof a.priority === "number") body.priority = num(a, "priority", 10, 0, 65535);
        const cm = optStr(a, "comment", 100);
        if (cm) body.comment = cm;
        return rec((await c.post(`/zones/${zone(a)}/dns_records`, body))?.result);
      },
    },
    {
      action: "delete_dns_record",
      description: "Delete a DNS record from a Cloudflare zone.",
      params: obj({ zone_id: s("Zone id."), record_id: s("Record id (list_dns_records gives it).") }, ["zone_id", "record_id"]),
      write: true,
      run: async (a, c) => ({ deleted: (await c.del(`/zones/${zone(a)}/dns_records/${matchArg(a, "record_id", /^[a-f0-9]{32}$/, "a record id")}`))?.result?.id ?? null }),
    },
    {
      action: "purge_cache",
      description: "Purge Cloudflare's cache for a zone: some URLs, or everything.",
      params: obj({ zone_id: s("Zone id."), files: { type: "array", items: { type: "string" }, description: "Full URLs to purge (up to 30)." }, everything: { type: "boolean", description: "Purge everything instead." } }, ["zone_id"]),
      write: true,
      run: async (a, c) => {
        const files = Array.isArray(a.files) ? a.files.filter((x) => typeof x === "string" && /^https?:\/\//.test(x)).slice(0, 30) : [];
        if (!files.length && a.everything !== true) throw new ToolError("give files (URLs) or everything: true", 400, "bad_args");
        const d = await c.post(`/zones/${zone(a)}/purge_cache`, files.length ? { files } : { purge_everything: true });
        return { purged: !!d?.success, id: d?.result?.id ?? null };
      },
    },
  ],
};
