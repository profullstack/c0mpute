# DIP 0051: streamed requests to apps (WebSockets, SSE)

Status: review (2026-12-07)

Discussion: issue #753 (item 1). Extends DIP 0031 (apps).

## What

A gateway can carry a WebSocket (any HTTP `Upgrade`), server-sent events, or
any response the client asks to have streamed, to the holder running a c0mpute
app and back, for as long as both ends keep talking. Until now an app was
reachable only through the buffered `apps.http` RPC: one request, one response
of at most 5 MiB, cut at 15 seconds, `Upgrade` dropped.

## Why

Chat, live dashboards, calls (Pit Call polls an event feed every 8 seconds
because it cannot hold a socket), LLM token streams and progress feeds all need
the server to push. "Use another host for that part" defeats running the app on
the network.

## Wire

- New libp2p stream protocol **`/c0mpute/apps-stream/1`**. Frames on it are
  4-byte big-endian length + JSON, then raw bytes.
- Gateway -> holder, first frame, `Hello`: `{"v":1, "req": <HttpReq>,
  "upgrade": "websocket"?}`. `HttpReq` is the `apps.http` envelope unchanged
  (path, filtered headers, body up to 700 KiB, `min_epoch`).
- Holder -> gateway, first frame, `Head`: `{"status", "headers",
  "not_serving"}`. `not_serving: true` means the request never reached a
  container (not the primary, fenced by epoch, draining, or full): the gateway
  tries the next holder, as with the `x-c0mpute-not-serving` marker.
- Then: after `101`, raw bytes both ways; otherwise the response body as the
  app writes it, and the holder closes the stream at its end.
- The `apps` gossip `Node` message gains `streams: bool` (absent = false).

## Decisions

- **When a request streams.** A `GET` with `Connection: upgrade` and an
  `Upgrade` token, `Accept: text/event-stream`, or `X-C0mpute-Stream: 1`.
  Everything else stays on the buffered RPC, which keeps its retries and caps.
  Streaming every request was rejected: it would change the hot path for every
  app at once.
- **Same holder as a buffered request.** Epoch fence and primary for a
  stateful app, the sticky (affinity cookie, then rendezvous by address) order
  for a stateless one. A gateway that is the holder uses an in-memory pipe and
  the same holder code.
- **Raw bytes after 101, not WebSocket messages.** The gateway takes over the
  visitor's connection (hyper upgrade) and the holder the container's
  (reqwest upgrade), so the app's own handshake, subprotocols and
  `permessage-deflate` pass through, and any `Upgrade` protocol works. The
  holder follows the app's server-to-client frames only to know where one ends.
- **Limits.** 5 minutes idle, 4 hours at most, enforced by the holder (which
  can send a proper close frame); the gateway backstops 30 seconds later. 256
  open streams per app on each holder, 256 per app and 2048 in all on each
  gateway. Past a cap: 503 (a holder's cap is `not_serving`, so a stateless
  app's next holder gets it).
- **Close frames.** When the holder ends a WebSocket the app left open, and it
  is between two of the app's frames, it sends a close frame: 1001 idle
  timeout, 1001 maximum duration, 1012 (service restart) on a redeploy, 1011
  when the container closed the connection without one.
- **Drain on redeploy.** Before `start_container` replaces a container with
  open streams: refuse new streams for that app (`not_serving`), `docker stop
  --time <grace>` (SIGTERM, so the app may close its own sockets), give open
  streams the grace period (10 s), close the rest with 1012, then remove the
  container as before. Nothing changes when no stream is open. Dropping a copy
  (surplus, deleted app, step-down) still removes at once: it runs inside the
  supervisor's tick, which must not wait.

## Interop

- A holder announces `streams: true` only once it accepts the protocol. A
  gateway streams only to holders that announced it, and if one refuses the
  protocol anyway (`UnsupportedProtocol` in negotiation) it falls back to the
  buffered RPC. With an old holder an upgrade therefore reaches the app as a
  plain `GET` and SSE arrives whole at the end: exactly the behaviour before
  this DIP.
- Old gateways never open the stream and keep using `apps.http`, which every
  holder still serves.
- `[apps]` has no new setting; `Limits` is code-side (`apps::stream::Limits`).

## Edges

Everything in front of a gateway must forward `Upgrade`/`Connection`: nginx on
gateway.c0mpute.com (`location ^~ /a/` with `$connection_upgrade`), the Moshpit
c0mpute edge (moshpit-proxy, pipes the upgraded sockets), the `<name>.pit.world`
relay (pit.world `src/proxy-ws.ts`, a message-level relay because Bun does not
expose the socket). Caddy fronts for custom domains pass upgrades already.

## Not in this DIP

Streaming request bodies (uploads over 700 KiB), raw TCP/UDP ports, per-visitor
stream caps, billing streams by the minute.
