# DIP 0048: rent-a-desktop is free for 2 hours a day, then pay as you go, on the cheapest host

Status: review (2026-12-04)

## What

A desktop (DIP 0038) is no longer $5 a day charged up front. It is:

- **free for 120 minutes every day**, with no balance and no CoinPay account needed to start one,
- then **pay as you go**: billed in 5-minute blocks at an hourly rate, each block one idempotent charge
  (`desk:<id>:b<n>`, kind `rent.desktop`), the same block metering a browser session uses (DIP 0041),
- **matched on price**: every host states its hourly rate, the renter states the most they will pay, and the
  order goes to the cheapest ready host at or under that price. The renter pays that host's rate.

Shells, W3BS OS boxes, Macs and browser sessions are unchanged.

## Why

A day up front is the wrong first step for someone who wants to look at a desktop for ten minutes, and it left
no way for a host with cheap hardware to charge less than one with expensive hardware. Two free hours lets
anyone try it; metering means the rest costs what was used; host-set rates let the price follow the hardware.

## The free minutes

- 120 minutes per UTC day (`DESKTOP_FREE_MINUTES_PER_DAY`; `C0MPUTE_RENT_DESKTOP_FREE_MINUTES` overrides it and
  0 turns the free tier off).
- Counted in table `rent_free_minutes(key, day, minutes)` against two keys: the account (`u:<user id>`) and, when
  the order came over HTTP, the caller's IP bucket (`ip:<bucket>`, IPv6 cut to /64). A block is free only when
  both keys stay within the allowance, so a second throwaway account on the same connection gets no more.
- A session that runs past midnight UTC starts drawing on the new day's allowance.
- Our own (admin) accounts are free as before and use none of the allowance.
- A c0mpute account is still required. There are no anonymous sessions: nothing in the product has them, and a
  desktop with no owner cannot be listed, stopped or reconnected.

## Metering

- An order carries a cap in minutes (`minutes`, default 120, 5 to 43200, rounded up to a block) and
  `max_usd_per_hour` (default $0.20, the old $5 a day rounded). An older client's `days` is read as a cap of
  `days * 1440` minutes, so nothing that exists breaks.
- When the host reports the desktop running, it gets its first block: free if the allowance has room, else one
  charge of `rate / 60 * 5`. On each host poll, when under 2 minutes of granted time remain and the cap is not
  reached, it gets the next block, free first, then paid.
- Creating a desktop needs an account and one block's price on the balance only when today's free minutes are
  already gone.
- When a paid block cannot be charged (no CoinPay account, or the balance is short) the desktop is stopped with
  the note "free minutes used up and no balance: add funds ...". If billing did not answer, the next poll tries
  again while granted time is left.
- Stopping early costs nothing more. Blocks already granted are not refunded (at most 5 minutes).
- `extend` on a desktop raises the minute cap and charges nothing.

## Matching buyers with sellers

- A host sets `desktop_usd_per_hour` under `[rent]` in its config. The node reports it in its poll state as
  `rates: { desktop: <usd per hour> }`; c0mpute.com keeps it on `rent_hosts`. A host that reports none (an
  older node) is at the default $0.20.
- When a host polls with room, it may take a pending desktop order only if its rate is at or under the order's
  `max_usd_per_hour` and no other eligible host is strictly cheaper. Another host is eligible when it is in the
  allowed list, ready, offers desktops, reported room, polled within the last 90 seconds and is at or under the
  price. Equal rates: first to poll wins, as before.
- An order that has waited 90 seconds goes to any host at or under the price, so a cheap host that went away
  cannot starve it.
- The agreed rate is the winning host's rate (first price), stored on the rental as `usd_per_hour`.
- An order priced under every host stays pending and fails at the pending timeout with "no host was at or under
  your price".

The rule is `desktopHostFor()` in `apps/web/src/lib/rentals/service.ts`.

## Why this is not the node auction

DIP 0038 kept rentals out of the gossip auction, and that still holds. The auction prices one job with one
number per node and is run by a libp2p buyer; a desktop is a session that is billed as it goes and is dispatched
by c0mpute.com over the signed host poll. The matching above gives the two things the auction would have given
(sellers name a price, buyers name a ceiling, the cheapest seller wins) without moving the desktop password
onto gossip.

## Hosts stay our own

Only the hosts in `C0MPUTE_RENT_HOSTS` take desktops. Two reasons:

- the desktop password is handed to the host and the screen passes through it, so a host must be one we run,
- free minutes on a third party's machine would have the house paying a host before any customer paid, which
  `docs/house-spend.md` forbids. On our own hosts a free minute costs no cash.

## Not done

- Anonymous guests with no account.
- Second price (the renter pays the winner's ask, not the runner-up's).
- Third-party hosts for desktops.
- A grace period: a desktop that runs out of free minutes with no balance is removed with its files.
- A way to set the rate from the CLI; edit `desktop_usd_per_hour` under `[rent]` in the node's config.toml.
