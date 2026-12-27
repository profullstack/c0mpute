"use client";

// Team rooms: one conversation shared by several people and several AI models.
// The page polls the room for what changed since the last rev it saw (every
// 2 s while the tab is visible), so new messages, answers filling in and lines
// said on the call all arrive the same way.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "../markdown";

type Me = { id: string; name: string | null; coinpay: boolean; balance: { spendable_usd: string } | null };
type Agent = { id: string; name: string; about: string; on_call: boolean; available?: boolean; default?: boolean };
type RoomRow = { id: string; name: string; org: { id: string; name: string }; role: string; agents: string[]; on_call: boolean; updated_at: string };
type Team = { id: string; name: string; role: string; members: { user_id: string; name: string | null; role: string }[]; invited: { id: string; email: string }[] };
type Joinable = { id: string; name: string; org: { id: string; name: string } };
type Call = { code: string; dial_in: string; started_at?: string; agents?: string[]; mode?: "say" | "sip" };
type Room = {
  id: string;
  name: string;
  org: { id: string; name: string };
  role: "owner" | "member" | null;
  reply_mode: "always" | "mention";
  topic?: string;
  agents: Agent[];
  members: { user_id: string; name: string | null; role: string }[];
  team?: { id: string; name: string; members: number; not_in_room: { user_id: string; name: string | null }[] };
  invited?: { id: string; email: string }[];
  call_agents?: { id: string; name: string }[];
  call_mode?: "say" | "sip" | null;
  call_usd_per_min?: number | null;
  call: Call | null;
  pricing: { team_members: number; multiplier: number; member_surcharge: number; markup: number; call_agent_usd_per_min: number };
};
type Msg = { id: string; seq: number; rev: number; kind: "user" | "agent" | "system" | "call"; author_id: string; author_name: string; status: "done" | "pending" | "error"; content: string; meta: Record<string, unknown> | null; created_at: string };
type ApiError = { error?: { message?: string; code?: string; top_up_url?: string } };

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { ...(init?.body ? { "content-type": "application/json" } : {}), ...init?.headers } });
  const data = (await res.json().catch(() => ({}))) as T & ApiError;
  if (!res.ok) {
    const e = new Error(data.error?.message ?? `request failed (${res.status})`) as Error & { status: number; topUp?: string };
    e.status = res.status;
    e.topUp = data.error?.top_up_url;
    throw e;
  }
  return data;
}

const telHref = (c: Call) => `tel:${c.dial_in.replace(/[^+\d]/g, "")},,${c.code}%23`;
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const btn = "border border-[var(--color-rule)] px-3 py-1.5 hover:border-[var(--color-accent)] hover:text-[var(--color-accent)] disabled:opacity-50 disabled:hover:border-[var(--color-rule)] disabled:hover:text-inherit";
const primary = "border border-[var(--color-accent)] px-3 py-1.5 accent hover:bg-[var(--color-accent-dim)] disabled:opacity-50";
const field = "w-full bg-[var(--color-card)] border border-[var(--color-rule)] px-3 py-2 focus:border-[var(--color-accent)] outline-none";

export function RoomsApp({ initialRoom }: { initialRoom: string | null }) {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [rooms, setRooms] = useState<RoomRow[]>([]);
  const [joinable, setJoinable] = useState<Joinable[]>([]);
  const [catalog, setCatalog] = useState<Agent[]>([]);
  const [activeId, setActiveId] = useState<string | null>(initialRoom);
  const [room, setRoom] = useState<Room | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState<{ text: string; topUp?: string; ok?: boolean } | null>(null);
  const [panel, setPanel] = useState<"none" | "new" | "invite" | "call" | "teams">("none");
  const [teams, setTeams] = useState<Team[]>([]);
  const refreshTeams = useCallback(() => api<{ teams: Team[] }>("/api/v1/rooms/teams").then((r) => setTeams(r.teams)).catch(() => {}), []);
  const rev = useRef(0);
  const bottom = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  const fail = useCallback((e: unknown) => {
    const err = e as Error & { topUp?: string };
    setNote({ text: err.message || "something went wrong", topUp: err.topUp });
  }, []);

  const refreshList = useCallback(async () => {
    const r = await api<{ rooms: RoomRow[]; joinable: Joinable[] }>("/api/v1/rooms");
    setRooms(r.rooms);
    setJoinable(r.joinable);
    return r;
  }, []);

  useEffect(() => {
    fetch("/api/v1/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((j: Me | null) => setMe(j))
      .catch(() => setMe(null));
  }, []);

  useEffect(() => {
    if (!me) return;
    refreshList()
      .then((r) => setActiveId((cur) => cur ?? r.rooms[0]?.id ?? null))
      .catch(fail);
    api<{ agents: Agent[] }>("/api/v1/rooms/agents")
      .then((r) => setCatalog(r.agents))
      .catch(() => {});
    void refreshTeams();
  }, [me, refreshList, refreshTeams, fail]);

  // Opening a room: its details and the latest page.
  useEffect(() => {
    if (!me || !activeId) {
      setRoom(null);
      setMsgs([]);
      return;
    }
    let gone = false;
    rev.current = 0;
    stick.current = true;
    setMsgs([]);
    setRoom(null);
    api<Room>(`/api/v1/rooms/${activeId}`)
      .then((r) => !gone && setRoom(r))
      .catch((e) => {
        if (gone) return;
        fail(e);
        setActiveId(null);
      });
    const url = new URL(window.location.href);
    url.searchParams.set("room", activeId);
    window.history.replaceState(null, "", url);
    return () => {
      gone = true;
    };
  }, [me, activeId, fail]);

  // Pull what changed. Messages are merged by id: an edit replaces the old copy.
  const pull = useCallback(async (id: string) => {
    const r = await api<{ messages: Msg[]; rev: number; call: Call | null }>(`/api/v1/rooms/${id}/messages${rev.current ? `?after=${rev.current}` : ""}`);
    if (r.messages.length) {
      rev.current = Math.max(rev.current, r.rev);
      setMsgs((old) => {
        const by = new Map(old.map((m) => [m.id, m]));
        for (const m of r.messages) by.set(m.id, m);
        return [...by.values()].sort((a, b) => a.seq - b.seq);
      });
    }
    setRoom((cur) => (cur && cur.id === id && (cur.call?.code ?? null) !== (r.call?.code ?? null) ? { ...cur, call: r.call } : cur));
  }, []);

  useEffect(() => {
    if (!me || !activeId) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (stop) return;
      if (document.visibilityState === "visible") await pull(activeId).catch(() => {});
      if (!stop) timer = setTimeout(tick, 2000);
    };
    void tick();
    const onShow = () => document.visibilityState === "visible" && void pull(activeId).catch(() => {});
    document.addEventListener("visibilitychange", onShow);
    return () => {
      stop = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [me, activeId, pull]);

  useEffect(() => {
    if (stick.current) bottom.current?.scrollIntoView({ block: "end" });
  }, [msgs]);

  const send = async () => {
    const text = input.trim();
    if (!text || !activeId || sending) return;
    setSending(true);
    setNote(null);
    try {
      await api(`/api/v1/rooms/${activeId}/messages`, { method: "POST", body: JSON.stringify({ content: text }) });
      setInput("");
      stick.current = true;
      await pull(activeId);
    } catch (e) {
      fail(e);
    } finally {
      setSending(false);
    }
  };

  const waiting = useMemo(() => msgs.filter((m) => m.status === "pending").map((m) => m.author_name), [msgs]);

  if (me === undefined) return <div className="max-w-5xl mx-auto px-4 py-16 comment">loading…</div>;
  if (!me)
    return (
      <div className="max-w-xl mx-auto px-4 sm:px-6 py-16 space-y-4 text-sm leading-7">
        <h1 className="text-2xl font-bold accent">team rooms</h1>
        <p>Your team, ChatGPT and Claude in one conversation. Invite people by email, ask one model or all of them, then take the room onto a call where the models speak.</p>
        <p>
          <a className={primary} href={`/signin?next=${encodeURIComponent(`/chat/rooms${activeId ? `?room=${activeId}` : ""}`)}`}>
            sign in to open a room
          </a>
        </p>
        <p className="comment">// a paid feature: answers and call minutes come out of your c0mpute balance</p>
      </div>
    );

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 py-8 grid gap-6 md:grid-cols-[14rem_minmax(0,1fr)] text-sm">
      <aside className="space-y-3 min-w-0">
        <button className={`${primary} w-full`} onClick={() => setPanel(panel === "new" ? "none" : "new")}>
          + new room
        </button>
        <nav className="space-y-1" aria-label="Your rooms">
          {rooms.map((r) => (
            <button
              key={r.id}
              onClick={() => {
                setActiveId(r.id);
                setPanel("none");
              }}
              aria-current={r.id === activeId ? "page" : undefined}
              className={`block w-full text-left px-2 py-1.5 border-l-2 ${r.id === activeId ? "border-[var(--color-accent)] accent" : "border-transparent hover:border-[var(--color-rule)]"}`}
            >
              <span className="block truncate">
                {r.on_call ? "● " : ""}
                {r.name}
              </span>
              <span className="block truncate comment text-xs">{r.org.name}</span>
            </button>
          ))}
          {!rooms.length && <p className="comment">// no rooms yet</p>}
        </nav>
        {joinable.length > 0 && (
          <div className="space-y-1">
            <p className="comment">// your team&apos;s other rooms</p>
            {joinable.map((r) => (
              <button
                key={r.id}
                className="block w-full text-left px-2 py-1.5 hover:text-[var(--color-accent)]"
                onClick={() =>
                  api(`/api/v1/rooms/${r.id}/join`, { method: "POST" })
                    .then(() => refreshList())
                    .then(() => setActiveId(r.id))
                    .catch(fail)
                }
              >
                + join {r.name}
              </button>
            ))}
          </div>
        )}
        <button className={`${btn} w-full`} onClick={() => (setPanel(panel === "teams" ? "none" : "teams"), void refreshTeams())}>
          teams
        </button>
        {room && (
          <section aria-label="In this room" className="space-y-3 border-t border-[var(--color-rule)] pt-3">
            <div className="space-y-1">
              <h2 className="comment text-xs uppercase tracking-wide">people · {room.members.length}</h2>
              <ul className="space-y-0.5">
                {room.members.map((m) => (
                  <li key={m.user_id} className="truncate" title={m.role === "owner" ? "opened this room" : undefined}>
                    <span className="accent">●</span> {m.name || "someone"}
                    {m.user_id === me.id ? <span className="comment"> (you)</span> : null}
                    {m.role === "owner" ? <span className="comment"> · host</span> : null}
                  </li>
                ))}
              </ul>
            </div>
            <div className="space-y-1">
              <h2 className="comment text-xs uppercase tracking-wide">AI · {room.agents.length}</h2>
              <ul className="space-y-0.5">
                {room.agents.map((a) => (
                  <li key={a.id} className="truncate" title={a.about}>
                    <span className={a.available === false ? "comment" : "accent"}>◆</span> {a.name} <span className="comment">@{a.id}</span>
                    {room.call?.agents?.includes(a.id) ? <span className="comment"> · on call</span> : null}
                  </li>
                ))}
                {!room.agents.length && <li className="comment">none</li>}
              </ul>
            </div>
            {(room.invited?.length ?? 0) > 0 && (
              <div className="space-y-1">
                <h2 className="comment text-xs uppercase tracking-wide">invited · {room.invited!.length}</h2>
                <ul className="space-y-0.5">
                  {room.invited!.map((i) => (
                    <li key={i.id} className="truncate comment">
                      ○ {i.email}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {(room.team?.not_in_room.length ?? 0) > 0 && (
              <div className="space-y-1">
                <h2 className="comment text-xs uppercase tracking-wide">
                  on {room.team!.name}, not here · {room.team!.not_in_room.length}
                </h2>
                <ul className="space-y-0.5">
                  {room.team!.not_in_room.map((m) => (
                    <li key={m.user_id} className="truncate comment">
                      ○ {m.name || "someone"}
                    </li>
                  ))}
                </ul>
                <button
                  className={`${btn} w-full`}
                  onClick={() =>
                    api<{ added: number; room: Room }>(`/api/v1/rooms/${room.id}/team`, { method: "POST" })
                      .then((r) => (setRoom(r.room), setNote({ text: `Added ${r.added} from ${room.team!.name}.`, ok: true })))
                      .catch(fail)
                  }
                >
                  add the whole team
                </button>
              </div>
            )}
          </section>
        )}
        <p className="comment text-xs leading-5">
          balance: ${Number(me.balance?.spendable_usd ?? 0).toFixed(2)} ·{" "}
          <a href="/checkout" className="underline">
            top up
          </a>
          <br />
          <a href="/chat" className="underline">
            back to chat
          </a>
        </p>
      </aside>

      <main className="min-w-0 space-y-4">
        {note && (
          <p role="alert" className={`border p-3 ${note.ok ? "border-[var(--color-accent-dim)]" : "border-[var(--color-warn)] text-[var(--color-warn)]"}`}>
            {note.text}{" "}
            {note.topUp && (
              <a href={note.topUp} className="underline">
                Top up
              </a>
            )}{" "}
            <button className="underline" onClick={() => setNote(null)}>
              dismiss
            </button>
          </p>
        )}

        {panel === "teams" && <Teams teams={teams} onChange={refreshTeams} onError={fail} onNote={(t) => setNote({ text: t, ok: true })} />}

        {panel === "new" && (
          <NewRoom
            teams={teams}
            catalog={catalog}
            onCancel={() => setPanel("none")}
            onError={fail}
            onMade={async (r) => {
              await refreshList().catch(() => {});
              setActiveId(r.id);
              setPanel("none");
            }}
          />
        )}

        {!room && panel !== "new" && panel !== "teams" && (
          <section className="space-y-3 leading-7">
            <h1 className="text-2xl font-bold accent">team rooms</h1>
            <p>One conversation for your team with ChatGPT and Claude in it. Everyone sees the same thread; each model answers under its own name, and they read each other.</p>
            <ul className="list-disc pl-5 space-y-1">
              <li>Invite teammates by email. They join your team when they accept.</li>
              <li>
                Ask one model with <code>@claude</code> or <code>@chatgpt</code>, or everyone with <code>@all</code>.
              </li>
              <li>Start a call: the models dial in as voices, and what is said lands in the room.</li>
            </ul>
            <p className="comment">// paid from your c0mpute balance: model answers at list price + 25%, calls per minute; each team member adds 15%</p>
          </section>
        )}

        {room && (
          <>
            <header className="space-y-2 border-b border-[var(--color-rule)] pb-3">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h1 className="text-xl font-bold accent">{room.name}</h1>
                <span className="comment">{room.org.name}</span>
              </div>
              <p className="comment text-xs leading-5">
                {room.members.map((m) => m.name || "someone").join(", ")} · {room.agents.map((a) => a.name).join(", ") || "no AI participants"} ·{" "}
                {room.reply_mode === "always" ? "the models answer every message" : "the models answer when @mentioned"}
                {room.pricing.multiplier > 1 ? ` · team of ${room.pricing.team_members}: usage costs ${room.pricing.multiplier}x` : ""}
                {" · "}
                {"type /topic <text> to set the room topic"}
              </p>
              <div className="flex flex-wrap gap-2">
                <button className={btn} onClick={() => setPanel(panel === "invite" ? "none" : "invite")}>
                  invite by email
                </button>
                {room.call ? (
                  <button className={btn} onClick={() => api(`/api/v1/rooms/${room.id}/call`, { method: "DELETE" }).then(() => pull(room.id)).catch(fail)}>
                    end call
                  </button>
                ) : (
                  <button className={btn} onClick={() => setPanel(panel === "call" ? "none" : "call")}>
                    start a call
                  </button>
                )}
                {room.role === "owner" && (
                  <button
                    className={btn}
                    onClick={() =>
                      api<Room>(`/api/v1/rooms/${room.id}`, { method: "PATCH", body: JSON.stringify({ reply_mode: room.reply_mode === "always" ? "mention" : "always" }) })
                        .then(setRoom)
                        .catch(fail)
                    }
                  >
                    {room.reply_mode === "always" ? "answer only when @mentioned" : "answer every message"}
                  </button>
                )}
              </div>
              {room.call && (
                <p className="border border-[var(--color-accent-dim)] p-3 leading-6">
                  <b className="accent">● on a call.</b> Dial{" "}
                  <a className="underline" href={telHref(room.call)}>
                    {room.call.dial_in}
                  </a>{" "}
                  and key <b>{room.call.code}#</b>. {(room.call.mode ?? room.call_mode) === "say" ? "Listening" : "On the line"}:{" "}
                  {(room.call.agents ?? []).map((id) => (room.call_agents ?? room.agents).find((a) => a.id === id)?.name ?? id).join(" and ")}.
                  {(room.call.mode ?? room.call_mode) === "say" ? " Say a model's name and your question; it answers out loud and here." : ""}
                </p>
              )}
            </header>

            {panel === "invite" && <Invite room={room} onDone={(t) => (setNote({ text: t, ok: true }), setPanel("none"))} onError={fail} />}
            {panel === "call" && (
              <StartCall
                room={room}
                onError={fail}
                onStarted={async () => {
                  setPanel("none");
                  setRoom(await api<Room>(`/api/v1/rooms/${room.id}`));
                  await pull(room.id).catch(() => {});
                }}
              />
            )}

            <section
              aria-label="Messages"
              aria-live="polite"
              className="space-y-4 max-h-[60vh] min-h-[16rem] overflow-y-auto pr-1"
              onScroll={(e) => {
                const el = e.currentTarget;
                stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
              }}
            >
              {room.topic ? (
                <div className="sticky top-0 z-10 bg-[var(--color-bg)] border-b border-[var(--color-accent-dim)] pt-1 pb-2 text-xs leading-5">
                  <span className="comment uppercase tracking-wide">topic</span>{" "}
                  <span className="accent break-words">{room.topic}</span>
                </div>
              ) : null}
              {msgs.map((m) =>
                m.kind === "system" ? (
                  <p key={m.id} className="comment text-xs leading-5">
                    // {m.content}
                  </p>
                ) : (
                  <article key={m.id} className="space-y-1">
                    <p className="text-xs">
                      <b className={m.kind === "agent" ? "accent" : ""}>{m.author_name}</b>
                      {m.kind === "agent" ? <span className="comment"> · AI</span> : null}
                      {m.meta?.on_call ? <span className="comment"> · on the call</span> : null}
                      <span className="comment"> · {clock(m.created_at)}</span>
                    </p>
                    {m.status === "pending" ? (
                      <p className="comment">thinking…</p>
                    ) : m.status === "error" ? (
                      <p className="text-[var(--color-warn)]">{m.content}</p>
                    ) : m.kind === "agent" ? (
                      <div className="prose max-w-none">
                        <Markdown text={m.content} />
                      </div>
                    ) : (
                      <p className="whitespace-pre-wrap break-words leading-6">{m.content}</p>
                    )}
                  </article>
                ),
              )}
              <div ref={bottom} />
            </section>

            <form
              className="space-y-2"
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <label htmlFor="room-input" className="sr-only">
                Message
              </label>
              <textarea
                id="room-input"
                className={field}
                rows={3}
                value={input}
                maxLength={16000}
                placeholder={room.reply_mode === "always" ? "Message the room. Everyone and every model sees it." : "Message the room. @mention a model to ask it."}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <div className="flex flex-wrap items-center gap-2">
                <button type="submit" className={primary} disabled={sending || !input.trim()}>
                  {sending ? "sending…" : "send"}
                </button>
                {room.agents.map((a) => (
                  <button key={a.id} type="button" className={btn} title={`Ask only ${a.name}`} onClick={() => setInput((v) => `@${a.id} ${v}`)}>
                    @{a.id}
                  </button>
                ))}
                {room.agents.length > 1 && (
                  <button type="button" className={btn} title="Ask every model" onClick={() => setInput((v) => `@all ${v}`)}>
                    @all
                  </button>
                )}
                {waiting.length > 0 && <span className="comment">{waiting.join(" and ")} answering…</span>}
              </div>
            </form>
          </>
        )}
      </main>
    </div>
  );
}

function NewRoom({ teams, catalog, onMade, onCancel, onError }: { teams: Team[]; catalog: Agent[]; onMade: (r: Room) => void; onCancel: () => void; onError: (e: unknown) => void }) {
  const [name, setName] = useState("");
  const [teamId, setTeamId] = useState("");
  const [picked, setPicked] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  // Until the person touches a box, the server's defaults (the ones that can answer here).
  const chosen = picked ?? catalog.filter((a) => a.default).map((a) => a.id);
  return (
    <form
      className="space-y-3 border border-[var(--color-rule)] p-4"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        api<Room>("/api/v1/rooms", { method: "POST", body: JSON.stringify({ name: name.trim() || "Team room", agents: chosen, ...(teamId ? { org_id: teamId } : {}) }) })
          .then(onMade)
          .catch(onError)
          .finally(() => setBusy(false));
      }}
    >
      <h2 className="font-bold">new room</h2>
      <label className="block space-y-1">
        <span>Name</span>
        <input className={field} value={name} maxLength={80} placeholder="Launch plan" onChange={(e) => setName(e.target.value)} />
      </label>
      {teams.length > 0 && (
        <label className="block space-y-1">
          <span>Team</span>
          <select className={field} value={teamId} onChange={(e) => setTeamId(e.target.value)}>
            <option value="">{teams.find((t) => t.role === "owner")?.name ?? "My own team"} (default)</option>
            {teams.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name} · {t.members.length} {t.members.length === 1 ? "person" : "people"}
              </option>
            ))}
          </select>
        </label>
      )}
      <fieldset className="space-y-1">
        <legend>AI participants (up to 4)</legend>
        {catalog.map((a) => (
          <label key={a.id} className="flex items-start gap-2">
            <input
              type="checkbox"
              className="mt-1"
              checked={chosen.includes(a.id)}
              disabled={a.available === false || (!chosen.includes(a.id) && chosen.length >= 4)}
              onChange={(e) => setPicked(e.target.checked ? [...chosen, a.id] : chosen.filter((x) => x !== a.id))}
            />
            <span>
              <b>{a.name}</b> <span className="comment">{a.about}{a.available === false ? " · not available here yet" : a.on_call ? " · can join calls" : ""}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <p className="comment text-xs leading-5">// a paid feature: needs a funded balance. Your first room also makes your team, named after you.</p>
      <div className="flex gap-2">
        <button type="submit" className={primary} disabled={busy}>
          {busy ? "opening…" : "open room"}
        </button>
        <button type="button" className={btn} onClick={onCancel}>
          cancel
        </button>
      </div>
    </form>
  );
}

function Invite({ room, onDone, onError }: { room: Room; onDone: (text: string) => void; onError: (e: unknown) => void }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const next = room.pricing.team_members + 1;
  return (
    <form
      className="space-y-3 border border-[var(--color-rule)] p-4"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        api<{ invited: string; org: { name: string }; resent: boolean }>(`/api/v1/rooms/${room.id}/invite`, { method: "POST", body: JSON.stringify({ email }) })
          .then((r) => onDone(`${r.resent ? "Sent again" : "Invite sent"} to ${r.invited}. They join ${r.org.name} and this room when they accept.`))
          .catch(onError)
          .finally(() => setBusy(false));
      }}
    >
      <h2 className="font-bold">invite someone to {room.name}</h2>
      <label className="block space-y-1">
        <span>Their email</span>
        <input className={field} type="email" required autoComplete="off" value={email} placeholder="teammate@example.com" onChange={(e) => setEmail(e.target.value)} />
      </label>
      <p className="comment text-xs leading-5">
        // we email them a one-time link. Accepting adds them to {room.org.name} and this room. Each team member adds{" "}
        {Math.round(room.pricing.member_surcharge * 100)}% to what room usage costs: with {next} on the team it is{" "}
        {(1 + (next - 1) * room.pricing.member_surcharge).toFixed(2)}x.
      </p>
      <button type="submit" className={primary} disabled={busy || !email.trim()}>
        {busy ? "sending…" : "send invite"}
      </button>
    </form>
  );
}

function StartCall({ room, onStarted, onError }: { room: Room; onStarted: () => void; onError: (e: unknown) => void }) {
  const [phone, setPhone] = useState("");
  const [busy, setBusy] = useState(false);
  const voices = room.call_agents ?? room.agents.filter((a) => a.on_call);
  const say = room.call_mode === "say";
  const perMin = room.call_usd_per_min ?? voices.length * room.pricing.call_agent_usd_per_min * room.pricing.multiplier;
  return (
    <form
      className="space-y-3 border border-[var(--color-rule)] p-4"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        api(`/api/v1/rooms/${room.id}/call`, { method: "POST", body: JSON.stringify({ phones: phone.trim() ? [phone.trim()] : [] }) })
          .then(onStarted)
          .catch(onError)
          .finally(() => setBusy(false));
      }}
    >
      <h2 className="font-bold">start a call</h2>
      {voices.length ? (
        <p className="leading-6">
          {say
            ? `${voices.map((a) => a.name).join(" and ")} will listen to the call. Say a model's name and your question ("${voices[0].name}, what do you think?") and it answers out loud, a few seconds later. Everyone gets a number and a code in the room, and what is said shows up here as text.`
            : `${voices.map((a) => a.name).join(" and ")} will dial in and talk with your team. Everyone else gets a number and a code in the room. What is said shows up here as text.`}
        </p>
      ) : (
        <p className="text-[var(--color-warn)]">None of this room&apos;s AI participants can join a call on this server yet.</p>
      )}
      <label className="block space-y-1">
        <span>Ring a phone too (optional)</span>
        <input className={field} type="tel" value={phone} placeholder="+1 408 555 0101" onChange={(e) => setPhone(e.target.value)} />
      </label>
      <p className="comment text-xs leading-5">// about ${perMin.toFixed(2)} a minute from your balance while it runs{say ? ", plus each spoken answer at the usual answer price" : ""}, charged to whoever starts it</p>
      <button type="submit" className={primary} disabled={busy || !voices.length}>
        {busy ? "calling…" : "start the call"}
      </button>
    </form>
  );
}

function Teams({ teams, onChange, onError, onNote }: { teams: Team[]; onChange: () => void; onError: (e: unknown) => void; onNote: (text: string) => void }) {
  const [name, setName] = useState("");
  const [emails, setEmails] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  return (
    <section className="space-y-4 border border-[var(--color-rule)] p-4">
      <h2 className="font-bold">teams</h2>
      <p className="comment text-xs leading-5">// a team is the group a room belongs to. Make one for your people, another for your agents; invite by email, then open a room on it or add the whole team to a room.</p>
      {teams.map((t) => {
        const admin = t.role !== "member";
        return (
          <div key={t.id} className="space-y-2 border-t border-[var(--color-rule)] pt-3">
            <p>
              <b className="accent">{t.name}</b> <span className="comment">· you are {t.role}</span>
            </p>
            <ul className="space-y-0.5">
              {t.members.map((m) => (
                <li key={m.user_id}>
                  <span className="accent">●</span> {m.name || "someone"} <span className="comment">· {m.role}</span>
                </li>
              ))}
              {t.invited.map((i) => (
                <li key={i.id} className="comment">
                  ○ {i.email} · invited
                </li>
              ))}
            </ul>
            {admin && (
              <form
                className="flex flex-wrap gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const email = (emails[t.id] ?? "").trim();
                  if (!email) return;
                  setBusy(true);
                  api<{ invited: string }>(`/api/v1/grid/orgs/${t.id}/invites`, { method: "POST", body: JSON.stringify({ email }) })
                    .then((r) => {
                      onNote(`Invite sent to ${r.invited} for ${t.name}.`);
                      setEmails((v) => ({ ...v, [t.id]: "" }));
                      onChange();
                    })
                    .catch(onError)
                    .finally(() => setBusy(false));
                }}
              >
                <label className="sr-only" htmlFor={`invite-${t.id}`}>
                  Email to invite to {t.name}
                </label>
                <input
                  id={`invite-${t.id}`}
                  className={`${field} flex-1 min-w-[12rem]`}
                  type="email"
                  autoComplete="off"
                  placeholder="agent-or-teammate@example.com"
                  value={emails[t.id] ?? ""}
                  onChange={(e) => setEmails((v) => ({ ...v, [t.id]: e.target.value }))}
                />
                <button type="submit" className={btn} disabled={busy || !(emails[t.id] ?? "").trim()}>
                  invite by email
                </button>
              </form>
            )}
          </div>
        );
      })}
      {!teams.length && <p className="comment">// no teams yet</p>}
      <form
        className="flex flex-wrap gap-2 border-t border-[var(--color-rule)] pt-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          setBusy(true);
          api<Team>("/api/v1/rooms/teams", { method: "POST", body: JSON.stringify({ name: name.trim() }) })
            .then((t) => {
              onNote(`Team ${t.name} created. Invite people into it by email.`);
              setName("");
              onChange();
            })
            .catch(onError)
            .finally(() => setBusy(false));
        }}
      >
        <label className="sr-only" htmlFor="team-name">
          New team name
        </label>
        <input id="team-name" className={`${field} flex-1 min-w-[12rem]`} value={name} maxLength={80} placeholder="New team name, e.g. Agents" onChange={(e) => setName(e.target.value)} />
        <button type="submit" className={primary} disabled={busy || !name.trim()}>
          create team
        </button>
      </form>
    </section>
  );
}
