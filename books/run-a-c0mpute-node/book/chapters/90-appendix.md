# Appendix A: Command reference {.unnumbered}

| Task | Command |
|---|---|
| Install | `curl -fsSL https://c0mpute.com/install.sh \| sh` |
| Whole box, one command | `curl -fsSL https://c0mpute.com/operator.sh \| bash -s -- --enroll c0e_... --services ai,storage,hosting` |
| Disk share | `c0mpute disk`, `c0mpute disk share 500GiB`, `c0mpute storage status` |
| Hosting | `c0mpute hosting money`, `c0mpute hosting release --keep-gib N` |
| Opt-ins | `c0mpute rtc-relay on`, `c0mpute crawl adult on`, `c0mpute crack on`, `c0mpute mine on` (no earnings yet) |
| Scallion relay | `c0mpute scallion relay off` |
| Status, roles, gates | `c0mpute status` / `c0mpute worker status` |
| Health check | `c0mpute doctor` (`--fix` for duplicate units) |
| Benchmark | `c0mpute bench` |
| Public name, contact | `c0mpute name <handle>`, `c0mpute contact <email>` |
| Start with chosen roles | `c0mpute worker start --roles tts,stt,storage` |
| Service | `c0mpute worker install`; `systemctl --user enable --now c0mpute-worker` |
| Sign in, link | `c0mpute login`, `c0mpute node link` |
| Fleet | `c0mpute fleet ls [--archived]`, `fleet earnings`, `fleet pause/resume/update/restart`, `fleet tag`, `fleet disk`, `fleet name` |
| Alerts | `c0mpute fleet alerts set --email you@example.com` |
| Job bid price | `c0mpute pricing set --dynamic --min 0.002` |
| Inference price | `infernet price list`, `infernet price set <model> --out <usd>` |
| Payouts | `infernet payout set <coin> <address>`, `payout list`, `payout request` |
| House models | `infernet house-models off`, `infernet house-models cap <gb>` |
| Who serves what | `c0mpute pool [model]` |
| Private mode | `c0mpute private on`, `c0mpute private allow <peer>` |
| Egress guard | `c0mpute apps guard status` |
| Autoscale | `c0mpute autoscale init`, `once`, `status`, `run` |
| Referrals | `c0mpute referral link`, `c0mpute referral stats` |
| Debug anything | add `--debug` |

# Appendix B: Worksheet {.unnumbered}

Fill one per node. Use your invoices and measured numbers, not this book's examples.

| Line | Your number |
|---|---|
| Rent while running, per hour | |
| Rent (disk) while stopped, per hour | |
| Hours running per day (from autoscale status) | |
| Power, bandwidth, fees, time per day | |
| **All-in cost per day, C_day** | |
| Model served, and its price per 1M output tokens, p_out | |
| Measured output tokens/s at real concurrency | |
| Capacity per day, T_max = tokens/s x 86,400 / 1,000,000 | |
| Break-even utilisation 1x: C_day / (0.95 x p_out x T_max) | |
| 2x: 2 x C_day / (0.95 x p_out x T_max) | |
| 5x: 5 x C_day / (0.95 x p_out x T_max) | |
| **Observed paid utilisation from outside buyers, trailing 7 days** | |
| Decision (keep / stop / rent one more) and date | |

If the observed line is below the 1x line, the node is losing money. If it is below the 2x line, it is not meeting the pricing rule. Only above the 5x line does the next rental pass the growth rule.

# Appendix C: Glossary {.unnumbered}

**All-in cost.** Every cost of a node for a period, idle hours included.

**Autoscale.** `c0mpute autoscale`: stops idle rented nodes, starts them on demand, rents pool boxes while jobs wait.

**Break-even utilisation.** The share of the day a box must be busy with paid work to cover a multiple of its cost.

**House fee.** The 5% of a paid job's price that the network keeps. The operator keeps 95%. Referral commissions come out of the house fee.

**House model.** A model the network publishes for nodes to serve; some carry a fixed house price.

**House sale.** A product sold on c0mpute.com that runs on Profullstack's own hosts (shells, desktops, sandboxes, builder, marketer, dbadmin, rent-a-GPU and the other rentals in Chapter 3). Not paid to community operators.

**Disk share.** How much of a node's disk it offers for storage and hosting; by default all of it but 20 GiB.

**Operator script.** `operator.sh`: install, enroll, services and root guard for a whole machine in one command.

**Outside buyer.** Anyone paying for jobs who is not you. Only their money is revenue.

**Payback multiple.** The pool setting that rents only while trailing outside earnings are at least that multiple of rent.

**Pool.** Extra rented boxes that exist only while jobs wait, destroyed when idle.

**Reinvest share.** The fraction of real surplus a pool may spend on more boxes.

**Role.** A kind of job a node advertises and bids on.

**Sealed bid.** A bid sent to the buyer, ranked by the buyer's client; other nodes do not see it.

# About this book {.unnumbered}

Written and published by Profullstack, Inc., the company behind c0mpute. Disclosure: Anthony Ettinger (anthony@profullstack.com) is the operator, founder and developer of c0mpute, and the pricing rule in Part Two is his. Not financial advice.

The source is Markdown in the c0mpute repository (`books/run-a-c0mpute-node`), built with pandoc and WeasyPrint. Found a stale command or a wrong number? Open an issue or a pull request at github.com/profullstack/c0mpute. Get the latest edition at c0mpute.com/book.
