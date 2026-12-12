# 1. Why run a node at all

## Infrastructure you can own

Most of the computing people depend on runs inside a few companies' data centres, under rules they can change overnight. When an institution, a party, an agency, a company or a charity controls the servers, it also controls who gets served, what gets logged, and how much is skimmed on the way through, and usually nobody outside can check.

c0mpute is built so that this kind of quiet capture is hard to do:

- **Peer to peer, no central host.** Nodes find each other over libp2p. There is no coordinator that must stay up; the project's own rule is "if c0mpute.com disappears, c0mpute keeps computing." Every protocol record (adverts, job manifests, offers, receipts) carries its own signature, so it can be checked by anyone who holds it.
- **Sealed jobs.** Job specs, inputs and results can be end-to-end encrypted between the buyer and the one worker that wins the job (DIP-0032). Relays and gateways carry ciphertext.
- **Private routing.** Scallion is c0mpute's experimental three-hop routing layer for people who need to hide where a request comes from.
- **Self-hosted surfaces.** Sites, apps and git repositories can live on the network itself in three self-healing copies, served by any gateway, with your own machine offline.
- **Money in the open.** Charges and payouts run through CoinPay, and the network's earnings, house fee and payouts are published at public endpoints (`/status`, `/api/leaderboard`, `infernetprotocol.com/api/v1/network/earnings`). Anyone can see what operators were paid and what the house kept.

None of that is a promise that bad actors cannot exist on the network. It is a set of tools that make capture, censorship and skimming visible and expensive. Running a node is how you add your hardware to infrastructure that is owned by the people who run it instead of by whoever controls the data centre. The stated goal is 100,000 nodes, enough pooled capacity to train and serve open-weight models in the open. The live count on c0mpute.com/nodes says how far away that is.

## Keep 95% of every job

When a buyer pays for a job your node serves on the network, **you keep 95% of the price they pay; the house fee is 5%.** Precisely:

- **Paid inference** (the main paid workload today) is billed through Infernet, which runs on c0mpute nodes. The operator keeps 95% of what the buyer paid for the job; the 5% house fee comes out of the same payment. The c0mpute market fee is never added on top of an Infernet job.
- **Live-stream relays** have been paid since 2026-11-22: $0.01 per GB carried, metered every minute, 95% to the relay.
- **Market jobs** bought through c0mpute.com/market use the same split (95% operator, 5% fee) under market settlement (DIP-0050). It was built in December 2026 and is switched on by the network, not by you, so check `/status` before you count on it. A market job whose buyer is a Profullstack house account closes unpaid.
- **Direct protocol deals** between two peers, with no market in the middle, pay no protocol fee at all.
- **Referral commissions** are paid out of the house's 5%, never out of the operator's 95%.

The 95% applies to network and marketplace jobs your node actually serves. Some things sold on c0mpute.com are **house sales** run on Profullstack's own hosts, not on community nodes: rent-a-shell, rent-a-desktop and VM desktops, browser sessions, sandboxes and exec, rent-a-builder, rent-a-marketer, rent-a-dbadmin, rent-a-GPU, managed fine-tuning and the confidential house lane. Their revenue is house revenue; a community operator does not earn from them today. The one planned exception is peer Macs (Chapter 3), which is still waitlist-only. (When community nodes host a product, the page for that product says so, along with the split.)

Keeping 95% of a job is only worth something when there are paid jobs to keep it from. The next chapter is about how many there are.

## Earn by default, donate when idle

You do not have to sell anything. A node can run in private mode for your own machines only, or donate idle cycles to CrowdGPT, an open model trained by volunteers, which earns nothing and stops the moment paid work arrives. Plenty of people run a node because they want the network to exist. That is a fine reason, and it costs nothing but power.
