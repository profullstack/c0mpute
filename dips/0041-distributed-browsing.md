# DIP 0041: distributed browsing (remote TronBrowser sessions)

Status: live (2026-11-30)

## What

c0mpute.com starts a headless TronBrowser (Chromium) on a c0mpute node for a buyer, by the minute. The buyer:

- watches and drives it from a phone or any browser at **c0mpute.com/browse** (CDP screencast, tabs, address bar,
  back and forward, mouse, touch, keyboard),
- shares a **watch-only link** that cannot click, type or navigate,
- drives it **from code** over the Chrome DevTools Protocol: `c0mpute rent cdp <id>` serves a local CDP endpoint
  (Puppeteer `browserURL`, Playwright `connectOverCDP`), or the MCP tools `start_browser`, `browser_navigate`, `browser_snapshot`, `browser_run`,
  `browser_screenshot`, `browser_click`, `browser_type`, `browser_text` (plus `rental_status`, `stop_rental`).

Surfaces: web `/rent/browser`, `/browse`; API `POST /api/v1/rentals {kind: "browser", minutes}` (the DIP 0038
rental routes); CLI `c0mpute rent browser --minutes N`, `c0mpute rent cdp <id> [--view]`.

It is a third rental kind on DIP 0038's machinery: same signed host poll, same hosts (`C0MPUTE_RENT_HOSTS`, our own
nodes with the `rent` role), same container hardening and egress guard.

## Money

- **$0.005 a minute** ($0.30 an hour), paid from the buyer's compute balance through Infernet `usage-charge`, house
  kind `rent.browser`, provider `house`.
- Charged in **5-minute blocks** while it runs. Block n has the idempotency key `browse:<id>:b<n>`, so a repeated or
  retried poll never charges a block twice. The first block is charged when the host reports the browser running;
  each next block when less than 2 minutes of paid time is left.
- **Nothing is charged until the host reports it up.** A session that never starts costs nothing.
- **Spend cap:** the buyer picks `minutes` (5 to 720, rounded up to a block). The session never runs or costs more;
  it expires at the cap. `extend` raises the cap (charged as it runs). A balance that runs out stops the session.
- Stopping early forfeits the rest of the current block at most ($0.025).
- Our own accounts run sessions uncharged (as for DIP 0038 boxes).

### House fee

`apps/web/src/lib/billing/house-fee.ts` holds the one house-fee number: **0.05%** by default
(`C0MPUTE_HOUSE_FEE_RATE`, a fraction), so whoever runs the work keeps **99.95%**. Each browser charge records the
split in its meta (`house_fee_usd`, `operator_usd`, `house_fee_rate`). Sessions run on our own nodes today, so both
parts are house revenue; the split is what community hosts will be paid on. 0.05% is "keep 99.95%" (three nines);
copy must not say "five nines" unless the rate is 0.001%. Note this is separate from Infernet's existing 5% house fee
on inference earnings, which this DIP does not change.

## Node side (`c0mpute-core/src/browse.rs`, `rent.rs` kind `browser`)

- Image: `ghcr.io/profullstack/tron-headless` (TronBrowser v3.23.0), pinned by index digest. The real TronBrowser
  build from tronbrowser.dev (launcher profile, bundled extensions, its new-tab page, pit.world search, user agent
  ending `TronBrowser/3.23.0`) on its pinned ungoogled-chromium engine, headful under Xvfb (v3.21.0 was the bare
  engine with none of that). uid 1000, `--no-sandbox` (the container is the sandbox), CDP on 9222; the entrypoint
  runs the container CMD and exits when it (or the browser) does, so the DIP 0038 expiry CMD ends the session at its
  paid time even with the node offline. The screencast shows page content only: the toolbar in the viewer is the
  viewer's, not TronBrowser's own window chrome.
- Hosts: browser sessions go only to `C0MPUTE_BROWSER_HOSTS` (default inference.vienna); the busy seed.vienna keeps
  shells and desktops.
- 1 vCPU, 2 GiB, 1 GiB shm, 1024 pids, `--cap-drop ALL`, `no-new-privileges`, no host mounts, the `c0mpute-apps`
  bridge behind the apps egress guard. CDP is published on **loopback only**.
- The session secret (a random 24-byte value, the `password` column) never enters the container; it only derives
  the tokens.

## Transport: CDP over the c0mpute network

libp2p protocol `/c0mpute/browse/1`:

1. The client opens a stream to the host's peer id and sends one line `{"v":1,"id":"<rental>","token":"<hex>"}`.
2. The host checks the token: `sha256("c0mpute-browse-control:" + id + ":" + secret)` drives,
   `sha256("c0mpute-browse-view:" + id + ":" + secret)` only watches. It answers `ok control`, `ok view` or
   `err <reason>`.
3. The host reads the browser's `/json/version`, keeps only the path of its WebSocket URL (always loopback), opens
   it, and relays CDP messages as frames: 4-byte big-endian length + one JSON message (32 MiB max).
4. **View-only is enforced on the host**: a view session may call only `Target.getTargets`,
   `Target.setDiscoverTargets`, `Target.attachToTarget`, `Target.detachFromTarget`, `Target.getTargetInfo`,
   `Page.enable`, `Page.startScreencast`, `Page.stopScreencast`, `Page.screencastFrameAck`,
   `Page.getNavigationHistory`, `Page.getLayoutMetrics`; anything else gets a CDP error and never reaches Chromium.

Browsers reach it through a gateway: `GET /browse/v1/ws` (any c0mpute gateway; default gateway.c0mpute.com). The
first text message is `{"v":1,"w":"<host peer>","id","token"}`, then CDP JSON text messages both ways. The token
travels inside TLS, never in a URL; links keep it after `#`
(`https://c0mpute.com/browse#b=<base64url {v,id,w,a,m,vt?,e}>`). The gateway can read the CDP it relays;
`c0mpute rent cdp` is end to end (Noise to the host's key).

### Latency

Chrome sends the next `Page.screencastFrame` only after the previous one is acked, so a viewer that acks gets at
most one frame per round trip viewer, gateway, host (about 5 fps from the US to a Vienna host). The host therefore
acks every frame itself the moment Chrome sends it (`relay_cdp`), and keeps only the newest unsent frame per tab:
a frame still waiting to be written to the stream when a newer one arrives is dropped, never queued. Other CDP
messages are never dropped and keep their order, and go out ahead of a waiting frame. The client's own
`Page.screencastFrameAck` is answered by the host with an empty result and not passed to Chrome (no double ack);
the viewer keeps sending it so it still works with older hosts, and the host works with older viewers. Reading
the client's messages (input) never waits behind a frame being written. Agents that screencast through
`c0mpute rent cdp` get the same newest-frame behaviour (a recording on a slow link has fewer frames, not older ones).

The viewer asks for small frames: JPEG quality 50 at the viewport's CSS size (no 2x), and drops to 40 when
frames arrive more than 250 ms staler than the best it has seen (from the frame's capture timestamp). Pointer
moves go out at most every 16 ms, coalesced so the newest position wins.

## Scallion egress: not offered yet

Sessions can ask for `egress: "scallion"`. Today that is refused (409 `scallion_unavailable`) instead of silently
going direct, because Scallion cannot carry a client's traffic: the link and stream layers exist and are tested
in one process (#544), but carrying is an unreviewed opt-in, there is no client or SOCKS endpoint, no multi-host or
leak testing, and no independent review (`c0mpute scallion doctor` reports both client modes not ready). When it
can, the host will pass `TRON_PROXY` to the image (already supported) and the flag flips.

TronBrowser itself has a matching setting (v3.21.0): install the c0mpute CLI and route the browser through Scallion,
off by default and disabled until `c0mpute scallion doctor --json` reports `ready: true` with a `socks` address.

## Not done

- Sessions are relayed by a gateway, which could read the CDP (use `c0mpute rent cdp` for end to end).
- No file upload/download UI in the viewer; no audio.
- Hosts are our own nodes only, so the house-fee split is recorded but not paid out to anyone else yet.
