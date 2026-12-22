//! Livepeer adapter (placeholder until the real adapter lands).

use crate::adapter::{AdapterError, CapabilityMatrix, Ctx, Health, MarketAdapter, MarketSide, MatrixBuilder, Operation, Probe};
use crate::venue::Venue;

#[derive(Clone, Debug, Default)]
pub struct Config {}

pub struct Adapter {
    pub config: Config,
}

impl Adapter {
    pub fn new(config: Config) -> Self {
        Self { config }
    }
}

impl MarketAdapter for Adapter {
    fn venue(&self) -> Venue {
        Venue::Livepeer
    }

    fn capabilities(&self, qualified: bool) -> CapabilityMatrix {
        MatrixBuilder::new(Venue::Livepeer, "", qualified).build()
    }

    fn probe(&mut self, _cx: &mut Ctx<'_>) -> Result<Probe, AdapterError> {
        Err(AdapterError::Unsupported { venue: Venue::Livepeer, operation: Operation::Probe, side: MarketSide::Supply, reason: "not implemented".to_string() })
    }

    fn health(&mut self, _cx: &mut Ctx<'_>) -> Result<Health, AdapterError> {
        Err(AdapterError::Unsupported { venue: Venue::Livepeer, operation: Operation::Health, side: MarketSide::Supply, reason: "not implemented".to_string() })
    }
}
