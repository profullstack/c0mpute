# DIP 0050: market settlement (buyers are charged, nodes are paid, for auction jobs)

Status: review (2026-12-06)

## What

A job awarded in the auction now moves money. When a node's receipt for a job is in, c0mpute.com charges the
agreed price to the buyer's balance and Infernet credits the node 95%, the house 5%, and any referral
commission out of the house fee. Until this, only chat (paid through Infernet) and live relays (DIP-0019)
were paid; every other job type recorded an agreed price and paid nobody.

## Why

A node that ran a transcode, a render or a container for a stranger earned a number on a board. Nobody will
run a node for that, and the pricing pages had to say "not collected today".

## How it works

1. **The aggregator names the buyer, when it is proven.** `GET /jobs` rows gain `buyer` (the buyer's full
   peer id) and `billed_elsewhere`. `buyer` is present only when the gossip message carrying the accept was
   signed by the peer the accept names. Gossip is signed and strictly validated, so the signer is known; an
   accept that names one buyer and was sent by another carries no `buyer`, and so can never reach a balance.
   `billed_elsewhere` is true when the accept carried an `external_ref`: another system issued the job and
   settles it (chat and other bridged jobs, through Infernet).
2. **The site files what is its to settle.** The earnings recorder already copies every credited job. A job
   is filed in `market_usage` when it has a proven buyer and a node peer id, costs more than zero, is not
   billed elsewhere, and is not `live.relay` or `infernet.*`. The job id is the primary key: a job seen by
   two aggregators is filed once.
3. **A pass settles the open ones** (every two minutes, when `C0MPUTE_MARKET_SETTLE=1`):
   - the buyer is the account the buyer's node is linked to (`c0mpute node link`, proven with its identity
     key, matched on the full peer id, not the 8-character board id);
   - no linked account, or no CoinPay account: closed unpaid, with the reason;
   - the buyer's own node ran it: closed, nothing moves;  counted as own-node trade (same money out and back in), never as earned;
   - the buyer is a house account: closed unpaid. The house never pays for capacity without a customer's
     cleared payment behind it (`docs/house-spend.md`); if it cannot be told whether the account is ours,
     the job waits for the next pass;
   - over the buyer's hourly cap: closed unpaid;
   - otherwise one charge on Infernet: `idem_key = mkt:<job id>`, `kind = market.<type>`,
     `provider = c0mpute:<node peer>`. Charged closes it paid; refused (no balance) closes it unpaid;
     Infernet unreachable leaves it open for the next pass, for up to 7 days.

A node does not need a linked account to be paid: Infernet credits it by peer id, as it does for chat.

## Limits

- One job charges at most $25 (`MAX_JOB_USD`), whatever price the accept named.
- One buyer is charged at most $50 an hour (`MAX_BUYER_USD_PER_HOUR`).
- The price is the one the buyer signed in the accept. There is no dispute step: a node that sends a receipt
  for work it did not do is paid. Buyers already choose whom to accept and can exclude a node; the receipt
  must come from the accepted peer.

## What is not done

- A buyer who links their node after the job closed unpaid is not charged later.
- Escrow, disputes, refunds and validation of the output before release.
- Apps and hosted sites: their usage is metered and reported, and settled separately.
- Buyers who are not nodes linked to an account: they keep getting agreed prices only.

## Compatibility

An aggregator older than this release sends no `buyer`, so nothing is filed from it. A site older than this
ignores the two new fields.
