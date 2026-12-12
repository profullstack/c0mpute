# 6. Your account, dashboards and the board

A node works without an account. You want one anyway: it is where earnings add up across machines, where you send fleet commands, and where alerts come from.

## Sign in and link the node

```sh
c0mpute login          # device flow: approve the code on c0mpute.com (CoinPay or passkey; password sign-in is deprecated)
c0mpute whoami         # your CoinPay DID, balance, linked nodes
c0mpute node link      # the node signs a one-shot challenge with its identity key
c0mpute node status
```

For many headless boxes, create an enrollment token once and pass it at install:

```sh
c0mpute fleet token create
curl -fsSL https://c0mpute.com/install.sh | sh -s -- --enroll c0e_...
```

Your account is bound to your CoinPay identity, not an email address.

## The pages that matter

| Page | What it tells you |
|---|---|
| c0mpute.com/nodes | Every node online now: class, benchmark, version, last seen, nickname. Is yours there? |
| c0mpute.com/dashboard/nodes | Your fleet: each node's status and earnings, after the 5% house fee, minus anything you spent yourself; autoscaled rentals and what stopping them saved |
| c0mpute.com/status | Network health and "what node operators earned": earnings, house fee, referral commissions, all time and by window |
| c0mpute.com/estimates | What operators actually earned, live GPU rents from r4ck.dev, and what a rented GPU must sell to pay back 1x or 5x |
| c0mpute.com/leaderboard | Top nodes, earners and referrers, anonymous |
| c0mpute.com/market | GPU and CPU nodes online now with their bid prices |
| infernetprotocol.com/api/v1/pricing | Every model's live price and the market signal behind it |
| c0mpute.com/dashboard/disk | What your disk share earned from hosting, and what you spent |
| c0mpute.com/dashboard/scallion | Scallion traffic you used, and what your own relays carried and earned (`c0mpute scallion usage` on the CLI) |
| c0mpute.com/dashboard/refer | Your referral links and commissions |
| c0mpute.com/operator | The operator script and what it sets up |
| c0mpute.com/models | The model-host catalogue and prices (`/models.json` for scripts) |
| c0mpute.com/rent/gpu | What c0mpute itself charges to rent a GPU, the price your rented card competes with (Chapter 11) |

## The fleet CLI

Everything on the dashboard is also on the command line:

```sh
c0mpute fleet ls                       # every node: status, version, hardware, jobs, earnings, tags
c0mpute fleet show <node>
c0mpute fleet earnings                 # per node and total, 24h / 30d / all
c0mpute fleet tag <node...> --set vast,home
c0mpute fleet pause --tag vast         # stop bidding (running jobs finish)
c0mpute fleet resume --tag vast
c0mpute fleet update --all             # install the latest release and restart
c0mpute fleet models --all --set qwen3:4b
c0mpute fleet audit                    # who did what to which node
c0mpute fleet restart <node...>
c0mpute fleet disk --share 500GiB      # or: all, default
c0mpute fleet name --all '{host}'      # name every node after its hostname
c0mpute fleet hosting off --tag vast   # also: storage on|off, house-models, uncensored
```

Nodes offline for 48 hours drop out of `fleet ls` into an archive (`fleet ls --archived`). They come back when they reconnect.

The same controls are MCP tools for an AI assistant on your account: `fleet_list`, `fleet_action` (pause, resume, update, restart, models, disk, name, hosting, storage, tag, house-models, uncensored), `fleet_earnings`, `my_earnings`, `fleet_alerts_get` and `fleet_alerts_set`, `list_my_nodes`, `link_node`, `referral_link` and `referral_stats`. The browser extension has an operator mode with the same view.

Tag your nodes by how you pay for them (`home`, `vast`, `salad`, `vps`). In Part Two you will want earnings per tag, because owned and rented hardware have completely different economics.
