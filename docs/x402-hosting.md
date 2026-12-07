# x402: charge bots for what your node serves

Every c0mpute gateway serves hosted sites (`/s/<site>/...` and custom domains),
apps (`/a/<app>/...` and the names they answer on) and storage objects to the
public. Most of what fetches them in bulk is AI training crawlers and SEO
resale crawlers. The `x402` plugin, built into the node and **off by
default**, lets an operator charge them for it, through CoinPay, into the
operator's own wallet.

It is the same protocol every Profullstack site speaks
([`@profullstack/x402-gateway`](https://github.com/profullstack/x402-gateway),
here its Rust port from
[profullstack/x402-ports](https://github.com/profullstack/x402-ports)), so any
x402 client (`x402 pay <url>`, `@profullstack/x402-client`) can buy a pass
without knowing it is talking to a c0mpute node.

## Who pays

| Client | What happens |
| --- | --- |
| Declared AI training crawlers (GPTBot, ClaudeBot, anthropic-ai, CCBot, meta-externalagent, FacebookBot, Bytespider, Applebot-Extended, Amazonbot) | HTTP 402 with an x402 v2 offer (JSON, or a sales page for `Accept: text/html`) |
| Declared SEO resale crawlers (AhrefsBot, SemrushBot, MJ12bot, DataForSeoBot, DotBot, BLEXBot, serpstatbot, Barkrowler) | The same 402 |
| The same crawler with a valid pass | Served normally until the pass expires |
| People in a browser, and anything with a user agent not on those lists (your own services, `curl`, `node`, uptime checks) | Served normally, never charged, never looked at twice |
| Search and retrieval (bingbot, YandexBot, IndexNow, Googlebot, Applebot, DuckDuckBot, OAI-SearchBot, ChatGPT-User, Claude-User, PerplexityBot, ...) | Served normally, never charged |
| Link previews (facebookexternalhit, Twitterbot, Slackbot, Discordbot, TelegramBot, WhatsApp, LinkedInBot, Mastodon, Bluesky, ...) | Served normally, so shared links unfurl |
| Headless browsers that say so (HeadlessChrome, Lightpanda, PhantomJS) | Charged only with `charge_headless = true` |
| Browsers sending no `Sec-Fetch-*` headers (scrapers copying a Chrome UA) | Charged only with `charge_spoofed_browsers = true` |
| The network itself: `/hosting/v1/*` (edges and gateways read chunks here), `/apps/v1/*`, `/p/*` (ciphertext loader), `/healthz` | Never gated |

The lists are the ones every Profullstack site uses
(`@profullstack/x402-gateway` `src/agents.js`); the code is
`node/crates/c0mpute-core/src/botgate.rs`. Classification is a string match in
the gateway process: nothing is asked of a remote service while a request
waits, so there is no classifier to be slow or down. Until the receiving
wallet is known (CoinPay unreachable, key rejected) nobody is charged.

## What a charged crawler still reads free

Even with a user agent on a charged list, a request is served when it is:

- **not a GET or HEAD**: webhooks (CoinPay, Telnyx, GitHub, ...), OAuth token
  posts, MCP calls, API writes, CORS preflight;
- **carrying a credential**: `Authorization` (anything but a `cp_` crawl
  pass), `X-API-Key`, `Api-Key`, `X-Auth-Token`, `X-Access-Token`,
  `Proxy-Authorization`, a `Cookie`, a webhook signature
  (`X-Hub-Signature[-256]`, `X-GitHub-Event`, `X-CoinPay-Signature`,
  `X-Webhook-Signature`, `X-Signature`, `Telnyx-Signature-Ed25519`,
  `Svix-Signature`, `Webhook-Signature`) or `Mcp-Session-Id`;
- **a health check**: `/healthz`, `/health`, `/livez`, `/readyz`, `/ready`,
  `/live`, `/ping`, `/status`, `/up`, `/api/health`, `/api/healthz`,
  `/api/status`, `/api/ping`, `/_health`;
- **robots and site files**: `/robots.txt`, `/sitemap*.xml` (and `.xml.gz`,
  `.txt`), `/sitemaps/*`, `/llms.txt`, `/llms-full.txt`, `/ai.txt`,
  `/security.txt`, `/humans.txt`, `/ads.txt`, `/app-ads.txt`,
  `/opensearch.xml`, `/BingSiteAuth.xml`;
- **a feed**: `/feed`, `/rss`, `/atom` and their `.xml`/`.json` forms,
  `/index.xml`, `/podcast.xml`, `/opml`, `/feeds/*`, `/api/feed(s)`,
  `/api/rss`, any path ending in `.rss`, `.atom`, `/feed`, `/rss`,
  `/feed.xml`, `/feed.json`, `/rss.xml` or `/atom.xml`;
- **under `/.well-known/`**;
- **an OAuth path**: any path with an `oauth`, `oauth2` or `callback`
  segment, `/auth/*`, `/api/auth/*`;
- **a webhook path**: any path with a `webhook`, `webhooks` or `hooks`
  segment;
- **an MCP path**: any path with an `mcp` segment;
- **an IndexNow key file**: `/<key>.txt` at the root;
- **on your own list**: `extra_open_paths`;
- **from your own network**: `exempt_cidrs`, by default loopback, the private
  ranges and `100.64.0.0/10` (tailnets). Only a direct call counts: the TCP
  peer is on one of these networks and the request carries no
  `X-Forwarded-For`, `X-Real-IP`, `Forwarded` or `X-Forwarded-Host`. A request
  a proxy passed on is a stranger's whatever address it claims, because not
  every hop overwrites those headers and a crawler can forge
  `X-Real-IP: 127.0.0.1`. A box's public address is not on the list, because a
  relay on the same box speaks from it for strangers.

Paths are matched inside the app or site: `/a/<app>/robots.txt` and
`https://your.name/robots.txt` are the same path.

## Turn it on

```toml
# ~/.config/c0mpute/config.toml
[x402]
enabled = true
# pay_to = "0x..."             # optional override; by default the wallet comes from CoinPay
# price_cents  = 200           # one day ($2: twice what a day of crawling costs to serve)
# max_days     = 30            # most days one payment buys (?days=N)
# gate_storage = false         # also gate /storage/v1 object reads
# gate_apps    = true          # apps are covered by default
# exclude_apps = ["496ccd2e3fdc17667448", "docs.example.com"]  # per-app override: an app id or the name it answers on
# only_apps    = []            # when set, charge for these apps only (rolling out one app at a time)
# exclude_sites = ["53021d6e8d5a0e1aac48"]   # never charge for these sites
# exclude_hosts = ["docs.example.com"]       # or these custom domains
# charge_headless = false      # also charge HeadlessChrome / Lightpanda / PhantomJS
# extra_paid_agents = []       # more user-agent tokens to charge
# extra_free_agents = []       # tokens the two lines above never catch
# extra_open_paths  = ["/public/"]   # more free paths (exact, or a prefix ending in /)
# exempt_cidrs = ["127.0.0.0/8", "::1/128", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "100.64.0.0/10", "fc00::/7"]
# contact = "mailto:you@example.com"         # where a crawler operator asks to be allowlisted
# report  = true               # per-app, per-bot counts to CrawlProof (counts only)
# site_url = "https://gw.example.com"        # default: [gateway] announce
```

The CoinPay key goes in the environment, never in config.toml:

```sh
export C0MPUTE_X402_COINPAY_KEY=cp_live_...   # name set by [x402] api_key_env
```

Use a CoinPay business key scoped to x402 (verify + settle). Get one at
[coinpayportal.com](https://coinpayportal.com). Restart the worker. The log
says `x402: charging training crawlers for hosted files` with `source=coinpay`.
The receiving wallet is your CoinPay business's USDC wallet
(`GET /api/x402/pay-to` with the same key, Base preferred), re-read every hour,
so changing it in CoinPay changes it on every node. Until it is known nothing
is charged. If the
key is missing, it says so and stays off, because a gate that cannot settle
would only turn crawlers away for nothing.

`gate_apps`, `only_apps`, `exclude_apps`, `exclude_sites`, `exclude_hosts`,
`charge_headless`, the `extra_*` lists, `exempt_cidrs` and `contact` are
re-read from config.toml every 30 seconds while the node runs. To stop
charging for one app, or for all apps, edit the file; no restart. Price,
wallet and `enabled` need a restart.

## How a sale goes

1. `GET /s/<site>/movie.mp4` with `User-Agent: GPTBot/1.2` → **402**. The body
   carries `accepts` (USDC on Base, Polygon, Ethereum; `payTo` = your
   address), the price, and `buy: <site_url>/_x402/crawl`.
2. The crawler signs an EIP-3009 transfer and retries with `X-PAYMENT`. The
   gateway asks CoinPay to verify and settle it (on a blocking thread, so no
   other request waits), then answers **200** with a receipt whose `pass` is a
   signed `cp_...` token, valid for the days paid.
3. Later requests send `x-crawl-pass: <pass>` (or `Authorization: Bearer`) and
   are served.

Every 402 also carries the offer in the x402 `PAYMENT-REQUIRED` header (base64
JSON), and its JSON body says in words how to pay (`how_to_pay`) and how to
ask for an allowlist entry (`allowlist`, your `contact`). A proof is read from
`X-PAYMENT` or `PAYMENT-SIGNATURE`.

`/_x402/crawl` answers every client (so `curl` can see the offer) on every host
the gateway serves. It is namespaced so it never shadows a hosted site's own
`/crawl`.

## Where the money and the records are

- **Money:** settled by CoinPay to `pay_to`. Your CoinPay dashboard lists every
  payment.
- **Sales log:** `<data_dir>/x402/sales.jsonl` (`~/.local/share/c0mpute/x402/`
  on Linux), one JSON line per sale: payer, days, cents, user agent, expiry.
- **Pass secret:** `<data_dir>/x402/secret` (random, mode 0600). Passes survive
  restarts. Delete the file to void every pass this gateway has sold.

## Counts

- `GET /_x402/crawl/stats` on the gateway: bot requests **challenged** (402),
  **paid** (served on a pass) and **allowed** (served on an allowlist rule)
  since the node started, per app and per bot. Counts only.
- With `report = true` the same counts go to CrawlProof once a minute
  (`POST /api/tracker/v1/bot-hits`): `bot:<crawler>` and `x402:offer` for a
  402, `bot:paid`, `bot:allowed`, `x402:attempt`, `x402:settled`. Every
  request is filed under `report_site` (default: the gateway's host) with its
  full `/a/<app>/...` path, so one CrawlProof site has every app; a request
  that came in on a public name is filed under that name's site too. A site
  CrawlProof does not track is dropped there. People
  and anything not on a charged list are never counted.

## Limits, on purpose

- A pass is good **at the gateway that sold it**. Each operator sells for their
  own gateway. A crawler that round-robins across gateways buys at each one, or
  sticks to one. An operator with several gateways behind one name gives them
  the same `<data_dir>/x402/secret`, and a pass from one is good at all.
- Site owners do not get a share yet. The operator pays for the bandwidth and
  keeps the sale. An owner-set price in the signed site record, split per
  served byte, is the obvious next step.
- A crawler that lies about its user agent is not caught by the list. The
  answer is price, not detection: a day pass costs less than the residential
  proxies needed to dodge it.
- Private mode serves nothing public, so the gate stays off there.
