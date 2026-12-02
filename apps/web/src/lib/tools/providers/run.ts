// Glue between the provider modules and the tool runtime: the catalog rows
// for every module action, the executor for a module tool, the client a call
// goes through (base URL, host allowlist, credential headers), and the
// token check when a connection is created.

import { connectionHeaders, PROVIDERS, type ProviderId } from "../providers";
import type { ConnectionMeta } from "../store";
import { ToolError } from "../errors";
import { Client, fit, hostAllowed, type Net } from "./shared";
import { EXTENSIONS, MODULES, moduleOf } from "./index";
import type { Action, Args } from "./types";

type Entry = { provider: string; action: Action; tags: string[] };

const ENTRIES: Entry[] = [
  ...EXTENSIONS.flatMap((e) => e.actions.map((a) => ({ provider: e.id as string, action: a, tags: [...e.tags, ...(a.tags ?? [])] }))),
  ...Object.values(MODULES).flatMap((m) => m.actions.map((a) => ({ provider: m.id, action: a, tags: [...m.tags, ...(a.tags ?? [])] }))),
];
const BY_NAME = new Map(ENTRIES.map((e) => [`${e.provider}.${e.action.action}`, e]));

/** Every module/extension action, for the catalog (catalog.ts turns each into a ToolSpec). */
export function moduleToolDefs(): Entry[] {
  return ENTRIES;
}

/** Hosts a provider's calls may reach. */
export function providerHosts(provider: string): string[] {
  const m = moduleOf(provider);
  if (m) return m.hosts;
  const e = EXTENSIONS.find((x) => x.id === provider);
  if (e) return e.hosts;
  const base = (PROVIDERS as Record<string, { apiBase: string | null } | undefined>)[provider]?.apiBase;
  return base ? [new URL(base).hostname] : [];
}

const shortName = (name: string) => name.replace(/\s*\(.*\)$/, "");

/** The HTTP client for one call through a connection. */
export function clientFor(provider: ProviderId, secret: string, meta: ConnectionMeta = {}, net: Net = {}): Client {
  const p = PROVIDERS[provider];
  if (!p) throw new ToolError(`unknown provider ${provider}`, 400, "no_connection");
  const base = p.base ? p.base(meta) : p.apiBase;
  if (!base) throw new ToolError(`${p.name}: this connection has no API base`, 400, "no_connection");
  const hosts = providerHosts(provider);
  const host = new URL(base).hostname;
  if (!hostAllowed(host, hosts)) throw new ToolError(`${p.name}: ${host} is not one of this provider's API hosts`, 403, "host_not_allowed");
  return new Client({ name: shortName(p.name), base: base.replace(/\/+$/, ""), hosts, headers: connectionHeaders(p, secret, meta), secret, fields: meta.fields ?? {}, fixedHost: !p.base }, net);
}

type Ctx = { secret?: string; provider?: ProviderId; meta?: ConnectionMeta; net?: Pick<Net, "fetch" | "lookup">; signal?: AbortSignal };

/** The executor for a module tool name, or undefined. */
export function moduleExecutor(name: string): ((args: Args, ctx: Ctx) => Promise<unknown>) | undefined {
  const e = BY_NAME.get(name);
  if (!e) return undefined;
  return async (args, ctx) => {
    if (!ctx.secret || !ctx.provider) throw new ToolError(`${name} needs a linked ${e.provider} account`, 400, "no_connection");
    if (ctx.provider !== e.provider) throw new ToolError(`${name} needs a ${e.provider} connection, not ${ctx.provider}`, 400, "wrong_connection");
    const c = clientFor(ctx.provider, ctx.secret, ctx.meta, { ...ctx.net, signal: ctx.signal });
    return fit(await e.action.run(args, c));
  };
}

/** Check a module provider's token and learn whose it is. Throws a ToolError when refused. */
export async function verifyModule(provider: ProviderId, secret: string, meta: ConnectionMeta, net: Net = {}): Promise<string | null> {
  const m = moduleOf(provider);
  if (!m?.verify) return null;
  return m.verify(clientFor(provider, secret, meta, net));
}
