//! Rent-a-shell over the c0mpute network: the SSH transport (issue #725).
//!
//! A rented shell (or W3BS OS box, [`crate::rent`], DIP 0038) runs sshd on
//! port 2222 in its container. A host with a public address also publishes it
//! on `[rent] public_host:<port>`, as before. A host without one (a home
//! machine behind a router) publishes it on 127.0.0.1 only, and the way in is
//! a libp2p stream on [`PROTOCOL`], exactly like a desktop's VNC
//! ([`crate::desktop`]): the client sends one [`Hello`] line with the rental
//! id and an access token, the host checks it and pipes the stream into the
//! box's sshd. Every new host admits shells this way, public address or not.
//!
//! What travels is the SSH protocol itself: the renter's `ssh` runs its own
//! handshake with the box's sshd and logs in with the renter's own key. Neither
//! the host's stream handler nor a gateway bridge (`/shell/v1/ws`) ever sees
//! the key or the session's plaintext; they carry bytes.
//!
//! The access token is derived, not stored: `sha256("c0mpute-shell-access:" +
//! rental id + ":" + secret)` in hex ([`access_token`]). c0mpute.com makes a
//! secret for every new shell order and sends it to the host in the signed
//! poll (the `password` field a desktop already uses), and shows the token to
//! the renter only. The rent agent refreshes the admitted set after every
//! poll; a stream is refused once its rental is gone or past its expiry, and
//! an open one is cut within [`RECHECK`] of that.
//!
//! Clients: `c0mpute rent ssh <id>` runs `ssh` with a `ProxyCommand` of
//! `c0mpute rent ssh-proxy <id>`, which pipes stdin/stdout to the box, over
//! the c0mpute network directly ([`proxy_stdio`]) or through a gateway's
//! WebSocket bridge ([`open_via_gateway`]).

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use c0mpute_net::Libp2pNetwork;
use c0mpute_net::libp2p::StreamProtocol;
use c0mpute_net::libp2p::swarm::Stream as P2pStream;
use futures::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, SinkExt, StreamExt};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tracing::{debug, info};

use crate::desktop::{Hello, is_hex, read_line, same};

/// The libp2p protocol an SSH session travels on.
pub const PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/shell/1");
/// The gateway's WebSocket bridge for SSH ([`crate::desktop::router`]).
pub const BRIDGE_PATH: &str = "/shell/v1/ws";
/// The gateway `c0mpute rent ssh-proxy` falls back to.
pub const DEFAULT_GATEWAY: &str = "https://gateway.c0mpute.com";
/// Longest hello line read before giving up on a stream.
const MAX_HELLO: usize = 512;
/// SSH streams open to one shell at once.
const MAX_SESSIONS_PER_SHELL: usize = 8;
/// SSH streams one host carries at once, over all its shells.
const MAX_SESSIONS: usize = 64;
/// A session that moves no byte either way for this long is closed. `ssh -o
/// ServerAliveInterval=30` (what `c0mpute rent ssh` passes) keeps an idle
/// login open.
pub const IDLE: Duration = Duration::from_secs(3600);
/// How often an open session checks its rental is still live.
pub const RECHECK: Duration = Duration::from_secs(30);

/// The access token for a rental (64 lowercase hex). Keep in step with
/// `shellToken` in apps/web/src/lib/rentals/shell.ts.
pub fn access_token(rental_id: &str, secret: &str) -> String {
    hex::encode(Sha256::digest(format!("c0mpute-shell-access:{rental_id}:{secret}").as_bytes()))
}

/// The line for `ProxyCommand` (in `ssh -o` or `~/.ssh/config`).
pub fn proxy_command(rental_id: &str) -> String {
    format!("c0mpute rent ssh-proxy {rental_id}")
}

/// A plain `ssh` command line that reaches a shell over the c0mpute network.
pub fn ssh_command(rental_id: &str, user: &str) -> String {
    format!("ssh -o ProxyCommand='{}' -o ServerAliveInterval=30 {user}@{rental_id}", proxy_command(rental_id))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

// ── host side ───────────────────────────────────────────────────────────

/// The shells this host admits: their sshd on loopback and their tokens.
#[derive(Default)]
pub struct Admit {
    /// rental id -> (sshd address, access token, expires).
    shells: Mutex<HashMap<String, (SocketAddr, String, u64)>>,
    sessions: Mutex<HashMap<String, Arc<AtomicUsize>>>,
    total: Arc<AtomicUsize>,
}

/// One admitted session; frees its slots when dropped.
pub struct Slot {
    mine: Arc<AtomicUsize>,
    total: Arc<AtomicUsize>,
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.mine.fetch_sub(1, Ordering::SeqCst);
        self.total.fetch_sub(1, Ordering::SeqCst);
    }
}

impl Admit {
    /// Replace the admitted shells: `(rental id, loopback port, secret, expires)`.
    /// A shell left out (stopped, ended, no secret in this poll) is refused from now on.
    pub fn set(&self, running: impl IntoIterator<Item = (String, u16, String, u64)>) {
        if let Ok(mut g) = self.shells.lock() {
            *g = running
                .into_iter()
                .map(|(id, port, secret, exp)| {
                    let t = access_token(&id, &secret);
                    (id, (SocketAddr::from(([127, 0, 0, 1], port)), t, exp))
                })
                .collect();
        }
    }

    /// The same checks as a desktop: a well-formed hello, a shell on this
    /// host, its token (so only the renter c0mpute.com showed it to), and a
    /// rental that has not ended.
    pub fn authorize(&self, hello: &Hello, now: u64) -> std::result::Result<SocketAddr, &'static str> {
        if hello.v != 1 || !crate::rent::valid_id(&hello.id) || !is_hex(&hello.token, 64) {
            return Err("bad hello");
        }
        let g = self.shells.lock().map_err(|_| "busy")?;
        let Some((addr, token, exp)) = g.get(&hello.id) else { return Err("no such shell on this host") };
        if !same(token, &hello.token) {
            return Err("wrong access token");
        }
        if *exp <= now {
            return Err("the rental has ended");
        }
        Ok(*addr)
    }

    /// Take a session slot for `id`, or None when the shell or the host is full.
    pub fn enter(&self, id: &str) -> Option<Slot> {
        let mine = self.sessions.lock().ok()?.entry(id.to_string()).or_default().clone();
        let slot = Slot { mine: mine.clone(), total: self.total.clone() };
        mine.fetch_add(1, Ordering::SeqCst);
        self.total.fetch_add(1, Ordering::SeqCst);
        if mine.load(Ordering::SeqCst) > MAX_SESSIONS_PER_SHELL || self.total.load(Ordering::SeqCst) > MAX_SESSIONS {
            return None; // dropping the slot gives both back
        }
        Some(slot)
    }
}

/// The process-wide admit list the rent agent keeps current.
pub fn admit() -> Arc<Admit> {
    static A: std::sync::OnceLock<Arc<Admit>> = std::sync::OnceLock::new();
    A.get_or_init(|| Arc::new(Admit::default())).clone()
}

/// Accept SSH sessions on [`PROTOCOL`] for rented shells on this host.
pub fn serve_sessions(net: Arc<Libp2pNetwork>) -> Result<tokio::task::JoinHandle<()>> {
    let mut incoming = net.stream_control().accept(PROTOCOL).map_err(|e| anyhow!("accept {PROTOCOL}: {e}"))?;
    info!("shell: accepting SSH sessions over the c0mpute network");
    Ok(tokio::spawn(async move {
        while let Some((peer, stream)) = incoming.next().await {
            tokio::spawn(async move {
                if let Err(e) = session(admit(), stream, RECHECK, IDLE).await {
                    debug!(%peer, err = %format!("{e:#}"), "shell: session ended");
                }
            });
        }
    }))
}

/// One incoming stream: hello, checks, then bytes to and from the box's sshd
/// until either side closes, the rental ends, or nothing moves for `idle`.
pub(crate) async fn session<S: AsyncRead + AsyncWrite + Unpin + Send>(admit: Arc<Admit>, mut stream: S, recheck: Duration, idle: Duration) -> Result<()> {
    let line = tokio::time::timeout(Duration::from_secs(15), read_line(&mut stream, MAX_HELLO)).await.context("no hello")??;
    let hello: Hello = serde_json::from_str(&line).context("hello is not JSON")?;
    let refuse = |e: &str| format!("err {e}\n");
    let addr = match admit.authorize(&hello, now_secs()) {
        Ok(a) => a,
        Err(e) => {
            let _ = stream.write_all(refuse(e).as_bytes()).await;
            let _ = stream.close().await;
            bail!("refused: {e}");
        }
    };
    let Some(_slot) = admit.enter(&hello.id) else {
        let _ = stream.write_all(refuse("too many sessions").as_bytes()).await;
        let _ = stream.close().await;
        bail!("too many sessions");
    };
    let tcp = tokio::time::timeout(Duration::from_secs(10), tokio::net::TcpStream::connect(addr)).await.context("the shell's sshd timed out")?.context("the shell's sshd")?;
    tcp.set_nodelay(true).ok();
    stream.write_all(b"ok\n").await?;
    stream.flush().await?;
    let (r, w) = tcp.into_split();
    let (up, down, why) = pipe_watched(stream, r, w, idle, recheck, || admit.authorize(&hello, now_secs()).is_ok()).await;
    debug!(id = %hello.id, up, down, why, "shell: session closed");
    Ok(())
}

/// Pipe a futures-io stream to a tokio reader/writer pair both ways until
/// either side closes, `still()` turns false (checked every `recheck`), or no
/// byte moves for `idle`. Returns the bytes moved each way and why it ended.
pub async fn pipe_watched<S, R, W>(s: S, mut r: R, mut w: W, idle: Duration, recheck: Duration, still: impl Fn() -> bool) -> (u64, u64, &'static str)
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let start = Instant::now();
    let last = AtomicU64::new(0);
    let touch = || last.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
    let (up_n, down_n) = (AtomicU64::new(0), AtomicU64::new(0));
    let (mut sr, mut sw) = s.split();
    let up = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = match sr.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if w.write_all(&buf[..n]).await.is_err() || w.flush().await.is_err() {
                break;
            }
            up_n.fetch_add(n as u64, Ordering::Relaxed);
            touch();
        }
        let _ = w.shutdown().await;
    };
    let down = async {
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = match r.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if sw.write_all(&buf[..n]).await.is_err() || sw.flush().await.is_err() {
                break;
            }
            down_n.fetch_add(n as u64, Ordering::Relaxed);
            touch();
        }
        let _ = sw.close().await;
    };
    let watch = async {
        loop {
            tokio::time::sleep(recheck.min(idle)).await;
            if !still() {
                return "the rental ended";
            }
            if (start.elapsed().as_millis() as u64).saturating_sub(last.load(Ordering::Relaxed)) >= idle.as_millis() as u64 {
                return "idle";
            }
        }
    };
    // SSH has no half-close worth keeping: either side closing ends it.
    let why = tokio::select! {
        _ = up => "client closed",
        _ = down => "sshd closed",
        why = watch => why,
    };
    (up_n.load(Ordering::Relaxed), down_n.load(Ordering::Relaxed), why)
}

// ── client side ─────────────────────────────────────────────────────────

/// Open an SSH stream to a shell over the c0mpute network: dial the host,
/// open [`PROTOCOL`], shake hands. After it the stream is the box's sshd.
pub async fn open_session(net: &Libp2pNetwork, host_peer: &str, id: &str, token: &str, timeout: Duration) -> Result<P2pStream> {
    crate::desktop::open_stream(net, PROTOCOL, host_peer, id, token, timeout).await
}

/// `ssh -o ProxyCommand=...` over a libp2p stream: stdin to the box, the box to stdout.
pub async fn proxy_stdio(stream: P2pStream) -> Result<()> {
    let (_, _, why) = pipe_watched(stream, tokio::io::stdin(), tokio::io::stdout(), Duration::from_secs(365 * 86_400), Duration::from_secs(3600), || true).await;
    debug!(why, "shell: proxy closed");
    Ok(())
}

/// The bridge's WebSocket URL for a gateway base (`https://gateway.c0mpute.com`).
pub fn bridge_url(gateway: &str) -> Result<String> {
    let base = gateway.trim().trim_end_matches('/');
    if !(base.starts_with("https://") || base.starts_with("http://")) {
        bail!("gateway: an http(s) URL, e.g. {DEFAULT_GATEWAY}");
    }
    let host = base.split_once("://").map(|(_, h)| h).unwrap_or("");
    let host = host.split('/').next().unwrap_or("");
    if host.is_empty() {
        bail!("gateway: no host in {gateway}");
    }
    Ok(format!("{}://{host}{BRIDGE_PATH}", if base.starts_with("https://") { "https" } else { "http" }))
}

/// A WebSocket to a gateway's `/shell/v1/ws`, handshaken to the shell: the
/// gateway opened the [`PROTOCOL`] stream and the host said `ok`. Plain
/// reqwest (HTTP/1.1 upgrade, the node's own TLS) + tungstenite framing.
pub async fn open_via_gateway(gateway: &str, host_peer: &str, id: &str, token: &str) -> Result<tokio_tungstenite::WebSocketStream<reqwest::Upgraded>> {
    use tokio_tungstenite::tungstenite::Message;
    let url = bridge_url(gateway)?;
    let key = base64::engine::general_purpose::STANDARD.encode(rand::random::<[u8; 16]>());
    let client = reqwest::Client::builder().http1_only().connect_timeout(Duration::from_secs(15)).build()?;
    let res = client
        .get(&url)
        .header(reqwest::header::CONNECTION, "Upgrade")
        .header(reqwest::header::UPGRADE, "websocket")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", key)
        .send()
        .await
        .with_context(|| format!("reach {url}"))?;
    if res.status() != reqwest::StatusCode::SWITCHING_PROTOCOLS {
        bail!("{url} did not open a WebSocket (HTTP {}); the gateway may not carry shells yet", res.status());
    }
    let up = res.upgrade().await.context("upgrade to a WebSocket")?;
    let mut ws = tokio_tungstenite::WebSocketStream::from_raw_socket(up, tokio_tungstenite::tungstenite::protocol::Role::Client, None).await;
    let hello = serde_json::json!({"v": 1, "w": host_peer, "id": id, "token": token}).to_string();
    ws.send(Message::Text(hello.into())).await?;
    match tokio::time::timeout(Duration::from_secs(45), ws.next()).await {
        Ok(Some(Ok(Message::Text(t)))) if t.as_str() == "ok" => Ok(ws),
        Ok(Some(Ok(Message::Close(Some(f))))) => bail!("the gateway refused: {}", f.reason.as_str()),
        Ok(Some(Ok(m))) => bail!("unexpected answer from the gateway: {m:?}"),
        Ok(Some(Err(e))) => Err(anyhow!(e).context("the gateway's WebSocket")),
        Ok(None) => bail!("the gateway closed the WebSocket"),
        Err(_) => bail!("the gateway did not answer"),
    }
}

/// `ssh -o ProxyCommand=...` through a gateway's WebSocket: stdin to binary
/// frames, binary frames to stdout.
pub async fn proxy_stdio_ws<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin>(ws: tokio_tungstenite::WebSocketStream<T>) -> Result<()> {
    use tokio_tungstenite::tungstenite::Message;
    let (mut tx, mut rx) = ws.split();
    let up = async {
        let mut stdin = tokio::io::stdin();
        let mut buf = vec![0u8; 32 * 1024];
        loop {
            let n = match stdin.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => n,
            };
            if tx.send(Message::Binary(buf[..n].to_vec().into())).await.is_err() {
                break;
            }
        }
        let _ = tx.send(Message::Close(None)).await;
    };
    let down = async {
        let mut stdout = tokio::io::stdout();
        while let Some(Ok(m)) = rx.next().await {
            match m {
                Message::Binary(d) => {
                    if stdout.write_all(&d).await.is_err() || stdout.flush().await.is_err() {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
    };
    tokio::select! {
        _ = up => {},
        _ = down => {},
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::desktop::client_handshake;
    use crate::desktop::tests::duplex;

    const ID: &str = "rent_shel0001";
    const SECRET: &str = "Correct-Horse-Battery-9";

    /// A loopback TCP echo standing in for the box's sshd.
    async fn echo() -> u16 {
        let srv = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = srv.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                let Ok((mut s, _)) = srv.accept().await else { return };
                tokio::spawn(async move {
                    let _ = s.write_all(b"SSH-2.0-OpenSSH_9.9\r\n").await;
                    let mut b = [0u8; 1024];
                    while let Ok(n) = s.read(&mut b).await {
                        if n == 0 || s.write_all(&b[..n]).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        port
    }

    fn admit_with(port: u16, exp: u64) -> Arc<Admit> {
        let a = Arc::new(Admit::default());
        a.set([(ID.to_string(), port, SECRET.to_string(), exp)]);
        a
    }

    /// Run `session` on one end of an in-memory stream, return the other.
    fn serve(a: Arc<Admit>, recheck: Duration) -> (crate::desktop::tests::Compat<tokio::io::DuplexStream>, tokio::task::JoinHandle<Result<()>>) {
        let (client, server) = duplex();
        let h = tokio::spawn(session(a, server, recheck, IDLE));
        (client, h)
    }

    #[test]
    fn token_is_its_own_and_checked() {
        let t = access_token(ID, SECRET);
        assert!(is_hex(&t, 64));
        // Not the desktop token for the same id and secret: a desktop link never opens a shell.
        assert_ne!(t, crate::desktop::access_token(ID, SECRET));
        assert_eq!(t, hex::encode(Sha256::digest(format!("c0mpute-shell-access:{ID}:{SECRET}").as_bytes())));
        let a = admit_with(28010, 100);
        let h = |id: &str, tok: &str| Hello { v: 1, id: id.into(), token: tok.into() };
        assert_eq!(a.authorize(&h(ID, &t), 50), Ok(SocketAddr::from(([127, 0, 0, 1], 28010))), "sshd on loopback only");
        assert_eq!(a.authorize(&h(ID, &access_token(ID, "someone-elses-secret")), 50), Err("wrong access token"));
        assert_eq!(a.authorize(&h("rent_other001", &t), 50), Err("no such shell on this host"));
        assert_eq!(a.authorize(&h(ID, &t), 100), Err("the rental has ended"));
        assert_eq!(a.authorize(&Hello { v: 2, ..h(ID, &t) }, 50), Err("bad hello"));
        assert_eq!(a.authorize(&h("../etc/passwd", &t), 50), Err("bad hello"));
        a.set([]);
        assert_eq!(a.authorize(&h(ID, &t), 50), Err("no such shell on this host"), "stopped: refused at once");
    }

    #[test]
    fn sessions_are_bounded() {
        let a = admit_with(28010, u64::MAX);
        let held: Vec<Slot> = (0..MAX_SESSIONS_PER_SHELL).map(|_| a.enter(ID).expect("room")).collect();
        assert!(a.enter(ID).is_none(), "one shell holds at most {MAX_SESSIONS_PER_SHELL}");
        drop(held);
        assert!(a.enter(ID).is_some(), "slots come back");
        let many: Vec<Slot> = (0..MAX_SESSIONS).filter_map(|i| a.enter(&format!("rent_many{i:04}"))).collect();
        assert_eq!(many.len(), MAX_SESSIONS);
        assert!(a.enter("rent_onemore1").is_none(), "the host holds at most {MAX_SESSIONS}");
    }

    #[tokio::test]
    async fn a_stream_for_someone_elses_rental_is_refused() {
        let a = admit_with(echo().await, u64::MAX);
        // Another renter's token (their own rental's secret) for this rental id.
        let (mut c, h) = serve(a.clone(), RECHECK);
        let e = client_handshake(&mut c, ID, &access_token(ID, "not-this-renters-secret")).await.unwrap_err();
        assert!(format!("{e:#}").contains("wrong access token"), "{e:#}");
        assert!(h.await.unwrap().is_err());
        // A rental that is not on this host.
        let (mut c, _) = serve(a, RECHECK);
        let e = client_handshake(&mut c, "rent_notours1", &access_token("rent_notours1", SECRET)).await.unwrap_err();
        assert!(format!("{e:#}").contains("no such shell"), "{e:#}");
    }

    #[tokio::test]
    async fn a_stream_after_the_rental_ended_is_refused() {
        let port = echo().await;
        // Past its expiry.
        let (mut c, _) = serve(admit_with(port, 1), RECHECK);
        let e = client_handshake(&mut c, ID, &access_token(ID, SECRET)).await.unwrap_err();
        assert!(format!("{e:#}").contains("the rental has ended"), "{e:#}");
        // Stopped: the next poll left it out of the admit list.
        let a = admit_with(port, u64::MAX);
        a.set([]);
        let (mut c, _) = serve(a, RECHECK);
        let e = client_handshake(&mut c, ID, &access_token(ID, SECRET)).await.unwrap_err();
        assert!(format!("{e:#}").contains("no such shell"), "{e:#}");
    }

    #[tokio::test]
    async fn bytes_round_trip_to_sshd_and_end_with_the_rental() {
        let a = admit_with(echo().await, u64::MAX);
        let (mut c, h) = serve(a.clone(), Duration::from_millis(100));
        client_handshake(&mut c, ID, &access_token(ID, SECRET)).await.unwrap();
        let mut banner = [0u8; 21];
        c.read_exact(&mut banner).await.unwrap();
        assert_eq!(&banner, b"SSH-2.0-OpenSSH_9.9\r\n");
        c.write_all(b"ssh-bytes").await.unwrap();
        c.flush().await.unwrap();
        let mut back = [0u8; 9];
        c.read_exact(&mut back).await.unwrap();
        assert_eq!(&back, b"ssh-bytes");
        // The rental ends: the open session is cut at the next recheck.
        a.set([]);
        let done = tokio::time::timeout(Duration::from_secs(5), h).await.expect("cut when the rental ended");
        assert!(done.unwrap().is_ok());
        let mut rest = Vec::new();
        let _ = tokio::time::timeout(Duration::from_secs(2), c.read_to_end(&mut rest)).await.expect("stream closed");
    }

    #[tokio::test]
    async fn an_idle_session_is_closed() {
        let port = echo().await;
        let (client, server) = duplex();
        let a = admit_with(port, u64::MAX);
        let h = tokio::spawn(session(a, server, Duration::from_millis(50), Duration::from_millis(200)));
        let mut c = client;
        client_handshake(&mut c, ID, &access_token(ID, SECRET)).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), h).await.expect("closed when idle").unwrap().unwrap();
    }

    #[test]
    fn commands_and_bridge_url() {
        assert_eq!(proxy_command(ID), "c0mpute rent ssh-proxy rent_shel0001");
        assert_eq!(ssh_command(ID, "c0"), "ssh -o ProxyCommand='c0mpute rent ssh-proxy rent_shel0001' -o ServerAliveInterval=30 c0@rent_shel0001");
        assert_eq!(ssh_command(ID, "alice"), "ssh -o ProxyCommand='c0mpute rent ssh-proxy rent_shel0001' -o ServerAliveInterval=30 alice@rent_shel0001");
        assert_eq!(bridge_url("https://gateway.c0mpute.com").unwrap(), "https://gateway.c0mpute.com/shell/v1/ws");
        assert_eq!(bridge_url("http://127.0.0.1:7777/x?y").unwrap(), "http://127.0.0.1:7777/shell/v1/ws");
        assert!(bridge_url("ftp://x").is_err());
    }
}
