//! Sandbox process previews (DIP 0055) carry WebSockets and SSE, so a dev
//! server's hot reload works through `gateway/a/<app_id>/`. On loopback
//! libp2p: a rent host serves a "process" (an axum server standing in for a
//! dev server on its published port) under its own key; a gateway that has
//! no apps record for the id asks a stand-in c0mpute.com which peer serves
//! it (`C0MPUTE_URL`), then:
//!
//! * a WebSocket (Vite's HMR socket) is upgraded and echoes both ways through
//!   gateway -> host -> process;
//! * SSE (webpack / Next.js HMR) streams: the first event arrives before the
//!   second is sent, with `x-accel-buffering: no`;
//! * a plain request still goes over the buffered RPC;
//! * a host from before streams (only the buffered RPC) still answers SSE,
//!   in one piece, and an upgrade is answered as a plain GET, never hangs;
//! * an app id no host runs any more is a 503, not a hang.

use std::collections::HashMap;
use std::convert::Infallible;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::ws::{Message as AxMessage, WebSocketUpgrade};
use axum::response::IntoResponse;
use axum::response::sse::{Event, Sse};
use c0mpute_core::apps::record::app_id_for;
use c0mpute_core::apps::stream::Limits;
use c0mpute_core::apps::{Apps, Options};
use c0mpute_core::rent_sandbox;
use c0mpute_net::{ChunkSource, Libp2pNetwork, NetworkConfig};
use c0mpute_proto::Hash;
use c0mpute_store::ChunkStore;
use futures::{SinkExt, StreamExt};
use libp2p::multiaddr::Protocol;
use tempfile::tempdir;
use tokio_tungstenite::tungstenite::Message;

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

type Ws = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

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

/// A dev server: an HMR-style WebSocket echo, an SSE endpoint with a pause
/// between its two events, and a plain page.
async fn dev_server() -> u16 {
    let app = axum::Router::new()
        .route("/", axum::routing::get(|| async { "dev page" }))
        .route(
            "/hmr",
            axum::routing::get(|ws: WebSocketUpgrade| async move {
                ws.on_upgrade(|mut s| async move {
                    let _ = s.send(AxMessage::Text(r#"{"type":"connected"}"#.into())).await;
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
            "/_next/webpack-hmr",
            axum::routing::get(|| async {
                let events = futures::stream::unfold(0u8, |i| async move {
                    match i {
                        0 => Some((Ok::<_, Infallible>(Event::default().data("building")), 1)),
                        1 => {
                            tokio::time::sleep(Duration::from_secs(2)).await;
                            Some((Ok(Event::default().data("built")), 2))
                        }
                        _ => None,
                    }
                });
                Sse::new(events)
            }),
        );
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
    port
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn previews_carry_websockets_and_sse() {
    let _ = tracing_subscriber::fmt().with_env_filter("c0mpute_core=debug,c0mpute_net=warn").with_test_writer().try_init();
    let tmp = tempdir().unwrap();

    // The rent host (streams) is the hub; an older host serves only the buffered RPC.
    let dh = tmp.path().join("host");
    let (nh, _sh) = node(&dh, vec![]).await;
    let hub = listen_addr(&nh).await;
    rent_sandbox::serve_previews(&nh);
    let dold = tmp.path().join("old");
    let (nold, _sold) = node(&dold, vec![hub.clone()]).await;
    let old_addr = listen_addr(&nold).await;
    rent_sandbox::serve_preview_rpc(&nold);

    let name = "sbx-0123456789abcdef-5173";
    let host_peer = nh.peer_id().to_base58();
    let old_peer = nold.peer_id().to_base58();
    let app = app_id_for(&rent_sandbox::peer_key_hex(&host_peer).unwrap(), name);
    let app_old = app_id_for(&rent_sandbox::peer_key_hex(&old_peer).unwrap(), name);
    // Bound to the streaming host's key, but no process there has it (stopped).
    let gone_name = "sbx-0123456789abcdef-9999";
    let app_gone = app_id_for(&rent_sandbox::peer_key_hex(&host_peer).unwrap(), gone_name);
    // Both "hosts" run in this process, so they share the preview table.
    let port = dev_server().await;
    rent_sandbox::set_previews(HashMap::from([(app.clone(), port), (app_old.clone(), port)]));

    // c0mpute.com's GET /api/v1/sandboxes/previews/<app_id>.
    let site_map: HashMap<String, (String, &str)> = HashMap::from([(app.clone(), (host_peer.clone(), name)), (app_old.clone(), (old_peer.clone(), name)), (app_gone.clone(), (host_peer.clone(), gone_name))]);
    let site = axum::Router::new().route(
        "/api/v1/sandboxes/previews/{id}",
        axum::routing::get(move |axum::extract::Path(id): axum::extract::Path<String>| {
            let m = site_map.clone();
            async move {
                match m.get(&id) {
                    Some((peer, n)) => axum::Json(serde_json::json!({"peer": peer, "name": n})).into_response(),
                    None => (axum::http::StatusCode::NOT_FOUND, "no").into_response(),
                }
            }
        }),
    );
    let sl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let site_url = format!("http://127.0.0.1:{}", sl.local_addr().unwrap().port());
    tokio::spawn(async move { axum::serve(sl, site).await.unwrap() });
    unsafe {
        std::env::set_var("C0MPUTE_DISABLE_MDNS", "1");
        std::env::set_var("C0MPUTE_URL", &site_url);
    }

    // A gateway that runs nothing.
    let dg = tmp.path().join("gw");
    let (ng, sg) = node(&dg, vec![hub.clone(), old_addr]).await;
    let opts = Options { hosts: false, dir: Some(dg.join("apps")), egress_guard: Some(false), require_egress_guard: Some(false), streams: Limits::default(), ..Default::default() };
    let gateway = Apps::start(ng, sg, opts).await.unwrap();
    let gl = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gw = gl.local_addr().unwrap().port();
    let router = gateway.router();
    tokio::spawn(async move { axum::serve(gl, router).await.unwrap() });
    tokio::time::sleep(Duration::from_secs(2)).await; // mesh

    let http = reqwest::Client::new();
    // ── a plain request: buffered, as before ──
    let r = http.get(format!("http://127.0.0.1:{gw}/a/{app}/")).send().await.unwrap();
    assert_eq!(r.status().as_u16(), 200);
    assert_eq!(r.text().await.unwrap(), "dev page");

    // ── the HMR WebSocket: upgraded and piped both ways ──
    let (mut ws, resp) = tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{gw}/a/{app}/hmr")).await.expect("websocket through the gateway to the preview");
    assert_eq!(resp.status().as_u16(), 101);
    assert_eq!(next(&mut ws, 10).await, Some(Message::text(r#"{"type":"connected"}"#)));
    ws.send(Message::text("ping")).await.unwrap();
    assert_eq!(next(&mut ws, 10).await, Some(Message::text("ping")));
    ws.send(Message::binary(vec![9u8, 8, 7])).await.unwrap();
    assert_eq!(next(&mut ws, 10).await, Some(Message::binary(vec![9u8, 8, 7])));
    ws.close(None).await.unwrap();

    // ── HMR over SSE: the first event arrives before the second is sent ──
    let t = Instant::now();
    let mut r = http.get(format!("http://127.0.0.1:{gw}/a/{app}/_next/webpack-hmr")).header("accept", "text/event-stream").send().await.unwrap();
    assert_eq!(r.status().as_u16(), 200);
    assert_eq!(r.headers().get("x-accel-buffering").and_then(|v| v.to_str().ok()), Some("no"));
    let first = r.chunk().await.unwrap().expect("a first chunk");
    assert!(String::from_utf8_lossy(&first).contains("data: building"), "{first:?}");
    assert!(t.elapsed() < Duration::from_millis(1800), "first event took {:?}: buffered, not streamed", t.elapsed());
    let mut rest = Vec::new();
    while let Some(c) = r.chunk().await.unwrap() {
        rest.extend_from_slice(&c);
    }
    assert!(String::from_utf8_lossy(&rest).contains("data: built"));

    // ── an older host: buffered fallback, SSE in one piece, upgrade never hangs ──
    let t = Instant::now();
    let r = http.get(format!("http://127.0.0.1:{gw}/a/{app_old}/_next/webpack-hmr")).header("accept", "text/event-stream").send().await.unwrap();
    assert_eq!(r.status().as_u16(), 200);
    assert!(r.headers().get("x-accel-buffering").is_none(), "buffered, not streamed");
    let body = r.text().await.unwrap();
    assert!(body.contains("data: building") && body.contains("data: built"), "{body}");
    assert!(t.elapsed() >= Duration::from_millis(1800), "a buffered answer waits for the whole body");
    match tokio::time::timeout(Duration::from_secs(20), tokio_tungstenite::connect_async(format!("ws://127.0.0.1:{gw}/a/{app_old}/hmr"))).await {
        Ok(Err(_)) => {}
        other => panic!("expected the upgrade to be refused buffered, got {:?}", other.map(|r| r.map(|(_, resp)| resp.status()))),
    }

    // ── a preview its host no longer runs: the host refuses the stream, a 503 ──
    let r = tokio::time::timeout(Duration::from_secs(30), http.get(format!("http://127.0.0.1:{gw}/a/{app_gone}/_next/webpack-hmr")).header("accept", "text/event-stream").send()).await;
    assert_eq!(r.expect("no hang").unwrap().status().as_u16(), 503);
}
