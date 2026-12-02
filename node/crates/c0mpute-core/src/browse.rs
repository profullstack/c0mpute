//! Distributed browsing over the c0mpute network (DIP 0041): the CDP transport.
//!
//! A browser session is a rental of kind `browser` ([`crate::rent`]): a
//! tron-headless container (headless Chromium from TronBrowser) whose Chrome
//! DevTools Protocol endpoint is published on its host's loopback only. The
//! way in is a libp2p stream on [`PROTOCOL`]: the client opens it to the
//! host's peer id and sends one [`Hello`] line with the rental id and a token;
//! the host checks the token, opens the browser's CDP WebSocket itself and
//! carries CDP messages as length-prefixed frames ([`write_frame`]). libp2p
//! streams are Noise-encrypted to the host's key.
//!
//! Two tokens, both derived (never stored) from the rental id and its secret:
//! a control token (`sha256("c0mpute-browse-control:" + id + ":" + secret)`)
//! drives the browser; a view token (`...-view:...`) only watches it. The
//! host enforces view-only itself ([`VIEW_METHODS`]): anything but the
//! screencast and target listing is answered with an error, so a shared
//! live-view link cannot click, type or navigate.
//!
//! Browsers reach a session through a gateway (`/browse/v1/ws`, [`router`]):
//! the c0mpute.com/browse viewer sends the hello as its first WebSocket text
//! message, then CDP JSON in text messages. Agents use `c0mpute rent cdp`
//! ([`serve_cdp`]), which serves a plain local CDP endpoint (`/json/version`
//! plus a WebSocket) that Puppeteer, Playwright or any CDP client connects to.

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
use futures::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tracing::{debug, info, warn};

use crate::desktop::read_line;

/// The libp2p protocol a CDP session travels on.
pub const PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/browse/1");
/// TronBrowser's headless image (ghcr.io/profullstack/tron-headless), pinned
/// by digest: headless ungoogled-chromium, CDP on :9222, runs as uid 1000,
/// runs its CMD in the foreground and exits when it does. v3.23.0: the
/// real TronBrowser build (launcher profile, bundled extensions, new-tab
/// page, pit.world search) on the pinned engine, headful under Xvfb.
/// v3.24.0: CoinPay Wallet bundled next to MarkSyncr; TRON_EXTENSIONS fetches
/// TronBrowser store plugins at start, TRON_EXTENSIONS_OFF drops built-ins.
/// Index digest (linux/amd64), resolved 2026-12-02.
pub const IMAGE: &str = "ghcr.io/profullstack/tron-headless@sha256:4e8d33465f7524930b518e8ac8d60ad021f5eecafa23bf67c017eba0b37a65fe";
/// Where a session's TronBrowser fetches store plugins (TRONBROWSER_STORE):
/// c0mpute.com serves the TronBrowser store API over the plugins hosted on
/// the c0mpute network (apps/web/src/app/api/store).
pub const PLUGIN_STORE: &str = "https://c0mpute.com";
/// CDP inside the container.
pub const CDP_PORT: u16 = 9222;
/// Window size the browser starts with (TRON_WINDOW).
pub const WINDOW: &str = "1280,800";
/// The viewer the links open; everything after `#` stays in the browser.
pub const APP_URL: &str = "https://c0mpute.com/browse";
const MAX_HELLO: usize = 512;
/// Largest CDP message carried (a full-page screenshot fits).
pub const MAX_FRAME: usize = 32 * 1024 * 1024;
/// CDP sessions open to one browser at once (viewers and agents together).
const MAX_SESSIONS_PER_BROWSER: usize = 8;
/// Bridge sessions one gateway carries at once.
const MAX_BRIDGE_SESSIONS: usize = 64;

/// What a view-only session may call: list and attach to tabs, and watch the
/// screencast. Nothing that changes the page.
pub const VIEW_METHODS: &[&str] = &[
    "Target.getTargets",
    "Target.setDiscoverTargets",
    "Target.attachToTarget",
    "Target.detachFromTarget",
    "Target.getTargetInfo",
    "Page.enable",
    "Page.startScreencast",
    "Page.stopScreencast",
    "Page.screencastFrameAck",
    "Page.getNavigationHistory",
    "Page.getLayoutMetrics",
];

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn token(kind: &str, rental_id: &str, secret: &str) -> String {
    hex::encode(Sha256::digest(format!("c0mpute-browse-{kind}:{rental_id}:{secret}").as_bytes()))
}

/// The token that drives the browser (64 lowercase hex).
pub fn control_token(rental_id: &str, secret: &str) -> String {
    token("control", rental_id, secret)
}

/// The token that only watches it.
pub fn view_token(rental_id: &str, secret: &str) -> String {
    token("view", rental_id, secret)
}

/// Constant-time equality for two tokens.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Access {
    Control,
    View,
}

impl Access {
    pub fn name(self) -> &'static str {
        match self {
            Access::Control => "control",
            Access::View => "view",
        }
    }
}

/// The c0mpute.com/browse link. `access` picks the token it carries; a
/// control link also carries the view token so its holder can share a
/// watch-only link.
pub fn share_link(base: &str, rental_id: &str, host_peer: &str, secret: &str, expires: u64, access: Access) -> String {
    let mut payload = json!({"v": 1, "id": rental_id, "w": host_peer, "e": expires, "m": access.name()});
    match access {
        Access::Control => {
            payload["a"] = json!(control_token(rental_id, secret));
            payload["vt"] = json!(view_token(rental_id, secret));
        }
        Access::View => payload["a"] = json!(view_token(rental_id, secret)),
    }
    let enc = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(serde_json::to_vec(&payload).unwrap_or_default());
    format!("{base}#b={enc}")
}

// ── framing ─────────────────────────────────────────────────────────────

/// One frame: 4-byte big-endian length, then that many bytes (one CDP message).
pub async fn write_frame<W: AsyncWrite + Unpin>(w: &mut W, data: &[u8]) -> Result<()> {
    if data.is_empty() || data.len() > MAX_FRAME {
        bail!("frame of {} bytes", data.len());
    }
    w.write_all(&(data.len() as u32).to_be_bytes()).await?;
    w.write_all(data).await?;
    w.flush().await?;
    Ok(())
}

/// Read one frame; None when the stream ended cleanly between frames.
pub async fn read_frame<R: AsyncRead + Unpin>(r: &mut R) -> Result<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        let n = r.read(&mut len[got..]).await?;
        if n == 0 {
            if got == 0 {
                return Ok(None);
            }
            bail!("stream closed inside a frame header");
        }
        got += n;
    }
    let n = u32::from_be_bytes(len) as usize;
    if n == 0 || n > MAX_FRAME {
        bail!("bad frame length {n}");
    }
    let mut buf = vec![0u8; n];
    r.read_exact(&mut buf).await?;
    Ok(Some(buf))
}

/// May `access` send this CDP message? Err carries the error reply to send back.
pub fn check(access: Access, msg: &[u8]) -> std::result::Result<(), Vec<u8>> {
    let v: Value = match serde_json::from_slice(msg) {
        Ok(v @ Value::Object(_)) => v,
        _ => return Err(br#"{"error":{"code":-32700,"message":"not a CDP message"}}"#.to_vec()),
    };
    if access == Access::Control {
        return Ok(());
    }
    let method = v.get("method").and_then(Value::as_str).unwrap_or("");
    if VIEW_METHODS.contains(&method) {
        return Ok(());
    }
    let mut err = json!({"id": v.get("id").cloned().unwrap_or(Value::Null), "error": {"code": -32000, "message": "view-only session: only watching is allowed"}});
    if let Some(s) = v.get("sessionId") {
        err["sessionId"] = s.clone();
    }
    Err(serde_json::to_vec(&err).unwrap_or_default())
}

// ── session handshake ───────────────────────────────────────────────────

/// The first line a client writes on a [`PROTOCOL`] stream.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Hello {
    pub v: u32,
    /// The rental id (`rent_...`).
    pub id: String,
    /// A control or view token (64 hex).
    pub token: String,
}

/// Client side: send the hello, wait for `ok <access>`. After it the stream
/// carries CDP frames both ways.
pub async fn client_handshake<S: AsyncRead + AsyncWrite + Unpin>(s: &mut S, id: &str, token: &str) -> Result<Access> {
    let mut line = serde_json::to_vec(&Hello { v: 1, id: id.into(), token: token.into() })?;
    line.push(b'\n');
    s.write_all(&line).await?;
    s.flush().await?;
    let reply = tokio::time::timeout(Duration::from_secs(30), read_line(s, MAX_HELLO)).await.context("the host did not answer")??;
    match reply.as_str() {
        "ok control" => Ok(Access::Control),
        "ok view" => Ok(Access::View),
        r => match r.strip_prefix("err ") {
            Some(e) => bail!("the host refused: {e}"),
            None => bail!("unexpected reply: {r}"),
        },
    }
}

/// Open a CDP session to a browser: dial the host, open the stream, shake hands.
pub async fn open_session(net: &Libp2pNetwork, host_peer: &str, id: &str, token: &str, timeout: Duration) -> Result<(P2pStream, Access)> {
    let peer: PeerId = host_peer.parse().context("host is not a peer id")?;
    // A fresh node (`c0mpute rent cdp|connect`) may not know the host's
    // addresses yet: dial it (DHT lookup if needed) before opening the stream.
    net.reach(peer, timeout).await.context("could not reach the host over the c0mpute network")?;
    let mut s = tokio::time::timeout(timeout, async { net.stream_control().open_stream(peer, PROTOCOL).await.map_err(|e| anyhow!("{e}")) })
        .await
        .context("timed out reaching the host")??;
    let access = client_handshake(&mut s, id, token).await?;
    Ok((s, access))
}

// ── host side ───────────────────────────────────────────────────────────

#[derive(Clone)]
struct Admitted {
    port: u16,
    control: String,
    view: String,
    expires: u64,
}

/// The browsers this host admits sessions to, kept current by the rent agent.
#[derive(Default)]
pub struct Admit {
    browsers: Mutex<HashMap<String, Admitted>>,
    sessions: Mutex<HashMap<String, Arc<AtomicUsize>>>,
}

impl Admit {
    /// Replace the admitted browsers: `(rental id, loopback port, secret, expires)`.
    pub fn set(&self, running: impl IntoIterator<Item = (String, u16, String, u64)>) {
        if let Ok(mut g) = self.browsers.lock() {
            *g = running
                .into_iter()
                .map(|(id, port, secret, expires)| {
                    let a = Admitted { port, control: control_token(&id, &secret), view: view_token(&id, &secret), expires };
                    (id, a)
                })
                .collect();
        }
    }

    pub fn authorize(&self, hello: &Hello, now: u64) -> std::result::Result<(u16, Access), &'static str> {
        if hello.v != 1 || !crate::rent::valid_id(&hello.id) || !is_hex(&hello.token, 64) {
            return Err("bad hello");
        }
        let g = self.browsers.lock().map_err(|_| "busy")?;
        let Some(a) = g.get(&hello.id) else { return Err("no such browser on this host") };
        let access = if same(&a.control, &hello.token) {
            Access::Control
        } else if same(&a.view, &hello.token) {
            Access::View
        } else {
            return Err("wrong access token");
        };
        if a.expires <= now {
            return Err("the session has ended");
        }
        Ok((a.port, access))
    }
}

/// The process-wide admit list the rent agent keeps current.
pub fn admit() -> Arc<Admit> {
    static A: std::sync::OnceLock<Arc<Admit>> = std::sync::OnceLock::new();
    A.get_or_init(|| Arc::new(Admit::default())).clone()
}

/// Accept CDP sessions on [`PROTOCOL`] for browsers on this host.
pub fn serve_sessions(net: Arc<Libp2pNetwork>) -> Result<tokio::task::JoinHandle<()>> {
    let mut incoming = net.stream_control().accept(PROTOCOL).map_err(|e| anyhow!("accept {PROTOCOL}: {e}"))?;
    info!("browse: accepting CDP sessions over the c0mpute network");
    Ok(tokio::spawn(async move {
        while let Some((peer, stream)) = incoming.next().await {
            tokio::spawn(async move {
                if let Err(e) = session(admit(), stream).await {
                    debug!(%peer, err = %format!("{e:#}"), "browse: session ended");
                }
            });
        }
    }))
}

fn now_secs() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The browser-level CDP WebSocket URL of the container on `port`. Only the
/// path of Chrome's answer is used, so the URL always points at loopback.
pub async fn cdp_url(port: u16) -> Result<String> {
    let v: Value = reqwest::Client::new()
        .get(format!("http://127.0.0.1:{port}/json/version"))
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .context("the browser's CDP endpoint")?
        .json()
        .await
        .context("read /json/version")?;
    ws_path_url(port, v["webSocketDebuggerUrl"].as_str().unwrap_or(""))
}

fn ws_path_url(port: u16, advertised: &str) -> Result<String> {
    let path = advertised.strip_prefix("ws://").and_then(|r| r.find('/').map(|i| &r[i..])).unwrap_or("");
    if !path.starts_with("/devtools/browser/") || path.len() > 200 || !path.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'/' || b == b'-') {
        bail!("the browser advertised no usable CDP WebSocket");
    }
    Ok(format!("ws://127.0.0.1:{port}{path}"))
}

async fn session(admit: Arc<Admit>, mut stream: P2pStream) -> Result<()> {
    let line = tokio::time::timeout(Duration::from_secs(15), read_line(&mut stream, MAX_HELLO)).await.context("no hello")??;
    let hello: Hello = serde_json::from_str(&line).context("hello is not JSON")?;
    let (port, access) = match admit.authorize(&hello, now_secs()) {
        Ok(p) => p,
        Err(e) => {
            let _ = stream.write_all(format!("err {e}\n").as_bytes()).await;
            let _ = stream.close().await;
            bail!("refused: {e}");
        }
    };
    let counter = admit.sessions.lock().map_err(|_| anyhow!("lock"))?.entry(hello.id.clone()).or_default().clone();
    if counter.fetch_add(1, Ordering::SeqCst) >= MAX_SESSIONS_PER_BROWSER {
        counter.fetch_sub(1, Ordering::SeqCst);
        let _ = stream.write_all(b"err too many sessions\n").await;
        bail!("too many sessions");
    }
    let res = async {
        let connected = async {
            let url = cdp_url(port).await?;
            let (ws, _) = tokio_tungstenite::connect_async(url.as_str()).await.context("open the browser's CDP WebSocket")?;
            anyhow::Ok(ws)
        }
        .await;
        // Tell the client why instead of closing the stream silently.
        let ws = match connected {
            Ok(ws) => ws,
            Err(e) => {
                let _ = stream.write_all(b"err the browser is not answering yet (still starting, or busy); try again in a few seconds\n").await;
                let _ = stream.close().await;
                return Err(e);
            }
        };
        stream.write_all(format!("ok {}\n", access.name()).as_bytes()).await?;
        stream.flush().await?;
        relay_cdp(stream, ws, access).await;
        debug!(id = %hello.id, access = access.name(), "browse: session closed");
        Ok(())
    }
    .await;
    counter.fetch_sub(1, Ordering::SeqCst);
    res
}

// ── screencast flow control ─────────────────────────────────────────────
//
// Chrome sends the next `Page.screencastFrame` only after the previous one is
// acked. When the viewer acks, the frame rate is capped at one frame per round
// trip viewer <-> gateway <-> host (about 5 fps across an ocean). So the host
// acks every frame itself the moment Chrome sends it, and keeps only the newest
// unsent frame per tab: a frame still waiting when a newer one arrives is
// dropped instead of queued, so the viewer always gets the latest picture.
// Everything else Chrome sends keeps its order.

/// Ids the host gives its own acks: high in the int32 range Chrome accepts,
/// far from any client's counter.
const HOST_ACK_ID_BASE: i64 = 2_000_000_000;
/// Acks Chrome has not answered yet that the host still remembers.
const MAX_PENDING_HOST_ACKS: usize = 4096;
/// Tabs with a frame waiting at once (a viewer watches one).
const MAX_FRAME_TABS: usize = 16;

/// Just enough of a CDP message to route it; the rest (a frame's base64) is skipped.
#[derive(Deserialize)]
struct Peek {
    #[serde(default)]
    id: Option<i64>,
    #[serde(default)]
    method: Option<String>,
    #[serde(default, rename = "sessionId")]
    session_id: Option<String>,
    #[serde(default)]
    params: Option<PeekParams>,
}

#[derive(Deserialize)]
struct PeekParams {
    #[serde(default, rename = "sessionId")]
    session_id: Option<Value>,
}

/// What the host does with one message from Chrome.
#[derive(Debug, PartialEq)]
pub enum FromBrowser {
    /// A screencast frame: send `ack` to Chrome now, relay only the newest frame of `tab`.
    Frame { tab: String, ack: String },
    /// Chrome's answer to one of the host's own acks: nobody asked, drop it.
    HostAckReply,
    /// Anything else: relay in order.
    Relay,
}

/// The host's own screencast acks: makes them and recognises Chrome's answers.
#[derive(Default)]
pub struct HostAcks {
    next: i64,
    pending: std::collections::HashSet<i64>,
}

impl HostAcks {
    pub fn classify(&mut self, msg: &[u8]) -> FromBrowser {
        let Ok(p) = serde_json::from_slice::<Peek>(msg) else { return FromBrowser::Relay };
        match (p.method.as_deref(), p.id) {
            (Some("Page.screencastFrame"), _) => {
                let Some(frame) = p.params.and_then(|x| x.session_id) else { return FromBrowser::Relay };
                if !(HOST_ACK_ID_BASE..i64::from(i32::MAX)).contains(&self.next) {
                    self.next = HOST_ACK_ID_BASE;
                }
                let id = self.next;
                self.next += 1;
                if self.pending.len() >= MAX_PENDING_HOST_ACKS {
                    self.pending.clear();
                }
                self.pending.insert(id);
                let mut ack = json!({"id": id, "method": "Page.screencastFrameAck", "params": {"sessionId": frame}});
                if let Some(s) = &p.session_id {
                    ack["sessionId"] = json!(s);
                }
                FromBrowser::Frame { tab: p.session_id.unwrap_or_default(), ack: ack.to_string() }
            }
            (None, Some(id)) if self.pending.remove(&id) => FromBrowser::HostAckReply,
            _ => FromBrowser::Relay,
        }
    }
}

/// What the host does with one (already access-checked) message from the client.
#[derive(Debug, PartialEq)]
pub enum ToBrowser {
    Forward,
    /// The client's `Page.screencastFrameAck`: the host already acked that
    /// frame, so Chrome must not see it twice. The reply (an empty result, when
    /// the message had an id) goes back to the client so nothing waits on it.
    /// Older hosts forward it, so clients keep sending it.
    Swallow(Option<Vec<u8>>),
}

pub fn to_browser(msg: &[u8]) -> ToBrowser {
    let Ok(p) = serde_json::from_slice::<Peek>(msg) else { return ToBrowser::Forward };
    if p.method.as_deref() != Some("Page.screencastFrameAck") {
        return ToBrowser::Forward;
    }
    ToBrowser::Swallow(p.id.map(|id| {
        let mut r = json!({"id": id, "result": {}});
        if let Some(s) = p.session_id {
            r["sessionId"] = json!(s);
        }
        r.to_string().into_bytes()
    }))
}

/// The newest unsent screencast frame of each tab ("latest frame wins").
#[derive(Default)]
pub struct LatestFrames {
    frames: std::collections::VecDeque<(String, Vec<u8>)>,
    /// Frames replaced before they were sent.
    pub dropped: u64,
}

impl LatestFrames {
    /// Keep `frame` as `tab`'s next frame; true when it replaced a stale one.
    pub fn put(&mut self, tab: String, frame: Vec<u8>) -> bool {
        if let Some(slot) = self.frames.iter_mut().find(|(t, _)| *t == tab) {
            slot.1 = frame;
            self.dropped += 1;
            return true;
        }
        if self.frames.len() >= MAX_FRAME_TABS {
            self.frames.pop_front();
            self.dropped += 1;
        }
        self.frames.push_back((tab, frame));
        false
    }

    /// The next frame to send, oldest tab first.
    pub fn take(&mut self) -> Option<Vec<u8>> {
        self.frames.pop_front().map(|(_, f)| f)
    }
}

/// Carry CDP between a framed stream (the client) and Chrome's WebSocket,
/// enforcing `access` on what the client sends. Ends when either side does.
///
/// Four tasks, so no direction waits on another: the client's messages are
/// read and passed to Chrome without waiting behind a frame being written;
/// Chrome's messages are read and frames acked at once; one writer sends the
/// client everything else in order, and the newest frame whenever nothing else
/// is waiting.
pub async fn relay_cdp<S, W>(stream: S, ws: W, access: Access)
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
    W: futures::Stream<Item = std::result::Result<tokio_tungstenite::tungstenite::Message, tokio_tungstenite::tungstenite::Error>>
        + futures::Sink<tokio_tungstenite::tungstenite::Message>
        + Unpin,
{
    use tokio::sync::mpsc::error::TryRecvError;
    use tokio_tungstenite::tungstenite::Message;
    let (mut sr, mut sw) = stream.split();
    let (mut wtx, mut wrx) = ws.split();
    // To Chrome: the client's messages and the host's own acks.
    let (btx, mut brx) = tokio::sync::mpsc::channel::<String>(64);
    let btx2 = btx.clone();
    // To the client, in order: everything but frames.
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(64);
    let tx2 = tx.clone();
    // To the client, newest only: frames.
    let frames = Mutex::new(LatestFrames::default());
    let ready = tokio::sync::Notify::new();
    let (frames_in, frames_out, ready_in, ready_out) = (&frames, &frames, &ready, &ready);
    let take_frame = move || frames_out.lock().ok().and_then(|mut f| f.take());
    let to_chrome = async move {
        while let Some(t) = brx.recv().await {
            if wtx.send(Message::Text(t.into())).await.is_err() {
                break;
            }
        }
        let _ = wtx.close().await;
    };
    // client -> browser: never waits behind a frame being written.
    let up = async move {
        while let Ok(Some(msg)) = read_frame(&mut sr).await {
            let reply = match check(access, &msg) {
                Ok(()) => match to_browser(&msg) {
                    ToBrowser::Forward => {
                        let Ok(text) = String::from_utf8(msg) else { break };
                        if btx2.send(text).await.is_err() {
                            break;
                        }
                        continue;
                    }
                    ToBrowser::Swallow(reply) => reply,
                },
                Err(reply) => Some(reply),
            };
            let Some(r) = reply else { continue };
            if tx2.send(r).await.is_err() {
                break;
            }
        }
    };
    // browser -> client: frames acked at once and parked in the latest-only slot.
    let down = async move {
        let mut acks = HostAcks::default();
        while let Some(Ok(m)) = wrx.next().await {
            let data = match m {
                Message::Text(t) => t.as_str().as_bytes().to_vec(),
                Message::Binary(b) => b.to_vec(),
                Message::Close(_) => break,
                _ => continue,
            };
            if data.is_empty() {
                break;
            }
            match acks.classify(&data) {
                FromBrowser::Frame { tab, ack } => {
                    if btx.send(ack).await.is_err() {
                        break;
                    }
                    if let Ok(mut f) = frames_in.lock() {
                        f.put(tab, data);
                    }
                    ready_in.notify_one();
                }
                FromBrowser::HostAckReply => {}
                FromBrowser::Relay => {
                    if tx.send(data).await.is_err() {
                        break;
                    }
                }
            }
        }
    };
    // One writer: ordered messages first, else the newest frame.
    let writer = async move {
        loop {
            let next = match rx.try_recv() {
                Ok(m) => m,
                Err(TryRecvError::Disconnected) => break,
                Err(TryRecvError::Empty) => match take_frame() {
                    Some(f) => f,
                    None => tokio::select! {
                        m = rx.recv() => match m {
                            Some(m) => m,
                            None => break,
                        },
                        _ = ready_out.notified() => continue,
                    },
                },
            };
            if write_frame(&mut sw, &next).await.is_err() {
                break;
            }
        }
        let _ = sw.close().await;
    };
    tokio::select! {
        _ = up => {},
        _ = down => {},
        _ = writer => {},
        _ = to_chrome => {},
    }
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
    slots: Arc<tokio::sync::Semaphore>,
}

/// `GET /browse/v1/ws`: the c0mpute.com/browse viewer's WebSocket. The first
/// text message is a [`BridgeHello`]; the gateway opens a [`PROTOCOL`] stream
/// to that host, answers `ok control` / `ok view` (or closes with the reason)
/// and then carries CDP JSON text messages both ways. The token travels inside
/// the TLS socket, never in the URL.
pub fn router(net: Arc<Libp2pNetwork>) -> axum::Router {
    use axum::routing::get;
    axum::Router::new()
        .route("/browse/v1/ws", get(ws_upgrade))
        .with_state(Bridge { net, slots: Arc::new(tokio::sync::Semaphore::new(MAX_BRIDGE_SESSIONS)) })
}

async fn ws_upgrade(axum::extract::State(b): axum::extract::State<Bridge>, ws: axum::extract::ws::WebSocketUpgrade) -> axum::response::Response {
    ws.max_message_size(MAX_FRAME).on_upgrade(move |socket| async move {
        if let Err(e) = bridge_session(b, socket).await {
            debug!(err = %format!("{e:#}"), "browse: bridge session ended");
        }
    })
}

fn close_msg(reason: String) -> axum::extract::ws::Message {
    use axum::extract::ws::{CloseFrame, Message};
    Message::Close(Some(CloseFrame { code: 4000, reason: reason.chars().take(120).collect::<String>().into() }))
}

async fn bridge_session(b: Bridge, mut ws: axum::extract::ws::WebSocket) -> Result<()> {
    use axum::extract::ws::Message;
    let Ok(_slot) = b.slots.clone().try_acquire_owned() else {
        let _ = ws.send(close_msg("gateway busy".into())).await;
        bail!("bridge full");
    };
    let hello = match tokio::time::timeout(Duration::from_secs(15), ws.recv()).await {
        Ok(Some(Ok(Message::Text(t)))) => serde_json::from_str::<BridgeHello>(t.as_str()).context("bad hello")?,
        _ => bail!("no hello"),
    };
    if hello.v != 1 || !crate::rent::valid_id(&hello.id) || !is_hex(&hello.token, 64) {
        let _ = ws.send(close_msg("bad hello".into())).await;
        bail!("bad hello");
    }
    let (stream, access) = match open_session(&b.net, &hello.w, &hello.id, &hello.token, Duration::from_secs(30)).await {
        Ok(s) => s,
        Err(e) => {
            let _ = ws.send(close_msg(format!("{e:#}"))).await;
            return Err(e);
        }
    };
    ws.send(Message::Text(format!("ok {}", access.name()).into())).await?;
    pump_ws(stream, ws).await;
    Ok(())
}

/// Carry CDP text messages between an axum WebSocket and a framed stream.
async fn pump_ws(stream: P2pStream, ws: axum::extract::ws::WebSocket) {
    use axum::extract::ws::Message;
    let (mut sr, mut sw) = stream.split();
    let (mut wtx, mut wrx) = ws.split();
    let up = async {
        while let Some(Ok(m)) = wrx.next().await {
            let data = match m {
                Message::Text(t) => t.as_str().as_bytes().to_vec(),
                Message::Binary(d) => d.to_vec(),
                Message::Close(_) => break,
                _ => continue,
            };
            if data.is_empty() {
                continue;
            }
            if write_frame(&mut sw, &data).await.is_err() {
                break;
            }
        }
        let _ = sw.close().await;
    };
    let down = async {
        while let Ok(Some(f)) = read_frame(&mut sr).await {
            let Ok(text) = String::from_utf8(f) else { break };
            if wtx.send(Message::Text(text.into())).await.is_err() {
                break;
            }
        }
        let _ = wtx.send(Message::Close(None)).await;
    };
    tokio::select! {
        _ = up => {},
        _ = down => {},
    }
}

// ── local CDP endpoint (agents) ─────────────────────────────────────────

#[derive(Clone)]
struct Local {
    net: Arc<Libp2pNetwork>,
    host_peer: String,
    id: String,
    token: String,
    listen: SocketAddr,
}

/// The `/json/version` answer of the local endpoint.
pub fn version_json(listen: SocketAddr) -> Value {
    json!({
        "Browser": "TronBrowser (c0mpute)",
        "Protocol-Version": "1.3",
        "webSocketDebuggerUrl": format!("ws://{listen}/devtools/browser/c0mpute"),
    })
}

/// Serve a plain CDP endpoint on `listen` for a remote browser: Puppeteer
/// (`browserURL`), Playwright (`connectOverCDP`) or any CDP client connects
/// here, and every WebSocket becomes one [`PROTOCOL`] session to the host.
pub async fn serve_cdp(net: Arc<Libp2pNetwork>, host_peer: String, id: String, token: String, listen: SocketAddr) -> Result<()> {
    use axum::routing::get;
    let state = Local { net, host_peer, id, token, listen };
    let app = axum::Router::new()
        .route("/json/version", get(local_version))
        .route("/json/version/", get(local_version))
        .route("/devtools/browser/{*rest}", get(local_ws))
        .with_state(state);
    let l = tokio::net::TcpListener::bind(listen).await.with_context(|| format!("listen on {listen}"))?;
    axum::serve(l, app).await.context("serve the local CDP endpoint")
}

async fn local_version(axum::extract::State(s): axum::extract::State<Local>) -> axum::Json<Value> {
    axum::Json(version_json(s.listen))
}

async fn local_ws(axum::extract::State(s): axum::extract::State<Local>, ws: axum::extract::ws::WebSocketUpgrade) -> axum::response::Response {
    ws.max_message_size(MAX_FRAME).on_upgrade(move |mut socket| async move {
        match open_session(&s.net, &s.host_peer, &s.id, &s.token, Duration::from_secs(60)).await {
            Ok((stream, _)) => pump_ws(stream, socket).await,
            Err(e) => {
                warn!(err = %format!("{e:#}"), "browse: could not open a session");
                let _ = socket.send(close_msg(format!("{e:#}"))).await;
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_are_derived_and_split_by_access() {
        let (c, v) = (control_token("rent_abc12345", "s3cret-s3cret"), view_token("rent_abc12345", "s3cret-s3cret"));
        assert!(is_hex(&c, 64) && is_hex(&v, 64) && c != v);
        // Same derivation the web uses (apps/web/src/lib/rentals/browser.ts).
        assert_eq!(c, hex::encode(Sha256::digest(b"c0mpute-browse-control:rent_abc12345:s3cret-s3cret")));
        let a = Admit::default();
        a.set([("rent_abc12345".to_string(), 28010u16, "s3cret-s3cret".to_string(), 100u64)]);
        let h = |tok: &str| Hello { v: 1, id: "rent_abc12345".into(), token: tok.into() };
        assert_eq!(a.authorize(&h(&c), 50), Ok((28010, Access::Control)));
        assert_eq!(a.authorize(&h(&v), 50), Ok((28010, Access::View)));
        assert_eq!(a.authorize(&h(&"0".repeat(64)), 50), Err("wrong access token"));
        assert_eq!(a.authorize(&h(&c), 100), Err("the session has ended"));
        assert_eq!(a.authorize(&Hello { v: 1, id: "../etc".into(), token: c }, 50), Err("bad hello"));
    }

    #[test]
    fn view_only_cannot_drive() {
        assert!(check(Access::View, br#"{"id":1,"method":"Page.startScreencast","params":{},"sessionId":"S"}"#).is_ok());
        assert!(check(Access::View, br#"{"id":2,"method":"Target.getTargets"}"#).is_ok());
        for m in ["Page.navigate", "Input.dispatchMouseEvent", "Input.insertText", "Runtime.evaluate", "Target.createTarget", "Browser.close", ""] {
            let msg = format!(r#"{{"id":7,"method":"{m}","sessionId":"S"}}"#);
            let err: Value = serde_json::from_slice(&check(Access::View, msg.as_bytes()).unwrap_err()).unwrap();
            assert_eq!(err["id"], 7);
            assert_eq!(err["sessionId"], "S");
            assert!(err["error"]["message"].as_str().unwrap().contains("view-only"));
        }
        assert!(check(Access::Control, br#"{"id":3,"method":"Input.dispatchMouseEvent"}"#).is_ok());
        assert!(check(Access::Control, b"not json").is_err());
    }

    #[test]
    fn links_carry_the_right_token() {
        let link = share_link(APP_URL, "rent_abc12345", "12D3KooWpeer", "s3cret-s3cret", 9, Access::Control);
        let (base, frag) = link.split_once("#b=").unwrap();
        assert_eq!(base, APP_URL);
        let v: Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(frag).unwrap()).unwrap();
        assert_eq!(v["a"], json!(control_token("rent_abc12345", "s3cret-s3cret")));
        assert_eq!(v["vt"], json!(view_token("rent_abc12345", "s3cret-s3cret")));
        assert_eq!(v["m"], "control");
        let view = share_link(APP_URL, "rent_abc12345", "12D3KooWpeer", "s3cret-s3cret", 9, Access::View);
        let v: Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(view.split_once("#b=").unwrap().1).unwrap()).unwrap();
        assert_eq!(v["a"], json!(view_token("rent_abc12345", "s3cret-s3cret")));
        assert!(v.get("vt").is_none());
    }

    #[test]
    fn the_cdp_url_always_points_at_loopback() {
        assert_eq!(ws_path_url(28010, "ws://127.0.0.1:9222/devtools/browser/0f3c-aa").unwrap(), "ws://127.0.0.1:28010/devtools/browser/0f3c-aa");
        assert_eq!(ws_path_url(28010, "ws://evil.example:80/devtools/browser/x").unwrap(), "ws://127.0.0.1:28010/devtools/browser/x");
        assert!(ws_path_url(28010, "ws://127.0.0.1:9222/devtools/page/x").is_err());
        assert!(ws_path_url(28010, "ws://127.0.0.1:9222/devtools/browser/../../x?y").is_err());
        assert!(ws_path_url(28010, "").is_err());
        assert_eq!(version_json("127.0.0.1:9222".parse().unwrap())["webSocketDebuggerUrl"], "ws://127.0.0.1:9222/devtools/browser/c0mpute");
    }

    #[tokio::test]
    async fn frames_round_trip_and_reject_oversize() {
        let (a, b) = tokio::io::duplex(1024 * 1024);
        let (mut a, mut b) = (Compat(a), Compat(b));
        write_frame(&mut a, br#"{"id":1}"#).await.unwrap();
        write_frame(&mut a, &vec![b'x'; 70_000]).await.unwrap();
        assert_eq!(read_frame(&mut b).await.unwrap().unwrap(), br#"{"id":1}"#);
        assert_eq!(read_frame(&mut b).await.unwrap().unwrap().len(), 70_000);
        a.write_all(&(u32::MAX).to_be_bytes()).await.unwrap();
        assert!(read_frame(&mut b).await.is_err());
        assert!(write_frame(&mut a, b"").await.is_err());
        drop(a);
        let (c, d) = tokio::io::duplex(64);
        drop(c);
        assert!(read_frame(&mut Compat(d)).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn handshake_reports_the_access() {
        let (a, b) = tokio::io::duplex(64 * 1024);
        tokio::spawn(async move {
            let mut s = Compat(b);
            let line = read_line(&mut s, MAX_HELLO).await.unwrap();
            let h: Hello = serde_json::from_str(&line).unwrap();
            assert_eq!(h.id, "rent_abc12345");
            s.write_all(b"ok view\n").await.unwrap();
            s.flush().await.unwrap();
        });
        let mut c = Compat(a);
        assert_eq!(client_handshake(&mut c, "rent_abc12345", &"a".repeat(64)).await.unwrap(), Access::View);
    }

    #[tokio::test]
    async fn relay_enforces_view_only_against_a_fake_browser() {
        use tokio_tungstenite::tungstenite::Message;
        // A fake Chrome: echoes every CDP message back.
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move {
            let (tcp, _) = l.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            while let Some(Ok(m)) = ws.next().await {
                if let Message::Text(t) = m {
                    ws.send(Message::Text(t)).await.unwrap();
                }
            }
        });
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/devtools/browser/x")).await.unwrap();
        let (client, host) = tokio::io::duplex(1024 * 1024);
        tokio::spawn(relay_cdp(Compat(host), ws, Access::View));
        let mut c = Compat(client);
        write_frame(&mut c, br#"{"id":1,"method":"Target.getTargets"}"#).await.unwrap();
        assert_eq!(read_frame(&mut c).await.unwrap().unwrap(), br#"{"id":1,"method":"Target.getTargets"}"#, "allowed: reaches the browser");
        write_frame(&mut c, br#"{"id":2,"method":"Page.navigate","params":{"url":"https://example.com"}}"#).await.unwrap();
        let err: Value = serde_json::from_slice(&read_frame(&mut c).await.unwrap().unwrap()).unwrap();
        assert_eq!(err["id"], 2);
        assert!(err["error"].is_object(), "refused by the host, never sent to the browser");
    }

    fn frame_event(n: u64, tab: &str) -> Vec<u8> {
        json!({"method": "Page.screencastFrame", "params": {"data": "x".repeat(64), "metadata": {"deviceWidth": 1280}, "sessionId": n}, "sessionId": tab}).to_string().into_bytes()
    }

    #[test]
    fn host_acks_frames_and_swallows_the_answers() {
        let mut a = HostAcks::default();
        let FromBrowser::Frame { tab, ack } = a.classify(&frame_event(7, "T1")) else { panic!("not a frame") };
        assert_eq!(tab, "T1");
        let ack: Value = serde_json::from_str(&ack).unwrap();
        assert_eq!(ack["method"], "Page.screencastFrameAck");
        assert_eq!(ack["params"]["sessionId"], 7);
        assert_eq!(ack["sessionId"], "T1");
        let id = ack["id"].as_i64().unwrap();
        assert!((HOST_ACK_ID_BASE..i32::MAX as i64).contains(&id), "an id Chrome accepts, away from client ids");
        // Chrome's answer to that ack is dropped once; a client's response with another id is relayed.
        let reply = json!({"id": id, "result": {}, "sessionId": "T1"}).to_string();
        assert_eq!(a.classify(reply.as_bytes()), FromBrowser::HostAckReply);
        assert_eq!(a.classify(reply.as_bytes()), FromBrowser::Relay, "only answers to acks the host sent");
        assert_eq!(a.classify(br#"{"id":3,"result":{}}"#), FromBrowser::Relay);
        assert_eq!(a.classify(br#"{"method":"Target.targetCreated","params":{"targetInfo":{}}}"#), FromBrowser::Relay);
        assert_eq!(a.classify(b"not json"), FromBrowser::Relay);
        // Every frame gets its own id.
        let FromBrowser::Frame { ack: ack2, .. } = a.classify(&frame_event(8, "T1")) else { panic!() };
        assert_ne!(serde_json::from_str::<Value>(&ack2).unwrap()["id"], json!(id));
        // Ids wrap inside the range.
        a.next = i32::MAX as i64;
        let FromBrowser::Frame { ack: ack3, .. } = a.classify(&frame_event(9, "T1")) else { panic!() };
        assert_eq!(serde_json::from_str::<Value>(&ack3).unwrap()["id"], json!(HOST_ACK_ID_BASE));
    }

    #[test]
    fn the_clients_own_ack_never_reaches_chrome() {
        let ToBrowser::Swallow(Some(r)) = to_browser(br#"{"id":41,"method":"Page.screencastFrameAck","params":{"sessionId":7},"sessionId":"T1"}"#) else {
            panic!("forwarded")
        };
        let r: Value = serde_json::from_slice(&r).unwrap();
        assert_eq!(r, json!({"id": 41, "result": {}, "sessionId": "T1"}));
        assert_eq!(to_browser(br#"{"method":"Page.screencastFrameAck","params":{"sessionId":7}}"#), ToBrowser::Swallow(None));
        assert_eq!(to_browser(br#"{"id":1,"method":"Input.dispatchMouseEvent","params":{}}"#), ToBrowser::Forward);
        assert_eq!(to_browser(br#"{"id":2,"method":"Page.startScreencast","params":{}}"#), ToBrowser::Forward);
    }

    #[test]
    fn latest_frame_wins() {
        let mut f = LatestFrames::default();
        assert!(f.take().is_none());
        assert!(!f.put("T1".into(), b"one".to_vec()));
        assert!(f.put("T1".into(), b"two".to_vec()), "a stale frame is replaced");
        assert!(!f.put("T2".into(), b"other tab".to_vec()));
        assert!(f.put("T1".into(), b"three".to_vec()));
        assert_eq!(f.dropped, 2);
        assert_eq!(f.take().unwrap(), b"three", "the newest frame of the first tab");
        assert_eq!(f.take().unwrap(), b"other tab");
        assert!(f.take().is_none());
        for i in 0..MAX_FRAME_TABS + 2 {
            f.put(format!("T{i}"), vec![b'x']);
        }
        assert_eq!(f.frames.len(), MAX_FRAME_TABS, "bounded");
    }

    #[tokio::test]
    async fn relay_acks_frames_on_the_host() {
        use tokio_tungstenite::tungstenite::Message;
        // A fake Chrome: sends three frames at once, answers every command, and
        // reports which frames were acked and what else it was sent.
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let acked = Arc::new(Mutex::new(Vec::<u64>::new()));
        let (seen_tx, mut seen) = tokio::sync::mpsc::unbounded_channel::<Value>();
        let acked2 = acked.clone();
        tokio::spawn(async move {
            let (tcp, _) = l.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(tcp).await.unwrap();
            for n in 1..=3 {
                ws.send(Message::Text(String::from_utf8(frame_event(n, "T")).unwrap().into())).await.unwrap();
            }
            while let Some(Ok(m)) = ws.next().await {
                let Message::Text(t) = m else { continue };
                let v: Value = serde_json::from_str(t.as_str()).unwrap();
                let id = v["id"].as_i64().unwrap_or(-1);
                if v["method"] == "Page.screencastFrameAck" && id >= HOST_ACK_ID_BASE {
                    acked2.lock().unwrap().push(v["params"]["sessionId"].as_u64().unwrap());
                } else {
                    seen_tx.send(v.clone()).unwrap();
                }
                let mut r = json!({"id": id, "result": {}});
                if let Some(s) = v.get("sessionId") {
                    r["sessionId"] = s.clone();
                }
                ws.send(Message::Text(r.to_string().into())).await.unwrap();
            }
        });
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/devtools/browser/x")).await.unwrap();
        let (client, host) = tokio::io::duplex(1024 * 1024);
        tokio::spawn(relay_cdp(Compat(host), ws, Access::Control));
        let mut c = Compat(client);
        // The client never acks, yet the newest frame arrives (older ones may be dropped).
        let mut got = vec![];
        while got.last() != Some(&3) {
            let v: Value = serde_json::from_slice(&read_frame(&mut c).await.unwrap().unwrap()).unwrap();
            assert_eq!(v["method"], "Page.screencastFrame", "only frames so far, never Chrome's answers to host acks: {v}");
            got.push(v["params"]["sessionId"].as_u64().unwrap());
        }
        assert!(got.windows(2).all(|w| w[0] < w[1]), "frames stay in order: {got:?}");
        // An old-style client ack is answered by the host and never reaches Chrome.
        write_frame(&mut c, br#"{"id":9,"method":"Page.screencastFrameAck","params":{"sessionId":3},"sessionId":"T"}"#).await.unwrap();
        let r: Value = serde_json::from_slice(&read_frame(&mut c).await.unwrap().unwrap()).unwrap();
        assert_eq!(r, json!({"id": 9, "result": {}, "sessionId": "T"}));
        write_frame(&mut c, br#"{"id":10,"method":"Target.getTargets"}"#).await.unwrap();
        let r: Value = serde_json::from_slice(&read_frame(&mut c).await.unwrap().unwrap()).unwrap();
        assert_eq!(r["id"], 10, "commands still round-trip in order");
        assert_eq!(seen.recv().await.unwrap()["method"], "Target.getTargets", "the client's ack was not forwarded");
        assert_eq!(*acked.lock().unwrap(), vec![1, 2, 3], "every frame acked by the host");
    }

    /// Minimal tokio -> futures-io adapter (no tokio-util dependency).
    struct Compat<T>(T);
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
