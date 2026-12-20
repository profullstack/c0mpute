//! Streamed requests to apps (issue #753) end to end on loopback libp2p,
//! with a shell script standing in for docker (`C0MPUTE_DOCKER`), as in
//! apps_e2e.rs. A gateway that runs nothing serves two apps over HTTP:
//!
//! * app A's holder serves streams: a WebSocket echo round-trips through the
//!   gateway to the holder's container, SSE events arrive as they are sent,
//!   an idle socket is closed (1001 "idle timeout"), a busy one at the
//!   maximum duration (1001 "maximum duration reached"), and a redeploy
//!   drains open sockets with a close frame (1012 "app redeploying") before
//!   the container is replaced;
//! * app B's holder is an old-style node (streams off): the gateway falls
//!   back to the buffered path, so SSE arrives in one piece and a WebSocket
//!   upgrade is answered as a plain GET (the app refuses it), never hangs.

use std::collections::BTreeMap;
use std::convert::Infallible;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{Message as AxMessage, WebSocketUpgrade};
use axum::http::{HeaderMap, Method};
use axum::response::sse::{Event, Sse};
use c0mpute_core::apps::placement::AppRole;
use c0mpute_core::apps::record::{AppRecord, AppSpec, ImageSource};
use c0mpute_core::apps::stream::Limits;
use c0mpute_core::apps::{Apps, Options, Timing, proxy};
use c0mpute_net::{ChunkSource, Libp2pNetwork, NetworkConfig};
use c0mpute_proto::Hash;
use c0mpute_store::ChunkStore;
use futures::{SinkExt, StreamExt};
use libp2p::multiaddr::Protocol;
use tempfile::tempdir;
use tokio_tungstenite::tungstenite::Message;

const FAKE_DOCKER: &str = r#"#!/bin/sh
# Stand-in for the docker CLI (see apps_stream_e2e.rs).
echo "$*" >> "$FAKE_DIR/log"
case "$1" in
  info) echo 27.0 ;;
  image) echo sha256:feed ;;
  port) echo "127.0.0.1:$(cat "$FAKE_DIR/port")" ;;
  inspect)
    case "$3" in
      *State.Paused*) printf '%064d %s\n' 1 "$(test -f "$FAKE_DIR/paused" && echo true || echo false)" ;;
      *) echo true ;;
    esac ;;
  unpause) rm -f "$FAKE_DIR/paused" ;;
  logs) echo "app log line" ;;
  *) ;;
esac
exit 0
"#;

struct StoreSource(ChunkStore);

#[async_trait::async_trait]
impl ChunkSource for StoreSource {
    async fn read_chunk(&self, hash: &Hash) -> anyhow::Result<Vec<u8>> {
        self.0.get(hash).await
    }
}

async fn node(dir: &Path, bootstrap: Vec<libp2p::Multiaddr>) -> (Arc<Libp2pNetwork>, ChunkStore) {
    let store = ChunkStore::open(dir.join("store")).await.unwrap();
    let net = Libp2pNetwork::spawn(
        NetworkConfig::for_dir(dir.join("id"))
            .with_listen(vec!["/ip4/127.0.0.1/tcp/0".parse().unwrap()])
            .with_local_source(Arc::new(StoreSource(store.clone())))
            .with_bootstrap(bootstrap),
    )
    .await
    .unwrap();
    (Arc::new(net), store)
}

async fn listen_addr(net: &Libp2pNetwork) -> libp2p::Multiaddr {
    for _ in 0..50 {
        if let Ok(addrs) = net.listen_addrs().await
            && let Some(a) = addrs.into_iter().next()
        {
            return a.with(Protocol::P2p(net.peer_id()));
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no listen addr");
}

async fn wait_for<F, Fut>(what: &str, secs: u64, mut f: F)
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = bool>,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    while tokio::time::Instant::now() < deadline {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    panic!("timed out waiting for {what}");
}

async fn buffered_get(gateway: &Apps, app_id: &str, path: &str) -> (u16, String) {
    let req = proxy::wrap(app_id, &Method::GET, path, &HeaderMap::new(), vec![], None, "http", None).unwrap();
    let resp = gateway.forward(req).await;
    let status = resp.status().as_u16();
    let body = axum::body::to_bytes(resp.into_body(), 1 << 20).await.unwrap();
    (status, String::from_utf8_lossy(&body).into_owned())
}

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn ws_connect(gw: u16, app: &str) -> Ws {
    let (ws, resp) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{gw}/a/{app}/ws")).await.expect("websocket through the gateway");
    assert_eq!(resp.status().as_u16(), 101);
    ws
}

/// The next data or close message (pings and pongs skipped).
async fn next(ws: &mut Ws, secs: u64) -> Option<Message> {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(secs);
    loop {
        let m = tokio::time::timeout_at(deadline, ws.next()).await.ok()??.ok()?;
        match m {
            Message::Ping(_) | Message::Pong(_) => continue,
            m => return Some(m),
        }
    }
}

fn close_of(m: Option<Message>) -> (u16, String) {
    match m {
        Some(Message::Close(Some(f))) => (u16::from(f.code), f.reason.to_string()),
        other => panic!("expected a close frame, got {other:?}"),
    }
}

fn spec(name: &str, host: &str, env: &str) -> AppSpec {
    AppSpec {
        name: name.into(),
        image: ImageSource::Pull { reference: format!("ghcr.io/profullstack/{name}@sha256:{}", "c".repeat(64)) },
        port: 8080,
        health_path: "/healthz".into(),
        env: BTreeMap::from([("V".into(), env.into())]),
        secrets_hash: None,
        state_path: None,
        snapshot_secs: 60,
        memory_mb: 128,
        millicpus: 250,
        // The minimum; only the one host on `hosts` can take a copy.
        replicas: 2,
        domains: vec![],
        hosts: vec![host.into()],
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn app_websockets_and_sse_stream_time_out_drain_and_fall_back() {
    let _ = tracing_subscriber::fmt().with_env_filter("c0mpute_core=info,c0mpute_net=warn").with_test_writer().try_init();
    let tmp = tempdir().unwrap();
    let fake = tmp.path().join("fake");
    std::fs::create_dir_all(&fake).unwrap();
    let bin = fake.join("docker");
    std::fs::write(&bin, FAKE_DOCKER).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    unsafe {
        std::env::set_var("C0MPUTE_DISABLE_MDNS", "1");
        std::env::set_var(c0mpute_core::container::ENV, &bin);
        std::env::set_var("FAKE_DIR", &fake);
    }

    // The "container" every holder's published port points at: a WebSocket
    // echo, an SSE endpoint with a pause between its two events, a ping.
    let container = axum::Router::new()
        .route("/healthz", axum::routing::get(|| async { "ok" }))
        .route("/ping", axum::routing::get(|| async { "pong" }))
        .route(
            "/ws",
            axum::routing::get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(|mut s| async move {
                    while let Some(Ok(m)) = s.recv().await {
                        match m {
                            AxMessage::Text(_) | AxMessage::Binary(_) => {
                                if s.send(m).await.is_err() {
                                    break;
                                }
                            }
                            AxMessage::Close(_) => break,
                            _ => {}
                        }
                    }
                })
            }),
        )
        .route(
            "/sse",
            axum::routing::get(|| async {
                let events = futures::stream::unfold(0u8, |i| async move {
                    match i {
                        0 => Some((Ok::<_, Infallible>(Event::default().data("one")), 1)),
                        1 => {
                            tokio::time::sleep(Duration::from_secs(2)).await;
                            Some((Ok(Event::default().data("two")), 2))
                        }
                        _ => None,
                    }
                });
                Sse::new(events)
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    std::fs::write(fake.join("port"), listener.local_addr().unwrap().port().to_string()).unwrap();
    tokio::spawn(async move { axum::serve(listener, container).await.unwrap() });

    let timing = Timing {
        announce_every: Duration::from_millis(400),
        records_every: Duration::from_millis(1000),
        tick: Duration::from_millis(400),
        node_ttl: Duration::from_secs(6),
        warmup: Duration::from_secs(3),
        fetch_timeout: Duration::from_secs(10),
    };
    let limits = Limits {
        idle: Duration::from_secs(3),
        max: Duration::from_secs(8),
        grace: Duration::from_secs(2),
        ..Default::default()
    };
    let opts = |dir: &Path, hosts: bool, streams: bool| Options {
        hosts,
        dir: Some(dir.join("apps")),
        timing: timing.clone(),
        egress_guard: Some(false),
        require_egress_guard: Some(false),
        max_disk_mb: Some(c0mpute_core::apps::DEFAULT_MAX_DISK_MB),
        streams: Limits { enabled: streams, ..limits.clone() },
        ..Default::default()
    };

    let d1 = tmp.path().join("h1");
    let (n1, s1) = node(&d1, vec![]).await;
    let hub = listen_addr(&n1).await;
    let h1 = Apps::start(n1, s1, opts(&d1, true, true)).await.unwrap();
    let d2 = tmp.path().join("h2");
    let (n2, s2) = node(&d2, vec![hub.clone()]).await;
    // An old-style holder: no streams protocol, none announced.
    let h2 = Apps::start(n2, s2, opts(&d2, true, false)).await.unwrap();
    let dg = tmp.path().join("gw");
    let (ng, sg) = node(&dg, vec![hub.clone()]).await;
    let gateway = Apps::start(ng, sg, opts(&dg, false, true)).await.unwrap();
    let gw_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw = gw_listener.local_addr().unwrap().port();
    let gw_router = gateway.router();
    tokio::spawn(async move { axum::serve(gw_listener, gw_router).await.unwrap() });

    let od = tmp.path().join("owner");
    let (on, os) = node(&od, vec![hub.clone()]).await;
    let owner_key = c0mpute_net::identity::load_or_create(&od.join("id")).unwrap();
    let owner = Apps::start(on, os, opts(&od, false, true)).await.unwrap();
    let rec_a = AppRecord::sign(&owner_key, spec("wsa", h1.peer_id(), "1"), 1).unwrap();
    let rec_b = AppRecord::sign(&owner_key, spec("wsb", h2.peer_id(), "1"), 1).unwrap();
    let (a, b) = (rec_a.app_id.clone(), rec_b.app_id.clone());
    tokio::time::sleep(Duration::from_secs(2)).await; // mesh
    owner.publish_record(rec_a.clone()).await.unwrap();
    owner.publish_record(rec_b.clone()).await.unwrap();

    for (h, id) in [(&h1, &a), (&h2, &b)] {
        wait_for("each holder runs its app, healthy", 60, || {
            let (h, id) = (h.clone(), id.clone());
            async move { h.held(&id).await.is_some_and(|x| x.role == AppRole::Primary && x.healthy) }
        })
        .await;
    }
    for id in [&a, &b] {
        wait_for("the gateway serves the app buffered", 30, || {
            let (g, id) = (gateway.clone(), id.clone());
            async move { buffered_get(&g, &id, "/ping").await == (200, "pong".into()) }
        })
        .await;
    }
    // The gateway has heard h1 announce streams (and h2 not) by now; give
    // the gossip one more round to be sure.
    tokio::time::sleep(Duration::from_secs(1)).await;

    // ── a WebSocket echo through gateway -> holder -> container ──
    let mut ws = ws_connect(gw, &a).await;
    ws.send(Message::text("hello")).await.unwrap();
    assert_eq!(next(&mut ws, 10).await, Some(Message::text("hello")));
    ws.send(Message::binary(vec![1u8, 2, 3])).await.unwrap();
    assert_eq!(next(&mut ws, 10).await, Some(Message::binary(vec![1u8, 2, 3])));
    ws.close(None).await.unwrap();

    // ── SSE streams: the first event arrives before the second is sent ──
    let http = reqwest::Client::new();
    let t = Instant::now();
    let mut r = http.get(format!("http://127.0.0.1:{gw}/a/{a}/sse")).header("accept", "text/event-stream").send().await.unwrap();
    assert_eq!(r.status().as_u16(), 200);
    assert_eq!(r.headers().get("x-accel-buffering").and_then(|v| v.to_str().ok()), Some("no"));
    let first = r.chunk().await.unwrap().expect("a first chunk");
    assert!(String::from_utf8_lossy(&first).contains("data: one"), "{first:?}");
    assert!(t.elapsed() < Duration::from_millis(1800), "first event took {:?}: buffered, not streamed", t.elapsed());
    let mut rest = Vec::new();
    while let Some(c) = r.chunk().await.unwrap() {
        rest.extend_from_slice(&c);
    }
    assert!(String::from_utf8_lossy(&rest).contains("data: two"));

    // ── idle timeout ──
    let mut ws = ws_connect(gw, &a).await;
    let t = Instant::now();
    let (code, reason) = close_of(next(&mut ws, 20).await);
    assert_eq!((code, reason.as_str()), (1001, "idle timeout"));
    assert!(t.elapsed() >= Duration::from_millis(2500) && t.elapsed() < Duration::from_secs(8), "{:?}", t.elapsed());

    // ── maximum duration, on a socket that is never idle ──
    let mut ws = ws_connect(gw, &a).await;
    let t = Instant::now();
    let closed = loop {
        ws.send(Message::text("tick")).await.ok();
        match next(&mut ws, 5).await {
            Some(Message::Text(_)) => tokio::time::sleep(Duration::from_millis(700)).await,
            other => break other,
        }
        assert!(t.elapsed() < Duration::from_secs(20), "never closed");
    };
    let (code, reason) = close_of(closed);
    assert_eq!((code, reason.as_str()), (1001, "maximum duration reached"));
    assert!(t.elapsed() >= Duration::from_millis(7500), "{:?}", t.elapsed());

    // ── a redeploy drains open sockets with a close frame ──
    let mut ws = ws_connect(gw, &a).await;
    ws.send(Message::text("before")).await.unwrap();
    assert_eq!(next(&mut ws, 10).await, Some(Message::text("before")));
    let rec_a2 = AppRecord::sign(&owner_key, spec("wsa", h1.peer_id(), "2"), 2).unwrap();
    assert_eq!(rec_a2.app_id, a);
    owner.publish_record(rec_a2).await.unwrap();
    // Keep it busy (never idle) until the holder closes it.
    let t = Instant::now();
    let closed = loop {
        ws.send(Message::text("tick")).await.ok();
        match next(&mut ws, 3).await {
            Some(Message::Text(_)) => tokio::time::sleep(Duration::from_millis(500)).await,
            other => break other,
        }
        assert!(t.elapsed() < Duration::from_secs(40), "the redeploy never drained the socket");
    };
    assert_eq!(close_of(closed), (1012, "app redeploying".to_string()));
    let log = std::fs::read_to_string(fake.join("log")).unwrap();
    assert!(log.contains("stop --time 2 "), "the old container is stopped gracefully first:\n{log}");
    wait_for("the new version runs and takes WebSockets again", 40, || {
        let h1 = h1.clone();
        let a = a.clone();
        async move {
            if !h1.held(&a).await.is_some_and(|x| x.seq == 2 && x.healthy) {
                return false;
            }
            let Ok((mut ws, _)) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{gw}/a/{a}/ws")).await else {
                return false;
            };
            ws.send(Message::text("after")).await.is_ok() && next(&mut ws, 5).await == Some(Message::text("after"))
        }
    })
    .await;

    // ── an old-style holder: the gateway falls back to the buffered path ──
    let t = Instant::now();
    let r = http.get(format!("http://127.0.0.1:{gw}/a/{b}/sse")).header("accept", "text/event-stream").send().await.unwrap();
    assert_eq!(r.status().as_u16(), 200);
    assert!(r.headers().get("x-accel-buffering").is_none(), "buffered, not streamed");
    let body = r.text().await.unwrap();
    assert!(body.contains("data: one") && body.contains("data: two"), "{body}");
    assert!(t.elapsed() >= Duration::from_millis(1800), "a buffered answer waits for the whole body");
    match tokio::time::timeout(Duration::from_secs(20), tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{gw}/a/{b}/ws"))).await {
        Ok(Err(tokio_tungstenite::tungstenite::Error::Http(resp))) => {
            assert!(resp.status().is_client_error(), "the app answers the plain GET: {}", resp.status())
        }
        other => panic!("expected the upgrade to be refused buffered, got {:?}", other.map(|r| r.map(|(_, resp)| resp.status()))),
    }
}
