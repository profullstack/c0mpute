# Agent herds {#ch-herds}

`$()` sends commands to the network. The herd commands do something different: they start **coding agents on your machine** (Claude Code, Codex, Gemini and the rest moshcode knows), let a script type prompts into them, wait for them and read what they did. A herd member is a terminal session that outlives the script, kept in tmux, which you can attach to at any time with `moshcode attach <name>`.

So a moshscript can conduct agents the way a shell script conducts processes: start several, hand each a task, join on all of them, read the results.

## A herd of two

{{example 11-herd}}

Step by step:

1. `herdStart("claude", { name, cwd })` started two Claude Code sessions in tmux and returned at once.
2. `herdWait(names, { states: ["idle"] })` waited until both were sitting at their prompt. Typing into an engine before it has drawn its prompt loses the keystrokes, so always wait first.
3. `herdPrompt(name, text)` typed a task into each and pressed Enter. It does not wait.
4. A short `sleep` gave both a moment to start working, then `herdWait(names, { states: ["idle", "done"] })` joined on both: it returned when each was back at its prompt (or had exited).
5. `herdRead(name, { lines })` returned the last lines of each screen as a string, and the script picked out each agent's answer (Claude Code marks its replies with `●`).
6. `herdKill(name)` ended each session.

The two agents worked at the same time, each in its own session, and the script read both answers as plain strings.

## The commands

| command | what it does | returns |
|---|---|---|
| `herdStart(engine, { name, cwd, agent })` | starts a session that outlives the script | `{ ok, name }` |
| `herdPrompt(name, text)` | types `text` and Enter into a session | `{ ok, task }` |
| `await herdWait(name, { states, timeout })` | blocks until the session reaches one of `states` | the state reached |
| `await herdWait([names], { states, any, timeout })` | joins on several | with `any`: the first name; otherwise `[{ name, outcome, state }]` |
| `herdRead(name, { lines })` | the last `lines` rows of its screen (default 60) | string |
| `herdList()` | every session | `[{ name, engine, state, cwd, alive }]` |
| `herdKill(name)` | ends a session | `{ ok }` |
| `herdTasks(name)` | every prompt sent to a session, and how each ended | array |
| `herdTask(id)` | one task: its transitions and its output | object or `null` |
| `herd("send-keys", name, ...keys)` | raw keys: `Enter`, `Escape`, `Down`, `C-c`, text | `{ ok, code }` |

States are `working`, `idle`, `blocked` (the engine is asking you something: a permission, a trust prompt), `done` (it exited) and `gone`. The default for `herdWait` is any of `blocked`, `done` or `idle`, which is "it needs attention or it has finished".

## Handling a blocked agent

A script that waits for `idle` can hang on an agent that is asking a question instead. Wait for `blocked` too, read the screen, and decide:

{{example 11-blocked}}

In a dry run `herdWait` reports `idle`, so the script took the `else` branch; in a real run a blocked agent pages you with the last screenful.

Answering on the agent's behalf with `send-keys` is possible but blunt: you are pressing keys on a screen you have parsed. Paging a person with `notify()` or `ask()` is usually the better answer.

## Agent mode

`herdStart(engine, { agent: true })` starts the engine in its autonomous mode, with its own approval prompts bypassed (`--dangerously-skip-permissions` for Claude Code). An agent in that mode will edit files and run commands without asking, in the `cwd` you gave it, with your user's permissions. Use it in a disposable checkout or worktree, never in your home directory.

::: rule
**Fixed in moshcode 0.130.1: agent mode opened the wrong screen**

In 0.130.0, `herdStart("claude", { agent: true })` launched `claude agents`, Claude Code's overview of **all** your background sessions, instead of one autonomous session. A `herdPrompt()` typed into that overview starts a new background job somewhere else or lands in another session you have open. We hit this while writing this chapter. 0.130.1 passes the engine's autonomous flags instead (the same thing `moshcode swarm` already did). On 0.130.0, do not use `agent: true` with claude or codex; start the session plainly as in the example above.
:::

## Herds and the network together

The herd runs on your machine and the network runs commands elsewhere; a script can use both. A common shape: agents write code locally, each in its own worktree; when `herdWait` says they are done, the script packs each worktree into stdin and runs the tests on a clean `node` or `python` container with `net.exec` (Chapter 12's CI recipe is exactly that step); when a check fails, it sends the failing output back to that agent with `herdPrompt`. The tests run on a clean machine, not on one an agent has been editing.

## Bigger herds: swarm

For "one task, several agents, one answer", moshcode has `swarm`: `swarm("port the auth routes to the new API", "--agents", "4")` splits the task, runs a herd, and merges the results. It is a CLI command, so from a script it returns `{ ok, code }` and prints its own progress. Read `moshcode help swarm` before using it on real code.
