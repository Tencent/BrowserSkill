//! In-memory session registry shared by the WS server (extension peer) and
//! IPC server (CLI peer). Minimal scope: enough for `bsk session start`,
//! `bsk session stop`, `bsk session list` and the matching
//! `tool.session_start` / `tool.session_stop` round-trips.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use bsk_protocol::system::{BrowserStatusEntry, SessionStatusEntry};
use bsk_protocol::tools::{
    SessionStartParams, SessionStartResult, SessionStopParams, SessionStopResult,
};
use bsk_protocol::{ErrorCode, Frame, Method, RequestFrame, ResponseBody, RpcError, RpcId};
use rand::Rng;
use serde::{Deserialize, Serialize};
use tokio::time::{Duration, timeout};

use super::abort::AbortToken;
use super::browsers::{BrowserClient, BrowserId, BrowserRegistry, SelectError};
use super::queue::{CANCEL_CLEANUP_TIMEOUT, DispatchError, ToolQueueRegistry};
use super::session_interrupt::SessionInterruptRegistry;

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct SessionId(pub String);

impl SessionId {
    /// Generate a random 4-letter lowercase id (§5).
    pub fn random() -> Self {
        let mut rng = rand::thread_rng();
        let s: String = (0..4)
            .map(|_| {
                let n: u32 = rng.gen_range(0..26);
                char::from_u32(b'a' as u32 + n).unwrap()
            })
            .collect();
        SessionId(s)
    }
}

impl std::fmt::Display for SessionId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

#[derive(Debug, Clone)]
pub struct Session {
    pub controller: Option<bsk_protocol::tools::ControllerInfo>,
    pub interaction: Option<bsk_protocol::tools::InteractionPolicy>,
    pub id: SessionId,
    pub browser_id: BrowserId,
    pub agent_window_id: Option<i64>,
    pub created_at_ms: i64,
}

impl Session {
    pub fn status_entry(&self) -> SessionStatusEntry {
        SessionStatusEntry {
            controller: self.controller.clone(),
            interaction: self.interaction,
            session_id: self.id.0.clone(),
            browser_instance_id: self.browser_id.0.clone(),
            agent_window_id: self.agent_window_id,
            created_at_ms: self.created_at_ms,
        }
    }
}

/// Deferred blocking audit finalization returned by [`SessionRegistry::teardown_in_memory`].
pub(super) struct PendingAuditEnd {
    pub(super) audit: Arc<super::audit::AuditStore>,
    pub(super) live_id: u64,
    pub(super) status: &'static str,
}

#[derive(Debug, Default)]
struct SessionMapState {
    sessions: HashMap<SessionId, Session>,
    /// Set atomically by [`SessionRegistry::try_begin_handover`] once zero
    /// sessions are active so a concurrent `session.start` cannot slip in
    /// while the daemon is handing over to an updated binary.
    handover_draining: bool,
}

#[derive(Debug, Default)]
pub struct SessionRegistry {
    audit: Option<Arc<super::audit::AuditStore>>,
    inner: Mutex<SessionMapState>,
    /// Operational metadata kept outside the public `Session` wire/domain
    /// shape so idle enforcement does not break external struct users.
    last_activity: Mutex<HashMap<SessionId, SessionActivity>>,
    /// Managed creates whose original extension operation has not settled.
    starting: Mutex<HashSet<SessionId>>,
    /// Tombstones for recently ended session ids: why they stopped.
    /// Read by [`super::queue::ToolQueueRegistry`] when a dispatch hits a
    /// dead id, so the CLI can say "idle timeout" / "Agent Window closed"
    /// instead of a bare not-found (issue #465 §7).
    ended: Mutex<HashMap<SessionId, SessionEnd>>,
}

/// Upper bound for the [`SessionRegistry::ended`] tombstone map. Session
/// ids are drawn from the small `26^4` space; the cap plus expiry-on-reuse
/// keeps a long-lived daemon from growing it without limit.
const SESSION_END_TOMBSTONE_CAP: usize = 256;

/// Why a session id was removed. `reason` is a stable wire string
/// (`RpcError.data.reason`); unknown values fall back to code-based
/// copy on older peers.
#[derive(Debug, Clone)]
pub struct SessionEnd {
    pub reason: &'static str,
    pub ended_unix_ms: i64,
}

#[derive(Debug)]
struct SessionActivity {
    last_seen: Instant,
    idle_protected: bool,
    active_leases: usize,
}
impl Default for SessionActivity {
    fn default() -> Self {
        Self {
            last_seen: Instant::now(),
            idle_protected: false,
            active_leases: 0,
        }
    }
}

/// RAII lease keeping a session marked active across in-flight unlocked/await
/// RPCs so the idle reaper never tears down a session mid-call, while refreshing
/// `last_seen` on both start and completion without holding the serial tool queue.
pub struct SessionActivityGuard {
    sessions: Arc<SessionRegistry>,
    id: SessionId,
}

impl Drop for SessionActivityGuard {
    fn drop(&mut self) {
        let live = self
            .sessions
            .inner
            .lock()
            .expect("session registry poisoned")
            .sessions
            .contains_key(&self.id);
        if !live {
            return;
        }
        if let Some(entry) = self
            .sessions
            .last_activity
            .lock()
            .expect("session activity registry poisoned")
            .get_mut(&self.id)
        {
            entry.active_leases = entry.active_leases.saturating_sub(1);
            entry.last_seen = Instant::now();
        }
    }
}

impl SessionRegistry {
    /// Resolve a stable display color while holding the registry lock so
    /// concurrent starts avoid colors already used by other live sessions.
    fn set_controller(
        &self,
        id: &SessionId,
        mut controller: Option<bsk_protocol::tools::ControllerInfo>,
    ) -> Option<bsk_protocol::tools::ControllerInfo> {
        const COLORS: [&str; 6] = [
            "#2563eb", "#9333ea", "#0f766e", "#be185d", "#b45309", "#4d7c0f",
        ];
        let mut guard = self.inner.lock().expect("session registry poisoned");
        let sessions = &mut guard.sessions;
        if let Some(info) = &mut controller
            && info.color.is_none()
        {
            let hash = id.0.bytes().fold(0u32, |hash, byte| {
                hash.wrapping_mul(31).wrapping_add(u32::from(byte))
            });
            let start = hash as usize % COLORS.len();
            let color = (0..COLORS.len())
                .map(|offset| COLORS[(start + offset) % COLORS.len()])
                .find(|color| {
                    !sessions
                        .values()
                        .filter_map(|session| session.controller.as_ref()?.color.as_deref())
                        .any(|used| used.eq_ignore_ascii_case(color))
                })
                .unwrap_or(COLORS[start]);
            info.color = Some(color.into());
        }
        if let Some(session) = sessions.get_mut(id) {
            session.controller = controller.clone();
        }
        controller
    }

    pub fn with_audit(audit: Arc<super::audit::AuditStore>) -> Self {
        Self {
            audit: Some(audit),
            ..Self::default()
        }
    }
    pub fn new() -> Self {
        Self::default()
    }

    pub fn snapshot(&self) -> Vec<Session> {
        self.inner
            .lock()
            .expect("session registry poisoned")
            .sessions
            .values()
            .cloned()
            .collect()
    }

    pub fn len(&self) -> usize {
        self.inner
            .lock()
            .expect("session registry poisoned")
            .sessions
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn contains(&self, id: &SessionId) -> bool {
        self.inner
            .lock()
            .expect("session registry poisoned")
            .sessions
            .contains_key(id)
    }

    /// Atomically claim the handover drain gate if and only if zero sessions
    /// are currently active or reserved. While armed, new `session.start`
    /// reservations are rejected so an update handover cannot kill a newly
    /// started session.
    pub fn try_begin_handover(&self) -> bool {
        let mut guard = self.inner.lock().expect("session registry poisoned");
        if !guard.sessions.is_empty() || guard.handover_draining {
            return false;
        }
        guard.handover_draining = true;
        true
    }

    pub fn cancel_handover(&self) {
        self.inner
            .lock()
            .expect("session registry poisoned")
            .handover_draining = false;
    }

    pub fn count_for_browser(&self, browser_id: &BrowserId) -> u32 {
        self.inner
            .lock()
            .expect("session registry poisoned")
            .sessions
            .values()
            .filter(|s| &s.browser_id == browser_id)
            .count() as u32
    }

    pub fn insert(&self, session: Session) {
        let session_id = session.id.clone();
        let mut guard = self.inner.lock().expect("session registry poisoned");
        guard.sessions.insert(session_id.clone(), session);
        // The id is alive again: any tombstone from an earlier same-id
        // session must stop influencing later dispatch errors.
        self.ended
            .lock()
            .expect("session end registry poisoned")
            .remove(&session_id);
        self.last_activity
            .lock()
            .expect("session activity registry poisoned")
            .insert(session_id, SessionActivity::default());
    }

    /// Reserve a fresh, collision-free [`SessionId`] under the registry
    /// lock by inserting a placeholder [`Session`]. Returns `None`
    /// after `max_attempts` failed random draws so callers can surface
    /// a deterministic error instead of looping forever.
    ///
    /// The 4-letter id space is `26^4 = 456_976`; with even a small
    /// number of live sessions the birthday probability of a collision
    /// is not negligible. Without this reservation the subsequent
    /// `insert` would silently overwrite a live session, leaking its
    /// `agent_window_id` and dropping its CLI mapping (review M4/M5 C1).
    ///
    /// Pair every successful reservation with [`SessionRegistry::commit_reservation`]
    /// or [`SessionRegistry::cancel_reservation`] so placeholders never
    /// leak when the extension round-trip fails.
    pub fn reserve_id(
        &self,
        browser_id: BrowserId,
        max_attempts: u32,
        now_ms_fn: impl Fn() -> i64,
    ) -> Option<SessionId> {
        self.reserve_id_checked(browser_id, max_attempts, now_ms_fn)
            .ok()
    }

    fn reserve_id_checked(
        &self,
        browser_id: BrowserId,
        max_attempts: u32,
        now_ms_fn: impl Fn() -> i64,
    ) -> Result<SessionId, StartSessionError> {
        let mut guard = self.inner.lock().expect("session registry poisoned");
        if guard.handover_draining {
            return Err(StartSessionError::DaemonRestarting);
        }
        for _ in 0..max_attempts {
            let candidate = SessionId::random();
            // A tombstoned id still means "recently ended": reusing it
            // would immediately look like a crash/stop to clients that
            // dispatch against the old id (see `SessionEnd`).
            if guard.sessions.contains_key(&candidate)
                || self
                    .ended
                    .lock()
                    .expect("session end registry poisoned")
                    .contains_key(&candidate)
            {
                continue;
            }
            guard.sessions.insert(
                candidate.clone(),
                Session {
                    controller: None,
                    interaction: None,
                    id: candidate.clone(),
                    browser_id: browser_id.clone(),
                    agent_window_id: None,
                    created_at_ms: now_ms_fn(),
                },
            );
            self.last_activity
                .lock()
                .expect("session activity registry poisoned")
                .insert(candidate.clone(), SessionActivity::default());
            return Ok(candidate);
        }
        Err(StartSessionError::IdExhausted)
    }

    fn commit_reservation_in_memory(
        &self,
        session_id: &SessionId,
        agent_window_id: Option<i64>,
    ) -> Option<(Session, Option<Arc<super::audit::AuditStore>>)> {
        let mut guard = self.inner.lock().expect("session registry poisoned");
        let session = guard.sessions.get_mut(session_id)?;
        session.agent_window_id = agent_window_id;
        let session = session.clone();
        self.starting.lock().unwrap().remove(session_id);
        // Register in-memory audit tracking while still holding `self.inner`
        // (strict lock order `sessions.inner -> audit.inner`, zero disk I/O) so
        // a concurrent teardown cannot slip between commit and audit registration
        // and leave a permanently `running` audit entry.
        let audit_to_start = self
            .audit
            .as_ref()
            .filter(|audit| audit.register_session_in_memory(&session))
            .cloned();
        drop(guard);
        Some((session, audit_to_start))
    }

    /// Replace a previously [`reserve_id`](Self::reserve_id) placeholder
    /// with the real `agent_window_id` returned by the extension.
    /// Returns the resulting [`Session`] for callers that want to echo
    /// it back.
    pub fn commit_reservation(
        &self,
        session_id: &SessionId,
        agent_window_id: Option<i64>,
    ) -> Option<Session> {
        let (session, audit_to_start) =
            self.commit_reservation_in_memory(session_id, agent_window_id)?;
        if let Some(audit) = audit_to_start {
            let sid = session.id.0.clone();
            let bid = session.browser_id.0.clone();
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                drop(handle.spawn_blocking(move || audit.ensure_session_started(&sid, &bid)));
            } else {
                audit.ensure_session_started(&sid, &bid);
            }
        }
        Some(session)
    }

    async fn commit_reservation_async(
        &self,
        session_id: &SessionId,
        agent_window_id: Option<i64>,
    ) -> Option<Session> {
        let (session, audit_to_start) =
            self.commit_reservation_in_memory(session_id, agent_window_id)?;
        if let Some(audit) = audit_to_start {
            let sid = session.id.0.clone();
            let bid = session.browser_id.0.clone();
            let _ =
                tokio::task::spawn_blocking(move || audit.ensure_session_started(&sid, &bid)).await;
        }
        Some(session)
    }

    /// Drop a placeholder reservation, used on extension error/timeout
    /// paths so failed reservations do not accumulate.
    pub fn cancel_reservation(&self, session_id: &SessionId) {
        self.starting.lock().unwrap().remove(session_id);
        self.inner
            .lock()
            .expect("session registry poisoned")
            .sessions
            .remove(session_id);
        self.last_activity
            .lock()
            .expect("session activity registry poisoned")
            .remove(session_id);
    }

    fn remove_and_prepare_audit_end(
        &self,
        id: &SessionId,
        audit_end_status: &'static str,
    ) -> (Option<Session>, Option<PendingAuditEnd>) {
        self.starting.lock().unwrap().remove(id);
        let (removed, audit_end) = {
            let mut guard = self.inner.lock().expect("session registry poisoned");
            let removed = guard.sessions.remove(id);
            let audit_end = self.audit.as_ref().and_then(|audit| {
                audit
                    .prepare_session_end(&id.0)
                    .map(|live_id| PendingAuditEnd {
                        audit: Arc::clone(audit),
                        live_id,
                        status: audit_end_status,
                    })
            });
            (removed, audit_end)
        };
        self.last_activity
            .lock()
            .expect("session activity registry poisoned")
            .remove(id);
        (removed, audit_end)
    }

    pub fn remove(&self, id: &SessionId) -> Option<Session> {
        let (removed, audit_end) = self.remove_and_prepare_audit_end(id, "ended");
        if removed.is_some()
            && let Some(pending) = audit_end
        {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                drop(handle.spawn_blocking(move || {
                    pending
                        .audit
                        .finish_session_end(pending.live_id, pending.status)
                }));
            } else {
                pending
                    .audit
                    .finish_session_end(pending.live_id, pending.status);
            }
        }
        removed
    }

    /// Record why `id` is no longer registered. Read by the dispatch
    /// queue when a later tool call hits the dead id (see
    /// [`super::queue::ToolQueueRegistry`]) and rendered by the CLI as
    /// a distinct "session ended (why)" error instead of a generic
    /// not-found. Also removed automatically when the id is reused via
    /// [`Self::insert`] or [`Self::reserve_id`].
    pub fn remember_end(&self, id: &SessionId, reason: &'static str) {
        let mut guard = self.ended.lock().expect("session end registry poisoned");
        if guard.len() >= SESSION_END_TOMBSTONE_CAP && !guard.contains_key(id) {
            // Evict the oldest tombstone so the map stays bounded;
            // losing the oldest entry only weakens a very stale hint.
            if let Some(oldest) = guard
                .iter()
                .min_by_key(|(_, end)| end.ended_unix_ms)
                .map(|(id, _)| id.clone())
            {
                guard.remove(&oldest);
            }
        }
        guard.insert(
            id.clone(),
            SessionEnd {
                reason,
                ended_unix_ms: now_ms(),
            },
        );
    }

    /// [`Self::remove`] plus [`Self::remember_end`].
    pub fn remove_with_end_reason(&self, id: &SessionId, reason: &'static str) -> Option<Session> {
        self.remember_end(id, reason);
        self.remove(id)
    }

    /// Tear down `id` from `SessionRegistry` without blocking on audit disk I/O.
    /// Returns `(was_live, pending_audit_end)` so callers can run
    /// [`super::audit::AuditStore::finish_session_end`] on `spawn_blocking`.
    pub(super) fn teardown_in_memory(
        &self,
        id: &SessionId,
        reason: &'static str,
        audit_end_status: &'static str,
    ) -> (bool, Option<PendingAuditEnd>) {
        let (removed, audit_end) = self.remove_and_prepare_audit_end(id, audit_end_status);
        if removed.is_some() {
            self.remember_end(id, reason);
            (true, audit_end)
        } else {
            (false, audit_end)
        }
    }

    /// The recorded end for `id`, when one still exists.
    pub fn end_info(&self, id: &SessionId) -> Option<SessionEnd> {
        self.ended
            .lock()
            .expect("session end registry poisoned")
            .get(id)
            .cloned()
    }

    /// Accept preference updates only from the browser owning the session.
    pub fn update_interaction(
        &self,
        id: &SessionId,
        browser: &BrowserId,
        policy: bsk_protocol::tools::InteractionPolicy,
    ) {
        let mut guard = self.inner.lock().expect("session registry poisoned");
        if let Some(session) = guard
            .sessions
            .get_mut(id)
            .filter(|s| &s.browser_id == browser)
        {
            session.interaction = Some(policy);
        }
    }

    /// Update a recovered session's `agent_window_id` after Firefox restarts.
    pub fn update_agent_window_id(
        &self,
        id: &SessionId,
        browser: &BrowserId,
        agent_window_id: i64,
    ) {
        let mut guard = self.inner.lock().expect("session registry poisoned");
        if let Some(session) = guard
            .sessions
            .get_mut(id)
            .filter(|s| &s.browser_id == browser)
        {
            session.agent_window_id = Some(agent_window_id);
        }
    }

    pub fn get(&self, id: &SessionId) -> Option<Session> {
        self.inner
            .lock()
            .expect("session registry poisoned")
            .sessions
            .get(id)
            .cloned()
    }

    /// Record accepted or completed tool activity for a live session.
    pub fn touch(&self, id: &SessionId) -> bool {
        let guard = self.inner.lock().expect("session registry poisoned");
        if !guard.sessions.contains_key(id) {
            return false;
        }
        self.last_activity
            .lock()
            .expect("session activity registry poisoned")
            .entry(id.clone())
            .or_default()
            .last_seen = Instant::now();
        true
    }

    /// Hold an in-flight activity lease for `id` across unlocked tool calls,
    /// `operation await`, or `debug wait`, refreshing `last_seen` at both
    /// entry and exit while preventing idle reaping mid-call.
    pub fn begin_activity(self: &Arc<Self>, id: &SessionId) -> Option<SessionActivityGuard> {
        {
            let guard = self.inner.lock().expect("session registry poisoned");
            if !guard.sessions.contains_key(id) {
                return None;
            }
            let mut activity = self
                .last_activity
                .lock()
                .expect("session activity registry poisoned");
            let entry = activity.entry(id.clone()).or_default();
            entry.active_leases = entry.active_leases.saturating_add(1);
            entry.last_seen = Instant::now();
        }
        Some(SessionActivityGuard {
            sessions: Arc::clone(self),
            id: id.clone(),
        })
    }

    /// Only the owning browser can retain a session while a shared page is live.
    /// Ending collaboration starts a fresh idle interval; normal teardown still applies.
    pub fn update_activity(&self, id: &SessionId, browser: &BrowserId, idle_protected: bool) {
        let guard = self.inner.lock().expect("session registry poisoned");
        if !guard
            .sessions
            .get(id)
            .is_some_and(|s| &s.browser_id == browser)
        {
            return;
        }
        let mut activity = self
            .last_activity
            .lock()
            .expect("session activity registry poisoned");
        let entry = activity.entry(id.clone()).or_default();
        entry.idle_protected = idle_protected;
        entry.last_seen = Instant::now();
    }

    /// Return sessions whose last tool activity is at least `idle_for`
    /// old. The caller supplies `now` to keep boundary tests deterministic.
    pub fn idle_ids_at(&self, idle_for: Duration, now: Instant) -> Vec<SessionId> {
        let guard = self.inner.lock().expect("session registry poisoned");
        let activity = self
            .last_activity
            .lock()
            .expect("session activity registry poisoned");
        let starting = self.starting.lock().unwrap();
        guard
            .sessions
            .values()
            .filter(|session| {
                !starting.contains(&session.id)
                    && activity.get(&session.id).is_some_and(|last| {
                        !last.idle_protected
                            && last.active_leases == 0
                            && now.saturating_duration_since(last.last_seen) >= idle_for
                    })
            })
            .map(|session| session.id.clone())
            .collect()
    }

    pub fn ids_for_browser(&self, browser_id: &BrowserId) -> Vec<SessionId> {
        self.inner
            .lock()
            .expect("session registry poisoned")
            .sessions
            .values()
            .filter(|s| &s.browser_id == browser_id)
            .map(|s| s.id.clone())
            .collect()
    }
}

/// Build a deterministic snapshot of every connected browser so the
/// CLI can render the error data table without re-querying the daemon.
/// Sorted by `connected_at_ms` ascending so the oldest connection
/// shows up first (matches the `bsk browsers` output order).
pub fn snapshot_status_entries(
    registry: &BrowserRegistry,
    sessions: &SessionRegistry,
) -> Vec<BrowserStatusEntry> {
    let mut entries: Vec<BrowserStatusEntry> = registry
        .snapshot()
        .into_iter()
        .map(|c| {
            let count = sessions.count_for_browser(&c.id);
            c.status_entry(count)
        })
        .collect();
    entries.sort_by(|a, b| {
        a.connected_at_ms
            .cmp(&b.connected_at_ms)
            .then_with(|| a.instance_id.cmp(&b.instance_id))
    });
    entries
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn next_rpc_id(prefix: &str) -> RpcId {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    let s: String = (0..8)
        .map(|_| {
            let n: u32 = rng.gen_range(0..16);
            char::from_digit(n, 16).unwrap()
        })
        .collect();
    format!("{prefix}-{s}")
}

#[derive(Debug, thiserror::Error)]
pub enum StartSessionError {
    #[error("no browser is currently connected")]
    NoBrowserConnected,
    #[error("more than one browser is online — pass --browser <id-or-label>")]
    MultipleBrowsersOnline {
        /// Snapshot of all currently connected browsers, attached to
        /// the daemon's structured error so the CLI can render a list
        /// hint instead of asking the user to run `bsk browsers` again
        /// (M10.1).
        browsers: Vec<BrowserStatusEntry>,
    },
    #[error("requested browser is not connected")]
    BrowserNotFound {
        /// Snapshot of every currently connected browser, attached to
        /// the daemon's structured error so a selector miss can list
        /// the candidates the caller could have meant instead of
        /// making the caller run `bsk browsers` and retry one instance
        /// after another. Empty when nothing is connected, in which
        /// case no `browsers` payload is emitted at all and the error
        /// keeps its pre-existing wire shape.
        browsers: Vec<BrowserStatusEntry>,
    },
    #[error("label '{label}' matches {} connected browsers", instance_ids.len())]
    AmbiguousBrowserLabel {
        label: String,
        instance_ids: Vec<String>,
    },
    #[error("could not allocate a fresh session id after many tries")]
    IdExhausted,
    #[error("session creation timed out waiting for extension")]
    Timeout,
    #[error("session creation was cancelled")]
    Cancelled,
    #[error("session creation cancellation cleanup failed for {session_id}: {message}")]
    CleanupFailed {
        session_id: SessionId,
        agent_window_id: Option<i64>,
        message: String,
    },
    #[error("extension rejected tool.session_start: {0:?}")]
    ExtensionError(RpcError),
    #[error("transport closed while waiting for extension response")]
    TransportClosed,
    #[error("extension is not responding")]
    ExtensionUnresponsive,
    #[error("daemon is restarting for an update; retry shortly")]
    DaemonRestarting,
}

impl StartSessionError {
    pub fn code(&self) -> &'static str {
        match self {
            StartSessionError::NoBrowserConnected => "no_browser_connected",
            StartSessionError::MultipleBrowsersOnline { .. } => "multiple_browsers_online",
            StartSessionError::BrowserNotFound { .. } => "not_found",
            StartSessionError::AmbiguousBrowserLabel { .. } => "invalid_params",
            StartSessionError::IdExhausted => "protocol_error",
            StartSessionError::Timeout => "timeout",
            StartSessionError::Cancelled => "cancelled",
            StartSessionError::CleanupFailed { .. } => "protocol_error",
            StartSessionError::TransportClosed => "protocol_error",
            StartSessionError::ExtensionUnresponsive => "timeout",
            StartSessionError::DaemonRestarting => "protocol_error",
            StartSessionError::ExtensionError(err) => match err.code {
                bsk_protocol::ErrorCode::Timeout => "timeout",
                bsk_protocol::ErrorCode::Cancelled => "cancelled",
                _ => "protocol_error",
            },
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum StopSessionError {
    #[error("session is not registered")]
    NotFound,
    #[error("session stop is already in progress")]
    Stopping,
    #[error("session already has an unfinished command")]
    SessionBusy,
    #[error("owning browser is no longer connected")]
    BrowserGone,
    #[error("session stop timed out waiting for extension")]
    Timeout,
    #[error("extension rejected tool.session_stop: {0:?}")]
    ExtensionError(RpcError),
    #[error("failed to return borrowed tabs during session stop")]
    ReturnFailures(SessionStopResult),
    #[error("transport closed while waiting for extension response")]
    TransportClosed,
}

/// Cap on collision-retry attempts when picking a fresh [`SessionId`].
/// 64 random draws against the 26⁴ id space caps the probability of a
/// false `IdExhausted` failure at well below 10⁻¹⁵ even with thousands
/// of live sessions.
const SESSION_ID_MAX_RESERVE_ATTEMPTS: u32 = 64;

/// Agent Window creation hints forwarded to the extension on
/// `tool.session_start`. `None` fields keep the extension-side defaults
/// (background window, browser-chosen size).
#[derive(Debug, Default, Clone)]
pub struct AgentWindowOptions {
    pub controller: Option<bsk_protocol::tools::ControllerInfo>,
    /// Opt in to Chrome's shared incognito browsing session.
    pub incognito: bool,
    /// Optional outer size as `(width, height)` CSS pixels.
    pub size: Option<(u32, u32)>,
    /// Optional focus hint (`None` = extension default: background).
    pub focused: Option<bool>,
}

/// Ask the chosen browser to create a fresh Agent Window for a brand-new
/// session id, registering the result on success.
///
/// On success the matching per-session dispatch queue (M6.5,
/// design §5) is also spawned so that subsequent `tool.*` RPCs serialise
/// against this session's Agent Window / ref-store.
#[allow(clippy::too_many_arguments)]
pub async fn start_session(
    registry: &Arc<BrowserRegistry>,
    sessions: &Arc<SessionRegistry>,
    queues: &Arc<ToolQueueRegistry>,
    requested: Option<&str>,
    window: AgentWindowOptions,
    connect_wait: Duration,
    timeout_dur: Duration,
    cancel: Option<AbortToken>,
) -> Result<Session, StartSessionError> {
    start_session_recoverable(
        registry,
        sessions,
        queues,
        requested,
        window,
        connect_wait,
        timeout_dur,
        cancel,
        false,
    )
    .await
}

/// Starting a session creates a window, so the daemon never retries it on
/// the caller's behalf: a reconnect that lands mid-start is reported as
/// such and the agent decides whether to ask again.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn start_session_recoverable(
    registry: &Arc<BrowserRegistry>,
    sessions: &Arc<SessionRegistry>,
    queues: &Arc<ToolQueueRegistry>,
    requested: Option<&str>,
    window: AgentWindowOptions,
    connect_wait: Duration,
    timeout_dur: Duration,
    cancel: Option<AbortToken>,
    preserve_cleanup: bool,
) -> Result<Session, StartSessionError> {
    let selection = registry.select_with_connect_wait(requested, connect_wait);
    tokio::pin!(selection);
    let selected = match cancel.as_ref() {
        Some(token) => tokio::select! {
            biased;
            _ = token.cancelled() => return Err(StartSessionError::Cancelled),
            selected = &mut selection => selected,
        },
        None => selection.await,
    };
    let client: Arc<BrowserClient> = selected.map_err(|e| match e {
        SelectError::NoBrowserConnected => StartSessionError::NoBrowserConnected,
        SelectError::MultipleBrowsersOnline => StartSessionError::MultipleBrowsersOnline {
            browsers: snapshot_status_entries(registry, sessions),
        },
        // A selector miss is the one selection failure that used to
        // carry no candidates, which pushed callers into enumerating
        // `bsk browsers` and retrying instances one by one. Attach the
        // same snapshot `multiple_browsers_online` already uses so the
        // CLI can answer the miss in a single round trip.
        SelectError::NotFound => StartSessionError::BrowserNotFound {
            browsers: snapshot_status_entries(registry, sessions),
        },
        SelectError::AmbiguousLabel {
            label,
            instance_ids,
        } => StartSessionError::AmbiguousBrowserLabel {
            label,
            instance_ids,
        },
    })?;
    if client.is_unresponsive() {
        return Err(StartSessionError::ExtensionUnresponsive);
    }
    let session_id =
        sessions.reserve_id_checked(client.id.clone(), SESSION_ID_MAX_RESERVE_ATTEMPTS, now_ms)?;
    if preserve_cleanup {
        sessions.starting.lock().unwrap().insert(session_id.clone());
    }
    let params = SessionStartParams {
        controller: sessions.set_controller(&session_id, window.controller),
        incognito: window.incognito,
        session_id: session_id.0.clone(),
        browser_instance_id: Some(client.id.0.clone()),
        width: window.size.map(|(width, _)| width),
        height: window.size.map(|(_, height)| height),
        focused: window.focused,
        unattended: false,
    };
    let rpc_id = next_rpc_id("sess-start");
    let request = RequestFrame {
        id: rpc_id.clone(),
        method: bsk_protocol::Method::ToolSessionStart,
        params: Some(serde_json::to_value(&params).unwrap()),
        audit_id: None,
        operation_id: None,
    };
    if cancel.as_ref().is_some_and(AbortToken::is_cancelled) {
        sessions.cancel_reservation(&session_id);
        return Err(StartSessionError::Cancelled);
    }
    // Registering the waiter and sending share the socket's pending lock,
    // so a browser that reconnects here either loses the race (the start
    // is refused before anything is sent) or wins it (the waiter settles
    // at once with the reconnect error) — never both.
    let mut waiter = match client.dispatch(request) {
        Ok(waiter) => waiter,
        Err(err) => {
            sessions.cancel_reservation(&session_id);
            return Err(match err {
                super::browsers::SendError::Terminated(cause) => {
                    StartSessionError::ExtensionError(cause)
                }
                super::browsers::SendError::SinkClosed => StartSessionError::TransportClosed,
            });
        }
    };
    enum StartWaitOutcome {
        Response(bsk_protocol::ResponseFrame),
        WaiterClosed,
        Cancelled,
        Timeout,
    }
    let wait_outcome = match cancel.as_ref() {
        Some(token) => {
            let deadline = tokio::time::sleep(timeout_dur);
            tokio::pin!(deadline);
            tokio::select! {
                biased;
                _ = token.cancelled() => StartWaitOutcome::Cancelled,
                response = &mut waiter => match response {
                    Ok(response) => StartWaitOutcome::Response(response),
                    Err(_) => StartWaitOutcome::WaiterClosed,
                },
                _ = &mut deadline => StartWaitOutcome::Timeout,
            }
        }
        None => match timeout(timeout_dur, &mut waiter).await {
            Ok(Ok(response)) => StartWaitOutcome::Response(response),
            Ok(Err(_)) => StartWaitOutcome::WaiterClosed,
            Err(_) => StartWaitOutcome::Timeout,
        },
    };
    let response = match wait_outcome {
        StartWaitOutcome::Response(response) => response,
        StartWaitOutcome::WaiterClosed => {
            client.pending.lock().unwrap().cancel(&rpc_id);
            if preserve_cleanup {
                return Err(StartSessionError::CleanupFailed {
                    session_id,
                    agent_window_id: None,
                    message: "browser disconnected during start".into(),
                });
            }
            sessions.cancel_reservation(&session_id);
            return Err(StartSessionError::TransportClosed);
        }
        StartWaitOutcome::Cancelled => {
            return Err(finish_aborted_start(
                &client,
                sessions,
                &session_id,
                &rpc_id,
                waiter,
                StartAbortReason::Cancelled,
                preserve_cleanup,
            )
            .await);
        }
        StartWaitOutcome::Timeout => {
            let err = finish_aborted_start(
                &client,
                sessions,
                &session_id,
                &rpc_id,
                waiter,
                StartAbortReason::Timeout,
                preserve_cleanup,
            )
            .await;
            // Judge the connection only after cleanup: the extension may
            // have answered while compensating. A cleanup failure carries
            // the resources the caller still has to reclaim, so only a
            // plain timeout may be restated as a connection diagnosis.
            let unresponsive = client.note_unresponsive_if_silent();
            return Err(match err {
                StartSessionError::Timeout if unresponsive => {
                    StartSessionError::ExtensionUnresponsive
                }
                other => other,
            });
        }
    };
    let start_result = match response.body {
        ResponseBody::Ok(v) => match serde_json::from_value::<SessionStartResult>(v) {
            Ok(parsed) => parsed,
            Err(_) => {
                if preserve_cleanup {
                    sessions.commit_reservation_async(&session_id, None).await;
                    return Err(StartSessionError::CleanupFailed {
                        session_id,
                        agent_window_id: None,
                        message: "invalid tool.session_start payload; cleanup required".into(),
                    });
                }
                sessions.cancel_reservation(&session_id);
                return Err(StartSessionError::ExtensionError(RpcError {
                    code: bsk_protocol::ErrorCode::ProtocolError,
                    message: "invalid tool.session_start payload".into(),
                    data: None,
                }));
            }
        },
        ResponseBody::Err(err) => {
            if preserve_cleanup
                && err.data.as_ref().is_some_and(|d| {
                    d.get("reason").and_then(serde_json::Value::as_str) == Some("cleanup_failed")
                })
            {
                let agent_window_id = err
                    .data
                    .as_ref()
                    .and_then(|d| d.get("resource_id"))
                    .and_then(serde_json::Value::as_i64);
                sessions
                    .commit_reservation_async(&session_id, agent_window_id)
                    .await;
                return Err(StartSessionError::CleanupFailed {
                    session_id,
                    agent_window_id,
                    message: err.message,
                });
            }
            sessions.cancel_reservation(&session_id);
            return Err(StartSessionError::ExtensionError(err));
        }
    };
    {
        let mut guard = sessions.inner.lock().expect("session registry poisoned");
        if let Some(session) = guard.sessions.get_mut(&session_id) {
            session.interaction = session.interaction.or(start_result.interaction);
        }
    }
    let session = sessions
        .commit_reservation_async(&session_id, start_result.agent_window_id)
        .await
        .ok_or_else(|| {
            StartSessionError::ExtensionError(RpcError {
                code: bsk_protocol::ErrorCode::ProtocolError,
                message: "session reservation vanished before commit".into(),
                data: None,
            })
        })?;
    // Spawn the per-session serial dispatch queue *after* commit, atomically
    // guarded against concurrent teardown (browser disconnect / window close)
    // so an already-ended session never gains an orphan worker or loses its
    // `ended` tombstone.
    if !queues.spawn_if_live(session_id.clone()) {
        return Err(StartSessionError::TransportClosed);
    }
    Ok(session)
}

#[derive(Clone, Copy)]
enum StartAbortReason {
    Cancelled,
    Timeout,
}

impl StartAbortReason {
    fn error(self) -> StartSessionError {
        match self {
            Self::Cancelled => StartSessionError::Cancelled,
            Self::Timeout => StartSessionError::Timeout,
        }
    }
}

async fn finish_aborted_start(
    client: &Arc<BrowserClient>,
    sessions: &Arc<SessionRegistry>,
    session_id: &SessionId,
    rpc_id: &RpcId,
    mut waiter: tokio::sync::oneshot::Receiver<bsk_protocol::ResponseFrame>,
    reason: StartAbortReason,
    preserve_cleanup: bool,
) -> StartSessionError {
    if !preserve_cleanup {
        sessions.cancel_reservation(session_id);
    }
    let cancel = Frame::Request(RequestFrame {
        id: format!("cancel-{rpc_id}"),
        method: Method::Cancel,
        params: Some(serde_json::json!({ "rpc_id": rpc_id })),
        audit_id: None,
        operation_id: None,
    });
    if client.sink.send(cancel).is_err() {
        client.pending.lock().unwrap().cancel(rpc_id);
        return if preserve_cleanup {
            StartSessionError::CleanupFailed {
                session_id: session_id.clone(),
                agent_window_id: None,
                message: "browser disconnected before cancellation".into(),
            }
        } else {
            StartSessionError::TransportClosed
        };
    }

    // Managed starts outlive the receiving CLI. Keep the original waiter until
    // the extension settles: an early stop/not_found is not proof that a slow
    // chrome.windows.create cannot still produce a window.
    let settled = if preserve_cleanup {
        Ok((&mut waiter).await)
    } else {
        timeout(CANCEL_CLEANUP_TIMEOUT, &mut waiter).await
    };
    let outcome = match settled {
        Ok(Ok(response)) => match response.body {
            ResponseBody::Err(err)
                if matches!(err.code, ErrorCode::Cancelled | ErrorCode::UserAborted) =>
            {
                reason.error()
            }
            ResponseBody::Err(err) if preserve_cleanup => StartSessionError::CleanupFailed {
                session_id: session_id.clone(),
                agent_window_id: None,
                message: err.message,
            },
            ResponseBody::Err(err) => StartSessionError::ExtensionError(err),
            ResponseBody::Ok(value) => {
                let agent_window_id = serde_json::from_value::<SessionStartResult>(value)
                    .ok()
                    .and_then(|result| result.agent_window_id);
                match rollback_extension_session(client, session_id).await {
                    Ok(()) => reason.error(),
                    Err(message) => StartSessionError::CleanupFailed {
                        session_id: session_id.clone(),
                        agent_window_id,
                        message,
                    },
                }
            }
        },
        Ok(Err(_)) => {
            client.pending.lock().unwrap().cancel(rpc_id);
            if preserve_cleanup {
                StartSessionError::CleanupFailed {
                    session_id: session_id.clone(),
                    agent_window_id: None,
                    message: "browser disconnected during cancellation".into(),
                }
            } else {
                StartSessionError::TransportClosed
            }
        }
        Err(_) => {
            // The cancel frame is already queued behind session_start. Even
            // if chrome.windows.create is still blocked, the extension will
            // observe the aborted signal and compensate before replying.
            client.pending.lock().unwrap().cancel(rpc_id);
            reason.error()
        }
    };
    if preserve_cleanup {
        match &outcome {
            StartSessionError::Cancelled | StartSessionError::Timeout => {
                sessions.cancel_reservation(session_id);
            }
            StartSessionError::CleanupFailed {
                agent_window_id, ..
            } => {
                sessions
                    .commit_reservation_async(session_id, *agent_window_id)
                    .await;
            }
            _ => {}
        }
    }
    outcome
}

/// Budget for `tool.session_stop` rollback after an aborted/timed-out
/// `tool.session_start` completed on the extension. Closing an Agent Window
/// and syncing runtime content scripts (especially on Firefox) can exceed the
/// general 2s tool-cancel cleanup budget; give rollback enough room so we do
/// not strand live Agent Windows under `CleanupFailed`.
const SESSION_START_ROLLBACK_TIMEOUT: Duration = Duration::from_secs(8);

async fn rollback_extension_session(
    client: &Arc<BrowserClient>,
    session_id: &SessionId,
) -> Result<(), String> {
    let rollback_id = next_rpc_id("sess-start-rollback");
    let request = RequestFrame {
        id: rollback_id.clone(),
        method: Method::ToolSessionStop,
        params: Some(
            serde_json::to_value(SessionStopParams {
                session_id: session_id.0.clone(),
            })
            .expect("serialize session_start rollback params"),
        ),
        audit_id: None,
        operation_id: None,
    };
    let waiter = match client.dispatch(request) {
        Ok(waiter) => waiter,
        Err(super::browsers::SendError::Terminated(cause)) => {
            return Err(format!("rollback was not queued: {}", cause.message));
        }
        Err(super::browsers::SendError::SinkClosed) => {
            return Err("browser disconnected before rollback was queued".into());
        }
    };
    let response = match timeout(SESSION_START_ROLLBACK_TIMEOUT, waiter).await {
        Ok(Ok(response)) => response,
        Ok(Err(_)) => return Err("browser disconnected during rollback".into()),
        Err(_) => {
            client.pending.lock().unwrap().cancel(&rollback_id);
            return Err(format!(
                "extension did not finish rollback within {SESSION_START_ROLLBACK_TIMEOUT:?}"
            ));
        }
    };
    match response.body {
        ResponseBody::Ok(value) => {
            let result: SessionStopResult = serde_json::from_value(value)
                .map_err(|err| format!("invalid rollback response: {err}"))?;
            if result.return_failures.is_empty() {
                Ok(())
            } else {
                Err("rollback reported borrowed-tab return failures".into())
            }
        }
        ResponseBody::Err(err) if err.code == ErrorCode::NotFound => Ok(()),
        ResponseBody::Err(err) => Err(format!("rollback failed: {} ({:?})", err.message, err.code)),
    }
}

/// Round-trip `tool.session_stop` to the owning extension without performing
/// local registry teardown. Returns `(result, graceful_audit)` so callers can
/// route all local state cleanup through [`DaemonState::teardown_session`].
pub(super) async fn send_session_stop(
    registry: &Arc<BrowserRegistry>,
    sessions: &Arc<SessionRegistry>,
    queues: &Arc<ToolQueueRegistry>,
    session_id: &SessionId,
    timeout_dur: Duration,
    cancel: Option<AbortToken>,
) -> Result<(SessionStopResult, bool), StopSessionError> {
    if sessions.starting.lock().unwrap().contains(session_id) {
        return Err(StopSessionError::SessionBusy);
    }
    let session = sessions.get(session_id).ok_or(StopSessionError::NotFound)?;
    if registry.get(&session.browser_id).is_none() {
        return Err(StopSessionError::BrowserGone);
    }

    let params = serde_json::to_value(SessionStopParams {
        session_id: session_id.0.clone(),
    })
    .unwrap();
    // Internal callers (idle reaping and shutdown) do not have a CLI-owned
    // token, but still need timeout-driven WS cancellation so a late window
    // close cannot leave daemon state pointing at a vanished session.
    let lifecycle_cancel = Some(cancel.unwrap_or_default());
    match queues
        .dispatch_after_closing(
            session_id,
            bsk_protocol::Method::ToolSessionStop,
            params,
            timeout_dur,
            lifecycle_cancel,
        )
        .await
    {
        Ok(value) => {
            let result = serde_json::from_value::<SessionStopResult>(value).map_err(|_| {
                queues.reopen(session_id);
                StopSessionError::ExtensionError(RpcError {
                    code: bsk_protocol::ErrorCode::ProtocolError,
                    message: "invalid tool.session_stop payload".into(),
                    data: None,
                })
            })?;
            if !result.return_failures.is_empty() {
                queues.reopen(session_id);
                return Err(StopSessionError::ReturnFailures(result));
            }
            Ok((result, true))
        }
        Err(DispatchError::Rpc(err)) => {
            // A legacy extension or an unusual reconnect race may still
            // leave a daemon session after the extension's in-memory
            // SessionManager has reset and now answers `not_found`.
            // Treat that as an authoritative signal that the session is
            // already gone and reconcile our local state instead of
            // leaving an orphan row visible to `bsk session list`
            // (review M4/M5 round 3 I-R3-2).
            if matches!(err.code, bsk_protocol::ErrorCode::NotFound) {
                // The queue can also return not_found before forwarding
                // when a disconnect has already purged the browser or session.
                if registry.get(&session.browser_id).is_none() {
                    return Err(StopSessionError::BrowserGone);
                }
                if sessions.get(session_id).is_none() {
                    return Err(StopSessionError::NotFound);
                }
                tracing::info!(
                    session = %session_id,
                    "session forgotten locally; extension reported not_found (likely SW restart)"
                );
                return Ok((SessionStopResult::default(), false));
            }
            if err.code == bsk_protocol::ErrorCode::Timeout {
                queues.reopen(session_id);
                return Err(StopSessionError::Timeout);
            }
            queues.reopen(session_id);
            Err(StopSessionError::ExtensionError(err))
        }
        Err(DispatchError::SessionNotFound { .. }) => Err(StopSessionError::NotFound),
        Err(DispatchError::SessionStopping) => Err(StopSessionError::Stopping),
        Err(DispatchError::SessionBusy) => Err(StopSessionError::SessionBusy),
        Err(DispatchError::Timeout) => {
            queues.reopen(session_id);
            Err(StopSessionError::Timeout)
        }
        Err(DispatchError::QueueClosed | DispatchError::QueueFull) => {
            queues.reopen(session_id);
            Err(StopSessionError::TransportClosed)
        }
    }
}

/// Tear down a single session id against standalone component registries
/// (retained for isolated queue/session integration tests; production daemon
/// paths call [`DaemonState::stop_session_with_reason`]).
pub async fn stop_session(
    registry: &Arc<BrowserRegistry>,
    sessions: &Arc<SessionRegistry>,
    queues: &Arc<ToolQueueRegistry>,
    interrupts: &Arc<SessionInterruptRegistry>,
    session_id: &SessionId,
    timeout_dur: Duration,
    cancel: Option<AbortToken>,
) -> Result<SessionStopResult, StopSessionError> {
    let (result, graceful_audit) =
        send_session_stop(registry, sessions, queues, session_id, timeout_dur, cancel).await?;
    let audit_status = if graceful_audit {
        "ended"
    } else {
        "interrupted"
    };
    let (_, audit_end) = sessions.teardown_in_memory(
        session_id,
        bsk_protocol::RpcErrorReason::SessionStopped.as_str(),
        audit_status,
    );
    queues.remove(session_id);
    interrupts.drop_session(session_id);
    if let Some(pending) = audit_end {
        let _ = tokio::task::spawn_blocking(move || {
            pending
                .audit
                .finish_session_end(pending.live_id, pending.status)
        })
        .await;
    }
    Ok(result)
}

#[cfg(test)]
mod link_tests {
    use std::sync::Arc;
    use std::time::Duration;

    use bsk_protocol::tools::SessionStartResult;
    use bsk_protocol::{
        ErrorCode, Frame, Method, RequestFrame, ResponseBody, ResponseFrame, RpcError,
    };
    use tokio::sync::mpsc;

    use super::super::browsers::{
        self, BrowserClient, BrowserId, BrowserRegistry, BrowserSink, Liveness, Pending,
    };
    use super::super::queue::ToolQueueRegistry;
    use super::{
        AgentWindowOptions, Session, SessionRegistry, StartSessionError, start_session_recoverable,
    };

    struct Harness {
        browsers: Arc<BrowserRegistry>,
        sessions: Arc<SessionRegistry>,
        queues: Arc<ToolQueueRegistry>,
    }

    impl Harness {
        fn new() -> Self {
            let browsers = Arc::new(BrowserRegistry::new());
            let sessions = Arc::new(SessionRegistry::new());
            let queues = Arc::new(ToolQueueRegistry::new(
                Arc::clone(&browsers),
                Arc::clone(&sessions),
            ));
            Self {
                browsers,
                sessions,
                queues,
            }
        }

        fn connect(
            &self,
            liveness: Liveness,
        ) -> (Arc<BrowserClient>, mpsc::UnboundedReceiver<Frame>) {
            let (tx, rx) = mpsc::unbounded_channel();
            let client = Arc::new(BrowserClient {
                id: BrowserId("browser".into()),
                origin: String::new(),
                engine: bsk_protocol::BrowserEngine::Chromium,
                browser_name: "chrome".into(),
                browser_version: "1".into(),
                extension_version: "0.1.0".into(),
                extension_protocol_version: "2.0".into(),
                label: String::new(),
                sink: BrowserSink { tx },
                pending: std::sync::Mutex::new(Pending::default()),
                generation: browsers::next_browser_generation(),
                connected_at_ms: 0,
                version_skew: false,
                liveness,
                heavy_permits: super::super::browsers::default_heavy_permits(),
                enhance: std::sync::Mutex::new(Default::default()),
            });
            self.browsers.insert(Arc::clone(&client));
            (client, rx)
        }

        fn start(
            &self,
            timeout: Duration,
            preserve_cleanup: bool,
        ) -> tokio::task::JoinHandle<Result<Session, StartSessionError>> {
            let browsers = Arc::clone(&self.browsers);
            let sessions = Arc::clone(&self.sessions);
            let queues = Arc::clone(&self.queues);
            tokio::spawn(async move {
                start_session_recoverable(
                    &browsers,
                    &sessions,
                    &queues,
                    None,
                    AgentWindowOptions {
                        size: None,
                        focused: Some(false),
                        ..Default::default()
                    },
                    Duration::ZERO,
                    timeout,
                    None,
                    preserve_cleanup,
                )
                .await
            })
        }
    }

    /// A heartbeat-capable extension that has been quiet for ten minutes.
    fn silent() -> Liveness {
        let liveness = Liveness::default();
        liveness.mark_heartbeat_seen();
        liveness.__backdate_for_tests(Duration::from_secs(600));
        liveness
    }

    async fn next_request(rx: &mut mpsc::UnboundedReceiver<Frame>) -> RequestFrame {
        match tokio::time::timeout(Duration::from_secs(1), rx.recv())
            .await
            .expect("a frame should reach the socket")
            .expect("socket open")
        {
            Frame::Request(request) => request,
            other => panic!("expected a request, got {other:?}"),
        }
    }

    fn answer(client: &BrowserClient, request: &RequestFrame, body: ResponseBody) {
        let delivered = client.pending.lock().unwrap().resolve(ResponseFrame {
            id: request.id.clone(),
            body,
        });
        assert!(delivered, "{} should still be waiting", request.id);
    }

    async fn start_error(
        start: tokio::task::JoinHandle<Result<Session, StartSessionError>>,
    ) -> StartSessionError {
        tokio::time::timeout(Duration::from_secs(2), start)
            .await
            .expect("the start should settle without waiting out its deadline")
            .expect("start task")
            .expect_err("the start should fail")
    }

    #[tokio::test]
    async fn a_reconnect_mid_start_is_reported_and_never_replayed() {
        let harness = Harness::new();
        let (_first, mut first_rx) = harness.connect(Liveness::default());
        let start = harness.start(Duration::from_secs(30), false);
        assert_eq!(
            next_request(&mut first_rx).await.method,
            Method::ToolSessionStart
        );

        let (_second, mut second_rx) = harness.connect(Liveness::default());

        match start_error(start).await {
            StartSessionError::ExtensionError(err) => assert!(browsers::is_link_failure(&err)),
            other => panic!("expected the reconnect to be reported, got {other:?}"),
        }
        assert!(
            harness.sessions.is_empty(),
            "the reservation must be released"
        );
        assert!(
            second_rx.try_recv().is_err(),
            "creating a window must never be replayed on the new socket"
        );
    }

    #[tokio::test]
    async fn a_disconnect_mid_start_releases_the_caller() {
        let harness = Harness::new();
        let (client, mut rx) = harness.connect(Liveness::default());
        let start = harness.start(Duration::from_secs(30), false);
        next_request(&mut rx).await;

        client.pending.lock().unwrap().close();

        assert!(matches!(
            start_error(start).await,
            StartSessionError::TransportClosed
        ));
        assert!(
            harness.sessions.is_empty(),
            "the reservation must be released"
        );
    }

    #[tokio::test]
    async fn a_silent_plain_timeout_is_reported_as_unresponsive() {
        let harness = Harness::new();
        let (client, mut rx) = harness.connect(silent());
        let start = harness.start(Duration::from_millis(50), false);
        let request = next_request(&mut rx).await;
        assert_eq!(next_request(&mut rx).await.method, Method::Cancel);
        answer(
            &client,
            &request,
            ResponseBody::Err(RpcError {
                code: ErrorCode::Cancelled,
                message: "cancelled".into(),
                data: None,
            }),
        );

        assert!(matches!(
            start_error(start).await,
            StartSessionError::ExtensionUnresponsive
        ));
        assert!(client.is_unresponsive());
    }

    #[tokio::test]
    async fn a_heartbeating_extension_keeps_the_plain_timeout() {
        let harness = Harness::new();
        let liveness = Liveness::default();
        liveness.mark_heartbeat_seen();
        let (client, mut rx) = harness.connect(liveness);
        let start = harness.start(Duration::from_millis(50), false);
        let request = next_request(&mut rx).await;
        next_request(&mut rx).await;
        answer(
            &client,
            &request,
            ResponseBody::Err(RpcError {
                code: ErrorCode::Cancelled,
                message: "cancelled".into(),
                data: None,
            }),
        );

        assert!(matches!(
            start_error(start).await,
            StartSessionError::Timeout
        ));
        assert!(!client.is_unresponsive());
    }

    #[tokio::test]
    async fn a_silent_timeout_keeps_the_cleanup_failure_and_its_window() {
        let harness = Harness::new();
        let (client, mut rx) = harness.connect(silent());
        let start = harness.start(Duration::from_millis(50), true);
        let request = next_request(&mut rx).await;
        assert_eq!(next_request(&mut rx).await.method, Method::Cancel);

        // The window was created after all, and closing it fails.
        answer(
            &client,
            &request,
            ResponseBody::Ok(
                serde_json::to_value(SessionStartResult {
                    interaction: None,
                    agent_window_id: Some(9),
                })
                .unwrap(),
            ),
        );
        let rollback = next_request(&mut rx).await;
        assert_eq!(rollback.method, Method::ToolSessionStop);
        answer(
            &client,
            &rollback,
            ResponseBody::Err(RpcError {
                code: ErrorCode::ProtocolError,
                message: "window close failed".into(),
                data: None,
            }),
        );

        match start_error(start).await {
            StartSessionError::CleanupFailed {
                session_id,
                agent_window_id,
                ..
            } => {
                assert_eq!(agent_window_id, Some(9));
                assert!(
                    harness.sessions.get(&session_id).is_some(),
                    "the session must stay registered so cleanup can be retried"
                );
            }
            other => panic!("the cleanup failure must not be restated, got {other:?}"),
        }
    }
}

#[cfg(test)]
mod controller_color_tests {
    use super::*;
    use bsk_protocol::tools::ControllerInfo;

    #[test]
    fn concurrent_controller_colors_are_distinct_and_remain_stable() {
        let registry = Arc::new(SessionRegistry::new());
        let barrier = Arc::new(std::sync::Barrier::new(6));
        // All of these IDs hash to the same preferred palette entry.
        let workers: Vec<_> = ["aaaa", "aaag", "aaam", "aaas", "aaay", "aabf"]
            .into_iter()
            .map(|id| {
                let id = SessionId(id.into());
                registry.insert(Session {
                    controller: None,
                    interaction: None,
                    id: id.clone(),
                    browser_id: BrowserId("browser".into()),
                    agent_window_id: Some(7),
                    created_at_ms: 1,
                });
                let registry = Arc::clone(&registry);
                let barrier = Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    let controller = registry
                        .set_controller(
                            &id,
                            Some(ControllerInfo {
                                name: "Codex".into(),
                                project: None,
                                color: None,
                            }),
                        )
                        .unwrap();
                    (id, controller.color.unwrap())
                })
            })
            .collect();
        let colors: Vec<_> = workers
            .into_iter()
            .map(|worker| worker.join().unwrap())
            .collect();
        assert_eq!(
            colors
                .iter()
                .map(|(_, color)| color)
                .collect::<HashSet<_>>()
                .len(),
            6
        );
        registry.remove(&colors[0].0);
        for (id, color) in &colors[1..] {
            assert_eq!(
                registry.get(id).unwrap().controller.unwrap().color.as_ref(),
                Some(color)
            );
        }
    }
}

/// Issue #465 §7: when a session stops, dispatches against the dead id
/// must say why it stopped — until the id is reused by a new session.
#[cfg(test)]
mod ended_tombstone_tests {
    use super::{super::browsers::BrowserId, Session, SessionId, SessionRegistry};
    use bsk_protocol::RpcErrorReason;

    fn live_session(id: &str) -> Session {
        Session {
            controller: None,
            interaction: None,
            id: SessionId(id.into()),
            browser_id: BrowserId("browser".into()),
            agent_window_id: Some(7),
            created_at_ms: 1,
        }
    }

    #[test]
    fn tombstone_records_the_stop_reason_until_the_id_is_reused() {
        let registry = SessionRegistry::new();
        registry.insert(live_session("abcd"));

        let removed = registry.remove_with_end_reason(
            &SessionId("abcd".into()),
            RpcErrorReason::SessionIdleTimeout.as_str(),
        );
        assert!(removed.is_some());
        let end = registry
            .end_info(&SessionId("abcd".into()))
            .expect("ended session must keep a tombstone");
        assert_eq!(end.reason, RpcErrorReason::SessionIdleTimeout.as_str());
        assert!(end.ended_unix_ms > 0);

        // A new session reusing the id clears the tombstone: later
        // dispatch errors must describe the *current* session.
        registry.insert(live_session("abcd"));
        assert!(registry.end_info(&SessionId("abcd".into())).is_none());
        registry
            .remove(&SessionId("abcd".into()))
            .expect("live session removed");
        assert!(
            registry.end_info(&SessionId("abcd".into())).is_none(),
            "remove without a reason must not invent a tombstone"
        );
    }

    #[test]
    fn remember_end_only_tombstones_stop_paths_that_opt_in() {
        let registry = SessionRegistry::new();
        registry.insert(live_session("woff"));
        registry.remember_end(
            &SessionId("woff".into()),
            RpcErrorReason::SessionWindowClosed.as_str(),
        );
        assert_eq!(
            registry
                .end_info(&SessionId("woff".into()))
                .expect("tombstone recorded")
                .reason,
            RpcErrorReason::SessionWindowClosed.as_str()
        );
        registry.remove(&SessionId("woff".into()));
    }

    #[test]
    fn tombstones_stay_bounded() {
        let registry = SessionRegistry::new();
        for i in 0..(256 + 32) {
            let id = SessionId(format!("a{i:0>3}"));
            registry.remember_end(&id, RpcErrorReason::BrowserDisconnected.as_str());
        }
        let guarded = registry
            .ended
            .lock()
            .expect("session end registry poisoned");
        assert!(
            guarded.len() <= 256,
            "tombstone map must stay bounded, got {}",
            guarded.len()
        );
    }
}
