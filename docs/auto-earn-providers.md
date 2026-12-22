# Auto Earn: the seven markets

What each market is, what the operator sets up once, and what the adapter can do. Read
[auto-earn.md](auto-earn.md) first.

Everything here was read from the providers' official documentation and terms on
**2026-12-22**. **No adapter has been run against a live account**: the contract tests
use fixtures derived from documentation (and, for Storj, from the open-source response
structs), listed with their sources in
`node/crates/c0mpute-auto-earn/tests/fixtures/<market>/README.md`. Every market is
labeled unverified until a canary qualifies it.

Statuses in the tables below:

| Status | Meaning |
|---|---|
| live | qualified by a canary and allowed to write (none today) |
| observe-only | reads provider state; never writes |
| disabled | implemented against the documented interface; off until the market is qualified |
| blocked | the provider has no supported way to do this, or its terms forbid it |

## Setup, per market

Setup is always the operator's, once: create the provider account, pass its identity
checks, install its software, and tell c0mpute which machine may be offered there
(`c0mpute markets setup --resource ...`). c0mpute never creates accounts, never buys or
bonds stake, never tops up a balance.

### Livepeer

* **Software:** `livepeer/node` v1.0.14. `go-livepeer` is archived and unsupported since
  2026-11-30; the adapter does not target it.
* **Operator setup:** run an orchestrator with its own address, registered and in the
  active set (top 100 by stake; LPT self-bond). The adapter checks eligibility and never
  bonds stake.
* **Paid in:** ETH from winning tickets on Arbitrum, to the operator's own address. LPT
  inflation rewards are tracked apart and never counted as cash.
* **Today:** observe-only. The node documents no way for an outside controller to change
  a runner's price or capacity (the heartbeat is the runner's own; a config change needs
  a restart that ends every session). Exporting to Livepeer needs c0mpute itself to act
  as a Livepeer runner; that is not built.
* **Buying:** a self-run signer with a TicketBroker deposit as the hard cap. Hosted
  gateways forbid resale and are never used. Session creation needs a payment loop the
  adapter does not implement.

### Vast.ai

* **Software:** the official `vastai` CLI 1.15.1 and Vast's host daemon.
* **Operator setup:** a separate, identity-verified host account; the host daemon on a
  dedicated machine the operator owns; an API key scoped to `machine_read` and
  `machine_write`; `c0mpute markets setup --resource host=vast --external-id
  host=vast:<machine id>`.
* **Paid in:** USD, weekly, at least 20 USD, by Wise, PayPal or Stripe, to the operator.
* **Rules that bind:** the whole machine is listed, so the whole machine is reserved
  first; every offer carries an end date; a rental runs to its end date and is never
  evicted; repricing never changes an existing contract; only hardware the operator owns.
* **Open point:** Vast's terms bar automated access "except as expressly authorized in a
  separate written agreement" while documenting the host CLI and API. Confirm in writing
  before qualifying.
* **Buying: blocked.** The terms (2026-09-01) limit use to internal business purposes and
  forbid service-bureau use.

### Akash

* **Software:** provider services v0.17.0 on a Kubernetes cluster, node v2.4.1, the `akt`
  CLI.
* **Operator setup:** a provider with a domain and the documented ports, registered on
  chain.
* **Paid in:** per-block lease settlement on chain to the provider address. Each open bid
  locks a 0.5 AKT deposit: set `max_locked_collateral_usd` to allow it.
* **Rules that bind:** the price is a bid-price script applied by redeploying the provider
  chart, not a per-offer call; an active lease is never closed on a price move.
* **Buying:** with a self-custody wallet on chain, never the managed Console (its terms
  forbid resale). The deployment's escrow deposit is the hard cap.

### Golem

* **Software:** yagna v0.18.2, `golemsp`, ya-runtime-vm. x86-64 Linux with `/dev/kvm`.
  CPU only: the NVIDIA runtime is experimental and is never advertised.
* **Paid in:** GLM on Polygon to the node's account, after an agreement ends.
* **Rules that bind:** a price change needs a provider restart and applies to new
  agreements only. No graceful drain is documented, so the adapter writes the new price
  and reads it back but does not restart the provider.
* **Buying: blocked.** Requestor allocations are not an enforced cap, and a clause on
  redistributing received resources is unverified.

### Render Network

* **Software:** a GUI client sent by the Render team after waitlist approval.
* **Today:** observe-only at most. There is no documented operator API, CLI, bidding or
  availability interface; the price per tier is set by the network. Enrollment may be
  queued: the adapter reports it once and rechecks. It never drives the GUI and never
  invents an endpoint.
* **Buying: blocked.** Job submission by API is granted by whitelist only.

### Storj

* **Software:** storagenode v1.168.0 on a dedicated, persistent, non-SMR disk.
* **Opt-in:** separate and long term: `[auto_earn.storage] enabled = true`.
* **Paid in:** USDC on Ethereum, monthly, at rates Storj sets (1.35 USD per TB-month
  stored, 1.00 per TB egress, 1.00 per TB audit and repair as of 2026-09-01). 75%, 50%
  and 25% are held back in months 1-3, 4-6 and 7-9; half returns at month 16 and the rest
  on graceful exit.
* **Rules that bind:** there is no price control, so the engine only decides admission.
  Occupied disk is never rotated into other work. Pause and disable keep the node
  serving. A graceful exit takes about 30 days, cannot be cancelled, needs a minimum node
  age and runs only under an explicit operator policy
  (`[auto_earn.storage] allow_graceful_exit`). Entrusted data is never deleted.
* **Buying: blocked.** Billed in arrears with no customer-set hard cap; resale needs a
  partner agreement; object storage is never offered as host disk.

### Salad

* **Software:** the Salad desktop client 1.9.32 (Windows; Linux is a closed beta).
* **Today:** observe-only at most. No CLI or API is documented; automating the GUI is
  unsupported and the Chef terms forbid commercial or third-party use. Salad Balance is
  reward points with no cash value: projected earnings, balance and verified cash
  redemptions are recorded apart, and Salad is excluded from cash optimization.
  Bandwidth sharing and mining are never in the default workload list.
* **Buying (SaladCloud): blocked.** Reselling raw compute is prohibited, the prepaid
  balance is not a hard cap, and nodes are interruptible.

## Capability matrix

Generated from the adapters (`c0mpute markets list --json` gives the same data). A test
fails if this table and the code disagree.

<!-- capability-matrix:start -->
### livepeer (`livepeer`)

Pinned: livepeer/node v1.0.14. **Unverified**: no canary evidence.

| Operation | As supplier | As buyer |
|---|---|---|
| probe | observe-only: livepeer version; GET /metrics (livepeer_build_info), /healthz, /readyz on the metrics listener; GET /discovery | blocked: probe and health describe the orchestrator; signer readiness and the TicketBroker ceiling are reported by the demand inventory |
| capabilities | observe-only: static, from the livepeer/node documentation | observe-only: static, from the livepeer/node documentation |
| inventory | observe-only: GET /discovery on the orchestrator lists its ready runners with capacity and price | observe-only: signer /readyz and /metrics (livepeer_signer_deposit_eth, livepeer_signer_reserve_eth): the TicketBroker ceiling |
| quote | observe-only: GET /discovery on a standalone discovery service lists other orchestrators' runner prices | observe-only: GET /discover-orchestrators on our own signer lists runners, capacity and prices |
| plan | blocked: this adapter makes no write on Livepeer, so there is nothing to plan or reconcile | blocked: opening and paying for a session needs the request headers Livepeer-Payer-Address, Livepeer-Payment and Livepeer-Segment, which the transport contract cannot carry, and a payment loop for the life of the session; signer price limits do not cap cumulative spending |
| publish | blocked: a runner's price_info and capacity are set only by the runner's own periodic POST /runners/heartbeat snapshot (strictly increasing seq, runner-scoped credential) or by the RunnerConfig file read at startup; no documented read returns the seq, runner_url or session_ids needed to send that snapshot from outside the runner, and an orchestrator restart ends all sessions | blocked: opening and paying for a session needs the request headers Livepeer-Payer-Address, Livepeer-Payment and Livepeer-Segment, which the transport contract cannot carry, and a payment loop for the life of the session; signer price limits do not cap cumulative spending |
| amend | blocked: a runner's price_info and capacity are set only by the runner's own periodic POST /runners/heartbeat snapshot (strictly increasing seq, runner-scoped credential) or by the RunnerConfig file read at startup; no documented read returns the seq, runner_url or session_ids needed to send that snapshot from outside the runner, and an orchestrator restart ends all sessions | blocked: opening and paying for a session needs the request headers Livepeer-Payer-Address, Livepeer-Payment and Livepeer-Segment, which the transport contract cannot carry, and a payment loop for the life of the session; signer price limits do not cap cumulative spending |
| withdraw | blocked: POST /runners/{runner_id}/unregister ends the runner's sessions; the documented graceful path is the runner omitting the app from its own heartbeat, which the adapter cannot send (see publish) | blocked: opening and paying for a session needs the request headers Livepeer-Payer-Address, Livepeer-Payment and Livepeer-Segment, which the transport contract cannot carry, and a payment loop for the life of the session; signer price limits do not cap cumulative spending |
| obligations | observe-only: GET /metrics: livepeer_runner_sessions{state} per app registration | blocked: the signer has no documented endpoint that lists the sessions or payments made with its key |
| drain | blocked: a drain starts when the runner's own heartbeat omits the app (DrainTimeout, 12 hours at most); the adapter cannot send that heartbeat (see publish) | blocked: opening and paying for a session needs the request headers Livepeer-Payer-Address, Livepeer-Payment and Livepeer-Segment, which the transport contract cannot carry, and a payment loop for the life of the session; signer price limits do not cap cumulative spending |
| receipts | blocked: winning tickets and redemptions are listed by `livepeer orchestrator redemptions`, whose output format is not documented; the redemption metrics are approximate counters that reset on restart; LPT rewards and fees come from `livepeer chain ... --output json`, whose field names are not documented | blocked: the signer has no documented endpoint that lists the sessions or payments made with its key |
| reconcile | blocked: this adapter makes no write on Livepeer, so there is nothing to plan or reconcile | blocked: opening and paying for a session needs the request headers Livepeer-Payer-Address, Livepeer-Payment and Livepeer-Segment, which the transport contract cannot carry, and a payment loop for the life of the session; signer price limits do not cap cumulative spending |
| health | observe-only: GET /healthz and /readyz on the orchestrator metrics listener | blocked: probe and health describe the orchestrator; signer readiness and the TicketBroker ceiling are reported by the demand inventory |

### vast (`vast`)

Pinned: vastai CLI 1.15.1. **Unverified**: no canary evidence.

| Operation | As supplier | As buyer |
|---|---|---|
| probe | observe-only: vastai --version, show machines --raw, search offers per machine | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| capabilities | observe-only: static, from the documentation read on 2026-12-22 | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| inventory | observe-only: show machines --raw (id, name) plus search offers 'machine_id=ID verified=any rentable=any' | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| quote | observe-only: search offers with documented query fields; price field dph | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| plan | observe-only: the list machine argv, not executed | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| publish | disabled: vastai list machine ID --price_gpu ... --end_date <unix>, then read back; disabled until a canary qualifies this market | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| amend | disabled: vastai list machine ID again; existing rental contracts keep their terms; disabled until a canary qualifies this market | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| withdraw | disabled: vastai unlist machine ID, then read back; running rentals are reported, never evicted; disabled until a canary qualifies this market | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| obligations | observe-only: open listing (non-binding) and offers not rentable (binding) from search offers | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| drain | disabled: vastai unlist machine ID for machines this adapter listed; rentals run to their end; disabled until a canary qualifies this market | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| receipts | observe-only: show earnings (per_day) and show invoices-v1 --invoices (payouts) | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| reconcile | observe-only: read back by machine id; a listing carries no operation label | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |
| health | observe-only: show machines --raw answers | blocked: Vast.ai terms (2026-09-01) limit use to internal business purposes, forbid service-bureau use and require a written agreement for automated access; no enforceable spending cap |

### akash (`akash`)

Pinned: akt 1.1.1, provider 0.17.0. **Unverified**: no canary evidence.

| Operation | As supplier | As buyer |
|---|---|---|
| probe | observe-only: akt version, akt query provider <addr>, GET https://<host>:8443/status | observe-only: akt version |
| capabilities | observe-only: static, from the documentation read on 2026-12-22 | observe-only: static, from the documentation read on 2026-12-22 |
| inventory | observe-only: cluster capacity from the provider status JSON | blocked: a tenant holds no inventory on Akash |
| quote | blocked: no documented read of comparable bid prices: bids exist only per order (akt query market bid <dseq>), and the public price views (akt console gpu, the marketplace REST API) belong to the managed Console, which is not used | blocked: bids for an order exist only after a deployment is created, which locks a deposit and pays fees: no free price read is documented outside the managed Console |
| plan | observe-only: the helm upgrade ... --set bidpricescript=<base64> call, not executed | observe-only: the akt deploy call with its deposit, not executed |
| publish | blocked: price is set by redeploying the provider chart; no documented per-resource reprice call | disabled: akt deploy <sdl> --deposit <cap> --bid-select ... --yes -o jsonl; the escrow deposit bounds provider payments; disabled until a canary qualifies this market |
| amend | blocked: price is set by redeploying the provider chart; no documented per-resource reprice call | blocked: a lease's price is fixed when it is created; changing it means closing the deployment and deploying again |
| withdraw | disabled: akt tx market bid close for an open bid only; an active lease is never closed automatically; disabled until a canary qualifies this market | disabled: akt close <dseq>, then read back that the deployment and its escrow are closed; disabled until a canary qualifies this market |
| obligations | observe-only: akt query market lease --by provider <addr> active | observe-only: akt query deployment active |
| drain | blocked: no documented provider setting stops bidding (cordon); the documented controls are price and attributes by helm upgrade | blocked: nothing to drain as a tenant: a deployment is closed with withdraw |
| receipts | observe-only: withdrawn amounts of closed leases; the denomination is read from each record | observe-only: escrow transferred on closed deployments; the denomination is read from each record |
| reconcile | observe-only: bid state by owner/dseq/gseq/oseq | observe-only: by dseq; after an uncertain deploy, by the new active deployment |
| health | observe-only: GET https://<host>:8443/status | observe-only: akt version answers |

### golem (`golem`)

Pinned: yagna v0.18.2. **Unverified**: no canary evidence.

| Operation | As supplier | As buyer |
|---|---|---|
| probe | observe-only: golemsp status: service, version, VM, driver, wallet and payment network | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| capabilities | observe-only: static, from the Golem provider documentation | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| inventory | observe-only: golemsp settings show: shared cores, memory, disk and the price per preset | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| quote | blocked: no documented interface returns other providers' prices: the provider docs point to the Golem Network Stats web page, whose API is not documented | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| plan | observe-only: the golemsp settings set argv a price change would run | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| publish | disabled: golemsp settings set --starting-fee --env-per-hour --cpu-per-hour, read back with golemsp settings show; applies at the next provider restart; disabled until a canary qualifies this market | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| amend | disabled: golemsp settings set --starting-fee --env-per-hour --cpu-per-hour, read back with golemsp settings show; applies at the next provider restart, to new agreements only; disabled until a canary qualifies this market | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| withdraw | blocked: no documented way to stop offering without stopping the provider; `golemsp stop` is not a graceful drain and is never called by the adapter | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| obligations | observe-only: GET /market-api/v1/agreements?state=Approved | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| drain | blocked: no graceful drain command is documented for a provider | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| receipts | observe-only: GET /payment-api/v1/invoices, /payments and /providerAccounts | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| reconcile | observe-only: golemsp settings show: the current price (settings carry no operation id) | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |
| health | observe-only: golemsp status: Service is running, VM valid, Driver Ok | blocked: buying on Golem is blocked: a requestor allocation is not an enforced spending cap (only a dedicated wallet's balance bounds spend) and the resale clause of the User Interaction Guidelines is unverified |

### render (`render`)

Pinned: Render Network node client (version unpublished; sent by the Render team after approval). **Unverified**: no canary evidence.

| Operation | As supplier | As buyer |
|---|---|---|
| probe | observe-only: the enrollment state the operator recorded and the documented rndr-config.ini, read by the node layer; nothing is read from Render | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| capabilities | observe-only: static: observe-only | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| inventory | blocked: no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| quote | blocked: no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| plan | blocked: no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network; automating the GUI client is unsupported automation and is not done | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| publish | blocked: no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network; automating the GUI client is unsupported automation and is not done | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| amend | blocked: no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network; automating the GUI client is unsupported automation and is not done | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| withdraw | blocked: no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network; automating the GUI client is unsupported automation and is not done | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| obligations | blocked: no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| drain | blocked: no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network; automating the GUI client is unsupported automation and is not done | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| receipts | blocked: no documented read of node rewards: the documentation says to watch the payout wallet on a block explorer, which is not a provider interface | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| reconcile | blocked: no documented node-operator API, CLI, bidding or availability interface; job price per tier is set by the network | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |
| health | blocked: no documented health interface: the node client is a GUI application with no documented status API or CLI | blocked: job submission API access is granted by whitelist only and the Render Network terms could not be read; the Dispersed user terms forbid third-party access and commercial use |

### storj (`storj`)

Pinned: storagenode v1.168.0 (2026-12-15). **Unverified**: no canary evidence.

| Operation | As supplier | As buyer |
|---|---|---|
| probe | observe-only: GET /api/sno/ on the node's local console API (read from the open-source server; not in the documentation) | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| capabilities | observe-only: static: read-only against the node's local console API | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| inventory | observe-only: GET /api/sno/ diskSpace and GET /api/sno/satellite/{id} | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| quote | observe-only: GET /api/sno/satellites/{id}/pricing: the fixed payout rates, converted to an hourly figure for the stored bytes | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| plan | blocked: payout rates are set by Storj; there is no price or bidding interface; enrolling a disk is a separate long-term operator opt-in done at node setup, not an automatic action | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| publish | blocked: payout rates are set by Storj; there is no price or bidding interface; enrolling a disk is a separate long-term operator opt-in done at node setup, not an automatic action | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| amend | blocked: payout rates are set by Storj; there is no price or bidding interface; enrolling a disk is a separate long-term operator opt-in done at node setup, not an automatic action | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| withdraw | blocked: leaving Storj means graceful exit, which takes about 30 days, cannot be cancelled and needs a minimum node age; it is run only by an explicit operator exit policy, never automatically, and occupied disk is never deleted | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| obligations | observe-only: GET /api/sno/satellite/{id}: one stored-data obligation per satellite holding data | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| drain | blocked: a storage node has no drain: pausing or disabling Auto Earn keeps the node serving its stored data; leaving Storj means graceful exit, which takes about 30 days, cannot be cancelled and needs a minimum node age; it is run only by an explicit operator exit policy, never automatically, and occupied disk is never deleted | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| receipts | observe-only: GET /api/heldamount/paystubs, /periods, /payout-history and /api/sno/estimated-payout | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| reconcile | blocked: enrolling a storage node is a one-time operator setup; Auto Earn writes nothing to Storj, so there is no operation to reconcile | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |
| health | observe-only: GET /api/sno/: reachable, up to date and a recent lastPinged | blocked: Storj object storage is billed in arrears with no customer-set hard spending cap, and reselling it requires a partner agreement; object storage is never offered as host disk |

### salad (`salad`)

Pinned: Salad app 1.9.32 (2026-12-15). **Unverified**: no canary evidence.

| Operation | As supplier | As buyer |
|---|---|---|
| probe | observe-only: what the operator recorded at setup; nothing is read from Salad | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| capabilities | observe-only: static: observe-only | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| inventory | blocked: the Salad client has no documented CLI or API, so nothing is read from Salad; only what the operator records is reported | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| quote | observe-only: the operator-supplied estimate only, as reward points; nothing is read from Salad | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| plan | blocked: the Salad client has no documented CLI or API; automating its GUI is unsupported automation and the Chef terms forbid commercial or third-party use | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| publish | blocked: the Salad client has no documented CLI or API; automating its GUI is unsupported automation and the Chef terms forbid commercial or third-party use | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| amend | blocked: the Salad client has no documented CLI or API; automating its GUI is unsupported automation and the Chef terms forbid commercial or third-party use | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| withdraw | blocked: the Salad client has no documented CLI or API; automating its GUI is unsupported automation and the Chef terms forbid commercial or third-party use | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| obligations | blocked: the Salad client has no documented CLI or API, so nothing is read from Salad; only what the operator records is reported | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| drain | blocked: the Salad client has no documented CLI or API; automating its GUI is unsupported automation and the Chef terms forbid commercial or third-party use | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| receipts | observe-only: operator-supplied balance snapshots (points, no USD) and verified cash redemptions; nothing is read from Salad | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| reconcile | blocked: the Salad client has no documented CLI or API, so nothing is read from Salad; only what the operator records is reported | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
| health | blocked: the Salad client has no documented CLI or API, so nothing is read from Salad; only what the operator records is reported | blocked: SaladCloud terms forbid reselling raw compute; the prepaid balance is not a hard cap (overage is invoiced); nodes are interruptible |
<!-- capability-matrix:end -->
