//! Experimental Scallion stream layer: TCP streams multiplexed over one
//! circuit, and the exit side that opens them under [`ExitPolicy`].
//!
//! Stream cells travel as the payload of circuit `DATA` cells addressed to
//! the exit (`CircuitClient::seal_data(2, ..)`), so only the exit can read
//! them: the guard and middle see one more layer of ciphertext. A client
//! asks the exit to `Begin` a stream to `host:port`; the exit checks the
//! request with its operator's [`ExitPolicy`] BEFORE any DNS lookup
//! ([`ExitPolicy::precheck`]), resolves the name itself, checks every answer
//! ([`ExitPolicy::approve`]: private, loopback, link-local, metadata and other
//! special-use addresses are refused), connects only to the approved
//! addresses and verifies the connected peer. Nothing falls back to a direct
//! connection.
//!
//! Flow control is a per-stream window of [`STREAM_WINDOW`] cells in each
//! direction, refilled by `SendMe` cells, so one stream cannot fill a relay's
//! link queue. A side that overruns the window has its stream ended.
//!
//! This is not a VPN and makes no anonymity claim: it has had no independent
//! review. Spec: docs/protocol/scallion-link.md.

use std::net::IpAddr;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Result, anyhow, bail, ensure};
use async_trait::async_trait;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Semaphore, mpsc};
use tokio::task::JoinHandle;

use crate::scallion_exit::{ApprovedDestination, ExitPolicy};
use crate::scallion_handshake::{LinkId, MAX_DATA};

const STREAM_VERSION: u8 = 1;
const KIND_BEGIN: u8 = 1;
const KIND_CONNECTED: u8 = 2;
const KIND_DATA: u8 = 3;
const KIND_END: u8 = 4;
const KIND_SENDME: u8 = 5;
/// version(1) | kind(1) | stream(2)
const HEADER: usize = 4;
const MAX_HOST: usize = 253;

/// Largest stream payload in one cell.
pub const MAX_STREAM_DATA: usize = MAX_DATA - HEADER;
/// Data cells one side may send on a stream before the other acknowledges
/// them with a `SendMe`.
pub const STREAM_WINDOW: u32 = 16;
/// A receiver acknowledges this many consumed cells at a time.
pub const SENDME_EVERY: u32 = 8;

/// A stream id, chosen by the client, unique within its circuit. 0 is not
/// a valid id.
pub type StreamId = u16;

/// Why a stream ended. Carried in `End` cells.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EndReason {
    /// Closed normally by either side.
    Done,
    /// The exit's policy refused the destination (closed port, private or
    /// special-use address, bad host name).
    ExitPolicy,
    /// The destination could not be resolved or connected to.
    Unreachable,
    /// A side broke the stream protocol (window overrun, bad cell).
    Protocol,
    /// A circuit or relay limit was reached.
    Limit,
    /// The hop asked is not an exit, or its operator has not opted in.
    NotAnExit,
    /// Resolving and connecting took too long.
    Timeout,
}

impl EndReason {
    fn code(self) -> u8 {
        match self {
            Self::Done => 0,
            Self::ExitPolicy => 1,
            Self::Unreachable => 2,
            Self::Protocol => 3,
            Self::Limit => 4,
            Self::NotAnExit => 5,
            Self::Timeout => 6,
        }
    }

    fn from_code(code: u8) -> Self {
        match code {
            0 => Self::Done,
            1 => Self::ExitPolicy,
            2 => Self::Unreachable,
            4 => Self::Limit,
            5 => Self::NotAnExit,
            6 => Self::Timeout,
            _ => Self::Protocol,
        }
    }
}

impl std::fmt::Display for EndReason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Done => "closed",
            Self::ExitPolicy => "refused by the exit policy",
            Self::Unreachable => "destination unreachable",
            Self::Protocol => "stream protocol violation",
            Self::Limit => "stream limit reached",
            Self::NotAnExit => "this hop is not an opted-in exit",
            Self::Timeout => "timed out opening the destination",
        })
    }
}

/// One stream-layer message, inside a circuit data cell.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StreamCell {
    /// Client to exit: open a TCP stream to `host:port`. The exit resolves
    /// `host`; the client never resolves names locally.
    Begin { stream: StreamId, host: String, port: u16 },
    /// Exit to client: the destination accepted the connection.
    Connected { stream: StreamId },
    /// Stream bytes, either direction.
    Data { stream: StreamId, data: Vec<u8> },
    /// Either direction: the stream is closed.
    End { stream: StreamId, reason: EndReason },
    /// Either direction: `cells` more data cells may be sent.
    SendMe { stream: StreamId, cells: u16 },
}

impl StreamCell {
    pub fn stream(&self) -> StreamId {
        match self {
            Self::Begin { stream, .. }
            | Self::Connected { stream }
            | Self::Data { stream, .. }
            | Self::End { stream, .. }
            | Self::SendMe { stream, .. } => *stream,
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER + 8);
        out.push(STREAM_VERSION);
        let kind = match self {
            Self::Begin { .. } => KIND_BEGIN,
            Self::Connected { .. } => KIND_CONNECTED,
            Self::Data { .. } => KIND_DATA,
            Self::End { .. } => KIND_END,
            Self::SendMe { .. } => KIND_SENDME,
        };
        out.push(kind);
        out.extend_from_slice(&self.stream().to_be_bytes());
        match self {
            Self::Begin { host, port, .. } => {
                out.extend_from_slice(&port.to_be_bytes());
                out.push(host.len().min(255) as u8);
                out.extend_from_slice(host.as_bytes());
            }
            Self::Connected { .. } => {}
            Self::Data { data, .. } => out.extend_from_slice(data),
            Self::End { reason, .. } => out.push(reason.code()),
            Self::SendMe { cells, .. } => out.extend_from_slice(&cells.to_be_bytes()),
        }
        out
    }

    pub fn decode(bytes: &[u8]) -> Result<Self> {
        ensure!(bytes.len() >= HEADER, "Scallion stream cell too short");
        ensure!(bytes.len() <= MAX_DATA, "Scallion stream cell too long");
        ensure!(bytes[0] == STREAM_VERSION, "unsupported Scallion stream cell version");
        let kind = bytes[1];
        let stream = u16::from_be_bytes([bytes[2], bytes[3]]);
        ensure!(stream != 0, "Scallion stream id 0 is reserved");
        let body = &bytes[HEADER..];
        let cell = match kind {
            KIND_BEGIN => {
                ensure!(body.len() >= 3, "Scallion begin cell too short");
                let port = u16::from_be_bytes([body[0], body[1]]);
                ensure!(port != 0, "Scallion begin to port 0");
                let host_len = body[2] as usize;
                ensure!(host_len > 0 && host_len <= MAX_HOST, "Scallion begin host length");
                ensure!(body.len() == 3 + host_len, "Scallion begin cell length");
                let host = &body[3..];
                ensure!(host.iter().all(|b| b.is_ascii_graphic()), "Scallion begin host must be printable ASCII");
                let host = std::str::from_utf8(host).map_err(|_| anyhow!("Scallion begin host"))?.to_string();
                Self::Begin { stream, host, port }
            }
            KIND_CONNECTED => {
                ensure!(body.is_empty(), "Scallion connected cell has a body");
                Self::Connected { stream }
            }
            KIND_DATA => {
                ensure!(!body.is_empty(), "empty Scallion data cell");
                Self::Data { stream, data: body.to_vec() }
            }
            KIND_END => {
                ensure!(body.len() == 1, "Scallion end cell length");
                Self::End { stream, reason: EndReason::from_code(body[0]) }
            }
            KIND_SENDME => {
                ensure!(body.len() == 2, "Scallion sendme cell length");
                let cells = u16::from_be_bytes([body[0], body[1]]);
                ensure!(cells > 0 && u32::from(cells) <= STREAM_WINDOW, "Scallion sendme credit out of range");
                Self::SendMe { stream, cells }
            }
            _ => bail!("unknown Scallion stream cell"),
        };
        Ok(cell)
    }
}

// ---------------------------------------------------------------------------
// Exit
// ---------------------------------------------------------------------------

/// A byte stream to an exit destination (a TCP socket in production).
pub trait ExitIo: AsyncRead + AsyncWrite + Unpin + Send + 'static {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send + 'static> ExitIo for T {}

/// How an exit reaches destinations. Production uses [`TcpConnector`]; the
/// policy checks happen outside it, in [`open_exit`], whatever the connector.
#[async_trait]
pub trait ExitConnector: Send + Sync + 'static {
    /// Resolve `host` (already normalized by [`ExitPolicy::precheck`]).
    async fn resolve(&self, host: &str, port: u16) -> Result<Vec<IpAddr>>;
    /// Connect to one of the approved addresses.
    async fn connect(&self, dest: &ApprovedDestination) -> Result<Box<dyn ExitIo>>;
}

/// System resolver and plain TCP, each bounded by a timeout. Connects only to
/// the approved socket addresses, never by name, and checks the connected
/// peer against them.
#[derive(Clone, Debug)]
pub struct TcpConnector {
    pub resolve_timeout: Duration,
    pub connect_timeout: Duration,
}

impl Default for TcpConnector {
    fn default() -> Self {
        Self { resolve_timeout: Duration::from_secs(5), connect_timeout: Duration::from_secs(10) }
    }
}

#[async_trait]
impl ExitConnector for TcpConnector {
    async fn resolve(&self, host: &str, port: u16) -> Result<Vec<IpAddr>> {
        if let Ok(ip) = host.parse::<IpAddr>() {
            return Ok(vec![ip]);
        }
        let answers = tokio::time::timeout(self.resolve_timeout, tokio::net::lookup_host((host, port)))
            .await
            .map_err(|_| anyhow!("DNS lookup timed out"))??;
        let mut ips: Vec<IpAddr> = answers.map(|a| a.ip()).collect();
        ips.sort();
        ips.dedup();
        Ok(ips)
    }

    async fn connect(&self, dest: &ApprovedDestination) -> Result<Box<dyn ExitIo>> {
        let mut last = anyhow!("no approved address");
        for addr in dest.socket_addrs() {
            match tokio::time::timeout(self.connect_timeout, tokio::net::TcpStream::connect(addr)).await {
                Ok(Ok(stream)) => {
                    dest.check_connected(stream.peer_addr()?)?;
                    return Ok(Box::new(stream));
                }
                Ok(Err(e)) => last = anyhow!("connect {addr}: {e}"),
                Err(_) => last = anyhow!("connect {addr}: timed out"),
            }
        }
        Err(last)
    }
}

/// What a relay needs to act as an exit. Only built from an explicit
/// operator opt-in: [`ExitPolicy::opt_in`] with at least one port.
#[derive(Clone)]
pub struct ExitService {
    pub policy: ExitPolicy,
    pub connector: Arc<dyn ExitConnector>,
    /// Bound on resolve plus connect for one `Begin`.
    pub open_timeout: Duration,
}

impl ExitService {
    /// An exit to `ports` over plain TCP. Fails on an empty list or port 0.
    pub fn tcp(ports: impl IntoIterator<Item = u16>) -> Result<Self> {
        Ok(Self {
            policy: ExitPolicy::opt_in(ports)?,
            connector: Arc::new(TcpConnector::default()),
            open_timeout: Duration::from_secs(20),
        })
    }
}

/// Check, resolve, approve, connect. The policy runs before the lookup and
/// again on every answer; any failure ends the stream, with no fallback.
pub async fn open_exit(
    policy: &ExitPolicy,
    connector: &dyn ExitConnector,
    host: &str,
    port: u16,
) -> std::result::Result<Box<dyn ExitIo>, EndReason> {
    let host = policy.precheck(host, port).map_err(|_| EndReason::ExitPolicy)?;
    let ips = connector.resolve(&host, port).await.map_err(|_| EndReason::Unreachable)?;
    let dest = policy.approve(&host, port, &ips).map_err(|_| EndReason::ExitPolicy)?;
    connector.connect(&dest).await.map_err(|_| EndReason::Unreachable)
}

/// The relay's key for a circuit: the previous hop and its link id.
pub(crate) type CircuitKey = (libp2p::PeerId, LinkId);

/// What an exit stream task tells the relay.
pub(crate) enum ExitReport {
    Connected,
    Data(Vec<u8>),
    SendMe(u16),
    Ended(EndReason),
}

pub(crate) struct ExitEvent {
    pub circuit: CircuitKey,
    pub stream: StreamId,
    pub report: ExitReport,
}

/// One open exit stream, owned by the relay. Dropping it stops the task.
pub(crate) struct ExitStream {
    /// Client bytes toward the destination. Holds at most a window of cells:
    /// a client that overruns it has its stream ended.
    pub to_target: mpsc::Sender<Vec<u8>>,
    /// Cells the exit may still send toward the client.
    pub credits: Arc<Semaphore>,
    task: JoinHandle<()>,
}

impl Drop for ExitStream {
    fn drop(&mut self) {
        self.credits.close();
        self.task.abort();
    }
}

/// Start one exit stream: open the destination under the policy, then pump
/// bytes both ways under the stream window until either side closes.
pub(crate) fn spawn_exit_stream(
    service: &ExitService,
    circuit: CircuitKey,
    stream: StreamId,
    host: String,
    port: u16,
    events: mpsc::Sender<ExitEvent>,
) -> ExitStream {
    let (to_target, mut from_client) = mpsc::channel::<Vec<u8>>(STREAM_WINDOW as usize);
    let credits = Arc::new(Semaphore::new(STREAM_WINDOW as usize));
    let task_credits = credits.clone();
    let policy = service.policy.clone();
    let connector = service.connector.clone();
    let open_timeout = service.open_timeout;
    let task = tokio::spawn(async move {
        let report = |report: ExitReport| {
            let events = events.clone();
            async move { events.send(ExitEvent { circuit, stream, report }).await.is_ok() }
        };
        let io = match tokio::time::timeout(open_timeout, open_exit(&policy, connector.as_ref(), &host, port)).await {
            Ok(Ok(io)) => io,
            Ok(Err(reason)) => {
                report(ExitReport::Ended(reason)).await;
                return;
            }
            Err(_) => {
                report(ExitReport::Ended(EndReason::Timeout)).await;
                return;
            }
        };
        if !report(ExitReport::Connected).await {
            return;
        }
        let (mut rd, mut wr) = tokio::io::split(io);
        let upstream = async {
            let mut consumed = 0u32;
            while let Some(data) = from_client.recv().await {
                wr.write_all(&data).await.map_err(|_| EndReason::Unreachable)?;
                consumed += 1;
                if consumed >= SENDME_EVERY {
                    consumed = 0;
                    if !report(ExitReport::SendMe(SENDME_EVERY as u16)).await {
                        return Err(EndReason::Done);
                    }
                }
            }
            let _ = wr.shutdown().await;
            Ok::<(), EndReason>(())
        };
        let downstream = async {
            let mut buf = vec![0u8; MAX_STREAM_DATA];
            loop {
                let permit = task_credits.acquire().await.map_err(|_| EndReason::Done)?;
                permit.forget();
                let n = rd.read(&mut buf).await.map_err(|_| EndReason::Unreachable)?;
                if n == 0 {
                    return Ok::<(), EndReason>(());
                }
                if !report(ExitReport::Data(buf[..n].to_vec())).await {
                    return Err(EndReason::Done);
                }
            }
        };
        let reason = tokio::select! {
            r = upstream => r.err().unwrap_or(EndReason::Done),
            r = downstream => r.err().unwrap_or(EndReason::Done),
        };
        report(ExitReport::Ended(reason)).await;
    });
    ExitStream { to_target, credits, task }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    struct FakeResolver(Vec<IpAddr>);

    #[async_trait]
    impl ExitConnector for FakeResolver {
        async fn resolve(&self, _host: &str, _port: u16) -> Result<Vec<IpAddr>> {
            Ok(self.0.clone())
        }
        async fn connect(&self, _dest: &ApprovedDestination) -> Result<Box<dyn ExitIo>> {
            let (a, _b) = tokio::io::duplex(64);
            Ok(Box::new(a))
        }
    }

    /// Counts lookups, so a test can prove a refused request never resolved.
    struct CountingResolver(std::sync::atomic::AtomicUsize);

    #[async_trait]
    impl ExitConnector for CountingResolver {
        async fn resolve(&self, _host: &str, _port: u16) -> Result<Vec<IpAddr>> {
            self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(vec![IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))])
        }
        async fn connect(&self, _dest: &ApprovedDestination) -> Result<Box<dyn ExitIo>> {
            bail!("not in tests")
        }
    }

    #[test]
    fn stream_cells_round_trip() {
        let cells = [
            StreamCell::Begin { stream: 1, host: "example.com".into(), port: 443 },
            StreamCell::Connected { stream: 2 },
            StreamCell::Data { stream: 3, data: vec![7; MAX_STREAM_DATA] },
            StreamCell::End { stream: 4, reason: EndReason::ExitPolicy },
            StreamCell::SendMe { stream: 5, cells: SENDME_EVERY as u16 },
        ];
        for cell in cells {
            assert_eq!(StreamCell::decode(&cell.encode()).unwrap(), cell);
        }
    }

    #[test]
    fn stream_cells_reject_garbage() {
        assert!(StreamCell::decode(&[]).is_err());
        assert!(StreamCell::decode(&[1, 3, 0, 0, 9]).is_err(), "stream 0");
        assert!(StreamCell::decode(&[2, 3, 0, 1, 9]).is_err(), "version");
        assert!(StreamCell::decode(&[1, 9, 0, 1]).is_err(), "kind");
        assert!(StreamCell::decode(&[1, 3, 0, 1]).is_err(), "empty data");
        let too_long = StreamCell::Data { stream: 1, data: vec![0; MAX_STREAM_DATA + 1] }.encode();
        assert!(StreamCell::decode(&too_long).is_err());
        let mut begin = StreamCell::Begin { stream: 1, host: "a.example".into(), port: 80 }.encode();
        begin.push(b'x');
        assert!(StreamCell::decode(&begin).is_err(), "trailing bytes");
        let spaced = StreamCell::Begin { stream: 1, host: "a b.example".into(), port: 80 }.encode();
        assert!(StreamCell::decode(&spaced).is_err());
        let port0 = StreamCell::Begin { stream: 1, host: "a.example".into(), port: 0 }.encode();
        assert!(StreamCell::decode(&port0).is_err());
        let big_credit = StreamCell::SendMe { stream: 1, cells: (STREAM_WINDOW + 1) as u16 }.encode();
        assert!(StreamCell::decode(&big_credit).is_err());
    }

    #[tokio::test]
    async fn open_exit_enforces_the_policy() {
        let policy = ExitPolicy::opt_in([443]).unwrap();
        let public = FakeResolver(vec![IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))]);
        assert!(open_exit(&policy, &public, "example.com", 443).await.is_ok());
        // Port not opted in.
        assert_eq!(open_exit(&policy, &public, "example.com", 22).await.err(), Some(EndReason::ExitPolicy));
        // A name that resolves to a private, loopback, link-local or metadata address.
        for ip in ["10.0.0.5", "127.0.0.1", "169.254.169.254", "192.168.1.1", "::1", "fe80::1"] {
            let private = FakeResolver(vec![ip.parse().unwrap()]);
            assert_eq!(
                open_exit(&policy, &private, "example.com", 443).await.err(),
                Some(EndReason::ExitPolicy),
                "{ip}"
            );
        }
        // One private answer among public ones fails the lot.
        let mixed = FakeResolver(vec!["8.8.8.8".parse().unwrap(), "10.1.2.3".parse().unwrap()]);
        assert_eq!(open_exit(&policy, &mixed, "example.com", 443).await.err(), Some(EndReason::ExitPolicy));
        // A disabled policy refuses everything.
        assert_eq!(
            open_exit(&ExitPolicy::disabled(), &public, "example.com", 443).await.err(),
            Some(EndReason::ExitPolicy)
        );
    }

    #[tokio::test]
    async fn refused_requests_never_reach_the_resolver() {
        let policy = ExitPolicy::opt_in([80, 443]).unwrap();
        let counter = CountingResolver(Default::default());
        for (host, port) in [
            ("localhost", 443),
            ("127.0.0.1", 443),
            ("169.254.169.254", 80),
            ("10.0.0.1", 443),
            ("example.com", 22),
            ("intranet", 80),
        ] {
            assert_eq!(open_exit(&policy, &counter, host, port).await.err(), Some(EndReason::ExitPolicy), "{host}");
        }
        assert_eq!(counter.0.load(std::sync::atomic::Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn tcp_connector_never_reaches_loopback_through_the_policy() {
        // A real listener on loopback: the policy must refuse it before any
        // connect, whether named by literal or by `localhost`.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let policy = ExitPolicy::opt_in([port]).unwrap();
        let tcp = TcpConnector::default();
        for host in ["127.0.0.1", "localhost", "localhost.", "::1"] {
            assert_eq!(open_exit(&policy, &tcp, host, port).await.err(), Some(EndReason::ExitPolicy), "{host}");
        }
        let accepted = tokio::time::timeout(Duration::from_millis(200), listener.accept()).await;
        assert!(accepted.is_err(), "the exit connected to loopback");
    }
}
