---
dip: 0036
title: "Layer moderation: network, operator-chosen labelers, space authority"
status: Accepted
authors:
  - anthony@profullstack.com
created: 2026-11-22
updated: 2026-11-30
discussion:
  - https://github.com/profullstack/c0mpute/pull/437
implementation: steps 1-4. Labels + gateway gate = c0mpute-core/src/moderation.rs; cloud-node push check = apps/web/src/lib/chat/moderation.ts; worker replicas + policy_refusal = c0mpute-core/src/hosting/policy.rs (striped sites: hosting/sha_chain.rs; forfeiture: hosting/settle.rs). Step 5 (space authority) is not started.
supersedes:
superseded-by:
---

## Summary

DIP-0016 settles what the *network* blocks: CSAM hashes only, enforced
per worker, published in a public log. It deliberately says nothing about
everything else: phishing kits on free hosting, malware droppers, spam on
a site's board, an off-topic post in a group. Today the answer is
"nothing, or whatever an operator hand-rolls". This DIP fills that gap
without widening DIP-0016's scope, borrowing the layered model AT
Protocol published for its spaces ("Moderation in spaces", atproto.com,
2026-11-20):

1. **L0 Network** - the DIP-0016 CSAM log. Unchanged.
2. **L1 Operator** - each worker and each gateway chooses which
   *labelers* it subscribes to and what it does with each label
   (refuse, warn, ignore). One operator's choice binds only that
   operator's node.
3. **L2 Space authority** - the owner of a name (and so of a site and
   every app under it: `bbs.<name>`, `social.<name>`, ...) moderates
   their own space with roles, space-scoped labels and a reports inbox.
   Space labels stay inside the space; they are never gossiped and no
   worker acts on them.

Removal only flows downward: losing a higher layer removes you from the
lower ones, never the reverse.

## Motivation

- **Free hosting is an abuse magnet.** `hosting_push` publishes a site
  through the shared cloud node at no cost, and `gateway.c0mpute.com`
  serves it on a c0mpute hostname. The first sustained abuse will be
  phishing pages and malware links on that domain, and that domain is
  ours. Its reputation, and CoinPay's banking relationships, carry the
  cost. DIP-0016 can't help, by design: phishing is not CSAM.
- **Workers need a lever short of "carry everything".** DIP-0016's
  argument for worker survival applies to more than CSAM. A home
  operator who doesn't want to serve credential-harvesting kits should
  be able to say so with a config line, not a fork.
- **Name owners need tools.** Moshpit names already get a board
  (`bbs.<name>`) and an AT Proto feed (`social.<name>`). Owners have no
  shared way to hand out moderator roles, take reports, or hide a post
  without taking down the account. Every app reinvents it, or nobody
  moderates.
- **Doing it centrally is the failure DIP-0016 warns about.** A
  c0mpute-run takedown panel for "everything else" would make the
  network the arbiter of X. Pushing decisions to the operator (L1) and
  the space owner (L2) keeps the network neutral.

## Detailed design

### The removal rule

| Removed at | Effect |
|---|---|
| L0 (blocklisted hash) | refused by every enforcing worker; gone wherever enforcement is on |
| Name revoked at the registry | the name stops resolving everywhere; every space under it goes dark |
| L1 (one worker refuses) | that worker drops its replica; the site lives on other replicas (DIP-0015 reconstitution) |
| L1 (one gateway refuses) | that gateway won't serve it; peer gateways and direct fetch still work |
| L2 (owner removes a member) | the member's DID loses access to *that space only*; their identity, names and other spaces are untouched |
| L2 (owner hides or removes content) | gone from the space; the account that posted it stays |

The reverse never holds. A space banning a DID never touches the
registry. A worker refusing a site never revokes its name.

### Labels (L1)

A label is a signed statement by a labeler about a subject. The shape
follows `com.atproto.label` closely enough to bridge later (see
Alternatives):

```json
{
  "kind": "label",
  "ver":  1,
  "src":  "did:...labeler",
  "uri":  "blake3:<object> | blake3:<site_root> | name:<name> | url:<https url>",
  "val":  "phishing",
  "neg":  false,
  "cts":  "2026-11-22T13:00:00Z",
  "exp":  "2026-12-22T13:00:00Z",
  "evidence": "optional opaque ref, e.g. threatcrush:incident-id",
  "sig":  "<labeler signature over the canonical record>"
}
```

- **Signature (v1):** ed25519 over the UTF-8 bytes of a line-framed string,
  so any language can rebuild it without a JSON canonicaliser:
  `c0mpute-label-v1\n<src>\n<uri>\n<val>\n<0|1>\n<cts>\n<exp>`. `src`,
  `uri` and `val` are printable ASCII with no spaces (so no field can smuggle
  a newline); `cts`/`exp` are RFC 3339 UTC to the second
  (`2026-11-22T00:00:00Z`). `sig` is base64url; the labeler's manifest gives
  its raw 32-byte public key in base64url. `evidence` is not signed and is
  display-only.
- A verifier must also check that `uri` names a subject it asked about. A
  valid label for someone else's file must never be replayed onto yours.
- `neg: true` retracts an earlier label with the same `src`/`uri`/`val`.
- `exp` is required for every value except the ones a labeler marks
  `permanent` in its manifest. Reputation goes stale, so labels expire.
- Each labeler publishes a **manifest**: its DID, label values with a
  one-line definition each, its appeal address, and its log URL. A
  labeler's log is append-only and public, the same audit property as
  DIP-0016. Nobody can quietly label a site.

Labelers are not special to the protocol. Anyone with a DID can run one.
c0mpute ships no built-in labeler other than the DIP-0016 log, which is
an L0 source and keeps its own rules.

### Operator policy (L1)

```toml
# c0mpute.toml
[moderation]
labelers = []            # reference-client default: none beyond DIP-0016
# labelers = ["threatcrush.com/labels/v1"]

[moderation.actions]     # per label value; unknown values = ignore
malware  = "refuse"
phishing = "refuse"
spam     = "ignore"
```

Actions:

- **`refuse`**
  - *worker:* reject the `PUT` with `451` and drop held shards on the
    next scan. Emit a `policy_refusal` attestation naming the label, so
    the refusal is not counted as a challenge failure. Accrued payout
    for that object is forfeited, as in DIP-0016. The replica
    reconstitutes on a non-refusing worker. (How the reference client
    does this for hosted sites, where copies are pulled, not `PUT`: see
    "Worker enforcement as built" below.)
  - *gateway:* answer `451` with a page that names the labeler, the
    label value and the labeler's appeal address.
- **`warn`** (gateway only): serve an interstitial with the same
  information and a continue link.
- **`ignore`**: do nothing.

No layer above the operator can force an operator to subscribe to a
labeler. A worker that subscribes to nothing is not slashed and not
de-peered, the same commitment DIP-0016 makes for its blocklist.

### Worker enforcement as built

The reference client's hosting worker (rollout step 4) reads the same
`[moderation]` table as its gateway; `refuse_replicas = false` keeps the
policy to the gateway.

- **Subject.** Hosting workers store blake3 chunks, and v1 labels name a
  file's SHA-256 (`sha256:<hex>`). The worker puts each file of a site
  back together from its local chunks, hashes it, and asks its labelers
  about the hashes (`/query`, in batches; with a scan token small web
  files go to `/scan` first). For a site it holds whole it trusts no
  SHA-256 a publisher states.
- **Striped sites** (over 1 GiB). A worker holds groups of chunks, not
  whole files, so it cannot hash most files. The publisher therefore
  states, for each file of a striped site, its SHA-256 and the SHA-256
  state after every 1 MiB chunk but the last (`sha256`, hex, and
  `sha256_mid`, base64 of 32 bytes per state, in the file's manifest
  entry; the manifest is pinned by the owner-signed record, so the
  statement is the owner's). SHA-256 reads 64-byte blocks and a chunk is
  a multiple of 64 bytes, so each chunk takes the state before it to the
  state after it, and the last chunk, padded, to the hash. Every hosting
  worker checks each chunk it takes against that chain, whatever its
  policy; a worker with a policy asks its labelers about the stated hash
  of every file it holds a chunk of. If every link holds, the stated hash
  is the file's hash. A false one breaks at least one link, and the
  worker holding that chunk finds it: it refuses the site with
  `labeler = "c0mpute:manifest"`, `val = "sha256-mismatch"` and the
  chunk named in the refusal (`"chunk": "<blake3>"`). A worker with a
  policy that holds other groups of that version checks the claim itself
  by fetching that one chunk and, if it stands, refuses too; a claim is
  never taken on the peer's word. A mismatch refusal is never lifted.
  Backward compatible: older nodes ignore the new manifest fields and the
  `chunk` field, sites up to 1 GiB keep the manifest older nodes write,
  and a striped manifest without stated hashes (published before them,
  or a file over 64 GiB, whose states would not fit its manifest part) is
  judged only on the files a worker holds whole.
- **Persisted.** A worker keeps its refusals on disk, so after a restart
  it does not fetch a refused site again only to refuse it again.
- **When.** Hosted sites are pulled by the worker, so there is no `PUT`
  to answer `451`: a new copy is judged after its chunks arrive and
  before it is held or announced, and a refused one is deleted. Held
  copies are judged again every `recheck_secs`; one that became labelled
  is let go like a surplus copy (announced first, deleted one holder TTL
  later, so a challenger with a stale view is still answered).
- **`policy_refusal`.** The worker gossips its refusals on the hosting
  topic with every holding announcement:

  ```json
  { "t": "policy_refusal",
    "refusals": [ { "site_id": "<site>", "manifest": "<blake3 of the version>",
                    "labeler": "did:web:threatcrush.com", "val": "phishing" } ] }
  ```

  It is the refuser's own statement (gossip messages are signed by their
  source) and replaces what that peer said before; a refusal that stops
  being repeated lapses with the holder TTL. On receipt, the peer is not
  a holder of that version, not a candidate for it (the next ranked node
  takes the copy) and therefore never challenged for it, so a refusal
  produces no failed receipt. Nodes that predate the message skip it.
- **What the owner sees.** A count of refusing replicas per labeler and
  label value: `refused` / `refused_by` on `GET /hosting/v1/sites`, the
  `refused:` line of `hosting publish`, and `hosting_push_status`. Peers
  are never named.
- **Lifting.** When the labels behind a refusal are retracted (`neg`) or
  expire, the worker stops announcing it and is a candidate again.
- **Fail open.** Labelers that do not answer never stop a copy; a
  refusal already made stands while its label is unexpired.
- **Forfeiting accrued payout.** Every node logs when it first and last
  heard each (site, holder) refuse the site's current version. Settlement
  pays a holder nothing for a window its refusal overlaps, so passes it
  earned earlier in that window are forfeited (`forfeited: true` on
  `GET /hosting/v1/dues`). Windows already settled are not clawed back.

Left for later:

- *Striped files without stated hashes* (manifests from before them, and
  files over 64 GiB) are judged only where a worker holds them whole.
  Labels on a `blake3:` subject would cover them; v1 labelers issue
  `sha256:` only.
- *The storage role's object `PUT`* (DIP-0015 shards) is not gated.

### The canonical gateway and the shared cloud node

`gateway.c0mpute.com` and the shared cloud node behind free
`hosting_push` are operated by us, so they get an L1 policy like any
other operator:

- Subscribe to the ThreatCrush labeler (below) for `malware`,
  `phishing` and `cryptominer`, all `refuse`.
- Run the check at `hosting_push` time (the push is refused, with the
  reason) and at serve time (a label can arrive after the push).
- Publish the gateway's own action log: every subject refused, which
  label, when, and when it was lifted.

This is one gateway's policy, not network policy. Peer gateways, direct
fetch and paid replicas on other workers are unaffected. That honesty is
what keeps DIP-0016's narrow promise intact.

### ThreatCrush as the first labeler

ThreatCrush already runs CrushAV hash reputation and IP/domain
reputation. It publishes a labeler manifest and log with:

- `malware` - an object hash hits CrushAV.
- `phishing` - a site root or URL matches phishing reputation or page
  heuristics.
- `cryptominer` - in-browser mining script detected.

Appeals go to ThreatCrush's address in the manifest, and a reversal is a
`neg` label in its log. Building the labeler endpoint is ThreatCrush
work and gets a ThreatCrush issue. This DIP only fixes the record format
it must emit.

### Space authority (L2)

A **space** is a name plus everything served under it: the site, and any
app keyed to the name (`bbs.<name>`, `social.<name>`, future ones). The
**space authority** is the owner DID on the name's latest
`name_pointer` record (DIP-0015 name layer, Moshpit names alike).

The authority signs a **roles record**, stored in the space:

```json
{
  "kind": "space_roles",
  "space": "name:<name>",
  "roles": {
    "did:...alice": ["label", "read_reports", "resolve_reports"],
    "did:...bob":   ["label"]
  },
  "cts": "2026-11-22T13:00:00Z",
  "sig": "<owner signature>"
}
```

The three default roles are the ones atproto defines for groups:

- **`label`** - apply a space label to a post, file or member.
- **`read_reports`** - see the reports inbox.
- **`resolve_reports`** - act on a report: hide or remove content,
  remove a member, dismiss.

The owner holds all roles implicitly and can always revoke.

**Space labels** use the label shape above with
`src = <role-holder DID>` and are stored in the space's own store, not
in any public log. Apps in that space must honor them. Workers and
gateways ignore them by design: publishing even *references* to a
space's moderation would leak the space. This is the one place where
labels are deliberately not public, and it is safe because space labels
have no effect outside the space.

**Reports** go to `POST /.well-known/c0mpute/report` on any gateway
route for the name, or to an app's own report button. The body is
encrypted to the space authority's key, and the gateway forwards it
without reading or storing it. It lands in the space's reports queue,
where `read_reports` holders see it.

**Removal inside a space** happens in the apps: tsbb hides a post or
bans a DID from `bbs.<name>`, pit-social drops a DID from the
`social.<name>` feed, and a static site removes a path by publishing a
new site root. None of it reaches L1 or L0.

### Failure modes covered

- *A labeler goes rogue or gets compromised.* Its log is public,
  operators unsubscribe, and labels expire.
- *A labeler goes offline.* Operators keep the last good copy of the
  log until `exp`, then drop the labels. Content fails open, not closed.
- *Someone abuses the space report endpoint.* Reports are rate-limited
  per source at the gateway. The gateway never decrypts them, so a
  flood costs the space owner triage time, not privacy.
- *The owner loses their key.* Recovery follows the owner DID's own
  recovery path (DIP-0007). Moderation can't outlive ownership.

## Alternatives considered

**Add categories to the DIP-0016 blocklist.** This is the simplest
route, and it is exactly the scope creep DIP-0016 names as its failure
mode. It would make c0mpute the arbiter of phishing, then spam, then
whatever is next. Rejected.

**A c0mpute-run takedown desk.** DIP-0016 already rejected it for the
same reasons: a single point of pressure, and it turns the company into
a censor.

**Adopt atproto space and label lexicons directly.** This is
attractive, since pit-social already speaks AT Proto. But the group
standard behind spaces (opensocial.group) is still a proposal, and the
atproto post defines no lexicons for space roles or reports. Deferred.
The label record above keeps atproto's field names (`src`, `uri`,
`val`, `neg`, `cts`, `exp`, `sig`) so a bridge stays cheap once that
work settles.

**Gateway-only enforcement (no worker policy).** Simpler, but it
leaves home operators with no lever. Workers carry the storage risk, so
they get the choice.

## Migration & rollout

1. **Label record + manifest + verification library**
   (`c0mpute-host::labels`). Nothing enforces yet.
2. **ThreatCrush labeler** goes live with `malware`, `phishing` and
   `cryptominer` (a ThreatCrush issue).
3. **Canonical gateway and shared cloud node** honor it, at push and at
   serve time, with the action log published. This is the step that
   matters most and should come first after 1-2.
4. **Worker `[moderation]` config** in the reference client. The
   default stays empty, so nothing changes for anyone who doesn't opt
   in. *Implemented for hosted sites (#444), striped ones through stated
   SHA-256 chains, with accrued payout forfeited: see "Worker
   enforcement as built" for what it does and what it leaves out.*
5. **Space authority:** roles record, report endpoint and queue, first
   in tsbb (`bbs.<name>`) and pit-social (`social.<name>`).

Revert path: steps 3 and 4 are config. Emptying `labelers` returns a
node to today's behavior. No data migration.

## Resolved questions

Settled when the DIP was accepted (2026-11-22):

- **Reference-client default:** empty. Labelers are pure opt-in for
  third-party workers. The nodes we operate (canonical gateway, shared
  cloud node) subscribe to ThreatCrush, as described above.
- **Marking refusing workers:** yes. `hosting_push_status` shows a
  site owner how many replicas refused under policy, and which labeler
  and value caused it. Refusing workers are not named publicly.
- **Shared core vocabulary:** yes, four values with fixed meanings
  that every labeler should use when they apply: `malware`, `phishing`,
  `cryptominer`, `spam`. Labelers may add their own values beyond these.
- **Reports for a static site:** delivered to the space authority's
  c0mpute DM inbox (`c0mpute dm`), encrypted to the owner DID.
- **atproto interop:** bridge later. Revisit when opensocial.group
  publishes lexicons for roles and reports. The label field names
  already match.

## Out of scope

- Anything DIP-0016 covers (CSAM), which stays at L0 with its own rules.
- Name registry policy: when a Moshpit or c0mpute name can be revoked
  belongs to the registry, not here.
- `private` tier plaintext, which nobody but the key holder can see,
  same as DIP-0016.
- Copyright and DMCA, a matter between the customer and the rights
  holder. A labeler *may* define such a value, and an operator *may*
  subscribe, but the protocol takes no position.
- Automated reporting to authorities, which stays operator-initiated as
  in DIP-0016.
