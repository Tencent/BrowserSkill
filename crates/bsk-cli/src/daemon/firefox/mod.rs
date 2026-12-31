//! Firefox instance discovery, privacy preflight, `user.js` management,
//! cross-platform graceful quit, detached relaunch, and crash-recovery journal.

pub mod journal;
pub mod launch;
pub mod locate;
pub mod privacy;
pub mod quit;
pub mod user_js;
