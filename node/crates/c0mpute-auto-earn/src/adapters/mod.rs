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
