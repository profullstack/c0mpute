---
author: Profullstack, Inc.
cover-image: assets/cover.jpg
date: 2026
description: moshscript is JavaScript with a shell's command
  substitution that runs on the c0mpute network and an ai() call that
  asks the network's models. This book covers install, the language,
  \$(cmd) on the network, ai(), pricing, the security model, agent
  herds, a cookbook of real scripts, troubleshooting and a reference.
  Every example was run and shows its real output.
identifier:
- scheme: URI
  text: "https://moshscript.com/book"
lang: en-US
publisher: Profullstack, Inc.
rights: © 2026 Profullstack, Inc. Text licensed CC BY-SA 4.0; example
  code MIT.
subtitle: The definitive guide to the first programming language with a
  built-in distributed AI engine
title: moshscript
---

- [Before you start](#before-you-start)
- [What moshscript is](#ch-intro)
- [Install and your first script](#ch-install)
- [The language: secretly all JavaScript](#ch-language)
- [The command globals](#ch-globals)
- [\$(cmd) on the c0mpute network](#ch-network)
- [Backends, dry runs and quoting](#ch-backends)
- [Exit codes, stderr and errors](#ch-errors)
- [ai(): the network's models](#ch-ai)
- [Pricing and your balance](#ch-pricing)
- [The security model](#ch-security)
- [Agent herds](#ch-herds)
- [Cookbook: real scripts](#ch-cookbook)
- [Troubleshooting](#ch-troubleshooting)
- [Reference](#ch-reference)

# Before you start

## Who this is for

You write shell scripts. Maybe deploy scripts, maybe cron jobs, maybe
the glue that holds a CI pipeline together. You have wanted, more than
once, to hand a slow or risky command to some other machine, run twenty
of them at once, or ask a model what a wall of output means, without
leaving the script you are in.

moshscript is built for that. It is JavaScript with two additions that
matter: `$(cmd)`, which runs a shell command on the c0mpute network and
hands back its output, and `ai()`, which asks the network's models. This
book teaches the whole language, from install to a cookbook of real
scripts, and it is honest about what is finished and what is not.

## How the examples were made

Every example in this book is a file in `books/moshscript/examples/` in
the c0mpute repository. A script (`scripts/run-examples.py`) ran each
one, and the build pulls the code and the recorded output into the
chapters. So the code you read is the code that ran, and the output
under it is what it printed, on these dates:

- **Run on 2026-12-01** with moshcode **0.130.0** (`npm i -g moshcode`)
  against the live c0mpute network. The CI recipe in Chapter 12 ran with
  **0.131.1**, the first version that passes a script's exit code
  through.
- Output is shown as printed, with one exception: moshcode prints a
  banner line before every run (`moshcode, running moshscript`) and a
  closing line after it (`N loop(s), no bugs, only features`). Those two
  lines are left out to save space. Nothing else is edited.
- Lines starting with `⚡` are moshscript narrating a network command:
  what ran, where, how long it took and what it cost.
- The examples ran on a **house account**. c0mpute does not charge its
  own accounts, so every run in this book shows a cost of `$0`. Your
  runs will show the real price: \$0.001 a run plus \$0.0001 a second
  (Chapter 9 has the math). A typical one-second command costs \$0.0011.
- AI answers are whatever the model said that day. Yours will be worded
  differently.

## Experimental, and what that means here

moshscript's network features shipped on 2026-11-30, the day before
these examples were run. Treat them as **experimental**: the surface
described here is what version 0.130.0 does, it is tested, and it works,
but names and defaults may still change. Where something is rough, the
book says so in a box like this one:

<div class="rule">

**Experimental**

Things that work but may change, or limits you should plan around, are
flagged in boxes like this.

</div>

Two facts to keep in mind from the start. First, the c0mpute network
that runs `$(cmd)` jobs today is a small set of exec hosts operated by
c0mpute itself, not thousands of strangers' machines (Chapter 10).
Second, a job gets one CPU and 512 MiB, so the network is for many small
commands, not one big one.

## Dates and versions

Written in December 2026 against moshcode 0.130.0, the c0mpute CLI
0.3.138 and the exec API described in c0mpute DIP 0040. If something
here disagrees with `moshcode help` or
`GET https://c0mpute.com/api/v1/exec/price` on the day you read it,
trust those, and tell us: the source of this book is in the c0mpute
repository and pull requests are welcome.

## Disclosure

This book is published by Profullstack, Inc., which builds moshcode,
moshscript and c0mpute, and earns money when people pay for c0mpute
jobs. The examples are real, and so are the prices, but read the book
knowing who wrote it.

## License

Text and cover © 2026 Profullstack, Inc., licensed CC BY-SA 4.0. The
example scripts are MIT licensed: copy them into your own work.

# What moshscript is

moshscript is a scripting language for people who live in the terminal.
A `.mosh` file reads like a shell script and runs like JavaScript,
because it is JavaScript: every line of valid JavaScript is valid
moshscript. On top of that it adds a small vocabulary of commands and
two things no other scripting language has built in.

1.  **`$(cmd)` runs on the c0mpute network.** It looks like a shell's
    command substitution and behaves like one: it runs `cmd` and gives
    you its standard output as a string. The difference is where `cmd`
    runs. A c0mpute node starts a fresh, locked-down container, runs the
    command in it, and sends the output back. Your laptop never runs it.
2.  **`ai(prompt)` asks the network's models.** One call, a string back.
    No SDK, no client object, no key in your script: it uses the same
    c0mpute account as `$(cmd)`.

That is what "the first programming language with a built-in distributed
AI engine" means in practice. Distributed: the commands run on other
machines, as many at once as you like. AI engine: a model is one
function call away, inside the same script that gathered the data it is
reading.

## A taste

Here is a whole script. Read it once; every piece of it is explained
later in the book.

*`examples/01-taste.mosh`*

``` js
#!/usr/bin/env moshscript
// A taste: one command on the network, three at once, and a model reading the results.
const os = $(. /etc/os-release && echo $PRETTY_NAME)
console.log(`a c0mpute node ran this in ${os}`)

const [py, js, sh] = await Promise.all([
  net.exec("python3 -c 'print(2 ** 64)'", { image: "python" }),
  net.exec("node -p '2n ** 64n'", { image: "node" }),
  net.exec("echo $((2 ** 64))"),
])
const answers = { python: py.stdout.trim(), node: js.stdout.trim(), sh: sh.stdout.trim() }
console.log(answers)

console.log(await ai(`Three runtimes printed these numbers: ${JSON.stringify(answers)}. In one sentence, why is the shell's number different?`))
```

```
$ moshscript 01-taste.mosh
  ⚡ $(. /etc/os-release && echo $PRETTY_NAME) → c0mpute network @AmaKBdpB · 10.9s · $0
a c0mpute node ran this in Alpine Linux v3.20
  ⚡ $(python3 -c 'print(2 ** 64)') → c0mpute network @AmaKBdpB · 2.5s · $0
  ⚡ $(node -p '2n ** 64n') → c0mpute network @AmaKBdpB · 6.2s · $0
  ⚡ $(echo $((2 ** 64))) → c0mpute network @AmaKBdpB · 0.9s · $0
{
  python: '18446744073709551616',
  node: '18446744073709551616n',
  sh: '0'
}
  🧠 ai() → c0mpute: Three runtimes printed these numbers: {"python":"18446744073…
The shell's number is different because it represents a signed integer, while the numbers from Python and Node.js represent unsigned integers, leading to a different interpretation of the maximum value.
```

Four network jobs and one model call. The first line read
`/etc/os-release` on a node. The three in the middle ran as separate
jobs, each in its own image (Python, Node and plain Alpine), and came
back as ordinary JavaScript values: Python and Node printed 2 to the
64th power, and the shell printed 0, because shell arithmetic is 64-bit
and wraps. The last line handed those values to a model and printed its
explanation, which is only half right: the real reason is that the
shell's 64-bit arithmetic wrapped around to 0. Models are fast and often
close; Chapter 8 is about checking what they say. There was no Docker on
this machine, no SSH key, no cloud console and no API client.

## Why it exists

Shell scripts are great at gluing commands together and bad at almost
everything else: data structures, error handling, concurrency, talking
to APIs. JavaScript is good at all of those and clumsy at running
commands. moshscript keeps the shell's best idea, `$(...)`, and puts it
inside a real programming language.

Then it moves the commands off your machine. That buys you three things:

- **Isolation.** A command you do not fully trust (a build, an
  installer, a script from an issue thread) runs in a throwaway
  container with no network, no access to your files and no access to
  your keys.
- **Parallelism.** `net.exec()` returns a promise, so `Promise.all`
  turns twenty commands into twenty jobs.
- **Clean, repeatable environments.** Every run starts from the same
  pinned image. "Works on my machine" becomes "works on a fresh Alpine
  3.20".

And because the model lives in the same language, a script can do the
boring part (gather, filter, count) with commands and hand only the
interesting part to `ai()`.

## Where it comes from

moshscript is part of **moshcode**, a command-line tool that conducts
coding agents (Claude Code, Codex, Gemini and others) and a set of
workflow CLIs. moshcode started with a toy loop language for its pit
(its interactive prompt). Product requirement 0004 in the moshcode
repository (`prd/0004-moshscript-run-programmable-moshcode.md`) turned
that toy into a real language with one rule: **"secretly all JS is
legal."** The simple surface stays simple, and anything JavaScript can
do, a `.mosh` file can do.

The network half came later. c0mpute DIP 0040 ("exec on the c0mpute
network") defined one paid primitive: run one shell command on a c0mpute
node and return its output. moshcode 0.130.0 wired `$(cmd)` to it, and
pointed `ai()` at c0mpute's own models.

## What you need

- **Node.js 20 or newer**, because moshscript runs on Node.
- **moshcode**, which installs the `moshscript` command (Chapter 2).
- **A c0mpute account** with a little balance, for `$(cmd)` on the
  network and for `ai()`. Without one you can still run everything with
  `--local`, which runs commands on your own machine for free.

## How this book is organized

Chapters 2 to 4 get you running and cover the language itself: install,
the "it is all JavaScript" model, and the built-in commands. Chapters 5
to 7 are about the network: `$(cmd)` and `net.exec`, backends and dry
runs, and what happens when commands fail. Chapter 8 is `ai()`. Chapters
9 and 10 are money and safety: what it costs and what the sandbox does
and does not protect. Chapter 11 is agent herds, where moshscript drives
coding agents on your machine. Chapter 12 is a cookbook of complete
scripts. Chapters 13 and 14 are troubleshooting and a reference you can
keep open while you work.

If you only read one chapter, read Chapter 5.

# Install and your first script

## Install moshcode

moshscript ships inside moshcode. Install it either way:

``` sh
npm i -g moshcode                                  # needs Node.js 20+
# or the one-line installer (installs Node through mise if you have none)
curl -fsSL https://moshcoding.com/install.sh | sh
```

Both put two commands on your `PATH`: `moshcode` and `moshscript`.
`moshscript file.mosh` is exactly `moshcode run file.mosh`; the second
name exists so a script can start with a shebang line.

The installer fetches the latest GitHub release of `moshcoder/moshcode`
into `~/.moshcode/pkg` and drops a wrapper in `~/.local/bin`. It also
takes `update` and `remove`:

``` sh
curl -fsSL https://moshcoding.com/install.sh | sh -s -- update
curl -fsSL https://moshcoding.com/install.sh | sh -s -- remove
```

The examples in this book need moshcode **0.130.0 or newer**, the first
version where `$(cmd)` runs on the network. Check with
`moshcode --version`.

## Sign in to c0mpute

`$(cmd)` on the network and `ai()` are paid from a c0mpute balance, so
they need a c0mpute account and a key on this machine. Any of these
works, and moshscript looks for the key in this order:

1.  The environment variable `C0MPUTE_CHAT_KEY` (a `c0k_...` key). Best
    for CI.
2.  `~/.moshcode/c0mpute.json`, written by `/login` inside the moshcode
    pit.
3.  `~/.c0mpute/chat.json`, written by `c0mpute login` from the c0mpute
    CLI (`curl -fsSL https://c0mpute.com/install.sh | sh`).

``` sh
c0mpute login          # opens c0mpute.com in a browser, saves the key
```

Then add balance at c0mpute.com. A dollar is roughly 900 one-second
commands, so a few dollars goes a long way while you learn.

<div class="tip">

**Two different accounts**

`moshcode login` signs in to **app.moshcode.sh**, which `notify()`,
`ask()` and settings sync use. `c0mpute login` signs in to
**c0mpute.com**, which `$(cmd)` and `ai()` use. You need the second one
for this book; the first only for Chapter 4's human-in-the-loop verbs.

</div>

No account yet? Every script in Chapters 2 to 7 also runs with
`--local`, which runs the commands on your own machine for free. You
lose the isolation and the parallel hosts, not the language.

## Your first script

Save this as `hello.mosh`:

*`examples/02-hello.mosh`*

``` js
#!/usr/bin/env moshscript
// hello.mosh: your first moshscript. $(...) runs on a c0mpute node.
const where = $(uname -sm)
say(`hello from ${where}`)
```

Make it executable and run it like any shell script:

```
$ chmod +x 02-hello.mosh && ./02-hello.mosh
  ⚡ $(uname -sm) → c0mpute network @AmaKBdpB · 2.0s · $0
  💬 hello from Linux x86_64
```

Two lines came back. The first is moshscript narrating the network
command: `$(uname -sm)` ran on the c0mpute network, on the node whose id
ends in `AmaKBdpB`, took 2.0 seconds end to end and cost `$0` (house
account, see "Before you start"; yours would show `$0.0011` or
`$0.0012`). The second is your `say()`.

The shebang line `#!/usr/bin/env moshscript` is why `./hello.mosh`
works. Without it, run the file with `moshscript hello.mosh` or
`moshcode run hello.mosh`; all three are the same.

## The same script, without the network

*`examples/02-hello-local.mosh`*

``` js
// The same script, but every $(...) runs on this machine (free, no account).
const where = $(uname -sm)
say(`hello from ${where}`)
```

```
$ moshscript --local 02-hello-local.mosh
  ⚡ $(uname -sm) → local · 0.0s
  💬 hello from Linux x86_64
```

`--local` ran `uname -sm` here, through `sh -c`, in no time and for
free. Same script, same output shape, different machine. This is how you
develop a script before spending anything, and how you run moshscript
where there is no c0mpute account at all.

## Where things live

| path | what |
|----|----|
| `~/.moshcode/` | moshcode's own state: credentials, aliases, herd sessions |
| `~/.moshcode/c0mpute.json` | the c0mpute key saved by `/login` in the pit |
| `~/.c0mpute/chat.json` | the c0mpute key saved by `c0mpute login` |
| `moshcode commands` | prints every built-in command with a one-line summary |
| `moshcode help run` | the runner's flags (all of them are in Chapter 14) |

## Updating

``` sh
npm i -g moshcode@latest      # if you installed with npm
moshcode upgrade              # if you used the installer
```

moshcode moves quickly. When an example here behaves differently on a
newer version, `moshcode help run` and the README section "moshscript"
in github.com/moshcoder/moshcode are the source of truth.

# The language: secretly all JavaScript

moshscript has almost no grammar of its own. A `.mosh` file is run as
the body of a JavaScript `async` function, so `const`, `let`, classes,
closures, destructuring, template strings, `try`/`catch`, `for...of`,
`await` and everything else in modern JavaScript work as they do in
Node. On top of that, the runtime injects a vocabulary of commands as
globals, rewrites `$(...)` into a function call, and adds three special
names: `alive`, `argv` and `env`.

## How a file runs

This is what `moshscript file.mosh` does, from `src/runtime.mjs` in
moshcode:

1.  Read the file and strip a leading `#!...` shebang line.
2.  Rewrite every `$(...)` in code position into a call to the `$`
    function (strings, comments and regular expressions are left alone;
    Chapter 6 has the rules).
3.  Wrap the source in `with (scope) { ... }` inside an `AsyncFunction`,
    where `scope` is a proxy that answers only for the moshscript
    vocabulary and the specials. Everything else (your variables,
    `console`, `Math`, `process`, `JSON`) resolves the normal way.
4.  Run it, then wait for any fire-and-forget commands (an un-awaited
    `notify()`) to finish delivering before the process exits.

Because the body is an `async` function, **top-level `await` just
works**, which is what makes `await ai(...)` and
`await Promise.all(...)` read naturally.

## It really is JavaScript

*`examples/03-plain-js.mosh`*

``` js
// Nothing here is special syntax: a .mosh file is JavaScript.
class Counter {
  #n = 0
  add(k = 1) { this.#n += k; return this }
  get value() { return this.#n }
}
const c = new Counter().add().add(41)
const words = argv.map((w) => w.toUpperCase())
const { readFileSync } = await import("node:fs")
const lines = readFileSync("data/servers.txt", "utf8").trim().split("\n")
console.log({ answer: c.value, words, servers: lines.length, node: process.version.split(".")[0] })
```

```
$ moshscript 03-plain-js.mosh alpha beta
{ answer: 42, words: [ 'ALPHA', 'BETA' ], servers: 3, node: 'v24' }
```

A class with a private field, an arrow function, and a dynamic import of
a Node built-in. Static `import` statements are not allowed (the file is
a function body, not a module), so use `await import("node:fs")`
instead. That gives you all of Node's standard library: files, child
processes, HTTP, crypto, streams.

`argv` holds the arguments after the file name (`alpha beta` here), and
the script read `data/servers.txt` relative to the directory you ran it
from.

## argv and env

*`examples/03-env.mosh`*

``` js
// env is the process environment; argv is what came after the file name.
const greeting = env.GREETING ?? "hello"
const verbose = argv.includes("--verbose")
say(greeting, "from", env.USER ? "a named user" : "nobody", verbose ? "(verbose)" : "")
```

```
$ GREETING=hola moshscript 03-env.mosh --verbose
  💬 hola from a named user (verbose)
```

`env` is `process.env`. Use it for anything you would put in an
environment variable in a shell script: regions, feature flags, the name
of a target. `argv` is an array of strings. moshscript stops reading its
own flags at the file name, so `--verbose` after the file goes to the
script; put `--` before an argument that looks like one of the runner's
own flags (`moshscript deploy.mosh -- --max 5`).

## The loop: alive, --max and stop()

moshscript's original toy language was one loop, and it still works
unchanged:

``` js
while (alive) { code(); mosh(); notify(); repeat(); } // no bugs, only features
```

`alive` is a getter. Each time the loop reads it, it counts one
iteration against the `--max` budget (default **3**). When the budget is
spent, `alive` turns false and the loop ends on its own, with a note.
`stop()` (or `alive = false`) ends it early.

*`examples/03-alive.mosh`*

``` js
// `alive` is true until the loop has run --max times (default 3), or stop() is called.
let n = 0
while (alive) {
  n++
  say(`iteration ${n}`)
  if (n === 5) stop()
  sleep(200)
}
say(`done after ${n}`)
```

```
$ moshscript --max 3 03-alive.mosh
  💬 iteration 1
  💬 iteration 2
  💬 iteration 3
     ⏹  hit --max 3 — stopping the pit (pass --max to go longer)
  💬 done after 3
```

The script asked to stop at 5, but `--max 3` ended it first. That is the
point of the budget: an unattended `while (alive)` loop cannot run
forever by accident. Plain `for` and `while (true)` loops are not
counted; only reads of `alive` are.

## Composing scripts with run()

`run(file, ...args)` runs another `.mosh` file as its own `moshcode run`
process, waits for it, and returns `{ ok, code }`.

*`examples/03-include.mosh`*

``` js
// run(file) runs another .mosh file as its own process, start to finish, then returns { ok, code }.
const r = run("02-hello-local.mosh", "--local")
say(`the included script exited ${r.code}`)
```

```
$ moshscript 03-include.mosh
  ▶ moshcode run 02-hello-local.mosh --local

  ⚡ $(uname -sm) → local · 0.0s
  💬 hello from Linux x86_64

  💬 the included script exited 0
```

It is an include in the shell sense, not a module import: the two
scripts share no variables. To share code between scripts, put it in a
normal JavaScript module and `await import("./lib.mjs")` it.

## What is not JavaScript

Only four things in a `.mosh` file mean something JavaScript would not:

| syntax | meaning |
|----|----|
| `#!/usr/bin/env moshscript` | first line only; stripped before the file runs |
| `$(cmd)` | runs `cmd` (on the network by default) and returns its stdout; Chapter 5 |
| `` $`cmd ${v}` `` | the same, with every `${v}` shell-quoted; Chapter 5 |
| bare command names | `say`, `shell`, `ai`, `herdStart` and the rest, resolved from the vocabulary; Chapter 4 |

Two consequences of the `with` scope are worth knowing. You cannot
assign to a vocabulary name (`say = 1` is ignored), and a local variable
with the same name as a command shadows it inside its block. Name your
helpers `log` or `print` rather than `say` if you want to keep `say()`.

## Where the vocabulary comes from

The commands are a registry (`src/registry.mjs`): plain objects with a
`name`, a `summary` and a `run(ctx, ...args)`. `moshcode commands` lists
them, and `moshcode commands --json` prints them as data. A host program
can add its own:

``` js
import { moshVocabulary } from "moshcode/src/commands.mjs"
import { runScript } from "moshcode/src/runtime.mjs"

const commands = moshVocabulary()
commands.register({ name: "deploy", summary: "ship it", run: (ctx, env) => ctx.out(`shipping to ${env}`) })
await runScript('deploy("staging")', { commands })
```

```
$ node embed.mjs
shipping to staging
```

That is the whole language. The next chapter is the vocabulary.

# The command globals

moshscript's vocabulary has 97 commands in 0.130.0. You will use a dozen
of them often. This chapter covers those, groups the rest, and shows the
two conventions every command follows. Chapter 14 lists all of them.

## Two kinds of command

**Local commands** run inside the moshscript process: `say`, `sleep`,
`shell`, `stop`, `notify`, `ask`, the account commands, the herd
commands and the network and AI functions. They can return real values:
strings, arrays, objects.

**CLI commands** are the moshcode command line, scripted.
`install("claude")` runs `moshcode install claude`; `gh("pr", "list")`
runs `moshcode gh pr list`. Each one blocks until the command exits,
hands the terminal to it while it runs, and returns `{ ok, code }`.
There is one implementation of every capability (the CLI) and moshscript
is a second caller of it, which is why adding a CLI command to
moshscript is a one-line change in `src/commands.mjs`.

## Convention 1: failures are values

A command that runs something and fails does not throw. It returns
`{ ok: false, code }`, the same way a shell gives you `$?`:

*`examples/04-globals.mosh`*

``` js
// A few local verbs. shell() runs on THIS machine, in your $SHELL, and returns { ok, code }.
say("say() prints one line")
const r = shell("printf 'shell() ran here, in %s\\n' \"$(basename $SHELL)\"")
say(`shell() returned ok=${r.ok} code=${r.code}`)
const bad = shell("false")
say(`a failing shell() does not throw: ok=${bad.ok} code=${bad.code}`)
sleep(100)
```

```
$ moshscript 04-globals.mosh
  💬 say() prints one line
  ▶ shell: printf 'shell() ran here, in %s\n' "$(basename $SHELL)"
shell() ran here, in zsh
  💬 shell() returned ok=true code=0
  ▶ shell: false
  ✗ shell() exited 1
  💬 a failing shell() does not throw: ok=false code=1
```

`shell(cmd)` runs `cmd` **on this machine**, in your `$SHELL`, with your
rc file loaded so your aliases work. It inherits the terminal, so its
output goes straight to the screen and is not returned. That is the
difference from `$(cmd)`, which captures output and, by default, runs on
the network. Use `shell()` for things that must happen here (git, your
editor, a local build) and `$()` for things you want back as a string.

Only real breakage throws: a missing binary, a bad argument, a refused
network request. Chapter 7 is about telling those apart.

## Convention 2: --dry-run narrates, and runs nothing

Every command honors `--dry-run`. It prints what it would do and returns
a harmless value of the same shape
(`{ ok: true, code: 0, dryRun: true }` for CLI commands, `""` for `$()`
and `ai()`, `null` for `ask()`), so the rest of the script follows the
same path it would in a real run.

*`examples/04-dry-verbs.mosh`*

``` js
// CLI verbs are `moshcode <verb> ...args`. --dry-run narrates them and runs nothing.
install("claude")
mcp("install", "https://mcp.sentry.dev/mcp")
notify("deploy finished")
const reply = await ask("ship it?")
c0mpute("exec", "--", "uname", "-m")
say(`ask() returns null in a dry run: ${reply}`)
```

```
$ moshscript --dry-run 04-dry-verbs.mosh
  ▶ install(claude) → would run: moshcode install claude
  ▶ mcp(install, https://mcp.sentry.dev/mcp) → would run: moshcode mcp install https://mcp.sentry.dev/mcp
  🔔 notify()  → deploy finished
  🙋 ask()     → ship it?
     (dry run — would block here for a human reply)
  ▶ c0mpute(exec, --, uname, -m) → would run: moshcode c0mpute exec -- uname -m
  💬 ask() returns null in a dry run: null
```

Nothing was installed, nobody was paged, and the script still ran to the
end. This makes `--dry-run` the first thing to run on any script you did
not write.

## The everyday commands

| command | what it does | returns |
|----|----|----|
| `say(...parts)` | prints one line, prefixed `💬` | nothing |
| `shell(cmd)` | runs `cmd` here in `$SHELL`, output to the terminal | `{ ok, code, signal }` |
| `sleep(ms)` | blocks for `ms` milliseconds | nothing |
| `stop()` | ends an `alive` loop | nothing |
| `run(file, ...args)` | runs another `.mosh` file | `{ ok, code }` |
| `$(cmd)`, `` $`...` `` | runs `cmd` on the network (Chapter 5) | stdout string |
| `net.exec(cmd, opts)` | the same, as a promise of the full result | `Promise<result>` |
| `ai(prompt, opts)` | asks a model (Chapter 8) | `Promise<string>` |

## People in the loop: notify() and ask()

`notify(message)` pings you through app.moshcode.sh (email, SMS, Slack,
Telegram or push, whatever you configured there) and returns
`{ id, url }` without waiting. `await ask(prompt)` sends the same ping
and then **blocks** until someone opens the link, reads the context and
types an answer, which comes back as a string (or `null` on timeout).
Both need `moshcode login`.

*`examples/04-ask.mosh`*

``` js
// ask() blocks until a person answers at app.moshcode.sh. In a dry run it returns null.
const plan = await ask("staging is green. ship to prod? reply with a time or 'no'")
if (plan && plan !== "no") say(`shipping at ${plan}`)
else say(`not shipping (answer: ${plan})`)
```

```
$ moshscript --dry-run 04-ask.mosh
  🙋 ask()     → staging is green. ship to prod? reply with a time or 'no'
     (dry run — would block here for a human reply)
  💬 not shipping (answer: null)
```

This is how an unattended script asks a person before it does something
it cannot undo. The dry runs show both without paging anyone.

## Accounts

| command | what it does |
|----|----|
| `await whoami()` | `{ status, verified, user: { email, credits } }` for app.moshcode.sh; never throws |
| `await requireLogin()` | logs in if needed and **throws** if it cannot: put it first in scripts that need an account |
| `await login({ device, browser, force })` | idempotent sign-in |
| `logout()` | forgets this machine's credentials |

These are the moshcode account. The c0mpute key that `$(cmd)` uses is
separate (Chapter 2).

## Reading tools as values

Some moshcode commands print tables for people. Their `*Read()` twins
return the data:

*`examples/04-read.mosh`*

``` js
// The *Read() commands return data instead of printing tables.
const items = await newsRead({ limit: 3 })
for (const i of items) console.log(`- ${new URL(i.link).hostname}: ${i.title.slice(0, 60)}`)
const btc = await cryptoRead("quote", "BTC/USD")
console.log(btc ? `BTC/USD keys: ${Object.keys(btc).slice(0, 6).join(", ")}` : "no quote (null)")
```

```
$ moshscript 04-read.mosh
  📰 newsRead() → reading 5 feed(s)…
- www.sciencealert.com: Five Different Psychiatric Disorders Share One Hidden Brain 
- www.popsci.com: ‘Bizarre’ spider named after legendary Japanese ghost
- www.popsci.com: Don’t put glitter in ‘reindeer food’
  🪙 cryptoRead(quote BTC/USD)
BTC/USD keys: quotes, feed, fetchedAt, disclaimer
```

A failed lookup returns `null` or `[]` instead of throwing, so one bad
symbol does not end a briefing script.

## Aliases

The pit's shortcuts are readable and writable from a script:
`alias("gs", "git status --short")` defines one,
`runAlias("gs", "--branch")` runs it with arguments appended, `alias()`
lists them, `unalias("gs")` removes one. A leading `/` in an alias line
means a moshcode command.

## The CLI passthroughs

Every one of these is `moshcode <name> ...args`, returns `{ ok, code }`,
and is listed with its summary by `moshcode commands`:

- **Engines and agents:** `agents`, `start`, `install`, `upgrade`,
  `engines`, `handoff`, `swarm`, `herd`, `ps`, `cost`
- **Extending engines:** `mcp`, `skill`, `plugin`, `prd`
- **Workflow CLIs:** `gh`, `railway`, `supabase`, `doppler`, `doctl`,
  `gradient`, `turso`, `tailscale`, `coral`, `alpaca`, `mcpjam`,
  `noodle`, `spinifex`, `alchemy`, `elevenlabs`, `ugig`, `coinpay`,
  `c0upons`, `bo`, `secrets`, `trade`
- **Research:** `stocks`, `crypto`, `advisor`, `news`, `rss`
- **Business:** `timer`, `client`, `team`, `rate`, `billing`, `payments`
- **Hosting:** `dns`, `doh`, `site`, `serve`, `template`, `fleet`, `ssh`
- **Settings:** `save`, `load`, `pwd`

<div class="rule">

**Known issue in 0.130.0: c0mpute(...)**

The README lists `c0mpute(args...)` as a way to drive the c0mpute CLI.
It does not: `moshcode c0mpute` is the c0mpute **AI engine**, so
`c0mpute("exec", ...)` fails with "c0mpute is an API-only engine". Use
`shell("c0mpute exec -- uname -m")` for the CLI, or better, `$(...)` and
`net.exec()`, which call the same exec API directly. Chapter 13 shows
the error and the fix running.

</div>

## The SSH and herd families

Two families of local commands return values for remote and parallel
work:

- **SSH workspaces:** `sshOpen(name)`,
  `sshExec(name, argv, { cwd, stdin })` (returns
  `{ ok, code, stdout, stderr }`), `sshPut`, `sshGet`, `sshClose`, and
  `sshShellSend`/`sshShellRead`/`sshShellKill` for long-running remote
  shells. Targets are the named hosts in `moshcode ssh`.
- **The herd:** `herdStart`, `herdPrompt`, `herdWait`, `herdRead`,
  `herdList`, `herdKill`, `herdTasks`, `herdTask`. Chapter 11.

SSH runs commands on machines you already own; `$(cmd)` runs them on the
c0mpute network. A script can use both.

# \$(cmd) on the c0mpute network

This is the chapter the rest of the book leans on. In a shell, `$(cmd)`
runs `cmd` and substitutes its output. In moshscript it does the same
thing, except that `cmd` runs on a c0mpute node, in a fresh container,
and the output travels back over HTTPS.

## What happens when you write \$(uname -sm)

1.  Before your script runs, moshscript rewrites `$(uname -sm)` into the
    call `$("uname -sm")`.
2.  When the line runs, moshscript sends
    `POST https://c0mpute.com/api/v1/exec` with
    `{ cmd: "uname -sm", image: "alpine", max_usd: 0.01, network: false, wait: true }`
    and your c0mpute key.
3.  c0mpute.com checks that your balance covers the cap, queues the job
    and hands it to an exec host on its next poll.
4.  The host runs `docker create` with your command as the single
    argument after `sh -c` (never through a shell on the host), starts
    it, collects stdout and stderr separately, and reports back.
5.  c0mpute.com charges the run, then releases the output. If a job is
    not done within about 50 seconds the API answers `202` with a job
    id, and moshscript polls `GET /api/v1/exec/<id>` until it is.
6.  `$()` returns stdout with trailing newlines removed, exactly like a
    shell, and puts everything else on `$.last`.

The call blocks: the line does not finish until the command has. That is
why `$()` needs no `await` and works anywhere an expression does,
including inside a plain function. (Under the hood a small child process
makes the HTTP call, so the main script can block without freezing
Node's event loop for good.)

## The basics

*`examples/05-network.mosh`*

``` js
#!/usr/bin/env moshscript
// $(cmd) runs cmd on a c0mpute node and returns its stdout, trailing newlines removed.
const kernel = $(uname -sr)
const cpus = $(nproc)
const mem = $(free -m | awk '/Mem:/ {print $2}')
console.log(`node: ${kernel}, ${cpus} cpu, ${mem} MiB`)

// Everything about the last run is on $.last.
const { code, ok, duration_ms, cost_usd, backend, host } = $.last
console.log({ code, ok, duration_ms, cost_usd, backend, host: host.slice(-8) })
```

```
$ moshscript 05-network.mosh
  ⚡ $(uname -sr) → c0mpute network @AmaKBdpB · 2.2s · $0
  ⚡ $(nproc) → c0mpute network @AmaKBdpB · 1.7s · $0
  ⚡ $(free -m | awk '/Mem:/ {print $2}') → c0mpute network @AmaKBdpB · 2.2s · $0
node: Linux 7.0.0-43-generic, 16 cpu, 32088 MiB
{
  code: 0,
  ok: true,
  duration_ms: 2185,
  cost_usd: 0,
  backend: 'network',
  host: 'AmaKBdpB'
}
```

Three commands, three round trips, three narration lines. Each `⚡` line
tells you the command, the backend (`c0mpute network`), the last eight
characters of the host's peer id, the wall time and the cost.

`$.last` is the full result of the most recent run:

| field | meaning |
|----|----|
| `stdout`, `stderr` | the command's output, as strings |
| `code` | exit code (`137` when it was killed at its timeout) |
| `ok` | `true` when the job finished and `code` is 0 |
| `duration_ms` | how long the container ran |
| `timed_out` | the deadline killed it |
| `stdout_truncated`, `stderr_truncated` | output past 1 MiB (stdout) or 256 KiB (stderr) was dropped |
| `cost_usd`, `balance_usd` | what this run cost, and your balance after it |
| `id`, `host`, `image` | the job id, the host's peer id, the pinned image it ran in |
| `backend` | `network`, `local` or `p2p` |

<div class="rule">

**nproc and free tell you about the host, not your job**

The output above says 16 CPUs and 32 GB. Your job does not get those.
The container is limited to **1 CPU and 512 MiB** by cgroups, and
`nproc` and `free` in Alpine report the host's hardware. Read
`/sys/fs/cgroup/cpu.max` and `memory.max` for the real limits (Chapter
10 does).

</div>

## Putting values into commands: the \$ template

Never build a command by pasting a value into a string. Use the tagged
template form, `` $`...` ``, which shell-quotes every `${value}`:

*`examples/05-template.mosh`*

``` js
// $`...` is the safe way to put values into a command: each ${value} is shell-quoted.
const name = "Robert'); rm -rf / #"
console.log($`printf 'hello, %s\n' ${name}`)

// An array becomes several quoted words.
const files = ["a b.txt", "c.txt"]
console.log($`printf '[%s]\n' ${files}`)

// $.quote shows the quoting it applies.
console.log($.quote(name))
```

```
$ moshscript 05-template.mosh
  ⚡ $(printf 'hello, %s ' 'Robert'\''); rm -rf / #') → c0mpute network @AmaKBdpB · 0.9s · $0
hello, Robert'); rm -rf / #
  ⚡ $(printf '[%s] ' 'a b.txt' c.txt) → c0mpute network @AmaKBdpB · 1.5s · $0
[a b.txt]
[c.txt]
'Robert'\''); rm -rf / #'
```

The hostile name went through as one harmless argument to `printf`. An
array becomes several words, each quoted. `$.quote(value)` returns the
quoted form when you need to build a command string yourself (for
`net.exec`, say).

This is the single most important habit in moshscript. Inside `$(...)`
everything is literal shell text and nothing is interpolated, so there
is nothing to inject; with `` $`...` `` values are always data. The
dangerous form is a plain JavaScript template string handed to
`net.exec`:

``` js
net.exec(`grep ${userInput} file`)          // wrong: userInput is shell code now
net.exec(`grep ${$.quote(userInput)} file`) // right
```

## The full result, blocking: \$.run

`$.run(cmd, opts)` is `$()` that returns the whole result object instead
of just stdout, and takes options for that one call. It is the form to
use when you need the exit code and the output together. Chapter 7 uses
it throughout.

## Many at once: net.exec and Promise.all

`net.exec(cmd, opts)` returns a promise of the same result object. Start
several and wait for all of them:

*`examples/05-fanout.mosh`*

``` js
// net.exec returns a promise, so many commands can run at the same time.
const words = ["mosh", "pit", "riot", "herd", "node", "c0mpute"]
const t0 = Date.now()
const results = await Promise.all(
  words.map((w) => net.exec(`printf %s ${$.quote(w)} | sha256sum | cut -c1-12`)),
)
words.forEach((w, i) => console.log(w.padEnd(8), results[i].stdout.trim()))
console.log(`${words.length} runs in ${((Date.now() - t0) / 1000).toFixed(1)}s wall`)
```

```
$ moshscript 05-fanout.mosh
  ⚡ $(printf %s mosh | sha256sum | cut -c1-12) → c0mpute network @AmaKBdpB · 1.4s · $0
  ⚡ $(printf %s pit | sha256sum | cut -c1-12) → c0mpute network @AmaKBdpB · 1.3s · $0
  ⚡ $(printf %s riot | sha256sum | cut -c1-12) → c0mpute network @AmaKBdpB · 1.1s · $0
  ⚡ $(printf %s herd | sha256sum | cut -c1-12) → c0mpute network @AmaKBdpB · 1.5s · $0
  ⚡ $(printf %s node | sha256sum | cut -c1-12) → c0mpute network @AmaKBdpB · 1.5s · $0
  ⚡ $(printf %s c0mpute | sha256sum | cut -c1-12) → c0mpute network @AmaKBdpB · 1.4s · $0
mosh     67078e8f78a5
pit      d2d165dff04b
riot     fccda8faefeb
herd     5527e537a277
node     545ea5384610
c0mpute  69f1c48cb425
6 runs in 14.3s wall
```

Six jobs, each in its own container. Notice the timing, though: six runs
of about 1.4 seconds took 14 seconds of wall time, not 1.4.

<div class="rule">

**Parallelism is limited by the exec hosts online today**

On 2026-12-01 the network had **one** exec host online (`hosts_online`
in `GET /api/v1/exec/price`), and a host runs two jobs at a time by
default. Fan-out works and is correct, but it is not yet faster than the
sum of its parts for more than a couple of jobs. Every job also pays a
round trip and a container start (roughly a second). Design for this:
batch small work into one command, and fan out when each piece is big
enough to be worth a container.

</div>

## Images

Every job runs in one of four digest-pinned images. Pick one per call
with `{ image }`, or for the whole script with `$.config`:

*`examples/05-images.mosh`*

``` js
// Four pinned images. Pick one per call with { image }.
const runs = await Promise.all([
  net.exec("cat /etc/alpine-release", { image: "alpine" }),
  net.exec("python3 -c 'import sys; print(sys.version.split()[0])'", { image: "python" }),
  net.exec("node -p process.version", { image: "node" }),
  net.exec("cat /etc/debian_version", { image: "debian" }),
])
for (const r of runs) console.log(r.image.split("@")[0].padEnd(20), r.stdout.trim())
```

```
$ moshscript 05-images.mosh
  ⚡ $(cat /etc/alpine-release) → c0mpute network @AmaKBdpB · 2.0s · $0
  ⚡ $(python3 -c 'import sys; print(sys.version.split()[0])') → c0mpute network @AmaKBdpB · 1.0s · $0
  ⚡ $(cat /etc/debian_version) → c0mpute network @AmaKBdpB · 1.6s · $0
  ⚡ $(node -p process.version) → c0mpute network @AmaKBdpB · 3.9s · $0
alpine               3.20.10
python               3.12.16
node                 v22.23.5
debian               12.15
```

| name | image | what it adds |
|----|----|----|
| `alpine` (default) | `alpine:3.20` | busybox userland, `wget`, `sh` |
| `python` | `python:3.12-alpine` | Python 3.12 and its standard library |
| `node` | `node:22-alpine` | Node.js 22 |
| `debian` | `debian:bookworm-slim` | glibc and GNU coreutils |

The images are fixed: you cannot name your own, and there is no Docker
Hub pull. You can install packages inside a job (`apk add` on Alpine,
`pip install` on Python) only when the job has network access, and they
are gone when it ends. Chapter 12 has a table of which tools each image
has.

## stdin and env

A job can take standard input (up to 1 MiB) and environment variables
(up to 32). Both travel in the request body, never inside the command
text:

*`examples/05-stdin-env.mosh`*

``` js
// stdin and env travel with the job. Neither is pasted into the command text.
const csv = "name,score\nada,92\nlinus,87\ngrace,99\n"
const r = await net.exec("sort -t, -k2 -nr | head -n 2", { stdin: csv.split("\n").slice(1).join("\n") })
console.log(r.stdout.trim())

const g = await net.exec('echo "token is ${#API_TOKEN} chars, region $REGION"', {
  env: { API_TOKEN: "not-a-real-token", REGION: "eu" },
})
console.log(g.stdout.trim())
```

```
$ moshscript 05-stdin-env.mosh
  ⚡ $(sort -t, -k2 -nr | head -n 2) → c0mpute network @AmaKBdpB · 1.2s · $0
grace,99
ada,92
  ⚡ $(echo "token is ${#API_TOKEN} chars, region $REGION") → c0mpute network @AmaKBdpB · 1.4s · $0
token is 16 chars, region eu
```

Use `stdin` to feed a command your local data: a file, a log, a CSV. Use
`env` for anything that should not appear in the command line, like a
token. Chapter 10 explains why that matters.

## Network access

A job has **no network** unless you ask:

*`examples/05-network-on.mosh`*

``` js
// The container has no network unless you ask for it.
const off = await net.exec("wget -q -T 5 -O- https://example.com >/dev/null && echo reachable || echo offline")
const on = await net.exec("wget -q -T 5 -O- https://example.com | grep -o '<title>[^<]*'", { network: true })
console.log("default:        ", off.stdout.trim())
console.log("network: true:  ", on.stdout.trim())
```

```
$ moshscript 05-network-on.mosh
  ⚡ $(wget -q -T 5 -O- https://example.com >/dev/null && echo r...) → c0mpute network @AmaKBdpB · 6.0s · $0
  ⚡ $(wget -q -T 5 -O- https://example.com | grep -o '<title>[^...) → c0mpute network @AmaKBdpB · 4.8s · $0
default:         offline
network: true:   <title>Example Domain
```

With `network: true` the job is sent only to a host that has c0mpute's
apps egress guard in place (DIP 0038), and it gets that host's apps
network bridge instead of `--network none`. Use it for fetching,
scraping and installing packages. Leave it off for everything else: a
command that cannot reach the internet cannot leak your data to it.

## Defaults for a whole script: \$.config

*`examples/05-config.mosh`*

``` js
// $.config sets defaults for the rest of the script. Per-call options still win.
$.config({ image: "python", maxUsd: 0.02 })
console.log($(python3 -c 'print(sum(range(10**6)))'))
console.log($.last.image.split("@")[0])
const r = await net.exec("cat /etc/debian_version", { image: "debian" })
console.log(r.image.split("@")[0], r.stdout.trim())
```

```
$ moshscript 05-config.mosh
  ⚡ $(python3 -c 'print(sum(range(10**6)))') → c0mpute network @AmaKBdpB · 1.7s · $0
499999500000
python
  ⚡ $(cat /etc/debian_version) → c0mpute network @AmaKBdpB · 1.0s · $0
debian 12.15
```

`$.config({ backend, maxUsd, image, timeout, network })` sets defaults
for every later `$()` and `net.exec` in the script. Options on a single
call override them. A bad `backend` or `maxUsd` fails right at the
`$.config` line. An image name is checked by the network, so a typo
there fails at the first command that uses it (with nothing charged).

## Limits, all in one place

| limit | value |
|----|----|
| CPU, memory | 1 CPU, 512 MiB (no extra swap) |
| disk | read-only root; `/work` 256 MiB and `/tmp` 64 MiB, both tmpfs |
| processes | 256 |
| command text | 64 KiB |
| stdin | 1 MiB |
| stdout / stderr kept | first 1 MiB / first 256 KiB |
| env | 32 variables, 4 KiB each |
| timeout | 1 to 600 seconds, default 60, and never more than the spend cap allows |
| network | off unless `network: true` |
| output encoding | UTF-8 text (binary output is not supported) |

The next chapter covers where else `$()` can run (your machine, the p2p
auction), how to see what a script would do before it spends anything,
and the exact rules for what moshscript rewrites.

# Backends, dry runs and quoting

## Four places a command can run

`$()` and `net.exec` send each command to a **backend**. Pick one for
the whole run with a flag or `MOSH_EXEC`, for the rest of a script with
`$.config({ backend })`, or for one call with `{ backend }`:

| backend | flag | where `cmd` runs | cost |
|----|----|----|----|
| `network` (default) | `--exec network` | a c0mpute exec host, through `POST c0mpute.com/api/v1/exec` | \$0.001 + \$0.0001/s |
| `local` | `--local` or `--exec local` | here, with `sh -c` | free |
| `auto` | `--exec auto` | the network when you are signed in and it answers; otherwise here | either |
| `p2p` | `--exec p2p` | the c0mpute peer-to-peer auction, through your local `c0mpute run` (DIP 0033) | the auction price |

*`examples/06-local.mosh`*

``` js
// --local runs every $(...) here with sh -c. --exec auto uses the network when it can.
const where = $(uname -n)
console.log(`ran on ${$.last.backend}${$.last.host ? " " + $.last.host.slice(-8) : ""}, cost $${$.last.cost_usd}`)
```

```
$ moshscript --local 06-local.mosh
  ⚡ $(uname -n) → local · 0.0s
ran on local, cost $0

$ moshscript --exec auto 06-local.mosh
  ⚡ $(uname -n) → c0mpute network @AmaKBdpB · 1.3s · $0
ran on network AmaKBdpB, cost $0
```

With `--local` the command ran on this machine and `$.last.host` is
empty. With `--exec auto` it went to the network because a key was
present and c0mpute.com answered. `auto` falls back to local only when
the network is **unavailable** (no key, c0mpute.com unreachable, no exec
host online); a command that ran and failed is a result, not a reason to
fall back, so it is never run twice. When `auto` does fall back,
`$.last.fallback` says why.

<div class="rule">

**Experimental: p2p**

The `p2p` backend shells out to `c0mpute run --stdout --json`, which
auctions a container job to any node with the `containers` role. It
needs the c0mpute CLI and a running node identity, it is priced by the
auction rather than the exec price card, and it returns less detail (no
separate stderr on every path). Use `network` unless you have a reason
not to.

</div>

`local` is not a sandbox. It is `sh -c` on your machine, with your
files, your network and your environment (plus any `env` you pass). It
exists for development, for machines without an account, and for the
parts of a pipeline that must touch local state.

## Dry runs

`--dry-run` runs the script with every side effect replaced by a
description. For network commands the description is the price cap:

*`examples/06-dry-run.mosh`*

``` js
// --dry-run prints where each command would run and its price cap, and runs nothing.
const v = $(python3 -V)
const all = await Promise.all(["a", "b"].map((x) => net.exec(`echo ${x}`, { image: "node" })))
console.log(`$() returns ${JSON.stringify(v)} in a dry run; net.exec gives dryRun=${all[0].dryRun}`)
```

```
$ moshscript --dry-run 06-dry-run.mosh
  ⚡ $(python3 -V) → would run on the c0mpute network (image alpine, cap $0.01, up to 90s, from $0.0011)
  ⚡ $(echo a) → would run on the c0mpute network (image node, cap $0.01, up to 90s, from $0.0011)
  ⚡ $(echo b) → would run on the c0mpute network (image node, cap $0.01, up to 90s, from $0.0011)
$() returns "" in a dry run; net.exec gives dryRun=true

$ moshscript --dry-run --exec-max-usd 0.05 06-dry-run.mosh
  ⚡ $(python3 -V) → would run on the c0mpute network (image alpine, cap $0.05, up to 490s, from $0.0011)
  ⚡ $(echo a) → would run on the c0mpute network (image node, cap $0.05, up to 490s, from $0.0011)
  ⚡ $(echo b) → would run on the c0mpute network (image node, cap $0.05, up to 490s, from $0.0011)
$() returns "" in a dry run; net.exec gives dryRun=true
```

Each line says the image, the cap, the longest the command could run
under that cap, and the cheapest it could cost. Raising `--exec-max-usd`
to \$0.05 raised the longest possible run from 90 to 490 seconds. In a
dry run `$()` returns `""` and `net.exec` returns
`{ ok: true, code: 0, stdout: "", dryRun: true }`, so the script takes
its normal path; branches that depend on real output will behave as if
every command printed nothing.

Two things a dry run does **not** tell you: how long commands will
actually take (so not the actual cost, only the ceiling), and whether
they will succeed.

## Moving data between here and there

A script often reads something locally, does the heavy or untrusted part
on the network, and writes the result back here. `stdin` carries data
out, the result object carries it back, and `{ backend: "local" }` on
one call runs a step here:

*`examples/06-pipe.mosh`*

``` js
// Local to remote to local: read here, transform on the network, write here.
const { readFileSync, writeFileSync } = await import("node:fs")
const log = readFileSync("data/access.log", "utf8")
const r = await net.exec("awk '{print $9}' | sort | uniq -c | sort -nr", { stdin: log })
writeFileSync("data/status-counts.txt", r.stdout)
console.log(readFileSync("data/status-counts.txt", "utf8").trimEnd())

// And back again: the network's answer piped into a local command.
const top = await net.exec("echo 'local shell sees this'", {})
const local = await net.exec("tr a-z A-Z", { backend: "local", stdin: top.stdout })
console.log(local.stdout.trim(), `(${local.backend})`)
```

```
$ moshscript 06-pipe.mosh
  ⚡ $(awk '{print $9}' | sort | uniq -c | sort -nr) → c0mpute network @AmaKBdpB · 1.2s · $0
     59 200
     14 304
     10 404
      4 301
      3 500
  ⚡ $(echo 'local shell sees this') → c0mpute network @AmaKBdpB · 1.4s · $0
  ⚡ $(tr a-z A-Z) → local · 0.0s
LOCAL SHELL SEES THIS (local)
```

The access log never touched a disk on the network side: it went in as
stdin to an `awk | sort | uniq` pipeline in a container, and the counts
came back and were written to `data/status-counts.txt` here. The second
half goes the other way: network output piped into a local command.
Mixing backends call by call like this is normal; nothing about a script
is "a network script" or "a local script".

## Exactly what gets rewritten

Before the script runs, moshscript scans it and rewrites `$(...)` into a
call. The rules, from `rewriteSubstitutions` in `src/net-exec.mjs`:

- **Only code positions.** `$(` inside a string literal, a comment, a
  regular expression or the text part of a template literal is left
  alone.
- **Template expressions are code.** `` `${$(date)}` `` runs `date`.
- **Shell-aware matching.** The closing `)` is found the way a shell
  would: quotes, backslashes and nested parentheses inside the command
  are respected, so `$(echo "a)b" | tr ')' x)` is one command.
- **Not after an identifier or a dot.** `foo$(x)` and `obj.$(x)` are
  ordinary JavaScript calls.
- **A lone string literal is already a call.** `$("uname -m")` is passed
  through unchanged, so you can write the call form yourself when you
  build the command in JavaScript.
- **Line numbers are kept.** A multi-line command keeps its newlines
  inside the call, so an error on line 12 is still reported as line 12.

*`examples/06-rewrite.mosh`*

``` js
// Only real code is rewritten. Strings, comments and regexes keep their $( text.
const s = "this $(is not run) because it is a string"
// and neither is this: $(rm -rf /)
const re = /\$\(literal\)/
console.log(s, re.test("$(literal)"))

// $("...") with one plain string is the same call written as JavaScript.
console.log($("echo written as a call"))

// Quotes and parentheses inside the command are matched the way a shell would.
console.log($(echo "a)b" | tr ')' x))

// Template expressions are code, so this one runs.
console.log(`a node says ${$(echo hi)}`)
```

```
$ moshscript 06-rewrite.mosh
this $(is not run) because it is a string true
  ⚡ $(echo written as a call) → c0mpute network @AmaKBdpB · 4.5s · $0
written as a call
  ⚡ $(echo "a)b" | tr ')' x) → c0mpute network @AmaKBdpB · 3.2s · $0
axb
  ⚡ $(echo hi) → c0mpute network @AmaKBdpB · 3.3s · $0
a node says hi
```

Inside `$(...)` the text is literal shell: there is no JavaScript
interpolation, and shell variables like `$HOME` are expanded by the
remote shell, in the container (where `HOME` is `/work`).

## Quoting rules, summarized

| you write | the remote shell gets | safe with untrusted values? |
|----|----|----|
| `$(grep foo file)` | `grep foo file` | there are no values: it is literal text |
| `` $`grep ${x} file` `` | `grep 'x-quoted' file` | yes: every `${}` is single-quoted |
| `` $`printf %s ${["a b", "c"]}` `` | `printf %s 'a b' c` | yes: arrays become several quoted words |
| `` net.exec(`grep ${x} file`) `` | whatever `x` contains | **no**: use `$.quote(x)` |
| `net.exec("grep \"$P\" file", { env: { P: x } })` | `grep "$P" file`, with `P` set | yes, and `x` stays out of logs |

`$.quote` (also `net.quote`) uses POSIX single quotes: a plain word like
`web-1` or `a.txt` comes out unchanged, and anything else is wrapped in
`'...'` with embedded single quotes escaped as `'\''`.

# Exit codes, stderr and errors

A shell script has one error channel, `$?`, and most scripts ignore it.
moshscript has two, and they mean different things:

- **The command ran and failed.** You get a result with `ok: false` and
  the exit code. Nothing throws. This is the shell's model, and it is
  the common case.
- **The command could not be run.** No key, no balance, an invalid
  option, no exec host online. This throws an `Error`, because there is
  no exit code to give you.

## A command that fails

*`examples/07-exit-codes.mosh`*

``` js
// A failing command does not throw. Check the exit code, like a shell.
const out = $(ls /etc/alpine-release /nope)
console.log("stdout:", out)
console.log("code:  ", $.last.code, "ok:", $.last.ok)
console.log("stderr:", $.last.stderr.trim())

// $.run gives you the whole result object back.
const r = $.run("grep -q root /etc/passwd")
console.log("grep found root:", r.ok)
```

```
$ moshscript 07-exit-codes.mosh
  ⚡ $(ls /etc/alpine-release /nope) → c0mpute network @AmaKBdpB · 1.2s · $0 · exit 1
ls: /nope: No such file or directory
stdout: /etc/alpine-release
code:   1 ok: false
stderr: ls: /nope: No such file or directory
  ⚡ $(grep -q root /etc/passwd) → c0mpute network @AmaKBdpB · 1.6s · $0
grep found root: true
```

Three things to see here:

1.  `ls` failed on one of its two arguments, so it printed the one it
    found to stdout and exited 1. `$()` returned the stdout anyway,
    exactly like a shell.
2.  The narration line ends with `· exit 1`, so a failure is visible
    even if the script never checks.
3.  The command's stderr was **printed to your stderr** as it came back
    (the `ls: /nope` line right under the narration) and is also kept on
    `$.last.stderr`. `$()` returns only stdout, so stderr never mixes
    into your data.

`$.run(cmd)` returns the whole result, which reads better when you
branch on success: `if ($.run("grep -q root /etc/passwd").ok) ...`. Note
that `$.run` does not echo stderr; read `r.stderr` yourself.

## Making failures fatal

If you want `set -e` behavior, write it in three lines and use it where
a failure should stop everything:

*`examples/07-must.mosh`*

``` js
// A tiny "set -e": throw when a command fails, and let the script exit non-zero.
function must(cmd, opts) {
  const r = $.run(cmd, opts)
  if (!r.ok) throw new Error(`${cmd} exited ${r.code}: ${r.stderr.trim()}`)
  return r.stdout.trim()
}
console.log(must("echo first step ok"))
console.log(must("cat /does/not/exist"))
console.log("never printed")
```

```
$ moshscript 07-must.mosh
  ⚡ $(echo first step ok) → c0mpute network @AmaKBdpB · 0.9s · $0
first step ok
  ⚡ $(cat /does/not/exist) → c0mpute network @AmaKBdpB · 2.6s · $0 · exit 1

cat /does/not/exist exited 1: cat: can't open '/does/not/exist': No such file or directory
[exit 1]
```

The thrown error ended the script, moshscript printed its message, and
the process exited with status 1, so a CI job or a calling shell script
sees the failure. To fail with a particular code without a stack of
messages, set `process.exitCode = 2` and let the script end normally.

## Timeouts

A job that runs past its timeout is killed. You get `code: 137` (128 +
SIGKILL) and `timed_out: true`, and you are charged for the time it ran:

*`examples/07-timeout.mosh`*

``` js
// A command that outlives its timeout is killed: exit 137, timed_out true.
const r = await net.exec("echo started; sleep 30; echo finished", { timeout: 3 })
console.log({ code: r.code, timed_out: r.timed_out, stdout: r.stdout.trim() })
```

```
$ moshscript 07-timeout.mosh
  ⚡ $(echo started; sleep 30; echo finished) → c0mpute network @AmaKBdpB · 6.8s · $0 · exit 137
{ code: 137, timed_out: true, stdout: 'started' }
```

Output printed before the kill is kept (`started`). The narration says
6.8 s, not 3: that is the run time the host reported, which includes
creating, starting, killing and removing the container. It is also what
c0mpute bills, rounded up to whole seconds, so on a paying account this
run would cost 7 seconds, \$0.0017. Short timeouts do not make a job
free; they make a runaway job cheap.

The timeout you set is also cut to fit the spend cap: with the default
\$0.01 cap a job can run at most 90 seconds no matter what `timeout`
says (Chapter 9).

## Requests the network refuses

When c0mpute.com refuses a request, nothing runs, nothing is charged,
and moshscript throws with the server's reason:

*`examples/07-refused.mosh`*

``` js
// A request the network refuses throws, so catch it where you can do something about it.
try {
  $.run("echo hi", { maxUsd: 0.0005 })
} catch (e) {
  console.log("refused:", e.message)
}
console.log("the script carries on")
```

```
$ moshscript 07-refused.mosh
refused: moshscript: network exec refused (HTTP 400 bad_request): max_usd: from 0.0011 to 5 (the spend cap for this one command)
the script carries on
```

A \$0.0005 cap is below the price of the shortest possible run
(\$0.0011), so the API refused it. Catch these where you can do
something useful (fall back to `--local`, skip a step, tell a person);
otherwise let them end the script, because they usually mean the script
itself is wrong.

## The full list

| situation | what you get | charged? |
|----|----|----|
| command exits 0 | result, `ok: true` | yes |
| command exits non-zero | result, `ok: false`, `code` | yes |
| command hits its timeout | result, `code: 137`, `timed_out: true` | yes |
| output larger than the limits | result, `stdout_truncated` / `stderr_truncated` | yes |
| not signed in | throws: "not signed in to c0mpute.com: run `c0mpute login`..." | no |
| invalid option (cap, image, timeout) | throws: "network exec refused (HTTP 400 bad_request): ..." | no |
| balance too low | throws: "network exec refused (HTTP 402 insufficient_balance): ... (top up: <url>)" | no |
| no exec host online | throws: "no exec host is online" (`auto` falls back to local) | no |
| no host took the job in 30 s, or the host vanished | throws: "network exec failed (nothing charged): ..." | no |
| it ran but the charge failed | throws: "network exec ran but was not paid for", output dropped | no |
| c0mpute.com unreachable | throws: "c0mpute.com did not answer: ..." (`auto` falls back) | no |

The rule behind the "charged?" column is c0mpute's: **nothing is charged
if nothing ran**. Only a host's report that your container started (with
any exit code, including a timeout) is billable. Chapter 13 shows
several of these errors happening for real.

## Errors from the rest of the vocabulary

The same split holds everywhere in moshscript. CLI commands and
`shell()` return `{ ok: false, code }` on a non-zero exit and throw only
when the program could not be started. `whoami()` never throws (an
unreachable server is a `status`). `requireLogin()` is the one command
designed to throw when it fails, because a script that requires an
account should not continue without one. `ai()` throws when the engine
fails (Chapter 8 shows how to fall back).

# ai(): the network's models

`ai(prompt)` sends a prompt to a model and returns its answer as a
string. It is the other half of "a built-in distributed AI engine":
`$()` gathers facts on the network, `ai()` reads them on the network.

*`examples/08-ai.mosh`*

``` js
// ai() asks the c0mpute network's models when you are signed in to c0mpute.
const answer = await ai("In one sentence, what is command substitution in a Unix shell?")
console.log(answer)
```

```
$ moshscript 08-ai.mosh
  🧠 ai() → c0mpute: In one sentence, what is command substitution in a Unix shel…
Command substitution is a Unix shell feature that lets you capture the output of another command and use it directly within a single command by enclosing that output in backticks or parentheses.
```

## What ai() actually does in 0.130.0

This is the behavior of `runAi` in moshcode's `src/cli.mjs`, worth
knowing exactly because it decides where your prompt goes and who pays:

1.  **With no engine named and a c0mpute key on this machine**, `ai()`
    uses the `c0mpute` engine: an OpenAI-compatible request to
    `https://c0mpute.com/api/v1/chat/completions` with model `auto`, so
    the network routes it to one of its own models. It is paid from the
    same c0mpute balance as `$()`. The narration line says
    `🧠 ai() → c0mpute`.
2.  **With no engine and no c0mpute key**, it uses the first coding
    engine installed on this machine (Claude Code, Codex, Gemini and so
    on), run headless (`claude -p ...`), and returns its stdout.
3.  **With `{ engine: "claude" }`** (or any engine or API engine
    moshcode knows), it uses that one.
4.  **If the chosen engine fails, `ai()` throws.** It does not fall back
    to another engine on its own.

`ai()` returns a promise when it uses an API engine like c0mpute, so
always write `await ai(...)`. It works without `await` only for the
local-engine path, and relying on that is a bug waiting for the day you
sign in.

<div class="rule">

**Privacy**

A prompt sent to the c0mpute engine is served by whichever node takes
the job. Do not put secrets, customer data or private keys in a prompt.
When you summarize command output, filter it first (`grep`, `awk`,
`head`) so only what the model needs leaves your script.

</div>

## c0mpute first, then a fallback

Because `ai()` does not fall back by itself, a script that must get an
answer should say what to try next. This is the order we use in every
house script: **c0mpute first, then a paid provider**, here through a
local Claude Code or Codex install:

*`examples/08-ai-fallback.mosh`*

``` js
// c0mpute first, then a local engine: the order this book recommends for every script.
async function think(prompt, { engines = ["c0mpute", "claude", "codex"] } = {}) {
  for (const engine of engines) {
    try {
      return { engine, text: await ai(prompt, { engine }) }
    } catch (e) {
      console.log(`  ${engine} failed: ${String(e.message).slice(0, 80)}`)
    }
  }
  throw new Error("no engine answered")
}
const first = await think("Reply with exactly: ok")
console.log(first)
const second = await think("Reply with exactly: ok", { engines: ["nope-engine", "claude"] })
console.log(second)
```

```
$ moshscript 08-ai-fallback.mosh
  🧠 ai() → c0mpute: Reply with exactly: ok
{ engine: 'c0mpute', text: 'ok' }
  nope-engine failed: moshscript: ai() needs an engine: sign in to c0mpute (c0mpute login) for the net
  🧠 ai() → claude: Reply with exactly: ok
{ engine: 'claude', text: 'ok' }
```

The first call went to c0mpute and answered. The second asked for an
engine that does not exist, caught the error, and moved on to Claude
Code on this machine. Keep the list short and the c0mpute attempt first:
it is the cheapest, it shares your c0mpute balance, and it keeps prompts
on one network. If a step is time-sensitive, wrap the c0mpute attempt in
a timeout (`Promise.race` with a timer) so a slow answer does not hold
up a person who is waiting.

## Summarizing command output

The pattern moshscript is built for: run commands, hand the output to a
model, print a short reading.

*`examples/08-ai-summary.mosh`*

``` js
// Command output in, a short reading of it out.
const df = $(df -h / /work /tmp)
const note = await ai(`Here is df -h output from a container:\n${df}\nIn two short sentences: which filesystem has the most room, and is any of them close to full?`)
console.log(note)
```

```
$ moshscript 08-ai-summary.mosh
  ⚡ $(df -h / /work /tmp) → c0mpute network @AmaKBdpB · 0.8s · $0
  🧠 ai() → c0mpute: Here is df -h output from a container:
Filesystem           …
The **overlay** filesystem has the most room (107.8 GB available), and it is **close to full** at 82 % usage. The **tmpfs** entries are still very low (0 % used), so overlay is the only one that’s nearing capacity.
```

Look at what the model said, not just that it answered. It read the
overlay line correctly (82% used, which on this host is the node's own
disk) and the two tmpfs mounts as empty. A model will sometimes
overstate or misread; ask for short answers about specific things and
you can check them at a glance.

## Getting structured data back

Ask for JSON, then check it. A model is not a parser:

*`examples/08-ai-json.mosh`*

``` js
// Ask for JSON, then check it: a model is not a parser, so validate before you trust it.
const raw = await ai('Return only a JSON array of the three Unix tools you would use to count unique lines in a file, as strings, nothing else. Example: ["a","b","c"]')
let tools
try {
  tools = JSON.parse(raw.replace(/^```(json)?\s*|\s*```$/g, ""))
} catch {
  tools = null
}
console.log(Array.isArray(tools) ? `tools: ${tools.join(", ")}` : `not JSON, got: ${raw.slice(0, 80)}`)
```

```
$ moshscript 08-ai-json.mosh
  🧠 ai() → c0mpute: Return only a JSON array of the three Unix tools you would u…
tools: awk -F"\t" '{++count[$1]} END {for (word in count) print word, count[word]}', sort | uniq -c, grep -o . | sort | uniq -c
```

The reply parsed as a JSON array, so the check passed, but look at the
content: it returned three whole commands instead of three tool names.
Valid JSON, wrong answer. For anything a script acts on, validate the
**meaning** too (here: three strings, each a single word), and fall back
to asking again or to a fixed default.

## Dry runs

*`examples/08-ai-dry.mosh`*

``` js
// In a dry run ai() names the endpoint and model it would call, and returns "".
const a = await ai("summarize this")
const b = await ai("summarize this", { engine: "claude" })
console.log(JSON.stringify([a, b]))
```

```
$ moshscript --dry-run 08-ai-dry.mosh
  🧠 ai("summarize this") → would POST: https://c0mpute.com/api/v1/chat/completions (auto)
  🧠 ai("summarize this") → would run: claude -p summarize this
["",""]
```

A dry run names the endpoint and model (`auto`) for API engines, or the
exact command line for local engines, and returns `""` without calling
anything.

## Choosing an engine

| `{ engine }` | where the prompt goes | paid by |
|----|----|----|
| omitted, c0mpute key present | c0mpute.com, model `auto` | your c0mpute balance |
| `"c0mpute"` (aliases `c0`, `compute`) | the same, explicitly | your c0mpute balance |
| `"claude"`, `"codex"`, `"gemini"`, ... | that CLI on this machine, headless | that tool's own account |
| `"zai"`, `"perplexity"`, `"fugu"` | that provider's API (needs its `*_API_KEY` env var) | that provider |

`moshcode engines` lists what is installed here. The c0mpute engine's
model can be changed with `C0MPUTE_AI_MODEL` (and its endpoint with
`C0MPUTE_AI_URL`); leave it as `auto` unless you know you need a
particular model, because `auto` is how the network picks one that is
online.

## What ai() is good for in scripts

- Turning noisy output (logs, test failures, `df`, `kubectl get`) into
  one line a person reads.
- First drafts of human text: release notes, incident summaries, commit
  messages. Review them; Chapter 12's release-notes recipe shows the
  model getting a detail backwards.
- Triage: which of these twenty failures look related, which URL is
  down.

And what it is bad for: anything a script must get exactly right without
a check. Count with `wc`, compare with `diff`, parse with `JSON.parse`;
ask the model what the numbers mean.

# Pricing and your balance

## The price

Every `$()` and `net.exec` on the network costs:

> **\$0.001 per run, plus \$0.0001 per second** of run time, rounded up
> to whole seconds, at least one.

`echo hi` costs \$0.0011. A command that runs for 30 seconds costs
\$0.0040. A thousand one-second commands cost \$1.10. There is no
subscription and no minimum; you pay for what ran, from your c0mpute
balance.

The price card is public and live, and `net.price()` reads it:

*`examples/09-price.mosh`*

``` js
// The live price card, and what a few runs would cost at that price.
const p = await net.price()
console.log(`$${p.base_usd} a run + $${p.per_second_usd} a second, cap $${p.default_max_usd} by default (max $${p.max_max_usd})`)
console.log(`${p.cpus} cpu, ${p.memory_mb} MiB, network ${p.network_default ? "on" : "off"} by default, images: ${Object.keys(p.images).join(", ")}`)
const cost = (secs) => (p.base_usd + p.per_second_usd * Math.max(1, Math.ceil(secs))).toFixed(4)
for (const s of [0.4, 1, 5, 30, 90]) console.log(`a ${String(s).padStart(4)}s run costs $${cost(s)}`)
const cap = (usd) => Math.min(600, Math.floor(Math.round(((usd - p.base_usd) / p.per_second_usd) * 1e6) / 1e6))
for (const usd of [0.0011, 0.01, 0.05, 0.1]) console.log(`a $${usd} cap allows up to ${cap(usd)}s`)
```

```
$ moshscript 09-price.mosh
$0.001 a run + $0.0001 a second, cap $0.01 by default (max $5)
1 cpu, 512 MiB, network off by default, images: alpine, python, node, debian
a  0.4s run costs $0.0011
a    1s run costs $0.0011
a    5s run costs $0.0015
a   30s run costs $0.0040
a   90s run costs $0.0100
a $0.0011 cap allows up to 1s
a $0.01 cap allows up to 90s
a $0.05 cap allows up to 490s
a $0.1 cap allows up to 600s
```

The second half of that output is the **cap**. Every network command
carries a spend cap, `maxUsd` (default **\$0.01**, at most **\$5**), and
the timeout is cut so the cap can never be passed:

    longest run = min(timeout, 600 s, floor((maxUsd - 0.001) / 0.0001))

With the default cap a command can run for at most 90 seconds, even if
you ask for a 300-second timeout. Raise the cap with
`--exec-max-usd 0.05`, `$.config({ maxUsd: 0.05 })` or
`{ maxUsd: 0.05 }` on one call when a command needs longer. The run time
c0mpute bills is the time the host reports for the container, which
includes starting and removing it (about a second on top of your
command's own time).

## When you are charged

c0mpute's rule is **nothing is charged if nothing ran**:

- Charged: the container started. Any exit code counts, including a
  non-zero exit and a timeout (exit 137).
- Not charged: the request was refused (bad option, cap too low, no
  balance), no host took the job within 30 seconds, the image or
  container failed to start, or the host disappeared before reporting.

The charge happens once, after the run, with an idempotency key per job,
so a host reporting twice never charges twice. The output is released
only after the charge succeeds. Before a job is queued, c0mpute checks
that your balance covers its cap; if the balance runs out between the
check and the charge, the job ends `unpaid` and its output is dropped
(and moshscript throws).

`ai()` on the c0mpute engine is billed by the c0mpute chat API at its
own prices, from the same balance. It does not use the exec price card.

## See the bill before you run: --dry-run

`--dry-run` prints, for every network command, the image, the cap, the
longest it could run and the cheapest it could cost, and runs nothing
(Chapter 6 has the full example):

```
  ⚡ $(python3 -V) → would run on the c0mpute network (image alpine, cap $0.01, up to 90s, from $0.0011)
```

Multiply the number of commands by the cap for the worst case. For a
loop, the dry run shows you how many times it would go around.

## Staying under a budget

`$.last.cost_usd` and `balance_usd` come back on every result, so a
script can keep its own books. This one stops a batch before the next
job could take it over budget, using the same formula c0mpute bills
with:

*`examples/09-budget.mosh`*

``` js
// Stop a batch before it passes a budget. The price is the same formula c0mpute.com bills with:
// $0.001 + $0.0001 per started second of the run time the host reports, never more than the cap.
const price = (r, cap) => Math.min(cap, 0.001 + 0.0001 * Math.max(1, Math.ceil(r.duration_ms / 1000)))
const budget = 0.005
const cap = 0.002 // per job: at most 10 seconds each
let spent = 0
for (const cmd of ["date -u +%F", "uname -r", "id -un", "echo four", "echo five", "echo six"]) {
  if (spent + cap > budget) { console.log(`stopping: $${spent.toFixed(4)} spent, the next job could pass $${budget}`); break }
  const r = await net.exec(cmd, { maxUsd: cap })
  spent += price(r, cap)
  console.log(`${cmd.padEnd(12)} ${r.stdout.trim().padEnd(18)} billed $${r.cost_usd}, list $${price(r, cap).toFixed(4)}, total $${spent.toFixed(4)}`)
}
```

```
$ moshscript 09-budget.mosh
  ⚡ $(date -u +%F) → c0mpute network @AmaKBdpB · 0.5s · $0
date -u +%F  2026-12-01         billed $0, list $0.0011, total $0.0011
  ⚡ $(uname -r) → c0mpute network @AmaKBdpB · 0.4s · $0
uname -r     7.0.0-43-generic   billed $0, list $0.0011, total $0.0022
  ⚡ $(id -un) → c0mpute network @AmaKBdpB · 0.5s · $0
id -un       root               billed $0, list $0.0011, total $0.0033
stopping: $0.0033 spent, the next job could pass $0.005
```

On the house account every job was billed `$0`, so the "billed" column
is zero; the "list" column is what a paying account is charged for the
same runs, and it is what the budget counts. Three jobs fit under half a
cent with a 0.2-cent cap each, and the script stopped before the fourth.

## Topping up

Your balance lives on your c0mpute.com account; add to it from the
account page. When a request is refused for balance, the error message
carries a top-up link:

```
moshscript: network exec refused (HTTP 402 insufficient_balance): ... (top up: https://c0mpute.com/...)
```

## What things cost, roughly

| job | typical run time | cost |
|----|----|----|
| `uname`, `echo`, `date`, a small `awk` | 1 s | \$0.0011 |
| a Python or Node one-liner | 1 to 3 s | \$0.0011 to \$0.0013 |
| `apk add` a package, then use it (network on) | 3 to 8 s | \$0.0013 to \$0.0018 |
| fetch a page and strip it to text | 2 to 6 s | \$0.0012 to \$0.0016 |
| a small test suite | 2 to 10 s | \$0.0012 to \$0.0020 |
| the 90-second default ceiling | 90 s | \$0.0100 |

These ranges are from the runs in this book (see the `⚡` lines). Your
commands will vary; `$.last.duration_ms` tells you exactly.

## Is it worth it?

For one fast command you could run locally for free, no: run it with
`--local`. The network pays off when a command is untrusted (it runs in
a throwaway, network-less container instead of on your laptop), when you
need a clean, pinned environment every time, when you want many commands
running away from your machine, or when the machine running the script
is small (a phone, a CI runner, a Raspberry Pi) and the work is not.

# The security model

Running your commands on someone else's machine raises two questions:
what can the command do to the machine it runs on, and what can that
machine (and the people who run it) learn about your command? This
chapter answers both for the c0mpute exec network as it is on
2026-12-01, and is plain about the limits.

## Who runs your commands today

Exec jobs run only on **c0mpute's own nodes**: hosts with the opt-in
`exec` role whose peer ids are on c0mpute.com's `C0MPUTE_EXEC_HOSTS`
list, operated by Profullstack. They are not run on arbitrary operators'
machines. DIP 0040 says why: opening `exec` to any operator needs signed
worker receipts and a payout split that do not exist yet. Until they do,
every exec job is a house job, and the people who can see a job's
contents are c0mpute's operators.

That is a deliberate, temporary trust model: you are trusting one
company, the way you trust a CI provider. Treat the network accordingly.
It is fine for builds, tests, data you would put in CI logs, and public
pages. It is not the place for production secrets.

The `p2p` backend (Chapter 6) is different: it auctions a job to any
node with the `containers` role, run by anyone. Assume a stranger can
read everything a p2p job contains.

## The sandbox

Every job is one `docker create` on the host, built from an argument
list (your command is the single argument after `sh -c`; it never passes
through a shell on the host). The container is started with:

- `--network none` unless you asked for `network: true`, and network
  jobs go only to hosts with the apps egress guard (DIP 0038)
- `--cap-drop ALL` and `--security-opt no-new-privileges`
- `--read-only` root filesystem, with `tmpfs` at `/tmp` (64 MiB) and
  `/work` (256 MiB, the working directory and `HOME`)
- `--pids-limit 256`, `--cpus 1`, `--memory 512m` (with no extra swap)
- no volume mounts and no published ports
- a digest-pinned image from a fixed list of four

Here is a job looking at itself:

*`examples/10-sandbox.mosh`*

``` js
// What a job sees from inside its container.
const r = $.run(`
  echo "user:    $(id -un) (uid $(id -u))"
  echo "cwd:     $(pwd), HOME=$HOME"
  echo "root fs: $(touch /x 2>&1 || true)"
  echo "work:    $(df -h /work | tail -1 | awk '{print $2}') tmpfs, tmp: $(df -h /tmp | tail -1 | awk '{print $2}')"
  echo "caps:    $(grep CapEff /proc/self/status | awk '{print $2}')"
  echo "net:     $(wget -q -T 3 -O- http://1.1.1.1 >/dev/null 2>&1 && echo up || echo none)"
  echo "memory:  $(cat /sys/fs/cgroup/memory.max) bytes max"
  echo "cpu:     $(cat /sys/fs/cgroup/cpu.max)"
  echo "pids:    $(cat /sys/fs/cgroup/pids.max) max"
`)
console.log(r.stdout.trimEnd())
```

```
$ moshscript 10-sandbox.mosh
  ⚡ $(echo "user: $(id -un) (uid $(id -u))" echo "cwd: $(pwd), ...) → c0mpute network @AmaKBdpB · 1.1s · $0
user:    root (uid 0)
cwd:     /work, HOME=/work
root fs: touch: /x: Read-only file system
work:    256.0M tmpfs, tmp: 64.0M
caps:    0000000000000000
net:     none
memory:  536870912 bytes max
cpu:     100000 100000
pids:    256 max
```

Every line matches the list. The user is called root inside the
container, but its effective capability set is empty (`CapEff` all
zeros), the root filesystem refuses writes, there is no network, and the
cgroup limits are 512 MiB, one CPU (100000 of every 100000 microseconds)
and 256 processes.

## Nothing survives a run

Each command gets a new container, which is removed when it ends:

*`examples/10-fresh.mosh`*

``` js
// Every run is a fresh container: nothing one run writes is there for the next.
$(echo secret > /work/note.txt && ls /work)
console.log("first run wrote:", $.last.stdout.trim())
$(ls /work/note.txt)
console.log("second run sees:", $.last.code === 0 ? "the file" : `nothing (exit ${$.last.code})`)
```

```
$ moshscript 10-fresh.mosh
  ⚡ $(echo secret > /work/note.txt && ls /work) → c0mpute network @AmaKBdpB · 1.1s · $0
first run wrote: note.txt
  ⚡ $(ls /work/note.txt) → c0mpute network @AmaKBdpB · 0.6s · $0 · exit 1
ls: /work/note.txt: No such file or directory
second run sees: nothing (exit 1)
```

So there is no state to leak from one of your jobs to the next, or from
another user's job to yours. The flip side: anything you need across
steps must travel in the command, stdin or env, and come back in the
output.

## Keeping secrets out of the command

The command text is the most visible part of a job. moshscript prints it
in the `⚡` narration line, your terminal and CI keep that output, and
the host and c0mpute.com see it. `env` values travel in the same request
but are not printed by moshscript:

*`examples/10-env-secret.mosh`*

``` js
// A secret belongs in env, never in the command text: the command is echoed in narration and logs.
const value = "shh-not-for-logs-42" // stands in for a password or key
await net.exec(`printf %s ${value} | wc -c`) // bad: the value is now in the narration line below
const r = await net.exec('echo "value has ${#T} chars"', { env: { T: value } }) // good: travels as env
console.log(r.stdout.trim())
```

```
$ moshscript 10-env-secret.mosh
  ⚡ $(printf %s shh-not-for-logs-42 | wc -c) → c0mpute network @AmaKBdpB · 0.5s · $0
  ⚡ $(echo "value has ${#T} chars") → c0mpute network @AmaKBdpB · 0.5s · $0
value has 19 chars
```

The first command put the value in the command text, so it is now in the
narration line (and in this book). The second passed it as `env` and
only the shell on the node expanded it. Use `env` for anything
sensitive, and remember that "not printed" is not "not seen": the host
operator can still read a job's environment. For real production
credentials, run that step with `{ backend: "local" }` or on your own
machine over `sshExec`.

## What moshscript does on your machine

- The c0mpute key is read from `C0MPUTE_CHAT_KEY` or a `0600` file in
  your home directory and sent only to c0mpute.com (or
  `C0MPUTE_CHAT_URL` if you set it).
- Network commands are never run by a shell on your machine: the command
  is a JSON string in an HTTPS request.
- `$.quote` and `` $`...` `` make it hard to turn data into commands by
  accident (Chapter 6). A plain template string in `net.exec` is the one
  way to get it wrong.
- `shell()`, `--local` and `{ backend: "local" }` run on your machine
  with your permissions. They are not sandboxed at all.
- A `.mosh` file is a program with your full user permissions, like any
  shell script. Read scripts before running them, and run them with
  `--dry-run` first.

## What the sandbox does not protect against

- **The host operator.** They can read the command, stdin, env and
  output of jobs on their machine. Today that is c0mpute.
- **What you send to the internet.** With `network: true` a job can send
  anything it can read (its own stdin and env) to any public address.
- **Model providers.** `ai()` prompts go to whichever model serves them
  (Chapter 8).
- **Your own script.** The sandbox protects your machine from the
  command, not the command's results from your script: if you `shell()`
  something a network job printed, you have run untrusted output
  locally.

## A checklist

1.  Run unfamiliar scripts with `--dry-run` first.
2.  Put values into commands with `` $`...` `` or `$.quote`, never a
    plain template string.
3.  Pass secrets in `env`, keep production secrets local.
4.  Leave `network` off unless the job must fetch something.
5.  Keep caps low (`maxUsd`) so a mistake in a loop costs cents.
6.  Treat job output as untrusted input to the rest of your script.

# Agent herds

`$()` sends commands to the network. The herd commands do something
different: they start **coding agents on your machine** (Claude Code,
Codex, Gemini and the rest moshcode knows), let a script type prompts
into them, wait for them and read what they did. A herd member is a
terminal session that outlives the script, kept in tmux, which you can
attach to at any time with `moshcode attach <name>`.

So a moshscript can conduct agents the way a shell script conducts
processes: start several, hand each a task, join on all of them, read
the results.

## A herd of two

*`examples/11-herd.mosh`*

``` js
// Two agents at once, on this machine: start them, give each a task, wait for both, read the answers.
const names = ["book-a", "book-b"]
const tasks = {
  "book-a": "In one short sentence: what does `uname -sm` print? Reply with the sentence only.",
  "book-b": "In one short sentence: what is a shebang line? Reply with the sentence only.",
}

for (const name of names) herdStart("claude", { name, cwd: process.cwd() })
await herdWait(names, { states: ["idle"], timeout: 60000 }) // both are at their prompt

for (const name of names) herdPrompt(name, tasks[name])
sleep(5000) // give them a moment to start before waiting for them to finish
const results = await herdWait(names, { states: ["idle", "done"], timeout: 180000 })
console.log(results.map((r) => `${r.name}: ${r.state}`).join(", "))

for (const name of names) {
  const answer = herdRead(name, { lines: 60 }).split("\n").filter((l) => l.trim().startsWith("●")).pop()
  console.log(`${name} answered: ${answer ? answer.trim().slice(1).trim() : "(nothing on screen yet)"}`)
  herdKill(name)
}
```

```
$ moshscript 11-herd.mosh
  🐑 herdStart(claude) → book-a
  🐑 herdStart(claude) → book-b
  ⏳ herdWait([book-a, book-b]) → waiting for all…
     ✅ matched
  💬 herdPrompt(book-a) → In one short sentence: what does `uname -sm` print? Reply wi…
  💬 herdPrompt(book-b) → In one short sentence: what is a shebang line? Reply with th…
  ⏳ herdWait([book-a, book-b]) → waiting for all…
     ✅ matched
book-a: idle, book-b: idle
book-a answered: uname -sm prints Linux x86_64.
  ⏹ herdKill(book-a)
book-b answered: A shebang line is the first line of a script, beginning with #! followed by an interpreter path (e.g. #!/usr/bin/env bash), which tells the OS which program should run the file.
  ⏹ herdKill(book-b)
```

Step by step:

1.  `herdStart("claude", { name, cwd })` started two Claude Code
    sessions in tmux and returned at once.
2.  `herdWait(names, { states: ["idle"] })` waited until both were
    sitting at their prompt. Typing into an engine before it has drawn
    its prompt loses the keystrokes, so always wait first.
3.  `herdPrompt(name, text)` typed a task into each and pressed Enter.
    It does not wait.
4.  A short `sleep` gave both a moment to start working, then
    `herdWait(names, { states: ["idle", "done"] })` joined on both: it
    returned when each was back at its prompt (or had exited).
5.  `herdRead(name, { lines })` returned the last lines of each screen
    as a string, and the script picked out each agent's answer (Claude
    Code marks its replies with `●`).
6.  `herdKill(name)` ended each session.

The two agents worked at the same time, each in its own session, and the
script read both answers as plain strings.

## The commands

| command | what it does | returns |
|----|----|----|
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

States are `working`, `idle`, `blocked` (the engine is asking you
something: a permission, a trust prompt), `done` (it exited) and `gone`.
The default for `herdWait` is any of `blocked`, `done` or `idle`, which
is "it needs attention or it has finished".

## Handling a blocked agent

A script that waits for `idle` can hang on an agent that is asking a
question instead. Wait for `blocked` too, read the screen, and decide:

*`examples/11-blocked.mosh`*

``` js
// Wait for blocked as well as idle, and hand a blocked agent to a person.
herdStart("claude", { name: "api" })
herdPrompt("api", "add a /health route that returns 200")
const state = await herdWait("api", { states: ["blocked", "idle", "done"], timeout: 120000 })
if (state === "blocked") {
  const screen = herdRead("api", { lines: 30 })
  notify(`api needs a decision:\n${screen.slice(-400)}`)
} else {
  say(`api is ${state}`)
}
```

```
$ moshscript --dry-run 11-blocked.mosh
  🐑 herdStart(claude) → would run: moshcode herd start claude --json --name api
  💬 herdPrompt(api) → would send: add a /health route that returns 200
  ⏳ herdWait(api) → would wait for blocked/idle/done
  💬 api is idle
```

In a dry run `herdWait` reports `idle`, so the script took the `else`
branch; in a real run a blocked agent pages you with the last screenful.

Answering on the agent's behalf with `send-keys` is possible but blunt:
you are pressing keys on a screen you have parsed. Paging a person with
`notify()` or `ask()` is usually the better answer.

## Agent mode

`herdStart(engine, { agent: true })` starts the engine in its autonomous
mode, with its own approval prompts bypassed
(`--dangerously-skip-permissions` for Claude Code). An agent in that
mode will edit files and run commands without asking, in the `cwd` you
gave it, with your user's permissions. Use it in a disposable checkout
or worktree, never in your home directory.

<div class="rule">

**Fixed in moshcode 0.130.1: agent mode opened the wrong screen**

In 0.130.0, `herdStart("claude", { agent: true })` launched
`claude agents`, Claude Code's overview of **all** your background
sessions, instead of one autonomous session. A `herdPrompt()` typed into
that overview starts a new background job somewhere else or lands in
another session you have open. We hit this while writing this chapter.
0.130.1 passes the engine's autonomous flags instead (the same thing
`moshcode swarm` already did). On 0.130.0, do not use `agent: true` with
claude or codex; start the session plainly as in the example above.

</div>

## Herds and the network together

The herd runs on your machine and the network runs commands elsewhere; a
script can use both. A common shape: agents write code locally, each in
its own worktree; when `herdWait` says they are done, the script packs
each worktree into stdin and runs the tests on a clean `node` or
`python` container with `net.exec` (Chapter 12's CI recipe is exactly
that step); when a check fails, it sends the failing output back to that
agent with `herdPrompt`. The tests run on a clean machine, not on one an
agent has been editing.

## Bigger herds: swarm

For "one task, several agents, one answer", moshcode has `swarm`:
`swarm("port the auth routes to the new API", "--agents", "4")` splits
the task, runs a herd, and merges the results. It is a CLI command, so
from a script it returns `{ ok, code }` and prints its own progress.
Read `moshcode help swarm` before using it on real code.

# Cookbook: real scripts

Each recipe here is a complete script you can copy, with the output it
printed when it ran. They are short on purpose: the point is the shape,
which you will adapt. The data files they read (`data/...`) are in the
book's `examples/` directory in the c0mpute repository.

## 1. Fan out one job in chunks

Split work into independent pieces, run each piece as its own network
job, and combine the answers. Here: count the primes below two million
in four ranges.

*`examples/12-parallel-primes.mosh`*

``` js
// Split one job into chunks and run the chunks as separate network jobs.
const N = 2_000_000, chunks = 4, size = N / chunks
const py = (lo, hi) => `python3 -c "
lo, hi = ${lo}, ${hi}
s = bytearray([1]) * (hi - lo)
for p in range(2, int(hi ** .5) + 1):
    start = max(p * p, (lo + p - 1) // p * p)
    s[start - lo::p] = bytearray(len(s[start - lo::p]))
print(sum(s) - (2 - lo if lo < 2 else 0))"`
const t0 = Date.now()
const parts = await Promise.all(
  Array.from({ length: chunks }, (_, i) => net.exec(py(i * size, (i + 1) * size), { image: "python" })),
)
const counts = parts.map((r) => Number(r.stdout.trim()))
console.log(`primes below ${N.toLocaleString("en-US")}: ${counts.reduce((a, b) => a + b, 0)} (chunks: ${counts.join(" + ")})`)
console.log(`${chunks} jobs, ${((Date.now() - t0) / 1000).toFixed(1)}s wall, ${(parts.reduce((a, r) => a + r.duration_ms, 0) / 1000).toFixed(1)}s of job time`)
```

```
$ moshscript 12-parallel-primes.mosh
  ⚡ $(python3 -c " lo, hi = 0, 500000 s = bytearray([1]) * (hi ...) → c0mpute network @AmaKBdpB · 1.1s · $0
  ⚡ $(python3 -c " lo, hi = 500000, 1000000 s = bytearray([1]) ...) → c0mpute network @AmaKBdpB · 1.5s · $0
  ⚡ $(python3 -c " lo, hi = 1500000, 2000000 s = bytearray([1])...) → c0mpute network @AmaKBdpB · 1.6s · $0
  ⚡ $(python3 -c " lo, hi = 1000000, 1500000 s = bytearray([1])...) → c0mpute network @AmaKBdpB · 3.7s · $0
primes below 2,000,000: 148933 (chunks: 41538 + 36960 + 35657 + 34778)
4 jobs, 10.6s wall, 7.9s of job time
```

The answer is right (there are 148,933 primes below two million), and
the four chunks add up to it. Look at the last line: 7.9 seconds of job
time took 10.6 seconds of wall time, because today's single exec host
runs two jobs at a time (Chapter 5). Chunking pays off when each chunk
is much longer than the roughly one second of overhead per job, and will
pay off more as hosts are added. Keep the chunk boundaries in the
script, not in the job, so a failed chunk can be retried alone.

## 2. Scrape and summarize

Fetch on a node with the network on, cut the page down there, and send
only what is left to `ai()`.

*`examples/12-scrape-summarize.mosh`*

``` js
// Fetch a page on a node with network on, strip it to text there, summarize it with ai().
const url = argv[0] ?? "https://c0mpute.com/api/v1/exec/price"
const page = await net.exec(`wget -q -T 10 -O- ${$.quote(url)} | head -c 4000`, { network: true })
if (!page.ok) throw new Error(`fetch failed: exit ${page.code} ${page.stderr.trim()}`)
console.log(`fetched ${page.stdout.length} bytes from ${url}`)
console.log(await ai(`This is the response from ${url}:\n${page.stdout}\nIn two sentences, what does it tell a developer?`))
```

```
$ moshscript 12-scrape-summarize.mosh
  ⚡ $(wget -q -T 10 -O- https://c0mpute.com/api/v1/exec/price |...) → c0mpute network @AmaKBdpB · 5.9s · $0
fetched 696 bytes from https://c0mpute.com/api/v1/exec/price
  🧠 ai() → c0mpute: This is the response from https://c0mpute.com/api/v1/exec/pr…
The response from https://c0mpute.com/api/v1/exec/price provides developers with pricing information for running commands in a virtual environment. It includes details such as the base cost, cost per second, maximum cost, and various image options available for different programming languages and environments.
```

`head -c 4000` on the node keeps both the transfer and the prompt small.
For HTML pages, strip tags on the node too (`sed -e 's/<[^>]*>//g'`, or
`python3 -c` with `html.parser` on the python image) so the model reads
text, not markup. Pass the URL with `$.quote`, since it came from
`argv`.

## 3. A CI-style check on clean containers

Pack a project directory, ship it as stdin, unpack and run the checks on
fresh containers, and exit non-zero if any fail. This is the shape of a
CI job, without a CI service.

*`examples/12-ci-check.mosh`*

``` js
// A CI gate: ship a small project to clean containers, run its checks there, exit non-zero on a failure.
const { execFileSync } = await import("node:child_process")
const dir = argv[0] ?? "."
const tarball = execFileSync("tar", ["-C", dir, "-czf", "-", "."]).toString("base64")
const unpack = "base64 -d | tar -xzf - && "
const checks = [
  ["node syntax", "node", unpack + "for f in *.js; do node --check $f || exit 1; done && echo ok"],
  ["unit tests", "node", unpack + "node --test > t.log 2>&1; s=$?; grep -E '^# (pass|fail) ' t.log | tr '\\n' ' '; exit $s"],
  ["shell lint", "alpine", unpack + "for f in *.sh; do sh -n $f || exit 1; done && echo ok"],
  ["json valid", "python", unpack + "python3 -m json.tool package.json >/dev/null && echo ok"],
]
const runs = await Promise.all(checks.map(([, image, cmd]) => net.exec(cmd, { image, stdin: tarball })))
let failed = 0
checks.forEach(([name], i) => {
  const r = runs[i]
  if (!r.ok) failed++
  console.log(`${r.ok ? "PASS" : "FAIL"}  ${name.padEnd(12)} ${(r.stdout + r.stderr).trim().split("\n").pop()}`)
})
if (failed) { console.log(`${failed} check(s) failed`); process.exitCode = 1 }
```

```
$ moshscript 12-ci-check.mosh data/project
  ⚡ $(base64 -d | tar -xzf - && node --test > t.log 2>&1; s=$?;...) → c0mpute network @AmaKBdpB · 3.0s · $0
  ⚡ $(base64 -d | tar -xzf - && for f in *.js; do node --check ...) → c0mpute network @AmaKBdpB · 2.9s · $0
  ⚡ $(base64 -d | tar -xzf - && for f in *.sh; do sh -n $f || e...) → c0mpute network @AmaKBdpB · 0.9s · $0
  ⚡ $(base64 -d | tar -xzf - && python3 -m json.tool package.js...) → c0mpute network @AmaKBdpB · 2.4s · $0
PASS  node syntax  ok
PASS  unit tests   # pass 2 # fail 0
PASS  shell lint   ok
PASS  json valid   ok

$ moshscript 12-ci-check.mosh data/project-broken
  ⚡ $(base64 -d | tar -xzf - && for f in *.js; do node --check ...) → c0mpute network @AmaKBdpB · 1.9s · $0
  ⚡ $(base64 -d | tar -xzf - && node --test > t.log 2>&1; s=$?;...) → c0mpute network @AmaKBdpB · 2.0s · $0 · exit 1
  ⚡ $(base64 -d | tar -xzf - && for f in *.sh; do sh -n $f || e...) → c0mpute network @AmaKBdpB · 1.3s · $0
  ⚡ $(base64 -d | tar -xzf - && python3 -m json.tool package.js...) → c0mpute network @AmaKBdpB · 2.4s · $0
PASS  node syntax  ok
FAIL  unit tests   # pass 0 # fail 2
PASS  shell lint   ok
PASS  json valid   ok
1 check(s) failed
[exit 1]
```

The first run passed. The second ran against a copy of the project with
a bug in `add.js`: the unit tests failed, the script printed the failing
check and exited 1, so a calling shell script or CI step stops there.
Details that make this work:

- The tarball travels as base64 on stdin (1 MiB limit), so the project
  must be small: source files, not `node_modules`. Install dependencies
  inside the job with `network: true` if it needs them.
- Each check is its own job, in the image that fits it, running at the
  same time as the others.
- The test step saves the runner's exit status before trimming its
  output (`s=$?; ...; exit $s`). Piping a test command into `tail` or
  `grep` would hide a failure behind the exit code of the last command
  in the pipe.
- `process.exitCode = 1` is what the calling shell sees. moshcode 0.130
  ignored it and always exited 0; use 0.131.1 or newer for gates like
  this one.

## 4. A data pipeline: local file in, report out

*`examples/12-csv-pipeline.mosh`*

``` js
// A small data pipeline: local CSV, transform on the network with Python, JSON back, a file written here.
const { readFileSync, writeFileSync } = await import("node:fs")
const csv = readFileSync("data/sales.csv", "utf8")
const py = `
import csv, json, sys, statistics
rows = list(csv.DictReader(sys.stdin))
by = {}
for r in rows:
    by.setdefault(r["region"], []).append(float(r["amount"]))
print(json.dumps({k: {"orders": len(v), "total": round(sum(v), 2), "median": statistics.median(v)} for k, v in sorted(by.items())}))
`
const r = await net.exec(`python3 -c ${$.quote(py)}`, { image: "python", stdin: csv })
const report = JSON.parse(r.stdout)
writeFileSync("data/sales-report.json", JSON.stringify(report, null, 2) + "\n")
for (const [region, s] of Object.entries(report)) console.log(`${region.padEnd(6)} ${String(s.orders).padStart(3)} orders  total ${s.total.toFixed(2).padStart(9)}  median ${s.median}`)
console.log("wrote data/sales-report.json")
```

```
$ moshscript 12-csv-pipeline.mosh
  ⚡ $(python3 -c ' import csv, json, sys, statistics rows = lis...) → c0mpute network @AmaKBdpB · 3.7s · $0
east     7 orders  total    704.80  median 115.39
north   15 orders  total   2268.88  median 157.02
south   10 orders  total   1357.97  median 174.07999999999998
west     8 orders  total   1108.17  median 147.8
wrote data/sales-report.json
```

The CSV is read here, the Python runs on the network (a clean
`python:3.12` every time, whatever Python your laptop has), and the JSON
comes back to be written here. The script is the pipeline; there is no
workflow engine.

## 5. Uptime from outside your network

Check URLs from a node rather than from your office or your laptop, then
let `ai()` write the one line someone on call will read.

*`examples/12-uptime-triage.mosh`*

``` js
// Check several URLs from a node (not from your own network), then have ai() write the summary.
const urls = ["https://c0mpute.com/api/v1/exec/price", "https://moshcoding.com", "https://example.com", "https://httpbin.org/status/503"]
const probe = (u) => `wget -S -q -T 8 -O /dev/null ${$.quote(u)} 2>&1 | grep -o 'HTTP/[0-9.]* [0-9][0-9][0-9]' | tail -1 | cut -d' ' -f2 | grep . || echo "no answer"`
const runs = await Promise.all(urls.map((u) => net.exec(probe(u), { network: true })))
const table = urls.map((u, i) => `${runs[i].stdout.trim().padEnd(9)} ${u}`).join("\n")
console.log(table)
console.log(await ai(`HTTP status per URL, checked just now:\n${table}\nWrite one line for an on-call channel: what is down, if anything.`))
```

```
$ moshscript 12-uptime-triage.mosh
  ⚡ $(wget -S -q -T 8 -O /dev/null https://c0mpute.com/api/v1/e...) → c0mpute network @AmaKBdpB · 2.4s · $0
  ⚡ $(wget -S -q -T 8 -O /dev/null https://moshcoding.com 2>&1 ...) → c0mpute network @AmaKBdpB · 2.5s · $0
  ⚡ $(wget -S -q -T 8 -O /dev/null https://example.com 2>&1 | g...) → c0mpute network @AmaKBdpB · 1.3s · $0
  ⚡ $(wget -S -q -T 8 -O /dev/null https://httpbin.org/status/5...) → c0mpute network @AmaKBdpB · 2.2s · $0
200       https://c0mpute.com/api/v1/exec/price
200       https://moshcoding.com
200       https://example.com
503       https://httpbin.org/status/503
  🧠 ai() → c0mpute: HTTP status per URL, checked just now:
200       https://c0m…
httpbin.org/status/503 is down (503 error).
```

The status codes come from the commands, not from the model: the model
only turns a table you can already trust into a sentence. That division
of labor is the theme of this chapter.

## 6. Log triage

Crunch the log with the usual tools on the network, then ask what stands
out.

*`examples/12-log-triage.mosh`*

``` js
// Crunch a log on the network, then ask for a reading of the numbers.
const { readFileSync } = await import("node:fs")
const log = readFileSync("data/access.log", "utf8")
const stats = await net.exec(`awk '{print $9, $7}' | sort | uniq -c | sort -nr | head -8`, { stdin: log })
console.log(stats.stdout.trimEnd())
console.log(await ai(`Top status/path pairs from an access log (count, status, path):\n${stats.stdout}\nTwo short sentences: what stands out, and what would you check first?`))
```

```
$ moshscript 12-log-triage.mosh
  ⚡ $(awk '{print $9, $7}' | sort | uniq -c | sort -nr | head -8) → c0mpute network @AmaKBdpB · 1.0s · $0
     14 200 /favicon.ico
     10 200 /login
     10 200 /examples
     10 200 /
      9 200 /book
      6 200 /api/v1/exec/price
      4 404 /
      4 304 /examples
  🧠 ai() → c0mpute: Top status/path pairs from an access log (count, status, pat…
The most visited path is `/favicon.ico`, and the most common status is `200`. You should check first if the `/favicon.ico` path is correctly configured and accessible, as it seems to be the most frequently accessed resource.
```

The counting is exact. The reading is a model's opinion, and it shows:
it pointed at `/favicon.ico` (the most requested path, which is normal)
rather than the 404s on `/`. That is why the numbers are printed above
the opinion. Ask narrower questions ("which status codes other than 200
and 304 appear, and on which paths?") when you want sharper answers.

## 7. Which image has what

*`examples/12-image-matrix.mosh`*

``` js
// Which tools does each image have? One job per image, side by side.
const images = ["alpine", "python", "node", "debian"]
const tools = ["sh", "bash", "python3", "node", "wget", "curl", "jq", "git"]
const cmd = tools.map((t) => `command -v ${t} >/dev/null && printf 'x ' || printf '. '`).join("; ")
const runs = await Promise.all(images.map((image) => net.exec(cmd, { image })))
console.log("tool".padEnd(8), images.map((i) => i.padEnd(7)).join(" "))
tools.forEach((t, row) => console.log(t.padEnd(8), runs.map((r) => r.stdout.trim().split(" ")[row].padEnd(7)).join(" ")))
```

```
$ moshscript 12-image-matrix.mosh
  ⚡ $(command -v sh >/dev/null && printf 'x ' || printf '. '; c...) → c0mpute network @AmaKBdpB · 1.2s · $0
  ⚡ $(command -v sh >/dev/null && printf 'x ' || printf '. '; c...) → c0mpute network @AmaKBdpB · 3.7s · $0
  ⚡ $(command -v sh >/dev/null && printf 'x ' || printf '. '; c...) → c0mpute network @AmaKBdpB · 1.3s · $0
  ⚡ $(command -v sh >/dev/null && printf 'x ' || printf '. '; c...) → c0mpute network @AmaKBdpB · 2.4s · $0
tool     alpine  python  node    debian 
sh       x       x       x       x      
bash     .       .       .       x      
python3  .       x       .       .      
node     .       .       x       .      
wget     x       x       x       .      
curl     .       .       .       .      
jq       .       .       .       .      
git      .       .       .       .
```

One job per image, run side by side. Note what is missing everywhere:
`curl`, `jq` and `git`. Use `wget` for HTTP (Alpine's busybox `wget`, or
`python3 -c 'import urllib.request ...'`), `python3 -m json.tool` or
`node -e` for JSON, and install `git` inside a job (`apk add git`, with
`network: true`) when you really need it.

## 8. Review a diff before you push

*`examples/12-review-diff.mosh`*

``` js
// Read a diff here, ask ai() for a review, and print it. Pass a file, or it reads `git diff`.
const { readFileSync } = await import("node:fs")
const { execFileSync } = await import("node:child_process")
const diff = argv[0] ? readFileSync(argv[0], "utf8") : execFileSync("git", ["diff"]).toString()
if (!diff.trim()) { console.log("nothing to review"); process.exit(0) }
console.log(await ai(`Review this diff. List at most three concrete problems, one line each, most serious first. If it is fine, say so in one line.\n\n${diff}`))
```

````
$ moshscript 12-review-diff.mosh data/fix.diff
  🧠 ai() → c0mpute: Review this diff. List at most three concrete problems, one …
```tool_result
One concrete problem is that the SQL query is vulnerable to SQL injection attacks due to the direct use of `req.query.id` without parameterized queries. This can lead to security vulnerabilities.

Another concrete problem is that the password is being logged, which is a significant security risk.

The code is generally fine, but these issues need to be addressed for it to be secure.
```
````

The model found both planted problems: the SQL injection and the logged
password. Notice the stray ```` ```tool_result ```` fence around its
answer: models occasionally wrap answers in formatting you did not ask
for, so strip fences before you parse or post an answer anywhere. Run
this from a git hook or a pre-push alias; with no argument it reviews
`git diff`.

## 9. Release notes from commits

*`examples/12-release-notes.mosh`*

``` js
// Turn commit subjects into release notes. The log is read here; the writing happens on the network.
const { readFileSync } = await import("node:fs")
const log = readFileSync("data/commits.txt", "utf8")
const notes = await ai(`Write release notes for these commits as three to five bullets for users, plain language, no commit hashes:\n${log}`)
console.log(notes)
```

```
$ moshscript 12-release-notes.mosh
  🧠 ai() → c0mpute: Write release notes for these commits as three to five bulle…
**Release Notes**

- **Enhanced MoshScript and Agents support for the c0mpute network** – the `$(cmd)` command now runs on the c0mpute network and the `ai()` function is also available on c0mpute, giving you a full stack of compute‑native capabilities.
- **Auto‑compaction, smarter failure classification, and improved agent reliability** – Agents now automatically compact their logs, classify failures more accurately, and verify on stop, while a previous block is treated as a single message (no longer one turn per line).
- **CI and documentation improvements** – workflow inputs are now injected via expressions in the CI pipeline, and the `app.moshcode.sh` service has its own sitemap.xml with a robots.txt Sitemap entry for better searchability.
```

A good first draft, and a reminder to review it: the third bullet says
workflow inputs are "now injected via expressions", but the commit
(`ci: move workflow inputs out of run scripts (expression injection)`)
did the opposite. It removed an injection risk. A model writing for
users will smooth over exactly the details that matter, so a person
signs off on anything published.

## 10. Same command, two machines

*`examples/12-compare-local.mosh`*

``` js
// Does it behave the same here and on the network? Run it both ways and diff.
const cmd = "printf 'b\\na\\nc\\na\\n' | sort | uniq -c | awk '{print $2\"=\"$1}' | tr '\\n' ' '"
const [here, there] = await Promise.all([net.exec(cmd, { backend: "local" }), net.exec(cmd)])
console.log(`local:   ${here.stdout.trim()}`)
console.log(`network: ${there.stdout.trim()}`)
console.log(here.stdout === there.stdout ? "same output" : "outputs differ: check tool versions (busybox vs GNU)")
```

```
$ moshscript 12-compare-local.mosh
  ⚡ $(printf 'b\na\nc\na\n' | sort | uniq -c | awk '{print $2"=...) → local · 0.0s
  ⚡ $(printf 'b\na\nc\na\n' | sort | uniq -c | awk '{print $2"=...) → c0mpute network @AmaKBdpB · 1.6s · $0
local:   a=2 b=1 c=1
network: a=2 b=1 c=1
same output
```

When a script will run both locally (in development) and on the network
(in production), check that the tools agree. Alpine's busybox and your
Mac's BSD tools or Linux's GNU tools differ in flags and output formats;
`sort`, `sed -i`, `date` and `grep -P` are the usual suspects. The
`debian` image has GNU coreutils when you need them.

## 11. Retry with backoff

*`examples/12-retry.mosh`*

``` js
// Retry a flaky network command with backoff, and give up with a clear message.
async function retry(cmd, { tries = 3, opts = {} } = {}) {
  for (let i = 1; i <= tries; i++) {
    const r = await net.exec(cmd, opts)
    if (r.ok) return r
    console.log(`  try ${i} failed (exit ${r.code})${i < tries ? `, waiting ${i}s` : ""}`)
    if (i < tries) sleep(i * 1000)
  }
  throw new Error(`${cmd} failed ${tries} times`)
}
// Fails twice, then works: the random test stands in for a flaky endpoint.
const r = await retry('test $(( $(od -An -N1 -tu1 /dev/urandom) % 3 )) -eq 0 && echo "worked" || exit 7', { tries: 6 })
console.log(r.stdout.trim())
```

```
$ moshscript 12-retry.mosh
  ⚡ $(test $(( $(od -An -N1 -tu1 /dev/urandom) % 3 )) -eq 0 && ...) → c0mpute network @AmaKBdpB · 1.1s · $0 · exit 7
  try 1 failed (exit 7), waiting 1s
  ⚡ $(test $(( $(od -An -N1 -tu1 /dev/urandom) % 3 )) -eq 0 && ...) → c0mpute network @AmaKBdpB · 1.3s · $0
worked
```

Retry only failures that can go away (a flaky endpoint, a busy host),
never a deterministic failure such as a syntax error, and cap the tries.
Combine with Chapter 9's budget so retries cannot run up a bill.

## 12. An agent herd

The herd recipe is in Chapter 11: two agents started, prompted, joined
and read from one script. Pair it with recipe 3 to test what the agents
wrote on clean containers.

## Patterns behind the recipes

- **Commands count, models read.** Exact work (counting, filtering,
  testing, status codes) is done by commands. The model gets the small,
  already-correct result and writes the sentence.
- **Data in on stdin, results out on stdout.** Jobs are stateless;
  everything a step needs travels with it.
- **Quote every value.** `` $`...` `` or `$.quote`, always.
- **Fail loudly.** Check `ok`, set `process.exitCode`, and let CI see
  it.
- **Cheap by default.** Low caps, network off, `--dry-run` before the
  first real run.

# Troubleshooting

Problems in rough order of how often you will meet them. Each has the
message you will see, what it means, and what to do.

## "not signed in to c0mpute.com"

*`examples/13-not-signed-in.mosh`*

``` js
// With no key anywhere, $() says how to sign in.
console.log($(echo hi))
```

```
$ mkdir -p data/nohome && HOME=$PWD/data/nohome C0MPUTE_CHAT_KEY= moshscript 13-not-signed-in.mosh
not signed in to c0mpute.com: run `c0mpute login` (or /login in moshcode), or set C0MPUTE_CHAT_KEY
[exit 1]
```

No c0mpute key was found in `C0MPUTE_CHAT_KEY`,
`~/.moshcode/c0mpute.json` or `~/.c0mpute/chat.json`. Run
`c0mpute login` (or `/login` in the moshcode pit), or set
`C0MPUTE_CHAT_KEY` in CI. To run without an account, use `--local`. Note
that the script stopped at the first `$()`: this is a "could not run"
error, so it throws (Chapter 7).

## "no_host: no exec host took it in time"

This one happened for real while this book's examples were being
recorded, when several scripts were sending jobs at once:

```
$ moshscript 12-csv-pipeline.mosh
moshscript: network exec failed (nothing charged): no_host: no exec host took it in time (nothing charged); try again
[exit 1]
```

A job waits up to 30 seconds for a host to take it. With few exec hosts,
each running two jobs at a time, a burst of jobs (yours or other
people's) can queue past that. Nothing was charged. What to do:

- Run it again; it went through on the next attempt here.
- Fan out less at once: run a big batch in groups of two to four instead
  of all at the same time.
- Wrap important steps in a retry (the retry recipe in Chapter 12), or
  use `--exec auto` so a step falls back to local when the network is
  unavailable.
- `GET https://c0mpute.com/api/v1/exec/price` shows `hosts_online`. If
  it is `0`, every network command will fail with "no exec host is
  online" until one is back.

## "host_lost" and "HTTP 503" with a page of HTML

Two more we met while recording the examples, on a day the exec host was
short of memory and c0mpute.com was being redeployed:

```
moshscript: network exec failed (nothing charged): host_lost: the host never reported back (nothing charged)
moshscript: network exec refused (HTTP 503): <!doctype html>
```

`host_lost` means a host took the job and never reported a result within
the timeout plus 90 seconds; nothing was charged. An `HTTP 503` whose
body is an HTML page means c0mpute.com itself was restarting. Both are
transient: retry after a minute. Note that in 0.130 `--exec auto` treats
a 503 page as a refusal, not as "unavailable", so it does not fall back
to local for it; wrap the step in a retry if it must not fail.

## "network exec refused (HTTP 400 bad_request)"

The request was invalid, nothing ran, nothing was charged. The message
names the field:

*`examples/13-bad-image.mosh`*

``` js
// Options are checked by the network before anything runs (and nothing is charged).
for (const opts of [{ image: "ubuntu" }, { timeout: 0.5 }, { maxUsd: 6 }]) {
  try {
    $.run("echo hi", opts)
  } catch (e) {
    console.log(JSON.stringify(opts).padEnd(18), e.message.replace("moshscript: network exec refused ", ""))
  }
}
```

```
$ moshscript 13-bad-image.mosh
{"image":"ubuntu"} (HTTP 400 bad_request): image: one of alpine, python, node, debian
{"timeout":0.5}    (HTTP 400 bad_request): timeout_secs: a whole number from 1 to 600
{"maxUsd":6}       (HTTP 400 bad_request): max_usd: from 0.0011 to 5 (the spend cap for this one command)
```

Images are `alpine`, `python`, `node` and `debian`; timeouts are whole
seconds from 1 to 600; the cap is from \$0.0011 to \$5.

## "network exec refused (HTTP 402 insufficient_balance)"

Your balance does not cover the command's cap. Top up at the link in the
message, or lower the cap (`maxUsd`) for commands that do not need it:
the balance check is against the cap, not the expected cost.

## The command works locally but not on the network

Usually one of these:

- **The tool is not in the image.** `curl`, `jq` and `git` are in none
  of them (the image table in Chapter 12). Use `wget`, Python or Node,
  or install it with `network: true`.
- **It needs the network.** Fetches, `apk add`, `pip install` and
  `npm install` fail with network off. Add `{ network: true }`.
- **busybox vs GNU flags.** Alpine's tools are busybox. Try the `debian`
  image to confirm.
- **It reads a local file.** The job cannot see your disk. Send the data
  on stdin.
- **It writes outside `/work` or `/tmp`.** The root filesystem is
  read-only.
- **It runs out of memory or time.** 512 MiB, and 90 seconds under the
  default cap. `$.last.timed_out` tells you about time; raise `maxUsd`
  for longer runs.

## Output is cut off

`$.last.stdout_truncated` is `true` when stdout passed 1 MiB (stderr:
256 KiB). Reduce output on the node (`head`, `grep`, `gzip | base64` of
only what you need) before it comes back.

## `$()` returned an empty string

- Did it fail? Check `$.last.code` and `$.last.stderr`.
- Is this a dry run? `$()` returns `""` under `--dry-run`.
- Did the output go to stderr? `$()` returns only stdout; add `2>&1`
  inside the command if you want both.

## c0mpute(...) does not run the c0mpute CLI

*`examples/13-c0mpute-verb.mosh`*

``` js
// c0mpute(...) in moshcode 0.130.0 means the c0mpute AI engine, not the c0mpute CLI.
const r = c0mpute("exec", "--", "uname", "-m")
console.log(`c0mpute() -> ok=${r.ok}`)
// Call the CLI through shell() instead. Its output goes straight to the terminal.
const s = shell("RUST_LOG=error c0mpute exec -- uname -m") // RUST_LOG quiets the CLI's startup log line
console.log(`shell("c0mpute exec ...") -> ok=${s.ok}`)
```

```
$ moshscript 13-c0mpute-verb.mosh
  ▶ moshcode c0mpute exec -- uname -m
✗ c0mpute is an API-only engine: it has no interactive session to open. run one prompt with: moshcode oneshot c0mpute "<prompt>"
  ✗ c0mpute() exited 1
c0mpute() -> ok=false
  ▶ shell: RUST_LOG=error c0mpute exec -- uname -m
x86_64
shell("c0mpute exec ...") -> ok=true
```

In moshcode 0.130.0, `c0mpute(...)` runs `moshcode c0mpute ...`, which
is the c0mpute **AI engine**. Run the CLI with `shell("c0mpute ...")`,
or skip it: `$()` and `net.exec` already call the exec API directly.
(`RUST_LOG=error` quiets a startup log line the CLI prints.)

## Agents typed into the wrong place

In moshcode 0.130.0, `herdStart("claude", { agent: true })` opened
Claude Code's overview of all your sessions, and prompts typed there
went elsewhere. Upgrade to 0.130.1 or start herd members without
`agent: true` (Chapter 11).

## A herd member never becomes idle

It is probably `blocked`, asking you something (a trust prompt for a new
folder, a permission, a login). `herdRead(name)` shows the screen, and
`moshcode attach <name>` lets you answer by hand. Wait for `blocked` as
well as `idle` in scripts (Chapter 11).

## ai() fails or hangs

- "ai() needs an engine": no c0mpute key and no local engine installed.
  Sign in to c0mpute or `install("claude")`.
- An engine error: `ai()` throws rather than falling back. Use the
  fallback helper from Chapter 8.
- Slow answers: the network routes `auto` to a model that is online, and
  a busy model can take tens of seconds. Wrap calls a person waits on in
  a timeout.

## The script failed but the exit status is 0

moshcode 0.130 ended every script with exit status 0, even when the
script set `process.exitCode` or a check failed. Upgrade to 0.131.1 or
newer (`npm i -g moshcode@latest`). A thrown error has always exited 1.

## The script never ends

- A `while (true)` loop is not bounded by `--max`; only `while (alive)`
  is.
- An un-awaited promise keeps Node alive until it settles; `herdWait`
  and `ask` can legitimately wait a long time. Pass a `timeout`.
- `shell()` gave the terminal to an interactive program. Quit it, or do
  not run interactive programs from unattended scripts.

## Getting more detail

- `moshscript --dry-run file.mosh` shows every side effect without
  running any.
- `$.last` after any command has the job id, host, image, timings and
  both output streams.
- `GET https://c0mpute.com/api/v1/exec/<id>` (with your key) returns a
  job's record, including its error.
- Report bugs at github.com/moshcoder/moshcode (the language) or
  github.com/profullstack/c0mpute (the network).

# Reference

Everything in one place, for moshcode 0.130.

## Running scripts

```
moshscript [flags] file.mosh [args...]      same as: moshcode run [flags] file.mosh [args...]
moshcode run -                              read the script from stdin
./file.mosh                                 with #!/usr/bin/env moshscript and chmod +x
```

| flag | meaning | default |
|----|----|----|
| `-n`, `--max <n>` | iterations an `alive` loop may run | 3 |
| `--dry-run` | narrate every side effect, run nothing | off |
| `--exec <backend>` | `network`, `local`, `p2p` or `auto` | `network` |
| `--local` | same as `--exec local` |  |
| `--exec-max-usd <usd>` | spend cap per network command | 0.01 |
| `--exec-image <name>` | default image | `alpine` |
| `--exec-timeout <s>` | seconds per command (the cap may cut it) | 60 |
| `--` | everything after it goes to the script's `argv` |  |

Flags must come before the file name; anything after the file goes to
the script.

## Environment variables

| variable | used for |
|----|----|
| `C0MPUTE_CHAT_KEY` | the c0mpute key (`c0k_...`) for `$()`, `net.exec` and `ai()` |
| `C0MPUTE_CHAT_URL` | the exec API base URL (default `https://c0mpute.com`) |
| `C0MPUTE_AI_URL`, `C0MPUTE_AI_MODEL` | the c0mpute AI endpoint and model (default `auto`) |
| `MOSH_EXEC` | default backend |
| `MOSH_EXEC_MAX_USD`, `MOSH_EXEC_IMAGE`, `MOSH_EXEC_TIMEOUT` | defaults for cap, image, timeout |
| `C0MPUTE_BIN` | the c0mpute CLI used by the `p2p` backend |
| `MOSHCODE_API`, `MOSHCODE_SITE` | where `notify()` and `ask()` post and link |
| `ZAI_API_KEY`, `PERPLEXITY_API_KEY`, `FUGU_API_KEY` | API engines for `ai({ engine })` |

Precedence for exec settings: options on the call, then `$.config`, then
flags, then `MOSH_EXEC*`, then the defaults.

## Network commands

| form | blocking | returns |
|----|----|----|
| `$(cmd)` | yes | stdout, trailing newlines removed |
| `` $`cmd ${v}` `` | yes | stdout; every `${v}` shell-quoted |
| `$.run(cmd, opts)` | yes | result object |
| `net.exec(cmd, opts)` | no | `Promise<result>` |
| `$.last`, `net.last` |  | the most recent result |
| `$.config(opts)`, `net.config(opts)` |  | sets defaults for later commands; returns them |
| `$.quote(v)`, `net.quote(v)` |  | POSIX-quoted string (arrays: quoted words) |
| `await net.price()` |  | the public price card |

Options (`opts`): `backend`, `image`, `maxUsd`, `timeout`, `network`,
`stdin`, `env`. `$.config` takes `backend`, `image`, `maxUsd`,
`timeout`, `network`.

Result object: `ok`, `code`, `stdout`, `stderr`, `stdout_truncated`,
`stderr_truncated`, `duration_ms`, `timed_out`, `cost_usd`,
`balance_usd`, `status`, `id`, `host`, `image`, `error`, `backend`, and
`fallback` when `auto` ran locally. Under `--dry-run`:
`{ ok: true, code: 0, stdout: "", stderr: "", cost_usd: 0, dryRun: true, backend, cmd }`.

## The exec API

```
POST https://c0mpute.com/api/v1/exec           Authorization: Bearer c0k_...
  { cmd, image, stdin, env, timeout_secs, max_usd, network, wait }
  200 done  |  202 queued or running  |  400 bad_request  |  402 no_account, insufficient_balance  |  503 no_host
GET  https://c0mpute.com/api/v1/exec/<id>       the same view of one job (?wait=25 to long-poll)
GET  https://c0mpute.com/api/v1/exec/price      public: prices, limits, images, hosts_online
```

The same API from the c0mpute CLI:
`c0mpute exec [--image alpine] [--max-usd 0.01] [--timeout 60] [--network] [--stdin-file F] [--json] [--dry-run] -- <cmd...>`,
which prints stdout and stderr as they were and exits with the command's
exit code.

## Prices and limits

|  |  |
|----|----|
| price | \$0.001 per run + \$0.0001 per second, whole seconds, at least 1 |
| cap | `maxUsd` from \$0.0011 to \$5, default \$0.01 |
| longest run | `min(timeout, 600, floor((maxUsd - 0.001) / 0.0001))` seconds |
| charged when | the container started (any exit code, timeouts included) |
| not charged when | refused, no host, image or container failed to start, host lost |
| CPU, memory, processes | 1 CPU, 512 MiB, 256 |
| filesystem | read-only root; `/work` 256 MiB, `/tmp` 64 MiB (tmpfs); `HOME=/work` |
| command, stdin | 64 KiB, 1 MiB |
| output kept | stdout 1 MiB, stderr 256 KiB |
| env | 32 variables, names `[A-Za-z_][A-Za-z0-9_]*`, 4 KiB values |
| network | off; `network: true` for egress-guarded hosts |
| images | `alpine` 3.20, `python` 3.12-alpine, `node` 22-alpine, `debian` bookworm-slim, all digest-pinned |

## ai()

`await ai(prompt, { engine })` returns the model's answer as a string.
No engine and a c0mpute key: the c0mpute engine, model `auto`. No engine
and no key: the first installed coding engine, headless. Throws when the
engine fails. Dry run: narrates, returns `""`.

## Specials

| name | meaning |
|----|----|
| `alive` | true while an `alive` loop may continue; each read counts one iteration against `--max` |
| `argv` | the script's arguments |
| `env` | `process.env` |

## Local commands

| command | returns |
|----|----|
| `say(...parts)` | prints a line |
| `sleep(ms)` | blocks |
| `stop()`, `repeat()`, `code()`, `mosh()` | loop control and flavor |
| `shell(cmd)` | `{ ok, code, signal }`; runs here in `$SHELL` |
| `notify(...msg)` | `{ id, url }`; fire and forget |
| `await ask(...prompt)` | the reply string, or `null` |
| `await whoami()` | `{ status, verified, api, user }` |
| `await login({ device, browser, force })` | `{ ok, email, already }` |
| `await requireLogin()` | the user; throws if it cannot sign in |
| `logout()` |  |
| `alias()`, `alias(name)`, `alias(name, line)`, `unalias(name)` | the pit's aliases |
| `runAlias(name, ...args)` | `{ ok, code }` |
| `await stocksRead(...)`, `await cryptoRead(...)` | parsed JSON or `null` |
| `await newsRead({ list, limit })` | `[{ title, link, source, date }]` |
| `herdStart`, `herdPrompt`, `herdWait`, `herdRead`, `herdList`, `herdKill`, `herdTasks`, `herdTask` | Chapter 11 |
| `sshOpen`, `sshCheck`, `sshExec`, `sshPut`, `sshGet`, `sshClose`, `sshShellSend`, `sshShellRead`, `sshShellKill` | values from `moshcode ssh` |
| `ai(prompt, { engine })` | Chapter 8 |
| `run(file, ...args)` | `{ ok, code }` |

## CLI commands

Each runs `moshcode <name> ...args` and returns `{ ok, code }`:
`agents`, `start`, `install`, `upgrade`, `engines`, `tools`, `herd`,
`ps`, `swarm`, `handoff`, `fleet`, `omarchy`, `cost`, `mcp`, `skill`,
`plugin`, `prd`, `ugig`, `coinpay`, `c0mpute` (the AI engine, see
Chapter 13), `c0upons`, `bo`, `secrets`, `railway`, `gh`, `supabase`,
`doppler`, `doctl`, `gradient`, `turso`, `tailscale`, `coral`, `alpaca`,
`mcpjam`, `noodle`, `spinifex`, `alchemy`, `elevenlabs`, `trade`, `pwd`,
`ssh`, `stocks`, `crypto`, `advisor`, `news`, `rss`, `timer`, `client`,
`team`, `rate`, `billing`, `payments`, `dns`, `doh`, `site`, `serve`,
`template`, `save`, `load`.

`moshcode commands` prints all of them with summaries;
`moshcode commands --json` as data.

## Sources

- moshcode: github.com/moshcoder/moshcode. The language:
  `src/runtime.mjs`, `src/registry.mjs`, `src/commands.mjs`,
  `src/cli.mjs`; the network: `src/net-exec.mjs`; requirements:
  `prd/0004-moshscript-run-programmable-moshcode.md`.
- c0mpute: github.com/profullstack/c0mpute. The exec network:
  `dips/0040-exec-on-the-network.md`; the p2p container auction:
  `dips/0033-container-run.md`.
- The live price card: https://c0mpute.com/api/v1/exec/price
- The product pages: https://moshscript.com and
  https://c0mpute.com/solutions/exec
- This book's source and examples:
  github.com/profullstack/c0mpute/tree/master/books/moshscript
