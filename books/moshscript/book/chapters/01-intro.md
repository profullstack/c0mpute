# What moshscript is {#ch-intro}

moshscript is a scripting language for people who live in the terminal. A `.mosh` file reads like a shell script and runs like JavaScript, because it is JavaScript: every line of valid JavaScript is valid moshscript. On top of that it adds a small vocabulary of commands and two things no other scripting language has built in.

1. **`$(cmd)` runs on the c0mpute network.** It looks like a shell's command substitution and behaves like one: it runs `cmd` and gives you its standard output as a string. The difference is where `cmd` runs. A c0mpute node starts a fresh, locked-down container, runs the command in it, and sends the output back. Your laptop never runs it.
2. **`ai(prompt)` asks the network's models.** One call, a string back. No SDK, no client object, no key in your script: it uses the same c0mpute account as `$(cmd)`.

That is what "the first programming language with a built-in distributed AI engine" means in practice. Distributed: the commands run on other machines, as many at once as you like. AI engine: a model is one function call away, inside the same script that gathered the data it is reading.

## A taste

Here is a whole script. Read it once; every piece of it is explained later in the book.

{{example 01-taste}}

Four network jobs and one model call. The first line read `/etc/os-release` on a node. The three in the middle ran as separate jobs, each in its own image (Python, Node and plain Alpine), and came back as ordinary JavaScript values: Python and Node printed 2 to the 64th power, and the shell printed 0, because shell arithmetic is 64-bit and wraps. The last line handed those values to a model and printed its explanation, which is only half right: the real reason is that the shell's 64-bit arithmetic wrapped around to 0. Models are fast and often close; Chapter 8 is about checking what they say. There was no Docker on this machine, no SSH key, no cloud console and no API client.

## Why it exists

Shell scripts are great at gluing commands together and bad at almost everything else: data structures, error handling, concurrency, talking to APIs. JavaScript is good at all of those and clumsy at running commands. moshscript keeps the shell's best idea, `$(...)`, and puts it inside a real programming language.

Then it moves the commands off your machine. That buys you three things:

- **Isolation.** A command you do not fully trust (a build, an installer, a script from an issue thread) runs in a throwaway container with no network, no access to your files and no access to your keys.
- **Parallelism.** `net.exec()` returns a promise, so `Promise.all` turns twenty commands into twenty jobs.
- **Clean, repeatable environments.** Every run starts from the same pinned image. "Works on my machine" becomes "works on a fresh Alpine 3.20".

And because the model lives in the same language, a script can do the boring part (gather, filter, count) with commands and hand only the interesting part to `ai()`.

## Where it comes from

moshscript is part of **moshcode**, a command-line tool that conducts coding agents (Claude Code, Codex, Gemini and others) and a set of workflow CLIs. moshcode started with a toy loop language for its pit (its interactive prompt). Product requirement 0004 in the moshcode repository (`prd/0004-moshscript-run-programmable-moshcode.md`) turned that toy into a real language with one rule: **"secretly all JS is legal."** The simple surface stays simple, and anything JavaScript can do, a `.mosh` file can do.

The network half came later. c0mpute DIP 0040 ("exec on the c0mpute network") defined one paid primitive: run one shell command on a c0mpute node and return its output. moshcode 0.130.0 wired `$(cmd)` to it, and pointed `ai()` at c0mpute's own models.

## What you need

- **Node.js 20 or newer**, because moshscript runs on Node.
- **moshcode**, which installs the `moshscript` command (Chapter 2).
- **A c0mpute account** with a little balance, for `$(cmd)` on the network and for `ai()`. Without one you can still run everything with `--local`, which runs commands on your own machine for free.

## How this book is organized

Chapters 2 to 4 get you running and cover the language itself: install, the "it is all JavaScript" model, and the built-in commands. Chapters 5 to 7 are about the network: `$(cmd)` and `net.exec`, backends and dry runs, and what happens when commands fail. Chapter 8 is `ai()`. Chapters 9 and 10 are money and safety: what it costs and what the sandbox does and does not protect. Chapter 11 is agent herds, where moshscript drives coding agents on your machine. Chapter 12 is a cookbook of complete scripts. Chapters 13 and 14 are troubleshooting and a reference you can keep open while you work.

If you only read one chapter, read Chapter 5.
