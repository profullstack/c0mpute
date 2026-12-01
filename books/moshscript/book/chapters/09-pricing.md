# Pricing and your balance {#ch-pricing}

## The price

Every `$()` and `net.exec` on the network costs:

> **$0.001 per run, plus $0.0001 per second** of run time, rounded up to whole seconds, at least one.

`echo hi` costs $0.0011. A command that runs for 30 seconds costs $0.0040. A thousand one-second commands cost $1.10. There is no subscription and no minimum; you pay for what ran, from your c0mpute balance.

The price card is public and live, and `net.price()` reads it:

{{example 09-price}}

The second half of that output is the **cap**. Every network command carries a spend cap, `maxUsd` (default **$0.01**, at most **$5**), and the timeout is cut so the cap can never be passed:

```
longest run = min(timeout, 600 s, floor((maxUsd - 0.001) / 0.0001))
```

With the default cap a command can run for at most 90 seconds, even if you ask for a 300-second timeout. Raise the cap with `--exec-max-usd 0.05`, `$.config({ maxUsd: 0.05 })` or `{ maxUsd: 0.05 }` on one call when a command needs longer. The run time c0mpute bills is the time the host reports for the container, which includes starting and removing it (about a second on top of your command's own time).

## When you are charged

c0mpute's rule is **nothing is charged if nothing ran**:

- Charged: the container started. Any exit code counts, including a non-zero exit and a timeout (exit 137).
- Not charged: the request was refused (bad option, cap too low, no balance), no host took the job within 30 seconds, the image or container failed to start, or the host disappeared before reporting.

The charge happens once, after the run, with an idempotency key per job, so a host reporting twice never charges twice. The output is released only after the charge succeeds. Before a job is queued, c0mpute checks that your balance covers its cap; if the balance runs out between the check and the charge, the job ends `unpaid` and its output is dropped (and moshscript throws).

`ai()` on the c0mpute engine is billed by the c0mpute chat API at its own prices, from the same balance. It does not use the exec price card.

## See the bill before you run: --dry-run

`--dry-run` prints, for every network command, the image, the cap, the longest it could run and the cheapest it could cost, and runs nothing (Chapter 6 has the full example):

```text
  ⚡ $(python3 -V) → would run on the c0mpute network (image alpine, cap $0.01, up to 90s, from $0.0011)
```

Multiply the number of commands by the cap for the worst case. For a loop, the dry run shows you how many times it would go around.

## Staying under a budget

`$.last.cost_usd` and `balance_usd` come back on every result, so a script can keep its own books. This one stops a batch before the next job could take it over budget, using the same formula c0mpute bills with:

{{example 09-budget}}

On the house account every job was billed `$0`, so the "billed" column is zero; the "list" column is what a paying account is charged for the same runs, and it is what the budget counts. Three jobs fit under half a cent with a 0.2-cent cap each, and the script stopped before the fourth.

## Topping up

Your balance lives on your c0mpute.com account; add to it from the account page. When a request is refused for balance, the error message carries a top-up link:

```text
moshscript: network exec refused (HTTP 402 insufficient_balance): ... (top up: https://c0mpute.com/...)
```

## What things cost, roughly

| job | typical run time | cost |
|---|---|---|
| `uname`, `echo`, `date`, a small `awk` | 1 s | $0.0011 |
| a Python or Node one-liner | 1 to 3 s | $0.0011 to $0.0013 |
| `apk add` a package, then use it (network on) | 3 to 8 s | $0.0013 to $0.0018 |
| fetch a page and strip it to text | 2 to 6 s | $0.0012 to $0.0016 |
| a small test suite | 2 to 10 s | $0.0012 to $0.0020 |
| the 90-second default ceiling | 90 s | $0.0100 |

These ranges are from the runs in this book (see the `⚡` lines). Your commands will vary; `$.last.duration_ms` tells you exactly.

## Is it worth it?

For one fast command you could run locally for free, no: run it with `--local`. The network pays off when a command is untrusted (it runs in a throwaway, network-less container instead of on your laptop), when you need a clean, pinned environment every time, when you want many commands running away from your machine, or when the machine running the script is small (a phone, a CI runner, a Raspberry Pi) and the work is not.
