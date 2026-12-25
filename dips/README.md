# DIPs — depin Improvement Plans

A DIP is a design proposal for a change that affects multiple components,
crosses a project-policy line, or is hard to undo once shipped. DIPs are
where we record the *why* behind durable decisions so future contributors
don't have to reverse-engineer them from git history.

> **DIP or CIP?** A DIP records *why we decided something*. A
> [CIP](../docs/prds/README.md) — c0mpute Improvement Protocol, in
> `docs/prds/` — is a PRD for a shippable phase: scope, API surface,
> acceptance criteria, estimate. A CIP implements a DIP and cites it. If a CIP
> finds its governing DIP is wrong, the fix is a new DIP, not a CIP that
> quietly contradicts one. Numbering is independent between the two.

If a change is small, local, and obvious from the diff — just open a PR. DIPs
are for the things you'd want to read about a year from now.

## When to write one

Write a DIP if any of the following are true:

- The change touches the public API surface (REST routes, CLI flags,
  on-disk config keys, P2P protocol IDs).
- The change creates or removes a product line, repo, or top-level namespace.
- The change locks in an interface other systems will integrate against
  (release manifest format, payout schema, embed contract).
- The change has plausible alternatives, and the trade-offs deserve to be
  written down before code lands.
- A reviewer asks for one.

If you're not sure, write a short one. Three paragraphs is fine.

## Lifecycle

```
Draft  →  Review  →  Accepted  →  Final
                  ↘  Rejected
                  ↘  Withdrawn
                  ↘  Superseded by DIP-NNNN
```

- **Draft** — author is still iterating; comment-friendly.
- **Review** — open for project-wide discussion. Reviewers leave comments
  inline on the PR that introduces the DIP.
- **Accepted** — implementation may begin. Status is recorded in the DIP's
  frontmatter.
- **Final** — implementation has shipped, and the DIP is now historical
  record. Don't edit a Final DIP except for typo fixes — open a follow-up
  DIP that supersedes it.
- **Rejected / Withdrawn / Superseded** — kept on disk; the *why* is part of
  the record.

## Numbering & directory layout

Four-digit zero-padded, monotonically increasing, no gaps: `0001`, `0002`,
`0003`. The number is assigned when a DIP enters Review (i.e. opens a PR).
Use the next free number — don't reserve in advance. Numbering stays
globally sequential across all directories — moving a DIP from v1.x to
v2.x scope doesn't renumber it.

The filename is `NNNN-short-slug.md`, e.g.
`0003-libp2p-protocol-versioning.md`.

DIPs are grouped by major product version. v1.x DIPs live at the top of
`dips/`. v2.x DIPs live in `dips/v2.x/`. Future major versions get their
own subdirectory (`dips/v3.x/`, etc.); v1.x stays flat for historical
reasons.

## Authoring flow

1. Copy `0000-template.md` to `NNNN-your-slug.md` (next free NNNN). Place
   it in `dips/` for v1.x scope, or `dips/v2.x/` for v2.x scope.
2. Fill in the frontmatter and body.
3. Open a PR titled `DIP-NNNN: <title>`.
4. Status starts at `Draft`. Move to `Review` when you want feedback.
5. After project consensus, change status to `Accepted` and merge.
6. When implementation lands and ships, follow up with a small PR moving
   status to `Final` and adding a "Implementation" link.

## Frontmatter fields

```yaml
---
dip: 0001
title: "Short imperative title"
status: Draft   # Draft | Review | Accepted | Final | Rejected | Withdrawn | Superseded
authors:
  - name@example.com
created: 2026-05-03
updated: 2026-05-03
discussion: <PR or issue link>
implementation: <PR link, set when status=Final>
supersedes: <DIP-NNNN if any>
superseded-by: <DIP-NNNN if this gets replaced>
---
```

## Index

### v1.x

| #    | Title                                                            | Status     |
|------|------------------------------------------------------------------|------------|
| 0001 | URL namespace under `/video`                                     | Superseded by 0005 |
| 0002 | CLI binary is `depin`, nested by line                            | Superseded by 0005 |
| 0003 | Nostr-keyed signed-request envelope for auth                     | Superseded by 0007 |
| 0004 | Pin contributor toolchain via mise                               | Accepted   |
| 0005 | Rebrand to c0mpute.com; three-CLI architecture; transcode is a module | Accepted |
| 0006 | Module model: TOML manifest + subprocess dispatch                | Accepted   |
| 0007 | CoinPay DID is the canonical identity, payment, reputation layer | Accepted   |
| 0008 | UI strategy: CLI-first, simple web, react-blessed TUI, Perry later | Accepted |
| 0009 | Mojo for GPU/kernel-shaped compute (when applicable)             | Accepted   |
| 0010 | Operator-run seed nodes for libp2p Kad-DHT bootstrap             | Accepted   |
| 0011 | No central backend; libp2p + CoinPay are source of truth         | Accepted   |
| 0012 | c0mpute hosts files: Reed-Solomon 10/14, compute-locality value   | Accepted   |
| 0012 | ~~c0mpute is compute-only; storage is BYOS~~ (draft v1)           | Superseded by `0012-storage-plugin.md` |
| 0013 | Position: GPU batch-compute marketplace; 5–8× cheaper niche      | Accepted   |
| 0014 | Public /status page + status-aggregator service                  | Accepted   |
| 0015 | Hosting vertical: censorship-resistant static sites              | Draft      |
| 0017 | Streaming reads: progressive RS reconstruction for sequential workloads | Draft |
| 0018 | secure-chat — end-to-end encrypted p2p messaging plugin           | Draft      |
| 0019 | live-stream — p2p HLS via BitTorrent-style segment swarming       | Draft      |
| 0020 | ctv-ads — decentralized Connected TV ad marketplace               | Draft      |
| 0021 | ads-manager — shared ad operations layer for the ad plugins       | Draft      |
| 0022 | podcasting + podcasts — p2p podcast publishing and listening      | Draft      |
| 0023 | podcast-ads — dynamic ad insertion for p2p podcasts               | Draft      |
| 0029 | ad-generator-agent — every ad type from one URL, generated on c0mpute | Accepted |

### v2.x (`dips/v2.x/`)

| #    | Title                                                            | Status     |
|------|------------------------------------------------------------------|------------|
| 0016 | Abuse policy: CSAM hash blocklist, per-worker opt-in             | Draft      |
| 0024 | Separate the protocol from every hosted service that accelerates it | Draft   |
| 0025 | Signed envelopes and native `did:c0mpute` identity                | Draft      |
| 0026 | Infernet temporal policies (liquid networks) as c0mpute workloads | Accepted   |
| 0030 | `workflow.step` workload and the `c0mpute jobs serve` bridge      | Review     |
| 0031 | Apps: containerised backends with 3x redundancy, git remote       | Review     |
| 0032 | End-to-end encrypted jobs (sealed spec, inputs and results)       | Accepted   |
| 0033 | `container.run`: builds and container jobs, results back, no git  | Review     |
| 0034 | Agent swarms on every node: leased tasks, peer review, paid results | Accepted |
| 0035 | Model router: models and pattern per task, checked, with a receipt | Accepted |
| 0036 | OpenModel v1: training records and reproducible `c0mpute train` runs | Accepted |
| 0037 | Signed app manifests (`c0mpute.manifest/v1`), Experts first      | Accepted   |
| 0056 | Managed fine-tuning: a dataset in, a LoRA adapter trained on a rented GPU | Review |
| 0057 | BitTorrent for c0mpute storage: shared folders, encrypted copies, three seeds | Draft |
| 0058 | Model hosting: c0mpute runs the catalog's open models itself, weights on c0mpute storage | Draft |
| 0059 | Slab chunk store: packed files, an index and synced writes inside one ordinary directory | Draft |
| 0060 | Auto Earn: a two-sided compute broker with fleet-wide spending caps | Draft |
| 0061 | Live node capacity: every node publishes what it has free now     | Draft      |
| 0055 | Sandboxes v2: encrypted snapshots off the row, bigger /work, scoped tokens, processes | Review |
