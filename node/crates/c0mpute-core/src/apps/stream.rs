//! Streamed requests to an app (issue #753, DIP 0051): WebSockets (any HTTP
//! `Upgrade`), server-sent events, and responses the visitor asked to have
//! streamed. The buffered `apps.http` RPC ([`super::proxy`]) carries one
//! request and one capped response; this carries bytes for as long as the
//! visitor and the app keep talking.
//!
//! * A gateway opens a libp2p stream on [`PROTOCOL`] to the holder (the same
//!   holder a buffered request would go to: epoch fence, sticky cookie) and
//!   writes one [`Hello`]: the request envelope and the protocol to upgrade
//!   to, if any. A gateway that is itself the holder uses an in-memory pipe
//!   and the same code.
//! * The holder sends the request to its container on loopback and answers
//!   one [`Head`] (status and headers). Then, for `101 Switching Protocols`,
//!   it pipes raw bytes both ways; otherwise it streams the response body
//!   and closes the stream at its end.
//! * Every stream has an idle timeout and a maximum duration
//!   ([`Limits`]), and counts against a per-app cap on the holder and
//!   per-app and per-gateway caps on the gateway. When the holder replaces
//!   the container (a redeploy) it first drains: new streams are refused,
//!   the container gets SIGTERM, open streams get [`Limits::grace`] to end,
//!   and a WebSocket the app did not close itself gets a close frame
//!   (1012 "service restart") instead of a dropped TCP connection.
//! * Frames on the stream are length-prefixed JSON (4 bytes big endian).
//!
//! Interop: a holder announces `streams: true` in its apps gossip. A gateway
//! sends a stream only to a holder that announced it, and falls back to the
//! buffered RPC when the holder refuses the protocol. An old gateway never
//! opens one and keeps using the buffered RPC, which holders still serve.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use axum::body::Body;
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use c0mpute_net::libp2p::StreamProtocol;
use futures::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
use tokio::sync::watch;

use super::proxy::{self, HttpReq};

/// The libp2p protocol a streamed app request travels on.
pub const PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/apps-stream/1");
/// Request header a client sets (`1`) to have any response streamed: chunked
/// downloads, NDJSON, a long poll. SSE (`Accept: text/event-stream`) and
/// upgrades stream without it.
pub const OPT_IN: &str = "x-c0mpute-stream";
/// Largest hello or head frame (a 700 KiB body base64s to ~933 KiB).
const MAX_FRAME: usize = 1536 * 1024;
/// How long a holder waits for the gateway's hello.
const HELLO_TIMEOUT: Duration = Duration::from_secs(15);
/// After the visitor goes away, how long the app's last bytes (its own
/// close frame) may still flow.
const LINGER: Duration = Duration::from_secs(2);
/// The gateway's own idle and duration cut-offs sit this far past the
/// holder's, so the holder (which can send a proper close frame) acts first.
const GATEWAY_MARGIN: Duration = Duration::from_secs(30);

/// Timeouts and caps for streams. Tests shrink these.
#[derive(Clone, Debug)]
pub struct Limits {
    /// Off: this node neither serves nor opens streams (it behaves like a
    /// node from before streams existed).
    pub enabled: bool,
    /// No byte either way for this long ends a stream.
    pub idle: Duration,
    /// No stream lives longer than this.
    pub max: Duration,
    /// On a redeploy, how long open streams get to end before the old
    /// container is removed.
    pub grace: Duration,
    /// How long the app has to answer with a status line.
    pub head: Duration,
    /// Open streams to one app: on each holder, and through each gateway.
    pub per_app: usize,
    /// Open streams through one gateway, all apps together.
    pub per_gateway: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            enabled: true,
            idle: Duration::from_secs(300),
            max: Duration::from_secs(4 * 3600),
            grace: Duration::from_secs(10),
            head: proxy::UPSTREAM_TIMEOUT,
            per_app: 256,
            per_gateway: 2048,
        }
    }
}

/// What a request wants instead of a buffered answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Mode {
    /// `Connection: upgrade` + `Upgrade: <protocol>` (a WebSocket).
    Upgrade(String),
    /// Stream the response body as it is produced.
    Stream,
}

fn token_list<'a>(h: &'a HeaderMap, name: header::HeaderName) -> impl Iterator<Item = &'a str> {
    h.get_all(name)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
}

/// Whether (and how) a request should be streamed. `None`: buffered.
pub fn mode(method: &Method, h: &HeaderMap) -> Option<Mode> {
    if method == Method::GET
        && token_list(h, header::CONNECTION).any(|t| t.eq_ignore_ascii_case("upgrade"))
        && let Some(p) = h.get(header::UPGRADE).and_then(|v| v.to_str().ok()).map(str::trim)
        && !p.is_empty()
        && p.len() <= 64
        && p.bytes().all(|b| b.is_ascii_alphanumeric() || b"-._/~!#$&'*+^`|".contains(&b))
    {
        return Some(Mode::Upgrade(p.to_string()));
    }
    let sse = token_list(h, header::ACCEPT).any(|t| {
        t.split(';').next().is_some_and(|m| m.trim().eq_ignore_ascii_case("text/event-stream"))
    });
    let asked = h.get(OPT_IN).and_then(|v| v.to_str().ok()).is_some_and(|v| v.trim() == "1");
    (sse || asked).then_some(Mode::Stream)
}

// ── wire ────────────────────────────────────────────────────────────────

/// The first frame a gateway writes.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Hello {
    pub v: u32,
    pub req: HttpReq,
    /// The protocol to upgrade to (`websocket`), or none for a streamed body.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upgrade: Option<String>,
}

/// The first frame a holder writes back.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Head {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    /// The holder does not serve the app (or is draining it, or is full):
    /// the request never reached a container, so try the next holder.
    #[serde(default)]
    pub not_serving: bool,
}

impl Head {
    fn not_serving() -> Self {
        Head { status: 503, headers: vec![], not_serving: true }
    }
}

pub async fn write_frame<W: AsyncWrite + Unpin, T: Serialize>(w: &mut W, v: &T) -> Result<()> {
    let b = serde_json::to_vec(v)?;
    if b.len() > MAX_FRAME {
        bail!("frame over {MAX_FRAME} bytes");
    }
    w.write_all(&(b.len() as u32).to_be_bytes()).await?;
    w.write_all(&b).await?;
    w.flush().await?;
    Ok(())
}

pub async fn read_frame<R: AsyncRead + Unpin, T: DeserializeOwned>(r: &mut R) -> Result<T> {
    let mut len = [0u8; 4];
    r.read_exact(&mut len).await.context("stream closed before a frame")?;
    let n = u32::from_be_bytes(len) as usize;
    if n > MAX_FRAME {
        bail!("frame over {MAX_FRAME} bytes");
    }
    let mut b = vec![0u8; n];
    r.read_exact(&mut b).await?;
    Ok(serde_json::from_slice(&b)?)
}

// ── caps ────────────────────────────────────────────────────────────────

/// One open stream counted against a cap; dropping it frees the place.
pub struct Slot(Arc<AtomicUsize>);

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

fn take(c: &Arc<AtomicUsize>, max: usize) -> Option<Slot> {
    if c.fetch_add(1, Ordering::SeqCst) >= max {
        c.fetch_sub(1, Ordering::SeqCst);
        return None;
    }
    Some(Slot(c.clone()))
}

/// Gateway side: open streams per app and in all.
#[derive(Default)]
pub struct Gate {
    apps: Mutex<HashMap<String, Arc<AtomicUsize>>>,
    total: Arc<AtomicUsize>,
}

impl Gate {
    /// Places for one more stream to `app`, or `None` when a cap is reached.
    pub fn admit(&self, app: &str, l: &Limits) -> Option<[Slot; 2]> {
        let total = take(&self.total, l.per_gateway)?;
        let c = self.apps.lock().ok()?.entry(app.to_string()).or_default().clone();
        Some([total, take(&c, l.per_app)?])
    }

    pub fn open(&self) -> usize {
        self.total.load(Ordering::SeqCst)
    }
}

/// Holder side: open streams per app, and the drain signal for each.
#[derive(Default)]
pub struct Held {
    apps: Mutex<HashMap<String, (Arc<AtomicUsize>, watch::Sender<bool>)>>,
}

impl Held {
    /// A place for one more stream to `app` and its drain signal, or why not.
    pub fn admit(&self, app: &str, max: usize) -> std::result::Result<(Slot, watch::Receiver<bool>), &'static str> {
        let mut g = self.apps.lock().map_err(|_| "busy")?;
        let (c, tx) = g.entry(app.to_string()).or_insert_with(|| (Arc::default(), watch::channel(false).0));
        if *tx.borrow() {
            return Err("this holder is replacing the app's container");
        }
        let slot = take(c, max).ok_or("too many open streams to this app on this holder")?;
        Ok((slot, tx.subscribe()))
    }

    pub fn open(&self, app: &str) -> usize {
        self.apps.lock().ok().and_then(|g| g.get(app).map(|(c, _)| c.load(Ordering::SeqCst))).unwrap_or(0)
    }

    /// Refuse new streams to `app`, tell the open ones to end within
    /// `grace`, and wait until they have (a little past `grace` at most).
    /// New streams are accepted again afterwards. Returns how many were open.
    pub async fn drain(&self, app: &str, grace: Duration) -> usize {
        let Some((c, tx)) = self.apps.lock().ok().and_then(|g| g.get(app).cloned()) else {
            return 0;
        };
        let open = c.load(Ordering::SeqCst);
        if open == 0 {
            return 0;
        }
        tx.send_replace(true);
        let deadline = Instant::now() + grace + Duration::from_secs(2);
        while c.load(Ordering::SeqCst) > 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        tx.send_replace(false);
        open
    }
}

// ── WebSocket close frames ──────────────────────────────────────────────

/// Follows the frames an app sends (server to client) so the holder knows
/// when it may add a close frame of its own without cutting one in half.
#[derive(Default, Debug)]
pub struct Frames {
    hdr: Vec<u8>,
    remaining: u64,
    broken: bool,
    /// The app sent a close frame itself.
    pub saw_close: bool,
}

impl Frames {
    pub fn feed(&mut self, mut b: &[u8]) {
        while !b.is_empty() && !self.broken {
            if self.remaining > 0 {
                let n = (self.remaining.min(b.len() as u64)) as usize;
                self.remaining -= n as u64;
                b = &b[n..];
                continue;
            }
            self.hdr.push(b[0]);
            b = &b[1..];
            if self.hdr.len() > 14 {
                self.broken = true;
            } else if let Some((len, op)) = frame_header(&self.hdr) {
                if op == 0x8 {
                    self.saw_close = true;
                }
                self.remaining = len;
                self.hdr.clear();
            }
        }
    }

    /// Between two frames: a frame added now is a frame of its own.
    pub fn at_boundary(&self) -> bool {
        !self.broken && self.hdr.is_empty() && self.remaining == 0
    }
}

/// (payload length, opcode) once `h` holds a whole frame header.
fn frame_header(h: &[u8]) -> Option<(u64, u8)> {
    if h.len() < 2 {
        return None;
    }
    let masked = h[1] & 0x80 != 0;
    let l7 = h[1] & 0x7f;
    let ext = match l7 {
        126 => 2,
        127 => 8,
        _ => 0,
    };
    if h.len() < 2 + ext + if masked { 4 } else { 0 } {
        return None;
    }
    let len = match ext {
        0 => l7 as u64,
        2 => u16::from_be_bytes([h[2], h[3]]) as u64,
        _ => u64::from_be_bytes(h[2..10].try_into().ok()?),
    };
    Some((len, h[0] & 0x0f))
}

/// An unmasked (server to client) close frame.
pub fn close_frame(code: u16, reason: &str) -> Vec<u8> {
    let reason: String = reason.chars().take(60).collect();
    let mut f = vec![0x88, (2 + reason.len()) as u8];
    f.extend_from_slice(&code.to_be_bytes());
    f.extend_from_slice(reason.as_bytes());
    f
}

/// Why a stream ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    /// The app finished (end of body, or closed the connection).
    App,
    /// The visitor (or the gateway) went away.
    Visitor,
    Idle,
    Max,
    /// The holder replaced the app's container.
    Drain,
}

impl End {
    /// The close frame the holder adds for a WebSocket the app left open.
    fn close(self) -> Option<(u16, &'static str)> {
        match self {
            End::Visitor => None,
            End::App => Some((1011, "the app closed the connection")),
            End::Idle => Some((1001, "idle timeout")),
            End::Max => Some((1001, "maximum duration reached")),
            End::Drain => Some((1012, "app redeploying")),
        }
    }
}

// ── holder ──────────────────────────────────────────────────────────────

/// Holder side: read the hello. The caller checks it may serve the app.
pub async fn read_hello<S: AsyncRead + Unpin>(s: &mut S) -> Result<Hello> {
    let h: Hello = tokio::time::timeout(HELLO_TIMEOUT, read_frame(s)).await.context("no hello")??;
    if h.v != 1 {
        bail!("unknown stream version {}", h.v);
    }
    if !h.req.path.starts_with('/') || h.req.path.contains(['\r', '\n']) {
        bail!("bad path");
    }
    Ok(h)
}

/// Holder side: answer that this node does not serve the request.
pub async fn refuse<S: AsyncWrite + Unpin>(mut s: S) {
    let _ = write_frame(&mut s, &Head::not_serving()).await;
    let _ = s.close().await;
}

/// Holder side: send the request to the container on `port`, answer the
/// head, then carry the body or the upgraded connection until it ends.
pub async fn serve<S>(mut s: S, port: u16, hello: &Hello, l: &Limits, drain: watch::Receiver<bool>) -> End
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
{
    let res = match tokio::time::timeout(l.head, upstream(port, hello)).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => return answer_error(s, &format!("app did not answer: {e:#}")).await,
        Err(_) => return answer_error(s, "app did not answer in time").await,
    };
    let status = res.status().as_u16();
    let headers: Vec<(String, String)> = res
        .headers()
        .iter()
        .filter(|(k, _)| !proxy::dropped(k.as_str()))
        .filter_map(|(k, v)| v.to_str().ok().map(|v| (k.as_str().to_string(), v.to_string())))
        .collect();
    if write_frame(&mut s, &Head { status, headers, not_serving: false }).await.is_err() {
        return End::Visitor;
    }
    match (&hello.upgrade, status) {
        (Some(p), 101) => match res.upgrade().await {
            Ok(up) => pump(s, up, p.eq_ignore_ascii_case("websocket"), l, drain).await,
            Err(_) => {
                let _ = s.close().await;
                End::App
            }
        },
        _ => {
            let end = pump_body(&mut s, res, l, drain).await;
            let _ = s.close().await;
            end
        }
    }
}

async fn answer_error<S: AsyncWrite + Unpin>(mut s: S, msg: &str) -> End {
    let head = Head { status: 502, headers: vec![("content-type".into(), "text/plain; charset=utf-8".into())], not_serving: false };
    if write_frame(&mut s, &head).await.is_ok() {
        let _ = s.write_all(msg.as_bytes()).await;
    }
    let _ = s.close().await;
    End::App
}

async fn upstream(port: u16, hello: &Hello) -> Result<reqwest::Response> {
    let req = &hello.req;
    let method = Method::from_bytes(req.method.as_bytes())?;
    // No overall timeout: the body may run for hours. The head is bounded
    // by the caller, idle and duration by the pump.
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .redirect(reqwest::redirect::Policy::none())
        .build()?;
    let mut rb = client.request(method, format!("http://127.0.0.1:{port}{}", req.path));
    for (k, v) in &req.headers {
        if !proxy::dropped(k) || k.starts_with("x-forwarded-") {
            rb = rb.header(k.as_str(), v.as_str());
        }
    }
    if let Some(p) = &hello.upgrade {
        rb = rb.header(header::CONNECTION, "upgrade").header(header::UPGRADE, p.as_str());
    }
    if !req.body.is_empty() {
        rb = rb.body(req.body.clone());
    }
    Ok(rb.send().await?)
}

/// Carry a response body until it ends, goes idle, runs past the maximum
/// duration, or (draining) past the grace period.
async fn pump_body<S: AsyncWrite + Unpin>(s: &mut S, mut res: reqwest::Response, l: &Limits, mut drain: watch::Receiver<bool>) -> End {
    let deadline = tokio::time::Instant::now() + l.max;
    let mut cut: Option<tokio::time::Instant> = None;
    let mut drain_gone = false;
    loop {
        let until = cut.map_or(deadline, |c| c.min(deadline));
        tokio::select! {
            c = tokio::time::timeout(l.idle, res.chunk()) => match c {
                Err(_) => return End::Idle,
                Ok(Ok(Some(b))) => {
                    if s.write_all(&b).await.is_err() || s.flush().await.is_err() {
                        return End::Visitor;
                    }
                }
                Ok(_) => return End::App,
            },
            _ = tokio::time::sleep_until(until) => {
                return if cut.is_some_and(|c| c <= deadline) { End::Drain } else { End::Max };
            }
            r = drain.changed(), if cut.is_none() && !drain_gone => match r {
                Err(_) => drain_gone = true,
                Ok(()) if *drain.borrow() => cut = Some(tokio::time::Instant::now() + l.grace),
                Ok(()) => {}
            },
        }
    }
}

/// Pipe an upgraded connection both ways with the limits. `ws`: the holder
/// follows the app's WebSocket frames and closes with a close frame of its
/// own when it ends the stream. The gateway calls this with `ws` false.
pub async fn pump<S, U>(s: S, u: U, ws: bool, l: &Limits, mut drain: watch::Receiver<bool>) -> End
where
    S: AsyncRead + AsyncWrite + Unpin,
    U: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut sr, mut sw) = s.split();
    let (mut ur, mut uw) = tokio::io::split(u);
    let started = tokio::time::Instant::now();
    let last = AtomicU64::new(0);
    let touch = || last.store(started.elapsed().as_millis() as u64, Ordering::Relaxed);
    let mut frames = Frames::default();
    // Set while bytes are being written to the visitor: cut off there, a
    // frame may be half sent, and a close frame would corrupt the stream.
    let writing = AtomicBool::new(false);
    let end = {
        let up = async {
            let mut buf = vec![0u8; 32 * 1024];
            loop {
                let n = match sr.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                touch();
                if uw.write_all(&buf[..n]).await.is_err() || uw.flush().await.is_err() {
                    break;
                }
            }
            let _ = uw.shutdown().await;
        };
        let down = async {
            let mut buf = vec![0u8; 32 * 1024];
            loop {
                let n = match ur.read(&mut buf).await {
                    Ok(0) | Err(_) => return End::App,
                    Ok(n) => n,
                };
                touch();
                writing.store(true, Ordering::Relaxed);
                if sw.write_all(&buf[..n]).await.is_err() || sw.flush().await.is_err() {
                    return End::Visitor;
                }
                writing.store(false, Ordering::Relaxed);
                if ws {
                    frames.feed(&buf[..n]);
                }
            }
        };
        let dog = async {
            let mut cut: Option<Duration> = None;
            let mut drain_gone = false;
            loop {
                let idle_at = Duration::from_millis(last.load(Ordering::Relaxed)) + l.idle;
                let until = idle_at.min(l.max).min(cut.unwrap_or(Duration::MAX));
                tokio::select! {
                    _ = tokio::time::sleep_until(started + until) => {
                        let now = started.elapsed();
                        if cut.is_some_and(|c| now >= c) {
                            return End::Drain;
                        }
                        if now >= l.max {
                            return End::Max;
                        }
                        if now >= Duration::from_millis(last.load(Ordering::Relaxed)) + l.idle {
                            return End::Idle;
                        }
                    }
                    r = drain.changed(), if cut.is_none() && !drain_gone => match r {
                        Err(_) => drain_gone = true,
                        Ok(()) if *drain.borrow() => cut = Some(started.elapsed() + l.grace),
                        Ok(()) => {}
                    },
                }
            }
        };
        tokio::pin!(up, down, dog);
        tokio::select! {
            _ = &mut up => {
                // The visitor went away: let the app's last bytes through.
                let _ = tokio::time::timeout(LINGER, &mut down).await;
                End::Visitor
            }
            e = &mut down => e,
            e = &mut dog => e,
        }
    };
    if ws
        && !writing.load(Ordering::Relaxed)
        && !frames.saw_close
        && frames.at_boundary()
        && let Some((code, reason)) = end.close()
    {
        let _ = sw.write_all(&close_frame(code, reason)).await;
        let _ = sw.flush().await;
    }
    let _ = sw.close().await;
    let _ = uw.shutdown().await;
    end
}

// ── gateway ─────────────────────────────────────────────────────────────

/// Gateway side: send the hello and read the holder's head.
pub async fn open<S: AsyncRead + AsyncWrite + Unpin>(s: &mut S, hello: &Hello, l: &Limits) -> Result<Head> {
    write_frame(s, hello).await?;
    // The holder waits up to `head` on the app; allow it a little more.
    tokio::time::timeout(l.head + Duration::from_secs(5), read_frame(s))
        .await
        .context("the app's holder did not answer in time")?
}

/// Gateway side: turn the holder's head and the rest of the stream into the
/// visitor's response. For a 101, the visitor's connection is taken over
/// (`on_upgrade`) and piped to the stream. `slots` stay held while it runs.
pub fn respond<S>(head: Head, s: S, upgrade: Option<(hyper::upgrade::OnUpgrade, String)>, l: &Limits, slots: [Slot; 2]) -> Response
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut headers = HeaderMap::new();
    for (k, v) in &head.headers {
        if proxy::dropped(k) {
            continue;
        }
        if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            headers.append(k, v);
        }
    }
    headers.insert("x-served-by", HeaderValue::from_static("c0mpute-apps"));
    let backstop = Limits { idle: l.idle + GATEWAY_MARGIN, max: l.max + GATEWAY_MARGIN, ..l.clone() };
    if head.status == 101 {
        let Some((on_upgrade, proto)) = upgrade else {
            return (StatusCode::BAD_GATEWAY, "the app switched protocols unasked").into_response();
        };
        headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
        if let Ok(v) = HeaderValue::from_str(&proto) {
            headers.insert(header::UPGRADE, v);
        }
        tokio::spawn(async move {
            let _slots = slots;
            match on_upgrade.await {
                Ok(up) => {
                    let io = hyper_util::rt::TokioIo::new(up);
                    // The holder enforces the limits and sends the close
                    // frame; this is only a backstop, so no drain here.
                    let (_tx, rx) = watch::channel(false);
                    let end = pump(s, io, false, &backstop, rx).await;
                    tracing::debug!(?end, "apps: upgraded stream closed");
                }
                Err(e) => tracing::debug!(err = %e, "apps: visitor's upgrade did not complete"),
            }
        });
        let mut resp = Response::new(Body::empty());
        *resp.status_mut() = StatusCode::SWITCHING_PROTOCOLS;
        *resp.headers_mut() = headers;
        return resp;
    }
    // nginx and other proxies in front: do not buffer a streamed answer.
    headers.insert("x-accel-buffering", HeaderValue::from_static("no"));
    struct St<S> {
        s: S,
        buf: Vec<u8>,
        deadline: tokio::time::Instant,
        idle: Duration,
        _slots: [Slot; 2],
    }
    let st = St { s, buf: vec![0u8; 32 * 1024], deadline: tokio::time::Instant::now() + backstop.max, idle: backstop.idle, _slots: slots };
    let body = futures::stream::unfold(st, |mut st| async move {
        let left = st.deadline.saturating_duration_since(tokio::time::Instant::now());
        if left.is_zero() {
            return None;
        }
        match tokio::time::timeout(st.idle.min(left), st.s.read(&mut st.buf)).await {
            Ok(Ok(n)) if n > 0 => {
                let chunk = Bytes::copy_from_slice(&st.buf[..n]);
                Some((Ok::<Bytes, std::io::Error>(chunk), st))
            }
            _ => None,
        }
    });
    let mut resp = Response::new(Body::from_stream(body));
    *resp.status_mut() = StatusCode::from_u16(head.status).unwrap_or(StatusCode::BAD_GATEWAY);
    *resp.headers_mut() = headers;
    resp
}

/// Anything a gateway can carry a stream over: a libp2p stream, or the
/// in-memory pipe to this node's own holder.
pub trait Duplex: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Duplex for T {}

/// tokio -> futures-io adapter (for the in-memory pipe).
pub struct Compat<T>(pub T);

impl<T: tokio::io::AsyncRead + Unpin> AsyncRead for Compat<T> {
    fn poll_read(mut self: std::pin::Pin<&mut Self>, cx: &mut std::task::Context<'_>, buf: &mut [u8]) -> std::task::Poll<std::io::Result<usize>> {
        let mut rb = tokio::io::ReadBuf::new(buf);
        match std::pin::Pin::new(&mut self.0).poll_read(cx, &mut rb) {
            std::task::Poll::Ready(Ok(())) => std::task::Poll::Ready(Ok(rb.filled().len())),
            std::task::Poll::Ready(Err(e)) => std::task::Poll::Ready(Err(e)),
            std::task::Poll::Pending => std::task::Poll::Pending,
        }
    }
}

impl<T: tokio::io::AsyncWrite + Unpin> AsyncWrite for Compat<T> {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn hm(pairs: &[(&str, &str)]) -> HeaderMap {
        let mut h = HeaderMap::new();
        for (k, v) in pairs {
            h.append(HeaderName::from_bytes(k.as_bytes()).unwrap(), v.parse().unwrap());
        }
        h
    }

    #[test]
    fn mode_detects_upgrades_sse_and_the_opt_in() {
        let ws = hm(&[("connection", "keep-alive, Upgrade"), ("upgrade", "websocket")]);
        assert_eq!(mode(&Method::GET, &ws), Some(Mode::Upgrade("websocket".into())));
        assert_eq!(mode(&Method::POST, &ws), None, "upgrades are GET only");
        assert_eq!(mode(&Method::GET, &hm(&[("upgrade", "websocket")])), None, "needs Connection: upgrade");
        assert_eq!(mode(&Method::GET, &hm(&[("connection", "upgrade"), ("upgrade", "web socket")])).is_some(), false);
        assert_eq!(mode(&Method::GET, &hm(&[("accept", "text/html, text/event-stream;q=0.9")])), Some(Mode::Stream));
        assert_eq!(mode(&Method::POST, &hm(&[(OPT_IN, "1")])), Some(Mode::Stream));
        assert_eq!(mode(&Method::GET, &hm(&[("accept", "text/html")])), None);
    }

    #[test]
    fn frames_track_boundaries_across_reads() {
        let mut f = Frames::default();
        assert!(f.at_boundary());
        // A text frame "hello" split mid-header and mid-payload.
        let frame = [0x81u8, 0x05, b'h', b'e', b'l', b'l', b'o'];
        f.feed(&frame[..1]);
        assert!(!f.at_boundary());
        f.feed(&frame[1..4]);
        assert!(!f.at_boundary());
        f.feed(&frame[4..]);
        assert!(f.at_boundary());
        // 16-bit length (300 bytes), then a 64-bit length one of 70000.
        let mut big = vec![0x82u8, 126];
        big.extend_from_slice(&300u16.to_be_bytes());
        big.extend(std::iter::repeat_n(0u8, 300));
        big.extend_from_slice(&[0x82, 127]);
        big.extend_from_slice(&70000u64.to_be_bytes());
        f.feed(&big);
        assert!(!f.at_boundary());
        f.feed(&vec![0u8; 70000]);
        assert!(f.at_boundary());
        assert!(!f.saw_close);
        f.feed(&close_frame(1000, "bye"));
        assert!(f.saw_close && f.at_boundary());
        let c = close_frame(1012, "app redeploying");
        assert_eq!(&c[..4], &[0x88, 17, 0x03, 0xF4]);
    }

    #[tokio::test]
    async fn frames_round_trip() {
        let (mut a, mut b) = {
            let (a, b) = tokio::io::duplex(1 << 20);
            (Compat(a), Compat(b))
        };
        let req = proxy::wrap("a", &Method::GET, "/ws", &HeaderMap::new(), vec![], None, "http", None).unwrap();
        write_frame(&mut a, &Hello { v: 1, req, upgrade: Some("websocket".into()) }).await.unwrap();
        let h = read_hello(&mut b).await.unwrap();
        assert_eq!(h.upgrade.as_deref(), Some("websocket"));
        assert_eq!(h.req.path, "/ws");
        // An oversized length is refused before anything is allocated.
        a.write_all(&u32::MAX.to_be_bytes()).await.unwrap();
        assert!(read_frame::<_, Head>(&mut b).await.is_err());
    }

    #[test]
    fn caps_count_and_free() {
        let l = Limits { per_app: 2, per_gateway: 3, ..Default::default() };
        let g = Gate::default();
        let a1 = g.admit("a", &l).unwrap();
        let _a2 = g.admit("a", &l).unwrap();
        assert!(g.admit("a", &l).is_none(), "per-app cap");
        assert_eq!(g.open(), 2, "a refused stream frees its gateway place");
        let _b = g.admit("b", &l).unwrap();
        assert!(g.admit("c", &l).is_none(), "per-gateway cap");
        drop(a1);
        assert!(g.admit("a", &l).is_some());
    }

    #[tokio::test]
    async fn drain_refuses_new_streams_and_waits_for_open_ones() {
        let h = Arc::new(Held::default());
        let (slot, mut rx) = h.admit("a", 8).unwrap();
        assert_eq!(h.open("a"), 1);
        let h2 = h.clone();
        let d = tokio::spawn(async move { h2.drain("a", Duration::from_secs(5)).await });
        rx.changed().await.unwrap();
        assert!(*rx.borrow());
        assert!(h.admit("a", 8).is_err(), "no new streams while draining");
        drop(slot);
        assert_eq!(d.await.unwrap(), 1);
        assert!(h.admit("a", 8).is_ok(), "accepted again after the drain");
        assert_eq!(h.drain("idle-app", Duration::from_secs(5)).await, 0);
    }
}
