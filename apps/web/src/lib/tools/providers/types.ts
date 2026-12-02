// The shape every third-party provider module has (lib/tools/providers/<id>.ts).
//
// A module describes one service a person links with a credential they paste
// (or, for OAuth-only services, a sign-in that stays "coming soon" until the
// client id and secret are configured): where its API lives, which hosts a
// call may reach (the SSRF allowlist), the extra fields the connection needs
// (an Atlassian site, a Shopify shop, a Zendesk subdomain), how the credential
// is sent, how a pasted token is checked, and its actions. Each action is a
// tool named `<id>.<action>`, tagged `read` or `write` (write = it changes
// something, so the firewall uses the write timeout and fails closed).
//
// Built from each vendor's own public API documentation.

import type { Client } from "./shared";

export type JsonSchema = Record<string, unknown>;
export type Args = Record<string, unknown>;
/** Non-secret values a connection carries (site, shop, email, ...). */
export type Fields = Record<string, string>;

export type CredField = {
  key: string;
  label: string;
  placeholder?: string;
  hint?: string;
  /** Sealed with the token instead of stored in plain connection metadata. */
  secret?: boolean;
  optional?: boolean;
};

export type OAuthSpecLite = {
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string[];
  clientIdEnv: string;
  clientSecretEnv: string;
  extraAuthorize?: Record<string, string>;
  scopeSep?: string;
  /** Client credentials go in an HTTP Basic header on the token call (default: in the form). */
  tokenAuth?: "basic" | "body";
};

export type Action = {
  action: string;
  description: string;
  params: JsonSchema;
  write: boolean;
  tags?: string[];
  run: (a: Args, c: Client) => Promise<unknown>;
};

export type ProviderModule = {
  id: string;
  name: string;
  /** Short line for the connect page. */
  blurb: string;
  /** Fixed API base, or null when it depends on the connection's fields (see base). */
  apiBase: string | null;
  base?: (f: Fields) => string;
  /** Hosts a call may reach: exact names, or ".suffix" for one label under it (acme.atlassian.net). */
  hosts: string[];
  token?: { label: string; hint: string; docs: string };
  fields?: CredField[];
  /** Check and normalize the pasted values; returns the sealed secret and the stored fields, or throws a message. */
  prepare?: (token: string, f: Fields) => { secret: string; fields: Fields };
  /** Request headers carrying the credential. */
  header: (secret: string, f: Fields) => Record<string, string>;
  oauth?: OAuthSpecLite;
  /** Learn whose credential it is (login, workspace); null if it cannot tell. Throws when the token is refused. */
  verify?: (c: Client) => Promise<string | null>;
  /** Topic tags every action carries (code, chat, crm, ...). */
  tags: string[];
  actions: Action[];
};

/** Actions added to a provider that lives in lib/tools/providers.ts (github, slack, notion, google). */
export type Extension = {
  id: "github" | "slack" | "notion" | "google";
  hosts: string[];
  tags: string[];
  actions: Action[];
};
