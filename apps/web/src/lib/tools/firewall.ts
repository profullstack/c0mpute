// The agent firewall hook (ThreatCrush). When an owner turns it on, every
// tool call is checked before it runs (direction "call") and its result
// before it is returned (direction "result"):
//
//   POST https://threatcrush.com/api/v1/firewall/check
//   Authorization: Bearer <tc key>   (the owner's own key, or the platform key)
//   {"direction","tool","payload","context":{"owner","session","source":"c0mpute"}}
//   200 {"verdict":"allow"|"flag"|"block"|"redact","reasons":[],"rule_ids":[],"redacted":{}|null,"latency_ms":12}
//
// block -> the tool returns "blocked by policy: <reason>" to the model;
// redact -> the redacted payload is used instead. When ThreatCrush cannot
// answer (timeout: 3 s for read tools, 10 s for mutating ones, where an
// owner's plain-English policy may go to an LLM judge; 401, 402 out of
// credit, 5xx, no key), the owner's setting
// decides: fail-open lets the call through, fail-closed blocks it. Defaults:
// fail-open for read tools, fail-closed for mutating ones. The firewall is
// OFF unless the owner turns it on, so nothing changes for anyone else.

export type Verdict = "allow" | "flag" | "block" | "redact";
export type FirewallSettings = { firewall: boolean; fail_reads: "open" | "closed"; fail_writes: "open" | "closed" };
export type FirewallOutcome = {
  verdict: Verdict;
  reasons: string[];
  rule_ids: string[];
  redacted: unknown;
  /** How the verdict was reached: checked, off, or the fail mode when ThreatCrush could not answer. */
  via: "checked" | "off" | "fail-open" | "fail-closed";
  latency_ms: number;
};

export const FIREWALL_TIMEOUT_MS = 3_000;
export const FIREWALL_WRITE_TIMEOUT_MS = 10_000;
export const FIREWALL_MAX_TIMEOUT_MS = 15_000;
export const DEFAULT_FIREWALL_URL = "https://threatcrush.com/api/v1/firewall/check";

export type FirewallDeps = {
  url: string;
  /** The owner's own ThreatCrush key, else the platform key, else null. */
  key: string | null;
  fetch?: typeof fetch;
  /** Override for read tools / mutating tools (ms). */
  timeoutMs?: number;
  writeTimeoutMs?: number;
};

const OFF: FirewallOutcome = { verdict: "allow", reasons: [], rule_ids: [], redacted: null, via: "off", latency_ms: 0 };

export async function firewallCheck(
  s: FirewallSettings,
  input: { direction: "call" | "result"; tool: string; mutating: boolean; payload: unknown; owner: string; session: string },
  deps: FirewallDeps,
): Promise<FirewallOutcome> {
  if (!s.firewall) return OFF;
  const t0 = Date.now();
  const failClosed = (input.mutating ? s.fail_writes : s.fail_reads) === "closed";
  const failed = (why: string): FirewallOutcome => ({
    verdict: failClosed ? "block" : "allow",
    reasons: [failClosed ? `firewall unavailable (${why}); this owner fails closed for ${input.mutating ? "mutating" : "read"} tools` : `firewall unavailable (${why}); allowed (fail-open)`],
    rule_ids: [],
    redacted: null,
    via: failClosed ? "fail-closed" : "fail-open",
    latency_ms: Date.now() - t0,
  });
  if (!deps.key) return failed("no ThreatCrush key configured");
  let res: Response;
  try {
    res = await (deps.fetch ?? fetch)(deps.url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${deps.key}`, "user-agent": "c0mpute-tools/1 (+https://c0mpute.com/tools)" },
      body: JSON.stringify({ direction: input.direction, tool: input.tool, payload: input.payload, context: { owner: input.owner, session: input.session, source: "c0mpute" } }),
      signal: AbortSignal.timeout(Math.min(input.mutating ? (deps.writeTimeoutMs ?? FIREWALL_WRITE_TIMEOUT_MS) : (deps.timeoutMs ?? FIREWALL_TIMEOUT_MS), FIREWALL_MAX_TIMEOUT_MS)),
    });
  } catch (e) {
    return failed(e instanceof DOMException && e.name === "TimeoutError" ? "timeout" : "unreachable");
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return failed(res.status === 402 ? "HTTP 402: no ThreatCrush credit" : res.status === 401 ? "HTTP 401: key refused" : `HTTP ${res.status}`);
  }
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const verdict = body?.verdict;
  if (verdict !== "allow" && verdict !== "flag" && verdict !== "block" && verdict !== "redact") return failed("unreadable answer");
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 20) : []) as string[];
  // A redact verdict with nothing to use instead is treated as a block: never pass the original through.
  if (verdict === "redact" && (body?.redacted === undefined || body?.redacted === null)) {
    return { verdict: "block", reasons: [...list(body?.reasons), "redact verdict without a redacted payload"], rule_ids: list(body?.rule_ids), redacted: null, via: "checked", latency_ms: Date.now() - t0 };
  }
  return { verdict, reasons: list(body?.reasons), rule_ids: list(body?.rule_ids), redacted: verdict === "redact" ? body?.redacted : null, via: "checked", latency_ms: Date.now() - t0 };
}

export const blockedMessage = (o: FirewallOutcome) => `blocked by policy: ${o.reasons[0] ?? o.rule_ids[0] ?? "the firewall refused this call"}`;
