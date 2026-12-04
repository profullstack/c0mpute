# CoinPay invoices for P2P Git

A repository owner can attach an invoice inbox to a public or private c0mpute Git repo. A signed message takes the place of the GitHub issue comment. Anyone with a c0mpute messaging identity who can reach the inbox and knows the repo can submit a request. There is no proof of humanness or additional private-repo reader check. The business configured by the owner issues the invoice. A payer address identifies the DM recipient. A request never transfers funds or establishes that the recipient owes the amount.

## Request an invoice

Install the c0mpute build containing `git coinpay`, and install its Node 24 companion from a reviewed c0mpute source checkout with `npm install -g ./packages/git-coinpay`. Use an owner-verified clone with the canonical `c0mpute://<64-hex-owner>/<repo>` origin. Use the payer's full 64-hex DM address or a name you saved in your personal c0mpute address book, such as `@alice`. Only a single unblocked local match is accepted. Preview shows the resolved address before you send. A GitHub handle alone does not identify a c0mpute user.

```sh
c0mpute git coinpay preview "/coinpay create @$PAYER_ADDRESS 25 USD \"Review docs\""
c0mpute git coinpay send "/coinpay create @$PAYER_ADDRESS 25 USD \"Review docs\""
c0mpute dm pull
c0mpute dm inbox
```

Preview runs locally. Send prints a request ID before attempting delivery. If delivery is uncertain, use the same command and pass that same 32-hex ID as its last argument. A new request ID represents a new invoice. After publication, requester and payer receive the verified CoinPay checkout link and fee by encrypted DM. No email is sent. The payer opens the link and chooses whether to pay. The current settlement asset is USDC on Polygon.

## Enable a repository

Use a dedicated personal c0mpute DM identity on an owner-controlled machine. Its full address is obtained from `c0mpute dm key`. Commit and push this JSON as `.c0mpute/coinpay.json` on the signed default branch. Replace both placeholders with real identities. Keep all credentials outside the repo and gateways.

```json
{
  "enabled": true,
  "repository": "c0mpute://<64-hex-git-owner>/example",
  "inbox": "<64-hex-personal-DM-address>",
  "maxAmountUsd": 1000,
  "repositoryHourlyCap": 20
}
```

Install a CoinPay business API key with invoice access and a receiving wallet for USDC on Polygon. Configure `COINPAY_BUSINESS_ID`, `COINPAY_API_KEY` and the dedicated DM identity locally. The operator machine must have the repo owner identity and matching personal inbox. Private fetches also need the c0mpute identity authorized to read the repo. The worker consumes the production CoinPay native source contract and invoice idempotency migration. Verify both are deployed before enabling a real business. The client checks the exact payment link, business, amount, currency and publish-without-email response. It never falls back to an unkeyed request.

```sh
install -d -m 700 "$HOME/.local/state/repo-coinpay"
c0mpute git coinpay init-worker "$HOME/.local/state/repo-coinpay/example.db"
c0mpute git coinpay tick "$HOME/.local/state/repo-coinpay/example.db"
```

Run one tick periodically, with the verified clone as its working directory. Initialization starts at the end of the existing inbox. Each tick fetches the current signed default branch, ingests up to 100 verified messages, and processes up to 20 requests. The requested amount and description go to CoinPay. The API receives hashed repository and event references. The worker keeps outstanding requests locally. Use encrypted storage and protect backups of this state. RPC secrets, Git credentials and private repo content never need to be installed on a public gateway.

To stop new work, stop the worker immediately or push `enabled: false`. A worker checks policy before each batch. A publication already underway can finish. Existing invoices remain in CoinPay. If a DM send times out after publication, its delivery is considered uncertain and that recipient is not automatically notified again. Check the issuer dashboard before trying a new invoice. Keep the worker database across restarts. Old completed event identifiers prevent duplicates.
