//! Firefox Enhanced-Mode Coordinator (`EnhanceCoordinator`, R-08/R-09/R-11/R-12/R-14).
//!
//! Owns the per-browser enhanced-mode state machine (Section 5), restart grace
//! period (7.4), concurrent enhance deduplication (D9), BiDi long-lived sessions
//! (7.13), `tab_id <-> browsingContext` maps (7.7), cross-restart tab ID mapping,
//! `bidi.send` / `bidi.event` bridging (R-11), and AMO-compliant daemon-side
//! `tool.evaluate` over BiDi `script.evaluate` (D3).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bsk_protocol::enhance::{
    BidiEventPayload, BidiSendParams, BidiSendResult, BrowserEnhanceAwaitParams,
    BrowserEnhanceAwaitResult, BrowserEnhanceParams, BrowserEnhanceProgressEvent,
    BrowserEnhanceResult, BrowserEnhanceStatusParams, BrowserEnhanceStatusResult,
    BrowserRestoreNormalParams, BrowserRestoreNormalResult, EnhanceAffectedSession,
    EnhanceConsentAction, EnhanceConsentRequestParams, EnhanceConsentResult, EnhancePrepareParams,
    EnhancePrepareResult, EnhanceProbeWindowAction, EnhanceProbeWindowParams,
    EnhanceProbeWindowResult, EnhanceRecoverParams, EnhanceRecoverResult, EnhanceState,
    EnhanceTabManifest,
};
use bsk_protocol::tools::{EvaluateParams, EvaluateResult};
use bsk_protocol::{
    ErrorCode, EventFrame, Frame, Method, RequestFrame, ResponseBody, RpcError, RpcErrorReason,
};
use serde_json::{Map, Value, json};
use tokio::sync::watch;
use tracing::{debug, info, warn};

use super::bidi::{BidiClient, BidiConnectError, ContextMap};
use super::browsers::{BrowserClient, BrowserEnhanceRuntime, BrowserId, SelectError};
use super::firefox::journal::{FirefoxRestartJournal, clear_journal, load_journal, save_journal};
use super::firefox::launch::{probe_bidi_server, spawn_firefox_detached, wait_for_bidi_server};
use super::firefox::locate::{
    FirefoxInstanceInfo, find_pid_for_profile, has_remote_debugging_flag,
    locate_firefox_for_origin, read_process_command_line,
};
use super::firefox::privacy::inspect_profile_privacy;
use super::firefox::quit::quit_firefox_gracefully;
use super::firefox::user_js::{
    drop_resume_once_keep_recommended, remove_marker_block, restore_injected_prefs_in_prefs_js,
    write_prepare_block, write_resume_once_only,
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
pub struct ResolvedSessionBidiTab {
    pub bidi: Arc<BidiClient>,
    pub tab_id: i64,
    pub title: String,
    pub context: super::bidi::context_map::BidiContextInfo,
}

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
    bidi: Option<Arc<BidiClient>>,
    context_map: Arc<ContextMap>,
    /// Stable external `old_tab_id -> current_tab_id` after restart (7.4).
    tab_id_remap: HashMap<i64, i64>,
    affected_sessions: Vec<String>,
    watcher: Option<watch::Sender<Option<EnhanceOutcome>>>,
    /// True while a recovery consent popup (`degraded_recovery` / `unexpected_enhanced`)
    /// is currently displayed so duplicate reconnects never open a second window.
    recovery_prompt_active: bool,
    /// True while an automatic `on_session_ended` restore-normal prompt is open.
    restore_prompt_active: bool,
    /// Set before clearing grace period when `run_enhance_workflow` enters `Degraded`
    /// and schedules `spawn_degraded_recovery_after_reconnect`, preventing
    /// `on_firefox_connected` from racing and opening a second prompt.
    pending_degraded_prompt: bool,
    /// Firefox PID for which the user already dismissed a recovery prompt, preventing
    /// MV3 event-page idle-suspend reconnects from repeatedly prompting on the same process.
    recovery_prompt_dismissed_pid: Option<u32>,
}

impl Default for BrowserEnhanceRecord {
    fn default() -> Self {
        Self {
            state: EnhanceState::Unavailable,
            enhance_id: None,
            enhanced_since_ms: None,
            degraded_reason: None,
            grace_until: None,
            bidi: None,
            context_map: Arc::new(ContextMap::new()),
            tab_id_remap: HashMap::new(),
            affected_sessions: Vec::new(),
            watcher: None,
            recovery_prompt_active: false,
            restore_prompt_active: false,
            pending_degraded_prompt: false,
            recovery_prompt_dismissed_pid: None,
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

    /// Recover from an unfinished Firefox restart journal if the previous daemon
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
            "found unfinished Firefox restart journal on daemon startup; recovering"
        );
        recover_journal_entry(
            &journal,
            inspect_journal_profile_process,
            |exe, args, enable_remote| {
                spawn_firefox_detached(exe, args, Some(&journal.profile_dir), enable_remote)
                    .map(|_| ())
            },
        );
        clear_journal(path);
    }

    /// True while a Firefox browser is inside its restart grace period (`preparing`..`recovering`),
    /// so WS disconnect does NOT purge its live sessions (7.4).
    pub fn is_in_restart_grace(&self, browser_id: &BrowserId) -> bool {
        let guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(browser_id).is_some_and(|rec| {
            rec.grace_until
                .is_some_and(|deadline| Instant::now() < deadline)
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

    /// Drop any cached `session_id -> clientWindow` binding when a session ends.
    pub fn invalidate_session_window(&self, session_id: &SessionId) {
        let guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        for rec in guard.values() {
            rec.context_map.invalidate_session(&session_id.0);
        }
    }

    /// Drop any cached BiDi context binding for a closed physical tab.
    pub fn invalidate_physical_tab(&self, browser_id: &BrowserId, physical_tab_id: i64) {
        let guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(rec) = guard.get(browser_id) {
            rec.context_map.invalidate_tab(physical_tab_id);
        }
    }

    /// Drop any cached BiDi context AND stale `tab_id_remap` entry pointing to a
    /// replaced physical tab ID so future references to the new tab are not misrouted.
    pub fn forget_replaced_physical_tab(&self, browser_id: &BrowserId, removed_physical: i64) {
        let mut guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(rec) = guard.get_mut(browser_id) {
            rec.context_map.invalidate_tab(removed_physical);
            rec.tab_id_remap
                .retain(|_, &mut phys| phys != removed_physical);
        }
    }

    /// Clear post-restart tab ID remappings and cached BiDi context mappings when a
    /// browser disconnects outside restart grace and its sessions are purged.
    pub fn clear_tab_id_remap(&self, browser_id: &BrowserId) {
        let mut guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(rec) = guard.get_mut(browser_id) {
            rec.tab_id_remap.clear();
            rec.context_map.clear();
        }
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
        let (has_record, has_live_bidi, skip_probe) = {
            let mut guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match guard.get_mut(&client.id) {
                Some(rec) => {
                    let live_bidi = rec.bidi.as_ref().is_some_and(|b| !b.is_closed());
                    if live_bidi
                        && rec.state == EnhanceState::Degraded
                        && rec.degraded_reason.as_deref() == Some("extension_reconnect_timeout")
                    {
                        // Extension finished reconnecting after the initial 45s wait; promote back to Enhanced.
                        rec.state = EnhanceState::Enhanced;
                        rec.degraded_reason = None;
                        rec.enhanced_since_ms = Some(now_unix_ms());
                    }
                    (
                        true,
                        live_bidi,
                        rec.recovery_prompt_active
                            || rec.pending_degraded_prompt
                            || rec.state.is_in_progress(),
                    )
                }
                None => (false, false, false),
            }
        };
        if has_record {
            state.enhance.sync_client_runtime(&client);
            if has_live_bidi || skip_probe {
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
                .unwrap_or(Err(
                    super::firefox::locate::UnsupportedReason::ProfileNotFound(
                        "join failed".into(),
                    ),
                ))
            else {
                return;
            };
            if !inst.has_remote_debugging_arg {
                // User manually restarted Firefox into normal mode: remove any leftover
                // BrowserSkill `user.js` marker block and clear stale in-memory enhance state.
                if let Err(err) = remove_marker_block(&inst.profile_dir) {
                    warn!(browser = %client.id, %err, "failed to clean stale user.js marker after normal Firefox start");
                }
                let had_stale_state = {
                    let mut guard = state
                        .enhance
                        .records
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if let Some(rec) = guard.get_mut(&client.id) {
                        if !rec.state.is_in_progress() {
                            let stale = rec.state != EnhanceState::Unavailable
                                || rec.bidi.is_some()
                                || !rec.tab_id_remap.is_empty();
                            rec.state = EnhanceState::Unavailable;
                            rec.enhanced_since_ms = None;
                            rec.degraded_reason = None;
                            rec.bidi = None;
                            rec.tab_id_remap.clear();
                            rec.context_map.clear();
                            stale
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                };
                if had_stale_state {
                    state.enhance.sync_client_runtime(&client);
                }
                return;
            }
            let Some(bidi_file) = probe_bidi_server(&inst.profile_dir).await else {
                return;
            };
            // Already holding a live BiDi client or an active/pending/dismissed recovery
            // prompt for this Firefox process? Sync runtime snapshot and skip duplicate work.
            let should_skip = {
                let guard = state
                    .enhance
                    .records
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                guard.get(&client.id).is_some_and(|r| {
                    r.bidi.as_ref().is_some_and(|b| !b.is_closed())
                        || r.recovery_prompt_active
                        || r.pending_degraded_prompt
                        || r.state.is_in_progress()
                        || r.recovery_prompt_dismissed_pid == Some(inst.pid)
                })
            };
            if should_skip {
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
                    spawn_recovery_consent_prompt(
                        Arc::clone(&state),
                        Arc::clone(&client),
                        EnhanceConsentAction::UnexpectedEnhanced,
                        "Firefox is still running in Enhanced Mode (navigator.webdriver=true). Restart Firefox back to normal mode?".into(),
                        Some(inst.pid),
                    );
                }
                Err(BidiConnectError::SessionOrphaned(msg)) => {
                    warn!(browser = %client.id, %msg, "unexpected enhanced Firefox has orphaned BiDi session");
                    let already_claimed = {
                        let mut guard = state
                            .enhance
                            .records
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        let rec = guard.entry(client.id.clone()).or_default();
                        if rec.bidi.as_ref().is_some_and(|b| !b.is_closed())
                            || rec.state.is_in_progress()
                        {
                            true
                        } else {
                            rec.state = EnhanceState::Degraded;
                            rec.degraded_reason =
                                Some(RpcErrorReason::BidiSessionOrphaned.as_str().into());
                            false
                        }
                    };
                    if already_claimed {
                        state.enhance.sync_client_runtime(&client);
                        return;
                    }
                    state.enhance.sync_client_runtime(&client);
                    spawn_recovery_consent_prompt(
                        Arc::clone(&state),
                        Arc::clone(&client),
                        EnhanceConsentAction::DegradedRecovery,
                        "Firefox Enhanced Mode session is unavailable (orphaned BiDi session). Restart Firefox back to normal mode?".into(),
                        Some(inst.pid),
                    );
                }
                Err(err) => {
                    debug!(browser = %client.id, %err, "probe connect to unexpected BiDi failed");
                }
            }
        });
    }

    /// Notify Firefox extension when the last session ends while in enhanced mode (D9 / R-12).
    pub fn on_session_ended(state: Arc<DaemonState>, browser_id: &BrowserId) {
        if state.config.server.is_some() || state.sessions.count_for_browser(browser_id) > 0 {
            return;
        }
        let should_prompt = {
            let mut guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let Some(rec) = guard.get_mut(browser_id) else {
                return;
            };
            let is_enhanced = matches!(
                rec.state,
                EnhanceState::Enhanced | EnhanceState::UnexpectedEnhanced
            );
            if !is_enhanced || rec.restore_prompt_active || rec.state.is_in_progress() {
                false
            } else {
                rec.restore_prompt_active = true;
                true
            }
        };
        if !should_prompt {
            return;
        }
        let Some(client) = state.browsers.get(browser_id) else {
            let mut guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if let Some(rec) = guard.get_mut(browser_id) {
                rec.restore_prompt_active = false;
            }
            return;
        };
        let browser_id_owned = browser_id.clone();
        let enhance_id = format!("restore-prompt-{}", uuid::Uuid::new_v4());
        tokio::spawn(async move {
            let req_params = EnhanceConsentRequestParams {
                enhance_id: enhance_id.clone(),
                action: EnhanceConsentAction::RestoreNormal,
                capability: None,
                reason: Some(
                    "All BrowserSkill sessions have ended. Restart Firefox back to normal mode?"
                        .into(),
                ),
                affected_sessions: Vec::new(),
                privacy_warnings: Vec::new(),
                timeout_ms: CONSENT_TIMEOUT_MS,
            };
            let approved = request_extension_consent(&client, req_params)
                .await
                .is_ok_and(|reply| reply.approved);
            {
                let mut guard = state
                    .enhance
                    .records
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(rec) = guard.get_mut(&browser_id_owned) {
                    rec.restore_prompt_active = false;
                }
            }
            // Re-check active session count after consent so we never restart Firefox
            // mid-way through a new session that started while the prompt was open.
            if approved && state.sessions.count_for_browser(&browser_id_owned) == 0 {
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
                        bidi_port: rec
                            .bidi
                            .as_ref()
                            .filter(|b| !b.is_closed())
                            .map(|b| b.port()),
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
            let _ = client
                .sink
                .send(Frame::Event(EventFrame::BrowserEnhanceProgress(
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
        if state.config.server.is_some() {
            return Err(RpcError {
                code: ErrorCode::EnhanceUnsupported,
                message: "browser.enhance is unavailable in --server remote mode because Firefox runs on a remote host".into(),
                data: Some(json!({ "reason": "remote_server_unsupported" })),
            });
        }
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
                rec.enhance_id = Some(id.clone());
                let mut idx = state
                    .enhance
                    .enhance_index
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                idx.insert(id.clone(), client.id.clone());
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
            rec.pending_degraded_prompt = false;
            rec.recovery_prompt_dismissed_pid = None;
            rec.affected_sessions = affected_sessions.clone();
            rec.watcher = Some(tx.clone());
            let mut idx = state
                .enhance
                .enhance_index
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if idx.len() >= 256 {
                let active_ids: HashSet<String> = guard
                    .values()
                    .filter_map(|r| r.enhance_id.clone())
                    .collect();
                idx.retain(|k, _| active_ids.contains(k));
            }
            idx.insert(new_id.clone(), client.id.clone());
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
        if state.config.server.is_some() {
            return Err(RpcError {
                code: ErrorCode::EnhanceUnsupported,
                message: "browser.restore_normal is unavailable in --server remote mode".into(),
                data: Some(json!({ "reason": "remote_server_unsupported" })),
            });
        }
        let client = select_target_browser(&state, params.browser_instance_id.as_deref())?;
        if !client.is_firefox() {
            return Err(RpcError {
                code: ErrorCode::Unsupported,
                message: "browser.restore_normal only applies to Firefox instances".into(),
                data: None,
            });
        }
        let enhance_id = format!("restore-{}", uuid::Uuid::new_v4());
        // Reject concurrent enhance/restore-normal prompts or in-progress restarts before
        // opening a consent dialog, and guard `restore_prompt_active` via RAII.
        let already_normal_candidate = {
            let mut guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let rec = guard.entry(client.id.clone()).or_default();
            if rec.state.is_in_progress() || rec.restore_prompt_active {
                return Err(RpcError {
                    code: ErrorCode::EnhanceFailed,
                    message: format!(
                        "browser '{}' already has an enhance or restore-normal workflow in progress ({:?})",
                        client.id, rec.state
                    ),
                    data: None,
                });
            }
            let normal_candidate = rec.state == EnhanceState::Unavailable
                && rec.bidi.as_ref().is_none_or(|b| b.is_closed());
            rec.restore_prompt_active = true;
            normal_candidate
        };
        struct RestorePromptGuard {
            state: Arc<DaemonState>,
            browser_id: BrowserId,
        }
        impl Drop for RestorePromptGuard {
            fn drop(&mut self) {
                let mut guard = self
                    .state
                    .enhance
                    .records
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                if let Some(rec) = guard.get_mut(&self.browser_id) {
                    rec.restore_prompt_active = false;
                }
            }
        }
        let _prompt_guard = RestorePromptGuard {
            state: Arc::clone(&state),
            browser_id: client.id.clone(),
        };

        if already_normal_candidate {
            let origin = client.origin.clone();
            if let Ok(Ok(inst)) =
                tokio::task::spawn_blocking(move || locate_firefox_for_origin(&origin)).await
                && !inst.has_remote_debugging_arg
            {
                return Ok(BrowserRestoreNormalResult {
                    enhance_id,
                    browser_instance_id: client.id.0.clone(),
                    state: EnhanceState::Unavailable,
                    restored: true,
                });
            }
        }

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
            reason: params.reason.clone().or_else(|| {
                Some("Restart Firefox back to normal mode (navigator.webdriver=false)".into())
            }),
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
        // Serialize with any in-progress enhance or restore-normal workflow on this browser.
        let existing_bidi = {
            let mut guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let rec = guard.entry(client.id.clone()).or_default();
            if rec.state.is_in_progress() {
                return Err(RpcError {
                    code: ErrorCode::EnhanceFailed,
                    message: format!(
                        "browser '{}' already has an enhance or restore-normal restart in progress ({:?})",
                        client.id, rec.state
                    ),
                    data: None,
                });
            }
            rec.grace_until = Some(Instant::now() + MAX_ENHANCE_GRACE);
            rec.state = EnhanceState::Preparing;
            rec.pending_degraded_prompt = false;
            rec.recovery_prompt_dismissed_pid = None;
            rec.bidi.take()
        };
        // Stop any active BiDi recordings on this browser before ending the BiDi session
        // so footage flushes cleanly and never leaves a stale `Recording` slot behind.
        state
            .bidi_videos
            .stop_browser_recordings(&client.id, "browser_restarted")
            .await;
        if let Some(bidi) = existing_bidi {
            bidi.shutdown_gracefully().await;
        }
        // Write ONLY `resume_session_once` (without re-applying enhanced overrides); propagate
        // failures before quitting Firefox so we never lose the user's open tabs.
        if let Err(err) = write_resume_once_only(&inst.profile_dir) {
            reset_restore_normal_after_failure(
                &state,
                &client.id,
                inst.has_remote_debugging_arg,
                "restore_user_js_failed",
            );
            return Err(RpcError {
                code: ErrorCode::EnhanceFailed,
                message: format!("failed to prepare user.js before restore-normal restart: {err}"),
                data: None,
            });
        }
        let pre_quit_generation = state
            .browsers
            .get(&client.id)
            .map_or(client.generation, |c| c.generation);
        let pre_quit_sessions = state.sessions.ids_for_browser(&client.id);
        set_state(&state, &client.id, EnhanceState::Quitting, None);
        persist_journal(
            &state,
            &enhance_id,
            &client.id,
            EnhanceState::Quitting,
            &inst,
            None,
        );
        if let Err(err) = quit_firefox_gracefully(inst.pid, &inst.profile_dir, QUIT_TIMEOUT).await {
            if inst.has_remote_debugging_arg {
                // Firefox is still running with RemoteAgent active: drop resume_session_once
                // while keeping remote.prefs.recommended=false intact (R-03).
                let _ = drop_resume_once_keep_recommended(&inst.profile_dir);
            } else {
                let _ = remove_marker_block(&inst.profile_dir);
            }
            clear_persisted_journal(&state);
            reset_restore_normal_after_failure(
                &state,
                &client.id,
                inst.has_remote_debugging_arg,
                "restore_quit_blocked",
            );
            return Err(RpcError {
                code: ErrorCode::RestartBlocked,
                message: err.to_string(),
                data: None,
            });
        }
        // Firefox is now completely stopped: revert any BrowserSkill-injected prefs copied into
        // `prefs.js` (e.g. `dom.successive_dialog_time_limit`, `dom.require_user_interaction_for_beforeunload`)
        // before launching normal Firefox.
        if let Err(err) = restore_injected_prefs_in_prefs_js(&inst.profile_dir) {
            warn!(browser = %client.id, %err, "failed to restore original prefs.js entries before normal launch");
        }
        set_state(&state, &client.id, EnhanceState::Relaunching, None);
        persist_journal(
            &state,
            &enhance_id,
            &client.id,
            EnhanceState::Relaunching,
            &inst,
            None,
        );
        let mut launch_res =
            spawn_firefox_detached(&inst.executable, &inst.args, Some(&inst.profile_dir), false);
        if launch_res.is_err() {
            tokio::time::sleep(Duration::from_millis(300)).await;
            launch_res = spawn_firefox_detached(
                &inst.executable,
                &inst.args,
                Some(&inst.profile_dir),
                false,
            );
        }
        if let Err(err) = launch_res {
            let _ = remove_marker_block(&inst.profile_dir);
            clear_persisted_journal(&state);
            for sid in &pre_quit_sessions {
                state.teardown_session(sid, RpcErrorReason::BrowserRestarted.as_str());
            }
            state.enhance.clear_tab_id_remap(&client.id);
            reset_restore_normal_after_failure(
                &state,
                &client.id,
                false,
                "restore_relaunch_failed",
            );
            return Err(RpcError {
                code: ErrorCode::EnhanceFailed,
                message: err.to_string(),
                data: None,
            });
        }
        // Wait for Firefox extension to reconnect (proving Firefox has started and read
        // `resume_session_once` from user.js) before removing the marker block, with a
        // 15-second fallback cap so user.js is always cleaned up.
        let _ = wait_for_browser_reconnect(
            &state,
            &client.id,
            pre_quit_generation,
            Duration::from_secs(15),
        )
        .await;
        let _ = remove_marker_block(&inst.profile_dir);
        clear_persisted_journal(&state);

        // Tear down only pre-restart sessions so a brand-new session started right after
        // reconnect is never killed by restore-normal cleanup.
        for sid in &pre_quit_sessions {
            state.teardown_session(sid, RpcErrorReason::BrowserRestarted.as_str());
        }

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
            rec.pending_degraded_prompt = false;
            rec.recovery_prompt_dismissed_pid = None;
            rec.tab_id_remap.clear();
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

    /// Resolve a session-owned Firefox tab to its active BiDi client and browsingContext
    /// for daemon-side BiDi consumers such as native screencast recording (D8).
    ///
    /// `physical_tab_id` must already be a current physical Firefox tab ID (callers coming
    /// through `handle_tool_dispatch` have already mapped external pre-restart tab IDs once).
    pub async fn resolve_session_tab_for_bidi(
        state: &Arc<DaemonState>,
        browser_id: &BrowserId,
        session_id: &SessionId,
        physical_tab_id: Option<i64>,
    ) -> Result<ResolvedSessionBidiTab, RpcError> {
        let Some(session) = state.sessions.get(session_id) else {
            return Err(RpcError {
                code: ErrorCode::InvalidParams,
                message: "Video task session is no longer active".into(),
                data: None,
            });
        };
        if session.browser_id != *browser_id {
            return Err(RpcError {
                code: ErrorCode::PermissionDenied,
                message: format!(
                    "session '{}' does not belong to browser '{}'",
                    session_id.0, browser_id.0
                ),
                data: None,
            });
        }
        let Some(client) = state.browsers.get(browser_id) else {
            return Err(RpcError {
                code: ErrorCode::InvalidParams,
                message: "Recording browser is disconnected".into(),
                data: None,
            });
        };
        let (bidi_opt, context_map) = {
            let guard = state
                .enhance
                .records
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match guard.get(browser_id) {
                Some(rec) if rec.bidi.as_ref().is_some_and(|b| !b.is_closed()) => {
                    (rec.bidi.clone(), Arc::clone(&rec.context_map))
                }
                _ => (None, Arc::new(ContextMap::new())),
            }
        };
        let Some(bidi) = bidi_opt else {
            return Err(RpcError {
                code: ErrorCode::EnhancedModeRequired,
                message: "Firefox enhanced mode BiDi session is not active".into(),
                data: Some(json!({ "capability": "video_screencast" })),
            });
        };

        let physical_tab_id = physical_tab_id.unwrap_or(0);
        let tabs = query_session_tabs(&client, &session_id.0)
            .await
            .ok_or_else(|| RpcError {
                code: ErrorCode::CdpFailed,
                message: "failed to query session tabs from Firefox extension".into(),
                data: None,
            })?;
        let target = if physical_tab_id > 0 {
            tabs.iter().find(|t| t.tab_id == physical_tab_id).cloned()
        } else {
            tabs.iter()
                .find(|t| t.active)
                .cloned()
                .or_else(|| tabs.first().cloned())
        }
        .ok_or_else(|| RpcError {
            code: ErrorCode::NotFound,
            message: format!(
                "target tab {physical_tab_id} does not belong to session '{}'",
                session_id.0
            ),
            data: None,
        })?;

        let ctx_info = resolve_browsing_context_with_probe(
            Some(client.as_ref()),
            &session_id.0,
            &bidi,
            &context_map,
            target.tab_id,
        )
        .await
        .map_err(|err| RpcError {
            code: ErrorCode::CdpFailed,
            message: err.to_string(),
            data: None,
        })?
        .ok_or_else(|| RpcError {
            code: ErrorCode::NotFound,
            message: format!(
                "could not resolve BiDi browsingContext for tab {}",
                target.tab_id
            ),
            data: None,
        })?;

        let title = if !target.title.is_empty() {
            target.title
        } else if !target.url.is_empty() {
            target.url
        } else {
            format!("Tab {}", target.tab_id)
        };
        Ok(ResolvedSessionBidiTab {
            bidi,
            tab_id: target.tab_id,
            title,
            context: ctx_info,
        })
    }

    #[cfg(test)]
    pub(crate) fn install_test_tab_remap(&self, browser_id: &BrowserId, mappings: &[(i64, i64)]) {
        let mut guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        let rec = guard.entry(browser_id.clone()).or_default();
        for &(old_id, new_id) in mappings {
            rec.tab_id_remap.insert(old_id, new_id);
        }
    }

    #[cfg(test)]
    pub(crate) fn install_test_bidi(
        &self,
        browser_id: &BrowserId,
        bidi: Arc<BidiClient>,
        bindings: &[(i64, &str)],
    ) {
        let mut guard = self.records.lock().unwrap_or_else(|e| e.into_inner());
        let rec = guard.entry(browser_id.clone()).or_default();
        rec.state = EnhanceState::Enhanced;
        rec.bidi = Some(bidi);
        for &(tab_id, ctx) in bindings {
            rec.context_map.bind(tab_id, ctx.to_string());
        }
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

        // The extension speaks live Firefox tab ids (`chrome.tabs`). Stable external
        // ids are rewritten once in `handle_tool_dispatch` before a tool reaches the
        // extension. Applying `tab_id_remap` again here retargets a physical tab whose
        // id collides with another tab's pre-restart id (5 -> 10, 10 -> 25).
        let physical_tab_id = params.tab_id;
        let (bidi, context_map) = {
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
            let Some(bidi) = rec.bidi.clone().filter(|b| !b.is_closed()) else {
                return ResponseBody::Err(RpcError {
                    code: ErrorCode::EnhancedModeRequired,
                    message: "Firefox enhanced mode BiDi session is not connected".into(),
                    data: Some(json!({ "capability": params.method })),
                });
            };
            (bidi, Arc::clone(&rec.context_map))
        };

        let mut bidi_params = params.params;
        let client = state.browsers.get(sender);
        let explicit_contexts = extract_requested_contexts(&bidi_params);
        if !explicit_contexts.is_empty() {
            // Section 6: validate every caller-supplied browsingContext belongs to a tab owned by `session_id`.
            let session_tabs = match client.as_deref() {
                Some(browser) => query_session_tabs(browser, &params.session_id).await,
                None => None,
            };
            for ctx_id in &explicit_contexts {
                let mut authorized = context_map.tab_for_context(ctx_id).is_some_and(|tab_id| {
                    match session_tabs.as_deref() {
                        Some(tabs) => tabs.iter().any(|t| t.tab_id == tab_id),
                        None => physical_tab_id > 0 && tab_id == physical_tab_id,
                    }
                });
                if !authorized
                    && let Ok(Some(resolved)) = resolve_browsing_context_with_probe(
                        client.as_deref(),
                        &params.session_id,
                        &bidi,
                        &context_map,
                        physical_tab_id,
                    )
                    .await
                    && resolved.context == *ctx_id
                {
                    authorized = true;
                }
                if !authorized {
                    return ResponseBody::Err(RpcError {
                        code: ErrorCode::PermissionDenied,
                        message: format!(
                            "bidi.send rejected: context '{ctx_id}' does not belong to session '{}'",
                            params.session_id
                        ),
                        data: None,
                    });
                }
            }
        } else if requires_browsing_context(&params.method) {
            // Inject resolved `context` if the command requires one and caller omitted it.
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
                    if params.method.starts_with("emulation.") {
                        bidi_params.insert("contexts".into(), json!([ctx.context]));
                    } else if params.method.starts_with("script.") {
                        bidi_params.insert("target".into(), json!({ "context": ctx.context }));
                    } else {
                        bidi_params.insert("context".into(), Value::String(ctx.context));
                    }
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
            .send_command(
                &params.method,
                Value::Object(bidi_params),
                Duration::from_secs(25),
            )
            .await
        {
            Ok(result) => ResponseBody::Ok(
                serde_json::to_value(BidiSendResult { result }).unwrap_or(Value::Null),
            ),
            Err(err) => ResponseBody::Err(RpcError {
                code: ErrorCode::CdpFailed,
                message: err.to_string(),
                data: None,
            }),
        }
    }

    /// D3 AMO Policy 4.2: Execute `tool.evaluate` inside daemon via BiDi `script.evaluate`
    /// for Firefox browsers. Invoked from `handle_tool_dispatch` under the session's serial
    /// queue, Intent WAL gate/ticket, inflight cancel token, and dialog gate.
    pub async fn execute_firefox_evaluate(
        state: &Arc<DaemonState>,
        session_id: &SessionId,
        raw_params: &Value,
        operation_id: Option<&str>,
        inflight: &Arc<super::inflight::ToolInflightEntry>,
    ) -> Result<Value, super::queue::DispatchError> {
        use super::queue::DispatchError;

        let session = state.sessions.get(session_id).ok_or_else(|| {
            DispatchError::Rpc(RpcError {
                code: ErrorCode::NotFound,
                message: "session not registered or already stopped".into(),
                data: None,
            })
        })?;
        let client = state.browsers.get(&session.browser_id).ok_or_else(|| {
            DispatchError::Rpc(RpcError {
                code: ErrorCode::NoBrowserConnected,
                message: "target Firefox browser is disconnected".into(),
                data: None,
            })
        })?;
        if inflight.is_cancelled() {
            return Err(DispatchError::Rpc(
                inflight.cancel_error("evaluate cancelled before dispatch"),
            ));
        }

        let params: EvaluateParams = serde_json::from_value(raw_params.clone()).map_err(|err| {
            DispatchError::Rpc(RpcError {
                code: ErrorCode::InvalidParams,
                message: format!("invalid evaluate params: {err}"),
                data: None,
            })
        })?;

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
            // D6: Auto-initiate consent flow (local mode only) and return EnhancedModeRequired.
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
            return Err(DispatchError::Rpc(RpcError {
                code: ErrorCode::EnhancedModeRequired,
                message: "tool.evaluate requires Firefox enhanced mode (AMO Policy 4.2)".into(),
                data: Some(json!({
                    "capability": "evaluate",
                    "enhance_id": enhance_id,
                    "effect_state": "none",
                    "dispatched": false,
                    "hint": "approve the restart prompt in Firefox and run `bsk browser enhance --wait`, then re-observe and retry",
                })),
            }));
        };

        // Respect daemon-tracked dialog gate before touching the page.
        if let Some(dialog_tab_id) = state.dialog_operations.active_dialog_tab_id(&session_id.0) {
            return Err(DispatchError::Rpc(RpcError {
                code: ErrorCode::DialogPending,
                message: "Resolve the pending dialog before running evaluate; this action was not dispatched".into(),
                data: Some(json!({
                    "reason": RpcErrorReason::DialogPending.as_str(),
                    "dispatched": false,
                    "effect_state": "none",
                    "tab_id": dialog_tab_id,
                })),
            }));
        }

        // Run extension-side cooperation, dialog, human-intervention, and `expect` precondition
        // checks through `ToolDispatcher` (the Firefox extension never executes `expression`;
        // once all guards pass in enhanced mode it replies with `daemon_execute: true` and the
        // resolved physical `tab_id`). Fail closed if the preflight cannot complete so BiDi
        // never bypasses cooperation or tab-ownership checks.
        let mut resolved_physical_tab = params.tab_id.unwrap_or(0);
        let preflight_rx = client
            .dispatch(RequestFrame {
                id: format!("ff-eval-preflight-{}", uuid::Uuid::new_v4()),
                method: Method::ToolEvaluate,
                params: Some(raw_params.clone()),
                audit_id: None,
                operation_id: None,
            })
            .map_err(|err| {
                DispatchError::Rpc(RpcError {
                    code: ErrorCode::NoBrowserConnected,
                    message: format!("failed to send evaluate precondition check: {err:?}"),
                    data: Some(json!({ "effect_state": "none", "dispatched": false })),
                })
            })?;
        let preflight_timeout = Duration::from_secs(10);
        let cancel_tok = inflight.cancel_token();
        let preflight_res = tokio::select! {
            _ = cancel_tok.cancelled() => {
                return Err(DispatchError::Rpc(
                    inflight.cancel_error("evaluate cancelled during precondition check"),
                ));
            }
            res = tokio::time::timeout(preflight_timeout, preflight_rx) => res,
        };
        let resp = match preflight_res {
            Ok(Ok(resp)) => resp,
            Ok(Err(_)) => {
                return Err(DispatchError::Rpc(RpcError {
                    code: ErrorCode::NoBrowserConnected,
                    message: "Firefox extension disconnected during evaluate precondition check"
                        .into(),
                    data: Some(json!({ "effect_state": "none", "dispatched": false })),
                }));
            }
            Err(_) => {
                return Err(DispatchError::Rpc(RpcError {
                    code: ErrorCode::Timeout,
                    message: "Firefox evaluate precondition check timed out".into(),
                    data: Some(json!({ "effect_state": "none", "dispatched": false })),
                }));
            }
        };
        match resp.body {
            ResponseBody::Err(err) => {
                let daemon_execute = err
                    .data
                    .as_ref()
                    .and_then(|d| d.get("daemon_execute"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if daemon_execute {
                    if let Some(tid) = err
                        .data
                        .as_ref()
                        .and_then(|d| d.get("tab_id"))
                        .and_then(Value::as_i64)
                    {
                        resolved_physical_tab = tid;
                    }
                } else if err.code != ErrorCode::EnhancedModeRequired {
                    // Propagate cooperation rejections (`human_intervention`, `control_held`,
                    // `expect_failed`, `dialog_pending`, `not_found`, etc.) fail-closed.
                    return Err(DispatchError::Rpc(err));
                }
            }
            ResponseBody::Ok(val) => {
                return Ok(val);
            }
        }

        if inflight.is_cancelled() {
            return Err(DispatchError::Rpc(
                inflight.cancel_error("evaluate cancelled before BiDi dispatch"),
            ));
        }

        let ctx_info = match resolve_browsing_context_with_probe(
            Some(client.as_ref()),
            &session_id.0,
            &bidi,
            &context_map,
            resolved_physical_tab,
        )
        .await
        {
            Ok(Some(info)) => info,
            Ok(None) => {
                return Err(DispatchError::Rpc(RpcError {
                    code: ErrorCode::NotFound,
                    message: "no active Firefox browsing context available for evaluate".into(),
                    data: Some(json!({ "effect_state": "none", "dispatched": false })),
                }));
            }
            Err(err) => {
                return Err(DispatchError::Rpc(RpcError {
                    code: ErrorCode::CdpFailed,
                    message: err.to_string(),
                    data: Some(json!({ "effect_state": "none", "dispatched": false })),
                }));
            }
        };
        let physical_tab_id = if resolved_physical_tab > 0 {
            resolved_physical_tab
        } else {
            context_map.tab_for_context(&ctx_info.context).unwrap_or(0)
        };

        // Section 13.1: BiDi cannot run script in privileged `about:` pages (except about:blank).
        if ctx_info.url.starts_with("about:") && ctx_info.url != "about:blank" {
            return Err(DispatchError::Rpc(RpcError {
                code: ErrorCode::Unsupported,
                message: format!(
                    "tool.evaluate is not supported on privileged Firefox page {}",
                    ctx_info.url
                ),
                data: Some(json!({ "effect_state": "none", "dispatched": false })),
            }));
        }

        let await_promise = params.await_promise.unwrap_or(true);
        let timeout = Duration::from_millis(params.timeout_ms.unwrap_or(30_000) as u64);
        // Bind `(session_id, physical_tab_id) -> operation_id` while `script.evaluate` is
        // running so JS dialogs (`alert`/`confirm`/`prompt`) suspend the operation cleanly
        // into `DialogPending` instead of hanging until the 30s BiDi timeout.
        let _daemon_dialog_guard = operation_id.map(|op_id| {
            state
                .dialog_operations
                .bind_daemon_operation(&session_id.0, physical_tab_id, op_id)
        });
        let mut no_permit = None;
        let eval_fut = bidi.send_command_with_deadline(
            "script.evaluate",
            json!({
                "expression": params.expression,
                "target": { "context": ctx_info.context },
                "awaitPromise": await_promise,
                "resultOwnership": "none",
            }),
            super::queue::dialog_deadline(
                timeout,
                Some(inflight.dialog_pending.subscribe()),
                &mut no_permit,
            ),
        );
        let cancel_tok = inflight.cancel_token();
        let eval_res = tokio::select! {
            _ = cancel_tok.cancelled() => {
                return Err(DispatchError::Rpc(RpcError {
                    code: ErrorCode::Cancelled,
                    message: "evaluate cancelled after dispatch; page side effects are unknown".into(),
                    data: Some(json!({
                        "effect_state": "unknown",
                        "dispatched": true,
                        "tab_id": physical_tab_id,
                    })),
                }));
            }
            res = eval_fut => res,
        };
        match eval_res {
            Ok(res) => {
                let eval_type = res.get("type").and_then(Value::as_str).unwrap_or("success");
                if eval_type == "exception" {
                    let details = res.get("exceptionDetails");
                    let text = details
                        .and_then(|d| d.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or("Uncaught exception")
                        .to_string();
                    let line = details
                        .and_then(|d| d.get("lineNumber"))
                        .and_then(Value::as_i64);
                    let column = details
                        .and_then(|d| d.get("columnNumber"))
                        .and_then(Value::as_i64);
                    let reply = EvaluateResult {
                        ok: false,
                        tab_id: physical_tab_id,
                        value: None,
                        error: Some(bsk_protocol::tools::EvaluateError { text, line, column }),
                        dialogs: Vec::new(),
                        verified: if params.unverified == Some(true) {
                            Some(false)
                        } else {
                            None
                        },
                    };
                    Ok(serde_json::to_value(reply).unwrap_or(Value::Null))
                } else {
                    let remote = res.get("result");
                    let (value, _remote_type) = decode_bidi_remote_value(remote);
                    let reply = EvaluateResult {
                        ok: true,
                        tab_id: physical_tab_id,
                        value,
                        error: None,
                        dialogs: Vec::new(),
                        verified: if params.unverified == Some(true) {
                            Some(false)
                        } else {
                            None
                        },
                    };
                    Ok(serde_json::to_value(reply).unwrap_or(Value::Null))
                }
            }
            Err(super::bidi::BidiCommandError::Timeout { method }) => {
                Err(DispatchError::Rpc(RpcError {
                    code: ErrorCode::Timeout,
                    message: format!("BiDi command {method} timed out"),
                    data: Some(json!({
                        "effect_state": "unknown",
                        "dispatched": true,
                        "tab_id": physical_tab_id,
                    })),
                }))
            }
            Err(err) => Err(DispatchError::Rpc(RpcError {
                code: ErrorCode::CdpFailed,
                message: err.to_string(),
                data: Some(json!({
                    "effect_state": "unknown",
                    "dispatched": true,
                    "tab_id": physical_tab_id,
                })),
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
    let affected_ids: Vec<String> = affected_sessions
        .iter()
        .map(|s| s.session_id.clone())
        .collect();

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
    set_state(
        &state,
        &browser_id,
        EnhanceState::Preparing,
        Some(Instant::now() + MAX_ENHANCE_GRACE),
    );
    let manifest = match request_extension_prepare(&client, &enhance_id, &affected_ids).await {
        Ok(res) => res.manifest,
        Err(err) => {
            record_enhance_audit(
                &state,
                &browser_id,
                "firefox.enhance_rollback",
                json!({ "enhance_id": enhance_id, "stage": "preparing", "error": err }),
            );
            finish(
                &state,
                EnhanceState::Unavailable,
                false,
                None,
                Some(RpcError {
                    code: ErrorCode::EnhanceFailed,
                    message: format!("failed to prepare tab manifest before restart: {err}"),
                    data: None,
                }),
                None,
            );
            return;
        }
    };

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

    // Snapshot current generation right before quitting Firefox (after the 0-120s consent prompt)
    // so an interim MV3 event-page reconnect never satisfies `wait_for_browser_reconnect` prematurely.
    let pre_quit_generation = state
        .browsers
        .get(&browser_id)
        .map_or(client.generation, |c| c.generation);
    let pre_quit_sessions = state.sessions.ids_for_browser(&browser_id);

    // --- Step 3: Graceful Quit (7.3) ---
    set_state(&state, &browser_id, EnhanceState::Quitting, None);
    persist_journal(
        &state,
        &enhance_id,
        &browser_id,
        EnhanceState::Quitting,
        &inst,
        Some(&manifest),
    );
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
    if let Err(err) =
        spawn_firefox_detached(&inst.executable, &inst.args, Some(&inst.profile_dir), true)
    {
        let _ = restore_injected_prefs_in_prefs_js(&inst.profile_dir);
        let _ = write_resume_once_only(&inst.profile_dir);
        // Attempt rollback relaunch without remote debugging flag.
        if spawn_firefox_detached(&inst.executable, &inst.args, Some(&inst.profile_dir), false)
            .is_err()
        {
            let _ = remove_marker_block(&inst.profile_dir);
        }
        clear_persisted_journal(&state);
        record_enhance_audit(
            &state,
            &browser_id,
            "firefox.enhance_rollback",
            json!({ "enhance_id": enhance_id, "stage": "relaunching" }),
        );
        for sid in &pre_quit_sessions {
            state.teardown_session(sid, RpcErrorReason::BrowserRestarted.as_str());
        }
        state.enhance.clear_tab_id_remap(&browser_id);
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
    let bidi_file = match wait_for_bidi_server(&inst.profile_dir, launched_at, BIDI_CONNECT_TIMEOUT)
        .await
    {
        Ok(f) => f,
        Err(err) => {
            let _ = drop_resume_once_keep_recommended(&inst.profile_dir);
            clear_persisted_journal(&state);
            set_pending_degraded_prompt(&state, &browser_id, true);
            for sid in &pre_quit_sessions {
                state.teardown_session(sid, RpcErrorReason::BrowserRestarted.as_str());
            }
            state.enhance.clear_tab_id_remap(&browser_id);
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
            spawn_degraded_recovery_after_reconnect(
                Arc::clone(&state),
                browser_id.clone(),
                pre_quit_generation,
                "Enhanced Mode startup failed (BiDi server did not respond). Restart Firefox back to normal mode?".into(),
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
            let _ = drop_resume_once_keep_recommended(&inst.profile_dir);
            clear_persisted_journal(&state);
            set_pending_degraded_prompt(&state, &browser_id, true);
            for sid in &pre_quit_sessions {
                state.teardown_session(sid, RpcErrorReason::BrowserRestarted.as_str());
            }
            state.enhance.clear_tab_id_remap(&browser_id);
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
            spawn_degraded_recovery_after_reconnect(
                Arc::clone(&state),
                browser_id.clone(),
                pre_quit_generation,
                "Enhanced Mode startup failed (BiDi session slot is occupied). Restart Firefox back to normal mode?".into(),
            );
            return;
        }
        Err(err) => {
            let _ = drop_resume_once_keep_recommended(&inst.profile_dir);
            clear_persisted_journal(&state);
            set_pending_degraded_prompt(&state, &browser_id, true);
            for sid in &pre_quit_sessions {
                state.teardown_session(sid, RpcErrorReason::BrowserRestarted.as_str());
            }
            state.enhance.clear_tab_id_remap(&browser_id);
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
            spawn_degraded_recovery_after_reconnect(
                Arc::clone(&state),
                browser_id.clone(),
                pre_quit_generation,
                "Enhanced Mode startup failed (BiDi connection failed). Restart Firefox back to normal mode?".into(),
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
        rec.context_map.clear();
        Arc::clone(&rec.context_map)
    };
    spawn_bidi_event_forwarder(
        Arc::clone(&state),
        browser_id.clone(),
        Arc::clone(&bidi),
        context_map,
    );

    // --- Step 6: Recovering (wait for extension reconnect & claim restored windows/tabs) ---
    set_state(&state, &browser_id, EnhanceState::Recovering, None);
    let reconnected = wait_for_browser_reconnect(
        &state,
        &browser_id,
        pre_quit_generation,
        EXTENSION_RECONNECT_TIMEOUT,
    )
    .await;
    if let Some(new_client) = reconnected {
        match request_extension_recover(&new_client, &enhance_id, manifest).await {
            Ok(recovered) => {
                let mut recovered_ids: HashSet<String> = HashSet::new();
                {
                    let mut guard = state
                        .enhance
                        .records
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if let Some(rec) = guard.get_mut(&browser_id) {
                        rec.tab_id_remap.clear();
                        // Only remap recovered session-owned tabs so user tabs never collide with
                        // newly opened post-restart session tabs.
                        for sess in &recovered.recovered_sessions {
                            recovered_ids.insert(sess.session_id.clone());
                            state.sessions.update_agent_window_id(
                                &SessionId(sess.session_id.clone()),
                                &browser_id,
                                sess.agent_window_id,
                            );
                            for m in &sess.tab_mappings {
                                rec.tab_id_remap.insert(m.old_tab_id, m.new_tab_id);
                            }
                        }
                    }
                }
                // Tear down only pre-restart sessions that the extension could not reclaim
                // (never kill newly created post-restart sessions).
                for sid in &pre_quit_sessions {
                    if !recovered_ids.contains(&sid.0) {
                        state.teardown_session(sid, RpcErrorReason::BrowserRestarted.as_str());
                    }
                }
            }
            Err(err) => {
                warn!(
                    browser = %browser_id,
                    enhance_id = %enhance_id,
                    %err,
                    "enhance.recover failed after Firefox reconnect; tearing down unrecovered pre-restart sessions"
                );
                for sid in &pre_quit_sessions {
                    state.teardown_session(sid, RpcErrorReason::BrowserRestarted.as_str());
                }
                state.enhance.clear_tab_id_remap(&browser_id);
            }
        }
        record_enhance_audit(
            &state,
            &browser_id,
            "firefox.enhance_completed",
            json!({ "enhance_id": enhance_id, "bidi_port": bidi.port() }),
        );
        finish(
            &state,
            EnhanceState::Enhanced,
            true,
            Some(bidi.port()),
            None,
            None,
        );
    } else {
        for sid in &pre_quit_sessions {
            state.teardown_session(sid, RpcErrorReason::BrowserRestarted.as_str());
        }
        state.enhance.clear_tab_id_remap(&browser_id);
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
    let shutdown = bidi.shutdown_notifier();
    tokio::spawn(async move {
        // Short-TTL negative cache for non-agent browsing contexts (user's personal tabs) so
        // `log.entryAdded` storms from normal browsing never trigger repeated `getTree`/`tab_list`,
        // while newly borrowed tabs or critical dialog events are never permanently dropped.
        const NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(5);
        let mut non_agent_contexts: HashMap<String, Instant> = HashMap::new();
        let mut last_sessions: Vec<SessionId> = Vec::new();
        loop {
            let ev = tokio::select! {
                _ = shutdown.notified() => break,
                res = rx.recv() => match res {
                    Ok(ev) => ev,
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                        warn!(browser = %browser_id, skipped, "BiDi event forwarder lagged; continuing");
                        continue;
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                },
            };
            if bidi.is_closed() {
                break;
            }
            let ctx_id = ev
                .params
                .get("context")
                .or_else(|| ev.params.get("source").and_then(|s| s.get("context")))
                .and_then(Value::as_str)
                .map(ToString::to_string);
            let cached_before_destroy = ctx_id.as_deref().and_then(|c| {
                let tid = context_map.tab_for_context(c)?;
                let sid = context_map.session_for_context(c).map(SessionId);
                Some((sid, tid))
            });
            if ev.method == "browsingContext.contextDestroyed"
                && let Some(ref c) = ctx_id
            {
                context_map.invalidate_context(c);
                non_agent_contexts.remove(c);
            }
            let Some(client) = state.browsers.get(&browser_id) else {
                continue;
            };
            let sessions = state.sessions.ids_for_browser(&browser_id);
            if sessions.is_empty() {
                non_agent_contexts.clear();
                last_sessions.clear();
                continue;
            }
            if sessions != last_sessions {
                non_agent_contexts.clear();
                last_sessions = sessions.clone();
            }
            let is_high_priority_event = matches!(
                ev.method.as_str(),
                "browsingContext.userPromptOpened"
                    | "browsingContext.userPromptClosed"
                    | "input.fileDialogOpened"
            );
            let resolved: Option<(SessionId, i64)> = if let Some((cached_sid, tid)) =
                cached_before_destroy
            {
                let owner_sid = match cached_sid {
                    Some(sid) if sessions.contains(&sid) => Some(sid),
                    Some(_) => None,
                    None if sessions.len() == 1 => Some(sessions[0].clone()),
                    None => None,
                };
                owner_sid.map(|sid| (sid, tid))
            } else if let Some(ref cid) = ctx_id
                && ev.method != "browsingContext.contextDestroyed"
            {
                let now = Instant::now();
                if !is_high_priority_event
                    && non_agent_contexts.get(cid).is_some_and(|exp| now < *exp)
                {
                    continue;
                }
                match resolve_tab_id_for_bidi_context(&client, &sessions, &bidi, &context_map, cid)
                    .await
                {
                    BidiContextEventMatch::Matched(sid, tid) => {
                        non_agent_contexts.remove(cid);
                        Some((sid, tid))
                    }
                    BidiContextEventMatch::DefinitelyForeign => {
                        if non_agent_contexts.len() >= 512 {
                            non_agent_contexts.retain(|_, exp| now < *exp);
                            if non_agent_contexts.len() >= 512 {
                                non_agent_contexts.clear();
                            }
                        }
                        non_agent_contexts.insert(cid.clone(), now + NEGATIVE_CACHE_TTL);
                        continue;
                    }
                    BidiContextEventMatch::Indeterminate => continue,
                }
            } else {
                None
            };
            let Some((target_sid, tab_id)) = resolved else {
                // Never forward unowned / personal-tab BiDi events to agent sessions.
                continue;
            };
            let payload = BidiEventPayload {
                session_id: target_sid.0,
                tab_id: Some(tab_id),
                method: ev.method.clone(),
                params: ev.params.clone(),
            };
            let _ = client
                .sink
                .send(Frame::Event(EventFrame::BidiEvent(payload)));
        }
    });
}

enum BidiContextEventMatch {
    Matched(SessionId, i64),
    /// Every active session already has a proven `clientWindow` and none match this context.
    DefinitelyForeign,
    /// Ownership could not yet be determined (do not negative-cache).
    Indeterminate,
}

/// Resolve an uncached BiDi `browsingContext` id back to an agent-owned Firefox `(session_id, tab_id)`
/// strictly within a session's proven `clientWindow` so user personal tabs on the same URL can never
/// hijack `context_map` or leak events into agent sessions.
async fn resolve_tab_id_for_bidi_context(
    client: &BrowserClient,
    sessions: &[SessionId],
    bidi: &BidiClient,
    context_map: &ContextMap,
    ctx_id: &str,
) -> BidiContextEventMatch {
    let Ok(mut contexts) = ContextMap::list_top_level_contexts(bidi).await else {
        return BidiContextEventMatch::Indeterminate;
    };
    let Some(target_ctx) = contexts.iter().find(|c| c.context == ctx_id).cloned() else {
        return BidiContextEventMatch::Indeterminate;
    };
    let Some(target_cw) = target_ctx.client_window.as_deref() else {
        return BidiContextEventMatch::Indeterminate;
    };

    // Lazily bind `clientWindow` once for any active session that has not yet executed
    // a `bidi.send` (e.g. freshly opened via `bsk open`), so Agent Window console/dialog
    // events work immediately and are never falsely poisoned as foreign.
    let mut all_sessions_bound = true;
    if context_map
        .session_for_client_window(target_cw)
        .map(SessionId)
        .filter(|sid| sessions.contains(sid))
        .is_none()
    {
        for sid in sessions {
            if context_map.client_window_for_session(&sid.0).is_some() {
                continue;
            }
            if let Some((cw, fresh)) = discover_session_client_window(client, &sid.0, bidi).await {
                context_map.bind_session_window(&sid.0, cw);
                contexts = fresh;
            } else {
                all_sessions_bound = false;
            }
        }
    }

    let target_ctx = contexts
        .iter()
        .find(|c| c.context == ctx_id)
        .unwrap_or(&target_ctx);
    let Some(target_cw) = target_ctx.client_window.as_deref() else {
        return BidiContextEventMatch::Indeterminate;
    };

    // Require proven `clientWindow` ownership before binding or forwarding any event.
    let Some(owner_sid) = context_map
        .session_for_client_window(target_cw)
        .map(SessionId)
        .filter(|sid| sessions.contains(sid))
    else {
        return if all_sessions_bound {
            BidiContextEventMatch::DefinitelyForeign
        } else {
            BidiContextEventMatch::Indeterminate
        };
    };

    let Some(tabs) = query_session_tabs(client, &owner_sid.0).await else {
        return BidiContextEventMatch::Indeterminate;
    };
    if tabs.is_empty() {
        return BidiContextEventMatch::Indeterminate;
    }
    let exact: Vec<&ExtensionTabSummary> = tabs
        .iter()
        .filter(|t| !t.url.is_empty() && t.url == target_ctx.url)
        .collect();
    let matched = if exact.len() == 1 {
        Some(exact[0].tab_id)
    } else {
        let compat: Vec<&ExtensionTabSummary> = tabs
            .iter()
            .filter(|t| !t.url.is_empty() && urls_compatible(&t.url, &target_ctx.url))
            .collect();
        if compat.len() == 1 {
            Some(compat[0].tab_id)
        } else if compat.len() > 1 {
            compat.iter().find(|t| t.active).map(|t| t.tab_id)
        } else if tabs.len() == 1 {
            // Single tab inside the proven Agent Window (e.g. URL drifted during navigation).
            Some(tabs[0].tab_id)
        } else {
            None
        }
    };
    if let Some(tid) = matched {
        context_map.bind_for_session(tid, ctx_id.to_string(), &owner_sid.0);
        return BidiContextEventMatch::Matched(owner_sid, tid);
    }
    BidiContextEventMatch::Indeterminate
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
            message: "multiple browsers are connected; specify --browser <instance_id-or-label>"
                .into(),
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
    if matches!(method, "browsingContext.getTree" | "browsingContext.create") {
        return false;
    }
    method.starts_with("input.")
        || method.starts_with("browsingContext.")
        || method.starts_with("emulation.")
        || method.starts_with("script.")
}

/// Extract all explicit browsing context identifiers referenced by a BiDi command payload.
fn extract_requested_contexts(params: &Map<String, Value>) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(ctx) = params.get("context").and_then(Value::as_str)
        && !ctx.is_empty()
    {
        out.push(ctx.to_string());
    }
    if let Some(arr) = params.get("contexts").and_then(Value::as_array) {
        for item in arr {
            if let Some(ctx) = item.as_str()
                && !ctx.is_empty()
            {
                out.push(ctx.to_string());
            }
        }
    }
    if let Some(ctx) = params
        .get("target")
        .and_then(|t| t.get("context"))
        .and_then(Value::as_str)
        && !ctx.is_empty()
    {
        out.push(ctx.to_string());
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JournalProfileProcess {
    NotRunning,
    Running { has_remote_debugging: bool },
}

fn inspect_journal_profile_process(profile_dir: &Path) -> JournalProfileProcess {
    let Ok(pid) = find_pid_for_profile(profile_dir) else {
        return JournalProfileProcess::NotRunning;
    };
    match read_process_command_line(pid) {
        Ok((_, args)) => JournalProfileProcess::Running {
            has_remote_debugging: has_remote_debugging_flag(&args),
        },
        Err(_) => JournalProfileProcess::NotRunning,
    }
}

fn recover_journal_entry<FInspect, FSpawn>(
    journal: &FirefoxRestartJournal,
    inspect: FInspect,
    spawn: FSpawn,
) where
    FInspect: FnOnce(&Path) -> JournalProfileProcess,
    FSpawn: FnOnce(&Path, &[String], bool) -> anyhow::Result<()>,
{
    match inspect(&journal.profile_dir) {
        JournalProfileProcess::Running {
            has_remote_debugging: true,
        } => {
            // Firefox is already running with `--remote-debugging-port`; keep
            // `remote.prefs.recommended = false` active (R-03) and only drop `resume_session_once`.
            if let Err(err) = drop_resume_once_keep_recommended(&journal.profile_dir) {
                warn!(%err, "failed to update user.js during enhanced journal recovery");
            }
        }
        JournalProfileProcess::Running {
            has_remote_debugging: false,
        } => {
            if let Err(err) = remove_marker_block(&journal.profile_dir) {
                warn!(%err, "failed to clean user.js marker during journal recovery");
            }
        }
        JournalProfileProcess::NotRunning => {
            let _ = restore_injected_prefs_in_prefs_js(&journal.profile_dir);
            if matches!(
                journal.state,
                EnhanceState::Quitting | EnhanceState::Relaunching
            ) {
                // Keep `resume_session_once = true` so Firefox restores the user's open windows/tabs
                // on crash-recovery relaunch; `on_firefox_connected` strips it once Firefox reconnects.
                let _ = write_resume_once_only(&journal.profile_dir);
                if let Err(err) = spawn(&journal.executable, &journal.original_args, false) {
                    warn!(%err, "failed to rollback-relaunch Firefox during journal recovery");
                    if let Err(clean_err) = remove_marker_block(&journal.profile_dir) {
                        warn!(%clean_err, "failed to clean user.js marker after rollback-relaunch failure");
                    }
                }
            } else if let Err(err) = remove_marker_block(&journal.profile_dir) {
                warn!(%err, "failed to clean user.js marker during journal recovery");
            }
        }
    }
}

fn reset_restore_normal_after_failure(
    state: &DaemonState,
    browser_id: &BrowserId,
    still_remote_debugging: bool,
    reason: &str,
) {
    {
        let mut guard = state
            .enhance
            .records
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let rec = guard.entry(browser_id.clone()).or_default();
        rec.grace_until = None;
        if still_remote_debugging {
            rec.state = EnhanceState::Degraded;
            rec.degraded_reason = Some(reason.to_string());
        } else {
            rec.state = EnhanceState::Unavailable;
            rec.enhanced_since_ms = None;
            rec.degraded_reason = None;
            rec.context_map.clear();
        }
    }
    if let Some(latest) = state.browsers.get(browser_id) {
        state.enhance.sync_client_runtime(&latest);
    }
}

fn set_pending_degraded_prompt(state: &DaemonState, browser_id: &BrowserId, pending: bool) {
    let mut guard = state
        .enhance
        .records
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let rec = guard.entry(browser_id.clone()).or_default();
    rec.pending_degraded_prompt = pending;
}

struct RecoveryPromptGuard {
    state: Arc<DaemonState>,
    browser_id: BrowserId,
}

impl Drop for RecoveryPromptGuard {
    fn drop(&mut self) {
        let mut guard = self
            .state
            .enhance
            .records
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(rec) = guard.get_mut(&self.browser_id) {
            rec.recovery_prompt_active = false;
        }
    }
}

fn try_acquire_recovery_prompt(
    state: &Arc<DaemonState>,
    browser_id: &BrowserId,
    process_pid: Option<u32>,
) -> Option<RecoveryPromptGuard> {
    let mut guard = state
        .enhance
        .records
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let rec = guard.entry(browser_id.clone()).or_default();
    if rec.recovery_prompt_active || rec.state.is_in_progress() {
        return None;
    }
    if let Some(pid) = process_pid
        && rec.recovery_prompt_dismissed_pid == Some(pid)
    {
        return None;
    }
    rec.recovery_prompt_active = true;
    rec.pending_degraded_prompt = false;
    Some(RecoveryPromptGuard {
        state: Arc::clone(state),
        browser_id: browser_id.clone(),
    })
}

fn spawn_recovery_consent_prompt(
    state: Arc<DaemonState>,
    client: Arc<BrowserClient>,
    action: EnhanceConsentAction,
    reason: String,
    process_pid: Option<u32>,
) {
    let Some(prompt_guard) = try_acquire_recovery_prompt(&state, &client.id, process_pid) else {
        return;
    };
    let enhance_id = format!("recovery-{}", uuid::Uuid::new_v4());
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
    tokio::spawn(async move {
        let _guard = prompt_guard;
        let req_params = EnhanceConsentRequestParams {
            enhance_id,
            action,
            capability: None,
            reason: Some(reason),
            affected_sessions,
            privacy_warnings: Vec::new(),
            timeout_ms: CONSENT_TIMEOUT_MS,
        };
        match request_extension_consent(&client, req_params).await {
            Ok(reply) if reply.approved => {
                let tag = match action {
                    EnhanceConsentAction::DegradedRecovery => "degraded_recovery",
                    EnhanceConsentAction::UnexpectedEnhanced => "unexpected_enhanced",
                    _ => "restore_normal",
                };
                let _ = EnhanceCoordinator::execute_restore_normal(
                    Arc::clone(&state),
                    client,
                    Some(tag.into()),
                )
                .await;
            }
            Ok(_) => {
                // User explicitly declined recovery: remember PID so MV3 event-page
                // reconnects do not repeatedly re-open the prompt for the same process.
                let dismissed_pid = match process_pid {
                    Some(pid) => Some(pid),
                    None => {
                        let origin = client.origin.clone();
                        tokio::task::spawn_blocking(move || locate_firefox_for_origin(&origin))
                            .await
                            .ok()
                            .and_then(Result::ok)
                            .map(|inst| inst.pid)
                    }
                };
                if let Some(pid) = dismissed_pid {
                    let mut guard = state
                        .enhance
                        .records
                        .lock()
                        .unwrap_or_else(|e| e.into_inner());
                    if let Some(rec) = guard.get_mut(&client.id) {
                        rec.recovery_prompt_dismissed_pid = Some(pid);
                    }
                }
            }
            Err(_) => {}
        }
    });
}

fn spawn_degraded_recovery_after_reconnect(
    state: Arc<DaemonState>,
    browser_id: BrowserId,
    old_generation: u64,
    reason: String,
) {
    tokio::spawn(async move {
        if let Some(reconnected) =
            wait_for_browser_reconnect(&state, &browser_id, old_generation, Duration::from_secs(20))
                .await
        {
            spawn_recovery_consent_prompt(
                state,
                reconnected,
                EnhanceConsentAction::DegradedRecovery,
                reason,
                None,
            );
        } else {
            set_pending_degraded_prompt(&state, &browser_id, false);
        }
    });
}

fn decode_bidi_remote_value(remote: Option<&Value>) -> (Option<Value>, Option<String>) {
    let Some(obj) = remote.and_then(Value::as_object) else {
        return (None, Some("undefined".into()));
    };
    let rtype = obj
        .get("type")
        .and_then(Value::as_str)
        .map(ToString::to_string);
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

fn urls_compatible(a: &str, b: &str) -> bool {
    if a == b {
        return true;
    }
    fn strip_frag(u: &str) -> &str {
        u.split('#').next().unwrap_or(u)
    }
    let (sa, sb) = (strip_frag(a), strip_frag(b));
    !sa.is_empty() && sa == sb
}

const WINDOW_PROBE_URL_PREFIX: &str = "about:blank#bsk-probe-";

fn is_window_probe_url(url: &str) -> bool {
    url.starts_with(WINDOW_PROBE_URL_PREFIX)
}

fn bind_resolved_context(
    context_map: &ContextMap,
    session_id: &str,
    tab_id: i64,
    info: &super::bidi::context_map::BidiContextInfo,
) {
    context_map.bind_for_session(tab_id, info.context.clone(), session_id);
    if let Some(ref cw) = info.client_window {
        context_map.bind_session_window(session_id, cw.clone());
    }
}

fn match_url_candidates(
    contexts: &[super::bidi::context_map::BidiContextInfo],
    target_url: &str,
) -> Vec<super::bidi::context_map::BidiContextInfo> {
    let exact: Vec<_> = contexts
        .iter()
        .filter(|c| c.url == target_url)
        .cloned()
        .collect();
    if !exact.is_empty() {
        exact
    } else if !target_url.is_empty() {
        contexts
            .iter()
            .filter(|c| urls_compatible(&c.url, target_url))
            .cloned()
            .collect()
    } else {
        Vec::new()
    }
}

/// Discover the BiDi `clientWindow` UUID for `session_id`'s Agent Window by opening an
/// ephemeral background `about:blank#bsk-probe-<uuid>` tab exclusively inside the Agent
/// Window, observing its `clientWindow` in `browsingContext.getTree`, and closing it.
/// Never touches, activates, or inspects any user window or foreign session tab.
async fn discover_session_client_window(
    browser: &BrowserClient,
    session_id: &str,
    bidi: &BidiClient,
) -> Option<(String, Vec<super::bidi::context_map::BidiContextInfo>)> {
    let probe_url = format!("{WINDOW_PROBE_URL_PREFIX}{}", uuid::Uuid::new_v4());
    let open_params = serde_json::to_value(EnhanceProbeWindowParams {
        session_id: session_id.to_string(),
        action: EnhanceProbeWindowAction::Open,
        url: Some(probe_url.clone()),
        tab_id: None,
    })
    .ok()?;
    let open_req = RequestFrame {
        id: format!("bidi-win-probe-open-{}", uuid::Uuid::new_v4()),
        method: Method::EnhanceProbeWindow,
        params: Some(open_params),
        audit_id: None,
        operation_id: None,
    };
    let rx = browser.dispatch(open_req).ok()?;
    let resp = tokio::time::timeout(Duration::from_millis(1500), rx)
        .await
        .ok()?
        .ok()?;
    let ResponseBody::Ok(val) = resp.body else {
        return None;
    };
    let open_res: EnhanceProbeWindowResult = serde_json::from_value(val).ok()?;
    let probe_tab_id = open_res.tab_id?;

    let mut discovered: Option<(
        String,
        String,
        Vec<super::bidi::context_map::BidiContextInfo>,
    )> = None;
    let poll_delays_ms: &[u64] = &[0, 15, 25, 40, 50, 50, 50, 50, 50, 50];
    for &delay_ms in poll_delays_ms {
        if delay_ms > 0 {
            tokio::time::sleep(Duration::from_millis(delay_ms)).await;
        }
        let Ok(tree) = ContextMap::list_top_level_contexts(bidi).await else {
            break;
        };
        if let Some((cw, probe_ctx_id)) = tree.iter().find(|c| c.url == probe_url).and_then(|c| {
            c.client_window
                .as_ref()
                .map(|cw| (cw.clone(), c.context.clone()))
        }) {
            let non_probe: Vec<_> = tree
                .into_iter()
                .filter(|c| !is_window_probe_url(&c.url))
                .collect();
            discovered = Some((cw, probe_ctx_id, non_probe));
            break;
        }
    }

    // Always close the ephemeral probe tab via the extension (and fall back to BiDi close).
    let mut closed_by_ext = false;
    if let Ok(close_params) = serde_json::to_value(EnhanceProbeWindowParams {
        session_id: session_id.to_string(),
        action: EnhanceProbeWindowAction::Close,
        url: None,
        tab_id: Some(probe_tab_id),
    }) {
        let close_req = RequestFrame {
            id: format!("bidi-win-probe-close-{}", uuid::Uuid::new_v4()),
            method: Method::EnhanceProbeWindow,
            params: Some(close_params),
            audit_id: None,
            operation_id: None,
        };
        if let Ok(close_rx) = browser.dispatch(close_req)
            && let Ok(Ok(close_resp)) =
                tokio::time::timeout(Duration::from_millis(1500), close_rx).await
            && matches!(close_resp.body, ResponseBody::Ok(_))
        {
            closed_by_ext = true;
        }
    }
    if !closed_by_ext && let Some((_, ref probe_ctx_id, _)) = discovered {
        let _ = bidi
            .send_command(
                "browsingContext.close",
                json!({ "context": probe_ctx_id, "promptUnload": false }),
                Duration::from_secs(2),
            )
            .await;
    }

    discovered.map(|(cw, _, non_probe)| (cw, non_probe))
}

/// R-07 (7.7 / V9): Resolve a Firefox physical `tab_id` (or `0` for the active session tab)
/// to its BiDi `BidiContextInfo` via:
///   1. Cached `ContextMap` entry (URL-verified against the live session tab)
///   2. Unique URL match against extension `tool.tab_list` (`scope: "agent"`),
///      narrowed by cached `session_id <-> clientWindow` ownership
///   3. Agent-window anchor probe (`enhance.probe_window`) when cross-window duplicates
///      share the same URL (works for both single-tab and multi-tab Agent Windows without
///      ever touching or activating user windows)
///   4. Activation probe (`browsingContext.activate` + observing active tab in the Agent Window)
async fn resolve_browsing_context_with_probe(
    client: Option<&BrowserClient>,
    session_id: &str,
    bidi: &BidiClient,
    context_map: &ContextMap,
    physical_tab_id: i64,
) -> Result<Option<super::bidi::context_map::BidiContextInfo>, super::bidi::BidiCommandError> {
    let mut contexts: Vec<_> = ContextMap::list_top_level_contexts(bidi)
        .await?
        .into_iter()
        .filter(|c| !is_window_probe_url(&c.url))
        .collect();
    if contexts.is_empty() {
        return Ok(None);
    }

    // 1. Always query agent-scoped session tabs from the extension first so we prove
    // `target` belongs to `session_id` before binding or returning any BiDi context —
    // even when only a single top-level browsingContext exists in Firefox.
    let Some(browser) = client else {
        return Ok(None);
    };
    let Some(raw_tabs) = query_session_tabs(browser, session_id).await else {
        // When a native JS dialog is blocking the session, the extension's tool
        // dispatcher rejects non-dialog tools (including `tool.tab_list`) with
        // `dialog_pending`. Fall back to an already-established `context_map`
        // binding for an explicit `physical_tab_id` if that context is still
        // present in the live BiDi tree so `browsingContext.handleUserPrompt`
        // can still dismiss/accept the prompt.
        if physical_tab_id > 0
            && let Some(cached) = context_map.context_for_tab(physical_tab_id)
            && let Some(info) = contexts.iter().find(|c| c.context == cached).cloned()
        {
            return Ok(Some(info));
        }
        return Ok(None);
    };
    let tabs: Vec<_> = raw_tabs
        .into_iter()
        .filter(|t| !is_window_probe_url(&t.url))
        .collect();
    let target_tab = if physical_tab_id > 0 {
        tabs.iter().find(|t| t.tab_id == physical_tab_id).cloned()
    } else {
        tabs.iter()
            .find(|t| t.active)
            .cloned()
            .or_else(|| tabs.first().cloned())
    };
    let Some(target) = target_tab else {
        return Ok(None);
    };

    if let Some(cached) = context_map.context_for_tab(target.tab_id)
        && let Some(info) = contexts.iter().find(|c| c.context == cached).cloned()
    {
        if target.url.is_empty() || info.url.is_empty() || urls_compatible(&info.url, &target.url) {
            bind_resolved_context(context_map, session_id, target.tab_id, &info);
            return Ok(Some(info));
        }
        // Cached mapping drifted (e.g. tab navigated or stale cross-window binding): re-resolve.
        context_map.invalidate_tab(target.tab_id);
    }

    // Look up known `clientWindow` for this session (either cached or from a sibling tab),
    // validating that the window is still present in the live BiDi tree.
    let mut session_client_window = context_map.client_window_for_session(session_id);
    if let Some(ref cw) = session_client_window
        && !contexts
            .iter()
            .any(|c| c.client_window.as_deref() == Some(cw.as_str()))
    {
        context_map.invalidate_session(session_id);
        session_client_window = None;
    }
    if session_client_window.is_none() {
        session_client_window = tabs.iter().find_map(|t| {
            let cid = context_map.context_for_tab(t.tab_id)?;
            contexts
                .iter()
                .find(|c| c.context == cid)
                .and_then(|c| c.client_window.clone())
        });
        if let Some(ref cw) = session_client_window {
            context_map.bind_session_window(session_id, cw.clone());
        }
    }

    let mut url_candidates = match_url_candidates(&contexts, &target.url);

    // Exclude candidates whose BiDi `clientWindow` is definitively owned by another session.
    url_candidates.retain(|c| {
        c.client_window.as_deref().is_none_or(|cw| {
            context_map
                .session_for_client_window(cw)
                .is_none_or(|owner| owner == session_id)
        })
    });

    // Prefer candidates not already bound to a different live tab in this session.
    let filtered: Vec<_> = url_candidates
        .iter()
        .filter(|c| {
            context_map
                .tab_for_context(&c.context)
                .is_none_or(|t| t == target.tab_id)
        })
        .cloned()
        .collect();
    if !filtered.is_empty() {
        url_candidates = filtered;
    }

    // If this session's BiDi `clientWindow` is already known, narrow strictly to it.
    if let Some(ref cw) = session_client_window {
        let same_win: Vec<_> = url_candidates
            .iter()
            .filter(|c| c.client_window.as_deref() == Some(cw.as_str()))
            .cloned()
            .collect();
        if same_win.len() == 1 {
            bind_resolved_context(context_map, session_id, target.tab_id, &same_win[0]);
            return Ok(Some(same_win[0].clone()));
        }
        if same_win.is_empty() && tabs.len() == 1 {
            let in_win: Vec<_> = contexts
                .iter()
                .filter(|c| c.client_window.as_deref() == Some(cw.as_str()))
                .cloned()
                .collect();
            if in_win.len() == 1 {
                bind_resolved_context(context_map, session_id, target.tab_id, &in_win[0]);
                return Ok(Some(in_win[0].clone()));
            }
        }
        if !same_win.is_empty() {
            url_candidates = same_win;
        }
    }

    if url_candidates.len() == 1 {
        bind_resolved_context(context_map, session_id, target.tab_id, &url_candidates[0]);
        return Ok(Some(url_candidates[0].clone()));
    }

    // 2b. Agent-window anchor probe: when `session_client_window` is still unknown and
    // cross-window duplicate URLs (e.g. a user tab or another session on the same URL)
    // or URL drift prevent unique resolution, briefly open an ephemeral background
    // `about:blank#bsk-probe-<uuid>` tab inside this session's Agent Window to learn its
    // exact BiDi `clientWindow` without touching any user window.
    if session_client_window.is_none()
        && (url_candidates.len() > 1 || contexts.len() > 1)
        && let Some((cw, fresh_contexts)) =
            discover_session_client_window(browser, session_id, bidi).await
    {
        context_map.bind_session_window(session_id, cw.clone());
        session_client_window = Some(cw.clone());
        contexts = fresh_contexts;

        let same_win_all: Vec<_> = contexts
            .iter()
            .filter(|c| c.client_window.as_deref() == Some(cw.as_str()))
            .cloned()
            .collect();
        let mut same_win_url = match_url_candidates(&same_win_all, &target.url);
        let unbound: Vec<_> = same_win_url
            .iter()
            .filter(|c| {
                context_map
                    .tab_for_context(&c.context)
                    .is_none_or(|t| t == target.tab_id)
            })
            .cloned()
            .collect();
        if !unbound.is_empty() {
            same_win_url = unbound;
        }

        if same_win_url.len() == 1 {
            bind_resolved_context(context_map, session_id, target.tab_id, &same_win_url[0]);
            return Ok(Some(same_win_url[0].clone()));
        }
        if same_win_url.is_empty() && tabs.len() == 1 && same_win_all.len() == 1 {
            bind_resolved_context(context_map, session_id, target.tab_id, &same_win_all[0]);
            return Ok(Some(same_win_all[0].clone()));
        }
        if !same_win_url.is_empty() {
            url_candidates = same_win_url;
        }
    }

    // 3. Activation probe (V9): disambiguate identical-URL tabs strictly inside the session's
    // own Agent Window (`session_client_window`). Never probe unknown/foreign windows so we
    // never steal focus from the user's personal Firefox windows.
    let can_observe_tab_switch = tabs.len() > 1;
    let Some(ref cw) = session_client_window else {
        return Ok(None);
    };
    if !can_observe_tab_switch {
        return Ok(None);
    }
    let same_win_all: Vec<_> = contexts
        .iter()
        .filter(|c| c.client_window.as_deref() == Some(cw.as_str()))
        .cloned()
        .collect();
    let probe_pool: Vec<_> = if url_candidates.is_empty() {
        same_win_all
    } else {
        let same_win_url: Vec<_> = url_candidates
            .into_iter()
            .filter(|c| c.client_window.as_deref() == Some(cw.as_str()))
            .collect();
        if same_win_url.is_empty() {
            same_win_all
        } else {
            same_win_url
        }
    };
    if probe_pool.is_empty() {
        return Ok(None);
    }
    let original_active = tabs.iter().find(|t| t.active).map(|t| t.tab_id);
    let mut matched = None;
    let mut focus_changed = false;
    let mut unswitched_candidates = Vec::new();
    for cand in &probe_pool {
        if let Some(known_tab) = context_map.tab_for_context(&cand.context)
            && known_tab != target.tab_id
        {
            continue;
        }
        let before_active = query_session_tabs(browser, session_id)
            .await
            .and_then(|t| t.into_iter().find(|x| x.active))
            .map(|x| x.tab_id);
        if ContextMap::activate_context(bidi, &cand.context)
            .await
            .is_err()
        {
            continue;
        }
        if let Some(after_tabs) = query_session_tabs(browser, session_id).await
            && let Some(active_now) = after_tabs.iter().find(|t| t.active)
        {
            let observed_switch = before_active != Some(active_now.tab_id);
            if observed_switch {
                focus_changed = true;
                bind_resolved_context(context_map, session_id, active_now.tab_id, cand);
                if active_now.tab_id == target.tab_id {
                    matched = Some(cand.clone());
                    break;
                }
            } else {
                // `cand` was likely already active when probed; remember it for a follow-up
                // pass once another candidate moves focus away from `original_active`.
                unswitched_candidates.push(cand.clone());
            }
        }
    }
    // Second pass: if `target` was already active during pass 1 (so activating it produced no
    // tab switch), probing a sibling tab moved focus away — re-probing the unswitched candidate
    // will now produce an observable switch directly back to `target`.
    if matched.is_none() && focus_changed {
        for cand in &unswitched_candidates {
            if let Some(known_tab) = context_map.tab_for_context(&cand.context)
                && known_tab != target.tab_id
            {
                continue;
            }
            let before_active = query_session_tabs(browser, session_id)
                .await
                .and_then(|t| t.into_iter().find(|x| x.active))
                .map(|x| x.tab_id);
            if ContextMap::activate_context(bidi, &cand.context)
                .await
                .is_err()
            {
                continue;
            }
            if let Some(after_tabs) = query_session_tabs(browser, session_id).await
                && let Some(active_now) = after_tabs.iter().find(|t| t.active)
                && before_active != Some(active_now.tab_id)
            {
                bind_resolved_context(context_map, session_id, active_now.tab_id, cand);
                if active_now.tab_id == target.tab_id {
                    matched = Some(cand.clone());
                    break;
                }
            }
        }
    }
    // Restore original active tab whenever activation probe moved focus inside the Agent Window.
    if focus_changed
        && let Some(orig_id) = original_active
        && let Some(orig_ctx) = context_map.context_for_tab(orig_id)
    {
        let _ = ContextMap::activate_context(bidi, &orig_ctx).await;
    }

    Ok(matched)
}

#[derive(Debug, Clone)]
struct ExtensionTabSummary {
    tab_id: i64,
    url: String,
    title: String,
    active: bool,
}

async fn query_session_tabs(
    client: &BrowserClient,
    session_id: &str,
) -> Option<Vec<ExtensionTabSummary>> {
    let req = RequestFrame {
        id: format!("bidi-ctx-probe-{}", uuid::Uuid::new_v4()),
        method: Method::ToolTabList,
        params: Some(json!({ "session_id": session_id, "scope": "agent" })),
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
        // Defensive filter: never treat user-window tabs as belonging to the session.
        if entry.get("scope").and_then(Value::as_str) == Some("user") {
            continue;
        }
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
        let title = entry
            .get("title")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let active = entry
            .get("active")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        out.push(ExtensionTabSummary {
            tab_id,
            url,
            title,
            active,
        });
    }
    Some(out)
}

fn record_enhance_audit(state: &Arc<DaemonState>, browser_id: &BrowserId, kind: &str, data: Value) {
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
                state: EnhanceState::Preparing,
                target_enhanced: true,
                profile_dir: prof.clone(),
                executable: tmp.path().join("nonexistent-firefox"),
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

    #[test]
    fn journal_recovery_relaunches_firefox_when_not_running_after_quit() {
        let tmp = tempfile::TempDir::new().unwrap();
        let prof = tmp.path().join("ff-prof");
        std::fs::create_dir_all(&prof).unwrap();
        write_prepare_block(&prof, true).unwrap();

        let journal = FirefoxRestartJournal {
            enhance_id: "enh-quit-crash".into(),
            browser_instance_id: "ff-1".into(),
            state: EnhanceState::Quitting,
            target_enhanced: true,
            profile_dir: prof.clone(),
            executable: PathBuf::from("/fake/firefox"),
            original_args: vec!["--profile".into(), prof.to_string_lossy().into_owned()],
            updated_at_ms: 0,
            manifest: None,
        };

        let mut spawned: Option<(PathBuf, Vec<String>, bool)> = None;
        recover_journal_entry(
            &journal,
            |_| JournalProfileProcess::NotRunning,
            |exe, args, enable_remote| {
                spawned = Some((exe.to_path_buf(), args.to_vec(), enable_remote));
                Ok(())
            },
        );

        let user_js = std::fs::read_to_string(prof.join("user.js"))
            .expect("resume_session_once kept for rollback relaunch");
        assert!(user_js.contains("browser.sessionstore.resume_session_once"));
        assert!(!user_js.contains("remote.prefs.recommended"));
        assert!(!user_js.contains("dom.successive_dialog_time_limit"));
        let (exe, args, enable_remote) = spawned.expect("expected rollback relaunch");
        assert_eq!(exe, PathBuf::from("/fake/firefox"));
        assert_eq!(args, journal.original_args);
        assert!(
            !enable_remote,
            "rollback relaunch must not enable remote debugging"
        );
    }

    #[test]
    fn journal_recovery_preserves_recommended_false_when_enhanced_firefox_is_running() {
        let tmp = tempfile::TempDir::new().unwrap();
        let prof = tmp.path().join("ff-prof");
        std::fs::create_dir_all(&prof).unwrap();
        write_prepare_block(&prof, true).unwrap();

        let journal = FirefoxRestartJournal {
            enhance_id: "enh-running".into(),
            browser_instance_id: "ff-1".into(),
            state: EnhanceState::Relaunching,
            target_enhanced: true,
            profile_dir: prof.clone(),
            executable: PathBuf::from("/fake/firefox"),
            original_args: vec![],
            updated_at_ms: 0,
            manifest: None,
        };

        let mut spawned = false;
        recover_journal_entry(
            &journal,
            |_| JournalProfileProcess::Running {
                has_remote_debugging: true,
            },
            |_, _, _| {
                spawned = true;
                Ok(())
            },
        );

        assert!(!spawned, "must not relaunch already-running Firefox");
        let user_js = std::fs::read_to_string(prof.join("user.js")).unwrap();
        assert!(!user_js.contains("browser.sessionstore.resume_session_once"));
        assert!(user_js.contains("remote.prefs.recommended"));
    }

    #[test]
    fn restore_normal_failure_clears_preparing_and_grace_period() {
        let state = DaemonState::new(DaemonConfig::new(0));
        let browser_id = BrowserId("ff-restore-fail".into());
        {
            let mut guard = state.enhance.records.lock().unwrap();
            let rec = guard.entry(browser_id.clone()).or_default();
            rec.state = EnhanceState::Preparing;
            rec.grace_until = Some(Instant::now() + MAX_ENHANCE_GRACE);
        }
        assert!(state.enhance.is_in_restart_grace(&browser_id));

        reset_restore_normal_after_failure(&state, &browser_id, true, "restore_quit_blocked");
        assert!(!state.enhance.is_in_restart_grace(&browser_id));
        {
            let guard = state.enhance.records.lock().unwrap();
            let rec = guard.get(&browser_id).unwrap();
            assert_eq!(rec.state, EnhanceState::Degraded);
            assert!(!rec.state.is_in_progress());
            assert_eq!(rec.degraded_reason.as_deref(), Some("restore_quit_blocked"));
        }

        reset_restore_normal_after_failure(&state, &browser_id, false, "restore_relaunch_failed");
        {
            let guard = state.enhance.records.lock().unwrap();
            let rec = guard.get(&browser_id).unwrap();
            assert_eq!(rec.state, EnhanceState::Unavailable);
            assert!(rec.degraded_reason.is_none());
        }
    }

    #[tokio::test]
    async fn bidi_send_rejects_foreign_explicit_context() {
        use crate::daemon::browsers::{BrowserSink, Liveness, Pending, next_browser_generation};
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio::sync::mpsc;
        use tokio_tungstenite::tungstenite::Message;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap_or("");
                let result = match method {
                    "session.new" => json!({ "sessionId": "mock-bidi-ctx", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-owned", "url": "https://owned.example" },
                            { "context": "ctx-foreign", "url": "https://user-bank.example" }
                        ]
                    }),
                    _ => json!({}),
                };
                let reply = json!({ "type": "success", "id": id, "result": result });
                let _ = ws.send(Message::Text(reply.to_string())).await;
            }
        });

        let bidi = BidiClient::connect(format!("ws://127.0.0.1:{port}/session"), port)
            .await
            .unwrap();

        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let browser_id = BrowserId("ff-ctx-check".into());
        let (tx, _rx) = mpsc::unbounded_channel();
        state.browsers.insert(Arc::new(BrowserClient {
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
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        }));
        let sid = SessionId("sess-owned".into());
        state.sessions.insert(crate::daemon::sessions::Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: browser_id.clone(),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        {
            let mut guard = state.enhance.records.lock().unwrap();
            let rec = guard.entry(browser_id.clone()).or_default();
            rec.state = EnhanceState::Enhanced;
            rec.bidi = Some(Arc::clone(&bidi));
            rec.context_map.bind(10, "ctx-owned".into());
            rec.context_map.bind(99, "ctx-foreign".into());
        }

        let resp = EnhanceCoordinator::handle_bidi_send(
            Arc::clone(&state),
            &browser_id,
            json!({
                "session_id": sid.0,
                "tab_id": 10,
                "method": "browsingContext.navigate",
                "params": { "context": "ctx-foreign", "url": "https://evil.example" }
            }),
        )
        .await;

        match resp {
            ResponseBody::Err(err) => {
                assert_eq!(err.code, ErrorCode::PermissionDenied);
                assert!(err.message.contains("ctx-foreign"));
            }
            other => panic!("expected PermissionDenied for foreign context, got {other:?}"),
        }

        bidi.shutdown_gracefully().await;
        server.abort();
    }

    #[tokio::test]
    async fn bidi_send_does_not_remap_physical_extension_tab_id() {
        use crate::daemon::browsers::{BrowserSink, Liveness, Pending, next_browser_generation};
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio::sync::mpsc;
        use tokio_tungstenite::tungstenite::Message;

        let seen_context = Arc::new(Mutex::new(None::<String>));
        let seen_for_server = Arc::clone(&seen_context);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap_or("");
                if method == "browsingContext.activate" {
                    *seen_for_server.lock().unwrap() =
                        req["params"]["context"].as_str().map(str::to_string);
                }
                let result = match method {
                    "session.new" => json!({ "sessionId": "mock-bidi-remap", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-phys-10", "url": "https://example.com/tab-10" },
                            { "context": "ctx-phys-25", "url": "https://example.com/tab-25" }
                        ]
                    }),
                    _ => json!({}),
                };
                let reply = json!({ "type": "success", "id": id, "result": result });
                let _ = ws.send(Message::Text(reply.to_string())).await;
            }
        });

        let bidi = BidiClient::connect(format!("ws://127.0.0.1:{port}/session"), port)
            .await
            .unwrap();
        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let browser_id = BrowserId("ff-bidi-remap".into());
        let (tx, mut rx) = mpsc::unbounded_channel();
        let browser = Arc::new(BrowserClient {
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
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        state.browsers.insert(Arc::clone(&browser));
        let browser_for_ext = Arc::clone(&browser);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                let bsk_protocol::Frame::Request(req) = frame else {
                    continue;
                };
                if req.method == bsk_protocol::Method::ToolTabList {
                    let _ = browser_for_ext.pending.lock().unwrap().resolve(
                        bsk_protocol::ResponseFrame {
                            id: req.id,
                            body: ResponseBody::Ok(json!({
                                "tabs": [
                                    { "tab_id": 10, "url": "https://example.com/tab-10", "title": "A", "active": true },
                                    { "tab_id": 25, "url": "https://example.com/tab-25", "title": "B", "active": false }
                                ]
                            })),
                        },
                    );
                }
            }
        });
        let sid = SessionId("sess-bidi-remap".into());
        state.sessions.insert(crate::daemon::sessions::Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: browser_id.clone(),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        state
            .enhance
            .install_test_bidi(&browser_id, Arc::clone(&bidi), &[]);
        state
            .enhance
            .install_test_tab_remap(&browser_id, &[(5, 10), (10, 25)]);

        let resp = EnhanceCoordinator::handle_bidi_send(
            Arc::clone(&state),
            &browser_id,
            json!({
                "session_id": sid.0,
                "tab_id": 10,
                "method": "browsingContext.activate",
                "params": {}
            }),
        )
        .await;
        assert!(
            matches!(resp, ResponseBody::Ok(_)),
            "bidi.send failed: {resp:?}"
        );
        assert_eq!(
            seen_context.lock().unwrap().as_deref(),
            Some("ctx-phys-10"),
            "physical tab 10 must not be remapped to tab 25"
        );

        bidi.shutdown_gracefully().await;
        server.abort();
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
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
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
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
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
        let frame = rx
            .try_recv()
            .expect("expected BrowserEnhanceProgress frame");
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

    #[test]
    fn recovery_prompt_single_flight_deduplicates_and_remembers_dismissed_pid() {
        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let browser_id = BrowserId("ff-dedup".into());

        // First acquire succeeds and blocks concurrent second acquire.
        let guard1 = try_acquire_recovery_prompt(&state, &browser_id, Some(4242))
            .expect("first recovery prompt acquire must succeed");
        assert!(
            try_acquire_recovery_prompt(&state, &browser_id, Some(4242)).is_none(),
            "concurrent second recovery prompt must be deduplicated"
        );
        drop(guard1);

        // Mark PID 4242 as dismissed by user; same PID must not re-prompt, new PID may.
        {
            let mut guard = state.enhance.records.lock().unwrap();
            let rec = guard.entry(browser_id.clone()).or_default();
            rec.recovery_prompt_dismissed_pid = Some(4242);
        }
        assert!(
            try_acquire_recovery_prompt(&state, &browser_id, Some(4242)).is_none(),
            "dismissed PID must not re-open recovery prompt on MV3 reconnect"
        );
        let guard2 = try_acquire_recovery_prompt(&state, &browser_id, Some(9999))
            .expect("new Firefox PID should be allowed to prompt again");
        drop(guard2);
    }

    #[tokio::test]
    async fn resolve_browsing_context_does_not_bind_foreign_single_context() {
        use crate::daemon::browsers::{BrowserSink, Liveness, Pending, next_browser_generation};
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio::sync::mpsc;
        use tokio_tungstenite::tungstenite::Message;

        // BiDi server exposes only ONE top-level context belonging to the user's normal tab.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap_or("");
                let result = match method {
                    "session.new" => json!({ "sessionId": "single-ctx", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-user-only", "url": "https://user-mail.example.com/" }
                        ]
                    }),
                    _ => json!({}),
                };
                let reply = json!({ "type": "success", "id": id, "result": result });
                ws.send(Message::Text(reply.to_string())).await.unwrap();
            }
        });

        let bidi = BidiClient::connect(format!("ws://127.0.0.1:{port}/session"), port)
            .await
            .unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let client = Arc::new(BrowserClient {
            id: BrowserId("ff-single-ctx".into()),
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
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        let ext_client = Arc::clone(&client);
        let ext_task =
            tokio::spawn(async move {
                while let Some(frame) = rx.recv().await {
                    if let Frame::Request(req) = frame
                        && req.method == Method::ToolTabList
                    {
                        // Session owns tab 55 with a different URL; user's tab is NOT in this session.
                        let _ = ext_client.pending.lock().unwrap().resolve(
                            bsk_protocol::ResponseFrame {
                                id: req.id,
                                body: ResponseBody::Ok(json!({
                                    "tabs": [
                                        {
                                            "tab_id": 55,
                                            "url": "https://agent-task.example.com/",
                                            "title": "Agent Task",
                                            "active": true
                                        }
                                    ]
                                })),
                            },
                        );
                    }
                }
            });

        let ctx_map = ContextMap::new();
        // Must NOT blindly bind the sole user context `ctx-user-only` to agent tab 55.
        let resolved = resolve_browsing_context_with_probe(
            Some(client.as_ref()),
            "sess-agent",
            &bidi,
            &ctx_map,
            55,
        )
        .await
        .unwrap();
        assert!(
            resolved.is_none(),
            "must not bind unrelated single user context"
        );
        assert!(ctx_map.context_for_tab(55).is_none());

        // Also must NOT bind a tab_id not owned by the session at all.
        let foreign = resolve_browsing_context_with_probe(
            Some(client.as_ref()),
            "sess-agent",
            &bidi,
            &ctx_map,
            999,
        )
        .await
        .unwrap();
        assert!(foreign.is_none(), "must reject tab_id outside session");

        ext_task.abort();
        server.abort();
    }

    #[tokio::test]
    async fn resolve_browsing_context_ignores_user_scope_tabs_and_revalidates_drifted_cache() {
        use crate::daemon::browsers::{BrowserSink, Liveness, Pending, next_browser_generation};
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio::sync::mpsc;
        use tokio_tungstenite::tungstenite::Message;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap_or("");
                let result = match method {
                    "session.new" => json!({ "sessionId": "scope-filter", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-user-blank", "url": "about:blank", "clientWindow": "win-user" },
                            { "context": "ctx-agent-page", "url": "https://example.com/", "clientWindow": "win-agent" }
                        ]
                    }),
                    _ => json!({}),
                };
                let reply = json!({ "type": "success", "id": id, "result": result });
                ws.send(Message::Text(reply.to_string())).await.unwrap();
            }
        });

        let bidi = BidiClient::connect(format!("ws://127.0.0.1:{port}/session"), port)
            .await
            .unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let client = Arc::new(BrowserClient {
            id: BrowserId("ff-scope-filter".into()),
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
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        let ext_client = Arc::clone(&client);
        let ext_task = tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let Frame::Request(req) = frame
                    && req.method == Method::ToolTabList
                {
                    assert_eq!(
                        req.params
                            .as_ref()
                            .and_then(|p| p.get("scope"))
                            .and_then(Value::as_str),
                        Some("agent"),
                        "query_session_tabs must request scope=agent"
                    );
                    // Even if an older extension/mock returns user-scoped tabs alongside agent tabs,
                    // user-scoped tabs must be filtered out.
                    let _ = ext_client.pending.lock().unwrap().resolve(
                        bsk_protocol::ResponseFrame {
                            id: req.id,
                            body: ResponseBody::Ok(json!({
                                "tabs": [
                                    { "tab_id": 1, "url": "about:blank", "title": "New Tab", "active": true, "scope": "user" },
                                    { "tab_id": 169, "url": "https://example.com/", "title": "Example", "active": true, "scope": "agent" }
                                ]
                            })),
                        },
                    );
                }
            }
        });

        let ctx_map = ContextMap::new();
        // Seed a stale/poisoned binding to simulate previous mis-binding to about:blank.
        ctx_map.bind(169, "ctx-user-blank".into());

        let resolved = resolve_browsing_context_with_probe(
            Some(client.as_ref()),
            "sess-agent",
            &bidi,
            &ctx_map,
            0,
        )
        .await
        .unwrap()
        .expect("must resolve active agent tab");
        assert_eq!(resolved.context, "ctx-agent-page");
        assert_eq!(ctx_map.tab_for_context("ctx-agent-page"), Some(169));

        ext_task.abort();
        server.abort();
    }

    #[tokio::test]
    async fn resolve_browsing_context_falls_back_to_cached_binding_when_dialog_blocks_tab_list() {
        use crate::daemon::browsers::{BrowserSink, Liveness, Pending, next_browser_generation};
        use futures_util::{SinkExt, StreamExt};
        use tokio::net::TcpListener;
        use tokio::sync::mpsc;
        use tokio_tungstenite::tungstenite::Message;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let result = match method {
                    "session.new" => json!({ "sessionId": "s-dialog", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-agent-9", "url": "http://127.0.0.1/dialogs", "parent": null, "children": [] }
                        ]
                    }),
                    _ => json!({}),
                };
                let reply = json!({ "type": "success", "id": id, "result": result });
                ws.send(Message::Text(reply.to_string())).await.unwrap();
            }
        });

        let bidi = BidiClient::connect(format!("ws://127.0.0.1:{port}/session"), port)
            .await
            .unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let client = Arc::new(BrowserClient {
            id: BrowserId("ff-dialog-fallback".into()),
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
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        let ext_client = Arc::clone(&client);
        let ext_task =
            tokio::spawn(async move {
                while let Some(frame) = rx.recv().await {
                    if let Frame::Request(req) = frame
                        && req.method == Method::ToolTabList
                    {
                        let _ = ext_client.pending.lock().unwrap().resolve(
                            bsk_protocol::ResponseFrame {
                                id: req.id,
                                body: ResponseBody::Err(bsk_protocol::RpcError {
                                    code: bsk_protocol::ErrorCode::DialogPending,
                                    message: "JavaScript dialog pending".into(),
                                    data: None,
                                }),
                            },
                        );
                    }
                }
            });

        let ctx_map = ContextMap::new();
        ctx_map.bind(9, "ctx-agent-9".into());

        // Known bound tab resolves even while `tool.tab_list` is blocked by dialog_pending.
        let resolved = resolve_browsing_context_with_probe(
            Some(client.as_ref()),
            "sess-dialog",
            &bidi,
            &ctx_map,
            9,
        )
        .await
        .unwrap()
        .expect("cached binding for explicit tab must survive dialog_pending");
        assert_eq!(resolved.context, "ctx-agent-9");

        // Unbound tab or tab_id=0 still fail closed to avoid cross-window leakage.
        assert!(
            resolve_browsing_context_with_probe(
                Some(client.as_ref()),
                "sess-dialog",
                &bidi,
                &ctx_map,
                0,
            )
            .await
            .unwrap()
            .is_none()
        );
        assert!(
            resolve_browsing_context_with_probe(
                Some(client.as_ref()),
                "sess-dialog",
                &bidi,
                &ctx_map,
                99,
            )
            .await
            .unwrap()
            .is_none()
        );

        ext_task.abort();
        server.abort();
    }

    #[tokio::test]
    async fn resolve_browsing_context_disambiguates_single_tab_cross_window_duplicates_via_window_probe()
     {
        use crate::daemon::browsers::{BrowserSink, Liveness, Pending, next_browser_generation};
        use futures_util::{SinkExt, StreamExt};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::net::TcpListener;
        use tokio::sync::mpsc;
        use tokio_tungstenite::tungstenite::Message;

        // Shared BiDi tree state: starts with two identical-URL contexts in different windows
        // (user/leaked session in `cw-foreign`, active session `sess-mobile` in `cw-agent`).
        let probe_entry: Arc<Mutex<Option<(String, String)>>> = Arc::new(Mutex::new(None));
        let probe_entry_srv = Arc::clone(&probe_entry);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let result = match method {
                    "session.new" => json!({ "sessionId": "s-dup-win", "capabilities": {} }),
                    "browsingContext.getTree" => {
                        let mut list = vec![
                            json!({
                                "context": "ctx-foreign-minimal",
                                "url": "http://127.0.0.1:52112/minimal",
                                "clientWindow": "cw-foreign"
                            }),
                            json!({
                                "context": "ctx-agent-minimal",
                                "url": "http://127.0.0.1:52112/minimal",
                                "clientWindow": "cw-agent"
                            }),
                        ];
                        if let Some((ref probe_ctx, ref probe_url)) =
                            *probe_entry_srv.lock().unwrap()
                        {
                            list.push(json!({
                                "context": probe_ctx,
                                "url": probe_url,
                                "clientWindow": "cw-agent"
                            }));
                        }
                        json!({ "contexts": list })
                    }
                    _ => json!({}),
                };
                let reply = json!({ "type": "success", "id": id, "result": result });
                ws.send(Message::Text(reply.to_string())).await.unwrap();
            }
        });

        let bidi = BidiClient::connect(format!("ws://127.0.0.1:{port}/session"), port)
            .await
            .unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let client = Arc::new(BrowserClient {
            id: BrowserId("ff-dup-win".into()),
            origin: "moz-extension://11111111-2222-3333-4444-555555555555".into(),
            engine: bsk_protocol::BrowserEngine::Firefox,
            browser_name: "firefox".into(),
            browser_version: "161.0".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Firefox".into(),
            sink: BrowserSink { tx },
            pending: Mutex::new(Pending::default()),
            generation: next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: Liveness::default(),
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });

        let open_count = Arc::new(AtomicUsize::new(0));
        let close_count = Arc::new(AtomicUsize::new(0));
        let open_count_ext = Arc::clone(&open_count);
        let close_count_ext = Arc::clone(&close_count);
        let probe_entry_ext = Arc::clone(&probe_entry);
        let ext_client = Arc::clone(&client);
        let ext_task = tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                let Frame::Request(req) = frame else {
                    continue;
                };
                match req.method {
                    Method::ToolTabList => {
                        let req_sid = req
                            .params
                            .as_ref()
                            .and_then(|p| p.get("session_id"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let tab_id = if req_sid == "sess-other" { 48 } else { 47 };
                        let _ = ext_client.pending.lock().unwrap().resolve(
                            bsk_protocol::ResponseFrame {
                                id: req.id,
                                body: ResponseBody::Ok(json!({
                                    "tabs": [
                                        {
                                            "tab_id": tab_id,
                                            "url": "http://127.0.0.1:52112/minimal",
                                            "title": "Minimal",
                                            "active": true
                                        }
                                    ]
                                })),
                            },
                        );
                    }
                    Method::EnhanceProbeWindow => {
                        let params: EnhanceProbeWindowParams =
                            serde_json::from_value(req.params.unwrap()).unwrap();
                        let body = match params.action {
                            EnhanceProbeWindowAction::Open => {
                                open_count_ext.fetch_add(1, Ordering::SeqCst);
                                let url = params.url.unwrap();
                                *probe_entry_ext.lock().unwrap() =
                                    Some(("ctx-probe-1".into(), url));
                                ResponseBody::Ok(json!({ "tab_id": 901 }))
                            }
                            EnhanceProbeWindowAction::Close => {
                                close_count_ext.fetch_add(1, Ordering::SeqCst);
                                *probe_entry_ext.lock().unwrap() = None;
                                ResponseBody::Ok(json!({ "tab_id": params.tab_id }))
                            }
                        };
                        let _ = ext_client
                            .pending
                            .lock()
                            .unwrap()
                            .resolve(bsk_protocol::ResponseFrame { id: req.id, body });
                    }
                    _ => {}
                }
            }
        });

        let ctx_map = ContextMap::new();
        // First resolution discovers `cw-agent` via window probe, closes the probe tab,
        // and binds tab 47 strictly to `ctx-agent-minimal` (never `ctx-foreign-minimal`).
        let resolved = resolve_browsing_context_with_probe(
            Some(client.as_ref()),
            "sess-mobile",
            &bidi,
            &ctx_map,
            47,
        )
        .await
        .unwrap()
        .expect("single-tab duplicate URL must resolve via Agent Window anchor probe");
        assert_eq!(resolved.context, "ctx-agent-minimal");
        assert_eq!(open_count.load(Ordering::SeqCst), 1);
        assert_eq!(close_count.load(Ordering::SeqCst), 1);
        assert!(
            probe_entry.lock().unwrap().is_none(),
            "probe tab must be closed"
        );
        assert_eq!(
            ctx_map.client_window_for_session("sess-mobile").as_deref(),
            Some("cw-agent")
        );

        // Even after tab binding invalidation, cached `session -> clientWindow` resolves
        // without opening another probe tab.
        ctx_map.invalidate_tab(47);
        let resolved_again = resolve_browsing_context_with_probe(
            Some(client.as_ref()),
            "sess-mobile",
            &bidi,
            &ctx_map,
            47,
        )
        .await
        .unwrap()
        .expect("cached session clientWindow must resolve without re-probing");
        assert_eq!(resolved_again.context, "ctx-agent-minimal");
        assert_eq!(open_count.load(Ordering::SeqCst), 1);

        // A second concurrent session on the same URL excludes `cw-agent` (owned by `sess-mobile`)
        // and resolves `ctx-foreign-minimal` directly with ZERO probes!
        let resolved_other = resolve_browsing_context_with_probe(
            Some(client.as_ref()),
            "sess-other",
            &bidi,
            &ctx_map,
            48,
        )
        .await
        .unwrap()
        .expect("second session must exclude already-owned clientWindow without probing");
        assert_eq!(resolved_other.context, "ctx-foreign-minimal");
        assert_eq!(open_count.load(Ordering::SeqCst), 1);

        ext_task.abort();
        server.abort();
    }
}
