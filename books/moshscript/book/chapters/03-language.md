# The language: secretly all JavaScript {#ch-language}

moshscript has almost no grammar of its own. A `.mosh` file is run as the body of a JavaScript `async` function, so `const`, `let`, classes, closures, destructuring, template strings, `try`/`catch`, `for...of`, `await` and everything else in modern JavaScript work as they do in Node. On top of that, the runtime injects a vocabulary of commands as globals, rewrites `$(...)` into a function call, and adds three special names: `alive`, `argv` and `env`.

## How a file runs

This is what `moshscript file.mosh` does, from `src/runtime.mjs` in moshcode:

1. Read the file and strip a leading `#!...` shebang line.
2. Rewrite every `$(...)` in code position into a call to the `$` function (strings, comments and regular expressions are left alone; Chapter 6 has the rules).
3. Wrap the source in `with (scope) { ... }` inside an `AsyncFunction`, where `scope` is a proxy that answers only for the moshscript vocabulary and the specials. Everything else (your variables, `console`, `Math`, `process`, `JSON`) resolves the normal way.
4. Run it, then wait for any fire-and-forget commands (an un-awaited `notify()`) to finish delivering before the process exits.

Because the body is an `async` function, **top-level `await` just works**, which is what makes `await ai(...)` and `await Promise.all(...)` read naturally.

## It really is JavaScript

{{example 03-plain-js}}

A class with a private field, an arrow function, and a dynamic import of a Node built-in. Static `import` statements are not allowed (the file is a function body, not a module), so use `await import("node:fs")` instead. That gives you all of Node's standard library: files, child processes, HTTP, crypto, streams.

`argv` holds the arguments after the file name (`alpha beta` here), and the script read `data/servers.txt` relative to the directory you ran it from.

## argv and env

{{example 03-env}}

`env` is `process.env`. Use it for anything you would put in an environment variable in a shell script: regions, feature flags, the name of a target. `argv` is an array of strings. moshscript stops reading its own flags at the file name, so `--verbose` after the file goes to the script; put `--` before an argument that looks like one of the runner's own flags (`moshscript deploy.mosh -- --max 5`).

## The loop: alive, --max and stop()

moshscript's original toy language was one loop, and it still works unchanged:

```js
while (alive) { code(); mosh(); notify(); repeat(); } // no bugs, only features
```

`alive` is a getter. Each time the loop reads it, it counts one iteration against the `--max` budget (default **3**). When the budget is spent, `alive` turns false and the loop ends on its own, with a note. `stop()` (or `alive = false`) ends it early.

{{example 03-alive}}

The script asked to stop at 5, but `--max 3` ended it first. That is the point of the budget: an unattended `while (alive)` loop cannot run forever by accident. Plain `for` and `while (true)` loops are not counted; only reads of `alive` are.

## Composing scripts with run()

`run(file, ...args)` runs another `.mosh` file as its own `moshcode run` process, waits for it, and returns `{ ok, code }`.

{{example 03-include}}

It is an include in the shell sense, not a module import: the two scripts share no variables. To share code between scripts, put it in a normal JavaScript module and `await import("./lib.mjs")` it.

## What is not JavaScript

Only four things in a `.mosh` file mean something JavaScript would not:

| syntax | meaning |
|---|---|
| `#!/usr/bin/env moshscript` | first line only; stripped before the file runs |
| `$(cmd)` | runs `cmd` (on the network by default) and returns its stdout; Chapter 5 |
| `` $`cmd ${v}` `` | the same, with every `${v}` shell-quoted; Chapter 5 |
| bare command names | `say`, `shell`, `ai`, `herdStart` and the rest, resolved from the vocabulary; Chapter 4 |

Two consequences of the `with` scope are worth knowing. You cannot assign to a vocabulary name (`say = 1` is ignored), and a local variable with the same name as a command shadows it inside its block. Name your helpers `log` or `print` rather than `say` if you want to keep `say()`.

## Where the vocabulary comes from

The commands are a registry (`src/registry.mjs`): plain objects with a `name`, a `summary` and a `run(ctx, ...args)`. `moshcode commands` lists them, and `moshcode commands --json` prints them as data. A host program can add its own:

```js
import { moshVocabulary } from "moshcode/src/commands.mjs"
import { runScript } from "moshcode/src/runtime.mjs"

const commands = moshVocabulary()
commands.register({ name: "deploy", summary: "ship it", run: (ctx, env) => ctx.out(`shipping to ${env}`) })
await runScript('deploy("staging")', { commands })
```

```{.text .output}
$ node embed.mjs
shipping to staging
```

That is the whole language. The next chapter is the vocabulary.
