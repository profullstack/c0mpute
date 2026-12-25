// The c0mpute tool catalog: every tool c0mpute runs server-side, by name
// `provider.action`, with its JSON-schema parameters, whether it needs a
// linked account, and its price per successful call.
//
// Pricing (house revenue, billed through Infernet usage-charge kind
// "tools.call"): a linked-account call or an http.request is $0.001; the
// keyless "instant" tools over our own fleet services are priced at our cost
// plus 20%. The first FREE_CALLS_PER_DAY successful calls a day per account
// are free (billing.ts). Nothing is charged for a call that fails.

import { oauthEnabled, PROVIDERS, type Provider, type ProviderId } from "./providers";
import { moduleToolDefs } from "./providers/run";
import { NETWORK_TOOLS, TOOLKIT_RANK } from "./toolkits/specs";
import { CAPTCHA_KINDS, TWOCAPTCHA_MAX_USD } from "./twocaptcha";

export type ToolProvider = ProviderId | "nichedb" | "threatcrush" | "r4ck" | "readm3" | "web" | "captcha" | "mosh" | "crawl" | "c0mpute" | "profullstack" | "captcha-buster";

/** The one captcha tool people see; `provider` picks the solver behind it. */
export const CAPTCHA_BUSTER = "captcha-buster.solve";
export const CAPTCHA_PROVIDERS = ["2captcha", "capsolver", "nopecha"] as const;
/** The scope of a key that may run captcha-buster and nothing else (POST /api/v1/keys { tool }). Not offered to OAuth apps. */
export const CAPTCHA_KEY_SCOPE = "tool:captcha-buster";
/** May a key with only CAPTCHA_KEY_SCOPE run this tool? */
export const captchaKeyMayRun = (tool: string) => toolByName(tool)?.name === CAPTCHA_BUSTER;
/** Linked-key solvers reached through captcha-buster, so not listed as tools of their own. */
const CAPTCHA_LINKED = new Set<string>(["capsolver", "nopecha"]);
export type JsonSchema = Record<string, unknown>;

export type ToolSpec = {
  name: string;
  provider: ToolProvider;
  description: string;
  parameters: JsonSchema;
  /** Needs a linked account (a connection) of `provider`. */
  needs_connection: boolean;
  price_usd: number;
  /** "read" or "write", plus topic tags. */
  tags: string[];
  /** Changes something outside c0mpute (firewall: fail-closed by default). */
  mutating: boolean;
  /** Free: $0, never counts against the daily free calls, needs no account (rate-limited per key or IP). */
  free?: boolean;
  /** Pass-through: costs us real money per call, so it never uses the daily free calls; price_usd is the most one call costs (the executor sets the actual price). */
  paid_only?: boolean;
};

export const CONNECTION_PRICE_USD = 0.001;
/** Instant tools: our measured cost per call plus 20%. */
/** screenshot: a worker's headless Chromium for a few seconds (crawl.screenshot on the c0mpute network). */
export const INSTANT_COST_USD = { lookup: 0.001, read: 0.002, captcha: 0.003, screenshot: 0.004 } as const;
const plus20 = (x: number) => Math.round(x * 1.2 * 1e6) / 1e6;
export const FREE_CALLS_PER_DAY = 25;

const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const str = (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: "string", description, ...extra });
const int = (description: string, min: number, max: number): JsonSchema => ({ type: "integer", description, minimum: min, maximum: max });

const conn = (provider: ProviderId, action: string, description: string, parameters: JsonSchema, mutating: boolean, tags: string[] = []): ToolSpec => ({
  name: `${provider}.${action}`,
  provider,
  description,
  parameters,
  needs_connection: true,
  price_usd: CONNECTION_PRICE_USD,
  tags: [mutating ? "write" : "read", ...tags],
  mutating,
});

const instant = (provider: ToolProvider, action: string, description: string, parameters: JsonSchema, cost: number, tags: string[] = []): ToolSpec => ({
  name: `${provider}.${action}`,
  provider,
  description,
  parameters,
  needs_connection: false,
  price_usd: plus20(cost),
  tags: ["read", "instant", ...tags],
  mutating: false,
});

const REPO = { owner: str("Repository owner (user or organization)."), repo: str("Repository name.") };

const BASE_TOOLS: ToolSpec[] = [
  // ── GitHub ──
  conn("github", "list_repos", "List repositories the linked GitHub account can access, most recently updated first.", obj({
    visibility: str("all, public or private (default all).", { enum: ["all", "public", "private"] }),
    affiliation: str("Comma list of owner, collaborator, organization_member (default all three)."),
    per_page: int("How many (default 30).", 1, 100),
  }), false, ["code"]),
  conn("github", "get_issue", "Read one issue or pull request: title, state, author, labels, body and comment count.", obj({ ...REPO, number: int("Issue or PR number.", 1, 1e9) }, ["owner", "repo", "number"]), false, ["code"]),
  conn("github", "create_issue", "Open a new issue in a repository.", obj({ ...REPO, title: str("Issue title."), body: str("Issue body (Markdown)."), labels: { type: "array", items: { type: "string" }, description: "Label names." } }, ["owner", "repo", "title"]), true, ["code"]),
  conn("github", "comment_issue", "Add a comment to an issue or pull request.", obj({ ...REPO, number: int("Issue or PR number.", 1, 1e9), body: str("Comment (Markdown).") }, ["owner", "repo", "number", "body"]), true, ["code"]),
  conn("github", "search_code", "Search code with GitHub's code search syntax (e.g. `fetch repo:owner/name language:ts`).", obj({ q: str("Search query."), per_page: int("How many (default 20).", 1, 100) }, ["q"]), false, ["code"]),
  // ── Slack ──
  conn("slack", "post_message", "Post a message to a Slack channel the bot is in (channel id like C0123, or #name).", obj({ channel: str("Channel id or #name."), text: str("Message text (Slack mrkdwn)."), thread_ts: str("Reply in this thread (message ts).") }, ["channel", "text"]), true, ["chat"]),
  conn("slack", "list_channels", "List channels in the linked Slack workspace: id, name, member count, whether the bot is a member.", obj({ limit: int("How many (default 100).", 1, 1000), types: str("public_channel, private_channel (comma list; default public_channel).") }), false, ["chat"]),
  // ── Notion ──
  conn("notion", "search", "Search pages and databases shared with the linked Notion integration.", obj({ query: str("Text to search for (empty: everything recent)."), filter: str("page or database.", { enum: ["page", "database"] }), page_size: int("How many (default 20).", 1, 100) }), false, ["docs"]),
  conn("notion", "create_page", "Create a Notion page under a parent page (or as a row in a database) with a title and plain-text content (one paragraph per line).", obj({ parent_page_id: str("Parent page id."), parent_database_id: str("Or: database id (the page becomes a row; its title property is set)."), title: str("Page title."), content: str("Body text; each line becomes a paragraph.") }, ["title"]), true, ["docs"]),
  // ── Google (OAuth only; enabled when configured) ──
  conn("google", "gmail_search", "Search the linked Gmail mailbox with Gmail search syntax; returns sender, subject, date and snippet per message.", obj({ q: str("Gmail query, e.g. `from:alice newer_than:7d`."), max_results: int("How many (default 10).", 1, 25) }, ["q"]), false, ["email"]),
  conn("google", "gmail_send", "Send an email from the linked Gmail account.", obj({ to: str("Recipient address (comma list allowed)."), subject: str("Subject."), body: str("Plain-text body.") }, ["to", "subject", "body"]), true, ["email"]),
  conn("google", "calendar_list_events", "List upcoming events on a Google Calendar.", obj({ calendar_id: str("Calendar id (default primary)."), time_min: str("RFC 3339 start (default now)."), time_max: str("RFC 3339 end."), q: str("Free-text filter."), max_results: int("How many (default 20).", 1, 100) }), false, ["calendar"]),
  // ── raw call through a connection ──
  {
    name: "http.request",
    provider: "http",
    description:
      "Call any endpoint of a linked account's API with its stored credential added server-side (the credential is never shown). Use for endpoints no other tool covers. The URL is the connection's API base plus `path`; other hosts are refused.",
    parameters: obj({
      connection_id: str("The connection to call through (any provider: github, slack, notion, google or a generic http connection)."),
      method: str("HTTP method (default GET).", { enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] }),
      path: str("Path under the API base, e.g. /repos/owner/name/pulls."),
      query: { type: "object", additionalProperties: { type: "string" }, description: "Query parameters." },
      body: { description: "JSON body (object or array) for POST/PUT/PATCH." },
      headers: { type: "object", additionalProperties: { type: "string" }, description: "Extra headers (not authorization, cookie or host)." },
    }, ["connection_id", "path"]),
    needs_connection: true,
    price_usd: CONNECTION_PRICE_USD,
    tags: ["write", "raw"],
    mutating: true,
  },
  // ── instant: our public fleet services, no linked account ──
  instant("nichedb", "search", "Search NicheDB (nichedb.dev): real-time public data across collections (packages, filings, deals, MCP servers, vulnerabilities, games and more).", obj({ q: str("Search terms."), collection: str("Limit to one collection slug."), limit: int("How many (default 10).", 1, 50) }, ["q"]), INSTANT_COST_USD.lookup, ["data"]),
  instant("threatcrush", "reputation", "Reputation of an IP address or domain: listed or not, score, reasons, DNSBL results and resolved addresses (ThreatCrush community data via nichedb.dev).", obj({ target: str("IP address or domain.") }, ["target"]), INSTANT_COST_USD.lookup, ["security"]),
  instant("r4ck", "search", "Search server offers for sale on r4ck.dev (VPS, cloud, bare metal, GPU) by a sentence like `2 vcpu 4gb under $10 in germany`; cheapest first.", obj({ q: str("What you need, in words."), kind: str("vps, gpu, dedicated, bare-metal, shared, managed, storage."), max_price: { type: "number", description: "Monthly USD ceiling." }, limit: int("How many (default 10).", 1, 50) }, ["q"]), INSTANT_COST_USD.lookup, ["hosting"]),
  instant("readm3", "read_url", "Read a public document (web page, PDF, Word, slides) as plain text via readm3.com.", obj({ url: str("Public http(s) URL."), max_chars: int("Cut the text at this many characters (default 20000).", 500, 100000) }, ["url"]), INSTANT_COST_USD.read, ["web"]),
  instant("web", "fetch", "Fetch a public web page and return its title and readable text (served by readm3.com).", obj({ url: str("Public http(s) URL."), max_chars: int("Cut the text at this many characters (default 12000).", 500, 100000) }, ["url"]), INSTANT_COST_USD.read, ["web"]),
  // ── moshscript on the c0mpute network: billed per run by the exec service (kind exec.run), so the tool itself is $0 ──
  {
    name: "mosh.run",
    provider: "mosh",
    description:
      "Run a shell command on the c0mpute network in a fresh locked-down container (no internet, 1 CPU, 512 MB) and get its stdout, stderr and exit code (what moshscript's $(cmd) does). Images: alpine (default), python, node, debian. Billed per run from your c0mpute balance: $0.001 plus $0.0001 a second, capped by max_usd.",
    parameters: obj({
      cmd: str("The shell command (sh -c)."),
      image: str("Container image (default alpine).", { enum: ["alpine", "python", "node", "debian"] }),
      stdin: str("Text piped to the command."),
      timeout_secs: int("Wall-clock limit (default 60).", 1, 600),
      max_usd: { type: "number", description: "Spend cap for this run (default 0.01, at most 5)." },
    }, ["cmd"]),
    needs_connection: false,
    price_usd: 0,
    tags: ["compute", "exec"],
    mutating: false,
  },
  {
    name: "mosh.script",
    provider: "mosh",
    description:
      "Run a moshscript (moshscript.com): JavaScript where $(cmd) runs a shell command on the c0mpute network and returns its stdout, net.exec(cmd, { image }) does the same as a promise, await ai(prompt) asks the network's models and say()/console.log() print. The JavaScript runs in a sandbox; each command it runs is billed like mosh.run. Returns what it printed and every call it made.",
    parameters: obj({
      script: str("The moshscript source."),
      argv: { type: "array", items: { type: "string" }, description: "The script's argv." },
    }, ["script"]),
    needs_connection: false,
    price_usd: 0,
    tags: ["compute", "exec"],
    mutating: false,
  },
  instant("crawl", "screenshot", "Screenshot a public web page with a c0mpute worker's headless Chromium (public addresses only, robots.txt honoured). Set adult=true for an 18+ page; only nodes whose operators opted in receive it. Returns final_url, HTTP status, title, timing and the image as base64 (PNG, JPEG or WebP).", obj({
    url: str("Public http(s) URL."),
    width: int("Viewport width in CSS px (default 1440).", 320, 3840),
    height: int("Viewport height in CSS px (default 900).", 240, 4320),
    full_page: { type: "boolean", description: "Capture the whole page (up to 16384 px tall)." },
    format: str("png (default), jpeg or webp.", { enum: ["png", "jpeg", "webp"] }),
    quality: int("JPEG/WebP quality (default 80).", 1, 100),
    wait_ms: int("Extra settle time after load, ms (default 500).", 0, 10000),
    user_agent: str("User-Agent to send instead of the browser's own."),
    adult: { type: "boolean", description: "Set true for an 18+ page. The job then goes only to nodes whose operators opted in; default false." },
    include_image: { type: "boolean", description: "Return image_base64 (default true; false = page facts only)." },
  }, ["url"]), INSTANT_COST_USD.screenshot, ["web", "screenshot"]),
  // ── third-party providers in lib/tools/providers/ (gitlab, jira, shopify, ... and more github/slack/notion/google) ──
  ...moduleToolDefs().map((d) => conn(d.provider as ProviderId, d.action.action, d.action.description, d.action.params, d.action.write, d.tags)),
  {
    name: CAPTCHA_BUSTER,
    provider: "captcha-buster",
    description:
      "Solve a captcha: reCAPTCHA v2/v3, hCaptcha or Cloudflare Turnstile for a page (returns the token to submit), or the text of a hard image captcha. Use it only on sites you own or are allowed to automate. Takes 10-120 s. provider picks who solves: 2captcha (default, no account needed; three times 2Captcha's price per solve, at most $" + TWOCAPTCHA_MAX_USD + ", no free daily calls), or capsolver / nopecha on your own linked key ($" + CONNECTION_PRICE_USD + " a call, they bill you for the solve). A solve that fails is not charged.",
    parameters: obj({
      provider: str("Who solves it (default 2captcha). capsolver: every kind but hcaptcha. nopecha: every kind but turnstile. Both need your key linked at https://c0mpute.com/account/connections.", { enum: CAPTCHA_PROVIDERS }),
      kind: str("What to solve.", { enum: CAPTCHA_KINDS }),
      website_url: str("The page the captcha is on (token kinds)."),
      site_key: str("The captcha's site key: data-sitekey on the widget, or the k= / sitekey= parameter (token kinds)."),
      invisible: { type: "boolean", description: "reCAPTCHA v2 / hCaptcha: the widget is invisible." },
      action: str("reCAPTCHA v3 action, or Turnstile data-action."),
      min_score: { type: "number", description: "reCAPTCHA v3 minimum score, 0.3-0.9 (default 0.3)." },
      cdata: str("Turnstile data-cdata."),
      image_base64: str("kind=image: the captcha image as base64."),
      hint: str("kind=image: a hint for the human solver, e.g. `type the red characters`."),
      case_sensitive: { type: "boolean", description: "kind=image: the answer is case sensitive." },
      numeric: str("kind=image: digits or letters only.", { enum: ["digits", "letters"] }),
    }, ["kind"]),
    needs_connection: false,
    price_usd: TWOCAPTCHA_MAX_USD,
    tags: ["read", "captcha", "pass-through"],
    mutating: false,
    paid_only: true,
  },
  instant("captcha", "solve", "Read an image captcha (text, with an optional charset) or answer a math captcha question on the c0mpute network. Token captchas (reCAPTCHA, hCaptcha, Turnstile) are not solved.", obj({ image_url: str("Public URL of the captcha image."), image_base64: str("Or: the image as base64."), question: str("Or: a math question such as `What is 3 + 4?`."), charset: str("digits, letters, alnum (optional).") }), INSTANT_COST_USD.captcha, ["captcha"]),
];

/** Catalog order: the c0mpute toolkit, then the Profullstack network toolkit, then every provider alphabetically (stable within one). */
export function orderTools(tools: ToolSpec[]): ToolSpec[] {
  const rank = (t: ToolSpec) => TOOLKIT_RANK[t.provider] ?? 100;
  return tools
    .map((t, i) => ({ t, i }))
    .sort((a, b) => rank(a.t) - rank(b.t) || (rank(a.t) < 100 ? 0 : a.t.provider.localeCompare(b.t.provider)) || a.i - b.i)
    .map((x) => x.t);
}

const ALL_TOOLS: ToolSpec[] = orderTools([...NETWORK_TOOLS, ...BASE_TOOLS]);
/** The catalog people see. */
export const TOOLS: ToolSpec[] = ALL_TOOLS.filter((t) => !CAPTCHA_LINKED.has(t.provider));

const BY_NAME = new Map(ALL_TOOLS.map((t) => [t.name, t]));
// The name it had until 2026-12-25; callers may still send it.
BY_NAME.set("twocaptcha.solve", BY_NAME.get(CAPTCHA_BUSTER)!);
export const toolByName = (name: string): ToolSpec | undefined => BY_NAME.get(name);

/**
 * The tool a call really runs. captcha-buster.solve with provider capsolver or
 * nopecha runs on the caller's linked key, priced as a linked-account call;
 * everything else is the named tool.
 */
export function resolveTool(name: string, args: unknown): ToolSpec | undefined {
  const t = toolByName(name);
  if (t?.name !== CAPTCHA_BUSTER || !args || typeof args !== "object") return t;
  const p = String((args as Record<string, unknown>).provider ?? "").trim().toLowerCase();
  return CAPTCHA_LINKED.has(p) ? BY_NAME.get(`${p}.solve`) : t;
}

type Env = (name: string) => string;

/** Whether the server can run this tool at all (google needs OAuth configured; captcha needs a solver gateway). */
export function toolEnabled(t: ToolSpec, env: Env): boolean {
  // OAuth-only providers (google, microsoft, salesforce, ...) run once their client id and secret are set.
  const p = (PROVIDERS as Record<string, Provider | undefined>)[t.provider];
  if (p && t.needs_connection && !p.token && p.oauth) return oauthEnabled(p, env);
  if (t.provider === "captcha") return !!env("C0MPUTE_CAPTCHA_URL");
  if (t.provider === "captcha-buster") return !!env("TWOCAPTCHA_API_KEY");
  if (t.provider === "crawl") return !!(env("C0MPUTE_SCREENSHOT_URL") || env("C0MPUTE_CAPTCHA_URL"));
  return true;
}

/** "github.*", "*.search", "nichedb.search", "*" (also "github" = every github tool). */
export function matchesPattern(name: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase().replace(/^(twocaptcha|capsolver)(\.\*|\.solve)?$/, CAPTCHA_BUSTER);
  if (!p) return false;
  if (p === "*" || p === name) return true;
  if (!p.includes(".") && !p.includes("*")) return name.startsWith(`${p}.`);
  const re = new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[a-z0-9_-]*")}$`);
  return re.test(name);
}

export type ToolFilter = { patterns?: string[]; providers?: string[]; tags?: string[] };

/** Split "a,b" query values and arrays into a clean list. */
export function listParam(v: unknown): string[] {
  const parts = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
  return parts
    .flatMap((x) => String(x).split(","))
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 64);
}

export function filterTools(tools: ToolSpec[], f: ToolFilter): ToolSpec[] {
  return tools.filter(
    (t) =>
      // A paid-only (pass-through) tool is never picked up by a bare "*": name it ("captcha-buster") to opt in.
      (!f.patterns?.length || f.patterns.some((p) => matchesPattern(t.name, p) && !(t.paid_only && p.trim() === "*"))) &&
      (!f.providers?.length || f.providers.includes(t.provider)) &&
      (!f.tags?.length || f.tags.every((g) => t.tags.includes(g))),
  );
}

/** The public catalog row. */
export function publicTool(t: ToolSpec, env: Env) {
  return {
    name: t.name,
    provider: t.provider,
    description: t.description,
    parameters: t.parameters,
    needs_connection: t.needs_connection,
    price_usd: t.price_usd,
    tags: t.tags,
    mutating: t.mutating,
    free: !!t.free,
    paid_only: !!t.paid_only,
    status: toolEnabled(t, env) ? "available" : "coming soon",
  };
}

/** MCP tool names cannot carry dots in every client: github.list_repos <-> github_list_repos. */
export const mcpName = (name: string) => name.replace(/\./g, "_");
export function fromMcpName(mcp: string): ToolSpec | undefined {
  return TOOLS.find((t) => mcpName(t.name) === mcp) ?? (mcp === "twocaptcha_solve" ? toolByName(CAPTCHA_BUSTER) : undefined);
}
