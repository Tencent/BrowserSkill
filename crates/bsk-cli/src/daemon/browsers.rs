//! In-memory table of connected extension clients.
//!
//! Each WS connection that completes the handshake registers a
//! [`BrowserClient`] keyed by its `instance_id` (treated as the public
//! BrowserId). Reconnects re-use the same id and replace the previous
//! entry so `bsk status` shows a single row per physical browser.

use std::collections::HashMap;
use std::fmt;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use anyhow::Result;
use bsk_protocol::{ErrorCode, Frame, RequestFrame, ResponseBody, ResponseFrame, RpcError, RpcId};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::{mpsc, oneshot};

use bsk_protocol::enhance::EnhanceState;
use bsk_protocol::system::{BrowserEngine, BrowserStatusEntry};

/// After a daemon cold start the MV3 service worker may take several
/// seconds to wake, discover the WS port, and finish `system.handshake`.
/// `session.start` polls the registry for up to this long before
/// returning `no_browser_connected`.
///
/// Sized to comfortably cover one MV3 keepalive-alarm period (30s, the
/// smallest Chrome allows) plus handshake slack: after a long idle the
/// service worker is only revived on its next alarm tick, so a shorter
/// window would make the first command after idle fail with
/// `no_browser_connected` even though the extension is about to
/// reconnect. Callers that want a snapshot (`bsk status`/`browsers`)
/// pass their own, shorter wait instead of this constant.
pub const EXTENSION_CONNECT_WAIT: Duration = Duration::from_secs(35);

pub const DEFAULT_BROWSER_MAX_HEAVY_CONCURRENCY: usize = 2;

pub fn browser_heavy_concurrency() -> usize {
    std::env::var("BSK_BROWSER_MAX_HEAVY_CONCURRENCY")
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n >= 2)
        .unwrap_or(DEFAULT_BROWSER_MAX_HEAVY_CONCURRENCY)
}

pub fn default_heavy_permits() -> std::sync::Arc<tokio::sync::Semaphore> {
    std::sync::Arc::new(tokio::sync::Semaphore::new(browser_heavy_concurrency()))
}

const EXTENSION_CONNECT_POLL: Duration = Duration::from_millis(50);

/// A connected browser is considered dead if no frame (including the
/// ~20s `system.heartbeat`) has arrived within this window. Set to three
/// missed heartbeats so a briefly-busy service worker (GC, heavy CDP) is
/// not reaped on a single late beat. Used by the liveness reaper to drop
/// half-open connections that never delivered a socket close — e.g. after
/// the OS resumed from sleep and killed the worker.
pub const BROWSER_LIVENESS_TIMEOUT: Duration = Duration::from_secs(60);

/// How often the liveness reaper scans the registry for stale browsers.
pub const BROWSER_LIVENESS_TICK: Duration = Duration::from_secs(15);

/// Silence long enough that a heartbeat-capable extension has missed two
/// of its ~20s beats. One missed beat is ordinary MV3 scheduling jitter,
/// so it must not stand in for a dead control plane; three is already the
/// [`BROWSER_LIVENESS_TIMEOUT`] the reaper uses to drop the registration.
/// Sitting between the two means every browser marked unresponsive is
/// either cleared by its next beat or removed by the reaper.
pub const EXTENSION_SILENCE_BEFORE_UNRESPONSIVE: Duration = Duration::from_secs(40);

/// Process-wide monotonic counter for [`BrowserClient::generation`]. Used
/// by the reconnect-race guard: when an old WS task tears down it only
/// removes itself from the registry if the registry's current
/// `Arc<BrowserClient>` matches the same generation (review M4/M5 round
/// 2 Important #1).
static NEXT_BROWSER_GENERATION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub fn next_browser_generation() -> u64 {
    NEXT_BROWSER_GENERATION.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}

/// Logical identifier of a connected extension.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct BrowserId(pub String);

impl fmt::Display for BrowserId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

/// Outbound channel handle used to push frames to a specific extension.
#[derive(Debug, Clone)]
pub struct BrowserSink {
    pub tx: mpsc::UnboundedSender<Frame>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
#[error("browser sink closed")]
pub struct BrowserSinkClosed;

impl BrowserSink {
    pub fn send(&self, frame: Frame) -> Result<(), BrowserSinkClosed> {
        self.tx.send(frame).map_err(|_| BrowserSinkClosed)
    }
}

/// Pending in-flight RPCs that the daemon is awaiting a response for from
/// a specific browser, keyed by the request's `id`.
///
/// A socket the daemon has abandoned — replaced by a reconnect, or closed —
/// is terminal: its waiters settle at once and every later
/// [`Pending::register`] fails, so no call can queue work onto a connection
/// whose responses would never be read.
#[derive(Debug, Default)]
pub struct Pending {
    waiters: HashMap<RpcId, oneshot::Sender<bsk_protocol::ResponseFrame>>,
    terminated: Option<Termination>,
    /// Cancelled whenever this socket is closed or replaced so the owning
    /// `drive_connection` task stops immediately instead of parking on
    /// `rx.recv()` while holding `Arc<BrowserClient>`.
    closed: super::abort::AbortToken,
}

#[derive(Debug)]
enum Termination {
    Replaced(RpcError),
    Closed,
}

impl Pending {
    pub fn closed_token(&self) -> super::abort::AbortToken {
        self.closed.clone()
    }

    pub fn register(
        &mut self,
        id: RpcId,
    ) -> Result<oneshot::Receiver<bsk_protocol::ResponseFrame>, SendError> {
        match &self.terminated {
            Some(Termination::Replaced(cause)) => return Err(SendError::Terminated(cause.clone())),
            Some(Termination::Closed) => return Err(SendError::SinkClosed),
            None => {}
        }
        let (tx, rx) = oneshot::channel();
        self.waiters.insert(id, tx);
        Ok(rx)
    }

    pub fn resolve(&mut self, frame: bsk_protocol::ResponseFrame) -> bool {
        if let Some(tx) = self.waiters.remove(&frame.id) {
            let _ = tx.send(frame);
            true
        } else {
            false
        }
    }

    /// Drop a registered waiter without delivering a response. Used on
    /// caller-side error/timeout paths so the `HashMap` does not
    /// accumulate stale entries (review M4/M5 I1). The corresponding
    /// `oneshot::Sender` is dropped, which closes its receiver so any
    /// still-pending caller observes a `TransportClosed`-style error.
    pub fn cancel(&mut self, id: &RpcId) {
        self.waiters.remove(id);
    }

    /// A newer socket took over: settle every waiter with `cause` and refuse
    /// later registrations. The first termination wins, so a replaced socket
    /// keeps reporting the reconnect when its own teardown closes it later.
    pub fn terminate(&mut self, cause: RpcError) {
        self.closed.cancel();
        if self.terminated.is_some() {
            return;
        }
        self.terminated = Some(Termination::Replaced(cause.clone()));
        for (id, tx) in std::mem::take(&mut self.waiters) {
            let _ = tx.send(ResponseFrame {
                id,
                body: ResponseBody::Err(cause.clone()),
            });
        }
    }

    /// The socket is gone: drop every waiter so each caller takes its
    /// existing transport-closed path, and refuse later registrations.
    pub fn close(&mut self) {
        self.closed.cancel();
        self.terminated.get_or_insert(Termination::Closed);
        self.waiters.clear();
    }

    #[cfg(test)]
    pub fn waiter_count(&self) -> usize {
        self.waiters.len()
    }
}

/// Why [`BrowserClient::dispatch`] could not hand a request to the browser.
/// Either way the frame never left the daemon.
#[derive(Debug)]
pub enum SendError {
    /// The daemon abandoned this socket; the inner error names the cause.
    Terminated(RpcError),
    /// The socket's writer is gone.
    SinkClosed,
}

pub(crate) fn extension_reconnected_error() -> RpcError {
    RpcError {
        code: ErrorCode::ProtocolError,
        message: "extension reconnected; the previous session is no longer valid".into(),
        data: Some(serde_json::json!({ "reason": "extension_reconnected" })),
    }
}

/// `data` for a call that failed because the extension's connection closed,
/// so the CLI does not blame a protocol mismatch.
pub(crate) fn extension_disconnected_data() -> serde_json::Value {
    serde_json::json!({ "reason": "extension_disconnected" })
}

pub(crate) fn extension_unresponsive_error() -> RpcError {
    RpcError {
        code: ErrorCode::Timeout,
        message: "extension is not responding".into(),
        data: Some(serde_json::json!({ "reason": "extension_unresponsive" })),
    }
}

/// Whether `err` was synthesised by the daemon because the socket carrying
/// the call was abandoned, rather than reported by the extension.
pub(crate) fn is_link_failure(err: &RpcError) -> bool {
    err.data
        .as_ref()
        .and_then(|data| data.get("reason"))
        .and_then(|reason| reason.as_str())
        == Some("extension_reconnected")
}

/// What inbound traffic tells the daemon about one socket.
///
/// The last-seen timestamp, the heartbeat capability and the unresponsive
/// mark move under a single lock. A frame that arrives while a caller is
/// judging silence therefore wins over that older verdict, which a pair of
/// independent atomics could not guarantee whatever their memory ordering.
#[derive(Debug)]
pub struct Liveness(Mutex<LivenessState>);

#[derive(Debug)]
struct LivenessState {
    /// Monotonic timestamp of the most recent inbound frame (any response
    /// or event, including `system.heartbeat`).
    last_seen: Instant,
    /// `true` once this browser has sent at least one `system.heartbeat`.
    /// Silence only means something for a browser that promised to speak
    /// periodically: a pre-heartbeat extension is never reaped and never
    /// marked unresponsive, exactly as before.
    heartbeat_seen: bool,
    /// The socket is still registered, but a call failed after this browser
    /// went quiet for [`EXTENSION_SILENCE_BEFORE_UNRESPONSIVE`]. Cleared by
    /// the next inbound frame.
    unresponsive: bool,
}

impl Default for Liveness {
    fn default() -> Self {
        Self(Mutex::new(LivenessState {
            last_seen: Instant::now(),
            heartbeat_seen: false,
            unresponsive: false,
        }))
    }
}

impl Liveness {
    fn state(&self) -> std::sync::MutexGuard<'_, LivenessState> {
        match self.0.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    /// Record that a frame just arrived: the browser is answering again.
    pub fn touch(&self) {
        let mut state = self.state();
        state.last_seen = Instant::now();
        state.unresponsive = false;
    }

    /// Note that a `system.heartbeat` arrived, opting this browser in to
    /// liveness reaping and to the silence rule below.
    pub fn mark_heartbeat_seen(&self) {
        self.state().heartbeat_seen = true;
    }

    pub fn has_heartbeat(&self) -> bool {
        self.state().heartbeat_seen
    }

    /// How long since the last inbound frame from this browser.
    pub fn idle_for(&self) -> Duration {
        self.state().last_seen.elapsed()
    }

    pub fn is_unresponsive(&self) -> bool {
        self.state().unresponsive
    }

    /// Record what a just-failed call implies about the control plane, and
    /// report whether this browser is unresponsive now. Called for its
    /// diagnostic value only: it never decides a call's own error.
    pub fn note_unresponsive_if_silent(&self) -> bool {
        self.note_unresponsive_after(EXTENSION_SILENCE_BEFORE_UNRESPONSIVE)
    }

    fn note_unresponsive_after(&self, silence: Duration) -> bool {
        let mut state = self.state();
        if state.heartbeat_seen && state.last_seen.elapsed() >= silence {
            state.unresponsive = true;
        }
        state.unresponsive
    }

    /// Test-only hook: pretend the last frame arrived `by` earlier, so the
    /// silence rules can be exercised without sleeping through a real
    /// heartbeat interval. `#[doc(hidden)]` keeps it reachable from the
    /// integration tests under `tests/`.
    #[doc(hidden)]
    pub fn __backdate_for_tests(&self, by: Duration) {
        let mut state = self.state();
        state.last_seen = state.last_seen.checked_sub(by).unwrap_or(state.last_seen);
    }
}

/// Runtime Firefox enhanced-mode snapshot held per connected browser.
#[derive(Debug, Clone, Default)]
pub struct BrowserEnhanceRuntime {
    pub state: EnhanceState,
    pub enhanced: bool,
    pub bidi_mode: Option<String>,
    pub bidi_port: Option<u16>,
    pub enhanced_since_ms: Option<i64>,
}

#[derive(Debug)]
pub struct BrowserClient {
    /// Logical identifier (the extension's self-allocated stable short id
    /// from `chrome.storage.local.bsk_instance_id`, NOT the Chromium
    /// extension id which only flows through the Origin allow-list).
    pub id: BrowserId,
    /// Raw WebSocket Origin header (`chrome-extension://...` or `moz-extension://<uuid>`).
    pub origin: String,
    pub engine: BrowserEngine,
    pub browser_name: String,
    pub browser_version: String,
    pub extension_version: String,
    /// `protocol_version` from the extension handshake.
    pub extension_protocol_version: String,
    pub label: String,
    pub sink: BrowserSink,
    pub pending: Mutex<Pending>,
    /// Monotonic counter assigned at registration time. A reconnect
    /// inserts a new `BrowserClient` under the same `id`; the old WS
    /// driver task only removes itself if the current entry still has
    /// the same generation, otherwise the new connection has taken
    /// over and we leave it alone.
    pub generation: u64,
    /// Unix epoch milliseconds when the registration completed (i.e.
    /// when the WS handshake landed and this client took its slot in
    /// the registry). Surfaces in `BrowserStatusEntry::connected_at_ms`
    /// so `bsk browsers` and the M10.1 `multiple_browsers_online`
    /// error.data can render a stable "online since" hint.
    pub connected_at_ms: i64,
    /// `true` when the peer's `protocol_version` differs from ours
    /// (same major, minor drift). Set during WS handshake (M10.4).
    pub version_skew: bool,
    /// What inbound frames say about this socket: read by the liveness
    /// reaper to drop a silently-dead connection, and by the CLI to tell a
    /// registered browser apart from a browser that still answers.
    pub liveness: Liveness,
    /// Per-browser concurrency pacing for heavy page-inspection/navigation RPCs.
    pub heavy_permits: std::sync::Arc<tokio::sync::Semaphore>,
    /// Mutable Firefox enhanced-mode state reflected in status snapshots.
    pub enhance: Mutex<BrowserEnhanceRuntime>,
}

impl BrowserClient {
    /// Register a waiter for `request` and hand the frame to the socket
    /// while holding the pending lock. A reconnect or close that terminates
    /// this socket therefore lands strictly before (the call fails and
    /// nothing is sent) or strictly after (the waiter settles), never in
    /// between.
    pub fn dispatch(
        &self,
        request: RequestFrame,
    ) -> Result<oneshot::Receiver<bsk_protocol::ResponseFrame>, SendError> {
        let id = request.id.clone();
        let mut pending = self.pending.lock().expect("browser pending poisoned");
        let waiter = pending.register(id.clone())?;
        if self.sink.send(Frame::Request(request)).is_err() {
            pending.cancel(&id);
            return Err(SendError::SinkClosed);
        }
        Ok(waiter)
    }

    /// Token cancelled as soon as this browser connection is closed, evicted,
    /// or replaced by a reconnect.
    pub fn closed_token(&self) -> super::abort::AbortToken {
        self.pending
            .lock()
            .expect("browser pending poisoned")
            .closed_token()
    }

    /// Close this client: fail all pending RPC waiters and signal the owning
    /// WS driver task to stop and release its socket/permit.
    pub fn close(&self) {
        self.pending
            .lock()
            .expect("browser pending poisoned")
            .close();
    }

    /// Record that a frame just arrived from this browser.
    pub fn touch(&self) {
        self.liveness.touch();
    }

    pub fn is_unresponsive(&self) -> bool {
        self.liveness.is_unresponsive()
    }

    pub fn note_unresponsive_if_silent(&self) -> bool {
        self.liveness.note_unresponsive_if_silent()
    }

    pub fn mark_heartbeat_seen(&self) {
        self.liveness.mark_heartbeat_seen();
    }

    /// Whether this browser has ever sent a heartbeat.
    pub fn has_heartbeat(&self) -> bool {
        self.liveness.has_heartbeat()
    }

    /// How long since the last inbound frame from this browser.
    pub fn idle_for(&self) -> Duration {
        self.liveness.idle_for()
    }

    pub fn enhance_snapshot(&self) -> BrowserEnhanceRuntime {
        match self.enhance.lock() {
            Ok(g) => g.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }

    pub fn set_enhance_runtime(&self, runtime: BrowserEnhanceRuntime) {
        match self.enhance.lock() {
            Ok(mut g) => *g = runtime,
            Err(poisoned) => *poisoned.into_inner() = runtime,
        }
    }

    pub fn is_firefox(&self) -> bool {
        self.engine == BrowserEngine::Firefox
    }

    pub fn status_entry(&self, session_count: u32) -> BrowserStatusEntry {
        let enhance = self.enhance_snapshot();
        BrowserStatusEntry {
            instance_id: self.id.0.clone(),
            browser_name: self.browser_name.clone(),
            browser_version: self.browser_version.clone(),
            extension_version: self.extension_version.clone(),
            label: self.label.clone(),
            session_count,
            connected_at_ms: self.connected_at_ms,
            version_skew: self.version_skew,
            extension_protocol_version: self.extension_protocol_version.clone(),
            unresponsive: self.is_unresponsive(),
            engine: Some(self.engine),
            enhanced: enhance.enhanced,
            bidi_mode: enhance.bidi_mode,
            enhance_state: if self.is_firefox() {
                Some(enhance.state)
            } else {
                None
            },
        }
    }
}

/// Why a browser registration was (not) dropped when its socket closed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisconnectDisposition {
    /// This generation owned the entry and it was removed.
    RemovedCurrent,
    /// A newer connection already owns the id; its sessions stay alive.
    ReplacedBy { current_generation: u64 },
    /// The entry was already evicted (liveness reaper or failed reconnect).
    AlreadyAbsent,
}

#[derive(Debug, Default)]
pub struct BrowserRegistry {
    inner: Mutex<HashMap<BrowserId, std::sync::Arc<BrowserClient>>>,
}

impl BrowserRegistry {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(HashMap::new()),
        }
    }

    pub fn insert(&self, client: std::sync::Arc<BrowserClient>) {
        let id = client.id.clone();
        let new_generation = client.generation;
        let replaced = {
            let mut guard = self.inner.lock().expect("browser registry poisoned");
            let replaced = guard.insert(id.clone(), client);
            if let Some(prev) = &replaced {
                tracing::info!(
                    id = %id,
                    old_generation = prev.generation,
                    new_generation,
                    "browser reconnect: replacing previous registration"
                );
            }
            replaced
        };
        // Outside the registry lock: the replaced socket must stop holding
        // callers, and it must never accept another call, but its own
        // teardown still runs and may not touch the new generation.
        if let Some(prev) = replaced {
            prev.pending
                .lock()
                .expect("browser pending poisoned")
                .terminate(extension_reconnected_error());
        }
    }

    /// Remove and terminate any prior registration for `id` ahead of a
    /// reconnect's session purge and audit setup so no new sessions can attach
    /// to the dying socket while the new registration finishes initializing.
    pub fn evict_for_reconnect(&self, id: &BrowserId) -> Option<std::sync::Arc<BrowserClient>> {
        let prev = self.remove(id)?;
        tracing::info!(
            id = %id,
            old_generation = prev.generation,
            "browser reconnect: evicting previous registration"
        );
        prev.pending
            .lock()
            .expect("browser pending poisoned")
            .terminate(extension_reconnected_error());
        Some(prev)
    }

    pub fn remove(&self, id: &BrowserId) -> Option<std::sync::Arc<BrowserClient>> {
        self.inner
            .lock()
            .expect("browser registry poisoned")
            .remove(id)
    }

    /// Drop a disconnecting browser and report why it was (not) removed.
    ///
    /// Session cleanup depends on distinguishing "this generation owned the
    /// registration" from "a newer reconnect owns it" and from "the reaper
    /// already evicted it": the last case leaves no registration behind but
    /// must still purge the sessions the eviction did not clean up.
    pub fn remove_on_disconnect(&self, id: &BrowserId, generation: u64) -> DisconnectDisposition {
        let mut guard = self.inner.lock().expect("browser registry poisoned");
        match guard.get(id) {
            Some(current) if current.generation == generation => {
                guard.remove(id);
                DisconnectDisposition::RemovedCurrent
            }
            Some(current) => DisconnectDisposition::ReplacedBy {
                current_generation: current.generation,
            },
            None => DisconnectDisposition::AlreadyAbsent,
        }
    }

    /// Drop the entry for `id` only if the current registered
    /// [`BrowserClient`] still matches `generation`. Used by WS
    /// drivers on cleanup to avoid clobbering a reconnect that already
    /// took over the same `id` while the old socket was tearing down
    /// (review M4/M5 round 2 Important #1). Returns the removed entry
    /// when a removal actually happened.
    pub fn remove_if_generation_matches(
        &self,
        id: &BrowserId,
        generation: u64,
    ) -> Option<std::sync::Arc<BrowserClient>> {
        let mut guard = self.inner.lock().expect("browser registry poisoned");
        match guard.get(id) {
            Some(current) if current.generation == generation => guard.remove(id),
            _ => None,
        }
    }

    pub fn get(&self, id: &BrowserId) -> Option<std::sync::Arc<BrowserClient>> {
        self.inner
            .lock()
            .expect("browser registry poisoned")
            .get(id)
            .cloned()
    }

    pub fn snapshot(&self) -> Vec<std::sync::Arc<BrowserClient>> {
        let guard = self.inner.lock().expect("browser registry poisoned");
        guard.values().cloned().collect()
    }

    /// Return every heartbeat-capable browser whose last inbound frame is
    /// older than `threshold`. Browsers that have never sent a heartbeat
    /// (legacy extensions) are excluded so the reaper never drops a
    /// live-but-idle connection it cannot probe. The caller is
    /// responsible for dropping the returned entries (via
    /// [`Self::remove_if_generation_matches`]) and purging their sessions
    /// — done outside the lock so session teardown never blocks the
    /// registry.
    pub fn stale_browsers(&self, threshold: Duration) -> Vec<std::sync::Arc<BrowserClient>> {
        let guard = self.inner.lock().expect("browser registry poisoned");
        guard
            .values()
            .filter(|c| c.has_heartbeat() && c.idle_for() >= threshold)
            .cloned()
            .collect()
    }

    pub fn len(&self) -> usize {
        self.inner.lock().expect("browser registry poisoned").len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Poll until at least one browser is registered or `connect_wait` elapses.
    /// Returns immediately when the registry is already non-empty.
    pub async fn wait_for_any_connected(&self, connect_wait: Duration) {
        if connect_wait.is_zero() || !self.is_empty() {
            return;
        }
        let deadline = Instant::now() + connect_wait;
        loop {
            if !self.is_empty() {
                return;
            }
            if Instant::now() >= deadline {
                return;
            }
            tokio::time::sleep(EXTENSION_CONNECT_POLL).await;
        }
    }

    /// Pick the only connected browser when exactly one is online, or
    /// match a specific id / label when supplied. Returns an error code
    /// aligned with §4.5.
    ///
    /// Lookup precedence when `requested` is `Some(value)`:
    /// 1. Exact `instance_id` match — returns immediately. Instance ids
    ///    are opaque hex strings allocated by the extension; collisions
    ///    with a user label are vanishingly unlikely but if both
    ///    matched we still prefer the id (M10.1).
    /// 2. Exact, case-sensitive `label` match against non-empty labels.
    ///    A single match returns that client; multiple matches surface
    ///    [`SelectError::AmbiguousLabel`] so the CLI can prompt the
    ///    user to disambiguate by `instance_id`.
    /// 3. Otherwise [`SelectError::NotFound`].
    pub fn select(
        &self,
        requested: Option<&str>,
    ) -> Result<std::sync::Arc<BrowserClient>, SelectError> {
        let guard = self.inner.lock().expect("browser registry poisoned");
        match requested {
            Some(needle) if !needle.is_empty() => {
                if let Some(client) = guard.get(&BrowserId(needle.to_string())) {
                    return Ok(client.clone());
                }
                let label_matches: Vec<std::sync::Arc<BrowserClient>> = guard
                    .values()
                    .filter(|c| !c.label.is_empty() && c.label == needle)
                    .cloned()
                    .collect();
                match label_matches.len() {
                    0 => Err(SelectError::NotFound),
                    1 => Ok(label_matches.into_iter().next().unwrap()),
                    _ => Err(SelectError::AmbiguousLabel {
                        label: needle.to_string(),
                        instance_ids: label_matches.into_iter().map(|c| c.id.0.clone()).collect(),
                    }),
                }
            }
            Some(_) | None => {
                let mut iter = guard.values();
                let Some(first) = iter.next() else {
                    return Err(SelectError::NoBrowserConnected);
                };
                if iter.next().is_some() {
                    return Err(SelectError::MultipleBrowsersOnline);
                }
                Ok(first.clone())
            }
        }
    }

    /// Like [`BrowserRegistry::select`] but retries while no matching
    /// browser is registered yet, so a freshly started daemon can wait
    /// for the extension to finish its WS handshake.
    pub async fn select_with_connect_wait(
        &self,
        requested: Option<&str>,
        connect_wait: Duration,
    ) -> Result<std::sync::Arc<BrowserClient>, SelectError> {
        let deadline = Instant::now() + connect_wait;
        loop {
            match self.select(requested) {
                Ok(client) => return Ok(client),
                Err(SelectError::NoBrowserConnected) => {
                    if Instant::now() >= deadline {
                        return self.select(requested);
                    }
                    tokio::time::sleep(EXTENSION_CONNECT_POLL).await;
                }
                // Only wait for a missing selector while no browser has
                // registered yet (cold start). If other browsers are
                // already online, an unknown id/label is a real miss.
                Err(SelectError::NotFound) if self.is_empty() => {
                    if Instant::now() >= deadline {
                        return self.select(requested);
                    }
                    tokio::time::sleep(EXTENSION_CONNECT_POLL).await;
                }
                Err(err) => return Err(err),
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SelectError {
    NoBrowserConnected,
    MultipleBrowsersOnline,
    NotFound,
    /// The supplied label matches more than one connected browser.
    /// The CLI rendering layer surfaces the candidate `instance_ids`
    /// so the user can rerun with an unambiguous selector.
    AmbiguousLabel {
        label: String,
        instance_ids: Vec<String>,
    },
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_client(id: &str, label: &str) -> std::sync::Arc<BrowserClient> {
        connected_client(id, label).0
    }

    /// Keeps the socket's receiver alive so a test can assert exactly which
    /// frames reached the connection.
    fn connected_client(
        id: &str,
        label: &str,
    ) -> (
        std::sync::Arc<BrowserClient>,
        mpsc::UnboundedReceiver<Frame>,
    ) {
        let (tx, rx) = mpsc::unbounded_channel::<Frame>();
        let client = std::sync::Arc::new(BrowserClient {
            id: BrowserId(id.into()),
            origin: String::new(),
            engine: BrowserEngine::Chromium,
            browser_name: "chrome".into(),
            browser_version: "131".into(),
            extension_version: "0.1.0-dev.0".into(),
            extension_protocol_version: "2.0".into(),
            label: label.into(),
            sink: BrowserSink { tx },
            pending: Mutex::new(Pending::default()),
            generation: next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: Liveness::default(),
            heavy_permits: default_heavy_permits(),
            enhance: Mutex::new(BrowserEnhanceRuntime::default()),
        });
        (client, rx)
    }

    fn client_with_generation(id: &str, generation: u64) -> std::sync::Arc<BrowserClient> {
        let (tx, _rx) = mpsc::unbounded_channel::<Frame>();
        std::sync::Arc::new(BrowserClient {
            id: BrowserId(id.into()),
            browser_name: "chrome".into(),
            browser_version: "131".into(),
            engine: bsk_protocol::BrowserEngine::Chromium,
            origin: String::new(),
            extension_version: "0.1.0-dev.0".into(),
            extension_protocol_version: "2.0".into(),
            label: String::new(),
            sink: BrowserSink { tx },
            pending: Mutex::new(Pending::default()),
            generation,
            connected_at_ms: 0,
            version_skew: false,
            liveness: Liveness::default(),
            heavy_permits: default_heavy_permits(),
            enhance: Mutex::new(BrowserEnhanceRuntime::default()),
        })
    }

    #[test]
    fn remove_on_disconnect_reports_removed_current() {
        let reg = BrowserRegistry::new();
        reg.insert(client_with_generation("b1", 7));

        assert_eq!(
            reg.remove_on_disconnect(&BrowserId("b1".into()), 7),
            DisconnectDisposition::RemovedCurrent
        );
        assert!(reg.get(&BrowserId("b1".into())).is_none());
    }

    #[test]
    fn remove_on_disconnect_keeps_newer_registration() {
        let reg = BrowserRegistry::new();
        reg.insert(client_with_generation("b1", 7));
        reg.insert(client_with_generation("b1", 8));

        assert_eq!(
            reg.remove_on_disconnect(&BrowserId("b1".into()), 7),
            DisconnectDisposition::ReplacedBy {
                current_generation: 8
            }
        );
        let current = reg.get(&BrowserId("b1".into())).expect("newer entry stays");
        assert_eq!(current.generation, 8);
    }

    #[test]
    fn remove_on_disconnect_reports_already_absent() {
        let reg = BrowserRegistry::new();

        assert_eq!(
            reg.remove_on_disconnect(&BrowserId("b1".into()), 7),
            DisconnectDisposition::AlreadyAbsent
        );
    }

    #[test]
    fn remove_if_generation_matches_still_ignores_newer_registration() {
        let reg = BrowserRegistry::new();
        reg.insert(client_with_generation("b1", 7));
        reg.insert(client_with_generation("b1", 8));

        assert!(
            reg.remove_if_generation_matches(&BrowserId("b1".into()), 7)
                .is_none()
        );
        assert!(
            reg.remove_if_generation_matches(&BrowserId("b1".into()), 8)
                .is_some()
        );
    }

    #[test]
    fn select_none_with_zero_browsers_is_no_browser_connected() {
        let reg = BrowserRegistry::new();
        match reg.select(None) {
            Err(SelectError::NoBrowserConnected) => {}
            other => panic!("expected NoBrowserConnected, got {other:?}"),
        }
    }

    #[test]
    fn select_none_with_two_browsers_is_multiple() {
        let reg = BrowserRegistry::new();
        reg.insert(fake_client("a", ""));
        reg.insert(fake_client("b", ""));
        match reg.select(None) {
            Err(SelectError::MultipleBrowsersOnline) => {}
            other => panic!("expected MultipleBrowsersOnline, got {other:?}"),
        }
    }

    #[test]
    fn select_by_instance_id_returns_match() {
        let reg = BrowserRegistry::new();
        reg.insert(fake_client("alpha", "Personal"));
        reg.insert(fake_client("beta", "Work"));
        let picked = reg.select(Some("alpha")).expect("alpha should match");
        assert_eq!(picked.id, BrowserId("alpha".into()));
    }

    #[test]
    fn select_by_unique_label_returns_match() {
        let reg = BrowserRegistry::new();
        reg.insert(fake_client("alpha", "Personal"));
        reg.insert(fake_client("beta", "Work"));
        let picked = reg.select(Some("Work")).expect("Work label should match");
        assert_eq!(picked.id, BrowserId("beta".into()));
    }

    #[test]
    fn select_by_unknown_string_is_not_found() {
        let reg = BrowserRegistry::new();
        reg.insert(fake_client("alpha", "Personal"));
        match reg.select(Some("nope")) {
            Err(SelectError::NotFound) => {}
            other => panic!("expected NotFound, got {other:?}"),
        }
    }

    #[test]
    fn select_by_ambiguous_label_lists_candidates() {
        let reg = BrowserRegistry::new();
        reg.insert(fake_client("alpha", "Shared"));
        reg.insert(fake_client("beta", "Shared"));
        match reg.select(Some("Shared")) {
            Err(SelectError::AmbiguousLabel {
                label,
                instance_ids,
            }) => {
                assert_eq!(label, "Shared");
                assert_eq!(instance_ids.len(), 2);
                let set: std::collections::HashSet<&str> =
                    instance_ids.iter().map(String::as_str).collect();
                assert!(set.contains("alpha"));
                assert!(set.contains("beta"));
            }
            other => panic!("expected AmbiguousLabel, got {other:?}"),
        }
    }

    #[test]
    fn select_prefers_instance_id_over_label_when_both_match() {
        let reg = BrowserRegistry::new();
        reg.insert(fake_client("alpha", "alpha"));
        reg.insert(fake_client("beta", "alpha"));
        // Even though "alpha" also occurs as label on beta, the
        // exact instance_id match wins so the user always gets the
        // browser they pointed at directly.
        let picked = reg.select(Some("alpha")).expect("instance id wins");
        assert_eq!(picked.id, BrowserId("alpha".into()));
    }

    #[test]
    fn select_ignores_empty_labels() {
        let reg = BrowserRegistry::new();
        reg.insert(fake_client("alpha", ""));
        reg.insert(fake_client("beta", ""));
        match reg.select(Some("")) {
            Err(SelectError::MultipleBrowsersOnline) => {}
            other => panic!("expected MultipleBrowsersOnline for empty needle, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn select_with_connect_wait_times_out_when_no_browser_arrives() {
        let reg = BrowserRegistry::new();
        let started = Instant::now();
        match reg
            .select_with_connect_wait(None, Duration::from_millis(120))
            .await
        {
            Err(SelectError::NoBrowserConnected) => {}
            other => panic!("expected NoBrowserConnected, got {other:?}"),
        }
        assert!(
            started.elapsed() >= Duration::from_millis(100),
            "should wait before failing"
        );
    }

    #[tokio::test]
    async fn select_with_connect_wait_succeeds_when_browser_registers_late() {
        let reg = std::sync::Arc::new(BrowserRegistry::new());
        let reg_bg = reg.clone();
        let waiter = tokio::spawn(async move {
            reg_bg
                .select_with_connect_wait(None, Duration::from_millis(500))
                .await
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        reg.insert(fake_client("late", ""));
        let picked = waiter.await.expect("join").expect("browser should appear");
        assert_eq!(picked.id, BrowserId("late".into()));
    }

    #[tokio::test]
    async fn select_with_connect_wait_does_not_wait_on_multiple_browsers() {
        let reg = BrowserRegistry::new();
        reg.insert(fake_client("a", ""));
        reg.insert(fake_client("b", ""));
        let started = Instant::now();
        match reg
            .select_with_connect_wait(None, Duration::from_secs(1))
            .await
        {
            Err(SelectError::MultipleBrowsersOnline) => {}
            other => panic!("expected MultipleBrowsersOnline, got {other:?}"),
        }
        assert!(
            started.elapsed() < Duration::from_millis(50),
            "ambiguous selection should fail immediately"
        );
    }

    #[tokio::test]
    async fn select_with_connect_wait_waits_for_requested_instance_id() {
        let reg = std::sync::Arc::new(BrowserRegistry::new());
        let reg_bg = reg.clone();
        let waiter = tokio::spawn(async move {
            reg_bg
                .select_with_connect_wait(Some("target"), Duration::from_millis(500))
                .await
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        reg.insert(fake_client("target", "Work"));
        reg.insert(fake_client("other", "Work"));
        let picked = waiter.await.expect("join").expect("target should appear");
        assert_eq!(picked.id, BrowserId("target".into()));
    }

    #[tokio::test]
    async fn select_with_connect_wait_does_not_wait_on_not_found_when_browsers_online() {
        let reg = BrowserRegistry::new();
        reg.insert(fake_client("alpha", "Personal"));
        let started = Instant::now();
        match reg
            .select_with_connect_wait(Some("missing"), Duration::from_secs(1))
            .await
        {
            Err(SelectError::NotFound) => {}
            other => panic!("expected NotFound, got {other:?}"),
        }
        assert!(
            started.elapsed() < Duration::from_millis(50),
            "unknown selector with browsers online should fail immediately"
        );
    }

    #[tokio::test]
    async fn wait_for_any_connected_returns_when_browser_registers_late() {
        let reg = std::sync::Arc::new(BrowserRegistry::new());
        let reg_bg = reg.clone();
        let waiter = tokio::spawn(async move {
            reg_bg
                .wait_for_any_connected(Duration::from_millis(500))
                .await;
        });
        tokio::time::sleep(Duration::from_millis(80)).await;
        reg.insert(fake_client("late", ""));
        waiter.await.expect("join");
        assert_eq!(reg.len(), 1);
    }

    #[test]
    fn touch_resets_idle_for() {
        let client = fake_client("a", "");
        // Force the last_seen well into the past, then touch.
        client
            .liveness
            .__backdate_for_tests(Duration::from_secs(120));
        assert!(client.idle_for() >= Duration::from_secs(120));
        client.touch();
        assert!(client.idle_for() < Duration::from_secs(1));
    }

    #[test]
    fn stale_browsers_reports_only_silent_heartbeat_capable_connections() {
        let reg = BrowserRegistry::new();
        let fresh = fake_client("fresh", "");
        fresh.mark_heartbeat_seen();
        let stale = fake_client("stale", "");
        stale.mark_heartbeat_seen();
        stale.liveness.__backdate_for_tests(Duration::from_secs(90));
        reg.insert(fresh);
        reg.insert(stale);

        let stale_ids: Vec<String> = reg
            .stale_browsers(Duration::from_secs(60))
            .into_iter()
            .map(|c| c.id.0.clone())
            .collect();
        assert_eq!(stale_ids, vec!["stale".to_string()]);
    }

    #[test]
    fn stale_browsers_never_reaps_a_browser_that_never_sent_a_heartbeat() {
        // A legacy extension that predates the heartbeat must fall back
        // to socket-close detection, never liveness reaping — even when
        // it has been silent well past the threshold.
        let reg = BrowserRegistry::new();
        let legacy = fake_client("legacy", "");
        legacy
            .liveness
            .__backdate_for_tests(Duration::from_secs(600));
        reg.insert(legacy);

        assert!(
            reg.stale_browsers(Duration::from_secs(60)).is_empty(),
            "a browser that never heartbeated must not be reaped"
        );
    }

    #[tokio::test]
    async fn wait_for_any_connected_skips_when_already_populated() {
        let reg = BrowserRegistry::new();
        reg.insert(fake_client("a", ""));
        let started = Instant::now();
        reg.wait_for_any_connected(Duration::from_secs(1)).await;
        assert!(
            started.elapsed() < Duration::from_millis(50),
            "should return immediately when browsers already connected"
        );
    }

    #[tokio::test]
    async fn replacing_a_registration_settles_pending_calls_immediately() {
        let reg = BrowserRegistry::new();
        let first = fake_client("same", "");
        reg.insert(std::sync::Arc::clone(&first));
        let waiter = first
            .pending
            .lock()
            .unwrap()
            .register("inflight".to_string())
            .expect("a live socket accepts a call");

        reg.insert(fake_client("same", ""));

        let frame = waiter.await.expect("replaced client settles the waiter");
        match frame.body {
            ResponseBody::Err(err) => assert!(is_link_failure(&err)),
            other => panic!("expected reconnect error, got {other:?}"),
        }
        assert_eq!(first.pending.lock().unwrap().waiter_count(), 0);
        assert_ne!(
            reg.get(&BrowserId("same".into())).unwrap().generation,
            first.generation
        );
    }

    #[test]
    fn a_replaced_socket_refuses_every_later_call() {
        let reg = BrowserRegistry::new();
        let (first, mut socket) = connected_client("same", "");
        reg.insert(std::sync::Arc::clone(&first));
        reg.insert(fake_client("same", ""));

        // A caller that resolved the old client before the replacement and
        // only reaches `dispatch` afterwards must fail without sending.
        let refused = first
            .dispatch(RequestFrame {
                id: "late".into(),
                method: bsk_protocol::Method::ToolSnapshot,
                params: None,
                audit_id: None,
                operation_id: None,
            })
            .expect_err("a replaced socket must not accept a new call");
        match refused {
            SendError::Terminated(err) => assert!(is_link_failure(&err)),
            other => panic!("expected the reconnect cause, got {other:?}"),
        }
        assert_eq!(first.pending.lock().unwrap().waiter_count(), 0);
        assert!(
            socket.try_recv().is_err(),
            "no frame may reach a terminated socket"
        );
    }

    #[test]
    fn a_replaced_socket_keeps_reporting_the_reconnect_after_its_teardown() {
        let client = fake_client("same", "");
        {
            let mut pending = client.pending.lock().unwrap();
            pending.terminate(extension_reconnected_error());
            pending.close();
        }
        match client.pending.lock().unwrap().register("later".to_string()) {
            Err(SendError::Terminated(err)) => assert!(is_link_failure(&err)),
            other => panic!("expected the reconnect cause, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_closed_socket_drops_its_waiters_and_refuses_later_calls() {
        let (client, mut socket) = connected_client("gone", "");
        let waiter = client
            .dispatch(RequestFrame {
                id: "inflight".into(),
                method: bsk_protocol::Method::ToolSnapshot,
                params: None,
                audit_id: None,
                operation_id: None,
            })
            .expect("a live socket accepts a call");
        assert!(socket.try_recv().is_ok());

        client.pending.lock().unwrap().close();

        assert!(
            waiter.await.is_err(),
            "a closed socket must release its caller instead of leaving it to time out"
        );
        let refused = client
            .dispatch(RequestFrame {
                id: "late".into(),
                method: bsk_protocol::Method::ToolSnapshot,
                params: None,
                audit_id: None,
                operation_id: None,
            })
            .expect_err("a closed socket must not accept a new call");
        assert!(matches!(refused, SendError::SinkClosed));
        assert!(socket.try_recv().is_err());
        assert_eq!(client.pending.lock().unwrap().waiter_count(), 0);
    }

    #[test]
    fn silence_marks_only_heartbeat_capable_browsers_and_any_frame_clears_it() {
        let client = fake_client("a", "");

        // A browser that never promised periodic frames is never judged on
        // silence, however long it has been quiet.
        client
            .liveness
            .__backdate_for_tests(Duration::from_secs(600));
        assert!(!client.note_unresponsive_if_silent());
        assert!(!client.is_unresponsive());

        client.mark_heartbeat_seen();
        assert!(client.note_unresponsive_if_silent());
        assert!(client.is_unresponsive());
        assert!(client.status_entry(0).unresponsive);

        // Recovery needs nothing but a frame; the next heartbeat is enough.
        client.touch();
        assert!(!client.is_unresponsive());
        assert!(!client.status_entry(0).unresponsive);
    }

    #[test]
    fn a_short_gap_is_a_slow_command_not_a_dead_control_plane() {
        let client = fake_client("a", "");
        client.mark_heartbeat_seen();
        client
            .liveness
            .__backdate_for_tests(EXTENSION_SILENCE_BEFORE_UNRESPONSIVE - Duration::from_secs(1));
        assert!(!client.note_unresponsive_if_silent());
        assert!(!client.is_unresponsive());
    }

    #[test]
    fn a_frame_that_lands_during_the_call_wins_over_the_silence_verdict() {
        // `touch()` and the silence rule share one lock, so a heartbeat that
        // arrives while a caller is failing cannot be overwritten by that
        // caller's older observation.
        let client = fake_client("a", "");
        client.mark_heartbeat_seen();
        client
            .liveness
            .__backdate_for_tests(Duration::from_secs(600));
        client.touch();
        assert!(!client.note_unresponsive_if_silent());
        assert!(!client.is_unresponsive());
    }
}
