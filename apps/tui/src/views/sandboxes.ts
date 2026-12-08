/**
 * Sandboxes: the account's sandboxes (id, name, status, size, preview URL),
 * the highlighted one's background processes, and one process's logs.
 * Starting and stopping a process are confirmed first (y/N, No by default).
 */
import { truncate, type Color, type Container, type Theme } from "@profullstack/hqtui";
import { logLines, processDetail, processRow, sandboxDetail, sandboxRow } from "../sandboxes.ts";
import type { AppState } from "../state.ts";
import { clock, drawLines, panel, wrapBlock, type Line } from "./common.ts";

export interface SandboxesHandlers {
  onCancel?: () => void;
  onSelect?: (index: number) => void;
  onSelectProcess?: (index: number) => void;
  onScroll?: (delta: number) => void;
}

/** The same sign-in hint the Fleet tab gives. */
export const SANDBOXES_SIGN_IN = "Not signed in. L: sign in here (device code; approve with CoinPay, a passkey or a password) · or run: c0mpute login";

const stampOf = (l: { loading: boolean; at: number | null; error: string | null; data: unknown }) =>
  l.loading && !l.at ? "loading…" : l.error ? (l.at && l.data ? `stale since ${clock(new Date(l.at))}: ${l.error}` : l.error) : l.at ? `as of ${clock(new Date(l.at))}` : "";

export function renderSandboxes(ui: Container, state: AppState, theme: Theme, h: SandboxesHandlers = {}): void {
  const x = state.sandboxes;
  ui.column({ size: "fill" }, (col) => {
    if (!state.creds.key) {
      panel(col, theme, "Sandboxes", {}, (p) => {
        p.text(SANDBOXES_SIGN_IN, { fg: theme.warning, wrap: true, size: 3 });
      });
      return;
    }
    const rows = x.list.data ?? [];
    const running = rows.reduce((n, r) => n + (r.processes?.filter((p) => p.state === "running" || p.state === "starting").length ?? 0), 0);
    const subtitle = `${rows.length} sandboxes · ${running} processes running · ${stampOf(x.list)}`;
    panel(col, theme, "Sandboxes", { size: x.focus === "logs" ? "30%" : "40%", subtitle, focused: x.focus === "sandboxes" }, (p) => {
      if (!rows.length) {
        p.label(x.list.error ?? (x.list.at ? "No sandboxes yet. Create one: c0mpute sandbox create --image node --network" : "loading the sandboxes…"), { fg: x.list.error ? theme.warning : theme.muted, wrap: true });
        return;
      }
      p.table({
        rows: rows.map(sandboxRow),
        columns: [
          { key: "id", title: "id", width: 16 },
          { key: "name", title: "name", width: 14 },
          { key: "status", title: "status", width: 10 },
          { key: "size", title: "size", width: 14 },
          { key: "preview", title: "preview", width: "1fr" },
        ],
        selected: x.sel,
        followSelection: true,
        scrollbar: true,
        rowColor: (r) => (r.busy ? theme.warning : r.live ? theme.success : undefined),
        onSelectRow: (i) => h.onSelect?.(i),
        onScroll: (d) => h.onScroll?.(d),
        size: "fill",
      });
    });

    const sb = rows[x.sel];
    const procs = x.procsFor === sb?.id ? (x.procs.data ?? []) : [];
    if (x.focus === "logs" && x.logs) {
      const lg = x.logs;
      const proc = procs.find((q) => q.id === lg.pid);
      const sub = `${lg.data.data ? `${lg.data.data.state} · ` : ""}${x.sending ?? stampOf(lg.data)}`;
      panel(col, theme, `logs ${lg.pid}${proc ? ` · ${truncate(proc.cmd, 40)}` : ""}`, { size: "fill", subtitle: sub, focused: true }, (p) => {
        p.draw((surface) => {
          const lines: Line[] = lg.data.data
            ? logLines(lg.data.data).flatMap((l) => wrapBlock(l.text, surface.width - 1).map((t) => ({ text: t, fg: (l.err ? theme.danger : theme.foreground) as Color })))
            : [{ text: lg.data.error ?? "loading the log…", fg: lg.data.error ? theme.warning : theme.muted }];
          drawLines(surface, lines, lg.scroll, theme, true);
        });
      });
      return;
    }

    const title = sb ? `processes · ${sb.id}${sb.name ? ` ${sb.name}` : ""}` : "Processes";
    panel(col, theme, title, { size: "fill", subtitle: x.sending ?? (x.procsFor === sb?.id && x.procs.at ? stampOf(x.procs) : x.procs.loading ? "loading…" : undefined), focused: x.focus === "processes" }, (p) => {
      if (!sb) return;
      if (procs.length) {
        p.table({
          rows: procs.map(processRow),
          columns: [
            { key: "id", title: "process", width: 16 },
            { key: "state", title: "state", width: 9 },
            { key: "port", title: "port", width: 5, align: "right" },
            { key: "cost", title: "cost", width: 8, align: "right" },
            { key: "cmd", title: "command", width: "1fr" },
            { key: "preview", title: "preview", width: "1fr" },
          ],
          selected: x.focus === "processes" ? x.procSel : undefined,
          followSelection: true,
          scrollbar: true,
          rowColor: (r) => (r.failed ? theme.danger : r.live ? theme.success : theme.muted),
          onSelectRow: (i) => h.onSelectProcess?.(i),
          size: x.focus === "processes" ? "60%" : "50%",
        });
      }
      p.draw((surface) => {
        const w = surface.width - 1;
        const lines: { text: string; fg?: Color }[] = [];
        const sel = x.focus === "processes" ? procs[x.procSel] : undefined;
        if (sel) for (const l of processDetail(sel)) for (const t of wrapBlock(l, w)) lines.push({ text: t, fg: l.startsWith("error") ? theme.danger : theme.foreground });
        else for (const l of sandboxDetail(sb)) for (const t of wrapBlock(l, w)) lines.push({ text: t, fg: l.startsWith("processes:") ? theme.warning : theme.foreground });
        if (!procs.length) lines.push({ text: x.procs.error && x.procsFor === sb.id ? x.procs.error : "No processes in this sandbox. s starts one (a dev server, a worker).", fg: x.procs.error ? theme.warning : theme.muted });
        lines.push({ text: "" });
        const hint =
          x.focus === "sandboxes"
            ? "Enter: its processes · s start a process · r refresh"
            : "Enter or l: logs · s start · x stop · Esc back · r refresh";
        for (const t of wrapBlock(hint, w)) lines.push({ text: t, fg: theme.muted });
        lines.slice(0, surface.height).forEach((l, y) => surface.text(0, y, truncate(l.text, surface.width), { fg: l.fg ?? theme.foreground }));
      });
    });
  });
}

/** The start prompt and the y/N confirmation, as modals. */
export function sandboxesOverlay(ui: Container, state: AppState, theme: Theme, onDismiss: () => void): boolean {
  const x = state.sandboxes;
  const width = Math.min(ui.width - 4, 80);
  if (x.confirm) {
    const lines = wrapBlock(x.confirm.text, width - 4);
    ui.modal({ title: " confirm ", width, height: lines.length + 6, onDismiss }, (m) => {
      for (const l of lines) m.text(l, { fg: theme.warning, bold: true, size: 1 });
      m.spacer(1);
      m.label("y: go ahead · n, Enter or Esc: cancel", { fg: theme.muted, size: 1 });
    });
    return true;
  }
  if (x.prompt) {
    const p = x.prompt;
    const what = p.step === "cmd" ? "command to run in /work (sh -c), e.g. npm run dev" : `port it listens on, for an HTTPS preview (1024-65535; empty = none) · ${truncate(p.cmd, 40)}`;
    ui.modal({ title: ` start a process · ${p.sandbox} `, width, height: p.error ? 8 : 7, onDismiss }, (m) => {
      m.text(what, { fg: theme.primary, size: 1 });
      m.textInput({ value: p.input.value, cursor: p.input.cursor, focused: true, size: 1 });
      if (p.error) m.text(p.error, { fg: theme.danger, size: 1 });
      m.label("Enter: next (you confirm before anything starts) · Esc: cancel", { fg: theme.muted, size: 1 });
    });
    return true;
  }
  return false;
}
