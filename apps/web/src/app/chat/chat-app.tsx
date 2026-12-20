"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { clock as mmss, liveStatus } from "@/lib/chat/eta";
import type { LiveStats } from "@/lib/chat/live-stats";
import { SignInOptions } from "@/components/sign-in-options";
import { CodeBlock } from "@/components/CodeBlock";
import { parseImageCommand, textHistory } from "@/lib/chat/images";
import { audioExtension, describeNodeProgress, parseMusicCommand, sanitizeNodeProgress, type MusicCommand } from "@/lib/chat/music";
import { describeAlbumStage, sanitizeAlbum, trackFileBase, parseAlbumCommand, type AlbumCommand, type AlbumTrack } from "@/lib/chat/album";
import { describePromoProgress, detectPromoRequest, parsePromoCommand, type PromoCommand, type PromoScene } from "@/lib/chat/promo";
import { collectPushFiles, parseConnectCommand, parsePushCommand, type ConnectCommand, type PushCommand } from "@/lib/chat/push-shared";
import { topUpPrompt } from "@/lib/chat/topup-prompt";
import { parseWorkspaceCommand, RUN_FINAL, type Chunk as WsChunk, type RunView, type WorkspaceCommand } from "@/lib/workspace/shared";
import { parseShellConnect, pickShellNode, shellNodesText, WORKSPACE_HOWTO, type ShellConnect, type ShellNode } from "@/lib/chat/shell-connect";
import { describeVideoProgress, parseVideoCommand, videoPollOutcome, videoRequestBody, type VideoCommand } from "@/lib/chat/videos";
import { adultModeActive, slashCommand, slashReplyText, SUGGESTIONS } from "@/lib/chat/commands";
import { completeCommands, PACK_NOTES, splitCommand } from "@/lib/chat/command-registry";
import { parsePluginCommand, PLUGIN_EVENT_OBJECT, PLUGIN_HELP, type PluginCommand, type PluginEvent } from "@/lib/chat/plugin-shared";
import { Markdown, SourceCards, type SourceCard } from "./markdown";
import { adopt, serverIsNewer, slimForSync, syncPlan, type ServerSummary } from "@/lib/chat/sync-merge";
import { PluginsPanel, pluginsApi, signInPopup, ToolCard, type ToolView } from "./plugins-panel";

const PUSH_NODE = "c0_push_node";
/** `/connect shell`: the node id whose workspace VM runs the person's own $(cmd). */
const SHELL_NODE = "c0_shell_node";

function shellNodeChoice(): string | null {
  try {
    return localStorage.getItem(SHELL_NODE);
  } catch {
    return null;
  }
}
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/** A terminal spinner: one braille frame every 80 ms. */
function Spinner() {
  const [i, setI] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setI((n) => (n + 1) % SPIN.length), 80);
    return () => clearInterval(t);
  }, []);
  return (
    <span className="accent inline-block w-[1ch]" aria-hidden>
      {SPIN[i]}
    </span>
  );
}

/** Seconds since a push started, ticking once a second. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="text-[var(--color-dim)]">{clock(Math.max(0, Math.round((now - since) / 1000)))}</span>;
}

const PUSH_STAGE: Record<string, string> = {
  queued: "waiting for your node to pick it up",
  publishing: "your node is publishing",
  deleting: "your node is taking the site down",
};

function PushCard({ p }: { p: PushView }) {
  const running = !PUSH_FINAL.has(p.status);
  return (
    <div className="mt-2 border border-[var(--color-rule)] p-3 text-xs space-y-1 max-w-[640px]" aria-live="polite">
      <p className="flex items-center gap-2">
        {running ? <Spinner /> : <span className={p.status === "failed" ? "text-[var(--color-warn)]" : "accent"}>{p.status === "failed" ? "✗" : "✓"}</span>}
        <span>
          {p.action === "rm" ? "rm" : "push"} hosting <b>{p.name}</b>
          {p.node ? <span className="text-[var(--color-dim)]"> via {p.node}</span> : null}
        </span>
        <span className="ml-auto">{running ? <Elapsed since={p.started} /> : null}</span>
      </p>
      {running && (
        <p className="text-[var(--color-dim)]">
          {PUSH_STAGE[p.status] ?? p.status}
          {p.progress ? <> · <span className="text-[var(--color-fg)]">{p.progress}</span></> : null}
        </p>
      )}
      {p.action === "publish" && <p className="text-[var(--color-dim)]">{p.files} files · paid hosts from the d1sks marketplace (--disks auto)</p>}
      {p.status === "live" && p.url && (
        <p>
          live:{" "}
          <a href={p.url} target="_blank" rel="noreferrer" className="accent underline break-all">
            {p.url}
          </a>
          {p.copies != null ? <span className="text-[var(--color-dim)]"> · {p.copies} copies</span> : null}
        </p>
      )}
      {p.status === "deleted" && <p className="text-[var(--color-dim)]">site removed from the network</p>}
      {p.error && <p className="text-[var(--color-warn)] break-words">{p.error}</p>}
    </div>
  );
}

/** A `/files` or `/run` request (lib/workspace): output kept to WS_KEEP chars per stream in the saved chat. */
type WsView = {
  id: string | null;
  node: string;
  op: string;
  what: string;
  status: string;
  after: number;
  out: string;
  err: string;
  clipped: boolean;
  result: RunView["result"];
  error: string | null;
  started: number;
};
const WS_KEEP = 64 * 1024;

const WS_STAGE: Record<string, string> = {
  starting: "sending it to your node…",
  queued: "waiting for your node to pick it up (it polls every few seconds)",
  delivered: "running in your workspace VM",
};

function WorkspaceCard({ w }: { w: WsView }) {
  const running = !RUN_FINAL.has(w.status) && w.status !== "refused";
  const r = w.result;
  const failed = !!w.error || w.status === "failed" || w.status === "expired" || w.status === "refused" || (r?.code != null && r.code !== 0);
  return (
    <div className="mt-2 border border-[var(--color-rule)] p-3 text-xs space-y-1 max-w-[760px]" aria-live="polite">
      <p className="flex items-center gap-2">
        {running ? <Spinner /> : <span className={failed ? "text-[var(--color-warn)]" : "accent"}>{failed ? "✗" : "✓"}</span>}
        <span className="min-w-0 truncate">
          {w.op === "exec" ? "run" : `files ${w.op}`} <span className="text-[var(--color-dim)]">on</span> <b>{w.node}</b>
          <span className="text-[var(--color-dim)]"> · {w.what}</span>
        </span>
        <span className="ml-auto whitespace-nowrap">
          {running ? <Elapsed since={w.started} /> : r ? <span className="text-[var(--color-dim)]">{(r.duration_ms / 1000).toFixed(1)}s</span> : null}
        </span>
      </p>
      {running && <p className="text-[var(--color-dim)]">{WS_STAGE[w.status] ?? w.status}</p>}
      {w.out && <pre className="whitespace-pre-wrap break-words max-h-[480px] overflow-auto border border-[var(--color-rule)] p-2">{w.out}</pre>}
      {w.err && <pre className="whitespace-pre-wrap break-words max-h-[240px] overflow-auto border border-[var(--color-rule)] p-2 text-[var(--color-warn)]">{w.err}</pre>}
      {w.clipped && <p className="text-[var(--color-dim)]">output shortened here; the whole run: c0mpute files / GET /api/v1/workspace/runs/{w.id}</p>}
      {!running && r && !w.error && (
        <p className="text-[var(--color-dim)]">
          exit {r.code ?? "?"}
          {r.timed_out ? " (timed out)" : ""}
          {r.truncated ? " · output cut at 1 MiB" : ""} · ran in {r.backend ?? "a VM"}
          {r.guest ? ` (guest ${r.guest})` : ""}, not on the node&apos;s host
        </p>
      )}
      {w.error && <p className="text-[var(--color-warn)] break-words">{w.error}</p>}
    </div>
  );
}

function VideoCard({ v, revealed, onReveal, onCancel }: { v: VideoView; revealed: boolean; onReveal: () => void; onCancel?: () => void }) {
  const running = v.status === "starting" || v.status === "pending";
  const hidden = v.adult && !revealed;
  return (
    <div className="mt-2 border border-[var(--color-rule)] p-3 text-xs space-y-2 max-w-[640px]" aria-live="polite">
      <p className="flex items-center gap-2">
        {running ? <Spinner /> : <span className={v.status === "failed" ? "text-[var(--color-warn)]" : "accent"}>{v.status === "failed" ? "✗" : "✓"}</span>}
        <span className="min-w-0 truncate">
          {v.adult ? "18+ video" : "video"} <span className="text-[var(--color-dim)]">· {v.model}</span>
        </span>
        <span className="ml-auto">
          {running ? <Elapsed since={v.started} /> : v.seconds ? <span className="text-[var(--color-dim)]">{clock(v.seconds)}</span> : null}
        </span>
        {running && v.id && onCancel && (
          <button type="button" onClick={onCancel} className="border border-[var(--color-warn)] px-2 text-[var(--color-warn)]" title="stop this clip: it leaves the network's queue at once">
            cancel
          </button>
        )}
      </p>
      {running && <p className="text-[var(--color-dim)]">{v.status === "starting" ? "sending it to the network…" : v.progress ?? "queued for a c0mpute worker"}</p>}
      {v.status === "done" && v.url && (
        <figure className="space-y-1">
          {hidden ? (
            <button className="relative block w-full overflow-hidden border border-[var(--color-rule)] bg-black" onClick={onReveal}>
              <video src={v.url} preload="metadata" muted playsInline className="w-full blur-2xl scale-110" aria-hidden />
              <span className="absolute inset-0 grid place-items-center text-sm bg-black/40 text-white">18+ · click to show</span>
            </button>
          ) : (
            <video controls playsInline preload="metadata" src={v.url} className="w-full border border-[var(--color-rule)] bg-black" />
          )}
          {!hidden && (
            <a href={v.url} download="c0mpute-clip.mp4" className="underline text-[var(--color-dim)] hover:text-[var(--color-fg)]">
              download mp4
            </a>
          )}
        </figure>
      )}
      {v.error && <p className="text-[var(--color-warn)] break-words">{v.error}</p>}
    </div>
  );
}

// An image turn keeps its picture only for this session (a blob: URL); what is
// saved to localStorage is the text placeholder, and the model never sees it.
// Music turns work the same way (`audio` is a session blob: URL, `audioType` its MIME type).
type Msg = {
  role: "user" | "assistant" | "system";
  content: string;
  imageTurn?: boolean;
  image?: string;
  audio?: string;
  audioType?: string;
  /** The music job a song message came from, so late cover art finds it. */
  musicJob?: string;
  /** A promo video: storyboard frames while it renders, then the MP4 (served by /api/v1/promo/<id>). */
  promo?: { id: string; scenes: PromoScene[]; vertical: boolean; video?: string; captions?: string; duration?: number; title?: string; motion?: string };
  /** An album: band, title, cover and tracks (each plays from /api/v1/music/<track id>), then the zip. */
  album?: { id: string; band: string | null; album: string | null; genre: string | null; concept: string | null; cover: string | null; zip: string | null; tracks: AlbumTrack[] };
  /** The image job a picture came from, so /push can publish it later. */
  imageJob?: string;
  /** An adult (18+) result: shown blurred until clicked, never pushed or shared. */
  adult?: boolean;
  revealed?: boolean;
  /** A `/push hosting` turn: polled live until the site is up (or gone). */
  push?: PushView;
  /** A `/files` or `/run` turn: polled live (and after a reload) until it ends. */
  workspace?: WsView;
  /** A `/video` turn: polled (across reloads and deploys) until the MP4 is ready. */
  video?: VideoView;
  /** Chat plugin tool steps this assistant turn took (calls, results, approvals). */
  tools?: ToolView[];
  /** A resumable turn still streaming: reattached after a reload or a dropped connection. */
  run?: string;
  /** Where a turn is before its first word (queued, running on a node): shown until text arrives. */
  status?: string;
  /** The web pages a grounded answer drew on (photo cards, [n] citations). */
  sources?: SourceCard[];
  /** Live turn stats from the server's `: stats` lines: time, estimate, tokens, speed. */
  stats?: LiveStats;
};
type VideoView = {
  /** null until POST /api/v1/videos answers. */
  id: string | null;
  prompt: string;
  model: string;
  adult: boolean;
  status: "starting" | "pending" | "done" | "failed";
  progress: string | null;
  seconds: number | null;
  url: string | null;
  error: string | null;
  started: number;
};
type PushView = {
  id: string;
  name: string;
  action: "publish" | "rm";
  status: string;
  progress: string | null;
  node: string | null;
  files: number;
  url: string | null;
  site_id: string | null;
  copies: number | null;
  error: string | null;
  started: number;
};
const PUSH_FINAL = new Set(["live", "failed", "deleted"]);
type Convo = { id: string; title: string; model: string; messages: Msg[]; updated: number };
type Balance = { spendable_usd: string; earned_spendable_usd: string; prepaid_available_usd: string };
type Me = { id: string; did: string; name: string | null; balance?: Balance | null; adult_verified_at?: string | null };
type Key = { id: string; label: string; prefix: string; created_at: string; last_used_at: string | null };

const STORE = "c0_chats_v1";
/** A shared chat to copy in once signed in ("Continue this conversation"). */
const PENDING_IMPORT = "c0_pending_import";
// How long the chat keeps polling a media job: the network queues a job up to
// 2 h for a free worker, then renders it.
const QUEUE_DEADLINE_MS = 3 * 60 * 60_000;
const clock = (s: number) => (s < 120 ? `${s}s` : `${Math.floor(s / 60)} min`);

const ADULT_MODE = "c0_adult_mode";
/** "0" = this browser turned web search (pit.world) off; anything else = on (the default). */
const WEB_SEARCH = "c0_web_search";

/**
 * 18+ mode. Turning it on takes an attestation (a checkbox and a confirm),
 * stored on the account with its time; after that this browser can switch
 * it on and off. Adult images are drawn only for accounts with a paid
 * balance, render blurred until clicked, and are never pushed or shared.
 * The child-safety rules apply either way.
 */
function AdultSettings({ me, setMe, on, setOn }: { me: Me; setMe: (m: Me) => void; on: boolean; setOn: (v: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const [over18, setOver18] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const verified = !!me.adult_verified_at;
  async function attest() {
    setErr(null);
    if (!over18) return setErr("tick the box first");
    if (!window.confirm("Confirm you are 18 or older. Content involving minors or real, identifiable people is never allowed and leads to account termination and reporting.")) return;
    const r = await fetch("/api/v1/me/adult", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ over_18: true, confirm: true }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return setErr(j.error?.message ?? `HTTP ${r.status}`);
    setMe({ ...me, adult_verified_at: j.adult_verified_at });
    setOn(true);
    setOpen(false);
  }
  async function revoke() {
    await fetch("/api/v1/me/adult", { method: "DELETE" }).catch(() => {});
    setMe({ ...me, adult_verified_at: null });
    setOn(false);
  }
  if (verified) {
    return (
      <div className="space-y-1">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />
          <span>18+ mode {on ? "on" : "off"}</span>
        </label>
        <button onClick={revoke} className="hover:text-[var(--color-fg)]">
          remove 18+ verification
        </button>
      </div>
    );
  }
  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className="hover:text-[var(--color-fg)]">
        18+ mode: off
      </button>
    );
  }
  return (
    <div className="space-y-2 border border-[var(--color-rule)] p-2">
      <label className="flex items-start gap-2">
        <input type="checkbox" checked={over18} onChange={(e) => setOver18(e.target.checked)} className="mt-1" />
        <span>
          I am 18 or older and adult content is legal where I am. I will not request content involving minors (real, drawn or
          &quot;young-looking&quot;) or real, identifiable people. See the <a href="/terms">terms</a>.
        </span>
      </label>
      {err && <p className="text-[var(--color-warn)]">{err}</p>}
      <div className="flex gap-3">
        <button onClick={attest} className="accent hover:text-[var(--color-fg)]">
          confirm
        </button>
        <button onClick={() => setOpen(false)} className="hover:text-[var(--color-fg)]">
          cancel
        </button>
      </div>
    </div>
  );
}

/**
 * What this person can spend on inference: money they topped up at /checkout
 * plus what their own nodes earned. Chat still works at zero - the network
 * serves the free, rate-limited tier - so this is information, not a gate.
 */
function BalanceLine({ balance }: { balance: Balance | null }) {
  if (!balance) {
    return (
      <p className="text-[var(--color-dim)]">
        no balance ·{" "}
        <a className="hover:text-[var(--color-fg)] underline" href="/checkout">
          top up
        </a>
      </p>
    );
  }
  const spendable = Number(balance.spendable_usd ?? 0);
  const earned = Number(balance.earned_spendable_usd ?? 0);
  return (
    <p title={`prepaid $${balance.prepaid_available_usd} · earned $${balance.earned_spendable_usd}`}>
      balance{" "}
      <span className={spendable > 0 ? "accent" : "text-[var(--color-warn)]"}>
        ${spendable < 0.01 && spendable > 0 ? spendable.toFixed(6) : spendable.toFixed(2)}
      </span>
      {earned > 0 ? <span className="text-[var(--color-dim)]"> (incl. earned)</span> : null} ·{" "}
      <a className="hover:text-[var(--color-fg)] underline" href="/checkout">
        top up
      </a>
    </p>
  );
}

function load(): Convo[] {
  try {
    const v = JSON.parse(localStorage.getItem(STORE) ?? "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
function save(c: Convo[]) {
  try {
    const slim = c.slice(0, 100).map((cv) => ({
      ...cv,
      messages: cv.messages.map(({ image: _image, audio: _audio, audioType: _audioType, revealed: _revealed, status: _status, ...m }) => m),
    }));
    localStorage.setItem(STORE, JSON.stringify(slim));
  } catch {}
}
const newConvo = (model: string): Convo => ({
  id: Math.random().toString(36).slice(2),
  title: "new chat",
  model,
  messages: [],
  updated: Date.now(),
});

/** An error the server put in the stream (not a dropped connection, so not worth reattaching). */
class StreamError extends Error {}

/** The stream went silent: a dead connection (the server sends a keepalive every 15 s), so reattach. */
class StreamStalled extends Error {}

/** No byte for this long means the connection is dead (server keepalives come every 15 s). */
const STREAM_IDLE_MS = 45_000;

/**
 * The waiting line before a turn's first word, ticking once a second: an
 * estimate like "(about 211 s)" counts down from when it arrived, and the
 * time waited so far is always shown (a static number read like a hang).
 * Mounted when the turn starts, so its first render is the send time.
 */
function LiveStatus({ status }: { status?: string }) {
  const [started] = useState(() => Date.now());
  // When the current status arrived (React's "adjust state while rendering" pattern).
  const [since, setSince] = useState<{ s: string | undefined; at: number }>({ s: status, at: started });
  if (since.s !== status) setSince({ s: status, at: Date.now() });
  const [now, setNow] = useState(started);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return <span className="text-[var(--color-dim)] tabular-nums">{`// ${liveStatus(status, since.at, started, Math.max(now, since.at))} ▍`}</span>;
}

/** The human line in a `: status {...}` SSE comment (where the turn is: queued, running on a node). */
function statusLine(line: string): string | null {
  if (!line.startsWith(": status")) return null;
  try {
    const s = JSON.parse(line.slice(8).trim()) as { message?: unknown };
    return typeof s.message === "string" && s.message ? s.message : null;
  } catch {
    return null;
  }
}

/** A `: stats {...}` SSE comment (lib/chat/live-stats.ts). */
function parseStatsLine(line: string): LiveStats | null {
  if (!line.startsWith(": stats")) return null;
  try {
    const s = JSON.parse(line.slice(7).trim()) as LiveStats;
    return typeof s?.elapsed_ms === "number" ? s : null;
  } catch {
    return null;
  }
}

/** "0:12 · writing · ~45 tokens · 3.6 tok/s · first token 4.1 s · qwen2.5-coder:7b" */
function statsText(s: LiveStats): string {
  const parts = [mmss(s.elapsed_ms / 1000)];
  if (s.phase === "queued") {
    parts.push("waiting for a node");
    if (s.eta_ms !== undefined) parts.push(s.eta_ms > 0 ? `about ${mmss(s.eta_ms / 1000)} left` : "past the estimate");
  } else {
    parts.push(`${s.estimated ? "~" : ""}${s.tokens_out} tokens`);
    if (s.tokens_per_s) parts.push(`${s.tokens_per_s} tok/s`);
    if (s.ttft_ms !== undefined) parts.push(`first token ${(s.ttft_ms / 1000).toFixed(1)} s`);
  }
  if (s.model) parts.push(s.model);
  return parts.join(" · ");
}

function StatsBar({ s }: { s: LiveStats }) {
  return (
    <div className="mt-1 text-xs text-[var(--color-dim)] tabular-nums" title="elapsed · tokens (~ = estimated from text) · speed · time to first token · model">
      {s.phase === "done" ? "✓ " : "⏱ "}
      {statsText(s)}
    </div>
  );
}

/** Keep only well-formed http(s) sources from the stream (they come from web pages). */
function cleanSources(raw: unknown[]): SourceCard[] {
  const out: SourceCard[] = [];
  for (const r of raw) {
    const s = r as Record<string, unknown>;
    if (typeof s?.url !== "string" || !/^https?:\/\//.test(s.url) || typeof s.n !== "number") continue;
    out.push({
      n: s.n,
      url: s.url,
      title: String(s.title ?? s.url).slice(0, 200),
      host: String(s.host ?? "").slice(0, 100),
      image: typeof s.image === "string" && /^https:\/\//.test(s.image) ? s.image : null,
      snippet: String(s.snippet ?? "").slice(0, 300),
    });
  }
  return out.slice(0, 8);
}

/** Read an OpenAI-style SSE body, calling onDelta with each content piece. */
async function readStream(
  res: Response,
  onDelta: (t: string) => void,
  onEvent?: (e: PluginEvent) => void,
  onStatus?: (s: string) => void,
  onSources?: (s: SourceCard[]) => void,
  onStats?: (s: LiveStats) => void,
) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    let idle: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<never>((_, reject) => {
      idle = setTimeout(() => reject(new StreamStalled("the connection went quiet")), STREAM_IDLE_MS);
    });
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await Promise.race([reader.read(), stalled]);
    } catch (e) {
      if (e instanceof StreamStalled) void reader.cancel().catch(() => {});
      throw e;
    } finally {
      clearTimeout(idle);
    }
    const { done, value } = chunk;
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      const status = statusLine(line);
      if (status) {
        onStatus?.(status);
        continue;
      }
      const st = parseStatsLine(line);
      if (st) {
        onStats?.(st);
        continue;
      }
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      let j;
      try {
        j = JSON.parse(data);
      } catch {
        continue;
      }
      if (j.error) throw new StreamError(j.error.message ?? "stream error");
      if (j.object === PLUGIN_EVENT_OBJECT) {
        if (j.event && onEvent) onEvent(j.event as PluginEvent);
        continue;
      }
      if (j.object === "c0mpute.sources") {
        if (Array.isArray(j.sources) && onSources) onSources(cleanSources(j.sources));
        continue;
      }
      const t = j.choices?.[0]?.delta?.content;
      if (t) onDelta(t);
    }
  }
}

export function ChatApp({ error }: { error: string | null }) {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [models, setModels] = useState<string[]>([]);
  const [convos, setConvos] = useState<Convo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  // "/" autocomplete: the highlighted row, and whether Escape closed the list.
  const [pick, setPick] = useState(0);
  const [pickClosed, setPickClosed] = useState(false);
  // Slash commands from installed store plugins (/last30days, ...): the server expands them.
  const [storeCmds, setStoreCmds] = useState<{ name: string; usage: string; description: string; pack?: string }[]>([]);
  const refreshStoreCmds = useCallback(() => {
    fetch("/api/v1/store/installed")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { data?: { name: string; commands: string[]; command_names: string[] }[] } | null) =>
        setStoreCmds((j?.data ?? []).flatMap((p) => p.command_names.map((n, i) => ({ name: n, usage: p.commands[i] ?? `/${n}`, description: `plugin ${p.name}` })))),
      )
      .catch(() => {});
  }, []);
  const suggestions = pickClosed ? [] : completeCommands(input, storeCmds.length ? [...SUGGESTIONS, ...storeCmds] : SUGGESTIONS);
  const [busy, setBusy] = useState(false);
  // Lines sent while busy (an answer, its plugin tool calls, or a generation):
  // they go out in order once the work in front of them finishes. Stop ends
  // the current work, so the next queued line goes at once.
  const [queued, setQueued] = useState<string[]>([]);
  const [failure, setFailure] = useState<string | null>(null);
  const [tab, setTab] = useState<"chat" | "connect" | "plugins">("chat");
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  // 18+ mode for this browser (only meaningful once the account attested).
  const [adultPref, setAdultPref] = useState(false);
  useEffect(() => {
    try {
      setAdultPref(localStorage.getItem(ADULT_MODE) === "1");
    } catch {}
  }, []);
  const setAdultMode = (v: boolean) => {
    setAdultPref(v);
    try {
      localStorage.setItem(ADULT_MODE, v ? "1" : "0");
    } catch {}
  };
  const adultMode = adultModeActive(adultPref, me?.adult_verified_at);
  // Web search on pit.world: on by default, the composer toggle turns it off for this browser.
  const [webSearch, setWebSearchState] = useState(true);
  const webSearchRef = useRef(true);
  useEffect(() => {
    try {
      const off = localStorage.getItem(WEB_SEARCH) === "0";
      setWebSearchState(!off);
      webSearchRef.current = !off;
    } catch {}
  }, []);
  const setWebSearch = (v: boolean) => {
    setWebSearchState(v);
    webSearchRef.current = v;
    try {
      localStorage.setItem(WEB_SEARCH, v ? "1" : "0");
    } catch {}
  };

  useEffect(() => {
    fetch("/api/v1/me")
      .then((r) => (r.ok ? r.json() : null))
      .then(setMe)
      .catch(() => setMe(null));
    refreshStoreCmds();
    fetch("/api/v1/models")
      .then((r) => (r.ok ? r.json() : { data: [] }))
      // Router entries ("auto", "auto:high", ...) have their own options above.
      // Hosted models (kind "hosted": embeddings, rerank) are not chat models.
      .then((j) => setModels((j.data ?? []).filter((m: { kind?: string }) => m.kind !== "hosted").map((m: { id: string }) => m.id).filter((id: string) => !/^auto(:|$)/.test(id))))
      .catch(() => {});
    const c = load();
    setConvos(c);
    setActiveId(c[0]?.id ?? null);
  }, []);

  const active = convos.find((c) => c.id === activeId) ?? null;

  const update = useCallback((id: string, fn: (c: Convo) => Convo) => {
    setConvos((all) => {
      const next = all.map((c) => (c.id === id ? fn(c) : c)).sort((a, b) => b.updated - a.updated);
      save(next);
      return next;
    });
  }, []);

  // ── shared chats: /share/<id> → "Continue this conversation" lands here ──
  // The id survives a sign-in round trip in localStorage.
  useEffect(() => {
    try {
      const id = new URLSearchParams(window.location.search).get("import");
      if (id && /^[A-Za-z0-9_-]{10,32}$/.test(id)) {
        localStorage.setItem(PENDING_IMPORT, id);
        window.history.replaceState(null, "", "/chat");
      }
    } catch {}
  }, []);
  useEffect(() => {
    if (!me) return;
    let id: string | null = null;
    try {
      id = localStorage.getItem(PENDING_IMPORT);
      localStorage.removeItem(PENDING_IMPORT);
    } catch {}
    if (!id) return;
    void (async () => {
      const r = await fetch(`/api/v1/chat/shares/${encodeURIComponent(id!)}`).catch(() => null);
      if (!r?.ok) {
        setFailure("that shared chat was removed or the link is wrong");
        return;
      }
      const s = (await r.json()) as { title: string; messages: { role: "user" | "assistant"; content: string; sources?: SourceCard[] }[] };
      const c: Convo = { ...newConvo("auto"), title: s.title.slice(0, 60), messages: s.messages.map((m) => ({ role: m.role, content: m.content, ...(m.sources ? { sources: m.sources } : {}) })), updated: Date.now() };
      setConvos((all) => {
        const next = [c, ...all];
        save(next);
        return next;
      });
      setActiveId(c.id);
    })();
  }, [me]);

  /** Share the open chat: phones get the share sheet (Messages, Mail...), computers a copied link. */
  const [shareNote, setShareNote] = useState<{ convo: string; url: string; text: string } | null>(null);
  async function shareChat() {
    if (!active) return;
    const convo = active.id;
    setShareNote({ convo, url: "", text: "making a link…" });
    const res = await fetch("/api/v1/chat/shares", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ convo_id: convo, title: active.title, messages: active.messages.map((m) => ({ role: m.role, content: m.content, sources: m.sources })) }),
    }).catch(() => null);
    const j = res ? await res.json().catch(() => ({})) : {};
    if (!res?.ok || typeof j.url !== "string") {
      setShareNote({ convo, url: "", text: j.error?.message ?? "could not make a link; try again" });
      return;
    }
    const url: string = j.url;
    const phone = typeof navigator !== "undefined" && typeof navigator.share === "function" && /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
    try {
      if (phone) {
        await navigator.share({ title: active.title, text: active.title, url });
        setShareNote({ convo, url, text: "Shared. Anyone with this link can read the chat:" });
        return;
      }
      await navigator.clipboard.writeText(url);
      setShareNote({ convo, url, text: "Link copied. Paste it into a text or an email. Anyone with it can read this chat:" });
    } catch {
      setShareNote({ convo, url, text: "Here is the link. Anyone with it can read this chat:" });
    }
  }
  async function unshareChat(url: string, convo: string) {
    const id = url.split("/share/")[1];
    if (!id) return;
    const r = await fetch(`/api/v1/chat/shares/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
    setShareNote({ convo, url: "", text: r?.ok ? "Unshared. That link no longer works." : "could not unshare; try again" });
  }

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [active?.messages]);

  // ── account sync: every signed-in device sees the same conversations ──
  const convosRef = useRef<Convo[]>([]);
  convosRef.current = convos;
  const syncing = useRef(false);
  const [syncNote, setSyncNote] = useState<string | null>(null);
  const syncNow = useCallback(async () => {
    if (syncing.current) return;
    syncing.current = true;
    try {
      const r = await fetch("/api/v1/chat/conversations?since=1");
      if (r.status === 503 || r.status === 401) return setSyncNote(r.status === 503 ? "sync is off on this server" : null);
      if (!r.ok) return;
      const server = ((await r.json()).data ?? []) as ServerSummary[];
      // Empty "new chat"s and turns still streaming stay local until they have something to keep.
      const local = convosRef.current.filter((c) => c.messages.length > 0 && !c.messages.some((m) => m.run));
      const plan = syncPlan(local, server);
      const pulled: Convo[] = [];
      for (const id of plan.pull) {
        const g = await fetch(`/api/v1/chat/conversations/${encodeURIComponent(id)}`);
        if (g.ok) pulled.push(await g.json());
      }
      for (const id of plan.push) {
        const c = convosRef.current.find((x) => x.id === id);
        if (!c) continue;
        const res = await fetch(`/api/v1/chat/conversations/${encodeURIComponent(id)}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(slimForSync(c)),
        });
        if (res.status === 409) {
          const j = await res.json().catch(() => ({}));
          if (j.conversation) pulled.push(j.conversation);
        }
      }
      if (pulled.length || plan.drop.length) {
        setConvos((all) => {
          let next = all.filter((c) => !plan.drop.includes(c.id) || c.messages.some((m) => m.run));
          for (const sc of pulled) {
            const i = next.findIndex((c) => c.id === sc.id);
            // Never overwrite a conversation that is streaming right now.
            if (i >= 0 && next[i].messages.some((m) => m.run)) continue;
            // Nor one that changed here while the pull was in flight (a turn
            // that finished, an /image): the server copy is the older one now,
            // and the next pass pushes ours.
            if (i >= 0 && !serverIsNewer(next[i], sc)) continue;
            const merged = adopt(i >= 0 ? next[i] : undefined, sc) as Convo;
            next = i >= 0 ? next.map((c, k) => (k === i ? merged : c)) : [...next, merged];
          }
          next.sort((a, b) => b.updated - a.updated);
          save(next);
          return next;
        });
        setActiveId((cur) => cur ?? pulled[0]?.id ?? null);
      }
      setSyncNote(null);
    } catch {
      // Offline: the next pass catches up.
    } finally {
      syncing.current = false;
    }
  }, []);
  useEffect(() => {
    if (!me) return;
    void syncNow();
    const t = setInterval(() => void syncNow(), 60_000);
    const onFocus = () => void syncNow();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(t);
      window.removeEventListener("focus", onFocus);
    };
  }, [me, syncNow]);
  // After an answer lands, save it to the account soon rather than on the next tick.
  useEffect(() => {
    if (!me || busy) return;
    const t = setTimeout(() => void syncNow(), 1500);
    return () => clearTimeout(t);
  }, [busy, me, syncNow]);

  // ── resumable turns: reattach to answers still streaming after a reload ──
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current || !convos.length) return;
    resumed.current = true;
    const pending = convos.flatMap((c) => {
      const last = c.messages[c.messages.length - 1];
      return last?.role === "assistant" && last.run ? [{ id: c.id, run: last.run }] : [];
    });
    for (const p of pending) void reattach(p.id, p.run);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [convos.length]);

  async function drawImage(convo: Convo, text: string, prompt: string) {
    const id = convo.id;
    const adult = adultMode;
    const title = convo.messages.length === 0 ? text.slice(0, 60) : convo.title;
    setFailure(null);
    setBusy(true);
    const started = Date.now();
    const setLast = (patch: Partial<Msg>) =>
      update(id, (c) => {
        const msgs = c.messages.slice();
        msgs[msgs.length - 1] = { ...msgs[msgs.length - 1], ...patch };
        return { ...c, messages: msgs, updated: Date.now() };
      });
    setConvos((all) => {
      const exists = all.some((c) => c.id === id);
      const base = exists ? all : [convo, ...all];
      const next = base.map((c) =>
        c.id === id
          ? {
              ...c,
              title,
              messages: [
                ...c.messages,
                { role: "user" as const, content: text, imageTurn: true },
                { role: "assistant" as const, content: "// drawing on a c0mpute CPU worker, about 2 minutes…", imageTurn: true },
              ],
              updated: Date.now(),
            }
          : c,
      );
      save(next);
      return next;
    });
    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      const res = await fetch("/api/v1/images", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(adult ? { prompt, adult: true } : { prompt }),
        signal: ctrl.signal,
      });
      const start = await res.json().catch(() => ({}));
      if (res.status !== 202 || !start.poll) throw new Error(start.error?.message ?? `HTTP ${res.status}`);
      // The network queues a job until a worker is free (up to 2 h), then draws it.
      const deadline = Date.now() + QUEUE_DEADLINE_MS;
      let done: Response | null = null;
      while (!done) {
        if (Date.now() > deadline) throw new Error("image timed out");
        await new Promise((r) => setTimeout(r, 4000));
        if (ctrl.signal.aborted) throw new DOMException("aborted", "AbortError");
        const poll = await fetch(start.poll, { cache: "no-store", signal: ctrl.signal });
        if (poll.status === 202) {
          const p = await poll.json().catch(() => ({}));
          const secs = Math.round((Date.now() - started) / 1000);
          setLast({
            content:
              p.stage === "queued"
                ? `// queued for a c0mpute worker${typeof p.queue_position === "number" ? ` (#${p.queue_position} in line)` : ""}, it starts when one is free… ${clock(secs)}`
                : `// drawing on a c0mpute CPU worker… ${clock(secs)}`,
          });
          continue;
        }
        if (!poll.ok) {
          const j = await poll.json().catch(() => ({}));
          throw new Error(j.error?.message ?? `HTTP ${poll.status}`);
        }
        done = poll;
      }
      const url = URL.createObjectURL(await done.blob());
      const imageJob = String(start.poll).split("/").pop() || undefined;
      setLast({
        content: `[${adult ? "18+ image" : "image"}: ${prompt}] (${Math.round((Date.now() - started) / 1000)}s on a c0mpute CPU worker)`,
        image: url,
        imageJob,
        ...(adult ? { adult: true } : {}),
      });
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setFailure(e instanceof Error ? e.message : String(e));
      }
      setLast({ content: "// image not drawn" });
    } finally {
      setBusy(false);
      abort.current = null;
    }
  }

  async function composeMusic(convo: Convo, text: string, music: MusicCommand) {
    const id = convo.id;
    const title = convo.messages.length === 0 ? text.slice(0, 60) : convo.title;
    setFailure(null);
    setBusy(true);
    const started = Date.now();
    const setLast = (patch: Partial<Msg>) =>
      update(id, (c) => {
        const msgs = c.messages.slice();
        msgs[msgs.length - 1] = { ...msgs[msgs.length - 1], ...patch };
        return { ...c, messages: msgs, updated: Date.now() };
      });
    setConvos((all) => {
      const exists = all.some((c) => c.id === id);
      const base = exists ? all : [convo, ...all];
      const next = base.map((c) =>
        c.id === id
          ? {
              ...c,
              title,
              messages: [
                ...c.messages,
                { role: "user" as const, content: text, imageTurn: true },
                { role: "assistant" as const, content: "// composing with ACE-Step 1.5 on a c0mpute worker, a few minutes…", imageTurn: true },
              ],
              updated: Date.now(),
            }
          : c,
      );
      save(next);
      return next;
    });
    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      const res = await fetch("/api/v1/music", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: music.prompt, lyrics: music.lyrics }),
        signal: ctrl.signal,
      });
      const start = await res.json().catch(() => ({}));
      if (res.status !== 202 || !start.poll) throw new Error(start.error?.message ?? `HTTP ${res.status}`);
      // Infernet may write lyrics from the brief first; keep what it wrote.
      let written: { caption: string; lyrics: string; title?: string | null } | null = null;
      let coverUrl: string | null = null;
      const deadline = Date.now() + QUEUE_DEADLINE_MS;
      let done: Response | null = null;
      while (!done) {
        if (Date.now() > deadline) throw new Error("song timed out");
        await new Promise((r) => setTimeout(r, 5000));
        if (ctrl.signal.aborted) throw new DOMException("aborted", "AbortError");
        const poll = await fetch(start.poll, { cache: "no-store", signal: ctrl.signal });
        if (poll.status === 202) {
          const p = await poll.json().catch(() => ({}));
          const secs = Math.round((Date.now() - started) / 1000);
          if (typeof p.caption === "string") written = { caption: p.caption, lyrics: typeof p.lyrics === "string" ? p.lyrics : "", title: typeof p.title === "string" ? p.title : null };
          // Cover art is drawn in parallel and usually lands before the song.
          if (p.cover === "ready" && !coverUrl) {
            const c = await fetch(`${start.poll}/cover`, { cache: "no-store", signal: ctrl.signal }).catch(() => null);
            if (c?.ok) {
              coverUrl = URL.createObjectURL(await c.blob());
              setLast({ image: coverUrl });
            }
          }
          const node = sanitizeNodeProgress(p.node);
          const head =
            p.stage === "writing"
              ? `// writing lyrics and a style from your brief… ${secs}s`
              : `// ${node ? describeNodeProgress(node) : `composing with ACE-Step 1.5 on a c0mpute worker…`} · ${secs}s total${
                  typeof p.duration === "number" ? ` · ${p.duration}s song` : ""
                }`;
          setLast({ content: `${head}${written?.lyrics ? `\n\n${written.lyrics}` : ""}` });
          continue;
        }
        if (!poll.ok) {
          const j = await poll.json().catch(() => ({}));
          throw new Error(j.error?.message ?? `HTTP ${poll.status}`);
        }
        done = poll;
      }
      const blob = await done.blob();
      const url = URL.createObjectURL(blob);
      setLast({
        ...(coverUrl ? { image: coverUrl } : {}),
        content: `${written?.title ? `"${written.title}" ` : ""}[music: ${(written?.caption ?? music.prompt).slice(0, 300)}${written?.lyrics || music.lyrics ? " (with lyrics)" : ", instrumental"}] (${Math.round((Date.now() - started) / 1000)}s on a c0mpute worker)${written?.lyrics ? `\n\n${written.lyrics}` : ""}`,
        audio: url,
        audioType: blob.type || "audio/mpeg",
        musicJob: start.id,
      });
      // The song can beat its cover (image workers queue separately): keep
      // looking for the cover and attach it to this song's message.
      if (!coverUrl) {
        const jobId: string = start.id;
        void (async () => {
          const until = Date.now() + 8 * 60_000;
          while (Date.now() < until) {
            await new Promise((r) => setTimeout(r, 6000));
            const c = await fetch(`${start.poll}/cover`, { cache: "no-store" }).catch(() => null);
            if (!c?.ok) continue;
            const late = URL.createObjectURL(await c.blob());
            update(id, (cv) => ({ ...cv, messages: cv.messages.map((m) => (m.musicJob === jobId ? { ...m, image: late } : m)) }));
            return;
          }
        })();
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setFailure(e instanceof Error ? e.message : String(e));
      }
      setLast({ content: "// song not made" });
    } finally {
      setBusy(false);
      abort.current = null;
    }
  }

  async function makeAlbum(convo: Convo, text: string, cmd: AlbumCommand) {
    const id = convo.id;
    const title = convo.messages.length === 0 ? text.slice(0, 60) : convo.title;
    setFailure(null);
    setBusy(true);
    const started = Date.now();
    const setLast = (patch: Partial<Msg>) =>
      update(id, (c) => {
        const msgs = c.messages.slice();
        msgs[msgs.length - 1] = { ...msgs[msgs.length - 1], ...patch };
        return { ...c, messages: msgs, updated: Date.now() };
      });
    setConvos((all) => {
      const exists = all.some((c) => c.id === id);
      const base = exists ? all : [convo, ...all];
      const next = base.map((c) =>
        c.id === id
          ? {
              ...c,
              title,
              messages: [
                ...c.messages,
                { role: "user" as const, content: text, imageTurn: true },
                { role: "assistant" as const, content: "// naming the band and writing the album…", imageTurn: true },
              ],
              updated: Date.now(),
            }
          : c,
      );
      save(next);
      return next;
    });
    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      const res = await fetch("/api/v1/album", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: cmd.prompt }),
        signal: ctrl.signal,
      });
      const start = await res.json().catch(() => ({}));
      if (res.status !== 202 || !start.poll) throw new Error(start.error?.message ?? `HTTP ${res.status}`);
      const note = start.limited ? `\n// only ${start.tracks} free songs left today, so this album has ${start.tracks} tracks` : "";
      // Planning, lyrics, then every track through the network's queue.
      const deadline = Date.now() + 2 * QUEUE_DEADLINE_MS;
      for (;;) {
        if (Date.now() > deadline) throw new Error("album timed out");
        await new Promise((r) => setTimeout(r, 5000));
        if (ctrl.signal.aborted) throw new DOMException("aborted", "AbortError");
        const poll = await fetch(start.poll, { cache: "no-store", signal: ctrl.signal });
        const p = await poll.json().catch(() => ({}));
        if (poll.status !== 202 && poll.status !== 200) throw new Error(p.error?.message ?? `HTTP ${poll.status}`);
        const secs = Math.round((Date.now() - started) / 1000);
        const view = sanitizeAlbum({ ...p, cover: p.cover ? "ready" : null });
        const album = {
          id: start.id as string,
          band: view.band,
          album: view.album,
          genre: view.genre,
          concept: view.concept,
          cover: typeof p.cover === "string" ? p.cover : null,
          zip: typeof p.zip === "string" ? p.zip : null,
          tracks: view.tracks,
        };
        const head = album.album ? `"${album.album}" by ${album.band}` : "album";
        if (poll.status === 200) {
          const done = album.tracks.filter((t) => t.status === "done").length;
          setLast({ content: `${head}${album.genre ? ` · ${album.genre}` : ""} · ${done}/${album.tracks.length} tracks (${clock(secs)} on c0mpute workers)`, album });
          // The cover queues on the image workers separately and can land
          // after the songs: keep looking (up to 2 h). The zip picks it up
          // on the next download.
          if (!album.cover) {
            const albumId = album.id;
            const coverPath = `/api/v1/album/${albumId}/cover`;
            void (async () => {
              const until = Date.now() + 2 * 60 * 60_000;
              while (Date.now() < until) {
                await new Promise((r) => setTimeout(r, 30_000));
                const c = await fetch(coverPath, { cache: "no-store" }).catch(() => null);
                if (!c?.ok) continue;
                await c.body?.cancel().catch(() => {});
                update(id, (cv) => ({ ...cv, messages: cv.messages.map((m) => (m.album?.id === albumId ? { ...m, album: { ...m.album, cover: coverPath } } : m)) }));
                return;
              }
            })();
          }
          break;
        }
        setLast({ content: `// ${head} · ${describeAlbumStage(view)} · ${clock(secs)}${note}`, album });
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setFailure(e instanceof Error ? e.message : String(e));
      }
      setLast({ content: "// album not made" });
    } finally {
      setBusy(false);
      abort.current = null;
    }
  }

  async function makePromo(convo: Convo, text: string, req: PromoCommand) {
    const id = convo.id;
    const title = convo.messages.length === 0 ? text.slice(0, 60) : convo.title;
    setFailure(null);
    setBusy(true);
    const started = Date.now();
    const setLast = (patch: Partial<Msg>) =>
      update(id, (c) => {
        const msgs = c.messages.slice();
        msgs[msgs.length - 1] = { ...msgs[msgs.length - 1], ...patch };
        return { ...c, messages: msgs, updated: Date.now() };
      });
    setConvos((all) => {
      const exists = all.some((c) => c.id === id);
      const base = exists ? all : [convo, ...all];
      const next = base.map((c) =>
        c.id === id
          ? {
              ...c,
              title,
              messages: [
                ...c.messages,
                { role: "user" as const, content: text, imageTurn: true },
                { role: "assistant" as const, content: `// starting a ${req.style} promo for ${req.url}…`, imageTurn: true },
              ],
              updated: Date.now(),
            }
          : c,
      );
      save(next);
      return next;
    });
    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      const res = await fetch("/api/v1/promo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url: req.url, style: req.style, vertical: req.vertical, brief: req.brief }),
        signal: ctrl.signal,
      });
      const start = await res.json().catch(() => ({}));
      if (res.status !== 202 || !start.poll) throw new Error(start.error?.message ?? `HTTP ${res.status}`);
      const deadline = Date.now() + QUEUE_DEADLINE_MS;
      while (true) {
        if (Date.now() > deadline) throw new Error("promo timed out");
        await new Promise((r) => setTimeout(r, 4000));
        if (ctrl.signal.aborted) throw new DOMException("aborted", "AbortError");
        const poll = await fetch(start.poll, { cache: "no-store", signal: ctrl.signal });
        const p = await poll.json().catch(() => ({}));
        if (poll.status !== 200 && poll.status !== 202) throw new Error(p.error?.message ?? `HTTP ${poll.status}`);
        const secs = Math.round((Date.now() - started) / 1000);
        const head = `// ${p.title ?? `${req.style} promo`}${p.brand?.name ? ` for ${p.brand.name}` : ""} · ${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
        const promo = { id: start.id as string, scenes: (p.scenes ?? []) as PromoScene[], vertical: Boolean(p.vertical), title: p.title };
        if (poll.status === 202) {
          setLast({ content: `${head}\n${describePromoProgress(p)}`, promo });
          continue;
        }
        setLast({
          content: `"${p.title ?? "promo"}" (${Math.round(p.duration ?? 0)}s ${req.style} promo for ${p.brand?.host ?? req.url}; made in ${secs}s on c0mpute workers${p.motion === "kenburns" ? ", keyframes with camera moves" : ", img2vid motion"})`,
          promo: { ...promo, video: p.video, captions: p.captions, duration: p.duration, motion: p.motion },
        });
        break;
      }
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError")) {
        setFailure(e instanceof Error ? e.message : String(e));
      }
      setLast({ content: "// promo not made" });
    } finally {
      setBusy(false);
      abort.current = null;
    }
  }

  // ── /connect hosting + /push hosting ───────────────────────────────────────
  /** Append a user turn and an assistant turn; returns the assistant turn's index. */
  function addTurn(convo: Convo, text: string, reply: Msg): number {
    const title = convo.messages.length === 0 ? text.slice(0, 60) : convo.title;
    const index = convo.messages.length + 1;
    setFailure(null);
    setConvos((all) => {
      const base = all.some((c) => c.id === convo.id) ? all : [convo, ...all];
      const next = base
        .map((c) =>
          c.id === convo.id ? { ...c, title, messages: [...c.messages, { role: "user" as const, content: text, imageTurn: true }, { ...reply, imageTurn: true }], updated: Date.now() } : c,
        )
        .sort((a, b) => b.updated - a.updated);
      save(next);
      return next;
    });
    return index;
  }

  /** Patch one message by index (a push keeps polling while the chat moves on). */
  const patchMsg = useCallback(
    (convoId: string, index: number, fn: (m: Msg) => Msg) =>
      update(convoId, (c) => {
        if (!c.messages[index]) return c;
        const msgs = c.messages.slice();
        msgs[index] = fn(msgs[index]);
        return { ...c, messages: msgs };
      }),
    [update],
  );

  const polling = useRef(new Set<string>());
  /** Clip ids the person cancelled: their poll loops stop. */
  const cancelled = useRef(new Set<string>());

  /** Poll a push every 2 s until it is live, failed or deleted, updating its card. */
  const pollPush = useCallback(
    async (convoId: string, index: number, view: PushView) => {
      const key = `${convoId}:${index}`;
      if (polling.current.has(key)) return;
      polling.current.add(key);
      const set = (patch: Partial<PushView>) => patchMsg(convoId, index, (m) => (m.push ? { ...m, push: { ...m.push, ...patch } } : m));
      const deadline = Date.now() + QUEUE_DEADLINE_MS;
      try {
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 2000));
          const res = await fetch(`/api/v1/hosting/pushes/${view.id}`, { cache: "no-store" }).catch(() => null);
          if (!res) continue;
          if (res.status === 404 && view.action === "rm") {
            set({ status: "deleted", progress: null, error: null });
            return;
          }
          const j = await res.json().catch(() => ({}));
          if (!res.ok) {
            if (res.status >= 500) continue;
            set({ status: "failed", error: j.error?.message ?? `HTTP ${res.status}` });
            return;
          }
          const p = j.push;
          if (view.action === "rm" && p.status === "live") {
            // The node reported the delete failed: the site is still up.
            set({ status: "failed", progress: null, error: p.error ?? "delete failed", url: p.url });
            return;
          }
          set({ status: p.status, progress: p.progress, node: p.node, url: p.url, site_id: p.site_id, copies: p.copies, error: p.error });
          if (view.action === "publish" && (p.status === "live" || p.status === "failed")) return;
        }
        set({ status: "failed", error: "gave up waiting; /push hosting ls shows where it got to" });
      } finally {
        polling.current.delete(key);
      }
    },
    [patchMsg],
  );

  // After a reload, pick unfinished pushes back up.
  useEffect(() => {
    for (const c of convos)
      c.messages.forEach((m, i) => {
        if (m.push && !PUSH_FINAL.has(m.push.status)) void pollPush(c.id, i, m.push);
      });
  }, [convos, pollPush]);

  /** Follow a /files or /run request every second, appending its output, until it ends. */
  const pollWorkspace = useCallback(
    async (convoId: string, index: number, view: WsView) => {
      if (!view.id) return;
      const key = `ws:${convoId}:${index}`;
      if (polling.current.has(key)) return;
      polling.current.add(key);
      let cur = view;
      const set = (patch: Partial<WsView>) => {
        cur = { ...cur, ...patch };
        const snap = cur;
        patchMsg(convoId, index, (m) => (m.workspace ? { ...m, workspace: snap } : m));
      };
      const deadline = Date.now() + 20 * 60_000;
      try {
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1000));
          const res = await fetch(`/api/v1/workspace/runs/${cur.id}?after=${cur.after}`, { cache: "no-store" }).catch(() => null);
          if (!res || res.status >= 500) continue;
          const j = await res.json().catch(() => ({}));
          if (!res.ok) {
            set({ status: "failed", error: j.error?.message ?? `HTTP ${res.status}` });
            return;
          }
          const chunks: WsChunk[] = j.chunks ?? [];
          let { out, err, clipped, after } = cur;
          for (const c of chunks) {
            if (c.s === "e") err += c.d;
            else out += c.d;
            after = Math.max(after, c.seq);
          }
          if (out.length > WS_KEEP) [out, clipped] = [out.slice(0, WS_KEEP), true];
          if (err.length > WS_KEEP) [err, clipped] = [err.slice(0, WS_KEEP), true];
          const run: RunView = j.run;
          set({ out, err, clipped, after, status: run.status, result: run.result, error: run.error });
          if (RUN_FINAL.has(run.status)) return;
        }
        set({ status: "failed", error: "gave up following it; GET /api/v1/workspace/runs shows where it got to" });
      } finally {
        polling.current.delete(key);
      }
    },
    [patchMsg],
  );

  useEffect(() => {
    for (const c of convos)
      c.messages.forEach((m, i) => {
        if (m.workspace?.id && !RUN_FINAL.has(m.workspace.status) && m.workspace.status !== "refused") void pollWorkspace(c.id, i, m.workspace);
      });
  }, [convos, pollWorkspace]);

  /**
   * Poll a clip every 5 s until it is done or failed, updating its card. A
   * deploy (c0mpute.com or the network) answers 5xx for a minute: keep going.
   * Survives a reload: the card's job id is saved with the chat.
   */
  const pollVideo = useCallback(
    async (convoId: string, index: number, view: VideoView) => {
      if (!view.id) return;
      const key = `video:${convoId}:${index}`;
      if (polling.current.has(key)) return;
      polling.current.add(key);
      const set = (patch: Partial<VideoView>) => patchMsg(convoId, index, (m) => (m.video ? { ...m, video: { ...m.video, ...patch } } : m));
      const deadline = view.started + QUEUE_DEADLINE_MS;
      try {
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 5000));
          if (cancelled.current.has(view.id)) return;
          const res = await fetch(`/api/v1/videos/${view.id}`, { cache: "no-store" }).catch(() => null);
          const body = res ? await res.json().catch(() => null) : null;
          const out = videoPollOutcome(res?.status ?? 0, body);
          if (out.kind === "retry") continue;
          if (out.kind === "pending") {
            set({ status: "pending", progress: describeVideoProgress(body ?? {}), seconds: typeof body?.seconds === "number" ? body.seconds : null });
            continue;
          }
          if (out.kind === "failed") {
            set({ status: "failed", progress: null, error: out.message });
            return;
          }
          set({ status: "done", progress: null, url: typeof body?.video === "string" ? body.video : `/api/v1/videos/${view.id}/video`, seconds: typeof body?.seconds === "number" ? body.seconds : null, error: null });
          patchMsg(convoId, index, (m) => ({ ...m, content: `[${m.video?.adult ? "18+ video" : "video"}: ${view.prompt}] (on a c0mpute worker)` }));
          return;
        }
        set({ status: "failed", progress: null, error: "gave up waiting: the network queues a clip for up to 2 hours" });
      } finally {
        polling.current.delete(key);
      }
    },
    [patchMsg],
  );

  /**
   * Cancel a clip on the network (DELETE /api/v1/videos/<id>): it leaves the
   * queue at once instead of waiting up to 2 h in front of later clips, and a
   * worker already rendering it stops. The card shows it as cancelled.
   */
  const cancelVideo = useCallback(
    async (convoId: string, index: number, id: string | null) => {
      patchMsg(convoId, index, (m) => (m.video ? { ...m, video: { ...m.video, status: "failed", progress: null, error: "cancelled" } } : m));
      if (id) {
        cancelled.current.add(id);
        await fetch(`/api/v1/videos/${encodeURIComponent(id)}`, { method: "DELETE" }).catch(() => null);
      }
    },
    [patchMsg],
  );

  // After a reload, pick unfinished clips back up (a clip that never got an id cannot be).
  useEffect(() => {
    for (const c of convos)
      c.messages.forEach((m, i) => {
        if (!m.video || m.video.status === "done" || m.video.status === "failed") return;
        if (m.video.id) void pollVideo(c.id, i, m.video);
        else if (!polling.current.has(`video-start:${c.id}:${i}`)) patchMsg(c.id, i, (x) => (x.video ? { ...x, video: { ...x.video, status: "failed", error: "interrupted before the network accepted it; send /video again" } } : x));
      });
  }, [convos, pollVideo, patchMsg]);

  async function makeVideo(convo: Convo, text: string, cmd: VideoCommand) {
    // /video is always a general clip; only /porn asks for 18+, and only with 18+ mode on.
    if (cmd.adult && !adultMode) {
      addTurn(convo, text, { role: "assistant", content: "// /porn makes an 18+ clip: verify your age and turn 18+ mode on in settings first. /video makes a general clip." });
      return;
    }
    const adult = cmd.adult === true && adultMode;
    const view: VideoView = { id: null, prompt: cmd.prompt, model: cmd.model, adult, status: "starting", progress: null, seconds: null, url: null, error: null, started: Date.now() };
    const startKey = `video-start:${convo.id}:${convo.messages.length + 1}`;
    polling.current.add(startKey);
    const index = addTurn(convo, text, { role: "assistant", content: `// ${adult ? "18+ video" : "video"}: ${cmd.prompt}`, video: view });
    const set = (patch: Partial<VideoView>) => patchMsg(convo.id, index, (m) => (m.video ? { ...m, video: { ...m.video, ...patch } } : m));
    try {
      const res = await fetch("/api/v1/videos", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(videoRequestBody(cmd, adult)),
      }).catch(() => null);
      const j = res ? await res.json().catch(() => ({})) : {};
      if (!res || res.status !== 202 || typeof j.id !== "string") {
        // Policy refusals (422/403), the rate limit and balance errors carry the server's message.
        set({ status: "failed", error: j.error?.message ?? (res ? `HTTP ${res.status}` : "network error: the video was not started") });
        return;
      }
      const started = { ...view, id: j.id as string, model: typeof j.model === "string" ? j.model : view.model, status: "pending" as const, progress: typeof j.note === "string" ? j.note : "queued for a c0mpute worker" };
      set(started);
      void pollVideo(convo.id, index, started);
    } finally {
      polling.current.delete(startKey);
    }
  }

  /** `/connect list`, `/files <node> ...`, `/run <node> <cmd>` (lib/workspace). */
  async function runWorkspace(convo: Convo, text: string, cmd: WorkspaceCommand) {
    if (cmd.kind === "help") {
      addTurn(convo, text, { role: "assistant", content: `// ${cmd.error}` });
      return;
    }
    if (cmd.kind === "connect-list") {
      const index = addTurn(convo, text, { role: "assistant", content: "// listing your nodes…" });
      const say = (content: string) => patchMsg(convo.id, index, (m) => ({ ...m, content }));
      if (!me) return say("// sign in first (top right): nodes belong to your account.");
      const res = await fetch("/api/v1/connect", { cache: "no-store" }).catch(() => null);
      const j = res ? await res.json().catch(() => ({})) : {};
      if (!res?.ok) return say(`// could not list your nodes: ${j.error?.message ?? "network error"}`);
      return say("```text\n" + String(j.text ?? "") + "```");
    }
    const view: WsView = {
      id: null,
      node: cmd.node,
      op: cmd.op.op,
      what: cmd.op.op === "exec" ? `$ ${cmd.op.cmd.split("\n")[0].slice(0, 120)}` : cmd.op.op === "mv" ? `${cmd.op.from} -> ${cmd.op.to}` : cmd.op.path || ".",
      status: "starting",
      after: 0,
      out: "",
      err: "",
      clipped: false,
      result: null,
      error: null,
      started: Date.now(),
    };
    const index = addTurn(convo, text, { role: "assistant", content: `// ${view.op === "exec" ? "run" : `files ${view.op}`} on ${cmd.node}`, workspace: view });
    const set = (patch: Partial<WsView>) => patchMsg(convo.id, index, (m) => (m.workspace ? { ...m, workspace: { ...m.workspace, ...patch } } : m));
    if (!me) return set({ status: "refused", error: "sign in first (top right): your nodes belong to your account." });
    const res = await fetch("/api/v1/workspace/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ node: cmd.node, ...cmd.op }),
    }).catch(() => null);
    const j = res ? await res.json().catch(() => ({})) : {};
    if (!res || res.status !== 202 || typeof j.run?.id !== "string") {
      return set({ status: "refused", error: j.error?.message ?? (res ? `HTTP ${res.status}` : "network error: nothing was sent") });
    }
    const started = { ...view, id: j.run.id as string, node: (j.node?.label as string) || (j.node?.node as string) || cmd.node, status: String(j.run.status ?? "queued") };
    set(started);
    void pollWorkspace(convo.id, index, started);
  }

  /** `/connect shell [node|off]`: where the $(cmd) the person types runs (their workspace VM). */
  async function runShellConnect(convo: Convo, text: string, cmd: ShellConnect) {
    const index = addTurn(convo, text, { role: "assistant", content: "// looking up your nodes…" });
    const say = (content: string) => patchMsg(convo.id, index, (m) => ({ ...m, content }));
    if (!me) return say("// sign in with CoinPay first (top right): your nodes belong to your account.");
    if (cmd.off) {
      try {
        localStorage.removeItem(SHELL_NODE);
      } catch {}
      return say("// $(cmd) runs in a fresh sandbox container on the c0mpute network again (not on your nodes).");
    }
    const res = await fetch("/api/v1/connect", { cache: "no-store" }).catch(() => null);
    const j = res ? await res.json().catch(() => ({})) : {};
    if (!res?.ok) return say(`// could not list your nodes: ${j.error?.message ?? "network error"}`);
    const nodes: ShellNode[] = j.nodes ?? [];
    let chosen = shellNodeChoice();
    if (cmd.node) {
      const n = pickShellNode(nodes, cmd.node);
      if (!n) return say(`// no node "${cmd.node}" on your account.\n\n${shellNodesText(nodes, chosen)}`);
      chosen = n.node;
      try {
        localStorage.setItem(SHELL_NODE, n.node);
      } catch {}
      const name = n.label ?? n.node;
      const head = `// $(cmd) you type now runs in your workspace VM on ${name} (same as /run ${n.node} <cmd>), never on its host. The model's own code still runs in the network sandbox. /connect shell off undoes it.`;
      return say(n.workspace.ready ? head : `${head}\n\n// ${name} cannot run commands yet: ${n.workspace.reason ?? "no workspace"}.\n${WORKSPACE_HOWTO}`);
    }
    say(
      `your nodes (* = runs your $(cmd)${chosen ? "" : "; none chosen: $(cmd) runs in the network sandbox"}):\n${shellNodesText(nodes, chosen)}\n\n/connect shell <node> picks one, /connect shell off goes back to the sandbox.\n${WORKSPACE_HOWTO}`,
    );
  }

  async function runConnect(convo: Convo, text: string, cmd: ConnectCommand) {
    const index = addTurn(convo, text, { role: "assistant", content: "// looking up your hosting nodes…" });
    const say = (content: string) => patchMsg(convo.id, index, (m) => ({ ...m, content }));
    if (!me) return say("// sign in with CoinPay first (top right): pushes and nodes belong to your account.");
    if (cmd.error) return say(`// ${cmd.error}`);
    const res = await fetch("/api/v1/hosting/nodes", { cache: "no-store" }).catch(() => null);
    const j = res ? await res.json().catch(() => ({})) : {};
    if (!res?.ok) return say(`// could not list nodes: ${j.error?.message ?? "network error"}`);
    const nodes: { name: string; online: boolean; payments: string | null; version: string | null }[] = j.nodes ?? [];
    const howTo =
      "Link a node: on the machine that should publish, run\n\n  c0mpute chat login\n  c0mpute chat connect hosting --name <node>\n\nIt signs in with this CoinPay account, then publishes your pushes with its own key and pays hosts from its CoinPay wallet ([payments] rail = \"coinpay\"). Leave it running (or run it as a service).";
    let chosen: string | null = null;
    try {
      chosen = localStorage.getItem(PUSH_NODE);
    } catch {}
    if (cmd.node) {
      const n = nodes.find((x) => x.name === cmd.node);
      if (!n) return say(`// no node named ${cmd.node} on your account.\n\n${howTo}`);
      try {
        localStorage.setItem(PUSH_NODE, n.name);
      } catch {}
      chosen = n.name;
    }
    if (!nodes.length) return say(`// no hosting node linked yet.\n\n${howTo}`);
    const lines = nodes.map(
      (n) =>
        `${n.name === chosen ? "*" : " "} ${n.name.padEnd(20)} ${n.online ? "online " : "offline"}  ${n.payments === "coinpay" ? "pays via CoinPay" : "NO CoinPay payments: cannot push"}${n.version ? `  v${n.version}` : ""}`,
    );
    say(
      `${cmd.node ? `// /push hosting now publishes through ${cmd.node}.\n\n` : ""}your hosting nodes (* = used by /push):\n${lines.join("\n")}\n\n/connect hosting <node> picks one. /push hosting <name> publishes this chat's files as a site.\n\n${howTo}`,
    );
  }

  async function runPush(convo: Convo, text: string, cmd: PushCommand) {
    if (cmd.kind === "help") {
      addTurn(convo, text, {
        role: "assistant",
        content: `${cmd.error ? `// ${cmd.error}\n\n` : ""}/push hosting <name>     publish this chat's files (images, songs, albums, videos, transcript) as a site on the c0mpute network
/push hosting ls         your sites
/push hosting rm <name>  take a site down
/connect hosting [node]  link or pick the node that publishes them`,
      });
      return;
    }
    const index = addTurn(convo, text, { role: "assistant", content: "" });
    const say = (content: string) => patchMsg(convo.id, index, (m) => ({ ...m, content }));
    if (!me) return say("// sign in with CoinPay first (top right): pushes belong to your account and are paid through CoinPay.");

    if (cmd.kind === "ls") {
      say("// listing your sites…");
      const res = await fetch("/api/v1/hosting/pushes", { cache: "no-store" }).catch(() => null);
      const j = res ? await res.json().catch(() => ({})) : {};
      if (!res?.ok) return say(`// could not list: ${j.error?.message ?? "network error"}`);
      const ps: { name: string; status: string; node: string | null; url: string | null; files: unknown[]; copies: number | null; progress: string | null; error: string | null; updated_at: string }[] = j.pushes ?? [];
      if (!ps.length) return say("// no sites yet. /push hosting <name> publishes this chat's files.");
      return say(
        `your sites (${ps.length}):\n` +
          ps
            .map(
              (p) =>
                `${p.name.padEnd(24)} ${p.status.padEnd(10)} ${String(p.files.length).padStart(3)} files  ${p.node ?? "?"}  ${p.url ?? p.progress ?? ""}${p.error ? `\n${" ".repeat(25)}! ${p.error}` : ""}`,
            )
            .join("\n") +
          "\n\n// sizes, copies and what each costs: https://c0mpute.com/dashboard/disk",
      );
    }

    if (cmd.kind === "rm") {
      say(`// taking ${cmd.name} down…`);
      const res = await fetch(`/api/v1/hosting/pushes/${cmd.name}`, { method: "DELETE" }).catch(() => null);
      const j = res ? await res.json().catch(() => ({})) : {};
      if (!res?.ok) return say(`// ${j.error?.message ?? "network error"}`);
      const view: PushView = {
        id: (j.poll ?? "").split("/").pop() || cmd.name,
        name: cmd.name,
        action: "rm",
        status: j.status === "deleted" ? "deleted" : "deleting",
        progress: null,
        node: null,
        files: 0,
        url: null,
        site_id: null,
        copies: null,
        error: null,
        started: Date.now(),
      };
      patchMsg(convo.id, index, (m) => ({ ...m, content: `// rm hosting ${cmd.name}`, push: view }));
      if (view.status !== "deleted") void pollPush(convo.id, index, view);
      return;
    }

    const files = collectPushFiles(convo.title, convo.messages);
    say(`// sending ${files.length} files to your hosting node…`);
    let node: string | null = null;
    try {
      node = localStorage.getItem(PUSH_NODE);
    } catch {}
    const res = await fetch("/api/v1/hosting/pushes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: cmd.name, node: node || undefined, files }),
    }).catch(() => null);
    const j = res ? await res.json().catch(() => ({})) : {};
    if (!res || res.status !== 202) {
      const msg = j.error?.message ?? "network error";
      return say(`// push failed: ${msg}${res?.status === 409 && /no hosting node/.test(msg) ? "\n\nTry /connect hosting." : ""}`);
    }
    const p = j.push;
    const view: PushView = {
      id: p.id,
      name: p.name,
      action: "publish",
      status: p.status,
      progress: p.progress,
      node: p.node,
      files: p.files.length,
      url: p.url,
      site_id: p.site_id,
      copies: p.copies,
      error: null,
      started: Date.now(),
    };
    patchMsg(convo.id, index, (m) => ({ ...m, content: `// push hosting ${cmd.name} (rev ${p.rev})`, push: view }));
    void pollPush(convo.id, index, view);
  }

  // A destructive tool call waiting on Approve/Deny holds the queue: sending
  // past it would silently drop the approval.
  const lastMsg = active?.messages[active.messages.length - 1];
  const awaitingApproval = !!lastMsg?.tools?.some((t) => t.status === "approval");
  useEffect(() => {
    if (busy || awaitingApproval || !queued.length) return;
    const [next, ...rest] = queued;
    setQueued(rest);
    void send(next);
    // send() reads the latest render's state; this runs after that render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [busy, awaitingApproval, queued]);

  async function send(line?: string) {
    const text = (line ?? input).trim();
    if (!text) return;
    if (line === undefined) setInput("");
    if (busy || awaitingApproval) {
      setQueued((q) => [...q, text]);
      return;
    }
    let convo = active;
    if (!convo) {
      convo = newConvo("auto");
      const c = convo;
      setConvos((all) => {
        const next = [c, ...all];
        save(next);
        return next;
      });
      setActiveId(c.id);
    }
    const id = convo.id;
    const pluginCmd = parsePluginCommand(text);
    if (pluginCmd && pluginCmd.kind !== "store") {
      await runPlugin(convo, text, pluginCmd);
      return;
    }
    const shellCmd = parseShellConnect(text);
    if (shellCmd) {
      await runShellConnect(convo, text, shellCmd);
      return;
    }
    const wsCmd = parseWorkspaceCommand(text);
    if (wsCmd) {
      await runWorkspace(convo, text, wsCmd);
      return;
    }
    const pushCmd = parsePushCommand(text);
    if (pushCmd) {
      await runPush(convo, text, pushCmd);
      return;
    }
    const connectCmd = parseConnectCommand(text);
    if (connectCmd) {
      await runConnect(convo, text, connectCmd);
      return;
    }
    const promo = parsePromoCommand(text) ?? detectPromoRequest(text);
    if (promo) {
      await makePromo(convo, text, promo);
      return;
    }
    const albumCmd = parseAlbumCommand(text);
    if (albumCmd) {
      await makeAlbum(convo, text, albumCmd);
      return;
    }
    const music = parseMusicCommand(text);
    if (music) {
      await composeMusic(convo, text, music);
      return;
    }
    const imagePrompt = parseImageCommand(text);
    if (imagePrompt) {
      await drawImage(convo, text, imagePrompt);
      return;
    }
    const video = parseVideoCommand(text);
    if (typeof video === "string") {
      addTurn(convo, text, { role: "assistant", content: `// ${video}` });
      return;
    }
    if (video) {
      await makeVideo(convo, text, video);
      return;
    }
    // Any other line starting with "/" is answered here, never sent to the model,
    // except store commands and installed store plugins' commands (the server answers those).
    const slashName = (/^\/([a-z0-9][a-z0-9._:-]*)/i.exec(text.trim())?.[1] ?? "").toLowerCase();
    const toServer = pluginCmd?.kind === "store" || (!!slashName && storeCmds.some((c) => c.name === slashName));
    const slash = toServer ? null : slashCommand(text);
    if (slash) {
      addTurn(convo, text, { role: "assistant", content: slashReplyText(slash) });
      return;
    }
    const history: Msg[] = [...convo.messages, { role: "user", content: text }];
    const title = convo.messages.length === 0 ? text.slice(0, 60) : convo.title;
    setFailure(null);
    setBusy(true);
    // Insert the user turn plus an empty assistant turn that streams in.
    setConvos((all) => {
      const exists = all.some((c) => c.id === id);
      const base = exists ? all : [convo!, ...all];
      const next = base.map((c) =>
        c.id === id ? { ...c, title, messages: [...history, { role: "assistant" as const, content: "" }], updated: Date.now() } : c,
      );
      save(next);
      return next;
    });
    await streamTurn(id, convo.model, history);
    if (pluginCmd?.kind === "store") refreshStoreCmds();
  }

  /**
   * Stream one assistant turn into the last message of a chat. With chat
   * plugins on, the server runs the tool loop and the stream carries its tool
   * steps (plugin events) before the answer. `approvals` re-runs a turn with
   * destructive calls the person approved.
   */
  async function streamTurn(id: string, model: string, history: Msg[], approvals: string[] = []) {
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy(true);
    let runId: string | null = null;
    try {
      const res = await fetch("/api/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model,
          messages: textHistory(history).map(({ role, content }) => ({ role, content })),
          stream: true,
          plugin_events: true,
          // Questions get searched on pit.world first (sources shown as cards), unless this browser turned it off.
          web: webSearchRef.current,
          // The server finishes the turn even if this tab closes or the
          // connection drops; the run id lets us (or a reload) reattach.
          resumable: true,
          // /connect shell: the person's own $(cmd) runs in their workspace VM on this node.
          ...(shellNodeChoice() ? { shell_node: shellNodeChoice() } : {}),
          ...(approvals.length ? { approvals } : {}),
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        throw new StreamError(j.error?.message ?? `HTTP ${res.status}`);
      }
      runId = res.headers.get("x-c0mpute-run");
      if (runId) setLastRun(id, runId);
      await consume(id, res, ctrl.signal);
      setLastRun(id, undefined);
    } catch (e) {
      const stopped = e instanceof DOMException && e.name === "AbortError";
      if (stopped && runId) {
        // Stop: closing the connection no longer ends a resumable turn.
        void fetch(`/api/v1/chat/runs/${runId}`, { method: "DELETE" }).catch(() => {});
        setLastRun(id, undefined);
      } else if (!stopped && runId && !(e instanceof StreamError)) {
        // The connection dropped mid-answer: reattach and replay.
        abort.current = null;
        await reattach(id, runId);
        return;
      } else if (!stopped) {
        setLastRun(id, undefined);
        setFailure(e instanceof Error ? e.message : String(e));
        // Drop an empty assistant turn so a retry starts clean.
        update(id, (c) => {
          const last = c.messages[c.messages.length - 1];
          return last?.role === "assistant" && !last.content && !last.tools?.length ? { ...c, messages: c.messages.slice(0, -1) } : c;
        });
      }
    } finally {
      if (abort.current === ctrl) {
        setBusy(false);
        abort.current = null;
      }
    }
  }

  /** Mark (or clear) the run id on a chat's last message. */
  function setLastRun(id: string, run: string | undefined) {
    update(id, (c) => {
      const msgs = c.messages.slice();
      const last = msgs[msgs.length - 1];
      if (!last || last.role !== "assistant") return c;
      msgs[msgs.length - 1] = { ...last, run };
      return { ...c, messages: msgs };
    });
  }

  /**
   * Reattach to a resumable turn: the server replays it from the start, so
   * the partial answer and its tool rows are rebuilt from the replay.
   */
  async function reattach(id: string, run: string) {
    const ctrl = new AbortController();
    abort.current = ctrl;
    setBusy(true);
    try {
      for (let attempt = 0; attempt < 6; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, Math.min(8000, 500 * 2 ** attempt)));
        let res: Response;
        try {
          res = await fetch(`/api/v1/chat/runs/${run}`, { signal: ctrl.signal });
        } catch (e) {
          if (e instanceof DOMException && e.name === "AbortError") throw e;
          continue;
        }
        if (res.status === 404) {
          update(id, (c) => {
            const msgs = c.messages.slice();
            const last = msgs[msgs.length - 1];
            msgs[msgs.length - 1] = { ...last, run: undefined, content: last.content ? `${last.content}\n\n// cut off: the connection dropped and the server no longer has this answer` : "// the connection dropped and the server no longer has this answer; send it again" };
            return { ...c, messages: msgs };
          });
          return;
        }
        if (!res.ok) continue;
        update(id, (c) => {
          const msgs = c.messages.slice();
          msgs[msgs.length - 1] = { ...msgs[msgs.length - 1], content: "", tools: [] };
          return { ...c, messages: msgs };
        });
        try {
          await consume(id, res, ctrl.signal);
          setLastRun(id, undefined);
          return;
        } catch (e) {
          if (e instanceof StreamError) throw e;
          if (e instanceof DOMException && e.name === "AbortError") throw e;
        }
      }
      setFailure("lost the connection to this answer; it may still finish: reload to try again");
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") {
        void fetch(`/api/v1/chat/runs/${run}`, { method: "DELETE" }).catch(() => {});
        setLastRun(id, undefined);
      } else {
        setLastRun(id, undefined);
        setFailure(e instanceof Error ? e.message : String(e));
      }
    } finally {
      if (abort.current === ctrl) {
        setBusy(false);
        abort.current = null;
      }
    }
  }

  /** Read a turn's SSE into the chat's last message (answer text and tool rows). */
  async function consume(id: string, res: Response, _signal: AbortSignal) {
    const setTools = (fn: (t: ToolView[]) => ToolView[]) =>
      update(id, (c) => {
        const msgs = c.messages.slice();
        const last = msgs[msgs.length - 1];
        msgs[msgs.length - 1] = { ...last, tools: fn(last.tools ?? []) };
        return { ...c, messages: msgs, updated: Date.now() };
      });
    {
      await readStream(
        res,
        (t) =>
          update(id, (c) => {
            const msgs = c.messages.slice();
            const last = msgs[msgs.length - 1];
            msgs[msgs.length - 1] = { ...last, content: last.content + t };
            return { ...c, messages: msgs, updated: Date.now() };
          }),
        (e) => {
          if (e.type === "plugin_error") {
            setTools((ts) => [...ts, { id: `err-${ts.length}`, plugin: e.plugin, tool: "", arguments: {}, status: "error", text: e.message }]);
          } else if (e.type === "tool_call") {
            setTools((ts) => [...ts.filter((t) => t.id !== e.id), { id: e.id, plugin: e.plugin, tool: e.tool, arguments: e.arguments, status: "running" }]);
          } else if (e.type === "tool_result") {
            setTools((ts) => {
              const known = ts.some((t) => t.id === e.id);
              const row: ToolView = { id: e.id, plugin: e.plugin, tool: e.tool, arguments: {}, status: e.ok ? "ok" : "error", text: e.text.slice(0, 4000) };
              return known ? ts.map((t) => (t.id === e.id ? { ...t, status: row.status, text: row.text } : t)) : [...ts, row];
            });
          } else if (e.type === "approval_needed") {
            setTools((ts) => [...ts.filter((t) => t.id !== e.id), { id: e.id, plugin: e.plugin, tool: e.tool, arguments: e.arguments, status: "approval", approval: e.approval, ...(e.summary ? { summary: e.summary } : {}) }]);
          }
        },
        (s) =>
          update(id, (c) => {
            const msgs = c.messages.slice();
            const last = msgs[msgs.length - 1];
            if (!last || last.role !== "assistant" || last.status === s) return c;
            msgs[msgs.length - 1] = { ...last, status: s };
            return { ...c, messages: msgs };
          }),
        (sources) =>
          update(id, (c) => {
            const msgs = c.messages.slice();
            const last = msgs[msgs.length - 1];
            if (!last || last.role !== "assistant") return c;
            msgs[msgs.length - 1] = { ...last, sources };
            return { ...c, messages: msgs, updated: Date.now() };
          }),
        (stats) =>
          update(id, (c) => {
            const msgs = c.messages.slice();
            const last = msgs[msgs.length - 1];
            if (!last || last.role !== "assistant") return c;
            msgs[msgs.length - 1] = { ...last, stats };
            return { ...c, messages: msgs };
          }),
      );
    }
    // Finished (or failed): the progress line is not part of the answer.
    update(id, (c) => {
      const msgs = c.messages.slice();
      const last = msgs[msgs.length - 1];
      if (!last?.status) return c;
      msgs[msgs.length - 1] = { ...last, status: undefined };
      return { ...c, messages: msgs };
    });
  }

  /** Approve or deny a destructive tool call the model asked for (only on the chat's last turn). */
  async function decideTool(convoId: string, index: number, toolId: string, approve: boolean) {
    const c = convos.find((x) => x.id === convoId);
    if (!c || busy || index !== c.messages.length - 1) return;
    const msg = c.messages[index];
    const t = msg.tools?.find((x) => x.id === toolId);
    if (!t?.approval) return;
    patchMsg(convoId, index, (m) => ({ ...m, tools: (m.tools ?? []).map((x) => (x.id === toolId ? { ...x, status: approve ? "approved" : "denied" } : x)) }));
    if (!approve) {
      patchMsg(convoId, index, (m) => ({ ...m, content: m.content || `// ${t.plugin} · ${t.tool} not run (denied)` }));
      return;
    }
    // Re-run the turn with the approval: the server runs that exact call first.
    const history = c.messages.slice(0, index);
    await streamTurn(convoId, c.model, history, [t.approval]);
  }

  /** `/plugin add|ls|rm|on|off|connect`: answered locally, never sent to the model. */
  async function runPlugin(convo: Convo, text: string, cmd: PluginCommand) {
    if (cmd.kind === "help") {
      addTurn(convo, text, { role: "assistant", content: `${cmd.error ? `// ${cmd.error}\n\n` : ""}${PLUGIN_HELP}` });
      return;
    }
    const index = addTurn(convo, text, { role: "assistant", content: "// …" });
    const say = (content: string) => patchMsg(convo.id, index, (m) => ({ ...m, content }));
    try {
      if (cmd.kind === "ls") {
        const j = await pluginsApi.list();
        const mine = j.plugins.map((p) => `${p.slug.padEnd(16)} ${p.status.padEnd(14)} ${p.tools.length} tools  ${p.url}`);
        const cat = j.catalog.filter((x) => !x.added).map((x) => `${x.slug.padEnd(16)} ${x.description}`);
        say(
          [mine.length ? `your plugins:\n${mine.join("\n")}` : "no plugins yet", cat.length ? `\ncatalog (/plugin add <name>):\n${cat.join("\n")}` : "", "\n/plugin add <https://… MCP URL> adds any remote MCP server."]
            .filter(Boolean)
            .join("\n"),
        );
      } else if (cmd.kind === "add") {
        let r;
        try {
          r = await pluginsApi.add(cmd.target);
        } catch (e) {
          // A server that takes an API key instead of a sign-in: ask for it in a box, never in the chat.
          if (!(e instanceof Error && /needs a key/.test(e.message))) throw e;
          const k = window.prompt(`${e.message}\n\nPaste its API key (sent as Authorization: Bearer, stored encrypted, never shown again):`);
          if (!k?.trim()) return say(`// ${e.message}`);
          r = await pluginsApi.add(cmd.target, { api_key: k.trim() });
        }
        if (r.connect_url) {
          say(`// ${r.plugin.slug} added; signing in (a window opened; if not, open ${r.connect_url})…`);
          const ok = await signInPopup(r.connect_url, r.plugin.slug);
          say(ok ? `// ${r.plugin.slug} connected. Its tools are on in this chat.` : `// ${r.plugin.slug} added, not signed in yet: /plugin connect ${r.plugin.slug}`);
        } else {
          say(`// ${r.plugin.slug} added: ${r.plugin.tools.length} tools (${r.plugin.tools.map((t) => t.name).join(", ") || "none listed"}). Ask away.`);
        }
      } else if (cmd.kind === "rm") {
        await pluginsApi.remove(cmd.slug);
        say(`// ${cmd.slug} removed`);
      } else if (cmd.kind === "on" || cmd.kind === "off") {
        const r = await pluginsApi.toggle(cmd.slug, cmd.kind === "on");
        say(`// ${r.plugin.slug} ${r.plugin.enabled ? "on" : "off"}`);
      } else if (cmd.kind === "paper" || cmd.kind === "live") {
        if (cmd.kind === "live" && !window.confirm(`Switch ${cmd.slug} to your LIVE account? Orders will use real money. Every order still asks you first. The model can be wrong; you decide.`)) {
          say(`// ${cmd.slug}: still on paper`);
        } else {
          const r = await pluginsApi.mode(cmd.slug, cmd.kind);
          say(`// ${r.plugin.slug}: ${r.plugin.trading_mode === "live" ? "LIVE account (real money; every order asks first)" : "paper trading"}`);
        }
      } else if (cmd.kind === "connect") {
        const ok = await signInPopup(`/api/v1/chat/plugins/${encodeURIComponent(cmd.slug)}/connect`, cmd.slug);
        say(ok ? `// ${cmd.slug} connected` : `// ${cmd.slug}: sign-in not finished`);
      } else if (cmd.kind === "rename") {
        const r = await pluginsApi.update(cmd.slug, { title: cmd.title || null });
        say(`// ${r.plugin.slug} now shows as "${r.plugin.title || r.plugin.name}"`);
      } else if (cmd.kind === "key") {
        if (cmd.clear) {
          await pluginsApi.update(cmd.slug, { api_key: null });
          say(`// ${cmd.slug}: key removed`);
        } else {
          const k = window.prompt(`API key for ${cmd.slug} (sent as Authorization: Bearer, stored encrypted, never shown again):`);
          if (!k?.trim()) return say(`// ${cmd.slug}: no key set`);
          const r = await pluginsApi.update(cmd.slug, { api_key: k.trim() });
          say(`// ${r.plugin.slug}: key saved, ${r.plugin.tools.length} tools on`);
        }
      }
    } catch (e) {
      say(`// ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async function signOut() {
    await fetch("/api/auth/logout", { method: "POST" });
    setMe(null);
  }

  if (me === undefined) return <div className="max-w-5xl mx-auto px-6 py-16 text-sm text-[var(--color-dim)]">loading…</div>;

  if (!me) {
    return (
      <div className="max-w-3xl mx-auto px-6 py-16 space-y-10">
        <header className="space-y-2">
          <h1 className="text-2xl font-bold accent">chat</h1>
          <p className="comment">// open models on the c0mpute network, in the browser, the CLI, any OpenAI client, or MCP</p>
        </header>
        {error && <p className="border border-[var(--color-warn)] text-[var(--color-warn)] p-3 text-sm">{error}</p>}
        <section className="space-y-4 text-sm leading-7">
          <p>
            Every answer is generated on a provider node (Infernet, on c0mpute), not a hosted API. Sign in with CoinPay
            (your CoinPay DID becomes your identity and your compute balance is billed) or with a passkey.
          </p>
          <SignInOptions next="/chat" />
          <p className="text-[var(--color-dim)]">
            No DID yet? Sign in at <a href="https://coinpayportal.com">coinpayportal.com</a> and create one, or run{" "}
            <code>c0mpute coinpay reputation did setup</code>.
          </p>
        </section>
        <Surfaces />
        <Models models={models} />
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto px-4 py-6 grid gap-4 md:grid-cols-[220px_1fr] min-h-[calc(100vh-10rem)]">
      <aside className="space-y-3 text-sm min-w-0">
        <button
          className="w-full border border-[var(--color-accent)] px-3 py-2 accent hover:bg-[var(--color-accent-dim)]"
          onClick={() => {
            const c = newConvo(active?.model ?? "auto");
            setConvos((all) => {
              const next = [c, ...all];
              save(next);
              return next;
            });
            setActiveId(c.id);
            setTab("chat");
          }}
        >
          + new chat
        </button>
        <a
          href="/chat/rooms"
          className="block w-full border border-[var(--color-rule)] px-3 py-2 text-center hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
          title="Group chat with your team, ChatGPT and Claude, by text or on a call"
        >
          team rooms
        </a>
        <nav className="space-y-1 max-h-[50vh] overflow-y-auto">
          {convos.map((c) => (
            <div key={c.id} className="group flex items-center gap-1">
              <button
                onClick={() => {
                  setActiveId(c.id);
                  setTab("chat");
                }}
                className={`flex-1 truncate text-left px-2 py-1 ${c.id === activeId && tab === "chat" ? "accent bg-[var(--color-card)]" : "text-[var(--color-dim)] hover:text-[var(--color-fg)]"}`}
              >
                {c.title}
              </button>
              <button
                aria-label="delete chat"
                className="opacity-0 group-hover:opacity-100 px-1 text-[var(--color-dim)] hover:text-[var(--color-warn)]"
                onClick={() => {
                  setConvos((all) => {
                    const next = all.filter((x) => x.id !== c.id);
                    save(next);
                    if (activeId === c.id) setActiveId(next[0]?.id ?? null);
                    return next;
                  });
                  // Its clips still queued or rendering stop on the network too.
                  for (const m of c.messages) {
                    if (m.video?.id && (m.video.status === "pending" || m.video.status === "starting")) {
                      cancelled.current.add(m.video.id);
                      void fetch(`/api/v1/videos/${encodeURIComponent(m.video.id)}`, { method: "DELETE" }).catch(() => {});
                    }
                  }
                  // Gone on the account too, so other devices drop it at their next sync.
                  if (me) void fetch(`/api/v1/chat/conversations/${encodeURIComponent(c.id)}`, { method: "DELETE" }).catch(() => {});
                }}
              >
                ×
              </button>
            </div>
          ))}
        </nav>
        <div className="border-t border-[var(--color-rule)] pt-3 space-y-2 text-xs text-[var(--color-dim)]">
          <p title="conversations sync to your c0mpute account: the web chat, the TUI and the CLI share them">{me ? (syncNote ?? "synced to your account") : "saved in this browser · sign in to sync"}</p>
          <button onClick={() => setTab("plugins")} className={`block ${tab === "plugins" ? "accent" : "hover:text-[var(--color-fg)]"}`}>
            plugins
          </button>
          <button onClick={() => setTab("connect")} className={tab === "connect" ? "accent" : "hover:text-[var(--color-fg)]"}>
            CLI / API / MCP keys
          </button>
          <a href="/dashboard/disk" className="block !border-0 hover:text-[var(--color-fg)]" title="your sites and apps, what they cost, and what your nodes earn hosting">
            my hosting
          </a>
          <p className="break-all" title={me.did}>
            {me.name ? `${me.name} · ` : ""}
            {me.did}
          </p>
          <BalanceLine balance={me.balance ?? null} />
          <AdultSettings me={me} setMe={setMe} on={adultPref} setOn={setAdultMode} />
          <button onClick={signOut} className="hover:text-[var(--color-fg)]">
            sign out
          </button>
        </div>
      </aside>

      {tab === "connect" ? (
        <Connect />
      ) : tab === "plugins" ? (
        <PluginsPanel />
      ) : (
        <section className="flex flex-col min-w-0 border border-[var(--color-rule)] bg-[var(--color-panel)]">
          <div className="flex items-center gap-2 border-b border-[var(--color-rule)] px-3 py-2 text-xs">
            <label className="text-[var(--color-dim)]" htmlFor="model">
              model
            </label>
            <select
              id="model"
              className="bg-[var(--color-card)] border border-[var(--color-rule)] px-2 py-1 max-w-full"
              value={active?.model ?? "auto"}
              onChange={(e) => {
                if (active) update(active.id, (c) => ({ ...c, model: e.target.value }));
              }}
            >
              <option value="auto">auto: router picks (standard)</option>
              <option value="auto:fast">auto:fast (quickest good model)</option>
              <option value="auto:high">auto:high (checked, escalates)</option>
              <option value="auto:max">auto:max (several models, fused)</option>
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
            <span className="ml-auto text-[var(--color-dim)]">{models.length} models online</span>
            <button
              onClick={() => void shareChat()}
              disabled={!active || busy || !active.messages.some((m) => m.role === "assistant" && m.content)}
              className="px-3 py-1 border border-[var(--color-fg)] text-[var(--color-fg)] hover:bg-[var(--color-fg)] hover:text-[var(--color-bg)] disabled:opacity-40 disabled:pointer-events-none"
              title="Make a link anyone can open to read this chat"
            >
              Share
            </button>
          </div>
          {shareNote && active && shareNote.convo === active.id && (
            <div className="flex flex-wrap items-center gap-2 border-b border-[var(--color-rule)] px-3 py-2 text-sm">
              <span>{shareNote.text}</span>
              {shareNote.url && (
                <>
                  <a href={shareNote.url} target="_blank" rel="noopener noreferrer" className="underline accent break-all">
                    {shareNote.url}
                  </a>
                  <button onClick={() => void unshareChat(shareNote.url, shareNote.convo)} className="text-xs text-[var(--color-dim)] underline hover:text-[var(--color-fg)]">
                    unshare
                  </button>
                </>
              )}
              <button onClick={() => setShareNote(null)} className="ml-auto text-xs text-[var(--color-dim)] hover:text-[var(--color-fg)]" aria-label="close">
                ✕
              </button>
            </div>
          )}
          <div className="flex-1 overflow-y-auto p-4 space-y-4 text-sm leading-7">
            {(!active || active.messages.length === 0) && (
              <p className="comment">// ask anything. Answers stream from a provider node on the network. /image &lt;prompt&gt; draws a picture. /video &lt;prompt&gt; renders a 30 second video (add --seconds N or --vertical; /clip, /vid). /music &lt;style&gt; makes a song (add a line &quot;lyrics:&quot; then the words for vocals). /album &lt;idea&gt; makes a whole album: a band, 8 named songs with lyrics, cover art and a zip download. /promo &lt;url&gt; [pixar|anime|claymation|flat] [vertical] makes a promo video with narration and music. /analyze &lt;question&gt; answers a data question from pasted data or your plugins; /cashflow, /runway, /pnl, /spend and /forecast are the Agentic Advisor: Finance pack (Mercury, CoinPay, QuickBooks or a CSV). Type / to see every command. /push hosting &lt;name&gt; publishes everything this chat made as a site on the c0mpute network (/connect hosting links the node that publishes it). /plugin add &lt;url&gt; gives the model tools from any remote MCP server. /help lists every command.</p>
            )}
            {active?.messages.map((m, i) => (
              <div key={i} className={m.role === "user" ? "text-[var(--color-fg)]" : "text-[var(--color-fg)] opacity-90"}>
                <div className={`text-xs mb-1 ${m.role === "user" ? "accent" : "text-[var(--color-dim)]"}`}>
                  {m.role === "user" ? "> you" : "< c0mpute"}
                </div>
                {m.role === "assistant" && m.sources?.length ? <SourceCards sources={m.sources} /> : null}
                {m.role === "assistant" && m.content ? (
                  <>
                    <Markdown text={m.content} cites={m.sources} />
                    {/* Agentic Advisor answers always carry their pack's closing line, even when a small model drops it. */}
                    {(() => {
                      if (i === 0 || active.messages[i - 1].role !== "user") return null;
                      if (busy && i === active.messages.length - 1) return null;
                      const note = PACK_NOTES[splitCommand(active.messages[i - 1].content)?.command.pack ?? ""];
                      return note && !m.content.includes(note) ? <p className="text-xs text-[var(--color-dim)]">{note}</p> : null;
                    })()}
                  </>
                ) : (
                  <div className="whitespace-pre-wrap break-words">
                    {m.content ||
                      (busy && i === active.messages.length - 1 ? (
                        <LiveStatus status={m.status} />
                      ) : (
                        ""
                      ))}
                  </div>
                )}
                {m.role === "assistant" && m.stats ? <StatsBar s={m.stats} /> : null}
                {m.tools?.map((t) => (
                  <ToolCard
                    key={t.id}
                    t={t}
                    onApprove={() => active && void decideTool(active.id, i, t.id, true)}
                    onDeny={() => active && void decideTool(active.id, i, t.id, false)}
                  />
                ))}
                {m.push && <PushCard p={m.push} />}
                {m.workspace && <WorkspaceCard w={m.workspace} />}
                {m.video && (
                  <VideoCard
                    v={m.video}
                    revealed={!!m.revealed}
                    onReveal={() => active && update(active.id, (c) => ({ ...c, messages: c.messages.map((x, k) => (k === i ? { ...x, revealed: true } : x)) }))}
                    onCancel={() => active && void cancelVideo(active.id, i, m.video?.id ?? null)}
                  />
                )}
                {m.image && (
                  <figure className="mt-2">
                    {m.adult && !m.revealed ? (
                      <button
                        className="relative block overflow-hidden border border-[var(--color-rule)]"
                        onClick={() =>
                          active && update(active.id, (c) => ({ ...c, messages: c.messages.map((x, k) => (k === i ? { ...x, revealed: true } : x)) }))
                        }
                      >
                        {/* eslint-disable-next-line @next/next/no-img-element -- a session blob: URL */}
                        <img src={m.image} alt="18+ image, hidden" className="max-w-full w-[640px] blur-2xl scale-110" aria-hidden />
                        <span className="absolute inset-0 grid place-items-center text-sm bg-black/40 text-white">18+ · click to show</span>
                      </button>
                    ) : (
                      // eslint-disable-next-line @next/next/no-img-element -- a session blob: URL
                      <img src={m.image} alt={m.content} className="max-w-full w-[640px] border border-[var(--color-rule)]" />
                    )}
                    {(!m.adult || m.revealed) && (
                      <a href={m.image} download="c0mpute-image.png" className="text-xs underline text-[var(--color-dim)] hover:text-[var(--color-fg)]">
                        download
                      </a>
                    )}
                  </figure>
                )}
                {m.promo && (
                  <figure className="mt-2">
                    {m.promo.video && (
                      <video
                        controls
                        playsInline
                        preload="metadata"
                        src={m.promo.video}
                        className={`w-full border border-[var(--color-rule)] bg-black ${m.promo.vertical ? "max-w-[360px]" : "max-w-[640px]"}`}
                      >
                        {m.promo.captions && <track kind="captions" src={m.promo.captions} srcLang="en" label="English" />}
                      </video>
                    )}
                    {m.promo.scenes.some((s) => s.frame) && (
                      <div className={`mt-2 grid grid-cols-4 gap-1 ${m.promo.vertical ? "max-w-[360px]" : "max-w-[640px]"}`}>
                        {m.promo.scenes.map((s, n) =>
                          s.frame ? (
                            // eslint-disable-next-line @next/next/no-img-element -- same-origin keyframe
                            <img
                              key={n}
                              src={`/api/v1/promo/${m.promo!.id}/frame/${n}`}
                              alt={s.caption}
                              title={`${n + 1}. ${s.narration}`}
                              className={`w-full object-cover border border-[var(--color-rule)] ${m.promo!.vertical ? "aspect-[9/16]" : "aspect-video"}`}
                            />
                          ) : null,
                        )}
                      </div>
                    )}
                    {m.promo.video && (
                      <p className="text-xs text-[var(--color-dim)] flex gap-3">
                        <a href={`${m.promo.video}?download=1`} className="underline hover:text-[var(--color-fg)]">
                          download mp4
                        </a>
                        {m.promo.captions && (
                          <a href={m.promo.captions} className="underline hover:text-[var(--color-fg)]">
                            captions .srt
                          </a>
                        )}
                      </p>
                    )}
                  </figure>
                )}
                {m.album && (
                  <figure className="mt-2 max-w-[640px]">
                    <div className="flex flex-wrap items-start gap-3">
                      {m.album.cover ? (
                        // eslint-disable-next-line @next/next/no-img-element -- same-origin album cover
                        <img src={m.album.cover} alt={m.album.album ?? "album cover"} className="w-40 aspect-square object-cover border border-[var(--color-rule)]" />
                      ) : (
                        <div className="w-40 aspect-square border border-dashed border-[var(--color-rule)] flex items-center justify-center text-xs text-[var(--color-dim)]">cover…</div>
                      )}
                      <div className="min-w-0 flex-1 text-xs">
                        {m.album.album && <p className="text-sm accent">{m.album.album}</p>}
                        {m.album.band && <p>{m.album.band}</p>}
                        {m.album.genre && <p className="text-[var(--color-dim)]">{m.album.genre}</p>}
                        {m.album.concept && <p className="mt-1 text-[var(--color-dim)]">{m.album.concept}</p>}
                        {m.album.zip && (
                          <a href={m.album.zip} download className="mt-2 inline-block underline hover:text-[var(--color-fg)]">
                            download album .zip (mp3s, lyrics, cover)
                          </a>
                        )}
                      </div>
                    </div>
                    <ol className="mt-2 space-y-1 text-xs">
                      {m.album.tracks.map((t) => (
                        <li key={t.n} className="border border-[var(--color-rule)] px-2 py-1">
                          <div className="flex justify-between gap-2">
                            <span>
                              {String(t.n).padStart(2, "0")}. {t.title}
                            </span>
                            <span className={t.status === "failed" ? "text-[var(--color-warn)]" : "text-[var(--color-dim)]"}>
                              {t.status === "pending" && t.node
                                ? describeNodeProgress(t.node)
                                : t.status === "done"
                                  ? ""
                                  : t.status === "written"
                                    ? "lyrics written"
                                    : t.status === "pending"
                                      ? "recording"
                                      : t.status}
                            </span>
                          </div>
                          {t.status === "done" && t.id && (
                            <div className="flex items-center gap-2 mt-1">
                              <audio controls preload="none" src={`/api/v1/music/${t.id}`} className="w-full h-8" />
                              <a href={`/api/v1/music/${t.id}`} download={`${trackFileBase(t.n, t.title)}.mp3`} className="underline text-[var(--color-dim)] hover:text-[var(--color-fg)]">
                                mp3
                              </a>
                            </div>
                          )}
                          {t.error && <p className="text-[var(--color-warn)]">{t.error}</p>}
                          {t.lyrics && (
                            <details className="text-[var(--color-dim)]">
                              <summary className="cursor-pointer">lyrics</summary>
                              <p className="whitespace-pre-wrap">{t.lyrics}</p>
                            </details>
                          )}
                        </li>
                      ))}
                    </ol>
                  </figure>
                )}
                {m.audio && (
                  <figure className="mt-2">
                    <audio controls src={m.audio} className="w-full max-w-[640px]" />
                    <a
                      href={m.audio}
                      download={`c0mpute-music.${audioExtension(m.audioType ?? "")}`}
                      className="text-xs underline text-[var(--color-dim)] hover:text-[var(--color-fg)]"
                    >
                      download
                    </a>
                  </figure>
                )}
              </div>
            ))}
            {failure && (() => {
              const offer = topUpPrompt(failure, { signedIn: Boolean(me) });
              if (!offer) return <p className="text-[var(--color-warn)] text-xs">error: {failure}</p>;
              return (
                <div role="status" className="!border border-[var(--color-accent)] px-4 py-3 space-y-2 text-sm">
                  <p className="accent font-bold">{offer.title}</p>
                  <p className="text-[var(--color-dim)]">{offer.body}</p>
                  <a className="inline-block !border border-[var(--color-accent)] px-3 py-1 accent" href={offer.href}>
                    {offer.cta}
                  </a>
                </div>
              );
            })()}
            {queued.length > 0 && (
              <ol className="space-y-1" aria-label="queued messages">
                {queued.map((q, i) => (
                  <li key={`${i}-${q}`} className="flex items-start gap-2 text-sm text-[var(--color-dim)]">
                    <span className="shrink-0">queued ›</span>
                    <span className="flex-1 whitespace-pre-wrap break-words">{q}</span>
                    <button
                      type="button"
                      className="text-xs underline hover:text-[var(--color-fg)]"
                      onClick={() => {
                        setQueued((all) => all.filter((_, k) => k !== i));
                        if (!input.trim()) setInput(q);
                      }}
                    >
                      edit
                    </button>
                    <button type="button" className="text-xs underline hover:text-[var(--color-warn)]" onClick={() => setQueued((all) => all.filter((_, k) => k !== i))}>
                      remove
                    </button>
                  </li>
                ))}
                <li className="text-xs text-[var(--color-dim)]">{awaitingApproval && !busy ? "sends after you approve or deny the tool call above" : "sends when the current answer finishes · stop to send it now"}</li>
              </ol>
            )}
            <div ref={bottom} />
          </div>
          <div className="border-t border-[var(--color-rule)] px-3 pt-2 text-xs text-[var(--color-dim)] flex items-center gap-2">
            <label className="inline-flex items-center gap-1 cursor-pointer select-none" title="search pit.world before answering a question and cite the pages it used">
              <input type="checkbox" checked={webSearch} onChange={(e) => setWebSearch(e.target.checked)} />
              web search
            </label>
            <span>
              {webSearch ? (
                <>
                  on ·{" "}
                  <a href="https://pit.world" target="_blank" rel="noopener noreferrer" className="underline">
                    pit.world
                  </a>
                </>
              ) : (
                "off: answers from the model alone"
              )}
            </span>
          </div>
          <form
            className="relative p-3 flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            {suggestions.length > 0 && (
              <ul
                role="listbox"
                aria-label="commands"
                className="absolute bottom-full left-3 right-3 mb-1 max-h-72 overflow-y-auto border border-[var(--color-rule)] bg-[var(--color-card)] text-sm shadow-lg z-10"
              >
                {suggestions.map((c, k) => (
                  <li key={c.name} role="option" aria-selected={k === pick}>
                    <button
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setInput(`/${c.name} `);
                        setPick(0);
                      }}
                      className={`w-full text-left px-3 py-1.5 flex flex-wrap gap-x-3 ${k === pick ? "bg-[var(--color-accent-dim)]" : "hover:bg-[var(--color-accent-dim)]"}`}
                    >
                      <span className="accent whitespace-nowrap">{c.usage}</span>
                      <span className="text-[var(--color-dim)] min-w-0">
                        {c.description}
                        {c.pack ? <span className="ml-2 text-xs opacity-80">[{c.pack}]</span> : null}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <textarea
              value={input}
              onChange={(e) => {
                setInput(e.target.value);
                setPick(0);
                setPickClosed(false);
              }}
              onKeyDown={(e) => {
                if (suggestions.length) {
                  const sel = suggestions[Math.min(pick, suggestions.length - 1)];
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    setPick((p) => (p + (e.key === "ArrowDown" ? 1 : suggestions.length - 1)) % suggestions.length);
                    return;
                  }
                  if (e.key === "Escape") {
                    setPickClosed(true);
                    return;
                  }
                  // Tab, or Enter on a partly typed name, completes it ("/an" -> "/analyze ").
                  if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && input !== `/${sel.name}`)) {
                    e.preventDefault();
                    setInput(`/${sel.name} `);
                    setPick(0);
                    return;
                  }
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  send();
                }
              }}
              rows={2}
              placeholder={busy ? "type now: Enter queues it for when this answer finishes (stop sends it at once)" : "message, /image <prompt>, /video <prompt>, /music <style>, /album <idea>, /promo <url>, or /push hosting <name> (Enter to send, Shift+Enter for a new line)"}
              className="flex-1 resize-y bg-[var(--color-card)] border border-[var(--color-rule)] p-2 text-sm"
            />
            {busy ? (
              <div className="flex flex-col gap-1">
                <button type="button" onClick={() => abort.current?.abort()} className="border border-[var(--color-warn)] px-4 flex-1 text-[var(--color-warn)]">
                  stop
                </button>
                <button type="submit" disabled={!input.trim()} className="border border-[var(--color-rule)] px-4 text-xs disabled:opacity-40" title="send after the current answer finishes">
                  queue
                </button>
              </div>
            ) : (
              <button type="submit" className="border border-[var(--color-accent)] px-4 accent hover:bg-[var(--color-accent-dim)]">
                send
              </button>
            )}
          </form>
        </section>
      )}
    </div>
  );
}

function Connect() {
  const [keys, setKeys] = useState<Key[]>([]);
  const [fresh, setFresh] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const refresh = () =>
    fetch("/api/v1/keys")
      .then((r) => r.json())
      .then((j) => setKeys(j.keys ?? []));
  useEffect(() => {
    refresh();
  }, []);
  return (
    <section className="space-y-8 min-w-0 text-sm leading-7">
      <div className="space-y-3">
        <h2 className="font-semibold">[ API keys ]</h2>
        <p className="text-[var(--color-dim)]">
          Keys act as you for the CLI, MCP clients and OpenAI-compatible tools. <code>c0mpute chat login</code> makes
          one for you.
        </p>
        <form
          className="flex gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            const r = await fetch("/api/v1/keys", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ label: label || "api key" }),
            });
            const j = await r.json();
            setFresh(j.key ?? null);
            setLabel("");
            refresh();
          }}
        >
          <input
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="label (e.g. laptop, claude code)"
            className="flex-1 bg-[var(--color-card)] border border-[var(--color-rule)] px-2 py-1"
          />
          <button className="border border-[var(--color-accent)] px-3 accent">create key</button>
        </form>
        {fresh && (
          <div className="space-y-1">
            <p className="text-[var(--color-warn)] text-xs">Copy it now. It is not shown again.</p>
            <CodeBlock>{fresh}</CodeBlock>
          </div>
        )}
        <ul className="space-y-1">
          {keys.map((k) => (
            <li key={k.id} className="flex items-center gap-3 text-xs">
              <code>{k.prefix}…</code>
              <span>{k.label}</span>
              <span className="text-[var(--color-dim)]">
                {k.last_used_at ? `used ${new Date(k.last_used_at).toLocaleDateString()}` : "never used"}
              </span>
              <button
                className="ml-auto text-[var(--color-dim)] hover:text-[var(--color-warn)]"
                onClick={async () => {
                  await fetch(`/api/v1/keys?id=${k.id}`, { method: "DELETE" });
                  refresh();
                }}
              >
                revoke
              </button>
            </li>
          ))}
          {keys.length === 0 && <li className="text-xs text-[var(--color-dim)]">no keys yet</li>}
        </ul>
      </div>
      <PrivateStorage />
      <Surfaces />
    </section>
  );
}

type StorageLink = { linked: boolean; identity?: string; fingerprint?: string | null; linked_at?: string };
type StorageUpload = { id: string; ref: string | null; app: string | null; bytes: number; objects: number; created_at: string };

/**
 * The storage identity linked to this account (apps with the storage:write
 * scope seal uploads to it), with unlink, and what apps have uploaded.
 */
function PrivateStorage() {
  const [link, setLink] = useState<StorageLink | null>(null);
  const [uploads, setUploads] = useState<StorageUpload[]>([]);
  const refresh = () => {
    fetch("/api/v1/storage/link")
      .then((r) => r.json())
      .then((j) => setLink(j))
      .catch(() => setLink({ linked: false }));
    fetch("/api/v1/storage/uploads")
      .then((r) => r.json())
      .then((j) => setUploads(j.uploads ?? []))
      .catch(() => {});
  };
  useEffect(() => {
    refresh();
  }, []);
  const mib = (n: number) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GiB` : `${(n / 1024 ** 2).toFixed(1)} MiB`);
  return (
    <div className="space-y-3">
      <h2 className="font-semibold">[ private storage ]</h2>
      <p className="text-[var(--color-dim)]">
        Apps you connect with the <code>storage:write</code> scope (PairUX, for one) can upload files into your c0mpute private
        storage. They encrypt on your device to your storage identity: neither the app nor c0mpute.com can read them. Read them
        with <code>c0mpute storage get c0p1:…</code>.
      </p>
      {link === null ? (
        <p className="text-xs text-[var(--color-dim)]">loading…</p>
      ) : link.linked ? (
        <div className="space-y-1 text-xs">
          <p className="break-all">
            linked: <code>{link.identity}</code>
          </p>
          {link.fingerprint && (
            <p>
              fingerprint: <code>{link.fingerprint}</code>
            </p>
          )}
          <p className="text-[var(--color-dim)]">since {link.linked_at ? new Date(link.linked_at).toLocaleString() : "?"}</p>
          <button
            className="text-[var(--color-dim)] hover:text-[var(--color-warn)]"
            onClick={async () => {
              if (!confirm("Unlink your storage identity? Apps can no longer upload for you; what they uploaded stays yours.")) return;
              await fetch("/api/v1/storage/link", { method: "DELETE" });
              refresh();
            }}
          >
            unlink
          </button>
        </div>
      ) : (
        <div className="space-y-1">
          <p className="text-xs">Not linked. On the computer that holds your c0mpute identity:</p>
          <CodeBlock>{`$ c0mpute storage key link        # proves you hold the key; stores only the public c0ps1... identity
$ c0mpute storage key link --status`}</CodeBlock>
        </div>
      )}
      {uploads.length > 0 && (
        <ul className="space-y-1">
          {uploads.map((u) => (
            <li key={u.id} className="flex flex-wrap items-center gap-3 text-xs">
              <code>{u.ref}</code>
              <span>{u.app ?? "app"}</span>
              <span className="text-[var(--color-dim)]">
                {mib(u.bytes)} · {new Date(u.created_at).toLocaleDateString()}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Surfaces() {
  return (
    <section className="space-y-6 text-sm leading-7 min-w-0">
      <div className="space-y-2">
        <h2 className="font-semibold">[ CLI ]</h2>
        <CodeBlock>{`$ curl -fsSL https://c0mpute.com/install.sh | sh
$ c0mpute chat login            # opens c0mpute.com, approve with CoinPay
$ c0mpute chat "explain LoRA in two sentences"
$ c0mpute chat                  # interactive session
$ c0mpute chat models
$ cat notes.md | c0mpute chat --system "summarize" --model huihui_ai/qwen3.5-abliterated:4b`}</CodeBlock>
      </div>
      <div className="space-y-2">
        <h2 className="font-semibold">[ API (OpenAI-compatible) ]</h2>
        <CodeBlock>{`$ curl https://c0mpute.com/v1/chat/completions \\
    -H "Authorization: Bearer $C0MPUTE_API_KEY" -H "content-type: application/json" \\
    -d '{"model":"auto","messages":[{"role":"user","content":"hi"}],"stream":true}'

# any OpenAI SDK: base_url=https://c0mpute.com/v1  api_key=c0k_...`}</CodeBlock>
      </div>
      <div className="space-y-2">
        <h2 className="font-semibold">[ MCP ]</h2>
        <CodeBlock>{`$ claude mcp add --transport http c0mpute https://c0mpute.com/api/mcp \\
    --header "Authorization: Bearer $C0MPUTE_API_KEY"

# stdio clients: { "command": "c0mpute", "args": ["chat", "mcp"] }
# tools: chat, list_models, whoami`}</CodeBlock>
      </div>
    </section>
  );
}

function Models({ models }: { models: string[] }) {
  if (models.length === 0) return null;
  return (
    <section className="space-y-2 text-sm">
      <h2 className="font-semibold">[ live models ]</h2>
      <ul className="text-xs text-[var(--color-dim)] columns-1 sm:columns-2">
        {models.map((m) => (
          <li key={m} className="break-all">
            {m}
          </li>
        ))}
      </ul>
    </section>
  );
}
