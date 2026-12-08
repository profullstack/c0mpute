//! Token-streamed answers for `infernet.text.infer` (fine-tuned adapter
//! chats, DIP 0056): the worker sends the text to the buyer as the model
//! writes it, before the job's sealed `answer.json` (which stays the answer
//! of record: receipt, billing, the full text).
//!
//! * The buyer (a gateway serving `POST /v1/text/infer` with
//!   `Accept: application/x-ndjson`) puts a fresh random `stream_token` in
//!   the spec. Every auction is end-to-end encrypted (DIP-0032) and only
//!   `base_model` / `max_new_tokens` are public, so only the winning worker
//!   learns the token.
//! * The worker runs `infernet model generate --stream` (Infernet >= the
//!   release with `--stream`), which prints `{"v":1,"type":"delta","text"}`
//!   lines as tokens come. It opens one libp2p stream on [`PROTOCOL`] to the
//!   buyer peer (noise-encrypted, only the two peers see it), writes a
//!   [`Hello`] with the token, then [`Frame`]s of text as they come.
//! * The buyer files the token in [`hub`] before the auction and hands
//!   every frame for it to the request that asked.
//!
//! Interop: a worker before this ignores `stream_token` (serde drops unknown
//! fields) and answers in one piece; a worker whose Infernet cannot stream
//! does the same. The gateway then answers with the whole text, and the
//! caller falls back to sending it as one chunk. Frames are length-prefixed
//! JSON (4 bytes big endian), as on `/c0mpute/apps-stream/1`.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use c0mpute_net::libp2p::StreamProtocol;
use c0mpute_net::{Libp2pNetwork, PeerId};
use futures::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, StreamExt};
use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;
use tracing::{debug, info, warn};

/// The libp2p protocol answer text travels on, worker to buyer.
pub const PROTOCOL: StreamProtocol = StreamProtocol::new("/c0mpute/text-infer-stream/1");
/// Largest frame (a batch of deltas; an answer is at most 1024 tokens).
const MAX_FRAME: usize = 64 * 1024;
/// How long a worker may stay silent between frames before the buyer drops the stream.
const IDLE: Duration = Duration::from_secs(300);
/// How long a worker tries to reach the buyer before it gives up streaming.
const REACH: Duration = Duration::from_secs(20);

#[derive(Debug, Serialize, Deserialize)]
pub struct Hello {
    pub v: u32,
    /// The spec's `stream_token` (64 hex).
    pub t: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Frame {
    /// Text the model wrote since the last frame.
    pub d: String,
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

/// The next frame, or None when the peer closed the stream cleanly.
pub async fn read_frame<R: AsyncRead + Unpin, T: for<'de> Deserialize<'de>>(r: &mut R) -> Result<Option<T>> {
    let mut len = [0u8; 4];
    match r.read_exact(&mut len).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e.into()),
    }
    let n = u32::from_be_bytes(len) as usize;
    if n > MAX_FRAME {
        bail!("frame over {MAX_FRAME} bytes");
    }
    let mut b = vec![0u8; n];
    r.read_exact(&mut b).await?;
    Ok(Some(serde_json::from_slice(&b)?))
}

/// Is this a stream token (64 lowercase hex)?
pub fn valid_token(t: &str) -> bool {
    t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

// ── buyer side ──────────────────────────────────────────────────────────

/// Requests waiting for streamed text, by token.
#[derive(Default)]
pub struct DeltaHub {
    waiting: Mutex<HashMap<String, mpsc::UnboundedSender<String>>>,
}

/// Removes its token from the hub when the request ends.
pub struct Registration {
    hub: Arc<DeltaHub>,
    pub token: String,
}

impl Drop for Registration {
    fn drop(&mut self) {
        if let Ok(mut m) = self.hub.waiting.lock() {
            m.remove(&self.token);
        }
    }
}

impl DeltaHub {
    /// File a fresh token whose text goes to `tx`.
    pub fn register(self: &Arc<Self>, tx: mpsc::UnboundedSender<String>) -> Registration {
        let token = crate::job_e2e::key_to_hex(&crate::job_e2e::random_key());
        if let Ok(mut m) = self.waiting.lock() {
            m.insert(token.clone(), tx);
        }
        Registration { hub: self.clone(), token }
    }

    /// Take the sender for a token: one stream per token, the first one wins.
    fn claim(&self, token: &str) -> Option<mpsc::UnboundedSender<String>> {
        let mut m = self.waiting.lock().ok()?;
        let tx = m.get(token)?.clone();
        // Leave the entry (the registration removes it) but mark it claimed by
        // swapping in a closed sender, so a second stream gets nothing.
        let (dead, _) = mpsc::unbounded_channel();
        m.insert(token.to_string(), dead);
        Some(tx)
    }
}

/// The process-wide hub the accept loop delivers to.
pub fn hub() -> Arc<DeltaHub> {
    static H: OnceLock<Arc<DeltaHub>> = OnceLock::new();
    H.get_or_init(|| Arc::new(DeltaHub::default())).clone()
}

/// Accept streamed answers on [`PROTOCOL`] for requests filed in [`hub`].
/// Call once per node (a second `accept` on the same swarm fails).
pub fn serve(net: Arc<Libp2pNetwork>) -> Result<tokio::task::JoinHandle<()>> {
    let mut incoming = net.stream_control().accept(PROTOCOL).map_err(|e| anyhow!("accept {PROTOCOL}: {e}"))?;
    info!("text: accepting streamed adapter answers");
    Ok(tokio::spawn(async move {
        while let Some((peer, stream)) = incoming.next().await {
            tokio::spawn(async move {
                if let Err(e) = receive(hub(), stream).await {
                    debug!(%peer, err = %format!("{e:#}"), "text: answer stream ended");
                }
            });
        }
    }))
}

async fn receive<S: AsyncRead + AsyncWrite + Unpin>(hub: Arc<DeltaHub>, mut s: S) -> Result<()> {
    let hello: Hello = tokio::time::timeout(Duration::from_secs(15), read_frame(&mut s)).await.context("no hello")??.context("closed before the hello")?;
    if hello.v != 1 || !valid_token(&hello.t) {
        bail!("bad hello");
    }
    let tx = hub.claim(&hello.t).context("no request is waiting for that token")?;
    loop {
        let Some(f): Option<Frame> = tokio::time::timeout(IDLE, read_frame(&mut s)).await.context("idle")?? else { return Ok(()) };
        if !f.d.is_empty() && tx.send(f.d).is_err() {
            // The request finished (or its caller left): stop reading.
            return Ok(());
        }
    }
}

// ── worker side ─────────────────────────────────────────────────────────

/// Sends text to the buyer as it comes. Lazily opens the stream on the first
/// text; a buyer that cannot be reached just gets the answer at the end.
pub struct Forwarder {
    tx: Option<mpsc::UnboundedSender<String>>,
    task: Option<tokio::task::JoinHandle<()>>,
}

impl Forwarder {
    pub fn start(net: Arc<Libp2pNetwork>, buyer: PeerId, token: String) -> Self {
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let task = tokio::spawn(async move {
            let Some(first) = rx.recv().await else { return };
            let opened: Result<_> = async {
                net.reach(buyer, REACH).await.context("reach the buyer")?;
                let mut s = tokio::time::timeout(REACH, async { net.stream_control().open_stream(buyer, PROTOCOL).await.map_err(|e| anyhow!("{e}")) })
                    .await
                    .context("timed out opening the answer stream")??;
                write_frame(&mut s, &Hello { v: 1, t: token }).await?;
                Ok(s)
            }
            .await;
            let mut s = match opened {
                Ok(s) => s,
                Err(e) => {
                    warn!(err = %format!("{e:#}"), "text: could not stream the answer to the buyer; it gets it whole at the end");
                    while rx.recv().await.is_some() {}
                    return;
                }
            };
            let mut pending = first;
            loop {
                // Batch whatever else is already here into one frame.
                while let Ok(more) = rx.try_recv() {
                    pending.push_str(&more);
                    if pending.len() > MAX_FRAME / 2 {
                        break;
                    }
                }
                if let Err(e) = write_frame(&mut s, &Frame { d: std::mem::take(&mut pending) }).await {
                    warn!(err = %format!("{e:#}"), "text: answer stream broke; the buyer gets the answer whole at the end");
                    while rx.recv().await.is_some() {}
                    return;
                }
                match rx.recv().await {
                    Some(d) => pending = d,
                    None => break,
                }
            }
            let _ = s.close().await;
        });
        Self { tx: Some(tx), task: Some(task) }
    }

    pub fn send(&self, text: &str) {
        if let Some(tx) = &self.tx
            && !text.is_empty()
        {
            let _ = tx.send(text.to_string());
        }
    }

    /// Flush what is queued (bounded), so the text reaches the buyer before the receipt does.
    pub async fn finish(mut self) {
        self.tx.take();
        if let Some(t) = self.task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(10), t).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::io::Cursor;

    async fn wire(token: &str, parts: &[&str]) -> Cursor<Vec<u8>> {
        let mut w = Cursor::new(Vec::new());
        write_frame(&mut w, &Hello { v: 1, t: token.into() }).await.unwrap();
        for p in parts {
            write_frame(&mut w, &Frame { d: (*p).into() }).await.unwrap();
        }
        Cursor::new(w.into_inner())
    }

    #[tokio::test]
    async fn frames_reach_the_registered_request() {
        let hub = Arc::new(DeltaHub::default());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let reg = hub.register(tx);
        assert!(valid_token(&reg.token));
        receive(hub.clone(), wire(&reg.token, &["Hel", "lo"]).await).await.unwrap();
        assert_eq!(rx.recv().await.as_deref(), Some("Hel"));
        assert_eq!(rx.recv().await.as_deref(), Some("lo"));

        // One stream per token: a second one delivers nothing.
        receive(hub.clone(), wire(&reg.token, &["again"]).await).await.unwrap();
        assert!(rx.try_recv().is_err());
        drop(reg);
        assert!(hub.claim(&"0".repeat(64)).is_none());
    }

    #[tokio::test]
    async fn an_unknown_token_or_a_bad_hello_is_refused() {
        let hub = Arc::new(DeltaHub::default());
        assert!(receive(hub.clone(), wire(&"a".repeat(64), &["x"]).await).await.is_err());
        assert!(receive(hub, wire("short", &["x"]).await).await.is_err());
    }
}
