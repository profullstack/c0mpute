// The services a person can link to c0mpute tools ("connections").
//
// A connection holds one credential, sealed at rest (crypto.ts) and only ever
// opened server-side to make a call: no API, log, tool result or MCP answer
// returns it. Two kinds:
//
//   token   a credential the person pastes once: a GitHub personal access
//           token, a Slack bot token, a Notion integration token, or a bearer
//           / header value for a base URL they choose (generic http).
//   oauth2  OAuth 2.1 (authorization code + PKCE S256, rotating refresh
//           tokens, refreshed before expiry). A provider's OAuth is ENABLED
//           only when its client id and secret are in the environment;
//           otherwise it is listed as "coming soon".

import type { ConnectionMeta } from "./store";
import { MODULES, MODULE_IDS, type ModuleProviderId } from "./providers/index";
import type { CredField, Fields, ProviderModule } from "./providers/types";

export type AuthKind = "token" | "oauth2";
type CoreProviderId = "github" | "slack" | "notion" | "google" | "http";
/** The core providers below, plus every module in lib/tools/providers/ (gitlab, jira, shopify, ...). */
export type ProviderId = CoreProviderId | ModuleProviderId;

export type OAuthSpec = {
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  clientIdEnv: string;
  clientSecretEnv: string;
  /** Extra query parameters on the authorize URL (offline access, consent). */
  extraAuthorize?: Record<string, string>;
  /** Scope separator the provider expects (default " "). */
  scopeSep?: string;
  /** Client credentials in an HTTP Basic header on the token call (default: in the form). */
  tokenAuth?: "basic" | "body";
};

export type Provider = {
  id: ProviderId;
  name: string;
  /** Where API calls go (http.request may only reach under it). null = the connection names it (generic http). */
  apiBase: string | null;
  token?: { label: string; hint: string; docs: string };
  oauth?: OAuthSpec;
  /** How the credential is sent on every call. */
  header: (secret: string) => Record<string, string>;
  /** Module providers: headers that also use the connection's fields (Atlassian email, ...). */
  headerFor?: (secret: string, meta: ConnectionMeta) => Record<string, string>;
  /** Module providers whose API host depends on the connection (acme.atlassian.net). */
  base?: (meta: ConnectionMeta) => string;
  /** Extra values the connection needs besides the token (site, shop, email, ...). */
  fields?: CredField[];
  /** Check/normalize a pasted token and fields into the sealed secret and stored fields. */
  prepare?: (token: string, f: Fields) => { secret: string; fields: Fields };
  /** One line for the connect page. */
  blurb?: string;
};

const CORE: Record<CoreProviderId, Provider> = {
  github: {
    id: "github",
    name: "GitHub",
    apiBase: "https://api.github.com",
    token: {
      label: "personal access token",
      hint: "A fine-grained token (github_pat_...) or a classic one (ghp_...). Give it only the repositories and permissions the tools need.",
      docs: "https://github.com/settings/personal-access-tokens/new",
    },
    oauth: {
      authorizeUrl: "https://github.com/login/oauth/authorize",
      tokenUrl: "https://github.com/login/oauth/access_token",
      scopes: ["repo", "read:user"],
      clientIdEnv: "C0MPUTE_GITHUB_OAUTH_CLIENT_ID",
      clientSecretEnv: "C0MPUTE_GITHUB_OAUTH_CLIENT_SECRET",
    },
    header: (t) => ({ authorization: `Bearer ${t}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }),
  },
  slack: {
    id: "slack",
    name: "Slack",
    apiBase: "https://slack.com/api",
    token: {
      label: "bot token",
      hint: "A Slack app's bot token (xoxb-...) with chat:write and channels:read; invite the bot to the channels it should post in.",
      docs: "https://api.slack.com/apps",
    },
    oauth: {
      authorizeUrl: "https://slack.com/oauth/v2/authorize",
      tokenUrl: "https://slack.com/api/oauth.v2.access",
      scopes: ["chat:write", "channels:read", "groups:read"],
      clientIdEnv: "C0MPUTE_SLACK_OAUTH_CLIENT_ID",
      clientSecretEnv: "C0MPUTE_SLACK_OAUTH_CLIENT_SECRET",
      scopeSep: ",",
    },
    header: (t) => ({ authorization: `Bearer ${t}` }),
  },
  notion: {
    id: "notion",
    name: "Notion",
    apiBase: "https://api.notion.com/v1",
    token: {
      label: "integration token",
      hint: "An internal integration secret (ntn_... or secret_...). Share the pages or databases it should see with the integration.",
      docs: "https://www.notion.so/profile/integrations",
    },
    oauth: {
      authorizeUrl: "https://api.notion.com/v1/oauth/authorize",
      tokenUrl: "https://api.notion.com/v1/oauth/token",
      scopes: [],
      clientIdEnv: "C0MPUTE_NOTION_OAUTH_CLIENT_ID",
      clientSecretEnv: "C0MPUTE_NOTION_OAUTH_CLIENT_SECRET",
      extraAuthorize: { owner: "user" },
    },
    header: (t) => ({ authorization: `Bearer ${t}`, "notion-version": "2022-06-28" }),
  },
  google: {
    id: "google",
    name: "Google (Gmail, Calendar, Drive, Sheets, Docs, YouTube)",
    apiBase: "https://www.googleapis.com",
    oauth: {
      authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: "https://oauth2.googleapis.com/token",
      scopes: [
        "https://www.googleapis.com/auth/gmail.readonly",
        "https://www.googleapis.com/auth/gmail.send",
        "https://www.googleapis.com/auth/calendar.readonly",
        "https://www.googleapis.com/auth/calendar.events",
        "https://www.googleapis.com/auth/drive.readonly",
        "https://www.googleapis.com/auth/spreadsheets",
        "https://www.googleapis.com/auth/documents.readonly",
        "https://www.googleapis.com/auth/youtube.readonly",
      ],
      clientIdEnv: "C0MPUTE_GOOGLE_OAUTH_CLIENT_ID",
      clientSecretEnv: "C0MPUTE_GOOGLE_OAUTH_CLIENT_SECRET",
      extraAuthorize: { access_type: "offline", prompt: "consent" },
    },
    header: (t) => ({ authorization: `Bearer ${t}` }),
  },
  http: {
    id: "http",
    name: "Any HTTPS API",
    apiBase: null,
    token: {
      label: "header value",
      hint: "The base URL of an API (https only, a public host) and the credential it takes: a bearer token, or any header name and value.",
      docs: "https://c0mpute.com/tools#http",
    },
    // The header name is per connection (meta.header); see connectionHeaders().
    header: (t) => ({ authorization: `Bearer ${t}` }),
  },
};

function fromModule(m: ProviderModule): Provider {
  return {
    id: m.id as ProviderId,
    name: m.name,
    apiBase: m.apiBase,
    ...(m.base ? { base: (meta: ConnectionMeta) => m.base!(meta.fields ?? {}) } : {}),
    token: m.token,
    fields: m.fields,
    prepare: m.prepare,
    oauth: m.oauth,
    blurb: m.blurb,
    header: (t) => m.header(t, {}),
    headerFor: (t, meta) => m.header(t, meta.fields ?? {}),
  };
}

export const PROVIDERS: Record<ProviderId, Provider> = {
  ...CORE,
  ...(Object.fromEntries(MODULE_IDS.map((id) => [id, fromModule(MODULES[id])])) as Record<ModuleProviderId, Provider>),
};

export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];

export function isProvider(x: unknown): x is ProviderId {
  return typeof x === "string" && (PROVIDER_IDS as string[]).includes(x);
}

type Env = (name: string) => string;

/** OAuth for this provider is configured (client id and secret present). */
export function oauthEnabled(p: Provider, env: Env): boolean {
  return !!p.oauth && !!env(p.oauth.clientIdEnv) && !!env(p.oauth.clientSecretEnv);
}

/** How a provider can be connected right now: token, oauth2 (enabled), or "coming soon". */
export function providerStatus(p: Provider, env: Env) {
  const oauth = p.oauth ? (oauthEnabled(p, env) ? "enabled" : "coming soon") : null;
  return {
    id: p.id,
    name: p.name,
    api_base: p.apiBase,
    token: p.token ? { label: p.token.label, hint: p.token.hint, docs: p.token.docs } : null,
    fields: (p.fields ?? []).map((f) => ({ key: f.key, label: f.label, placeholder: f.placeholder ?? null, secret: !!f.secret, optional: !!f.optional })),
    blurb: p.blurb ?? null,
    oauth,
    connectable: !!p.token || oauth === "enabled",
  };
}

/** The connection's own header choice for generic http: { header: "x-api-key" } or bearer. */
export function connectionHeaders(p: Provider, secret: string, meta: { header?: string | null; fields?: Fields } = {}): Record<string, string> {
  if (p.headerFor) return p.headerFor(secret, meta as ConnectionMeta);
  if (p.id === "http" && meta.header && meta.header.toLowerCase() !== "authorization") return { [meta.header.toLowerCase()]: secret };
  if (p.id === "http" && meta.header && meta.header.toLowerCase() === "authorization") return { authorization: /\s/.test(secret) ? secret : `Bearer ${secret}` };
  return p.header(secret);
}

/** Header names a generic-http connection may use for its credential. */
export const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "cookie", "upgrade", "te", "trailer", "proxy-authorization", "x-forwarded-for", "x-real-ip"]);
export function headerAllowed(name: string): boolean {
  return HEADER_NAME.test(name) && !FORBIDDEN_HEADERS.has(name.toLowerCase());
}
