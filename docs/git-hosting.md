# Git hosting: repos kept alive by the network

c0mpute hosts git repositories with no server of record. A repo is signed by its owner's
key, hosting nodes keep three self-healing copies of it, and any gateway serves clones,
with the owner's machine offline. **Repos are private by default**: end-to-end encrypted on
your machine, so node operators and gateways only ever hold ciphertext (see
[Private repos](#private-repos)). `--public` makes one readable by anyone. There is no account, no coordinator and no central
index: it is the [hosting](hosting.md) machinery with git on top. You use plain `git`;
the `c0mpute git` commands are shortcuts.

`c0mpute git --help` prints this guide in short form. `c0mpute git <command> -h` shows
one command.

## Quick start

```sh
c0mpute git install                        # once: puts git-remote-c0mpute on PATH
cd my-project
c0mpute git init my-project                # private (default); adds remote "origin"
git push origin main                       # encrypted here, signed by your key, kept x3

c0mpute git share my-project --with c0ps1.... # let a teammate read it
git clone c0mpute://<owner-key>/my-project    # you, or anyone you shared with

# a public repo instead: anyone, anywhere, no account
c0mpute git init my-lib --public
git clone https://gateway.c0mpute.com/git/<owner-key>/my-lib.git      # plain git, nothing installed
```

That is the whole setup. Everything after it is ordinary git.

## Commands

| Command | What it does |
|---|---|
| `c0mpute git install` | Put `git-remote-c0mpute` (a link to the `c0mpute` binary) next to it, so plain `git push`/`git clone` understand `c0mpute://` URLs. `--dir <dir>` to put it elsewhere on PATH. Alias of `install-helper`. |
| `c0mpute git init <repo>` | Print `c0mpute://<your-key>/<repo>`; inside a work tree, add it as remote `origin` (`--remote <name>` for another name). Private by default (creates your c0mpute identity on first use; `--backup-to <file>` for its backup); `--public` for a public repo. Publishes nothing until you push. |
| `c0mpute git share <repo> --with <c0ps1...>` | Let another identity read a private repo. Only the key header changes. Repeat `--with` for several. |
| `c0mpute git unshare <repo> --from <c0ps1...>` | Stop sharing. Run inside a clone: re-keys the repo and re-encrypts every object. |
| `c0mpute git readers <repo>` | Who can read a private repo of yours. |
| `c0mpute git url <repo>` | Print the clone URL of one of your repos. |
| `c0mpute git key` | Print this machine's owner key (the `<owner-key>` in URLs). `key export` / `key import` / `key list` / `key remove`: push from your other machines too (see A second machine). |
| `c0mpute git clone <url> [dir]` | `git clone` with the helper on PATH, so it works before `install`. `--gateway <url>` to pick a gateway. |
| `c0mpute git push [git args]` | `git push` with the helper on PATH. `--gateway <url>` goes before git's arguments: `c0mpute git push --gateway https://gateway.c0mpute.com origin main`. |
| `c0mpute git ls` | Repos a gateway knows, with live copy counts (`--gateway <url>`; default your node, else the public gateway). |
| `c0mpute git coinpay` | Preview or send a signed invoice request to an opted-in repository. See [CoinPay invoices](git-coinpay.md). |
| `c0mpute git help` / `-h` / `--help` | Help; `--help` adds the full guide. |

## URLs

| URL | Means |
|---|---|
| `c0mpute://<owner-key>/<repo>` | Anyone's repo. `<owner-key>` is 64 hex (`c0mpute git key`). |
| `c0mpute://<repo>` | A repo of this machine's key: the short form for your own remotes. |
| `c0mpute://<20-hex site id>` | The URL form of c0mpute before 0.3.11; still clones (see [Old repos](#old-repos)). |
| `https://<gateway>/git/<owner-key>/<repo>.git` | A public repo over git's plain ("dumb") HTTP: read-only, no c0mpute needed. Private repos need the helper (the key never reaches a gateway). |
| `https://<gateway>/git/<owner-key>/<repo>` | The repo's web page (see [Web view](#web-view)). The `.git` URL opened in a browser redirects here. |

Repo names are 1-59 of `a-z`, `0-9` and `-`.

## Private repos

A new repo is private unless you ask for public. Before anything leaves your machine, the
helper encrypts it with [`c0mpute-sealed`](private-storage.md), the same format as private
storage:

- The repo has one random 256-bit key. Every pack file and its index is sealed with it
  (AES-256-GCM in 64 KiB chunks, signed, Padme-padded so sizes are blurred). Pack names
  are random, so they say nothing about the content.
- Branches, tags, commit ids and HEAD live in `c0mpute-git.sealed`, sealed with the same
  key. The key is wrapped (X25519) for each reader: you, and whoever you share with.
- The plaintext `c0mpute-git.json` keeps only what gateways need to protect the repo:
  pack names, `prev` (the version a push replaces) and `force`. Its `refs` are empty.

| Who | can see | cannot see |
|---|---|---|
| Hosting nodes, gateways, anyone on the network | your owner key, the repo name, its size and when it changes | code, file names, commit messages, branches, tags, commit ids |
| Readers you shared with | everything, like a clone | nothing more than you gave them |

**Readers** are c0mpute identities: the one `c0mpute storage` and `c0mpute dm` use
(`~/.config/c0mpute/chat.key`, password-protected). `c0mpute git init` creates yours on the
first private repo and makes you save its encrypted backup. Lose the identity and its
backup and nobody, not c0mpute, not node operators, can open your private repos.

```sh
c0mpute storage key show                         # your c0ps1... identity, to give people
c0mpute git share my-project --with c0ps1.Zb3...  # they can clone it now
c0mpute git readers my-project
c0mpute git unshare my-project --from c0ps1.Zb3...  # inside a clone: re-key + re-encrypt
```

`unshare` re-keys because someone who could read the repo may have kept the old key.
Their existing clone keeps what they already had, as with any git host.

**Modes do not change.** Pushing a private repo as public would publish its whole history,
and a public repo's history is already out, so asking for the other mode is refused. Push to
a new repo instead. For scripts, `C0MPUTE_DM_PASSWORD` supplies the identity password.

**Push to deploy still works** from a private repo, but deploying an app runs it on c0mpute
nodes, and those nodes see the code they run.

## Everyday git

It is git: `git push`, `git pull`, `git fetch`, branches, tags (annotated tags too),
`git push origin --delete <branch>`. A few rules come from the network:

- **Only the owner key can push.** Everyone else can clone and fetch.
- **Fast-forward only** unless you force: `git push --force` (or a `+refspec`) rewrites
  history, as on any forge. Tags never move without force.
- **Two machines, one key:** the gateway refuses a push built on a version it no longer
  has as current ("the repo moved on since you fetched it"). `git pull`, then push again.
- **Size:** hosting's site limits apply (see [Limits](#limits)).
- **A gateway's content policy:** a gateway whose operator subscribes to a labeler
  ([DIP-0036](../dips/v2.x/0036-layered-moderation.md)) judges a push before it takes it. A
  refused push fails with the file, the label, the labeler and where to appeal
  (`HTTP 403 ... refused under this gateway's content policy`); nothing is stored and the
  repo keeps its last version. It is one operator's choice: the helper tries your next
  gateway. Private repos are ciphertext, so there is nothing in them to label.
- **A repo with no live copy:** `c0mpute git ls` shows `copies 0/3` and, when replicas let
  the repo go under their content policy, how many and under which label. The owner can
  repair it by pushing again from any clone that has the history: once the gateway has
  seen no holder of the version for twenty minutes it takes the push as a replacement (before
  that the push fails with `no node holds it ... push again in N s`). Only the owner key
  can do this, only with a push newer than the lost version, and never over a version
  that some node still holds: that one is read, and the usual rules apply.

## Actions: push to deploy

A push can deploy. When it moves the default branch (HEAD) and that commit has a
`c0mpute.toml` with an `[app]` table, the push also deploys the commit as a
[c0mpute app](apps.md): three copies, failover, served at `/a/<app_id>/` on every
gateway and on your custom domains.

```toml
# c0mpute.toml at the repo root
[app]
name = "api"
port = 8080
health = "/healthz"
```

```sh
git push origin main
# c0mpute: deploying app api from 1a2b3c4d5e6f
# c0mpute: app api deployed: /a/<app_id>/ on any gateway
```

The full `[app]` reference is in [apps.md](apps.md). Turn deploys off for one repo with
`git config c0mpute.deploy false`. A failed deploy is reported but does not fail the
push: the repo is stored either way.

## Actions: CI on push

When the pushed commit also has a `[ci]` table, the push runs its build and test jobs on
your builders first, and the app deploys only when they pass:

```toml
[ci]
image = "node:22"

[ci.jobs.test]
run = ["npm ci", "npm test"]
```

```sh
git push origin main
# c0mpute: ci for 1a2b3c4d5e6f: 1 job(s) on 1 builder(s)
# c0mpute: ci test passed in 41s on 12D3Koo...
# c0mpute: ci passed
```

The guide is [ci.md](ci.md): the `[ci]` reference, `c0mpute ci run` for any tree, and
`c0mpute ci watch` for repos that stay on GitHub. Turn CI off for one repo with
`git config c0mpute.ci false`. A failed run is reported and blocks the deploy, but does
not fail the push: the repo is stored either way.

## A second machine

The owner key is the machine's c0mpute identity, `<data_dir>/buyer/identity.key`
(`~/.local/share/c0mpute/buyer/identity.key` on Linux). Any machine can clone. To push from
another machine too, carry the key over; the other machine keeps its own key as well:

```sh
laptop$  c0mpute git key export > key.txt   # secret: copy it over privately, then delete it
desktop$ c0mpute git key import < key.txt
desktop$ git clone c0mpute://<laptop key>/my-project && cd my-project
desktop$ git push                            # signed with the laptop's key
desktop$ c0mpute git key list                # this machine's key + imported ones
```

A push signs with whichever key owns the repo in the URL. The key is a full credential for
everything published under it (repos and sites), so import it only on your own machines;
`c0mpute git key remove <key>` forgets it. **Private repos** also need the owner's storage
identity on that machine (`c0mpute dm restore` from its backup); a machine that is only a
reader can clone but not push. Multi-writer repos (several people, a signed list of keys)
are not built yet.

## Gateways

Pushes and clones go through a gateway over HTTP. The helper uses, in order:

1. `--gateway` on `clone`/`push`/`ls`, or `C0MPUTE_GIT_GATEWAY` (comma-separated), else
2. `git config c0mpute.gateway` (repeatable, per repo or `--global`), else
3. your own node, `http://127.0.0.1:7777`, then the public `https://gateway.c0mpute.com`.

Reads ask every listed gateway and take the newest version that verifies. Pushes go to the
first gateway that accepts. Gateways are untrusted: the helper checks the owner signature
and every file hash itself, so a gateway can refuse or lag but cannot forge or corrupt a
repo. Public gateways are on the node board (`gateway` on `/api/nodes`) and on
[d1sks](https://d1sks.pwa.pit.world/disks?hosting=1).

A new repo is served at once by the gateway you pushed to. Other gateways learn about it
by gossip, which can take a few minutes; until then they answer "no such repo (yet)".

Running a gateway? It accepts pushes unless you turn them off:

```toml
# ~/.config/c0mpute/config.toml
[hosting]
git_pushes = false      # reads and clones are always served
```

A push needs room on the gateway: the node's hosting budget (automatic, from free disk,
unless `[hosting] max_bytes` is set), the free-disk floor and the per-owner limit, like
any copy it takes. In private mode a node accepts pushes only from its own key.

## Web view

Every gateway shows public repos in a browser, read straight from the signed packs it
serves (no git on the gateway, no extra service):

| Page | |
|---|---|
| `/git/<owner>/<repo>` | files at HEAD, the README, branches and tags, clone commands |
| `/git/<owner>/<repo>/tree/<ref>/<path>` | a directory at a branch, tag or commit |
| `/git/<owner>/<repo>/blob/<ref>/<path>` | a file with line numbers (`#L12` links a line) |
| `/git/<owner>/<repo>/raw/<ref>/<path>` | the file's bytes |
| `/git/<owner>/<repo>/commits/<ref>` | history (first parent, latest 100) |
| `/git/<owner>/<repo>/commit/<id>` | a commit: message, parents, changed paths |

`c0mpute git ls` prints each repo's page (on the public gateway when it lists your own
node). Pages run no script and carry a strict CSP; raw files are never served as HTML
(text, SVG included, is `text/plain`) and are sandboxed, so a repo cannot script the
gateway's origin. A **private** repo's page says only that it is private: the gateway
cannot read it, so its readers browse their clone. Repos over 256 MiB of packs are not
browsed on a gateway; they still clone.

## Old repos

c0mpute before 0.3.11 stored a repo as `refs.json` plus one `repo.bundle`. Nothing to do:
such repos still clone, also by their old `c0mpute://<site id>` URL, and the owner's next
push rewrites the repo in the current layout (one full pack) with its whole history.

## Troubleshooting

| Symptom | Cause, fix |
|---|---|
| `git: 'remote-c0mpute' is not a git command` | The helper is not on PATH: `c0mpute git install` (or use `c0mpute git push`/`clone`). |
| `... is private and this machine's identity is not one of its readers` | Ask the owner to `c0mpute git share <repo> --with <your c0ps1...>` (`c0mpute storage key show`). |
| `no c0mpute identity on this machine yet` | Private repos need one: `c0mpute storage key init --backup-to <file>`, or restore yours with `c0mpute dm restore`. |
| `unsupported repo doc version 2` | That c0mpute is older than private repos: update it. |
| `HTTP 507 ... hosting budget` on push | That gateway has no room. Push through another: `--gateway https://gateway.c0mpute.com`. |
| `no such repo on the network (yet)` | That gateway has not heard of it. Wait a few minutes, or use the gateway you pushed to. |
| `the repo moved on since you fetched it` | Someone (your other machine) pushed first. `git pull`, then push. |
| `non-fast-forward` | Your branch is behind. Pull, or `git push --force` if you mean to rewrite. |
| `belongs to key ...; this machine's key is ...` | Pushing to another key's repo. If it is yours from another machine: `c0mpute git key export` there, `c0mpute git key import` here (see A second machine). |
| `... can clone but not push` | A private repo, and this machine has a reader's storage identity. Push from the owner's machine, or `c0mpute dm restore` the owner's identity here. |
| Anything slow | `C0MPUTE_GIT_TRACE=1 git push ...` prints phase timings. |

## How it works

| Piece | What it is |
|---|---|
| Repo | The hosting site named `git-<repo>` of the owner key. `site_id` = 20 hex of blake3(owner, `git-<repo>`). Record, versioning (`seq`), owner signature, replicas, healing, proxying, proof-of-storage and d1sks terms are hosting's, unchanged. Hosting nodes older than this plugin already keep copies of repos. |
| Files | A git "dumb HTTP" repository: `HEAD`, `info/refs` (with peeled tags), `objects/info/packs`, `objects/pack/pack-<sha>.pack` + `.idx`. |
| Ref map | `c0mpute-git.json`: `refs` (ref -> object id), `head`, `packs` (oldest first), `prev` (the manifest hash this version replaces), `force`. The owner-signed record pins the manifest, the manifest pins every file by blake3: the refs are signed. |
| Push | The helper fetches the current version, checks fast-forward (`+`/`--force` skips it, tags never move without it), packs only the objects the repo lacks (`git pack-objects --revs new ^old`), writes the new ref map, signs a record with `seq` > the old one, and POSTs it with only the new chunks to a gateway. Every 16 packs it writes one full pack instead. |
| Gateway checks | Owner signature; record and manifest agree; the gateway's own content policy, if it has one (a version it would let go again is refused, not acknowledged); the ref map's `prev` is the version the gateway knows (no lost updates when the owner pushes from two places); a non-forced push keeps every existing pack byte for byte; budgets; every chunk present (sent, local, or fetched from the current holders). Then the gateway holds the repo and gossips the record, and the hosting fill brings it to three copies. A current version that no node holds any more (twenty minutes without a source) is replaced by the owner's next push, which must be newer and carry every file. |
| Fetch | The helper lists refs from the verified ref map and downloads packs newest first until git has every object it asked for. Packs are named by content, so an incremental fetch downloads only new packs. |
| Dumb HTTP | `GET /git/<owner>/<repo>.git/<path>` serves the repo's files exactly; git's dumb protocol needs nothing else. Packs are `immutable`-cached, refs `no-cache`. |
| Push to deploy | When a push moves HEAD's branch and that commit has a `c0mpute.toml` with an `[app]` table, the helper deploys it as an app (see [apps](apps.md)). `git config c0mpute.deploy false` turns it off. |
| Old layout | The first helper (v0.2.99 to v0.3.x) stored a repo as `refs.json` plus one `repo.bundle`, under the same site name. Those repos still clone (the helper unpacks the bundle), also by the old `c0mpute://<20-hex site id>` URL, which a gateway resolves through `GET /git/v1/sites/<id>`. The owner's next push rewrites the repo as one full pack and drops the bundle; nothing to do by hand. |

### HTTP API (every gateway)

| Route | |
|---|---|
| `GET /git/v1/repos` | repos this gateway knows: owner, repo, `c0mpute://` URL, clone path, seq, size, live copies, and `refused` / `refused_by` when replicas refuse the version under their content policy |
| `GET /git/v1/repos/<owner>/<repo>` | `{record, manifest, parts, holders}`: the signed record and the manifest JSON it pins (`parts` only for a repo over 1 GiB, whose `manifest` is the root that names them) |
| `POST /git/v1/repos/<owner>/<repo>` | push: `C0GIT1\n`, u32-BE header length, header JSON `{record, manifest}`, then chunks as u32-BE length + bytes. 200 `{site_id, seq, holders}`; 400 malformed; 403 bad signature, pushes off, or refused under the gateway's content policy; 409 stale or rule broken; 502 a needed chunk unreachable, or the current version has no live copy yet (the text says when to push again); 507 over budget |
| `POST /git/v1/repos/<owner>/<repo>/staged` | open a push in parts: JSON `{record, manifest, parts, doc}` (`doc` is the ref map). 200 `{id, missing}`: the chunk hashes this gateway lacks. Refusals as for a push, plus 413 over 100 GiB, 429 too many open |
| `POST /git/v1/repos/<owner>/<repo>/staged/<id>` | chunks of that push, as u32-BE length + bytes, at most 36 MiB. 204; 400 a chunk the manifest does not list; 410 the push is not open here (any more): open it again; 507 over budget |
| `POST /git/v1/repos/<owner>/<repo>/staged/<id>/commit` | publish it. 202 while it is being checked (ask again), then what a push answers |
| `GET /git/v1/sites/<site_id>` | the same `{record, manifest, holders}` by hosting site id (old `c0mpute://<site id>` URLs); the client checks the id against the record |
| `GET /git/<owner>/<repo>.git/<path>` | repo files for git's dumb HTTP protocol; `Range` is honoured |
| `GET /git/<owner>/<repo>` and `.../{tree,blob,raw,commits,commit}/...` | the [web view](#web-view) |

### Limits

100 GiB per repo (`MAX_REPO_BYTES`), and the gateway's hosting budget plus the
per-owner limit. Repo names are 1-59 of `a-z`, `0-9` and `-`. SHA-1 repositories.
One file in the history of a **private** repo may be at most about 2 GiB (it is encrypted
in memory).

### Repos over 1 GiB

- **They are pushed in parts.** The helper first sends the signed record, the manifest and
  the ref map; the gateway checks the key, the size, the update rules and its room, and
  answers which chunks it lacks. The chunks follow, 8 MiB a request, each admitted
  against the budget and the free-disk floor before it is written. Neither side holds more
  than a part in memory. A push cut short resumes when the same command retries; one that is
  given up on is deleted by the gateway after ten idle minutes. Up to 1 GiB nothing changed:
  one `POST`, which every version of c0mpute takes.
- **They are [striped](hosting.md)**: hosting nodes hold 64 MiB groups of them, three copies
  of each, rather than the whole repo.
- **The gateway you push to and the ones people clone from must run a version with this.**
  An older gateway takes no push over 1 GiB (the helper says so) and answers "no such repo"
  for one; an older helper refuses its manifest version. Hosting nodes need nothing new.
- **Disk:** the helper writes the packs it sends inside `.git` first, so a first push needs
  about the repo's size free there.
- Git cuts packs at 256 MiB, and once there are 16 small packs only those are rewritten, so
  a large repo is not sent again in full every few pushes. Objects a force push left behind
  in a large pack stay there.

## Paying hosts

Repos are hosting sites, so free copies are kept by volunteers exactly like free sites, and
the paid path (d1sks preferred hosts, proofs, per-GiB-month settlement) applies to the
site `git-<repo>` the same way. The push path does not pick preferred hosts yet; a repo
published today is a free (v1) site.

## Not yet

- **Smart HTTP.** Clones are dumb HTTP: a clone downloads every pack (bounded by repacking
  small packs every 16 pushes), there is no object negotiation: a first clone of a large
  repo is all of it.
- **Collaborators.** One key writes a repo (from any of your machines: `c0mpute git key import`). Multi-writer repos need a signed writer list in
  the ref map and gateways checking it.
- **Server-side fast-forward.** Gateways enforce `prev` and pack retention, not commit
  ancestry (that would need git on every gateway). The pusher's git and helper refuse
  non-fast-forward pushes unless forced; since only the owner can sign, a forced push is the
  owner's call, as on any forge.
- **A gateway that has not heard of a repo yet.** Hosting has no "ask the network for
  record X" query, only gossip (holders re-gossip records every 5 minutes). If every
  gateway the owner points at is too new to know an existing repo, the helper sees "no
  such repo" and the push is signed as a first version, which then wins on `seq`. The
  old packs stay on holders until garbage collection, but the refs are replaced. Point
  pushes at a gateway that has been up a while (your own node is), or list several.
- **CI on other branches and tags.** A push that moves the default branch runs CI
  ([ci.md](ci.md)); other refs do not yet (`c0mpute ci run --ref <rev>` by hand).
- git-lfs, sha256 repositories, issues and pull requests. The web view is read-only and
  shows no content diffs yet (a commit lists its changed paths).

## Testing

`cargo test -p c0mpute-cli --test git_e2e` runs the whole thing on loopback: four hosting
nodes and two gateways in-process, real `git` and the real `git-remote-c0mpute`. It pushes,
waits for three copies, clones from a gateway that holds nothing (through the helper with
another key, and over dumb HTTP), pushes incrementally and pulls, pushes from a second
checkout, checks that a divergent push is refused and a forced one accepted, that a stranger
cannot push, and that an annotated tag survives a fresh clone. `C0MPUTE_GIT_TRACE=1` prints
push timings.

## CoinPay invoice commands

Owners can enable a [CoinPay invoice inbox](git-coinpay.md) for their repo. The public repo page shows instructions when the signed default branch opts in. A requester sends the slash command from a verified clone. Invoice links are delivered by encrypted c0mpute DM, including for private repos.
