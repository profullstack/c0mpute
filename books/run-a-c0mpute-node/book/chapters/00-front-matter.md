# Before you start {.unnumbered}

## Read this first

This is a handbook for people who want to put hardware on the c0mpute network and get paid for it. Part One shows you how to run a node: install it, choose what it serves, watch it, get paid, keep it safe and fix it when it breaks. Part Two is about hardware rental arbitrage: renting GPUs and servers by the hour and reselling that capacity on c0mpute for more than it costs you.

Part Two is where people lose money, so the book keeps the math in front of you the whole way. Every money figure in it is one of three things:

1. **A published price or rate** with its source and the date it was read (for example, a provider's hourly rent read through r4ck.dev on 2026-11-22).
2. **A number from a public ledger** with its URL and the date it was read (for example, `infernetprotocol.com/api/v1/network/earnings` on 2026-11-30).
3. **An assumption**, labelled as one, inside a worked example. Assumptions are there so you can see how the formula behaves. Replace them with your own numbers before you decide anything.

There are no "typical earnings" in this book, no ROI promise and no passive income claim, because we cannot show you one. Chapter 2 tells you what the network actually paid its operators, read again for this edition in December 2026. It is small.

## Disclosure

This book is published by Profullstack, Inc., the company that builds and operates c0mpute.com. **Anthony Ettinger (anthony@profullstack.com) is the operator, founder and developer of c0mpute.** The pricing rule quoted in Part Two is his own approach. Profullstack earns a house fee on some paid jobs on the network (5% on paid inference and the other marketplace lanes, see Chapter 7), runs its own nodes on the network, and sells some products described here from its own hosts (rent-a-shell, rent-a-desktop, rent-a-builder, rent-a-marketer, rent-a-dbadmin, rent-a-GPU and others, listed in Chapter 3). We benefit when more people run nodes and when more people buy compute. Read everything here with that in mind, and check our claims against the public pages and APIs we cite. They are there so you can.

## Not financial advice

Nothing in this book is financial, investment, tax or legal advice. It describes software and a way of reasoning about costs. Renting hardware costs real money whether or not anyone buys what it produces. Crypto payouts change value, may be taxable where you live, and can be lost to a wrong address. Prices, fees, features and rules on c0mpute and on every provider named here change often. Do your own arithmetic with your own numbers, start small, and never spend money you cannot afford to lose.

## Dates and versions

First written in November 2026 against c0mpute 0.3.132 and the `infernet` CLI 0.1.115. This edition (December 2026) was brought up to date against c0mpute 0.3.193: the one-command operator script, RAM-tiered default roles, the disk share, paid live relays, Scallion relays and databases, price-weighted auctions, and which rentals stay house-only. Commands were checked against the source on that release. If a command here disagrees with `--help` on your machine, trust `--help`, and tell us: the source of this book lives in the c0mpute repository and pull requests are welcome.

## License

Text and cover © 2026 Profullstack, Inc., licensed CC BY-SA 4.0. Share it, translate it, remix it. Keep the attribution, the license and the disclosure.
