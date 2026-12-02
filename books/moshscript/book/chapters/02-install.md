# Install and your first script {#ch-install}

## Install moshcode

moshscript ships inside moshcode. Install it either way:

```sh
npm i -g moshcode                                  # needs Node.js 20+
# or the one-line installer (installs Node through mise if you have none)
curl -fsSL https://moshcoding.com/install.sh | sh
```

Both put two commands on your `PATH`: `moshcode` and `moshscript`. `moshscript file.mosh` is exactly `moshcode run file.mosh`; the second name exists so a script can start with a shebang line.

The installer fetches the latest GitHub release of `moshcoder/moshcode` into `~/.moshcode/pkg` and drops a wrapper in `~/.local/bin`. It also takes `update` and `remove`:

```sh
curl -fsSL https://moshcoding.com/install.sh | sh -s -- update
curl -fsSL https://moshcoding.com/install.sh | sh -s -- remove
```

The examples in this book need moshcode **0.130.0 or newer**, the first version where `$(cmd)` runs on the network. Check with `moshcode --version`.

## Sign in to c0mpute

`$(cmd)` on the network and `ai()` are paid from a c0mpute balance, so they need a c0mpute account and a key on this machine. Any of these works, and moshscript looks for the key in this order:

1. The environment variable `C0MPUTE_CHAT_KEY` (a `c0k_...` key). Best for CI.
2. `~/.moshcode/c0mpute.json`, written by `/login` inside the moshcode pit.
3. `~/.c0mpute/chat.json`, written by `c0mpute login` from the c0mpute CLI (`curl -fsSL https://c0mpute.com/install.sh | sh`).

```sh
c0mpute login          # opens c0mpute.com in a browser, saves the key
```

Then add balance at c0mpute.com. A dollar is roughly 900 one-second commands, so a few dollars goes a long way while you learn.

::: tip
**Two different accounts**

`moshcode login` signs in to **app.moshcode.sh**, which `notify()`, `ask()` and settings sync use. `c0mpute login` signs in to **c0mpute.com**, which `$(cmd)` and `ai()` use. You need the second one for this book; the first only for Chapter 4's human-in-the-loop verbs.
:::

No account yet? Every script in Chapters 2 to 7 also runs with `--local`, which runs the commands on your own machine for free. You lose the isolation and the parallel hosts, not the language.

## Your first script

Save this as `hello.mosh`:

{{code 02-hello}}

Make it executable and run it like any shell script:

{{output 02-hello}}

Two lines came back. The first is moshscript narrating the network command: `$(uname -sm)` ran on the c0mpute network, on the node whose id ends in `AmaKBdpB`, took 2.0 seconds end to end and cost `$0` (house account, see "Before you start"; yours would show `$0.0011` or `$0.0012`). The second is your `say()`.

The shebang line `#!/usr/bin/env moshscript` is why `./hello.mosh` works. Without it, run the file with `moshscript hello.mosh` or `moshcode run hello.mosh`; all three are the same.

## The same script, without the network

{{example 02-hello-local}}

`--local` ran `uname -sm` here, through `sh -c`, in no time and for free. Same script, same output shape, different machine. This is how you develop a script before spending anything, and how you run moshscript where there is no c0mpute account at all.

## Where things live

| path | what |
|---|---|
| `~/.moshcode/` | moshcode's own state: credentials, aliases, herd sessions |
| `~/.moshcode/c0mpute.json` | the c0mpute key saved by `/login` in the pit |
| `~/.c0mpute/chat.json` | the c0mpute key saved by `c0mpute login` |
| `moshcode commands` | prints every built-in command with a one-line summary |
| `moshcode help run` | the runner's flags (all of them are in Chapter 14) |

## Updating

```sh
npm i -g moshcode@latest      # if you installed with npm
moshcode upgrade              # if you used the installer
```

moshcode moves quickly. When an example here behaves differently on a newer version, `moshcode help run` and the README section "moshscript" in github.com/moshcoder/moshcode are the source of truth.
