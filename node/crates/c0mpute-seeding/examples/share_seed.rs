//! Seed a folder the way a worker with `[seeding] share_dirs` does, for a
//! live test against real BitTorrent clients and public trackers:
//!
//!     cargo run --example share_seed -- <folder> <port> [seconds]
//!
//! Prints each magnet link, then seeds until killed (or for `seconds`).

use std::path::PathBuf;
use std::time::Duration;

use c0mpute_seeding::{Engine, EngineOptions, share};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let mut args = std::env::args().skip(1);
    let folder = PathBuf::from(args.next().expect("folder"));
    let port: u16 = args.next().expect("port").parse()?;
    let secs: u64 = args.next().map(|s| s.parse()).transpose()?.unwrap_or(u64::MAX);
    let work = tempfile::tempdir()?;
    let (plan, skipped) = share::scan(&[folder], work.path()).await;
    for s in &skipped {
        eprintln!("skipped {}: {}", s.candidate.name, s.reason);
    }
    let engine = Engine::start(EngineOptions::new(work.path().join("data"), port, None)).await?;
    engine.apply(&plan).await;
    for s in share::list(work.path()) {
        println!("{}\t{}", s.path.display(), s.magnet);
    }
    let end = std::time::Instant::now() + Duration::from_secs(secs.min(u32::MAX as u64));
    while std::time::Instant::now() < end {
        tokio::time::sleep(Duration::from_secs(10)).await;
        for t in engine.snapshot() {
            eprintln!("{} {} held={} uploaded={}", t.name, t.state, t.held_bytes, t.uploaded_bytes);
        }
    }
    engine.stop().await;
    Ok(())
}

