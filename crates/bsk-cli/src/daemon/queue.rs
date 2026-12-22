//! Per-session serial dispatch queue for `tool.*` RPCs (design §5,
//! plan M6.5).
//!
//! Every active session owns one [`SessionQueue`] backed by an
//! `mpsc::channel(QUEUE_CAPACITY)` and a worker task. The worker pulls
//! one job at a time, forwards it to the owning extension over WS,
//! awaits the response, and only then handles the next job. This keeps
//! the extension-side ref-store / debugger session from racing under
//! concurrent agent tool calls.
//!
//! Lifecycle:
//! * [`ToolQueueRegistry::spawn`] is called from `start_session`
//!   after the daemon and extension agree on a fresh session id.
//! * [`ToolQueueRegistry::remove`] is called from `stop_session` /
//!   `purge_browser` / `forget_session`. Dropping the sender closes
//!   the channel and the worker exits cleanly.
//! * Cancel is wired through
//!   [`super::inflight::ToolInflightRegistry::cancel_session`] (see
//!   the "Session-wide cancel and queued jobs" section below); the
//!   worker's pre-flight check in `forward_one` short-circuits any
//!   already-cancelled job without a WS round-trip.
//!
//! ## Session-wide cancel and queued jobs
//!
//! [`super::inflight::ToolInflightRegistry::cancel_session`] flips the
//! cancel flag on every inflight entry for a session in O(N). Queued
//! [`ToolJob`]s whose `inflight` entry is now cancelled remain in the
//! worker's mpsc channel until pulled, but the worker's pre-flight
//! check in `forward_one` short-circuits them with `UserAborted` (or
//! `Cancelled`, depending on the recorded `CancelReason`) without any
//! WS round-trip. Per-session [`QUEUE_CAPACITY`] is 64 so the worst-case
//! drain is microseconds — adding a registry-side drain method would
//! force reaching into the mpsc receiver from outside the worker,
//! which tokio mpsc does not support, so we deliberately skip it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bsk_protocol::tools::DebugActivity;
use bsk_protocol::{
    ErrorCode, Frame, Method, RequestFrame, ResponseBody, ResponseFrame, RpcError, RpcId,
    WsCorrelation,
};
use rand::Rng;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, warn};

use super::abort::AbortToken;
use super::browsers::BrowserRegistry;
use super::inflight::{PromoteOutcome, ToolInflightEntry};
use super::intent_wal::IntentTicket;
use super::sessions::{SessionId, SessionRegistry};
use super::tool_policy::{Outcome, execution_policy};

/// Bounded queue capacity per session. Picked per design §5 ("tokio
/// mpsc channel(64)"). A queue overflowing this many in-flight jobs
/// is treated as backpressure and surfaced to the caller via
/// [`DispatchError::QueueFull`].
pub const QUEUE_CAPACITY: usize = 64;

/// Default per-tool RPC timeout. Real callers should pass an
/// explicit value through [`ToolJob::timeout`]; this constant exists
/// so tests can default it.
pub const DEFAULT_TOOL_TIMEOUT: Duration = Duration::from_secs(30);

/// Once a forwarded request is cancelled, keep the session queue busy while
/// the extension finishes handler-side compensation. This is deliberately
/// bounded so a wedged extension cannot pin the session forever.
pub const CANCEL_CLEANUP_TIMEOUT: Duration = Duration::from_secs(2);

/// Job submitted into a session queue. Carries everything the worker
/// needs to forward one RPC and one oneshot to deliver the answer.
pub struct ToolJob {
    pub method: Method,
    pub params: Value,
    pub correlation: WsCorrelation,
    pub timeout: Duration,
    pub respond: oneshot::Sender<Result<Value, RpcError>>,
    /// Inflight handle pre-registered by the IPC handler before the
    /// job entered the queue (review C2). Holds the cancel token plus
    /// the queued/forwarded state machine; the worker checks it on
    /// pre-flight (so a cancel arriving while the job was still
    /// queued short-circuits without ever touching the extension)
    /// and observes `cancel.cancelled()` while awaiting the WS response.
    /// A forwarded cancel keeps the worker busy until the extension's
    /// final response arrives or the bounded cleanup timeout expires.
    ///
    /// `None` for daemon-internal callers that do not flow through an
    /// IPC request id (e.g. `session.stop`'s queued teardown call —
    /// those already carry their own bespoke retry / abort path).
    pub inflight: Option<Arc<ToolInflightEntry>>,
    /// Cancellation token for session-lifecycle work registered in the
    /// daemon-local abort registry. Unlike `inflight`, lifecycle callers
    /// forward their own WS cancel after the request has been queued.
    pub lifecycle_cancel: Option<AbortToken>,
    /// How long cancellation keeps the worker busy while the extension
    /// finishes compensation. Session teardown uses its full RPC budget
    /// so daemon state is reconciled even after the CLI exits.
    pub cancel_cleanup_timeout: Duration,
    /// Owning session — used by `ToolInflightRegistry::cancel_session`
    /// to drain queued jobs that have not yet been promoted to
    /// "forwarded". Worker callers also have access to it via the
    /// task argument; carrying it on the job lets the registry
    /// short-circuit queued jobs without needing a back-channel.
    pub session_id: SessionId,
    /// Optional Intent WAL ticket for mutating tools. Settled inside the worker
    /// (recording `SETTLED` or `UNKNOWN` and flushing to disk) *before*
    /// `clear_busy` releases the per-session slot.
    pub wal_ticket: Option<IntentTicket>,
}

/// Errors surfaced by [`ToolQueueRegistry::dispatch`].
#[derive(Debug, thiserror::Error)]
pub enum DispatchError {
    /// Session id does not have a queue (either never started or was
    /// stopped concurrently with this dispatch). `ended` carries the
    /// registry's tombstone for why the session stopped (idle timeout,
    /// Agent Window closed, browser disconnect), surfaced through
    /// [`RpcError.data.reason`]; `None` for ids without a recorded end.
    #[error("session not registered or already stopped")]
    SessionNotFound {
        ended: Option<super::sessions::SessionEnd>,
    },
    /// Session is draining for `session.stop`; new tool calls must not
    /// enter behind the queued stop request.
    #[error("session is stopping")]
    SessionStopping,
    /// Session already has an active tool RPC; callers must wait for it
    /// to finish (or cancel it) before submitting another command.
    #[error("session already has an unfinished command")]
    SessionBusy,
    /// Queue is at [`QUEUE_CAPACITY`] outstanding jobs.
    #[error("session queue is full")]
    QueueFull,
    /// Worker exited before responding (typically because the session
    /// was stopped mid-flight).
    #[error("session queue closed before response")]
    QueueClosed,
    /// Daemon-side timeout waiting for the worker to respond.
    #[error("dispatch timed out waiting for worker reply")]
    Timeout,
    /// Worker forwarded the request to the extension and got a
    /// structured error back (or synthesised one from a transport
    /// failure).
    #[error("rpc failed: {0:?}")]
    Rpc(RpcError),
}

impl DispatchError {
    pub(super) fn with_session_end_reason(self, entry: Option<&ToolInflightEntry>) -> Self {
        let terminal_reason = match entry.and_then(ToolInflightEntry::cancel_reason) {
            Some(super::inflight::CancelReason::UserMovedTab) => {
                bsk_protocol::RpcErrorReason::UserMovedTab.as_str()
            }
            Some(super::inflight::CancelReason::SessionEnded(reason))
                if reason != bsk_protocol::RpcErrorReason::BrowserDisconnected.as_str() =>
            {
                reason
            }
            _ => return self,
        };
        // Apply the terminal cause when returning to the caller, including when
        // the outer wait expires before the worker finishes cancellation cleanup.
        let mut error = self.into_rpc();
        let data = error.data.get_or_insert_with(|| serde_json::json!({}));
        if data.is_null() {
            *data = serde_json::json!({});
        } else if !data.is_object() {
            *data = serde_json::json!({ "details": data.take() });
        }
        data["reason"] = serde_json::json!(terminal_reason);
        Self::Rpc(error)
    }

    /// Convert this dispatch outcome into a structured [`RpcError`]
    /// suitable for sending back over the IPC line.
    pub fn into_rpc(self) -> RpcError {
        match self {
            DispatchError::SessionNotFound { ended } => {
                let data = ended.map(|end| {
                    serde_json::json!({
                        "reason": end.reason,
                        "ended_unix_ms": end.ended_unix_ms,
                    })
                });
                RpcError {
                    code: ErrorCode::NotFound,
                    message: "session not registered or already stopped".into(),
                    data,
                }
            }
            DispatchError::SessionStopping => RpcError {
                code: ErrorCode::Timeout,
                message: "session is stopping".into(),
                data: None,
            },
            DispatchError::SessionBusy => session_busy_rpc(),
            DispatchError::QueueFull => RpcError {
                code: ErrorCode::ProtocolError,
                message: "per-session queue overflow; retry shortly".into(),
                data: None,
            },
            DispatchError::QueueClosed => RpcError {
                code: ErrorCode::ProtocolError,
                message: "session queue closed mid-call".into(),
                data: None,
            },
            DispatchError::Timeout => RpcError {
                code: ErrorCode::Timeout,
                message: "tool dispatch timed out".into(),
                data: None,
            },
            DispatchError::Rpc(err) => err,
        }
    }
}

/// Per-session dispatch state shared between the registry and worker.
#[derive(Debug, Default)]
struct QueueState {
    busy: bool,
    active: Option<DebugActivity>,
}

fn session_busy_rpc() -> RpcError {
    RpcError {
        code: ErrorCode::Timeout,
        message: "session already has an unfinished command".into(),
        data: Some(
            serde_json::json!({ "reason": bsk_protocol::RpcErrorReason::SessionBusy.as_str() }),
        ),
    }
}

fn clear_busy(state: &Mutex<QueueState>) {
    let mut guard = state.lock().expect("queue state poisoned");
    guard.busy = false;
    guard.active = None;
}

/// RAII reservation of a session queue's single-flight `busy` slot.
/// Dropping an unconsumed slot clears `busy` (after dropping any attached
/// WAL ticket so an abandoned ticket records `UNKNOWN` before `busy` clears).
pub struct QueueSlot {
    session_id: SessionId,
    sender: mpsc::Sender<ToolJob>,
    state: Arc<Mutex<QueueState>>,
    wal_ticket: Option<IntentTicket>,
    armed: bool,
}

impl QueueSlot {
    pub fn attach_wal_ticket(&mut self, ticket: IntentTicket) {
        self.wal_ticket = Some(ticket);
    }

    pub fn take_wal_ticket(&mut self) -> Option<IntentTicket> {
        self.wal_ticket.take()
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for QueueSlot {
    fn drop(&mut self) {
        drop(self.wal_ticket.take());
        if self.armed {
            clear_busy(&self.state);
        }
    }
}

#[derive(Debug)]
struct QueueEntry {
    sender: mpsc::Sender<ToolJob>,
    accepting: bool,
    state: Arc<Mutex<QueueState>>,
}

/// Registry mapping `SessionId` → per-session queue + worker.
pub struct ToolQueueRegistry {
    queues: Mutex<HashMap<SessionId, QueueEntry>>,
    browsers: Arc<BrowserRegistry>,
    sessions: Arc<SessionRegistry>,
}

impl std::fmt::Debug for ToolQueueRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ToolQueueRegistry")
            .field("len", &self.len())
            .finish()
    }
}

impl ToolQueueRegistry {
    pub fn new(browsers: Arc<BrowserRegistry>, sessions: Arc<SessionRegistry>) -> Self {
        Self {
            queues: Mutex::new(HashMap::new()),
            browsers,
            sessions,
        }
    }

    pub fn len(&self) -> usize {
        self.queues
            .lock()
            .expect("tool queue registry poisoned")
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Whether `sid`'s queue is still accepting new tool dispatches.
    pub fn is_accepting(&self, sid: &SessionId) -> bool {
        let guard = self.queues.lock().expect("tool queue registry poisoned");
        guard.get(sid).is_some_and(|entry| entry.accepting)
    }

    /// The session-missing [`DispatchError`] for `sid`, enriched with
    /// the registry's tombstone when the id recently stopped with a
    /// known reason (issue #465: idle timeout / window close / browser
    /// disconnect). Without a tombstone this is the same generic
    /// not-found as before.
    fn session_missing(&self, sid: &SessionId) -> DispatchError {
        DispatchError::SessionNotFound {
            ended: self.sessions.end_info(sid),
        }
    }

    #[cfg(test)]
    fn force_busy_for_tests(&self, sid: &SessionId, busy: bool) {
        let guard = self.queues.lock().expect("tool queue registry poisoned");
        let entry = guard.get(sid).expect("queue must exist");
        entry.state.lock().expect("queue state poisoned").busy = busy;
    }

    /// Spawn the worker task for a session id. Idempotent: spawning the
    /// same id twice replaces the previous queue (the previous worker
    /// closes when its sender drops).
    pub fn spawn(&self, sid: SessionId) {
        let (tx, rx) = mpsc::channel::<ToolJob>(QUEUE_CAPACITY);
        let state = Arc::new(Mutex::new(QueueState::default()));
        let previous = self
            .queues
            .lock()
            .expect("tool queue registry poisoned")
            .insert(
                sid.clone(),
                QueueEntry {
                    sender: tx,
                    accepting: true,
                    state: Arc::clone(&state),
                },
            );
        if previous.is_some() {
            warn!(
                session = %sid,
                "tool queue respawned; previous worker will drain remaining jobs and exit"
            );
        }
        let browsers = Arc::clone(&self.browsers);
        let sessions = Arc::clone(&self.sessions);
        tokio::spawn(async move {
            run_worker(sid, rx, state, browsers, sessions).await;
        });
    }

    /// Spawn the worker task for `sid` only if `sid` is still live in
    /// [`SessionRegistry`], holding the queue map lock across the liveness check.
    ///
    /// Because `teardown_session` removes `sid` from `SessionRegistry` *before*
    /// calling `tool_queues.remove(sid)` (and never holds `SessionRegistry`'s
    /// lock while locking `queues`), any concurrent teardown either:
    /// 1. removes `sid` from `SessionRegistry` first -> this method sees
    ///    `!contains(sid)` and spawns nothing (preserving the `ended` tombstone),
    /// 2. or runs `tool_queues.remove(sid)` after this method releases `queues`
    ///    -> removes the just-inserted queue so the worker exits immediately.
    pub fn spawn_if_live(&self, sid: SessionId) -> bool {
        let (tx, rx) = mpsc::channel::<ToolJob>(QUEUE_CAPACITY);
        let state = Arc::new(Mutex::new(QueueState::default()));
        let previous = {
            let mut guard = self.queues.lock().expect("tool queue registry poisoned");
            if !self.sessions.contains(&sid) {
                return false;
            }
            guard.insert(
                sid.clone(),
                QueueEntry {
                    sender: tx,
                    accepting: true,
                    state: Arc::clone(&state),
                },
            )
        };
        if previous.is_some() {
            warn!(
                session = %sid,
                "tool queue respawned; previous worker will drain remaining jobs and exit"
            );
        }
        let browsers = Arc::clone(&self.browsers);
        let sessions = Arc::clone(&self.sessions);
        tokio::spawn(async move {
            run_worker(sid, rx, state, browsers, sessions).await;
        });
        true
    }

    /// Drop the sender for `sid`. The worker observes the closed
    /// channel and exits after finishing any job already taken from
    /// the queue. Returns `true` if a queue was actually removed.
    pub fn remove(&self, sid: &SessionId) -> bool {
        self.queues
            .lock()
            .expect("tool queue registry poisoned")
            .remove(sid)
            .is_some()
    }

    /// Re-open a queue that was marked closing by `session.stop` when
    /// the extension reports that teardown could not safely complete.
    pub fn reopen(&self, sid: &SessionId) -> bool {
        let mut guard = self.queues.lock().expect("tool queue registry poisoned");
        let Some(entry) = guard.get_mut(sid) else {
            return false;
        };
        entry.accepting = true;
        true
    }

    /// Submit a job into `sid`'s queue and await the worker's response.
    /// The wait is bounded by `job.timeout + 1s` so a worker stuck on
    /// `pending.register()` cannot pin the caller forever.
    pub async fn dispatch(
        &self,
        sid: &SessionId,
        method: Method,
        params: Value,
        timeout: Duration,
        inflight: Option<Arc<ToolInflightEntry>>,
    ) -> Result<Value, DispatchError> {
        self.dispatch_with_context(
            sid,
            method,
            params,
            WsCorrelation::default(),
            timeout,
            inflight,
        )
        .await
    }

    /// Reserve the session queue's single-flight `busy` slot before performing
    /// per-session preconditions such as Intent WAL gating and `DISPATCHED`
    /// persistence. Dropping the returned [`QueueSlot`] without handing it to
    /// [`Self::dispatch_reserved`] automatically clears `busy`.
    pub fn reserve_busy(
        &self,
        sid: &SessionId,
        method: &Method,
        inflight: Option<&ToolInflightEntry>,
    ) -> Result<QueueSlot, DispatchError> {
        let guard = self.queues.lock().expect("tool queue registry poisoned");
        let Some(entry) = guard.get(sid) else {
            return Err(self.session_missing(sid));
        };
        if !entry.accepting {
            return Err(DispatchError::SessionStopping);
        }
        let mut queue_state = entry.state.lock().expect("queue state poisoned");
        if queue_state.busy {
            return Err(DispatchError::SessionBusy);
        }
        queue_state.busy = true;
        queue_state.active = Some(DebugActivity {
            state: "running".into(),
            command_id: inflight.map(|entry| entry.cli_rpc_id.clone()),
            method: Some(method.wire_name().to_owned()),
            started_at: Some(epoch_ms()),
            elapsed_ms: Some(0),
            wait_complete: None,
            wait_timed_out: None,
        });
        Ok(QueueSlot {
            session_id: sid.clone(),
            sender: entry.sender.clone(),
            state: Arc::clone(&entry.state),
            wal_ticket: None,
            armed: true,
        })
    }

    pub async fn dispatch_with_context(
        &self,
        sid: &SessionId,
        method: Method,
        params: Value,
        correlation: WsCorrelation,
        timeout: Duration,
        inflight: Option<Arc<ToolInflightEntry>>,
    ) -> Result<Value, DispatchError> {
        let slot = self.reserve_busy(sid, &method, inflight.as_deref())?;
        self.dispatch_reserved(slot, method, params, correlation, timeout, inflight)
            .await
    }

    pub async fn dispatch_reserved(
        &self,
        slot: QueueSlot,
        method: Method,
        params: Value,
        correlation: WsCorrelation,
        timeout: Duration,
        inflight: Option<Arc<ToolInflightEntry>>,
    ) -> Result<Value, DispatchError> {
        let sid = slot.session_id.clone();
        self.sessions.touch(&sid);
        let outcome = dispatch_with_sender(
            slot,
            method,
            params,
            correlation,
            timeout,
            false,
            inflight.clone(),
            None,
            CANCEL_CLEANUP_TIMEOUT,
        )
        .await;
        // A long-running request may outlive the idle threshold. Touching
        // after completion prevents the reaper from immediately closing it;
        // while it is running, session.stop observes SessionBusy and retries
        // on a later sweep rather than interrupting the tool.
        self.sessions.touch(&sid);
        outcome.map_err(|error| error.with_session_end_reason(inflight.as_deref()))
    }

    /// Run an in-process daemon handler under the session's exclusive serial lock
    /// (same `accepting` / `busy` / `active` / cancel semantics as [`Self::dispatch_with_context`])
    /// so daemon-executed tools like Firefox BiDi screencast start cannot overlap
    /// with queued extension tools (`click`, `fill`, etc.).
    pub async fn run_exclusive<T, F, Fut>(
        &self,
        sid: &SessionId,
        method: &Method,
        inflight: Option<Arc<ToolInflightEntry>>,
        work: F,
    ) -> Result<T, DispatchError>
    where
        F: FnOnce() -> Fut,
        Fut: std::future::Future<Output = Result<T, RpcError>>,
    {
        if let Some(ref entry) = inflight
            && entry.is_cancelled()
        {
            return Err(DispatchError::Rpc(
                entry.cancel_error("tool cancelled before dispatch"),
            ));
        }
        let state = {
            let guard = self.queues.lock().expect("tool queue registry poisoned");
            let Some(entry) = guard.get(sid) else {
                return Err(self.session_missing(sid));
            };
            if !entry.accepting {
                return Err(DispatchError::SessionStopping);
            }
            let mut queue_state = entry.state.lock().expect("queue state poisoned");
            if queue_state.busy {
                return Err(DispatchError::SessionBusy);
            }
            queue_state.busy = true;
            queue_state.active = Some(DebugActivity {
                state: "running".into(),
                command_id: inflight.as_ref().map(|entry| entry.cli_rpc_id.clone()),
                method: Some(method.wire_name().to_owned()),
                started_at: Some(epoch_ms()),
                elapsed_ms: Some(0),
                wait_complete: None,
                wait_timed_out: None,
            });
            Arc::clone(&entry.state)
        };
        struct BusyResetGuard(Arc<Mutex<QueueState>>);
        impl Drop for BusyResetGuard {
            fn drop(&mut self) {
                let mut qs = self.0.lock().unwrap_or_else(|e| e.into_inner());
                qs.busy = false;
                qs.active = None;
            }
        }
        let _busy_guard = BusyResetGuard(state);
        let _activity_lease = self.sessions.begin_activity(sid);
        self.sessions.touch(sid);
        let result = if let Some(ref entry) = inflight {
            let cancel_tok = entry.cancel_token();
            tokio::select! {
                res = work() => res.map_err(|err| DispatchError::Rpc(err).with_session_end_reason(Some(entry.as_ref()))),
                _ = cancel_tok.cancelled() => Err(DispatchError::Rpc(entry.cancel_error("tool cancelled while running"))),
            }
        } else {
            work().await.map_err(DispatchError::Rpc)
        };
        self.sessions.touch(sid);
        result
    }

    pub fn activity(&self, sid: &SessionId) -> Result<DebugActivity, DispatchError> {
        let queues = self.queues.lock().expect("tool queue registry poisoned");
        let entry = queues.get(sid).ok_or_else(|| self.session_missing(sid))?;
        let state = entry.state.lock().expect("queue state poisoned");
        let mut activity = state.active.clone().unwrap_or(DebugActivity {
            state: if state.busy { "running" } else { "idle" }.into(),
            command_id: None,
            method: None,
            started_at: None,
            elapsed_ms: None,
            wait_complete: None,
            wait_timed_out: None,
        });
        if !entry.accepting {
            activity.state = "stopping".into();
        }
        activity.elapsed_ms = activity
            .started_at
            .map(|start| epoch_ms().saturating_sub(start));
        Ok(activity)
    }

    pub async fn wait_idle(
        &self,
        sid: &SessionId,
        command_id: Option<&str>,
        milliseconds: u32,
        cancel: AbortToken,
    ) -> Result<DebugActivity, DispatchError> {
        let _activity_lease = self.sessions.begin_activity(sid);
        let deadline = tokio::time::Instant::now() + Duration::from_millis(milliseconds.into());
        loop {
            let mut activity = self.activity(sid)?;
            let settled = activity.state == "idle"
                || command_id.is_some_and(|id| activity.command_id.as_deref() != Some(id));
            let expired = tokio::time::Instant::now() >= deadline;
            if settled || expired {
                activity.wait_complete = Some(settled);
                activity.wait_timed_out = Some(!settled);
                return Ok(activity);
            }
            tokio::select! {
                _ = cancel.cancelled() => return Err(DispatchError::Rpc(RpcError { code: ErrorCode::Cancelled, message: "execution wait cancelled; original command unchanged".into(), data: None })),
                _ = tokio::time::sleep_until((tokio::time::Instant::now() + Duration::from_millis(100)).min(deadline)) => {},
            }
        }
    }

    /// Forward a tool RPC to the extension without taking the
    /// per-session busy lock. Used by `tool.record_stop` so a second
    /// CLI can finish an in-flight `tool.record_await` (extension
    /// dispatch already runs concurrent `void dispatch(msg)` handlers).
    pub async fn dispatch_unlocked(
        &self,
        sid: &SessionId,
        method: Method,
        params: Value,
        timeout: Duration,
        inflight: Option<Arc<ToolInflightEntry>>,
    ) -> Result<Value, DispatchError> {
        self.dispatch_unlocked_with_context(
            sid,
            method,
            params,
            WsCorrelation::default(),
            timeout,
            inflight,
        )
        .await
    }

    pub async fn dispatch_unlocked_with_context(
        &self,
        sid: &SessionId,
        method: Method,
        params: Value,
        correlation: WsCorrelation,
        timeout: Duration,
        inflight: Option<Arc<ToolInflightEntry>>,
    ) -> Result<Value, DispatchError> {
        {
            let guard = self.queues.lock().expect("tool queue registry poisoned");
            let Some(entry) = guard.get(sid) else {
                return Err(self.session_missing(sid));
            };
            if !entry.accepting {
                return Err(DispatchError::SessionStopping);
            }
        }
        let _activity_lease = self.sessions.begin_activity(sid);
        let (respond_tx, _respond_rx) = oneshot::channel();
        let job = ToolJob {
            method,
            params,
            correlation,
            timeout,
            respond: respond_tx,
            inflight,
            lifecycle_cancel: None,
            cancel_cleanup_timeout: CANCEL_CLEANUP_TIMEOUT,
            session_id: sid.clone(),
            wal_ticket: None,
        };
        forward_one(sid, &self.browsers, &self.sessions, &job)
            .await
            .map_err(|error| {
                DispatchError::Rpc(error).with_session_end_reason(job.inflight.as_deref())
            })
    }

    /// Stop accepting new jobs for `sid`, enqueue one final control RPC,
    /// and wait for it behind any already-queued tools. Used by
    /// `session.stop` so extension teardown cannot race an in-flight
    /// `snapshot` / `get_html` call for the same session.
    pub async fn dispatch_after_closing(
        &self,
        sid: &SessionId,
        method: Method,
        params: Value,
        timeout: Duration,
        cancel: Option<AbortToken>,
    ) -> Result<Value, DispatchError> {
        let slot = {
            let mut guard = self.queues.lock().expect("tool queue registry poisoned");
            let Some(entry) = guard.get_mut(sid) else {
                return Err(self.session_missing(sid));
            };
            if !entry.accepting {
                return Err(DispatchError::SessionStopping);
            }
            let mut queue_state = entry.state.lock().expect("queue state poisoned");
            if queue_state.busy {
                return Err(DispatchError::SessionBusy);
            }
            queue_state.busy = true;
            entry.accepting = false;
            QueueSlot {
                session_id: sid.clone(),
                sender: entry.sender.clone(),
                state: Arc::clone(&entry.state),
                wal_ticket: None,
                armed: true,
            }
        };
        dispatch_with_sender(
            slot,
            method,
            params,
            WsCorrelation::default(),
            timeout,
            true,
            None,
            cancel,
            timeout,
        )
        .await
    }
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_with_sender(
    mut slot: QueueSlot,
    method: Method,
    params: Value,
    correlation: WsCorrelation,
    timeout: Duration,
    wait_for_capacity: bool,
    inflight: Option<Arc<ToolInflightEntry>>,
    lifecycle_cancel: Option<AbortToken>,
    cancel_cleanup_timeout: Duration,
) -> Result<Value, DispatchError> {
    let deadline_cleanup = waits_for_deadline_cleanup(&method, &params);
    let (respond_tx, respond_rx) = oneshot::channel();
    let wal_ticket = slot.wal_ticket.take();
    let job = ToolJob {
        method,
        params,
        correlation,
        timeout,
        respond: respond_tx,
        inflight,
        lifecycle_cancel,
        cancel_cleanup_timeout,
        session_id: slot.session_id.clone(),
        wal_ticket,
    };
    let lifecycle_cancellable = job.lifecycle_cancel.is_some();
    let inflight_cancellable = job.inflight.is_some();
    let dialog_changes = job
        .inflight
        .as_ref()
        .map(|entry| entry.dialog_pending.subscribe());
    if wait_for_capacity {
        let waited = tokio::time::timeout(
            timeout.saturating_add(Duration::from_secs(1)),
            slot.sender.send(job),
        )
        .await;
        match waited {
            Ok(Ok(())) => slot.disarm(),
            Ok(Err(send_err)) => {
                let mut unsent = send_err.0;
                if let Some(ticket) = unsent.wal_ticket.take() {
                    ticket
                        .finish_dispatch_error_async(&unsent.method, &DispatchError::QueueClosed)
                        .await;
                }
                return Err(DispatchError::QueueClosed);
            }
            Err(_) => {
                return Err(DispatchError::Timeout);
            }
        }
    } else if let Err(send_err) = slot.sender.try_send(job) {
        let (err, mut unsent) = match send_err {
            mpsc::error::TrySendError::Full(job) => (DispatchError::QueueFull, job),
            mpsc::error::TrySendError::Closed(job) => (DispatchError::QueueClosed, job),
        };
        if let Some(ticket) = unsent.wal_ticket.take() {
            ticket
                .finish_dispatch_error_async(&unsent.method, &err)
                .await;
        }
        return Err(err);
    } else {
        slot.disarm();
    }
    // Lifecycle teardown, page actions, effect-aware transfers, AND any
    // cancellable inflight tool keep the worker busy for bounded compensation
    // (`cancel_cleanup_timeout`) after cancellation or deadline. Keep the outer
    // waiter alive for the same grace period so cancelling a non-`cancel_at_deadline`
    // tool near its deadline cannot return a premature `Timeout` while the worker
    // is still cleaning up (leaving `busy == true`).
    let response_grace = if lifecycle_cancellable || deadline_cleanup || inflight_cancellable {
        cancel_cleanup_timeout
    } else {
        Duration::ZERO
    };
    let mut outer_permit = None;
    let deadline = dialog_deadline(
        timeout
            .saturating_add(response_grace)
            .saturating_add(Duration::from_secs(1)),
        dialog_changes,
        &mut outer_permit,
    );
    tokio::pin!(deadline);
    let waited = tokio::select! {
        value = respond_rx => Ok(value),
        _ = &mut deadline => Err(()),
    };
    match waited {
        Ok(Ok(Ok(v))) => Ok(v),
        Ok(Ok(Err(rpc))) => Err(DispatchError::Rpc(rpc)),
        Ok(Err(_)) => Err(DispatchError::QueueClosed),
        Err(_) => Err(DispatchError::Timeout),
    }
}

async fn run_worker(
    sid: SessionId,
    mut rx: mpsc::Receiver<ToolJob>,
    state: Arc<Mutex<QueueState>>,
    browsers: Arc<BrowserRegistry>,
    sessions: Arc<SessionRegistry>,
) {
    debug!(session = %sid, "tool queue worker started");
    while let Some(mut job) = rx.recv().await {
        let result = forward_one(&sid, &browsers, &sessions, &job).await;
        // Settle the Intent WAL ticket (including disk flush) BEFORE clearing
        // `busy` so neither `bsk debug wait` nor a concurrent mutating RPC can
        // observe an idle queue before `UNKNOWN` is committed.
        let wal_undelivered_ok = job
            .wal_ticket
            .as_ref()
            .filter(|_| result.is_ok())
            .map(|ticket| (ticket.wal(), ticket.operation_id().to_owned()));
        if let Some(ticket) = job.wal_ticket.take() {
            if job.respond.is_closed() {
                // Caller already timed out or disconnected without seeing the reply.
                // Preserve deterministic non-dispatched errors, but treat an
                // unobserved `Ok` conservatively as `UNKNOWN`.
                match &result {
                    Err(_) => {
                        ticket.finish_rpc_result_async(&job.method, &result).await;
                    }
                    Ok(_) => {
                        ticket
                            .finish_dispatch_error_async(&job.method, &DispatchError::Timeout)
                            .await;
                    }
                }
            } else {
                ticket.finish_rpc_result_async(&job.method, &result).await;
            }
        }
        // Deliver the reply and clear `busy` under `state`'s lock so:
        // 1. A caller waking from `respond` cannot observe a spurious `SessionBusy`
        //    on its very next command.
        // 2. If the caller's deadline expired *during* the WAL flush (`send` fails
        //    for an `Ok` result), `busy` remains held until we promote the
        //    undelivered `Ok` entry to `UNKNOWN` and flush it.
        let promote_undelivered_ok = {
            let mut guard = state.lock().expect("queue state poisoned");
            match job.respond.send(result) {
                Ok(()) => {
                    guard.busy = false;
                    guard.active = None;
                    None
                }
                Err(unsent) if unsent.is_ok() && wal_undelivered_ok.is_some() => wal_undelivered_ok,
                Err(_) => {
                    guard.busy = false;
                    guard.active = None;
                    None
                }
            }
        };
        if let Some((wal, op_id)) = promote_undelivered_ok {
            wal.mark_undelivered_ok_unknown_async(&op_id).await;
            clear_busy(&state);
        }
    }
    debug!(session = %sid, "tool queue worker exiting");
}

const MIN_HEAVY_DISPATCH_BUDGET: Duration = Duration::from_millis(50);

/// Forward a single [`ToolJob`] over WS to the extension that owns the
/// session and decode the structured response.
async fn forward_one(
    sid: &SessionId,
    browsers: &Arc<BrowserRegistry>,
    sessions: &Arc<SessionRegistry>,
    job: &ToolJob,
) -> Result<Value, RpcError> {
    // Pre-flight: a cancel that landed while this job was still in
    // the per-session channel must short-circuit before any session
    // / browser resolution work, and before any WS frame leaves the
    // daemon (review C2). We keep the `tokio::select!` later so
    // cancels arriving mid-WS-hop also unblock the worker.
    if job
        .inflight
        .as_ref()
        .is_some_and(|entry| entry.is_cancelled())
        || job
            .lifecycle_cancel
            .as_ref()
            .is_some_and(AbortToken::is_cancelled)
    {
        return Err(tag_not_dispatched(cancelled_error(
            job.inflight.as_deref(),
            "tool dispatch cancelled before forwarding",
        )));
    }
    let Some(session) = sessions.get(sid) else {
        return Err(tag_not_dispatched(RpcError {
            code: ErrorCode::NotFound,
            message: format!("session {sid} no longer exists"),
            data: None,
        }));
    };
    let Some(client) = browsers.get(&session.browser_id) else {
        return Err(tag_not_dispatched(RpcError {
            code: ErrorCode::NotFound,
            message: "owning browser is no longer connected".into(),
            data: None,
        }));
    };
    // The browser is registered but has stopped answering; a call would
    // only hang until its own deadline. Nothing has been sent yet, so this
    // is the one place where "not executed" is certain.
    if client.is_unresponsive() {
        return Err(tag_not_dispatched(
            super::browsers::extension_unresponsive_error(),
        ));
    }
    let (heavy_permit, wait_elapsed) = if is_heavy_browser_rpc(&job.method, &job.params) {
        let pre_cancel = job
            .inflight
            .as_ref()
            .map(|entry| entry.cancel_token())
            .or_else(|| job.lifecycle_cancel.clone());
        if pre_cancel.as_ref().is_some_and(AbortToken::is_cancelled) {
            return Err(tag_not_dispatched(cancelled_error(
                job.inflight.as_deref(),
                "tool dispatch cancelled before acquiring browser concurrency slot",
            )));
        }
        if let Ok(permit) = Arc::clone(&client.heavy_permits).try_acquire_owned() {
            (Some(permit), Duration::ZERO)
        } else {
            let wait_start = tokio::time::Instant::now();
            let browser_closed = client.closed_token();
            let sleep = tokio::time::sleep(job.timeout);
            tokio::pin!(sleep);
            let acquire = Arc::clone(&client.heavy_permits).acquire_owned();
            tokio::pin!(acquire);
            let permit = tokio::select! {
                biased;
                _ = async {
                    match pre_cancel.as_ref() {
                        Some(tok) => tok.cancelled().await,
                        None => std::future::pending::<()>().await,
                    }
                } => {
                    return Err(tag_not_dispatched(cancelled_error(
                        job.inflight.as_deref(),
                        "tool dispatch cancelled while waiting for browser concurrency slot",
                    )));
                }
                _ = browser_closed.cancelled() => {
                    return Err(tag_not_dispatched(RpcError {
                        code: ErrorCode::NotFound,
                        message: "owning browser is no longer connected".into(),
                        data: None,
                    }));
                }
                res = &mut acquire => match res {
                    Ok(permit) => permit,
                    Err(_) => {
                        return Err(tag_not_dispatched(RpcError {
                            code: ErrorCode::NotFound,
                            message: "owning browser is no longer connected".into(),
                            data: None,
                        }));
                    }
                },
                _ = &mut sleep => {
                    return Err(tag_not_dispatched(RpcError {
                        code: ErrorCode::Timeout,
                        message: format!(
                            "timed out waiting for browser concurrency slot after {}ms",
                            job.timeout.as_millis()
                        ),
                        data: None,
                    }));
                }
            };
            if pre_cancel.as_ref().is_some_and(AbortToken::is_cancelled) {
                return Err(tag_not_dispatched(cancelled_error(
                    job.inflight.as_deref(),
                    "tool dispatch cancelled while waiting for browser concurrency slot",
                )));
            }
            if client.is_unresponsive() {
                return Err(tag_not_dispatched(
                    super::browsers::extension_unresponsive_error(),
                ));
            }
            (Some(permit), wait_start.elapsed())
        }
    } else {
        (None, Duration::ZERO)
    };
    let policy = execution_policy(&job.method, &job.params);
    let required_reserve = if policy.response_grace {
        super::tool_pipeline::EXTENSION_RESPONSE_GRACE.saturating_add(MIN_HEAVY_DISPATCH_BUDGET)
    } else {
        MIN_HEAVY_DISPATCH_BUDGET
    };
    let (effective_timeout, forwarded_params) = if heavy_permit.is_some()
        && wait_elapsed > Duration::ZERO
    {
        if job.timeout <= wait_elapsed.saturating_add(required_reserve) {
            return Err(tag_not_dispatched(RpcError {
                code: ErrorCode::Timeout,
                message: format!(
                    "timed out waiting for browser concurrency slot after {}ms",
                    wait_elapsed.as_millis()
                ),
                data: None,
            }));
        }
        let remaining = job.timeout.saturating_sub(wait_elapsed);
        let mut params = job.params.clone();
        if let Some(obj) = params.as_object_mut() {
            if policy.response_grace {
                let adjusted_ms = remaining
                    .saturating_sub(super::tool_pipeline::EXTENSION_RESPONSE_GRACE)
                    .as_millis()
                    .clamp(1, u128::from(u64::MAX)) as u64;
                obj.insert("timeout_ms".into(), serde_json::json!(adjusted_ms));
            } else if obj.get("timeout_ms").and_then(Value::as_u64).is_some() {
                let adjusted_ms = remaining.as_millis().clamp(1, u128::from(u64::MAX)) as u64;
                obj.insert("timeout_ms".into(), serde_json::json!(adjusted_ms));
            }
        }
        (remaining, params)
    } else {
        (job.timeout, job.params.clone())
    };
    let rpc_id = next_rpc_id("tool");
    let request = RequestFrame::for_extension_ws(
        rpc_id.clone(),
        job.method.clone(),
        forwarded_params,
        &job.correlation,
    );
    // Promote the inflight entry to "forwarded" AND hand the WS request
    // frame to the socket inside the same critical section (review round 2
    // C1). The closure runs while the entry's inner lock is held, so a
    // concurrent `cancel` either:
    //   * acquires the lock first → `cancelled` is set → the closure
    //     never runs → no WS frame escapes the daemon;
    //   * acquires the lock AFTER this dispatch → snapshot is
    //     Some/Some → the cancel caller forwards a WS cancel frame,
    //     which is enqueued strictly behind the request we just
    //     pushed, preserving the "request-before-cancel" wire order.
    // `BrowserClient::dispatch` closes the second half of the same
    // question: it registers the waiter and pushes the frame under the
    // socket's pending lock, so a reconnect cannot land between them.
    let mut dispatched = None;
    let cancel_token = match job.inflight.as_ref() {
        Some(entry) => {
            let outcome =
                entry.promote_to_forwarded_with(session.browser_id.clone(), rpc_id.clone(), || {
                    let result = client.dispatch(request);
                    let sent = result.is_ok();
                    dispatched = Some(result);
                    sent
                });
            match outcome {
                PromoteOutcome::Promoted => Some(entry.cancel_token()),
                PromoteOutcome::Cancelled => {
                    return Err(tag_not_dispatched(cancelled_error(
                        Some(entry),
                        "tool dispatch cancelled before forwarding",
                    )));
                }
                PromoteOutcome::SendFailed => return Err(not_dispatched_error(dispatched)),
            }
        }
        None => {
            // Daemon-internal callers do not carry a tool-inflight entry.
            // Session lifecycle jobs instead use the abort-registry token
            // below; other internal callers keep the plain send path.
            if job
                .lifecycle_cancel
                .as_ref()
                .is_some_and(AbortToken::is_cancelled)
            {
                return Err(tag_not_dispatched(cancelled_error(
                    None,
                    "session lifecycle cancelled before forwarding",
                )));
            }
            dispatched = Some(client.dispatch(request));
            if dispatched.as_ref().is_some_and(Result::is_err) {
                return Err(not_dispatched_error(dispatched));
            }
            job.lifecycle_cancel.clone()
        }
    };
    let waiter = match dispatched {
        Some(Ok(waiter)) => waiter,
        other => return Err(not_dispatched_error(other)),
    };
    let forward_lifecycle_cancel = || {
        if job.lifecycle_cancel.is_none() {
            return;
        }
        let cancel = Frame::Request(RequestFrame {
            id: format!("cancel-{rpc_id}"),
            method: Method::Cancel,
            params: Some(serde_json::json!({ "rpc_id": rpc_id })),
            audit_id: None,
            operation_id: None,
        });
        if let Err(err) = client.sink.send(cancel) {
            warn!(%rpc_id, ?err, "failed to forward session lifecycle cancel");
        }
    };
    let on_abort: Option<&(dyn Fn() + Sync)> = job
        .lifecycle_cancel
        .as_ref()
        .map(|_| &forward_lifecycle_cancel as &(dyn Fn() + Sync));
    let send_deadline_cancel = || {
        client
            .sink
            .send(Frame::Request(RequestFrame {
                id: format!("deadline-cancel-{rpc_id}"),
                method: Method::Cancel,
                params: Some(serde_json::json!({ "rpc_id": rpc_id })),
                audit_id: None,
                operation_id: None,
            }))
            .is_ok()
    };
    let deadline_cancel: Option<&(dyn Fn() -> bool + Sync)> =
        waits_for_deadline_cleanup(&job.method, &job.params).then_some(&send_deadline_cancel);
    let waited = await_with_dialog_cancel(
        effective_timeout,
        job.cancel_cleanup_timeout,
        waiter,
        cancel_token.as_ref(),
        on_abort,
        deadline_cancel,
        job.inflight
            .as_ref()
            .map(|entry| entry.dialog_pending.subscribe()),
        heavy_permit,
    )
    .await;
    // Record what this call implies about the control plane before shaping
    // its error. Health and business errors are decided separately: the
    // mark is diagnostic, every arm below keeps its own contract.
    let silent = matches!(
        waited,
        WaitOutcome::Timeout | WaitOutcome::CleanupTimeout | WaitOutcome::TimeoutCleanupFailed
    ) && client.note_unresponsive_if_silent();
    let response = match with_link_contract(&job.method, &job.params, waited) {
        WaitOutcome::Response(resp) => resp,
        WaitOutcome::CancelledAfterResponse(resp) => match policy.outcome {
            Outcome::SessionStop | Outcome::TabBorrow
                if matches!(resp.body, ResponseBody::Ok(_)) =>
            {
                // The extension completed teardown or committed the borrow
                // before cancellation. Preserve its confirmed result.
                resp
            }
            Outcome::EffectAwareInput | Outcome::EffectAwarePage => {
                if let ResponseBody::Err(err) = &resp.body
                    && !matches!(err.code, ErrorCode::Cancelled | ErrorCode::UserAborted)
                {
                    return Err(err.clone());
                }
                let mut error = cancelled_error(
                    job.inflight.as_deref(),
                    "tool dispatch cancelled after extension cleanup",
                );
                error.data = Some(input_effect_data(
                    &job.method,
                    policy.outcome,
                    Some(&resp.body),
                    "execution",
                ));
                return Err(error);
            }
            Outcome::FileTransfer => {
                // File transfer commits are irreversible. A late cancel cannot
                // overwrite a confirmed success, and an unknown transfer effect
                // must remain explicit so callers do not retry or release upload
                // staging as though nothing happened.
                match &resp.body {
                    ResponseBody::Ok(_) => resp,
                    ResponseBody::Err(err)
                        if transfer_effect(err) == Some("unknown")
                            || transfer_effect(err) == Some("committed") =>
                    {
                        return Err(err.clone());
                    }
                    ResponseBody::Err(err)
                        if !matches!(err.code, ErrorCode::Cancelled | ErrorCode::UserAborted) =>
                    {
                        return Err(err.clone());
                    }
                    ResponseBody::Err(err) => {
                        let mut cancelled = cancelled_error(
                            job.inflight.as_deref(),
                            "tool dispatch cancelled after extension cleanup",
                        );
                        let terminal_reason = cancelled
                            .data
                            .as_ref()
                            .and_then(|d| d.get("reason"))
                            .and_then(Value::as_str)
                            .map(str::to_owned);
                        let mut data = if transfer_effect(err) == Some("none") {
                            err.data
                                .clone()
                                .filter(Value::is_object)
                                .unwrap_or_else(|| serde_json::json!({ "effect_state": "none" }))
                        } else {
                            let mut data = err
                                .data
                                .clone()
                                .filter(Value::is_object)
                                .unwrap_or_else(|| serde_json::json!({}));
                            data["reason"] = serde_json::json!("transfer_outcome_unknown");
                            data["effect_state"] = serde_json::json!("unknown");
                            if data.get("phase").is_none() {
                                data["phase"] = serde_json::json!("execution");
                            }
                            data
                        };
                        if let Some(reason) = terminal_reason {
                            data["reason"] = serde_json::json!(reason);
                        }
                        cancelled.data = Some(data);
                        return Err(cancelled);
                    }
                }
            }
            Outcome::Ordinary
            | Outcome::SessionStop
            | Outcome::TabBorrow
            | Outcome::RequestHelp
            | Outcome::FullPageCapture => {
                // For ordinary tools cancellation keeps the existing verdict,
                // while non-cancel errors still expose compensation failures.
                if let ResponseBody::Err(err) = resp.body
                    && !matches!(err.code, ErrorCode::Cancelled | ErrorCode::UserAborted)
                {
                    return Err(err);
                }
                return Err(cancelled_error(
                    job.inflight.as_deref(),
                    "tool dispatch cancelled after extension cleanup",
                ));
            }
        },
        WaitOutcome::TimedOutAfterResponse(resp) => match (policy.outcome, resp.body) {
            (Outcome::EffectAwareInput | Outcome::EffectAwarePage, body) => {
                if let ResponseBody::Err(err) = &body
                    && !matches!(err.code, ErrorCode::Cancelled | ErrorCode::UserAborted)
                {
                    return Err(err.clone());
                }
                return Err(RpcError {
                    code: ErrorCode::Timeout,
                    message: format!("tool RPC timed out after {:?}", job.timeout),
                    data: Some(input_effect_data(
                        &job.method,
                        policy.outcome,
                        Some(&body),
                        "execution",
                    )),
                });
            }
            (
                Outcome::SessionStop
                | Outcome::TabBorrow
                | Outcome::RequestHelp
                | Outcome::FileTransfer,
                ResponseBody::Ok(value),
            ) => {
                // Preserve a completed operation or a settled human-help
                // outcome received during deadline cleanup.
                return Ok(value);
            }
            (
                Outcome::Ordinary
                | Outcome::SessionStop
                | Outcome::TabBorrow
                | Outcome::RequestHelp
                | Outcome::FullPageCapture
                | Outcome::FileTransfer,
                ResponseBody::Err(err),
            ) if !matches!(err.code, ErrorCode::Cancelled | ErrorCode::UserAborted) => {
                return Err(err);
            }
            (Outcome::FileTransfer, ResponseBody::Err(err)) => {
                return Err(timed_out_transfer_error(&err));
            }
            (Outcome::TabBorrow | Outcome::RequestHelp, _) => {
                return Err(RpcError {
                    code: ErrorCode::Timeout,
                    message: "The human interaction deadline expired; the extension cancelled the request".into(),
                    data: Some(serde_json::json!({ "reason": "confirmation_timeout" })),
                });
            }
            (Outcome::Ordinary | Outcome::SessionStop | Outcome::FullPageCapture, _) => {
                return Err(RpcError {
                    code: ErrorCode::Timeout,
                    message: format!("tool RPC timed out after {:?}", job.timeout),
                    data: None,
                });
            }
        },
        WaitOutcome::CleanupTimeout => {
            client.pending.lock().unwrap().cancel(&rpc_id);
            match policy.outcome {
                Outcome::TabBorrow => return Err(unknown_borrow_error(ErrorCode::Timeout)),
                Outcome::FileTransfer => {
                    return Err(unknown_transfer_error(
                        ErrorCode::Timeout,
                        "cancelled file transfer did not confirm its outcome before cleanup timed out",
                        "cleanup",
                        true,
                    ));
                }
                Outcome::EffectAwareInput | Outcome::EffectAwarePage => {
                    return Err(RpcError {
                        code: ErrorCode::Timeout,
                        message: format!(
                            "cancelled tool did not finish cleanup within {:?}",
                            job.cancel_cleanup_timeout
                        ),
                        data: Some(input_effect_data(
                            &job.method,
                            policy.outcome,
                            None,
                            "cleanup",
                        )),
                    });
                }
                Outcome::Ordinary
                | Outcome::SessionStop
                | Outcome::RequestHelp
                | Outcome::FullPageCapture => {
                    return Err(RpcError {
                        code: ErrorCode::Timeout,
                        message: format!(
                            "cancelled tool did not finish cleanup within {:?}",
                            job.cancel_cleanup_timeout
                        ),
                        data: Some(serde_json::json!({ "reason": "cancel_cleanup_timeout" })),
                    });
                }
            }
        }
        WaitOutcome::TimeoutCleanupFailed => {
            client.pending.lock().unwrap().cancel(&rpc_id);
            match policy.outcome {
                Outcome::TabBorrow => return Err(unknown_borrow_error(ErrorCode::Timeout)),
                Outcome::RequestHelp => {
                    return Err(RpcError {
                        code: ErrorCode::Timeout,
                        message: "request-help timed out and cleanup could not be confirmed".into(),
                        data: Some(serde_json::json!({ "reason": "confirmation_timeout" })),
                    });
                }
                Outcome::EffectAwarePage => {
                    return Err(RpcError {
                        code: ErrorCode::Timeout,
                        message: "page operation timed out and extension cleanup could not be confirmed; page effects may have occurred".into(),
                        data: Some(input_effect_data(
                            &job.method,
                            policy.outcome,
                            None,
                            "cleanup",
                        )),
                    });
                }
                Outcome::EffectAwareInput => {
                    return Err(RpcError {
                        code: ErrorCode::Timeout,
                        message: "input timed out and extension cleanup could not be confirmed"
                            .into(),
                        data: Some(input_effect_data(
                            &job.method,
                            policy.outcome,
                            None,
                            "cleanup",
                        )),
                    });
                }
                Outcome::FullPageCapture => {
                    return Err(RpcError {
                        code: ErrorCode::Timeout,
                        message:
                            "full-page screenshot timed out and extension cleanup could not be confirmed"
                                .into(),
                        data: Some(serde_json::json!({ "reason": "cancel_cleanup_timeout" })),
                    });
                }
                Outcome::FileTransfer => {
                    return Err(unknown_transfer_error(
                        ErrorCode::Timeout,
                        "file transfer timed out and cleanup could not be confirmed",
                        "cleanup",
                        true,
                    ));
                }
                Outcome::Ordinary | Outcome::SessionStop => {
                    return Err(RpcError {
                        code: ErrorCode::Timeout,
                        message: format!(
                            "tool RPC timed out after {:?} and extension cleanup could not be confirmed",
                            job.timeout
                        ),
                        data: Some(serde_json::json!({ "reason": "cancel_cleanup_timeout" })),
                    });
                }
            }
        }
        WaitOutcome::WaiterClosed => {
            client.pending.lock().unwrap().cancel(&rpc_id);
            match policy.outcome {
                Outcome::TabBorrow => return Err(unknown_borrow_error(ErrorCode::ProtocolError)),
                Outcome::FileTransfer => {
                    return Err(unknown_transfer_error(
                        ErrorCode::ProtocolError,
                        "file transfer transport closed after dispatch; outcome is unknown",
                        "transport",
                        false,
                    ));
                }
                Outcome::EffectAwareInput | Outcome::EffectAwarePage => {
                    return Err(RpcError {
                        code: ErrorCode::ProtocolError,
                        message: "extension disconnected after dispatch; input outcome is unknown"
                            .into(),
                        data: Some(input_link_data(
                            &job.method,
                            policy.outcome,
                            bsk_protocol::RpcErrorReason::ExtensionDisconnected,
                        )),
                    });
                }
                Outcome::Ordinary
                | Outcome::SessionStop
                | Outcome::RequestHelp
                | Outcome::FullPageCapture => {
                    return Err(RpcError {
                        code: ErrorCode::ProtocolError,
                        message: "transport closed mid-call".into(),
                        data: Some(super::browsers::extension_disconnected_data()),
                    });
                }
            }
        }
        WaitOutcome::Timeout => {
            client.pending.lock().unwrap().cancel(&rpc_id);
            // Best-effort cancel for ordinary tools that do not block the queue on
            // cleanup: without notifying the extension, its in-flight handler stays
            // registered in `activeDialogOperations` and causes subsequent commands
            // on the same session to fail with "Previous operation is still settling".
            let _ = send_deadline_cancel();
            match policy.outcome {
                Outcome::TabBorrow => return Err(unknown_borrow_error(ErrorCode::Timeout)),
                Outcome::FileTransfer => {
                    return Err(unknown_transfer_error(
                        ErrorCode::Timeout,
                        "file transfer timed out after dispatch; outcome is unknown",
                        "transport",
                        false,
                    ));
                }
                Outcome::EffectAwareInput | Outcome::EffectAwarePage => {
                    return Err(RpcError {
                        code: ErrorCode::Timeout,
                        message: format!("tool RPC timed out after {:?}", job.timeout),
                        data: Some(input_effect_data(
                            &job.method,
                            policy.outcome,
                            None,
                            "transport",
                        )),
                    });
                }
                Outcome::Ordinary
                | Outcome::SessionStop
                | Outcome::RequestHelp
                | Outcome::FullPageCapture => {
                    // Only a method with nothing to report about side effects can
                    // trade its timeout for the connection diagnosis.
                    if silent {
                        return Err(super::browsers::extension_unresponsive_error());
                    }
                    return Err(RpcError {
                        code: ErrorCode::Timeout,
                        message: format!("tool RPC timed out after {:?}", job.timeout),
                        data: None,
                    });
                }
            }
        }
    };
    match response.body {
        ResponseBody::Ok(v) => Ok(v),
        ResponseBody::Err(err) => Err(err),
    }
}

/// The daemon synthesises a link failure when the socket carrying an
/// already-dispatched call is abandoned. It can surface from any wait
/// stage — plain wait, cancel cleanup or deadline cleanup — so it is
/// converted once, here, and every arm below then handles an error that
/// already carries this method's effect contract.
fn with_link_contract(method: &Method, params: &Value, waited: WaitOutcome) -> WaitOutcome {
    fn settle(method: &Method, params: &Value, frame: ResponseFrame) -> ResponseFrame {
        let outcome = execution_policy(method, params).outcome;
        match frame.body {
            ResponseBody::Err(err) if super::browsers::is_link_failure(&err) => ResponseFrame {
                id: frame.id,
                body: ResponseBody::Err(link_failure_error(method, outcome, err)),
            },
            ResponseBody::Err(mut err)
                if err.code == ErrorCode::Timeout && outcome.is_effect_aware_action() =>
            {
                err.data = Some(input_effect_data(
                    method,
                    outcome,
                    Some(&ResponseBody::Err(err.clone())),
                    "execution",
                ));
                ResponseFrame {
                    id: frame.id,
                    body: ResponseBody::Err(err),
                }
            }
            body => ResponseFrame { id: frame.id, body },
        }
    }
    match waited {
        WaitOutcome::Response(frame) => WaitOutcome::Response(settle(method, params, frame)),
        WaitOutcome::CancelledAfterResponse(frame) => {
            WaitOutcome::CancelledAfterResponse(settle(method, params, frame))
        }
        WaitOutcome::TimedOutAfterResponse(frame) => {
            WaitOutcome::TimedOutAfterResponse(settle(method, params, frame))
        }
        other => other,
    }
}

/// The request was already on the wire when the connection went away, so
/// the extension may well have run it. Methods with a side effect keep
/// their machine-readable "outcome unknown" contract; nothing is replayed.
fn link_failure_error(method: &Method, outcome: Outcome, err: RpcError) -> RpcError {
    match outcome {
        Outcome::EffectAwareInput | Outcome::EffectAwarePage => RpcError {
            code: err.code,
            message: err.message,
            data: Some(input_link_data(
                method,
                outcome,
                bsk_protocol::RpcErrorReason::ExtensionReconnected,
            )),
        },
        Outcome::FileTransfer => unknown_transfer_error(
            err.code,
            "extension reconnected; file transfer outcome is unknown",
            "transport",
            false,
        ),
        Outcome::TabBorrow => unknown_borrow_error(err.code),
        Outcome::Ordinary
        | Outcome::SessionStop
        | Outcome::RequestHelp
        | Outcome::FullPageCapture => err,
    }
}

// Keep the primary reason for replay protection even when the transport
// cause is known. A disconnect cannot tell us whether the page changed.
fn input_link_data(
    method: &Method,
    outcome: Outcome,
    cause: bsk_protocol::RpcErrorReason,
) -> Value {
    let mut data = input_effect_data(method, outcome, None, "transport");
    data["transport_reason"] = cause.as_str().into();
    data
}

/// Stamp structured pre-dispatch absence proof onto errors returned strictly
/// before `BrowserClient::dispatch` places any frame onto the browser socket.
fn tag_not_dispatched(mut err: RpcError) -> RpcError {
    let data = err.data.get_or_insert_with(|| serde_json::json!({}));
    if data.is_null() {
        *data = serde_json::json!({});
    } else if !data.is_object() {
        *data = serde_json::json!({ "details": data.take() });
    }
    data["dispatched"] = serde_json::json!(false);
    data["effect_state"] = serde_json::json!("none");
    if data.get("phase").is_none() {
        data["phase"] = serde_json::json!("precondition");
    }
    if err.code == ErrorCode::Cancelled && data.get("reason").is_none() {
        data["reason"] =
            serde_json::json!(bsk_protocol::RpcErrorReason::CancelledBeforeDispatch.as_str());
    }
    err
}

/// Nothing left the daemon, so this call certainly had no effect: report
/// why without any unknown-outcome wording.
fn not_dispatched_error(
    dispatched: Option<Result<oneshot::Receiver<ResponseFrame>, super::browsers::SendError>>,
) -> RpcError {
    let err = match dispatched {
        Some(Err(super::browsers::SendError::Terminated(cause))) => cause,
        _ => RpcError {
            code: ErrorCode::ProtocolError,
            message: "browser sink closed before request was queued".into(),
            data: Some(super::browsers::extension_disconnected_data()),
        },
    };
    tag_not_dispatched(err)
}

// Preserve the extension's knowledge of whether input was sent. A missing
// cleanup response cannot establish that replaying the input would be safe.
fn input_effect_data(
    method: &Method,
    outcome: Outcome,
    response: Option<&ResponseBody>,
    phase: &str,
) -> Value {
    let mut data = match response {
        Some(ResponseBody::Err(err)) => err.data.clone().filter(Value::is_object),
        Some(ResponseBody::Ok(val)) => {
            let mut obj = serde_json::json!({});
            if let Some(tid) = val
                .get("tab_id")
                .and_then(Value::as_i64)
                .or_else(|| val.pointer("/dialog/tab_id").and_then(Value::as_i64))
            {
                obj["tab_id"] = serde_json::json!(tid);
            }
            Some(obj)
        }
        None => None,
    }
    .unwrap_or_else(|| serde_json::json!({}));
    if !matches!(
        data.get("effect_state").and_then(Value::as_str),
        Some("none" | "unknown" | "committed")
    ) {
        data["effect_state"] = serde_json::json!("unknown");
    }
    if data.get("reason").is_none() {
        data["reason"] = serde_json::json!(if phase == "cleanup"
            && outcome == Outcome::EffectAwarePage
        {
            "cancel_cleanup_timeout"
        } else if data["effect_state"] == "unknown" {
            "input_outcome_unknown"
        } else {
            "action_timeout"
        });
    }
    if data.get("phase").is_none() {
        data["phase"] = serde_json::json!(phase);
    }
    data["operation"] = serde_json::json!(method);
    data
}

// Page actions and full-page screenshots must cancel at the daemon deadline: local
// deadlines cannot account for transit delays. Keep the queue held for cleanup.
// Human interaction deadlines also dismiss their pending UI before releasing the queue.
fn waits_for_deadline_cleanup(method: &Method, params: &Value) -> bool {
    execution_policy(method, params).cancel_at_deadline
}

fn unknown_borrow_error(code: ErrorCode) -> RpcError {
    RpcError {
        code,
        message:
            "Tab borrow ended without a confirmed outcome; inspect tab state before continuing"
                .into(),
        data: Some(
            serde_json::json!({ "reason": "borrow_outcome_unknown", "effect_state": "unknown" }),
        ),
    }
}

fn transfer_effect(err: &RpcError) -> Option<&str> {
    err.data.as_ref()?.get("effect_state")?.as_str()
}

fn unknown_transfer_error(
    code: ErrorCode,
    message: impl Into<String>,
    phase: &str,
    cleanup_failed: bool,
) -> RpcError {
    let mut data = serde_json::json!({
        "reason": "transfer_outcome_unknown",
        "effect_state": "unknown",
        "phase": phase,
    });
    if cleanup_failed {
        data["cleanup_state"] = serde_json::json!("failed");
    }
    RpcError {
        code,
        message: message.into(),
        data: Some(data),
    }
}

fn timed_out_transfer_error(err: &RpcError) -> RpcError {
    let data = err.data.as_ref();
    RpcError {
        code: ErrorCode::Timeout,
        message: "file transfer timed out after dispatch".into(),
        data: Some(serde_json::json!({
            "reason": "transfer_timeout",
            "effect_state": data
                .and_then(|value| value.get("effect_state"))
                .and_then(Value::as_str)
                .unwrap_or("unknown"),
            "phase": data
                .and_then(|value| value.get("phase"))
                .and_then(Value::as_str)
                .unwrap_or("cleanup"),
            "cleanup_state": data
                .and_then(|value| value.get("cleanup_state"))
                .and_then(Value::as_str)
                .unwrap_or("complete"),
        })),
    }
}

#[derive(Debug)]
enum WaitOutcome {
    Response(bsk_protocol::ResponseFrame),
    CancelledAfterResponse(bsk_protocol::ResponseFrame),
    TimedOutAfterResponse(bsk_protocol::ResponseFrame),
    CleanupTimeout,
    TimeoutCleanupFailed,
    WaiterClosed,
    Timeout,
}

fn is_heavy_browser_rpc(method: &Method, params: &Value) -> bool {
    match method {
        Method::ToolSnapshot
        | Method::ToolGetHtml
        | Method::ToolExtract
        | Method::ToolScreenshot
        | Method::ToolScreenshotFullPage
        | Method::ToolNavigate
        | Method::ToolReload
        | Method::ToolNavigateBack
        | Method::ToolNavigateForward => true,
        Method::ToolObserve => params.get("cursor").and_then(Value::as_str).is_none(),
        Method::ToolCooperate => params
            .get("action")
            .and_then(Value::as_str)
            .is_some_and(|a| matches!(a, "sync" | "enable")),
        _ => false,
    }
}

/// A dialog adds one bounded 60s decision budget to the original RPC deadline
/// and releases any held browser heavy-RPC slot while paused on user input.
/// Ordinary requests retain their original timeout; repeated dialogs cannot reset it forever.
pub(super) async fn dialog_deadline(
    timeout: Duration,
    mut changes: Option<tokio::sync::watch::Receiver<bool>>,
    heavy_permit: &mut Option<tokio::sync::OwnedSemaphorePermit>,
) {
    let start = tokio::time::Instant::now();
    let deadline = tokio::time::sleep_until(start + timeout);
    tokio::pin!(deadline);
    let mut extended = false;
    loop {
        if changes.as_ref().is_some_and(|rx| *rx.borrow()) {
            let _ = heavy_permit.take();
            if !extended {
                extended = true;
                deadline
                    .as_mut()
                    .reset(start + timeout + Duration::from_secs(60));
            }
        }
        tokio::select! {
            _ = &mut deadline => return,
            _ = async {
                match changes.as_mut() {
                    Some(rx) => { if rx.changed().await.is_err() { std::future::pending::<()>().await; } },
                    None => std::future::pending::<()>().await,
                }
            } => {},
        }
    }
}

#[cfg(test)]
async fn await_with_optional_cancel(
    timeout: Duration,
    cleanup_timeout: Duration,
    waiter: oneshot::Receiver<bsk_protocol::ResponseFrame>,
    cancel: Option<&super::abort::AbortToken>,
    on_abort: Option<&(dyn Fn() + Sync)>,
    on_deadline: Option<&(dyn Fn() -> bool + Sync)>,
) -> WaitOutcome {
    await_with_dialog_cancel(
        timeout,
        cleanup_timeout,
        waiter,
        cancel,
        on_abort,
        on_deadline,
        None,
        None,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn await_with_dialog_cancel(
    timeout: Duration,
    cleanup_timeout: Duration,
    mut waiter: oneshot::Receiver<bsk_protocol::ResponseFrame>,
    cancel: Option<&super::abort::AbortToken>,
    on_abort: Option<&(dyn Fn() + Sync)>,
    on_deadline: Option<&(dyn Fn() -> bool + Sync)>,
    dialog_changes: Option<tokio::sync::watch::Receiver<bool>>,
    mut heavy_permit: Option<tokio::sync::OwnedSemaphorePermit>,
) -> WaitOutcome {
    match cancel {
        Some(token) => {
            let deadline = dialog_deadline(timeout, dialog_changes, &mut heavy_permit);
            tokio::pin!(deadline);
            tokio::select! {
                // Cancel keeps same-tick priority, but it no longer drops the
                // waiter. The worker remains busy until the extension replies
                // after compensation or the cleanup deadline expires.
                biased;
                _ = token.cancelled() => {
                    if let Some(on_abort) = on_abort {
                        on_abort();
                    }
                    match tokio::time::timeout(cleanup_timeout, &mut waiter).await {
                        Ok(Ok(resp)) => WaitOutcome::CancelledAfterResponse(resp),
                        Ok(Err(_)) => WaitOutcome::WaiterClosed,
                        Err(_) => WaitOutcome::CleanupTimeout,
                    }
                },
                outcome = &mut waiter => match outcome {
                    Ok(resp) => WaitOutcome::Response(resp),
                    Err(_) => WaitOutcome::WaiterClosed,
                },
                _ = &mut deadline => {
                    if let Some(send_cancel) = on_deadline {
                        return if send_cancel() {
                            match tokio::time::timeout(cleanup_timeout, &mut waiter).await {
                                Ok(Ok(resp)) => WaitOutcome::TimedOutAfterResponse(resp),
                                Ok(Err(_)) | Err(_) => WaitOutcome::TimeoutCleanupFailed,
                            }
                        } else {
                            WaitOutcome::TimeoutCleanupFailed
                        };
                    }
                    let Some(on_abort) = on_abort else {
                        return WaitOutcome::Timeout;
                    };
                    on_abort();
                    match tokio::time::timeout(cleanup_timeout, &mut waiter).await {
                        Ok(Ok(resp)) => WaitOutcome::TimedOutAfterResponse(resp),
                        Ok(Err(_)) => WaitOutcome::WaiterClosed,
                        Err(_) => WaitOutcome::CleanupTimeout,
                    }
                },
            }
        }
        None => match tokio::time::timeout(timeout, &mut waiter).await {
            Ok(Ok(resp)) => WaitOutcome::Response(resp),
            Ok(Err(_)) => WaitOutcome::WaiterClosed,
            Err(_) => match on_deadline {
                Some(send_cancel) if send_cancel() => {
                    match tokio::time::timeout(cleanup_timeout, &mut waiter).await {
                        Ok(Ok(resp)) => WaitOutcome::TimedOutAfterResponse(resp),
                        Ok(Err(_)) | Err(_) => WaitOutcome::TimeoutCleanupFailed,
                    }
                }
                Some(_) => WaitOutcome::TimeoutCleanupFailed,
                None => WaitOutcome::Timeout,
            },
        },
    }
}

/// Map an inflight entry's recorded [`CancelReason`] to the right
/// IPC error code + message. Per-RPC `cancel` keeps the legacy
/// `Cancelled`; session-wide `cancel_session` surfaces `UserAborted`
/// with a user-facing message so CLI peers can render "interrupted by
/// user" distinctly from generic cancellations (e.g. `tool.wait_ms`'s
/// own cancel path).
///
/// `entry` may be `None` for daemon-internal callers that have no
/// inflight registration (e.g. the queued `session.stop` drain) or
/// when a cancel surfaces from a path that does not go through
/// [`super::inflight::ToolInflightRegistry::cancel`]; in both cases
/// the result falls back to the legacy `Cancelled` code with
/// `default_msg`.
fn cancelled_error(entry: Option<&ToolInflightEntry>, default_msg: &str) -> RpcError {
    match entry {
        Some(entry) => entry.cancel_error(default_msg),
        None => RpcError {
            code: ErrorCode::Cancelled,
            message: default_msg.to_string(),
            data: None,
        },
    }
}

fn next_rpc_id(prefix: &str) -> RpcId {
    let mut rng = rand::thread_rng();
    let s: String = (0..8)
        .map(|_| char::from_digit(rng.gen_range(0..16), 16).unwrap())
        .collect();
    format!("{prefix}-{s}")
}

#[cfg(test)]
mod await_with_optional_cancel_tests {
    //! Regression tests for the `biased;` select! in
    //! [`await_with_optional_cancel`] (review round 3 M1).
    //!
    //! These tests exist to lock the documented semantics — "cancel
    //! wins when both arms are ready on the same tick" — so a future
    //! contributor cannot accidentally flip the priority by either
    //! removing `biased;` or reordering the arms. The flip would be
    //! silent at compile time but would mean a fast extension reply
    //! racing a cancel could still be reported as `ok` to the agent.

    use std::time::Duration;

    use super::*;
    use crate::daemon::abort::AbortToken;
    use bsk_protocol::{ResponseBody, ResponseFrame};

    fn dummy_response() -> ResponseFrame {
        ResponseFrame {
            id: "rpc-test".to_string(),
            body: ResponseBody::Ok(serde_json::json!({"ok": true})),
        }
    }

    #[tokio::test]
    async fn cancel_wins_when_both_response_and_cancel_are_ready() {
        // Pre-cancel the token AND pre-send the response so both
        // futures are immediately Ready at the first poll. With
        // `biased;` selecting cancel first, the verdict MUST be
        // Cancelled — the already-arrived tool result is dropped on
        // the floor per the documented contract.
        let token = AbortToken::new();
        token.cancel();
        let (tx, rx) = oneshot::channel();
        tx.send(dummy_response()).unwrap();

        let outcome = await_with_optional_cancel(
            Duration::from_secs(10),
            Duration::from_secs(1),
            rx,
            Some(&token),
            None,
            None,
        )
        .await;
        assert!(
            matches!(outcome, WaitOutcome::CancelledAfterResponse(_)),
            "expected cancellation to win while retaining the ready response"
        );
    }

    #[tokio::test]
    async fn response_returned_when_cancel_never_fires() {
        // Sanity: with no cancel signal in flight, the response path
        // still works. Catches accidentally swapping the arms (which
        // would make the cancel arm starve the response forever).
        let token = AbortToken::new();
        let (tx, rx) = oneshot::channel();
        tx.send(dummy_response()).unwrap();

        let outcome = await_with_optional_cancel(
            Duration::from_secs(10),
            Duration::from_secs(1),
            rx,
            Some(&token),
            None,
            None,
        )
        .await;
        match outcome {
            WaitOutcome::Response(frame) => {
                assert!(matches!(frame.body, ResponseBody::Ok(_)));
            }
            other => panic!("expected Response, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn no_cancel_token_still_returns_response() {
        let (tx, rx) = oneshot::channel();
        tx.send(dummy_response()).unwrap();
        let outcome = await_with_optional_cancel(
            Duration::from_secs(10),
            Duration::from_secs(1),
            rx,
            None,
            None,
            None,
        )
        .await;
        assert!(matches!(outcome, WaitOutcome::Response(_)));
    }

    #[tokio::test]
    async fn cancelled_waiter_stays_pending_until_cleanup_response_arrives() {
        let token = AbortToken::new();
        let (tx, rx) = oneshot::channel();
        token.cancel();
        let pending = tokio::spawn(async move {
            await_with_optional_cancel(
                Duration::from_secs(10),
                Duration::from_secs(1),
                rx,
                Some(&token),
                None,
                None,
            )
            .await
        });

        tokio::task::yield_now().await;
        assert!(!pending.is_finished());
        tx.send(dummy_response()).unwrap();
        assert!(matches!(
            pending.await.unwrap(),
            WaitOutcome::CancelledAfterResponse(_)
        ));
    }

    #[tokio::test]
    async fn cancelled_waiter_releases_after_cleanup_timeout() {
        let token = AbortToken::new();
        let (_tx, rx) = oneshot::channel();
        token.cancel();
        let outcome = await_with_optional_cancel(
            Duration::from_secs(10),
            Duration::from_millis(10),
            rx,
            Some(&token),
            None,
            None,
        )
        .await;
        assert!(matches!(outcome, WaitOutcome::CleanupTimeout));
    }

    #[tokio::test]
    async fn lifecycle_timeout_forwards_abort_and_waits_for_cleanup_response() {
        use std::sync::atomic::{AtomicBool, Ordering};

        let token = AbortToken::new();
        let (tx, rx) = oneshot::channel();
        let abort_forwarded = AtomicBool::new(false);
        let forward_abort = || abort_forwarded.store(true, Ordering::SeqCst);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(20)).await;
            tx.send(dummy_response()).unwrap();
        });

        let outcome = await_with_optional_cancel(
            Duration::from_millis(5),
            Duration::from_millis(100),
            rx,
            Some(&token),
            Some(&forward_abort),
            None,
        )
        .await;

        assert!(abort_forwarded.load(Ordering::SeqCst));
        assert!(matches!(outcome, WaitOutcome::TimedOutAfterResponse(_)));
    }

    #[tokio::test]
    async fn transfer_deadline_sends_cancel_and_waits_for_cleanup_response() {
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            tx.send(dummy_response()).unwrap();
        });
        let send_cancel = || true;
        let outcome = await_with_optional_cancel(
            Duration::from_millis(1),
            Duration::from_secs(1),
            rx,
            None,
            None,
            Some(&send_cancel),
        )
        .await;
        assert!(matches!(outcome, WaitOutcome::TimedOutAfterResponse(_)));
    }

    #[tokio::test]
    async fn transfer_deadline_is_unknown_when_cancel_cannot_be_sent() {
        let (_tx, rx) = oneshot::channel();
        let send_cancel = || false;
        let outcome = await_with_optional_cancel(
            Duration::from_millis(1),
            Duration::from_secs(1),
            rx,
            None,
            None,
            Some(&send_cancel),
        )
        .await;
        assert!(matches!(outcome, WaitOutcome::TimeoutCleanupFailed));
    }
}

#[cfg(test)]
mod forward_one_cancel_reason_tests {
    //! Pin that [`cancelled_error`] maps the recorded cancel
    //! reason on an inflight entry to the right IPC error code: a
    //! session-wide `cancel_session` surfaces `UserAborted`, while a
    //! per-RPC `cancel` keeps the legacy `Cancelled`.
    //!
    //! A full `forward_one` integration test would need a live
    //! `BrowserRegistry` + `SessionRegistry` harness; the mapping
    //! helper itself is the only new behaviour added in Task 5, so we
    //! test it directly here. The pre-flight short-circuit (which
    //! calls this helper) is already covered indirectly by the
    //! existing `cancel_*` integration tests in the queue test
    //! suite.
    use super::*;
    use crate::daemon::inflight::{CancelReason, ToolInflightRegistry};
    use crate::daemon::sessions::SessionId;
    use std::sync::Arc;

    #[tokio::test]
    async fn pre_flight_cancel_with_user_aborted_reason_yields_user_aborted_code() {
        let reg = Arc::new(ToolInflightRegistry::new());
        let sid_s = SessionId("S".into());
        let g = reg.register("r".into(), sid_s.clone()).unwrap();
        // Cancel the entry with UserAborted before any worker runs.
        reg.cancel_session(&sid_s);
        assert_eq!(g.entry().cancel_reason(), Some(CancelReason::UserAborted));
        let err = super::cancelled_error(Some(&g.entry()), "fallback");
        assert_eq!(err.code, ErrorCode::UserAborted);
        assert_eq!(err.message, "tool dispatch interrupted by user");
    }

    #[test]
    fn user_moved_tab_cancellation_retains_terminal_reason() {
        let reg = Arc::new(ToolInflightRegistry::new());
        let sid = SessionId("ended".into());
        let guard = reg.register("move".into(), sid.clone()).unwrap();
        reg.cancel_session_with_reason(&sid, CancelReason::UserMovedTab);
        let error = cancelled_error(Some(&guard.entry()), "fallback");
        assert_eq!(error.code, ErrorCode::UserAborted);
        assert_eq!(
            error.data.unwrap()["reason"],
            bsk_protocol::RpcErrorReason::UserMovedTab.as_str()
        );
        assert!(error.message.contains("session ended"));
    }

    #[tokio::test]
    async fn pre_flight_cancel_with_cancelled_reason_yields_cancelled_code() {
        let reg = Arc::new(ToolInflightRegistry::new());
        let g = reg.register("r".into(), SessionId("S".into())).unwrap();
        reg.cancel(&"r".to_string()).unwrap();
        assert_eq!(g.entry().cancel_reason(), Some(CancelReason::Cancelled));
        let err = super::cancelled_error(Some(&g.entry()), "fallback msg");
        assert_eq!(err.code, ErrorCode::Cancelled);
        assert_eq!(err.message, "fallback msg");
    }
}

#[cfg(test)]
mod tool_job_session_id_tests {
    use super::*;
    use crate::daemon::sessions::SessionId;
    use bsk_protocol::Method;
    use tokio::sync::oneshot;

    #[test]
    fn tool_job_carries_session_id() {
        let (tx, _rx) = oneshot::channel();
        let job = ToolJob {
            method: Method::ToolTabList,
            params: serde_json::json!({}),
            correlation: WsCorrelation::default(),
            timeout: Duration::from_secs(1),
            respond: tx,
            inflight: None,
            lifecycle_cancel: None,
            cancel_cleanup_timeout: CANCEL_CLEANUP_TIMEOUT,
            session_id: SessionId("sess-A".into()),
            wal_ticket: None,
        };
        assert_eq!(job.session_id.0, "sess-A");
    }
}

#[cfg(test)]
mod dispatch_unlocked_tests {
    use super::*;
    use crate::daemon::browsers::BrowserRegistry;
    use crate::daemon::sessions::{SessionId, SessionRegistry};
    use bsk_protocol::Method;
    use serde_json::json;
    use std::sync::Arc;

    #[tokio::test]
    async fn unlocked_dispatch_skips_session_busy_gate() {
        let browsers = Arc::new(BrowserRegistry::new());
        let sessions = Arc::new(SessionRegistry::new());
        let queues = ToolQueueRegistry::new(browsers, sessions);
        let sid = SessionId("s-record".into());
        queues.spawn(sid.clone());
        queues.force_busy_for_tests(&sid, true);

        let busy = queues
            .dispatch(
                &sid,
                Method::ToolTabList,
                json!({ "session_id": "s-record" }),
                Duration::from_secs(1),
                None,
            )
            .await;
        assert!(matches!(busy, Err(DispatchError::SessionBusy)));

        let unlocked = queues
            .dispatch_unlocked(
                &sid,
                Method::ToolRecordStop,
                json!({ "session_id": "s-record" }),
                Duration::from_secs(1),
                None,
            )
            .await;
        assert!(
            !matches!(unlocked, Err(DispatchError::SessionBusy)),
            "record_stop must not be rejected as SessionBusy; got {unlocked:?}"
        );
        // No session row → forward_one returns NotFound as Rpc.
        assert!(matches!(unlocked, Err(DispatchError::Rpc(_))));
    }
}

#[cfg(test)]
mod link_error_tests {
    use super::*;

    fn reconnected() -> RpcError {
        crate::daemon::browsers::extension_reconnected_error()
    }

    fn settled(method: Method, stage: fn(ResponseFrame) -> WaitOutcome) -> RpcError {
        settled_with_params(method, &serde_json::Value::Null, stage)
    }

    fn settled_with_params(
        method: Method,
        params: &serde_json::Value,
        stage: fn(ResponseFrame) -> WaitOutcome,
    ) -> RpcError {
        let frame = ResponseFrame {
            id: "rpc".into(),
            body: ResponseBody::Err(reconnected()),
        };
        match with_link_contract(&method, params, stage(frame)) {
            WaitOutcome::Response(frame)
            | WaitOutcome::CancelledAfterResponse(frame)
            | WaitOutcome::TimedOutAfterResponse(frame) => match frame.body {
                ResponseBody::Err(err) => err,
                other => panic!("expected an error, got {other:?}"),
            },
            _ => panic!("the wait stage must be preserved"),
        }
    }

    #[test]
    fn a_dispatched_call_keeps_its_effect_contract_in_every_wait_stage() {
        let stages: [fn(ResponseFrame) -> WaitOutcome; 3] = [
            WaitOutcome::Response,
            WaitOutcome::CancelledAfterResponse,
            WaitOutcome::TimedOutAfterResponse,
        ];
        for stage in stages {
            for method in [Method::ToolClick, Method::ToolDrag] {
                let input = settled(method, stage);
                let data = input.data.unwrap();
                assert_eq!(data["reason"], "input_outcome_unknown");
                assert_eq!(data["effect_state"], "unknown");
                assert_eq!(data["transport_reason"], "extension_reconnected");
            }

            let upload = settled(Method::ToolUpload, stage);
            let upload = upload.data.unwrap();
            assert_eq!(upload["reason"], "transfer_outcome_unknown");
            assert_eq!(upload["effect_state"], "unknown");

            let debug_replay = settled_with_params(
                Method::ToolDebug,
                &serde_json::json!({ "action": "replay" }),
                stage,
            );
            let debug_replay = debug_replay.data.unwrap();
            assert_eq!(debug_replay["effect_state"], "unknown");

            let debug_list = settled_with_params(
                Method::ToolDebug,
                &serde_json::json!({ "action": "requests" }),
                stage,
            );
            assert_eq!(debug_list.data.unwrap()["reason"], "extension_reconnected");

            let borrow = settled(Method::ToolTabBorrow, stage);
            assert_eq!(borrow.data.unwrap()["reason"], "borrow_outcome_unknown");

            let observe = settled(Method::ToolSnapshot, stage);
            assert_eq!(observe.data.unwrap()["reason"], "extension_reconnected");
        }
    }

    #[test]
    fn an_extension_error_is_not_mistaken_for_a_link_failure() {
        let frame = ResponseFrame {
            id: "rpc".into(),
            body: ResponseBody::Err(RpcError {
                code: ErrorCode::Timeout,
                message: "page did not settle".into(),
                data: Some(serde_json::json!({ "reason": "navigation_timeout" })),
            }),
        };
        match with_link_contract(
            &Method::ToolClick,
            &serde_json::Value::Null,
            WaitOutcome::Response(frame),
        ) {
            WaitOutcome::Response(ResponseFrame {
                body: ResponseBody::Err(err),
                ..
            }) => assert_eq!(err.data.unwrap()["reason"], "navigation_timeout"),
            _ => panic!("extension errors must pass through unchanged"),
        }
    }
}

/// Issue #465 §7: a dispatch against an ended session id turns into a
/// `not_found` RpcError carrying the tombstoned stop reason.
#[cfg(test)]
mod ended_session_dispatch_tests {
    use super::{super::sessions::SessionEnd, DispatchError};
    use bsk_protocol::{ErrorCode, RpcErrorReason};

    #[test]
    fn ended_session_surfaces_reason_and_timestamp() {
        let rpc = DispatchError::SessionNotFound {
            ended: Some(SessionEnd {
                reason: RpcErrorReason::SessionIdleTimeout.as_str(),
                ended_unix_ms: 1_760_000_000_000,
            }),
        }
        .into_rpc();
        assert_eq!(rpc.code, ErrorCode::NotFound);
        let data = rpc.data.expect("ended session must carry data");
        assert_eq!(data["reason"], RpcErrorReason::SessionIdleTimeout.as_str());
        assert_eq!(data["ended_unix_ms"], 1_760_000_000_000i64);
    }

    #[test]
    fn unknown_session_defaults_to_the_plain_not_found() {
        let rpc = DispatchError::SessionNotFound { ended: None }.into_rpc();
        assert_eq!(rpc.code, ErrorCode::NotFound);
        assert_eq!(rpc.data, None);
    }
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod action_timeout_tests {
    use super::*;
    use crate::daemon::browsers::{BrowserClient, BrowserId, BrowserSink, Liveness, Pending};
    use crate::daemon::sessions::Session;
    use serde_json::json;

    async fn timeout_action(method: Method, response: Option<ResponseBody>) -> RpcError {
        let browsers = Arc::new(BrowserRegistry::new());
        let sessions = Arc::new(SessionRegistry::new());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let client = Arc::new(BrowserClient {
            id: BrowserId("timeout-browser".into()),
            origin: String::new(),
            engine: bsk_protocol::BrowserEngine::Chromium,
            browser_name: "chrome".into(),
            browser_version: "1".into(),
            extension_version: "0.4.1".into(),
            extension_protocol_version: "2.0".into(),
            label: String::new(),
            sink: BrowserSink { tx },
            pending: Mutex::new(Pending::default()),
            generation: super::super::browsers::next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: Liveness::default(),
            heavy_permits: super::super::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        browsers.insert(Arc::clone(&client));
        let sid = SessionId("timeout-session".into());
        sessions.insert(Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: client.id.clone(),
            agent_window_id: Some(100),
            created_at_ms: 0,
        });
        let (respond, _receiver) = oneshot::channel();
        let task = tokio::spawn(async move {
            forward_one(
                &sid,
                &browsers,
                &sessions,
                &ToolJob {
                    method,
                    params: json!({"session_id": sid.0}),
                    correlation: WsCorrelation::default(),
                    timeout: Duration::from_millis(20),
                    respond,
                    inflight: None,
                    lifecycle_cancel: None,
                    cancel_cleanup_timeout: Duration::from_millis(20),
                    session_id: sid.clone(),
                    wal_ticket: None,
                },
            )
            .await
        });
        let Frame::Request(request) = rx.recv().await.unwrap() else {
            panic!("request expected")
        };
        let Frame::Request(cancel) = tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("the deadline must send cancel")
            .unwrap()
        else {
            panic!("cancel expected")
        };
        assert_eq!(cancel.method, Method::Cancel);
        assert_eq!(cancel.params.unwrap()["rpc_id"], request.id);
        if let Some(body) = response {
            assert!(client.pending.lock().unwrap().resolve(ResponseFrame {
                id: request.id,
                body
            }));
        }
        let error = tokio::time::timeout(Duration::from_secs(1), task)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert_eq!(client.pending.lock().unwrap().waiter_count(), 0);
        assert!(rx.try_recv().is_err(), "the action must never be replayed");
        error
    }

    #[tokio::test]
    async fn deadline_cleanup_preserves_readiness_and_effect_diagnostics() {
        for method in [
            Method::ToolFill,
            Method::ToolSelect,
            Method::ToolClick,
            Method::ToolPress,
            Method::ToolEvaluate,
            Method::ToolNavigate,
        ] {
            let data = json!({
                "reason": "target_readonly",
                "phase": "precondition",
                "effect_state": "none",
                "recovery": "Inspect the target before choosing an action.",
                "target": "#readonly"
            });
            let error = timeout_action(
                method.clone(),
                Some(ResponseBody::Err(RpcError {
                    code: ErrorCode::Cancelled,
                    message: "deadline cancelled the readiness wait".into(),
                    data: Some(data.clone()),
                })),
            )
            .await;
            assert_eq!(error.code, ErrorCode::Timeout);
            let mut expected = data;
            expected["operation"] = json!(method);
            assert_eq!(error.data.unwrap(), expected);
        }
    }

    #[tokio::test]
    async fn missing_cleanup_and_late_receipts_keep_the_action_outcome_unknown() {
        for method in [
            Method::ToolFill,
            Method::ToolSelect,
            Method::ToolEvaluate,
            Method::ToolNavigate,
        ] {
            for response in [None, Some(ResponseBody::Ok(json!({"tab_id": 7})))] {
                let phase = if response.is_some() {
                    "execution"
                } else {
                    "cleanup"
                };
                let error = timeout_action(method.clone(), response).await;
                assert_eq!(error.code, ErrorCode::Timeout);
                let data = error.data.unwrap();
                assert_eq!(data["effect_state"], "unknown");
                assert_eq!(data["operation"], json!(method));
                assert_eq!(data["phase"], phase);
            }
        }
    }

    #[tokio::test]
    async fn ordinary_read_timeout_sends_best_effort_cancel_to_release_extension_slot() {
        let error = timeout_action(Method::ToolSnapshot, None).await;
        assert_eq!(error.code, ErrorCode::Timeout);
        assert!(error.message.contains("tool RPC timed out after"));
    }
}
