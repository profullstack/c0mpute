//! One adapter per external marketplace, each written against the provider's
//! documented control surface and pinned to the version it was read from
//! (`venue::facts(..).pinned`). Nothing here has been qualified against a
//! live account: every write is disabled until a canary qualifies its market.

pub mod akash;
pub mod golem;
pub mod livepeer;
pub mod render;
pub mod salad;
pub mod storj;
pub mod util;
pub mod vast;

use crate::adapter::MarketAdapter;

/// One adapter per market, with default configuration.
pub fn all() -> Vec<Box<dyn MarketAdapter>> {
    vec![
        Box::new(livepeer::Adapter::new(livepeer::Config::default())),
        Box::new(vast::Adapter::new(vast::Config::default())),
        Box::new(akash::Adapter::new(akash::Config::default())),
        Box::new(golem::Adapter::new(golem::Config::default())),
        Box::new(render::Adapter::new(render::Config::default())),
        Box::new(storj::Adapter::new(storj::Config::default())),
        Box::new(salad::Adapter::new(salad::Config::default())),
    ]
}
