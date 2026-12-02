# Before you start {.unnumbered}

## Who this is for

You write shell scripts. Maybe deploy scripts, maybe cron jobs, maybe the glue that holds a CI pipeline together. You have wanted, more than once, to hand a slow or risky command to some other machine, run twenty of them at once, or ask a model what a wall of output means, without leaving the script you are in.

moshscript is built for that. It is JavaScript with two additions that matter: `$(cmd)`, which runs a shell command on the c0mpute network and hands back its output, and `ai()`, which asks the network's models. This book teaches the whole language, from install to a cookbook of real scripts, and it is honest about what is finished and what is not.

## How the examples were made

Every example in this book is a file in `books/moshscript/examples/` in the c0mpute repository. A script (`scripts/run-examples.py`) ran each one, and the build pulls the code and the recorded output into the chapters. So the code you read is the code that ran, and the output under it is what it printed, on these dates:

- **Run on 2026-12-01** with moshcode **0.130.0** (`npm i -g moshcode`) against the live c0mpute network. The CI recipe in Chapter 12 ran with **0.131.1**, the first version that passes a script's exit code through.
- Output is shown as printed, with one exception: moshcode prints a banner line before every run (`moshcode, running moshscript`) and a closing line after it (`N loop(s), no bugs, only features`). Those two lines are left out to save space. Nothing else is edited.
- Lines starting with `⚡` are moshscript narrating a network command: what ran, where, how long it took and what it cost.
- The examples ran on a **house account**. c0mpute does not charge its own accounts, so every run in this book shows a cost of `$0`. Your runs will show the real price: $0.001 a run plus $0.0001 a second (Chapter 9 has the math). A typical one-second command costs $0.0011.
- AI answers are whatever the model said that day. Yours will be worded differently.

## Experimental, and what that means here

moshscript's network features shipped on 2026-11-30, the day before these examples were run. Treat them as **experimental**: the surface described here is what version 0.130.0 does, it is tested, and it works, but names and defaults may still change. Where something is rough, the book says so in a box like this one:

::: rule
**Experimental**

Things that work but may change, or limits you should plan around, are flagged in boxes like this.
:::

Two facts to keep in mind from the start. First, the c0mpute network that runs `$(cmd)` jobs today is a small set of exec hosts operated by c0mpute itself, not thousands of strangers' machines (Chapter 10). Second, a job gets one CPU and 512 MiB, so the network is for many small commands, not one big one.

## Dates and versions

Written in December 2026 against moshcode 0.130.0, the c0mpute CLI 0.3.138 and the exec API described in c0mpute DIP 0040. If something here disagrees with `moshcode help` or `GET https://c0mpute.com/api/v1/exec/price` on the day you read it, trust those, and tell us: the source of this book is in the c0mpute repository and pull requests are welcome.

## Disclosure

This book is published by Profullstack, Inc., which builds moshcode, moshscript and c0mpute, and earns money when people pay for c0mpute jobs. The examples are real, and so are the prices, but read the book knowing who wrote it.

## License

Text and cover © 2026 Profullstack, Inc., licensed CC BY-SA 4.0. The example scripts are MIT licensed: copy them into your own work.
