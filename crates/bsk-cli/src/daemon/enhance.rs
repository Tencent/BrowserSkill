//! Firefox Enhanced-Mode Coordinator (`EnhanceCoordinator`, R-08/R-09/R-11/R-12/R-14).
//!
//! Owns the per-browser enhanced-mode state machine (Section 5), restart grace
//! period (7.4), concurrent enhance deduplication (D9), BiDi long-lived sessions
//! (7.13), `tab_id <-> browsingContext` maps (7.7), cross-restart tab ID mapping,
//! `bidi.send` / `bidi.event` bridging (R-11), and AMO-compliant daemon-side
//! `tool.evaluate` over BiDi `script.evaluate` (D3).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bsk_protocol::enhance::{
    BidiEventPayload, BidiSendParams, BidiSendResult, BrowserEnhanceAwaitParams,
    BrowserEnhanceAwaitResult, BrowserEnhanceParams, BrowserEnhanceProgressEvent,
    BrowserEnhanceResult, BrowserEnhanceStatusParams, BrowserEnhanceStatusResult,
    BrowserRestoreNormalParams, BrowserRestoreNormalResult, EnhanceAffectedSession,
    EnhanceConsentAction, EnhanceConsentRequestParams, EnhanceConsentResult, EnhancePrepareParams,
    EnhancePrepareResult, EnhanceRecoverParams, EnhanceRecoverResult, EnhanceState,
    EnhanceTabManifest,
};
use bsk_protocol::tools::{EvaluateParams, EvaluateResult};
use bsk_protocol::{
    ErrorCode, EventFrame, Frame, Method, RequestFrame, ResponseBody, RpcError,
    RpcErrorReason,
};
use serde_json::{Map, Value, json};
use tokio::sync::watch;
use tracing::{debug, info, warn};

use super::bidi::{BidiClient, BidiConnectError, ContextMap};
use super::browsers::{BrowserClient, BrowserEnhanceRuntime, BrowserId, SelectError};
use super::firefox::journal::{FirefoxRestartJournal, clear_journal, load_journal, save_journal};
use super::firefox::launch::{probe_bidi_server, spawn_firefox_detached, wait_for_bidi_server};
use super::firefox::locate::{FirefoxInstanceInfo, locate_firefox_for_origin};
use super::firefox::privacy::inspect_profile_privacy;
use super::firefox::quit::quit_firefox_gracefully;
use super::firefox::user_js::{
    drop_resume_once_keep_recommended, remove_marker_block, write_prepare_block,
};
use super::sessions::SessionId;
use super::state::DaemonState;

/// Hard upper bound for `browser.enhance_await` and restart grace period (Section 5 / 7.4).
pub const MAX_ENHANCE_GRACE: Duration = Duration::from_secs(180);
/// User consent prompt timeout (Section 2).
const CONSENT_TIMEOUT_MS: u32 = 120_000;
/// Graceful Firefox exit wait before rolling back with `RestartBlocked`.
const QUIT_TIMEOUT: Duration = Duration::from_secs(15);
/// BiDi server startup wait after relaunch.
const BIDI_CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// Extension reconnect wait during `recovering`.
const EXTENSION_RECONNECT_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Debug, Clone)]
struct EnhanceOutcome {
    state: EnhanceState,
    enhanced: bool,
    bidi_port: Option<u16>,
    affected_sessions: Vec<String>,
    error: Option<RpcError>,
}

struct BrowserEnhanceRecord {
    state: EnhanceState,
    enhance_id: Option<String>,
    enhanced_since_ms: Option<i64>,
    degraded_reason: Option<String>,
    grace_until: Option<Instant>,
    profile_dir: Option<PathBuf>,
    executable: Option<PathBuf>,
    original_args: Vec<String>,
    manifest: Option<EnhanceTabManifest>,
    bidi: Option<Arc<BidiClient>>,
    context_map: Arc<ContextMap>,
    /// Stable external `old_tab_id -> current_tab_id` after restart (7.4).
    tab_id_remap: HashMap<i64, i64>,
    affected_sessions: Vec<String>,
    watcher: Option<watch::Sender<Option<EnhanceOutcome>>>,
}

impl Default for BrowserEnhanceRecord {
    fn default() -> Self {
        Self {
            state: EnhanceState::Unavailable,
            enhance_id: None,
            enhanced_since_ms: None,
            degraded_reason: None,
            grace_until: None,
            profile_dir: None,
            executable: None,
            original_args: Vec::new(),
            manifest: None,
            bidi: None,
            context_map: Arc::new(ContextMap::new()),
            tab_id_remap: HashMap::new(),
            affected_sessions: Vec::new(),
            watcher: None,
        }
    }
}

impl std::fmt::Debug for BrowserEnhanceRecord {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BrowserEnhanceRecord")
            .field("state", &self.state)
            .field("enhance_id", &self.enhance_id)
            .field("enhanced_since_ms", &self.enhanced_since_ms)
            .field("degraded_reason", &self.degraded_reason)
            .finish()
    }
}

#[derive(Debug)]
pub struct EnhanceCoordinator {
    records: Mutex<HashMap<BrowserId, BrowserEnhanceRecord>>,
    enhance_index: Mutex<HashMap<String, BrowserId>>,
    journal_path: Option<PathBuf>,
}

impl Default for EnhanceCoordinator {
    fn default() -> Self {
        Self::new(super::paths::firefox_restart_journal_path().ok())
    }
}

impl EnhanceCoordinator {
    pub fn new(journal_path: Option<PathBuf>) -> Self {
        let coord = Self {
            records: Mutex::new(HashMap::new()),
            enhance_index: Mutex::new(HashMap::new()),
            journal_path,
        };
        coord.recover_from_journal_on_startup();
        coord
    }

    /// Clean up any leftover `user.js` marker block if the previous daemon
    /// crashed mid-restart (Section 5).
    fn recover_from_journal_on_startup(&self) {
        let Some(path) = self.journal_path.as_deref() else {
            return;
        };
        let Some(journal) = load_journal(path) else {
            return;
        };
        warn!(
            enhance_id = %journal.enhance_id,
            state = ?journal.state,
            profile = %journal.profile_dir.display(),
            "found unfinished Firefox restart journal on daemon startup; cleaning up user.js marker"
        );
        if let Err(err) = remove_marker_block(&journal.profile_dir) {
            warn!(%err, "failed to clean user.js marker during startup journal recovery");
        }
        clear_journal(path);
    }

    /// True while a Firefox browser is inside its restart grace period (`preparing`..`recovering`),
    /// so WS disconnect does NOT purge its live sessions (7.4).
    pub fn is_in_restart_grace(&self, browser_id: &BrowserId) -> bool {
        let guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(browser_id).is_some_and(|rec| {
            rec.grace_until.is_some_and(|deadline| Instant::now() < deadline)
        })
    }

    /// Resolve a stable external tab ID to its post-restart physical Firefox tab ID (7.4).
    pub fn resolve_tab_id(&self, browser_id: &BrowserId, tab_id: i64) -> i64 {
        let guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(browser_id)
            .and_then(|rec| rec.tab_id_remap.get(&tab_id).copied())
            .unwrap_or(tab_id)
    }

    /// Map a post-restart physical Firefox tab ID back to its stable external tab ID (7.4).
    pub fn external_tab_id(&self, browser_id: &BrowserId, physical_tab_id: i64) -> i64 {
        let guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(browser_id)
            .and_then(|rec| {
                rec.tab_id_remap
                    .iter()
                    .find_map(|(&old_id, &new_id)| (new_id == physical_tab_id).then_some(old_id))
            })
            .unwrap_or(physical_tab_id)
    }

    /// True if `browser_id` has any active post-restart tab ID remappings.
    pub fn has_tab_id_remap(&self, browser_id: &BrowserId) -> bool {
        let guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .get(browser_id)
            .is_some_and(|rec| !rec.tab_id_remap.is_empty())
    }

    /// Cleanly end all active BiDi sessions (`session.end`) before daemon exit (7.13).
    pub async fn shutdown_all_bidi(&self) {
        let clients: Vec<Arc<BidiClient>> = {
            let mut guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .values_mut()
                .filter_map(|rec| rec.bidi.take())
                .collect()
        };
        for client in clients {
            client.shutdown_gracefully().await;
        }
    }

    /// Called when a Firefox extension completes its WebSocket handshake.
    /// Handles planned post-restart reconnects, MV3 event-page idle-suspend
    /// reconnects, and `unexpected_enhanced` (7.6).
    pub fn on_firefox_connected(state: Arc<DaemonState>, client: Arc<BrowserClient>) {
        if !client.is_firefox() {
            return;
        }
        // If we are inside an active restart flow, sync current state to the new BrowserClient.
        if state.enhance.is_in_restart_grace(&client.id) {
            state.enhance.sync_client_runtime(&client);
            return;
        }
        // MV3 event page idle-suspend reconnect: if the daemon already holds an enhance
        // record for this browser (especially a live BiDi session), sync it into the newly
        // created BrowserClient *synchronously* before `ws.rs` builds `HandshakeResponse`
        // so both `bsk browsers` and the extension immediately see the enhanced state.
        let (has_record, has_live_bidi) = {
            let guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match guard.get(&client.id) {
                Some(rec) => (
                    true,
                    rec.bidi.as_ref().is_some_and(|b| !b.is_closed()),
                ),
                None => (false, false),
            }
        };
        if has_record {
            state.enhance.sync_client_runtime(&client);
            if has_live_bidi {
                return;
            }
        }
        // Check in background whether Firefox unexpectedly restarted with `--remote-debugging-port` (7.6).
        let origin = client.origin.clone();
        if origin.is_empty() {
            return;
        }
        tokio::spawn(async move {
            let Ok(inst) = tokio::task::spawn_blocking(move || locate_firefox_for_origin(&origin))
                .await
                .unwrap_or(Err(super::firefox::locate::UnsupportedReason::ProfileNotFound(
                    "join failed".into(),
                )))
            else {
                return;
            };
            if !inst.has_remote_debugging_arg {
                return;
            }
            let Some(bidi_file) = probe_bidi_server(&inst.profile_dir).await else {
                return;
            };
            // Already holding a live BiDi client for this browser? Sync this newly
            // connected client before returning so its enhance snapshot stays current.
            let already_live = {
                let guard = state
                    .enhance
                    .records
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                guard
                    .get(&client.id)
                    .and_then(|r| r.bidi.as_ref())
                    .is_some_and(|b| !b.is_closed())
            };
            if already_live {
                state.enhance.sync_client_runtime(&client);
                return;
            }
            info!(
                browser = %client.id,
                port = bidi_file.ws_port,
                "detected Firefox running with --remote-debugging-port outside enhance flow (unexpected_enhanced)"
            );
            record_enhance_audit(
                &state,
                &client.id,
                "firefox.unexpected_enhanced",
                json!({ "bidi_port": bidi_file.ws_port }),
            );
            match BidiClient::connect(bidi_file.ws_url(), bidi_file.ws_port).await {
                Ok(bidi) => {
                    let context_map = {
                        let mut guard = state
                            .enhance
                            .records
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        let rec = guard.entry(client.id.clone()).or_default();
                        rec.state = EnhanceState::UnexpectedEnhanced;
                        rec.enhanced_since_ms = Some(now_unix_ms());
                        rec.profile_dir = Some(inst.profile_dir);
                        rec.executable = Some(inst.executable);
                        rec.original_args = inst.args;
                        rec.bidi = Some(Arc::clone(&bidi));
                        Arc::clone(&rec.context_map)
                    };
                    state.enhance.sync_client_runtime(&client);
                    spawn_bidi_event_forwarder(
                        Arc::clone(&state),
                        client.id.clone(),
                        bidi,
                        context_map,
                    );
                }
                Err(BidiConnectError::SessionOrphaned(msg)) => {
                    warn!(browser = %client.id, %msg, "unexpected enhanced Firefox has orphaned BiDi session");
                    {
                        let mut guard = state
                            .enhance
                            .records
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        let rec = guard.entry(client.id.clone()).or_default();
                        rec.state = EnhanceState::Degraded;
                        rec.degraded_reason = Some(RpcErrorReason::BidiSessionOrphaned.as_str().into());
                    }
                    state.enhance.sync_client_runtime(&client);
                }
                Err(err) => {
                    debug!(browser = %client.id, %err, "probe connect to unexpected BiDi failed");
                }
            }
        });
    }

    /// Notify Firefox extension when the last session ends while in enhanced mode (D9 / R-12).
    pub fn on_session_ended(state: Arc<DaemonState>, browser_id: &BrowserId) {
        if state.sessions.count_for_browser(browser_id) > 0 {
            return;
        }
        let is_enhanced = {
            let guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            guard.get(browser_id).is_some_and(|r| {
                matches!(
                    r.state,
                    EnhanceState::Enhanced | EnhanceState::UnexpectedEnhanced
                )
            })
        };
        if !is_enhanced {
            return;
        }
        let Some(client) = state.browsers.get(browser_id) else {
            return;
        };
        let enhance_id = format!("restore-prompt-{}", uuid::Uuid::new_v4());
        tokio::spawn(async move {
            let req_params = EnhanceConsentRequestParams {
                enhance_id: enhance_id.clone(),
                action: EnhanceConsentAction::RestoreNormal,
                capability: None,
                reason: Some("All BrowserSkill sessions have ended. Restart Firefox back to normal mode?".into()),
                affected_sessions: Vec::new(),
                privacy_warnings: Vec::new(),
                timeout_ms: CONSENT_TIMEOUT_MS,
            };
            if let Ok(reply) = request_extension_consent(&client, req_params).await
                && reply.approved
            {
                let _ = Self::execute_restore_normal(
                    Arc::clone(&state),
                    client,
                    Some("last_session_ended".into()),
                )
                .await;
            }
        });
    }

    pub fn sync_client_runtime(&self, client: &BrowserClient) {
        let (runtime, enhance_id) = {
            let guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(rec) = guard.get(&client.id) {
                let enhanced = matches!(
                    rec.state,
                    EnhanceState::Enhanced | EnhanceState::UnexpectedEnhanced
                ) && rec.bidi.as_ref().is_some_and(|b| !b.is_closed());
                (
                    BrowserEnhanceRuntime {
                        state: rec.state,
                        enhanced,
                        bidi_mode: if enhanced {
                            Some("restart_remote_agent".into())
                        } else {
                            None
                        },
                        bidi_port: rec.bidi.as_ref().map(|b| b.port()),
                        enhanced_since_ms: rec.enhanced_since_ms,
                    },
                    rec.enhance_id.clone(),
                )
            } else {
                (BrowserEnhanceRuntime::default(), None)
            }
        };
        let state = runtime.state;
        let detail = runtime.bidi_mode.clone();
        client.set_enhance_runtime(runtime);
        if client.is_firefox() {
            let _ = client.sink.send(Frame::Event(EventFrame::BrowserEnhanceProgress(
                BrowserEnhanceProgressEvent {
                    enhance_id: enhance_id.unwrap_or_default(),
                    browser_instance_id: client.id.0.clone(),
                    state,
                    detail,
                },
            )));
        }
    }

    /// `browser.enhance_status` IPC handler.
    pub fn handle_status(
        state: &DaemonState,
        params: BrowserEnhanceStatusParams,
    ) -> Result<BrowserEnhanceStatusResult, RpcError> {
        let client = select_target_browser(state, params.browser_instance_id.as_deref())?;
        let guard = state
            .enhance
            .records
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let rec = guard.get(&client.id);
        let enhance_state = rec.map(|r| r.state).unwrap_or(EnhanceState::Unavailable);
        let bidi_port = rec
            .and_then(|r| r.bidi.as_ref())
            .filter(|b| !b.is_closed())
            .map(|b| b.port());
        let enhanced = matches!(
            enhance_state,
            EnhanceState::Enhanced | EnhanceState::UnexpectedEnhanced
        ) && bidi_port.is_some();
        Ok(BrowserEnhanceStatusResult {
            browser_instance_id: client.id.0.clone(),
            engine: client.engine,
            state: enhance_state,
            enhanced,
            bidi_port,
            enhanced_since_ms: rec.and_then(|r| r.enhanced_since_ms),
            enhance_id: rec.and_then(|r| r.enhance_id.clone()),
            affected_sessions: state
                .sessions
                .ids_for_browser(&client.id)
                .into_iter()
                .map(|s| s.0)
                .collect(),
            degraded_reason: rec.and_then(|r| r.degraded_reason.clone()),
        })
    }

    /// `browser.enhance` IPC handler (D6 / D9): starts or joins an active enhance workflow.
    pub async fn handle_enhance(
        state: Arc<DaemonState>,
        params: BrowserEnhanceParams,
    ) -> Result<BrowserEnhanceResult, RpcError> {
        let client = select_target_browser(&state, params.browser_instance_id.as_deref())?;
        if !client.is_firefox() {
            return Err(RpcError {
                code: ErrorCode::Unsupported,
                message: format!(
                    "browser.enhance only applies to Firefox instances (selected '{}' is {})",
                    client.id, client.browser_name
                ),
                data: None,
            });
        }

        let affected_sessions: Vec<String> = state
            .sessions
            .ids_for_browser(&client.id)
            .into_iter()
            .map(|s| s.0)
            .collect();

        // Check existing state: already enhanced or already in progress (D9 deduplication).
        let (enhance_id, watcher_tx) = {
            let mut guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let rec = guard.entry(client.id.clone()).or_default();
            if matches!(
                rec.state,
                EnhanceState::Enhanced | EnhanceState::UnexpectedEnhanced
            ) && rec.bidi.as_ref().is_some_and(|b| !b.is_closed())
            {
                let id = rec
                    .enhance_id
                    .clone()
                    .unwrap_or_else(|| format!("enh-{}", uuid::Uuid::new_v4()));
                return Ok(BrowserEnhanceResult {
                    enhance_id: id,
                    browser_instance_id: client.id.0.clone(),
                    state: rec.state,
                    already_enhanced: true,
                    affected_sessions,
                });
            }
            if rec.state.is_in_progress()
                && let Some(existing_id) = rec.enhance_id.clone()
            {
                return Ok(BrowserEnhanceResult {
                    enhance_id: existing_id,
                    browser_instance_id: client.id.0.clone(),
                    state: rec.state,
                    already_enhanced: false,
                    affected_sessions: rec.affected_sessions.clone(),
                });
            }

            let new_id = format!("enh-{}", uuid::Uuid::new_v4());
            let (tx, _rx) = watch::channel(None);
            rec.state = EnhanceState::AwaitingConsent;
            rec.enhance_id = Some(new_id.clone());
            rec.degraded_reason = None;
            rec.affected_sessions = affected_sessions.clone();
            rec.watcher = Some(tx.clone());
            state
                .enhance
                .enhance_index
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(new_id.clone(), client.id.clone());
            (new_id, tx)
        };
        state.enhance.sync_client_runtime(&client);

        let task_state = Arc::clone(&state);
        let task_client = Arc::clone(&client);
        let task_id = enhance_id.clone();
        let capability = params.capability.clone();
        let reason = params.reason.clone();
        tokio::spawn(async move {
            run_enhance_workflow(
                task_state,
                task_client,
                task_id,
                capability,
                reason,
                watcher_tx,
            )
            .await;
        });

        Ok(BrowserEnhanceResult {
            enhance_id,
            browser_instance_id: client.id.0.clone(),
            state: EnhanceState::AwaitingConsent,
            already_enhanced: false,
            affected_sessions,
        })
    }

    /// `browser.enhance_await` IPC handler (Section 6, timeout up to 180s).
    pub async fn handle_enhance_await(
        state: Arc<DaemonState>,
        params: BrowserEnhanceAwaitParams,
    ) -> Result<BrowserEnhanceAwaitResult, RpcError> {
        let browser_id = {
            let idx = state
                .enhance
                .enhance_index
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            idx.get(&params.enhance_id).cloned()
        }
        .ok_or_else(|| RpcError {
            code: ErrorCode::NotFound,
            message: format!("unknown enhance_id '{}'", params.enhance_id),
            data: None,
        })?;

        let mut rx = {
            let guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let rec = guard.get(&browser_id).ok_or_else(|| RpcError {
                code: ErrorCode::NotFound,
                message: format!("browser '{browser_id}' has no active enhance workflow"),
                data: None,
            })?;
            if let Some(tx) = &rec.watcher {
                tx.subscribe()
            } else {
                let enhanced = matches!(
                    rec.state,
                    EnhanceState::Enhanced | EnhanceState::UnexpectedEnhanced
                ) && rec.bidi.as_ref().is_some_and(|b| !b.is_closed());
                return Ok(BrowserEnhanceAwaitResult {
                    enhance_id: params.enhance_id,
                    browser_instance_id: browser_id.0,
                    state: rec.state,
                    enhanced,
                    bidi_port: rec.bidi.as_ref().map(|b| b.port()),
                    affected_sessions: rec.affected_sessions.clone(),
                    error: None,
                });
            }
        };

        let timeout_ms = params.timeout_ms.unwrap_or(180_000).min(180_000) as u64;
        let deadline = tokio::time::sleep(Duration::from_millis(timeout_ms));
        tokio::pin!(deadline);

        loop {
            if let Some(outcome) = rx.borrow().clone() {
                return Ok(BrowserEnhanceAwaitResult {
                    enhance_id: params.enhance_id,
                    browser_instance_id: browser_id.0,
                    state: outcome.state,
                    enhanced: outcome.enhanced,
                    bidi_port: outcome.bidi_port,
                    affected_sessions: outcome.affected_sessions,
                    error: outcome.error,
                });
            }
            tokio::select! {
                _ = &mut deadline => {
                    return Err(RpcError {
                        code: ErrorCode::Timeout,
                        message: format!("timed out waiting for enhance_id '{}'", params.enhance_id),
                        data: None,
                    });
                }
                changed = rx.changed() => {
                    if changed.is_err() {
                        break;
                    }
                }
            }
        }

        Err(RpcError {
            code: ErrorCode::EnhanceFailed,
            message: "enhance workflow terminated unexpectedly".into(),
            data: None,
        })
    }

    /// `browser.restore_normal` IPC handler (R-12): asks for user confirmation,
    /// then restarts Firefox without `--remote-debugging-port`.
    pub async fn handle_restore_normal(
        state: Arc<DaemonState>,
        params: BrowserRestoreNormalParams,
    ) -> Result<BrowserRestoreNormalResult, RpcError> {
        let client = select_target_browser(&state, params.browser_instance_id.as_deref())?;
        if !client.is_firefox() {
            return Err(RpcError {
                code: ErrorCode::Unsupported,
                message: "browser.restore_normal only applies to Firefox instances".into(),
                data: None,
            });
        }
        let enhance_id = format!("restore-{}", uuid::Uuid::new_v4());
        let affected_sessions: Vec<EnhanceAffectedSession> = state
            .sessions
            .snapshot()
            .into_iter()
            .filter(|s| s.browser_id == client.id)
            .map(|s| EnhanceAffectedSession {
                session_id: s.id.0.clone(),
                task_name: None,
                agent: s.controller.as_ref().map(|c| c.name.clone()),
            })
            .collect();
        let consent_req = EnhanceConsentRequestParams {
            enhance_id: enhance_id.clone(),
            action: EnhanceConsentAction::RestoreNormal,
            capability: None,
            reason: params
                .reason
                .clone()
                .or_else(|| Some("Restart Firefox back to normal mode (navigator.webdriver=false)".into())),
            affected_sessions,
            privacy_warnings: Vec::new(),
            timeout_ms: CONSENT_TIMEOUT_MS,
        };
        let consent = request_extension_consent(&client, consent_req)
            .await
            .map_err(|err| RpcError {
                code: ErrorCode::UserAborted,
                message: format!("restore-normal confirmation failed or timed out: {err}"),
                data: Some(json!({ "reason": RpcErrorReason::EnhanceDeclined.as_str() })),
            })?;
        if !consent.approved {
            return Err(RpcError {
                code: ErrorCode::UserAborted,
                message: "User declined restarting Firefox back to normal mode".into(),
                data: Some(json!({ "reason": RpcErrorReason::EnhanceDeclined.as_str() })),
            });
        }
        Self::execute_restore_normal(state, client, params.reason).await
    }

    async fn execute_restore_normal(
        state: Arc<DaemonState>,
        client: Arc<BrowserClient>,
        _reason: Option<String>,
    ) -> Result<BrowserRestoreNormalResult, RpcError> {
        let origin = client.origin.clone();
        let inst = tokio::task::spawn_blocking(move || locate_firefox_for_origin(&origin))
            .await
            .map_err(|e| RpcError {
                code: ErrorCode::EnhanceFailed,
                message: e.to_string(),
                data: None,
            })?
            .map_err(|reason| RpcError {
                code: ErrorCode::EnhanceUnsupported,
                message: reason.message(),
                data: Some(json!({ "reason": reason.code() })),
            })?;

        let enhance_id = format!("restore-{}", uuid::Uuid::new_v4());
        // 7.13: Always end BiDi session gracefully before quitting Firefox.
        let existing_bidi = {
            let mut guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let rec = guard.entry(client.id.clone()).or_default();
            rec.grace_until = Some(Instant::now() + MAX_ENHANCE_GRACE);
            rec.state = EnhanceState::Preparing;
            rec.bidi.take()
        };
        if let Some(bidi) = existing_bidi {
            bidi.shutdown_gracefully().await;
        }
        // Keep resume_session_once for this restart only, then strip entire block after relaunch.
        let _ = write_prepare_block(&inst.profile_dir, true);
        quit_firefox_gracefully(inst.pid, &inst.profile_dir, QUIT_TIMEOUT)
            .await
            .map_err(|err| {
                let _ = remove_marker_block(&inst.profile_dir);
                RpcError {
                    code: ErrorCode::RestartBlocked,
                    message: err.to_string(),
                    data: None,
                }
            })?;
        // Remove marker block right before relaunch so normal mode has clean user.js (resume_session_once already consumed on quit or written).
        let _ = spawn_firefox_detached(&inst.executable, &inst.args, false).map_err(|err| {
            let _ = remove_marker_block(&inst.profile_dir);
            RpcError {
                code: ErrorCode::EnhanceFailed,
                message: err.to_string(),
                data: None,
            }
        })?;
        // Wait briefly for Firefox to read resume_session_once on startup, then clean user.js completely.
        tokio::time::sleep(Duration::from_secs(2)).await;
        let _ = remove_marker_block(&inst.profile_dir);

        {
            let mut guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let rec = guard.entry(client.id.clone()).or_default();
            rec.state = EnhanceState::Unavailable;
            rec.enhanced_since_ms = None;
            rec.degraded_reason = None;
            rec.grace_until = None;
            rec.context_map.clear();
        }
        if let Some(latest) = state.browsers.get(&client.id) {
            state.enhance.sync_client_runtime(&latest);
        }
        record_enhance_audit(
            &state,
            &client.id,
            "firefox.enhance_restore_normal",
            json!({ "enhance_id": enhance_id }),
        );

        Ok(BrowserRestoreNormalResult {
            enhance_id,
            browser_instance_id: client.id.0.clone(),
            state: EnhanceState::Unavailable,
            restored: true,
        })
    }

    /// R-11: Extension -> daemon `bidi.send` handler with strict session ownership validation.
    pub async fn handle_bidi_send(
        state: Arc<DaemonState>,
        sender: &BrowserId,
        raw_params: Value,
    ) -> ResponseBody {
        let params: BidiSendParams = match serde_json::from_value(raw_params) {
            Ok(p) => p,
            Err(err) => {
                return ResponseBody::Err(RpcError {
                    code: ErrorCode::InvalidParams,
                    message: format!("invalid bidi.send params: {err}"),
                    data: None,
                });
            }
        };

        // Verify session belongs to the sending browser.
        let sid = SessionId(params.session_id.clone());
        match state.sessions.get(&sid) {
            Some(session) if session.browser_id == *sender => {}
            _ => {
                return ResponseBody::Err(RpcError {
                    code: ErrorCode::PermissionDenied,
                    message: "bidi.send rejected: session is not owned by this browser".into(),
                    data: None,
                });
            }
        }

        let (bidi, context_map, physical_tab_id) = {
            let guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(rec) = guard.get(sender) else {
                return ResponseBody::Err(RpcError {
                    code: ErrorCode::EnhancedModeRequired,
                    message: "Firefox enhanced mode is not active".into(),
                    data: Some(json!({ "capability": params.method })),
                });
            };
            let Some(bidi) = rec.bidi.clone() else {
                return ResponseBody::Err(RpcError {
                    code: ErrorCode::EnhancedModeRequired,
                    message: "Firefox enhanced mode BiDi session is not connected".into(),
                    data: Some(json!({ "capability": params.method })),
                });
            };
            let mapped_tab = rec
                .tab_id_remap
                .get(&params.tab_id)
                .copied()
                .unwrap_or(params.tab_id);
            (bidi, Arc::clone(&rec.context_map), mapped_tab)
        };

        let mut bidi_params = params.params;
        // Inject resolved `context` if the command requires one and caller omitted it.
        if !bidi_params.contains_key("context")
            && requires_browsing_context(&params.method)
        {
            let client = state.browsers.get(sender);
            match resolve_browsing_context_with_probe(
                client.as_deref(),
                &params.session_id,
                &bidi,
                &context_map,
                physical_tab_id,
            )
            .await
            {
                Ok(Some(ctx)) => {
                    bidi_params.insert("context".into(), Value::String(ctx.context));
                }
                Ok(None) => {
                    return ResponseBody::Err(RpcError {
                        code: ErrorCode::NotFound,
                        message: format!(
                            "could not resolve BiDi browsingContext for tab {physical_tab_id}"
                        ),
                        data: None,
                    });
                }
                Err(err) => {
                    return ResponseBody::Err(RpcError {
                        code: ErrorCode::CdpFailed,
                        message: err.to_string(),
                        data: None,
                    });
                }
            }
        }

        match bidi
            .send_command(&params.method, Value::Object(bidi_params), Duration::from_secs(25))
            .await
        {
            Ok(result) => {
                ResponseBody::Ok(serde_json::to_value(BidiSendResult { result }).unwrap_or(Value::Null))
            }
            Err(err) => ResponseBody::Err(RpcError {
                code: ErrorCode::CdpFailed,
                message: err.to_string(),
                data: None,
            }),
        }
    }

    /// D3 AMO Policy 4.2: Execute `tool.evaluate` directly inside daemon via BiDi
    /// `script.evaluate` for enhanced Firefox browsers (extension never handles arbitrary JS).
    pub async fn try_execute_firefox_evaluate(
        state: &Arc<DaemonState>,
        session_id: &SessionId,
        raw_params: &Value,
    ) -> Option<ResponseBody> {
        let session = state.sessions.get(session_id)?;
        let client = state.browsers.get(&session.browser_id)?;
        if !client.is_firefox() {
            return None;
        }
        let params: EvaluateParams = match serde_json::from_value(raw_params.clone()) {
            Ok(p) => p,
            Err(err) => {
                return Some(ResponseBody::Err(RpcError {
                    code: ErrorCode::InvalidParams,
                    message: format!("invalid evaluate params: {err}"),
                    data: None,
                }));
            }
        };

        let (bidi_opt, context_map) = {
            let guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match guard.get(&client.id) {
                Some(rec) if rec.bidi.as_ref().is_some_and(|b| !b.is_closed()) => {
                    (rec.bidi.clone(), Arc::clone(&rec.context_map))
                }
                _ => (None, Arc::new(ContextMap::new())),
            }
        };

        let Some(bidi) = bidi_opt else {
            // D6: Auto-initiate consent flow and return EnhancedModeRequired with enhance_id.
            let enhance_id = Self::handle_enhance(
                Arc::clone(state),
                BrowserEnhanceParams {
                    browser_instance_id: Some(client.id.0.clone()),
                    capability: Some("evaluate".into()),
                    reason: Some("tool.evaluate requires Firefox enhanced mode".into()),
                    session_id: Some(session_id.0.clone()),
                },
            )
            .await
            .ok()
            .map(|r| r.enhance_id);
            return Some(ResponseBody::Err(RpcError {
                code: ErrorCode::EnhancedModeRequired,
                message: "tool.evaluate requires Firefox enhanced mode (AMO Policy 4.2)".into(),
                data: Some(json!({
                    "capability": "evaluate",
                    "enhance_id": enhance_id,
                    "hint": "approve the restart prompt in Firefox and run `bsk browser enhance --wait`, then re-observe and retry",
                })),
            }));
        };

        let tab_id = params.tab_id.unwrap_or(0);
        let requested_tab_id = params
            .tab_id
            .map(|tid| state.enhance.resolve_tab_id(&client.id, tid))
            .unwrap_or(0);
        let ctx_info = match resolve_browsing_context_with_probe(
            Some(client.as_ref()),
            &session_id.0,
            &bidi,
            &context_map,
            requested_tab_id,
        )
        .await
        {
            Ok(Some(info)) => info,
            Ok(None) => {
                return Some(ResponseBody::Err(RpcError {
                    code: ErrorCode::NotFound,
                    message: "no active Firefox browsing context available for evaluate".into(),
                    data: None,
                }));
            }
            Err(err) => {
                return Some(ResponseBody::Err(RpcError {
                    code: ErrorCode::CdpFailed,
                    message: err.to_string(),
                    data: None,
                }));
            }
        };

        // Section 13.1: BiDi cannot run script in privileged `about:` pages (except about:blank).
        if ctx_info.url.starts_with("about:") && ctx_info.url != "about:blank" {
            return Some(ResponseBody::Err(RpcError {
                code: ErrorCode::Unsupported,
                message: format!(
                    "tool.evaluate is not supported on privileged Firefox page {}",
                    ctx_info.url
                ),
                data: None,
            }));
        }

        let await_promise = params.await_promise.unwrap_or(true);
        let timeout = Duration::from_millis(params.timeout_ms.unwrap_or(30_000) as u64);
        match bidi
            .send_command(
                "script.evaluate",
                json!({
                    "expression": params.expression,
                    "target": { "context": ctx_info.context },
                    "awaitPromise": await_promise,
                    "resultOwnership": "none",
                }),
                timeout,
            )
            .await
        {
            Ok(res) => {
                let eval_type = res.get("type").and_then(Value::as_str).unwrap_or("success");
                if eval_type == "exception" {
                    let details = res.get("exceptionDetails");
                    let text = details
                        .and_then(|d| d.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or("Uncaught exception")
                        .to_string();
                    let line = details.and_then(|d| d.get("lineNumber")).and_then(Value::as_i64);
                    let column = details
                        .and_then(|d| d.get("columnNumber"))
                        .and_then(Value::as_i64);
                    let reply = EvaluateResult {
                        ok: false,
                        tab_id,
                        value: None,
                        error: Some(bsk_protocol::tools::EvaluateError {
                            text,
                            line,
                            column,
                        }),
                        dialogs: Vec::new(),
                        verified: if params.unverified == Some(true) {
                            Some(false)
                        } else {
                            None
                        },
                    };
                    Some(ResponseBody::Ok(
                        serde_json::to_value(reply).unwrap_or(Value::Null),
                    ))
                } else {
                    let remote = res.get("result");
                    let (value, _remote_type) = decode_bidi_remote_value(remote);
                    let reply = EvaluateResult {
                        ok: true,
                        tab_id,
                        value,
                        error: None,
                        dialogs: Vec::new(),
                        verified: if params.unverified == Some(true) {
                            Some(false)
                        } else {
                            None
                        },
                    };
                    Some(ResponseBody::Ok(
                        serde_json::to_value(reply).unwrap_or(Value::Null),
                    ))
                }
            }
            Err(err) => Some(ResponseBody::Err(RpcError {
                code: ErrorCode::CdpFailed,
                message: err.to_string(),
                data: None,
            })),
        }
    }
}

async fn run_enhance_workflow(
    state: Arc<DaemonState>,
    client: Arc<BrowserClient>,
    enhance_id: String,
    capability: Option<String>,
    reason: Option<String>,
    watcher_tx: watch::Sender<Option<EnhanceOutcome>>,
) {
    let browser_id = client.id.clone();
    let affected_sessions: Vec<EnhanceAffectedSession> = state
        .sessions
        .snapshot()
        .into_iter()
        .filter(|s| s.browser_id == browser_id)
        .map(|s| EnhanceAffectedSession {
            session_id: s.id.0.clone(),
            task_name: None,
            agent: s.controller.as_ref().map(|c| c.name.clone()),
        })
        .collect();
    let affected_ids: Vec<String> = affected_sessions.iter().map(|s| s.session_id.clone()).collect();

    let finish = |state_arc: &Arc<DaemonState>,
                  final_state: EnhanceState,
                  enhanced: bool,
                  bidi_port: Option<u16>,
                  error: Option<RpcError>,
                  degraded_reason: Option<String>| {
        {
            let mut guard = state_arc
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let rec = guard.entry(browser_id.clone()).or_default();
            rec.state = final_state;
            rec.grace_until = None;
            rec.degraded_reason = degraded_reason;
            if enhanced {
                rec.enhanced_since_ms = Some(now_unix_ms());
            }
        }
        if let Some(latest) = state_arc.browsers.get(&browser_id) {
            state_arc.enhance.sync_client_runtime(&latest);
        }
        let _ = watcher_tx.send(Some(EnhanceOutcome {
            state: final_state,
            enhanced,
            bidi_port,
            affected_sessions: affected_ids.clone(),
            error,
        }));
    };

    // --- Preflight: locate profile/process + privacy checks (7.1 & 7.2) ---
    let origin = client.origin.clone();
    let inst = match tokio::task::spawn_blocking(move || locate_firefox_for_origin(&origin)).await {
        Ok(Ok(info)) => info,
        Ok(Err(unsupported)) => {
            finish(
                &state,
                EnhanceState::Unavailable,
                false,
                None,
                Some(RpcError {
                    code: ErrorCode::EnhanceUnsupported,
                    message: unsupported.message(),
                    data: Some(json!({ "reason": unsupported.code() })),
                }),
                None,
            );
            return;
        }
        Err(err) => {
            finish(
                &state,
                EnhanceState::Unavailable,
                false,
                None,
                Some(RpcError {
                    code: ErrorCode::EnhanceFailed,
                    message: err.to_string(),
                    data: None,
                }),
                None,
            );
            return;
        }
    };

    let privacy = inspect_profile_privacy(&inst.profile_dir, 0);
    if privacy.permanent_private_browsing {
        finish(
            &state,
            EnhanceState::Unavailable,
            false,
            None,
            Some(RpcError {
                code: ErrorCode::EnhanceUnsupported,
                message: "Firefox permanent private browsing mode (browser.privatebrowsing.autostart) cannot restore sessions across restart.".into(),
                data: Some(json!({ "reason": "permanent_private_browsing" })),
            }),
            None,
        );
        return;
    }

    // --- Step 1: Request explicit user consent via extension page window (Section 2 & D9) ---
    let consent_req = EnhanceConsentRequestParams {
        enhance_id: enhance_id.clone(),
        action: EnhanceConsentAction::Enhance,
        capability,
        reason,
        affected_sessions,
        privacy_warnings: privacy.warnings,
        timeout_ms: CONSENT_TIMEOUT_MS,
    };
    let consent = match request_extension_consent(&client, consent_req).await {
        Ok(res) => res,
        Err(err) => {
            finish(
                &state,
                EnhanceState::Unavailable,
                false,
                None,
                Some(RpcError {
                    code: ErrorCode::UserAborted,
                    message: format!("Firefox enhanced mode consent failed or timed out: {err}"),
                    data: Some(json!({ "reason": RpcErrorReason::EnhanceDeclined.as_str() })),
                }),
                None,
            );
            return;
        }
    };
    if !consent.approved {
        record_enhance_audit(
            &state,
            &browser_id,
            "firefox.enhance_declined",
            json!({ "enhance_id": enhance_id }),
        );
        finish(
            &state,
            EnhanceState::Unavailable,
            false,
            None,
            Some(RpcError {
                code: ErrorCode::UserAborted,
                message: "User declined restarting Firefox into enhanced mode".into(),
                data: Some(json!({ "reason": RpcErrorReason::EnhanceDeclined.as_str() })),
            }),
            None,
        );
        return;
    }

    record_enhance_audit(
        &state,
        &browser_id,
        "firefox.enhance_approved",
        json!({ "enhance_id": enhance_id }),
    );

    // --- Step 2: Preparing (grace period, tab manifest, user.js marker block, restart journal) ---
    set_state(&state, &browser_id, EnhanceState::Preparing, Some(Instant::now() + MAX_ENHANCE_GRACE));
    let manifest = request_extension_prepare(&client, &enhance_id, &affected_ids)
        .await
        .map(|r| r.manifest)
        .unwrap_or_default();

    persist_journal(
        &state,
        &enhance_id,
        &browser_id,
        EnhanceState::Preparing,
        &inst,
        Some(&manifest),
    );
    if let Err(err) = write_prepare_block(&inst.profile_dir, true) {
        clear_persisted_journal(&state);
        finish(
            &state,
            EnhanceState::Unavailable,
            false,
            None,
            Some(RpcError {
                code: ErrorCode::EnhanceFailed,
                message: format!("failed to write user.js preferences: {err}"),
                data: None,
            }),
            None,
        );
        return;
    }

    // --- Step 3: Graceful Quit (7.3) ---
    set_state(&state, &browser_id, EnhanceState::Quitting, None);
    persist_journal(&state, &enhance_id, &browser_id, EnhanceState::Quitting, &inst, Some(&manifest));
    if let Err(err) = quit_firefox_gracefully(inst.pid, &inst.profile_dir, QUIT_TIMEOUT).await {
        let _ = remove_marker_block(&inst.profile_dir);
        clear_persisted_journal(&state);
        record_enhance_audit(
            &state,
            &browser_id,
            "firefox.enhance_rollback",
            json!({ "enhance_id": enhance_id, "stage": "quitting" }),
        );
        finish(
            &state,
            EnhanceState::Unavailable,
            false,
            None,
            Some(RpcError {
                code: ErrorCode::RestartBlocked,
                message: err.to_string(),
                data: None,
            }),
            None,
        );
        return;
    }

    // --- Step 4: Relaunch detached with `--remote-debugging-port=0` (R-05) ---
    set_state(&state, &browser_id, EnhanceState::Relaunching, None);
    persist_journal(
        &state,
        &enhance_id,
        &browser_id,
        EnhanceState::Relaunching,
        &inst,
        Some(&manifest),
    );
    let launched_at = SystemTime::now();
    if let Err(err) = spawn_firefox_detached(&inst.executable, &inst.args, true) {
        let _ = remove_marker_block(&inst.profile_dir);
        // Attempt rollback relaunch without remote debugging flag.
        let _ = spawn_firefox_detached(&inst.executable, &inst.args, false);
        clear_persisted_journal(&state);
        record_enhance_audit(
            &state,
            &browser_id,
            "firefox.enhance_rollback",
            json!({ "enhance_id": enhance_id, "stage": "relaunching" }),
        );
        finish(
            &state,
            EnhanceState::Unavailable,
            false,
            None,
            Some(RpcError {
                code: ErrorCode::EnhanceFailed,
                message: format!("failed to relaunch Firefox: {err}"),
                data: None,
            }),
            None,
        );
        return;
    }

    // --- Step 5: Connect BiDi & claim exclusive session (R-06 / 7.13) ---
    set_state(&state, &browser_id, EnhanceState::Connecting, None);
    let bidi_file = match wait_for_bidi_server(&inst.profile_dir, launched_at, BIDI_CONNECT_TIMEOUT).await {
        Ok(f) => f,
        Err(err) => {
            let _ = remove_marker_block(&inst.profile_dir);
            clear_persisted_journal(&state);
            finish(
                &state,
                EnhanceState::Degraded,
                false,
                None,
                Some(RpcError {
                    code: ErrorCode::EnhanceFailed,
                    message: err.to_string(),
                    data: None,
                }),
                Some("bidi_server_timeout".into()),
            );
            return;
        }
    };

    let mut bidi_result = Err(BidiConnectError::Transport("not attempted".into()));
    for _ in 0..3 {
        bidi_result = BidiClient::connect(bidi_file.ws_url(), bidi_file.ws_port).await;
        if bidi_result.is_ok() || matches!(bidi_result, Err(BidiConnectError::SessionOrphaned(_))) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    let bidi = match bidi_result {
        Ok(b) => b,
        Err(BidiConnectError::SessionOrphaned(msg)) => {
            clear_persisted_journal(&state);
            finish(
                &state,
                EnhanceState::Degraded,
                false,
                None,
                Some(RpcError {
                    code: ErrorCode::EnhanceFailed,
                    message: msg,
                    data: Some(json!({ "reason": RpcErrorReason::BidiSessionOrphaned.as_str() })),
                }),
                Some(RpcErrorReason::BidiSessionOrphaned.as_str().into()),
            );
            return;
        }
        Err(err) => {
            clear_persisted_journal(&state);
            finish(
                &state,
                EnhanceState::Degraded,
                false,
                None,
                Some(RpcError {
                    code: ErrorCode::EnhanceFailed,
                    message: err.to_string(),
                    data: None,
                }),
                Some("bidi_connect_failed".into()),
            );
            return;
        }
    };

    // R-03: Restart succeeded -> drop resume_session_once, keep remote.prefs.recommended=false.
    let _ = drop_resume_once_keep_recommended(&inst.profile_dir);
    clear_persisted_journal(&state);

    let context_map = {
        let mut guard = state
            .enhance
            .records
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let rec = guard.entry(browser_id.clone()).or_default();
        rec.bidi = Some(Arc::clone(&bidi));
        rec.profile_dir = Some(inst.profile_dir.clone());
        rec.executable = Some(inst.executable.clone());
        rec.original_args = inst.args.clone();
        rec.manifest = Some(manifest.clone());
        rec.context_map.clear();
        Arc::clone(&rec.context_map)
    };
    spawn_bidi_event_forwarder(Arc::clone(&state), browser_id.clone(), Arc::clone(&bidi), context_map);

    // --- Step 6: Recovering (wait for extension reconnect & claim restored windows/tabs) ---
    set_state(&state, &browser_id, EnhanceState::Recovering, None);
    let reconnected = wait_for_browser_reconnect(&state, &browser_id, client.generation, EXTENSION_RECONNECT_TIMEOUT).await;
    if let Some(new_client) = reconnected {
        if let Ok(recovered) = request_extension_recover(&new_client, &enhance_id, manifest).await {
            let mut guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(rec) = guard.get_mut(&browser_id) {
                rec.tab_id_remap.clear();
                for m in recovered.tab_mappings {
                    rec.tab_id_remap.insert(m.old_tab_id, m.new_tab_id);
                }
                for sess in recovered.recovered_sessions {
                    for m in sess.tab_mappings {
                        rec.tab_id_remap.insert(m.old_tab_id, m.new_tab_id);
                    }
                }
            }
        }
        record_enhance_audit(
            &state,
            &browser_id,
            "firefox.enhance_completed",
            json!({ "enhance_id": enhance_id, "bidi_port": bidi.port() }),
        );
        finish(&state, EnhanceState::Enhanced, true, Some(bidi.port()), None, None);
    } else {
        record_enhance_audit(
            &state,
            &browser_id,
            "firefox.enhance_degraded",
            json!({ "enhance_id": enhance_id, "reason": "extension_reconnect_timeout" }),
        );
        finish(
            &state,
            EnhanceState::Degraded,
            false,
            Some(bidi.port()),
            Some(RpcError {
                code: ErrorCode::EnhanceFailed,
                message: "Firefox restarted but extension did not reconnect in time".into(),
                data: None,
            }),
            Some("extension_reconnect_timeout".into()),
        );
    }
}

fn spawn_bidi_event_forwarder(
    state: Arc<DaemonState>,
    browser_id: BrowserId,
    bidi: Arc<BidiClient>,
    context_map: Arc<ContextMap>,
) {
    let mut rx = bidi.subscribe_events();
    tokio::spawn(async move {
        while let Ok(ev) = rx.recv().await {
            let ctx_id = ev
                .params
                .get("context")
                .or_else(|| ev.params.get("source").and_then(|s| s.get("context")))
                .and_then(Value::as_str);
            if ev.method == "browsingContext.contextDestroyed"
                && let Some(c) = ctx_id
            {
                context_map.invalidate_context(c);
            }
            let tab_id = ctx_id.and_then(|c| context_map.tab_for_context(c));
            let Some(client) = state.browsers.get(&browser_id) else {
                continue;
            };
            let sessions = state.sessions.ids_for_browser(&browser_id);
            for sid in sessions {
                let payload = BidiEventPayload {
                    session_id: sid.0,
                    tab_id,
                    method: ev.method.clone(),
                    params: ev.params.clone(),
                };
                let _ = client
                    .sink
                    .send(Frame::Event(EventFrame::BidiEvent(payload)));
            }
        }
    });
}

async fn request_extension_consent(
    client: &BrowserClient,
    params: EnhanceConsentRequestParams,
) -> Result<EnhanceConsentResult, String> {
    let timeout = Duration::from_millis(params.timeout_ms as u64 + 5_000);
    let waiter = client
        .dispatch(RequestFrame {
            id: format!("enhance-consent-{}", uuid::Uuid::new_v4()),
            method: Method::EnhanceConsent,
            params: Some(serde_json::to_value(params).unwrap_or(Value::Null)),
            audit_id: None,
            operation_id: None,
        })
        .map_err(|e| format!("{e:?}"))?;
    let resp = tokio::time::timeout(timeout, waiter)
        .await
        .map_err(|_| "consent timed out".to_string())?
        .map_err(|_| "extension disconnected".to_string())?;
    match resp.body {
        ResponseBody::Ok(val) => serde_json::from_value(val).map_err(|e| e.to_string()),
        ResponseBody::Err(err) => Err(err.message),
    }
}

async fn request_extension_prepare(
    client: &BrowserClient,
    enhance_id: &str,
    session_ids: &[String],
) -> Result<EnhancePrepareResult, String> {
    let waiter = client
        .dispatch(RequestFrame {
            id: format!("enhance-prepare-{}", uuid::Uuid::new_v4()),
            method: Method::EnhancePrepare,
            params: Some(
                serde_json::to_value(EnhancePrepareParams {
                    enhance_id: enhance_id.to_string(),
                    session_ids: session_ids.to_vec(),
                })
                .unwrap_or(Value::Null),
            ),
            audit_id: None,
            operation_id: None,
        })
        .map_err(|e| format!("{e:?}"))?;
    let resp = tokio::time::timeout(Duration::from_secs(10), waiter)
        .await
        .map_err(|_| "prepare timed out".to_string())?
        .map_err(|_| "extension disconnected".to_string())?;
    match resp.body {
        ResponseBody::Ok(val) => serde_json::from_value(val).map_err(|e| e.to_string()),
        ResponseBody::Err(err) => Err(err.message),
    }
}

async fn request_extension_recover(
    client: &BrowserClient,
    enhance_id: &str,
    manifest: EnhanceTabManifest,
) -> Result<EnhanceRecoverResult, String> {
    let waiter = client
        .dispatch(RequestFrame {
            id: format!("enhance-recover-{}", uuid::Uuid::new_v4()),
            method: Method::EnhanceRecover,
            params: Some(
                serde_json::to_value(EnhanceRecoverParams {
                    enhance_id: enhance_id.to_string(),
                    manifest,
                })
                .unwrap_or(Value::Null),
            ),
            audit_id: None,
            operation_id: None,
        })
        .map_err(|e| format!("{e:?}"))?;
    let resp = tokio::time::timeout(Duration::from_secs(15), waiter)
        .await
        .map_err(|_| "recover timed out".to_string())?
        .map_err(|_| "extension disconnected".to_string())?;
    match resp.body {
        ResponseBody::Ok(val) => serde_json::from_value(val).map_err(|e| e.to_string()),
        ResponseBody::Err(err) => Err(err.message),
    }
}

async fn wait_for_browser_reconnect(
    state: &DaemonState,
    browser_id: &BrowserId,
    old_generation: u64,
    timeout: Duration,
) -> Option<Arc<BrowserClient>> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some(current) = state.browsers.get(browser_id)
            && current.generation > old_generation
        {
            return Some(current);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    None
}

fn select_target_browser(
    state: &DaemonState,
    requested: Option<&str>,
) -> Result<Arc<BrowserClient>, RpcError> {
    state.browsers.select(requested).map_err(|err| match err {
        SelectError::NoBrowserConnected => RpcError {
            code: ErrorCode::NoBrowserConnected,
            message: "no browser extension is connected".into(),
            data: None,
        },
        SelectError::MultipleBrowsersOnline => RpcError {
            code: ErrorCode::MultipleBrowsersOnline,
            message: "multiple browsers are connected; specify --browser <instance_id-or-label>".into(),
            data: None,
        },
        SelectError::NotFound => RpcError {
            code: ErrorCode::NotFound,
            message: "requested browser is not connected".into(),
            data: None,
        },
        SelectError::AmbiguousLabel {
            label,
            instance_ids,
        } => RpcError {
            code: ErrorCode::MultipleBrowsersOnline,
            message: format!("browser label '{label}' matches multiple instances"),
            data: Some(json!({ "label": label, "instance_ids": instance_ids })),
        },
    })
}

fn set_state(
    state: &DaemonState,
    browser_id: &BrowserId,
    new_state: EnhanceState,
    grace_until: Option<Instant>,
) {
    let mut guard = state
        .enhance
        .records
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let rec = guard.entry(browser_id.clone()).or_default();
    rec.state = new_state;
    if grace_until.is_some() {
        rec.grace_until = grace_until;
    }
    if let Some(client) = state.browsers.get(browser_id) {
        drop(guard);
        state.enhance.sync_client_runtime(&client);
    }
}

fn persist_journal(
    state: &DaemonState,
    enhance_id: &str,
    browser_id: &BrowserId,
    phase: EnhanceState,
    inst: &FirefoxInstanceInfo,
    manifest: Option<&EnhanceTabManifest>,
) {
    let Some(path) = state.enhance.journal_path.as_deref() else {
        return;
    };
    let entry = FirefoxRestartJournal {
        enhance_id: enhance_id.to_string(),
        browser_instance_id: browser_id.0.clone(),
        state: phase,
        target_enhanced: true,
        profile_dir: inst.profile_dir.clone(),
        executable: inst.executable.clone(),
        original_args: inst.args.clone(),
        updated_at_ms: now_unix_ms(),
        manifest: manifest.cloned(),
    };
    let _ = save_journal(path, &entry);
}

fn clear_persisted_journal(state: &DaemonState) {
    if let Some(path) = state.enhance.journal_path.as_deref() {
        clear_journal(path);
    }
}

fn requires_browsing_context(method: &str) -> bool {
    method.starts_with("input.")
        || method.starts_with("browsingContext.")
        || method.starts_with("emulation.")
        || method.starts_with("script.")
}

fn decode_bidi_remote_value(remote: Option<&Value>) -> (Option<Value>, Option<String>) {
    let Some(obj) = remote.and_then(Value::as_object) else {
        return (None, Some("undefined".into()));
    };
    let rtype = obj.get("type").and_then(Value::as_str).map(ToString::to_string);
    match rtype.as_deref() {
        Some("undefined") => (None, rtype),
        Some("null") => (Some(Value::Null), rtype),
        Some("boolean" | "number" | "string") => (obj.get("value").cloned(), rtype),
        Some("array") => {
            let items = obj
                .get("value")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .map(|v| decode_bidi_remote_value(Some(v)).0.unwrap_or(Value::Null))
                        .collect()
                })
                .unwrap_or_default();
            (Some(Value::Array(items)), rtype)
        }
        Some("object") => {
            let mut map = Map::new();
            if let Some(pairs) = obj.get("value").and_then(Value::as_array) {
                for pair in pairs {
                    if let Some(arr) = pair.as_array()
                        && arr.len() == 2
                        && let Some(k) = arr[0].as_str()
                    {
                        let v = decode_bidi_remote_value(Some(&arr[1]))
                            .0
                            .unwrap_or(Value::Null);
                        map.insert(k.to_string(), v);
                    }
                }
            }
            (Some(Value::Object(map)), rtype)
        }
        _ => (obj.get("value").cloned(), rtype),
    }
}

/// R-07 (7.7 / V9): Resolve a Firefox physical `tab_id` (or `0` for the active session tab)
/// to its BiDi `BidiContextInfo` via:
///   1. Cached `ContextMap` entry
///   2. Unique URL match against extension `tool.tab_list`
///   3. Activation probe (`browsingContext.activate` + observing active tab in the Agent Window)
async fn resolve_browsing_context_with_probe(
    client: Option<&BrowserClient>,
    session_id: &str,
    bidi: &BidiClient,
    context_map: &ContextMap,
    physical_tab_id: i64,
) -> Result<Option<super::bidi::context_map::BidiContextInfo>, super::bidi::BidiCommandError> {
    let contexts = ContextMap::list_top_level_contexts(bidi).await?;
    if contexts.is_empty() {
        return Ok(None);
    }

    // 1. Fast path: already bound in cache.
    if physical_tab_id > 0
        && let Some(cached) = context_map.context_for_tab(physical_tab_id)
        && let Some(info) = contexts.iter().find(|c| c.context == cached).cloned()
    {
        return Ok(Some(info));
    }
    if contexts.len() == 1 {
        if physical_tab_id > 0 {
            context_map.bind(physical_tab_id, contexts[0].context.clone());
        }
        return Ok(Some(contexts[0].clone()));
    }

    // 2. Query session tabs from the extension to determine target tab id & URL.
    let Some(browser) = client else {
        return Ok(contexts.first().cloned());
    };
    let tabs = query_session_tabs(browser, session_id).await.unwrap_or_default();
    let target_tab = if physical_tab_id > 0 {
        tabs.iter().find(|t| t.tab_id == physical_tab_id).cloned()
    } else {
        tabs.iter().find(|t| t.active).cloned().or_else(|| tabs.first().cloned())
    };
    let Some(target) = target_tab else {
        return Ok(contexts.first().cloned());
    };

    if let Some(cached) = context_map.context_for_tab(target.tab_id)
        && let Some(info) = contexts.iter().find(|c| c.context == cached).cloned()
    {
        return Ok(Some(info));
    }

    let url_candidates: Vec<_> = contexts
        .iter()
        .filter(|c| c.url == target.url)
        .cloned()
        .collect();
    if url_candidates.len() == 1 {
        context_map.bind(target.tab_id, url_candidates[0].context.clone());
        return Ok(Some(url_candidates[0].clone()));
    }

    // 3. Activation probe (V9): disambiguate identical-URL tabs inside the Agent Window.
    let probe_pool = if url_candidates.is_empty() {
        contexts.clone()
    } else {
        url_candidates
    };
    let original_active = tabs.iter().find(|t| t.active).map(|t| t.tab_id);
    let mut matched = None;
    for cand in &probe_pool {
        if let Some(known_tab) = context_map.tab_for_context(&cand.context)
            && known_tab != target.tab_id
        {
            continue;
        }
        if ContextMap::activate_context(bidi, &cand.context).await.is_err() {
            continue;
        }
        if let Some(after_tabs) = query_session_tabs(browser, session_id).await
            && let Some(active_now) = after_tabs.iter().find(|t| t.active)
        {
            context_map.bind(active_now.tab_id, cand.context.clone());
            if active_now.tab_id == target.tab_id {
                matched = Some(cand.clone());
                break;
            }
        }
    }
    // Restore original active tab if activation probe changed focus inside the Agent Window.
    if let Some(orig_id) = original_active
        && orig_id != target.tab_id
        && let Some(orig_ctx) = context_map.context_for_tab(orig_id)
    {
        let _ = ContextMap::activate_context(bidi, &orig_ctx).await;
    }

    Ok(matched.or_else(|| probe_pool.into_iter().next()))
}

#[derive(Debug, Clone)]
struct ExtensionTabSummary {
    tab_id: i64,
    url: String,
    active: bool,
}

async fn query_session_tabs(
    client: &BrowserClient,
    session_id: &str,
) -> Option<Vec<ExtensionTabSummary>> {
    let req = RequestFrame {
        id: format!("bidi-ctx-probe-{}", uuid::Uuid::new_v4()),
        method: Method::ToolTabList,
        params: Some(json!({ "session_id": session_id })),
        audit_id: None,
        operation_id: None,
    };
    let rx = client.dispatch(req).ok()?;
    let resp = tokio::time::timeout(Duration::from_secs(3), rx)
        .await
        .ok()?
        .ok()?;
    let ResponseBody::Ok(val) = resp.body else {
        return None;
    };
    let arr = val.get("tabs").and_then(Value::as_array)?;
    let mut out = Vec::with_capacity(arr.len());
    for entry in arr {
        let Some(tab_id) = entry
            .get("tab_id")
            .or_else(|| entry.get("id"))
            .and_then(Value::as_i64)
        else {
            continue;
        };
        let url = entry
            .get("url")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let active = entry.get("active").and_then(Value::as_bool).unwrap_or(false);
        out.push(ExtensionTabSummary {
            tab_id,
            url,
            active,
        });
    }
    Some(out)
}

fn record_enhance_audit(
    state: &Arc<DaemonState>,
    browser_id: &BrowserId,
    kind: &str,
    data: Value,
) {
    state.audit.browser_event(&browser_id.0, kind, data);
}

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::start::DaemonConfig;

    #[test]
    fn startup_journal_recovery_removes_stale_user_js_marker() {
        let tmp = tempfile::TempDir::new().unwrap();
        let prof = tmp.path().join("ff-prof");
        std::fs::create_dir_all(&prof).unwrap();
        write_prepare_block(&prof, true).unwrap();
        assert!(prof.join("user.js").exists());

        let journal_path = tmp.path().join("firefox-restart.json");
        save_journal(
            &journal_path,
            &FirefoxRestartJournal {
                enhance_id: "enh-crash".into(),
                browser_instance_id: "ff-1".into(),
                state: EnhanceState::Quitting,
                target_enhanced: true,
                profile_dir: prof.clone(),
                executable: PathBuf::from("/Applications/Firefox.app/Contents/MacOS/firefox"),
                original_args: vec![],
                updated_at_ms: 0,
                manifest: None,
            },
        )
        .unwrap();

        let _coord = EnhanceCoordinator::new(Some(journal_path.clone()));
        assert!(!prof.join("user.js").exists());
        assert!(!journal_path.exists());
    }

    #[tokio::test]
    async fn browser_enhance_rejects_chromium_with_unsupported() {
        use crate::daemon::browsers::{BrowserSink, Liveness, Pending, next_browser_generation};
        use tokio::sync::mpsc;

        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let (tx, _rx) = mpsc::unbounded_channel();
        state.browsers.insert(Arc::new(BrowserClient {
            id: BrowserId("chrome-1".into()),
            origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
            engine: bsk_protocol::BrowserEngine::Chromium,
            browser_name: "chrome".into(),
            browser_version: "136".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Chrome".into(),
            sink: BrowserSink { tx },
            pending: Mutex::new(Pending::default()),
            generation: next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: Liveness::default(),
            enhance: Mutex::new(Default::default()),
        }));

        let err = EnhanceCoordinator::handle_enhance(state, BrowserEnhanceParams::default())
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Unsupported);
    }

    #[test]
    fn decode_bidi_remote_value_handles_primitives_arrays_and_objects() {
        let raw = json!({
            "type": "object",
            "value": [
                ["title", { "type": "string", "value": "Hello" }],
                ["count", { "type": "number", "value": 42 }],
                ["tags", { "type": "array", "value": [{ "type": "string", "value": "a" }] }]
            ]
        });
        let (val, rtype) = decode_bidi_remote_value(Some(&raw));
        assert_eq!(rtype.as_deref(), Some("object"));
        assert_eq!(
            val,
            Some(json!({ "title": "Hello", "count": 42, "tags": ["a"] }))
        );
    }

    #[tokio::test]
    async fn mv3_reconnect_syncs_existing_enhanced_runtime_and_notifies_extension() {
        use crate::daemon::browsers::{BrowserSink, Liveness, Pending, next_browser_generation};
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio::sync::mpsc;
        use tokio_tungstenite::tungstenite::Message;

        // Spin up a minimal mock WebDriver BiDi WebSocket server.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap_or("");
                let result = if method == "session.new" {
                    json!({ "sessionId": "mock-bidi-session", "capabilities": {} })
                } else {
                    json!({})
                };
                let reply = json!({ "type": "success", "id": id, "result": result });
                let _ = ws.send(Message::Text(reply.to_string())).await;
            }
        });

        let bidi = BidiClient::connect(format!("ws://127.0.0.1:{port}/session"), port)
            .await
            .unwrap();

        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let browser_id = BrowserId("ff-mv3-reconn".into());
        {
            let mut guard = state.enhance.records.lock().unwrap();
            let rec = guard.entry(browser_id.clone()).or_default();
            rec.state = EnhanceState::UnexpectedEnhanced;
            rec.enhanced_since_ms = Some(1_700_000_000_000);
            rec.bidi = Some(Arc::clone(&bidi));
        }

        // Simulate MV3 event page idle-suspend reconnect creating a fresh BrowserClient
        // whose `enhance` field starts at Default (Unavailable / enhanced=false).
        let (tx, mut rx) = mpsc::unbounded_channel();
        let reconnected = Arc::new(BrowserClient {
            id: browser_id.clone(),
            origin: "moz-extension://11111111-2222-3333-4444-555555555555".into(),
            engine: bsk_protocol::BrowserEngine::Firefox,
            browser_name: "firefox".into(),
            browser_version: "160.0.1".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Firefox".into(),
            sink: BrowserSink { tx },
            pending: Mutex::new(Pending::default()),
            generation: next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: Liveness::default(),
            enhance: Mutex::new(Default::default()),
        });
        state.browsers.insert(Arc::clone(&reconnected));

        EnhanceCoordinator::on_firefox_connected(Arc::clone(&state), Arc::clone(&reconnected));

        // 1. Synchronous runtime snapshot must immediately reflect enhanced state
        //    so `HandshakeResponse.enhanced` and `bsk browsers` never revert to Unavailable.
        let snap = reconnected.enhance_snapshot();
        assert_eq!(snap.state, EnhanceState::UnexpectedEnhanced);
        assert!(snap.enhanced);
        assert_eq!(snap.bidi_mode.as_deref(), Some("restart_remote_agent"));
        assert_eq!(snap.bidi_port, Some(port));

        // 2. Reconnected extension must also receive `BrowserEnhanceProgress` event.
        let frame = rx.try_recv().expect("expected BrowserEnhanceProgress frame");
        match frame {
            Frame::Event(EventFrame::BrowserEnhanceProgress(ev)) => {
                assert_eq!(ev.browser_instance_id, browser_id.0);
                assert_eq!(ev.state, EnhanceState::UnexpectedEnhanced);
                assert_eq!(ev.detail.as_deref(), Some("restart_remote_agent"));
            }
            other => panic!("unexpected frame: {other:?}"),
        }

        bidi.shutdown_gracefully().await;
        server.abort();
    }
}
