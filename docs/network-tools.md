# c0mpute and Profullstack network tools

The c0mpute tool catalog (`GET https://c0mpute.com/v1/tools`, the `/tools` page and both MCP
servers) lists two toolkits first, then every provider alphabetically:

1. **c0mpute** (`c0mpute.*`)
   - `c0mpute.ask {prompt, system?, model?, max_tokens?}`: one answer from the network's models,
     billed like a chat turn (the /api/v1/ai/text path: network token price; a paid fallback at 2x
     list price only when the network does not answer in time). Needs a key or a session.
   - `c0mpute.models {tools_only?}`: live models and which take tool calls.
   - `c0mpute.rent_menu {item?}`: rent-an-ai, rent-a-gpu, rent-a-shell, rent-a-desktop, rent-a-w3bs, rent-a-mac,
     remote browser, rent-a-vps, rent-a-host, storage, exec. Prices come from the code
     (`lib/rentals/service.ts`) or say "see the page"; GPU capacity is never promised.
   - `c0mpute.status`: aggregator status plus nodes online.
2. **Profullstack network** (`profullstack.*`): our own properties, described as ours.
   - `products {topic?, limit?}`: curated priority list (lib/tools/toolkits/owned.ts `PRIORITY`),
     then the live fleet directory (`https://mcp.profullstack.com/fleet/services`, the API behind
     the `profullstack_fleet_list_services` MCP tool). vu1nz and tomahawkedison.com are never listed.
   - `books {topic?}`, `latest {product?, topic?, kind?, limit?}`, `search {q}`,
     `summarize {id | url, focus?}`.

## Pricing and limits

Every network tool except `c0mpute.ask` has `free: true`: price 0, never counted against the 25
free calls a day, no key needed. Keyless calls are rate-limited per IP (`C0MPUTE_FREE_TOOLS_RPH`,
default 120/hour); keyed calls share the per-account tool limit.

## Owned feeds

`OWNED_FEEDS` in `apps/web/src/lib/tools/toolkits/owned.ts` is the one list of blogs and podcasts
`latest`, `search` and `summarize` read. It was built from https://profullstack.com/opml plus every
fleet-directory domain serving `/blog/rss.xml` or `/blog/feed.xml`, and the p0dcasters shows whose
host is ours. A feed with an `rssamp` slug is read from rssamp.com (rssamplifier); the rest are read
from our own feed. Items whose link is not on one of our hosts are dropped. To add a blog, add a row.

Every link in a result carries `utm_source=c0mpute-tools` (not `ref=`, which c0mpute.com reads as
a paid referral code).

## Summaries

`profullstack.summarize` reads the page with readm3 (falling back to the feed's summary or the
episode's show notes) and summarizes it at the house's cost: the c0mpute network first with a
12 s first-token wait (20 s budget), then Anthropic, then OpenAI, through
`@profullstack/ai-providers` (`lib/tools/toolkits/server.ts`).

## In chat

c0mpute chat (the /chat app's runs, `c0mpute chat`, and plain `/v1/chat/completions`) turns these
tools on by default when the last user message names one of our properties (the gate is a word
match, so other chats pay nothing), the request has no `tools`/`c0mpute_tools`/expert model, and
the model takes tool calls. Otherwise chat runs exactly as before. Opt out per request with
`"network_tools": false`, or server-wide with `C0MPUTE_CHAT_NETWORK_TOOLS=off`.
