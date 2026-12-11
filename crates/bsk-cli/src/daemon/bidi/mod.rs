//! WebDriver BiDi client and tab-to-browsingContext registry (R-06, R-07).

pub mod client;
pub mod context_map;

pub use client::{BidiClient, BidiCommandError, BidiConnectError, BidiIncomingEvent};
pub use context_map::{BidiContextInfo, ContextMap};
