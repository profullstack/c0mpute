// How a resumable turn talks to the network, on whichever server runs it: the
// first time (from the completions route) or after a restart (recovery).

import { billingSubject } from "./billed-subject";
import { forwardChat, parseChatRequest, withRouteComment, type ChatMessage, type ChatRequest, type Upstream } from "./completions";
import type { Router } from "@/lib/router";
import { pluginChatResponse } from "./plugin-http";
import { pinRoutedModel, routeRequest, routedChat } from "./routed";
import { CONTINUE_PROMPT, type RunOpener } from "./runs";
import { groundQuestion, groundedMessages, lastUserText, needsWeb, questionUrls, type Grounding } from "./web-grounding";
import { commandOnlyTurn, connectReply, moshStream, textAnswerStream, type MoshDeps } from "../mosh/chat";

/** The messages for a continued answer: history, the partial answer, then "continue". */
export function continuationMessages(messages: ChatMessage[], partial: string): ChatMessage[] {
  if (!partial.trim()) return messages;
  return [...messages, { role: "assistant", content: partial }, { role: "user", content: CONTINUE_PROMPT }];
}

/** The SSE event that hands the browser a grounded turn's sources (shown as cards). */
export const SOURCES_OBJECT = "c0mpute.sources";

const enc = new TextEncoder();
const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const status = (message: string) => `: status ${JSON.stringify({ state: "grounding", stage: "grounding", message })}\n\n`;

export type OpenerDeps = {
  router?: () => Router | null;
  /** Web grounding (tests swap it). */
  ground?: (question: string, opts: { signal: AbortSignal; onStatus: (m: string) => void; namedOnly?: boolean }) => Promise<Grounding | null>;
  /**
   * moshscript for this person (lib/mosh): their runners and whether the model
   * may run code too (it may only when they can pay). Null: off for them.
   */
  mosh?: (user: { id: string; coinpay_sub: string | null }) => { deps: MoshDeps; modelRuns: boolean } | null;
  /**
   * Network tools by default (lib/tools/toolkits/chat.ts): a turn about c0mpute
   * or one of Profullstack's properties answers through the c0mpute and
   * profullstack toolkits. Null: not for this turn, go on as usual.
   */
  network?: (o: { body: Record<string, unknown>; req: ChatRequest; upstream: Upstream; user: { id: string; coinpay_sub: string | null }; signal: AbortSignal; withPlugins: boolean }) => Promise<ReadableStream<Uint8Array> | null>;
};

/** A plugin turn offers the mosh tools only to someone who can pay for a run. */
const pluginMosh = (m: { deps: MoshDeps; modelRuns: boolean } | null) => (m?.modelRuns ? m.deps : null);

/** moshscript is on for a run unless the request says `mosh: false`; never on a continued (recovered) answer. */
const moshFor = (opts: OpenerDeps, req: { userId: string; coinpaySub: string | null; body: Record<string, unknown> }, cont: unknown) =>
  !cont && req.body.mosh !== false && opts.mosh ? opts.mosh({ id: req.userId, coinpay_sub: req.coinpaySub }) : null;

export function chatRunOpener(upstreamFor: (subject: string | null) => Upstream, opts: OpenerDeps = {}): RunOpener {
  const ground = opts.ground ?? ((q, o) => groundQuestion(q, o));
  return async (req, signal, cont) => {
    const parsed = parseChatRequest(req.body);
    if (typeof parsed === "string") throw new Error(parsed);
    // The CoinPay sub when linked, else the signed `c0mpute:<id>`: without it
    // an unlinked person was metered as our server's IP, one shared allowance.
    const upstream = upstreamFor(billingSubject({ id: req.userId, coinpay_sub: req.coinpaySub }));
    if (!cont && opts.network) {
      const s = await opts.network({ body: req.body, req: { ...parsed, stream: true }, upstream, user: { id: req.userId, coinpay_sub: req.coinpaySub }, signal, withPlugins: req.withPlugins }).catch(() => null);
      if (s) return s;
    }
    // /connect <node> and /disconnect (lib/mosh/chat.ts) answer at once, no model, on every path.
    if (!cont) {
      const m = moshFor(opts, req, cont);
      const direct = m ? await connectReply(parsed.messages, m.deps) : null;
      if (direct !== null) return textAnswerStream(direct);
    }
    // A message that is only $(cmd) / mosh blocks runs straight on the exec
    // container and its output is the answer (lib/mosh onlyRuns): the plugin
    // loop would hand it to a model first (2026-12-02 share f-5M5tXyrsO-7FAM).
    if (!cont && commandOnlyTurn(parsed.messages) !== null) {
      const m = moshFor(opts, req, cont);
      if (m) return moshStream({ messages: parsed.messages, open: async () => null, deps: m.deps, modelRuns: false, events: req.body.plugin_events === true, signal });
    }
    if (req.withPlugins) {
      // A plugin turn runs again after a restart. Approvals are dropped then: an
      // approved destructive call may already have run, so it asks again.
      const approvals = cont ? [] : Array.isArray(req.body.approvals) ? req.body.approvals : [];
      let pinned = await pinRoutedModel(opts.router?.() ?? null, parsed, req.body);
      // Plugins bring their own web search tool, but a page the person pasted is
      // read up front (2026-11-30: "is this page up to date? <url>" got "I cannot browse").
      const asked = lastUserText(parsed.messages);
      if (req.body.web === true && !parsed.command && questionUrls(asked).length) {
        const g = await ground(asked, { signal, onStatus: () => {}, namedOnly: true }).catch(() => null);
        if (g) pinned = { ...pinned, messages: groundedMessages(pinned.messages, g) };
      }
      const res = await pluginChatResponse({ userId: req.userId, upstream, req: pinned, approvals, events: req.body.plugin_events === true, signal, mosh: pluginMosh(moshFor(opts, req, cont)) });
      return res.body;
    }
    const messages = cont ? continuationMessages(parsed.messages, cont.partial) : parsed.messages;
    const web = req.body.web === true;
    // Nodes default to 512 output tokens, which cut a full answer off mid-table
    // (2026-11-22); the web chat asks for room unless the caller set a limit.
    const room = (n: number): ChatRequest => (web && parsed.max_tokens === undefined ? { ...parsed, max_tokens: n } : parsed);
    const open = (msgs: ChatMessage[], grounded = false) => openAnswer(upstream, opts.router?.() ?? null, req.body, room(grounded ? 1600 : 1200), msgs, signal);

    // The web chat asks for grounding (`web: true`); API clients keep the plain path.
    const question = lastUserText(parsed.messages);
    // A prompt command (/analyze, /runway...) works from the person's data and plugins, not a web search.
    const plain = !web || parsed.command || !needsWeb(question);
    const first = (msgs: ChatMessage[]) => (plain ? open(msgs) : Promise.resolve(groundedAnswer(msgs)));

    // moshscript: the person's $(cmd) and scripts run first; a ```mosh block the
    // model writes runs and the answer goes on (later steps skip grounding).
    const mosh = moshFor(opts, req, cont);
    if (mosh) {
      return moshStream({
        messages,
        open: (msgs, step) => (step === 0 ? first(msgs) : open(msgs)),
        deps: mosh.deps,
        modelRuns: mosh.modelRuns,
        events: req.body.plugin_events === true,
        signal,
      });
    }
    return first(messages);

    /** Stream at once: where the search is, then the sources, then the answer. */
    function groundedAnswer(messages: ChatMessage[]): ReadableStream<Uint8Array> {
    let inner: ReadableStreamDefaultReader<Uint8Array> | null = null;
    return new ReadableStream<Uint8Array>({
      async start(ctrl) {
        const push = (s: string) => {
          try {
            ctrl.enqueue(enc.encode(s));
          } catch {}
        };
        const g = await ground(question, { signal, onStatus: (m) => push(status(m)) }).catch(() => null);
        if (signal.aborted) return void ctrl.close();
        if (g) push(sse({ object: SOURCES_OBJECT, query: g.query, sources: g.sources }));
        push(status(g ? `asking a node, with ${g.sources.length} sources…` : "asking a node…"));
        let body: ReadableStream<Uint8Array> | null;
        try {
          body = await open(g ? groundedMessages(messages, g) : messages, !!g);
        } catch (e) {
          push(sse({ error: { message: e instanceof Error ? e.message : String(e), type: "c0mpute_error", code: 502 } }) + "data: [DONE]\n\n");
          return void ctrl.close();
        }
        if (!body) return void ctrl.close();
        inner = body.getReader();
        try {
          for (;;) {
            const { done, value } = await inner.read();
            if (done) break;
            if (value?.byteLength) ctrl.enqueue(value);
          }
          ctrl.close();
        } catch (e) {
          ctrl.error(e);
        }
      },
      cancel() {
        void inner?.cancel().catch(() => {});
      },
    });
    }
  };
}

/** One answer from the network: through the model router for "auto" turns, else (or on any router failure) direct. */
async function openAnswer(
  upstream: Upstream,
  router: Router | null,
  body: Record<string, unknown>,
  parsed: ChatRequest,
  messages: ChatMessage[],
  signal: AbortSignal,
): Promise<ReadableStream<Uint8Array> | null> {
  const route = router ? routeRequest(body) : null;
  if (router && route) {
    try {
      const res = await routedChat({ router, upstream, req: { ...parsed, messages, stream: true }, route, signal });
      if (res.ok && res.body && (res.headers.get("content-type") ?? "").includes("event-stream")) return withRouteComment(res.body, res.headers);
      await res.body?.cancel().catch(() => {});
    } catch (e) {
      if (signal.aborted) throw e;
    }
  }
  const up = await forwardChat(upstream, { ...parsed, messages }, signal);
  const type = up.headers.get("content-type") ?? "";
  if (!up.ok || !type.includes("event-stream")) {
    const text = await up.text().catch(() => "");
    let message = `the c0mpute network is restarting or busy (upstream HTTP ${up.status}); try again in a minute`;
    try {
      message = JSON.parse(text).error?.message ?? message;
    } catch {}
    throw new Error(message);
  }
  // A run answers with its own headers, so Infernet's route headers would be
  // lost: they travel as a `: route` comment (`c0mpute chat --debug` prints
  // served_by from it).
  return up.body ? withRouteComment(up.body, up.headers) : null;
}
