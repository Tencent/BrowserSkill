//! Daemon runtime: long-lived background process exposing IPC + WS.

pub mod abort;
pub mod audit;
pub mod bidi;
pub mod bidi_video;
pub mod browsers;
mod cancel_forward;
pub mod dialog_operations;
pub mod enhance;
pub mod file_transfer;
pub mod firefox;
pub mod inflight;
pub mod info;
pub mod intent_wal;
pub mod ipc;
mod ipc_sessions;
mod ipc_transport;
pub(crate) mod json_store;
pub mod local_auth;
pub mod lockfile;
pub mod paths;
pub(crate) mod peer_authorization;
pub(crate) mod probe;
pub mod queue;
pub mod remote;
pub mod run_log;
pub mod scopes;
pub mod session_interrupt;
pub mod session_requests;
pub mod sessions;
pub mod start;
pub(crate) mod start_error;
pub mod state;
pub mod supervisor;
mod tool_pipeline;
mod tool_policy;
pub mod ws;

#[cfg(test)]
mod test_support;

pub use start::{DaemonConfig, run_foreground};
pub use state::{DaemonHandle, DaemonState};

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

/// Default WebSocket port (design §3.2). Override via `--port`.
pub const DEFAULT_WS_PORT: u16 = bsk_protocol::DEFAULT_DAEMON_PORT;

/// Test/embed entry point used by M4/M5 integration tests and the
/// experimental `bsk daemon start --foreground` flag. Spins up the WS
/// server (always) and the IPC server (if `ipc_socket.is_some()`),
/// returning a [`DaemonHandle`] the caller can drive directly.
///
/// Note: this path intentionally bypasses M2's lockfile / daemon.json
/// machinery — use [`run_foreground`] for the real daemon lifecycle.
pub async fn run(
    config: DaemonConfig,
    ipc_socket: Option<PathBuf>,
) -> anyhow::Result<DaemonHandle> {
    run_with_state(Arc::new(DaemonState::new(config)), ipc_socket).await
}

/// Variant of [`run`] that accepts a pre-built [`DaemonState`] (e.g. so tests
/// can isolate `intent_wal` and `audit` inside a temporary directory without
/// touching `~/.bsk`).
pub async fn run_with_state(
    state: Arc<DaemonState>,
    ipc_socket: Option<PathBuf>,
) -> anyhow::Result<DaemonHandle> {
    let ws_port = state.config.ws_port;
    let ws_addr = SocketAddr::new(state.config.listen_ip(), ws_port);
    let ws_handle = ws::WsServer::new(Arc::clone(&state)).bind(ws_addr).await?;
    let ipc_handle = match ipc_socket {
        Some(path) => Some(ipc::IpcServer::new(Arc::clone(&state)).bind(path).await?),
        None => None,
    };
    let session_idle_task = start::spawn_session_idle_reaper(Arc::clone(&state));
    let browser_liveness_task = start::spawn_browser_liveness_reaper(Arc::clone(&state));
    // Ensure WS/IPC accept loops have polled `shutdown.notified()` before any
    // caller can invoke `DaemonHandle::shutdown()` — `Notify::notify_waiters()`
    // drops wakeups when nothing is registered yet, which otherwise hangs
    // shutdown forever (hit by tests that connect/shutdown immediately).
    tokio::task::yield_now().await;
    Ok(DaemonHandle::new(
        state,
        ws_handle,
        ipc_handle,
        session_idle_task,
        browser_liveness_task,
    ))
}
