//! Rent-a-desktop over the c0mpute network: the VNC transport.
//!
//! A rented desktop ([`crate::rent`], DIP 0038) publishes VNC on its host's
//! loopback only. The way in is a libp2p stream on [`PROTOCOL`]: the client
//! opens it to the host's peer id and sends one [`Hello`] line with the
//! rental id and the access token; the host checks the token and pipes the
//! stream into the desktop's VNC port. libp2p streams are Noise-encrypted to
//! the host's key, so `c0mpute rent connect` is end to end.
//!
//! Browsers cannot speak libp2p: the c0mpute.com/desktop app opens a TLS
//! WebSocket to a gateway (`/desktop/v1/ws`, [`router`]) and the gateway opens
//! the stream. There the gateway relays the VNC bytes.
//!
//! The access token is derived, not stored: `sha256("c0mpute-desktop-access:"
//! + rental id + ":" + VNC password)` in hex ([`access_token`]). The host
//! already holds the rental id and password, so it can check a token without
//! another field in the signed poll, and c0mpute.com can rebuild the app link
//! for the renter at any time. Anyone with the link can use the desktop until
//! it ends: it carries the token and the password.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use c0mpute_net::Libp2pNetwork;
use c0mpute_net::libp2p::swarm::Stream as P2pStream;
use c0mpute_net::libp2p::{PeerId, StreamProtocol};
use futures::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tracing::{debug, info, warn};

/// The libp2p protocol a VNC session travels on.
pub const PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/desktop/1");
/// Debian + Xfce + TigerVNC (ConSol docker-headless-vnc-container), multi-arch
/// index digest (amd64, arm64), resolved 2026-11-30. Runs as uid 1000.
pub const IMAGE: &str = "consol/debian-xfce-vnc@sha256:72f53a2a809fdfc362f1127c9bad23d18e6e240eec894d405d0823f95ac54f45";
/// VNC inside the container.
pub const VNC_PORT: u16 = 5901;
pub const DEFAULT_RESOLUTION: &str = "1280x800";
/// The app the link opens; everything after `#` stays in the browser.
pub const APP_URL: &str = "https://c0mpute.com/desktop";
/// Longest hello line read before giving up on a stream.
const MAX_HELLO: usize = 512;
/// VNC sessions open to one desktop at once.
const MAX_SESSIONS_PER_DESKTOP: usize = 8;
/// Bridge sessions one gateway carries at once.
const MAX_BRIDGE_SESSIONS: usize = 64;

pub(crate) fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The access token for a rental (64 lowercase hex).
pub fn access_token(rental_id: &str, password: &str) -> String {
    hex::encode(Sha256::digest(format!("c0mpute-desktop-access:{rental_id}:{password}").as_bytes()))
}

/// Constant-time equality for two tokens.
pub(crate) fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The link the c0mpute.com/desktop app opens.
pub fn share_link(base: &str, rental_id: &str, host_peer: &str, password: &str, expires: u64) -> String {
    let payload = json!({"v": 1, "id": rental_id, "w": host_peer, "a": access_token(rental_id, password), "p": password, "e": expires, "r": DEFAULT_RESOLUTION});
    let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap_or_default());
    format!("{base}#d={enc}")
}

// ── session handshake ───────────────────────────────────────────────────

/// The first line a client writes on a [`PROTOCOL`] stream.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Hello {
    pub v: u32,
    /// The rental id (`rent_...`).
    pub id: String,
    /// The access token (64 hex).
    pub token: String,
}

/// Read one `\n`-terminated line of at most `max` bytes.
pub async fn read_line<R: AsyncRead + Unpin>(r: &mut R, max: usize) -> Result<String> {
    let mut out = Vec::with_capacity(128);
    let mut b = [0u8; 1];
    loop {
        if r.read(&mut b).await? == 0 {
            bail!("stream closed before the line ended");
        }
        if b[0] == b'\n' {
            break;
        }
        out.push(b[0]);
        if out.len() > max {
            bail!("line too long");
        }
    }
    Ok(String::from_utf8(out)?)
}

/// Client side: send the hello and wait for `ok`. After it the stream carries
/// raw RFB (VNC) bytes both ways.
pub async fn client_handshake<S: AsyncRead + AsyncWrite + Unpin>(s: &mut S, id: &str, token: &str) -> Result<()> {
    let mut line = serde_json::to_vec(&Hello { v: 1, id: id.into(), token: token.into() })?;
    line.push(b'\n');
    s.write_all(&line).await?;
    s.flush().await?;
    let reply = tokio::time::timeout(Duration::from_secs(20), read_line(s, MAX_HELLO)).await.context("the host did not answer")??;
    match reply.strip_prefix("err ") {
        Some(e) => bail!("the host refused: {e}"),
        None if reply == "ok" => Ok(()),
        None => bail!("unexpected reply: {reply}"),
    }
}

/// Pipe a futures-io stream (a libp2p stream) and a TCP connection both ways
/// until either side closes. Returns the bytes moved each way.
pub async fn pipe<S: AsyncRead + AsyncWrite + Unpin + Send>(s: S, tcp: tokio::net::TcpStream) -> (u64, u64) {
    let (mut sr, mut sw) = s.split();
    let (mut tr, mut tw) = tcp.into_split();
    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        let mut total = 0u64;
        loop {
            let n = match sr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if tw.write_all(&buf[..n]).await.is_err() {
                break;
            }
            total += n as u64;
        }
        let _ = tw.shutdown().await;
        total
    };
    let down = async {
        let mut buf = vec![0u8; 32 * 1024];
        let mut total = 0u64;
        loop {
            let n = match tr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if sw.write_all(&buf[..n]).await.is_err() || sw.flush().await.is_err() {
                break;
            }
            total += n as u64;
        }
        let _ = sw.close().await;
        total
    };
    // Either side closing ends the session: VNC has no half-close.
    tokio::select! {
        a = up => (a, 0),
        b = down => (0, b),
    }
}

/// Open a session to a desktop: dial the host, open the stream, shake hands.
pub async fn open_session(net: &Libp2pNetwork, host_peer: &str, id: &str, token: &str, timeout: Duration) -> Result<P2pStream> {
    open_stream(net, PROTOCOL, host_peer, id, token, timeout).await
}

/// Dial the host, open a stream on `protocol` and send the [`Hello`]. Shared
/// by the desktop ([`PROTOCOL`]) and the shell ([`crate::shell::PROTOCOL`]).
pub async fn open_stream(net: &Libp2pNetwork, protocol: StreamProtocol, host_peer: &str, id: &str, token: &str, timeout: Duration) -> Result<P2pStream> {
    let peer: PeerId = host_peer.parse().context("host is not a peer id")?;
    // A fresh node (`c0mpute rent cdp|connect`) may not know the host's
    // addresses yet: dial it (DHT lookup if needed) before opening the stream.
    let start = tokio::time::Instant::now();
    net.reach(peer, timeout).await.context("could not reach the host over the c0mpute network")?;
    // A host behind NAT is first reached through a relay; hole punching
    // (DCUtR) usually brings a direct connection within a few seconds, and the
    // relayed one is then closed (issue #799). Give it that long before
    // opening the stream, so the session does not ride the circuit.
    let wait = direct_wait(timeout.saturating_sub(start.elapsed()));
    let until = tokio::time::Instant::now() + wait;
    while !net.has_direct_connection(peer).await && tokio::time::Instant::now() < until {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let mut s = tokio::time::timeout(timeout, async { net.stream_control().open_stream(peer, protocol).await.map_err(|e| anyhow!("{e}")) })
        .await
        .context("timed out reaching the host")??;
    client_handshake(&mut s, id, token).await?;
    Ok(s)
}

/// Longest wait for a direct connection before a session opens on a relayed
/// one anyway: a third of what is left of the caller's timeout, at most
/// [`DIRECT_WAIT_MAX`].
pub fn direct_wait(left: Duration) -> Duration {
    (left / 3).min(DIRECT_WAIT_MAX)
}

/// See [`direct_wait`].
pub const DIRECT_WAIT_MAX: Duration = Duration::from_secs(8);

/// Forward `listen` (e.g. 127.0.0.1:5901) to a desktop over the c0mpute
/// network: every local TCP connection becomes one [`PROTOCOL`] stream.
pub async fn forward(net: Arc<Libp2pNetwork>, host_peer: String, id: String, token: String, listen: std::net::SocketAddr) -> Result<()> {
    let l = tokio::net::TcpListener::bind(listen).await.with_context(|| format!("listen on {listen}"))?;
    loop {
        let (tcp, from) = l.accept().await?;
        tcp.set_nodelay(true).ok();
        let (net, host_peer, id, token) = (net.clone(), host_peer.clone(), id.clone(), token.clone());
        tokio::spawn(async move {
            match open_session(&net, &host_peer, &id, &token, Duration::from_secs(60)).await {
                Ok(s) => {
                    let (up, down) = pipe(s, tcp).await;
                    debug!(%from, up, down, "desktop: local session closed");
                }
                Err(e) => warn!(%from, err = %format!("{e:#}"), "desktop: could not open a session"),
            }
        });
    }
}

// ── host side ───────────────────────────────────────────────────────────

/// What the host needs to know to admit a session: the desktop's loopback
/// port and its access token. Built from the rent state and the passwords
/// the rent agent received ([`Admit::set`]).
#[derive(Default)]
pub struct Admit {
    /// rental id -> (VNC address, access token, expires). Loopback for a
    /// container desktop; a Mac VM's address on the host-only VM network.
    desktops: Mutex<HashMap<String, (SocketAddr, String, u64)>>,
    sessions: Mutex<HashMap<String, Arc<AtomicUsize>>>,
}

impl Admit {
    /// Replace the admitted desktops: `(rental id, loopback port, password, expires)`.
    pub fn set(&self, running: impl IntoIterator<Item = (String, u16, String, u64)>) {
        self.set_targets(running.into_iter().map(|(id, port, pw, exp)| (id, SocketAddr::from(([127, 0, 0, 1], port)), pw, exp)));
    }

    /// Replace the admitted desktops with explicit VNC addresses: `(rental
    /// id, address, password, expires)`. Rented Macs (DIP 0044) use this: the
    /// VM's Screen Sharing is on the host's VM network, never the internet.
    pub fn set_targets(&self, running: impl IntoIterator<Item = (String, SocketAddr, String, u64)>) {
        if let Ok(mut g) = self.desktops.lock() {
            *g = running.into_iter().map(|(id, addr, pw, exp)| { let t = access_token(&id, &pw); (id, (addr, t, exp)) }).collect();
        }
    }

    pub fn authorize(&self, hello: &Hello, now: u64) -> std::result::Result<SocketAddr, &'static str> {
        if hello.v != 1 || !crate::rent::valid_id(&hello.id) || !is_hex(&hello.token, 64) {
            return Err("bad hello");
        }
        let g = self.desktops.lock().map_err(|_| "busy")?;
        let Some((addr, token, exp)) = g.get(&hello.id) else { return Err("no such desktop on this host") };
        if !same(token, &hello.token) {
            return Err("wrong access token");
        }
        if *exp <= now {
            return Err("the rental has ended");
        }
        Ok(*addr)
    }
}

/// The process-wide admit list the rent agent keeps current.
pub fn admit() -> Arc<Admit> {
    static A: std::sync::OnceLock<Arc<Admit>> = std::sync::OnceLock::new();
    A.get_or_init(|| Arc::new(Admit::default())).clone()
}

/// Accept VNC sessions on [`PROTOCOL`] for rented desktops on this host.
pub fn serve_sessions(net: Arc<Libp2pNetwork>) -> Result<tokio::task::JoinHandle<()>> {
    let mut incoming = net.stream_control().accept(PROTOCOL).map_err(|e| anyhow!("accept {PROTOCOL}: {e}"))?;
    info!("desktop: accepting VNC sessions over the c0mpute network");
    Ok(tokio::spawn(async move {
        while let Some((peer, stream)) = incoming.next().await {
            tokio::spawn(async move {
                if let Err(e) = session(admit(), stream).await {
                    debug!(%peer, err = %format!("{e:#}"), "desktop: session ended");
                }
            });
        }
    }))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

async fn session(admit: Arc<Admit>, mut stream: P2pStream) -> Result<()> {
    let line = tokio::time::timeout(Duration::from_secs(15), read_line(&mut stream, MAX_HELLO)).await.context("no hello")??;
    let hello: Hello = serde_json::from_str(&line).context("hello is not JSON")?;
    let addr = match admit.authorize(&hello, now_secs()) {
        Ok(p) => p,
        Err(e) => {
            let _ = stream.write_all(format!("err {e}\n").as_bytes()).await;
            let _ = stream.close().await;
            bail!("refused: {e}");
        }
    };
    let counter = admit.sessions.lock().map_err(|_| anyhow!("lock"))?.entry(hello.id.clone()).or_default().clone();
    if counter.fetch_add(1, Ordering::SeqCst) >= MAX_SESSIONS_PER_DESKTOP {
        counter.fetch_sub(1, Ordering::SeqCst);
        let _ = stream.write_all(b"err too many sessions\n").await;
        bail!("too many sessions");
    }
    let res = async {
        let tcp = tokio::time::timeout(Duration::from_secs(10), tokio::net::TcpStream::connect(addr)).await.context("the desktop's VNC port timed out")?.context("the desktop's VNC port")?;
        tcp.set_nodelay(true).ok();
        stream.write_all(b"ok\n").await?;
        stream.flush().await?;
        let (up, down) = pipe(stream, tcp).await;
        debug!(id = %hello.id, up, down, "desktop: session closed");
        Ok(())
    }
    .await;
    counter.fetch_sub(1, Ordering::SeqCst);
    res
}

// ── gateway bridge (browsers) ───────────────────────────────────────────

/// What a browser sends as its first WebSocket text message.
#[derive(Clone, Debug, Deserialize)]
pub struct BridgeHello {
    pub v: u32,
    /// The host's peer id.
    pub w: String,
    pub id: String,
    pub token: String,
}

#[derive(Clone)]
struct Bridge {
    net: Arc<Libp2pNetwork>,
    /// The stream the bridge opens: [`PROTOCOL`] for `/desktop/v1/ws`,
    /// [`crate::shell::PROTOCOL`] for `/shell/v1/ws`.
    protocol: StreamProtocol,
    slots: Arc<tokio::sync::Semaphore>,
}

/// `GET /desktop/v1/ws`: a WebSocket the c0mpute.com/desktop app hands to
/// noVNC. The first text message is a [`BridgeHello`]; the gateway opens a
/// [`PROTOCOL`] stream to that host, answers `ok` (or closes with the reason)
/// and then carries binary RFB frames both ways. The token travels inside the
/// TLS socket, never in the URL.
///
/// `GET /shell/v1/ws` is the same bridge for a rented shell's SSH (issue #725,
/// [`crate::shell`]): same hello, same checks, a [`crate::shell::PROTOCOL`]
/// stream. The bridge carries bytes only; SSH runs end to end between the
/// renter's client and the box, so the renter's key never reaches a gateway.
/// Both share one pool of [`MAX_BRIDGE_SESSIONS`].
pub fn router(net: Arc<Libp2pNetwork>) -> axum::Router {
    use axum::routing::get;
    let slots = Arc::new(tokio::sync::Semaphore::new(MAX_BRIDGE_SESSIONS));
    axum::Router::new()
        .route("/desktop/v1/ws", get(ws_upgrade))
        .with_state(Bridge { net: net.clone(), protocol: PROTOCOL, slots: slots.clone() })
        .merge(axum::Router::new().route(crate::shell::BRIDGE_PATH, get(ws_upgrade)).with_state(Bridge { net, protocol: crate::shell::PROTOCOL, slots }))
}

async fn ws_upgrade(axum::extract::State(b): axum::extract::State<Bridge>, ws: axum::extract::ws::WebSocketUpgrade) -> axum::response::Response {
    ws.protocols(["binary"]).max_message_size(4 * 1024 * 1024).on_upgrade(move |socket| async move {
        if let Err(e) = bridge_session(b, socket).await {
            debug!(err = %format!("{e:#}"), "desktop: bridge session ended");
        }
    })
}

async fn bridge_session(b: Bridge, mut ws: axum::extract::ws::WebSocket) -> Result<()> {
    use axum::extract::ws::{CloseFrame, Message};
    use futures::SinkExt;
    let close = |reason: String| Message::Close(Some(CloseFrame { code: 4000, reason: reason.chars().take(120).collect::<String>().into() }));
    let Ok(_slot) = b.slots.clone().try_acquire_owned() else {
        let _ = ws.send(close("gateway busy".into())).await;
        bail!("bridge full");
    };
    let hello = match tokio::time::timeout(Duration::from_secs(15), ws.recv()).await {
        Ok(Some(Ok(Message::Text(t)))) => serde_json::from_str::<BridgeHello>(t.as_str()).context("bad hello")?,
        _ => bail!("no hello"),
    };
    if hello.v != 1 || !crate::rent::valid_id(&hello.id) || !is_hex(&hello.token, 64) {
        let _ = ws.send(close("bad hello".into())).await;
        bail!("bad hello");
    }
    let stream = match open_stream(&b.net, b.protocol.clone(), &hello.w, &hello.id, &hello.token, Duration::from_secs(30)).await {
        Ok(s) => s,
        Err(e) => {
            let _ = ws.send(close(format!("{e:#}"))).await;
            return Err(e);
        }
    };
    ws.send(Message::Text("ok".into())).await?;
    let (mut sr, mut sw) = stream.split();
    let (mut wtx, mut wrx) = ws.split();
    let up = async {
        while let Some(Ok(m)) = wrx.next().await {
            let data = match m {
                Message::Binary(d) => d,
                Message::Close(_) => break,
                _ => continue,
            };
            if sw.write_all(&data).await.is_err() || sw.flush().await.is_err() {
                break;
            }
        }
        let _ = sw.close().await;
    };
    let down = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = match sr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if wtx.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() {
                break;
            }
        }
        let _ = wtx.send(Message::Close(None)).await;
    };
    tokio::select! {
        _ = up => {},
        _ = down => {},
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn direct_wait_is_bounded() {
        assert_eq!(direct_wait(Duration::from_secs(30)), DIRECT_WAIT_MAX);
        assert_eq!(direct_wait(Duration::from_secs(9)), Duration::from_secs(3));
        assert_eq!(direct_wait(Duration::ZERO), Duration::ZERO);
    }

    #[test]
    fn token_is_derived_and_checked() {
        let t = access_token("rent_abc12345", "Correct-Horse-9");
        assert!(is_hex(&t, 64));
        assert_ne!(t, access_token("rent_abc12345", "other-password"));
        let a = Admit::default();
        a.set([("rent_abc12345".to_string(), 28002u16, "Correct-Horse-9".to_string(), 100u64)]);
        let h = |tok: &str| Hello { v: 1, id: "rent_abc12345".into(), token: tok.into() };
        assert_eq!(a.authorize(&h(&t), 50), Ok(SocketAddr::from(([127, 0, 0, 1], 28002))));
        assert_eq!(a.authorize(&h(&"0".repeat(64)), 50), Err("wrong access token"));
        assert_eq!(a.authorize(&h(&t), 100), Err("the rental has ended"));
        assert_eq!(a.authorize(&Hello { v: 1, id: "rent_zzzzzzzz".into(), token: t.clone() }, 50), Err("no such desktop on this host"));
        assert_eq!(a.authorize(&Hello { v: 1, id: "../etc".into(), token: t }, 50), Err("bad hello"));
    }

    #[test]
    fn link_matches_the_web_format() {
        let link = share_link(APP_URL, "rent_abc12345", "12D3KooWpeer", "Correct-Horse-9", 9);
        let (base, frag) = link.split_once("#d=").unwrap();
        assert_eq!(base, APP_URL);
        let v: serde_json::Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(frag).unwrap()).unwrap();
        assert_eq!(v["a"], json!(access_token("rent_abc12345", "Correct-Horse-9")));
        assert_eq!(v["w"], "12D3KooWpeer");
        // Same derivation the web uses (apps/web/src/lib/rentals/desktop.ts).
        assert_eq!(access_token("rent_abc12345", "pw"), hex::encode(Sha256::digest(b"c0mpute-desktop-access:rent_abc12345:pw")));
    }

    #[tokio::test]
    async fn handshake_and_pipe_over_an_in_memory_stream() {
        let srv = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = srv.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = srv.accept().await.unwrap();
            s.write_all(b"RFB 003.008\n").await.unwrap();
            let mut b = [0u8; 4];
            s.read_exact(&mut b).await.unwrap();
            s.write_all(&b).await.unwrap();
        });
        let (client, server) = duplex();
        tokio::spawn(async move {
            let mut server = server;
            let line = read_line(&mut server, MAX_HELLO).await.unwrap();
            let h: Hello = serde_json::from_str(&line).unwrap();
            assert_eq!(h.id, "rent_abc12345");
            server.write_all(b"ok\n").await.unwrap();
            let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            pipe(server, tcp).await;
        });
        let mut c = client;
        client_handshake(&mut c, "rent_abc12345", &"a".repeat(64)).await.unwrap();
        let mut b = [0u8; 12];
        c.read_exact(&mut b).await.unwrap();
        assert_eq!(&b, b"RFB 003.008\n");
        c.write_all(b"ping").await.unwrap();
        c.flush().await.unwrap();
        let mut e = [0u8; 4];
        c.read_exact(&mut e).await.unwrap();
        assert_eq!(&e, b"ping");
    }

    pub(crate) fn duplex() -> (Compat<tokio::io::DuplexStream>, Compat<tokio::io::DuplexStream>) {
        let (a, b) = tokio::io::duplex(64 * 1024);
        (Compat(a), Compat(b))
    }

    /// Minimal tokio -> futures-io adapter (no tokio-util dependency).
    pub(crate) struct Compat<T>(pub(crate) T);
    impl<T: tokio::io::AsyncRead + Unpin> futures::AsyncRead for Compat<T> {
        fn poll_read(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &mut [u8]) -> std::task::Poll<std::io::Result<usize>> {
            let mut rb = tokio::io::ReadBuf::new(buf);
            match std::pin::Pin::new(&mut self.0).poll_read(cx, &mut rb) {
                std::task::Poll::Ready(Ok(())) => std::task::Poll::Ready(Ok(rb.filled().len())),
                std::task::Poll::Ready(Err(e)) => std::task::Poll::Ready(Err(e)),
                std::task::Poll::Pending => std::task::Poll::Pending,
            }
        }
    }
    impl<T: tokio::io::AsyncWrite + Unpin> futures::AsyncWrite for Compat<T> {
        fn poll_write(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &[u8]) -> std::task::Poll<std::io::Result<usize>> {
            std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
        }
        fn poll_flush(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
            std::pin::Pin::new(&mut self.0).poll_flush(cx)
        }
        fn poll_close(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<std::io::Result<()>> {
            std::pin::Pin::new(&mut self.0).poll_shutdown(cx)
        }
    }
}
