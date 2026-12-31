//! Daemon-owned Firefox Enhanced Mode native BiDi screencast manager (D8 / V7).
//!
//! Firefox 154+ exposes `browsingContext.startScreencast` / `stopScreencast`, which
//! records a tab directly to a `.webm` file on disk (Firefox 158+ accepts
//! `destinationFolder`; 154–157 writes to a browser-chosen temp path returned in `path`).
//! Because BiDi screencast writes a file rather than emitting CDP `Page.screencastFrame`
//! events, the daemon owns these recordings and serves the standard `tool.video` protocol
//! (`start`, `list`, `status`, `stop`, `read`, `discard`, `exported`) transparently alongside
//! extension-owned recordings.

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use bsk_protocol::error::{ErrorCode, RpcError};
use bsk_protocol::tools::{
    VideoCompleteness, VideoGrant, VideoQuality, VideoReadResult, VideoRecording, VideoState,
};
use serde_json::{Value, json};
use tokio::sync::watch;
use tracing::{debug, warn};

use super::bidi::{BidiClient, BidiCommandError};
use super::browsers::{BrowserClient, BrowserId};
use super::enhance::EnhanceCoordinator;
use super::sessions::SessionId;
use super::state::DaemonState;

const VIDEO_CHUNK_BYTES: usize = 256 * 1024;
const VIDEO_MAX_BYTES: u64 = 256 * 1024 * 1024;
const VIDEO_RETENTION_MS: u64 = 24 * 60 * 60 * 1000;
const VIDEO_MAX_DURATION_MS: u32 = 10 * 60 * 1000;

#[derive(Debug)]
pub enum StartScreencastOutcome {
    Started(Box<VideoGrant>),
    /// Firefox BiDi rejected `browsingContext.startScreencast` as unsupported; caller
    /// should fall back to extension `tabs.captureTab` polling (`degraded: true`).
    UnsupportedFallback,
}

struct BidiVideoEntry {
    browser_id: BrowserId,
    capability: String,
    request_id: String,
    screencast_id: Option<String>,
    file_path: Option<PathBuf>,
    bidi: Option<Arc<BidiClient>>,
    /// Broadcasts the finalized `VideoRecording` when an in-flight `stop_internal`
    /// completes so concurrent `stop` callers never observe an intermediate `Finalizing` state.
    stop_watcher: Option<watch::Sender<Option<VideoRecording>>>,
    recording: VideoRecording,
}

impl std::fmt::Debug for BidiVideoEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BidiVideoEntry")
            .field("browser_id", &self.browser_id)
            .field("recording_id", &self.recording.recording_id)
            .field("state", &self.recording.state)
            .finish()
    }
}

#[derive(Debug)]
pub struct BidiVideoRegistry {
    recordings: Mutex<HashMap<String, BidiVideoEntry>>,
    request_index: Mutex<HashMap<(String, String), String>>,
    declined_sessions: Mutex<HashSet<SessionId>>,
    video_dir: Option<PathBuf>,
    /// Per-browser async mutex serializing `start` (including background cancellation
    /// compensation) so the "one active recording per browser" check, `startScreencast`,
    /// registration, and any cancelled-start `stopScreencast` cleanup cannot race.
    start_locks: Mutex<HashMap<BrowserId, Arc<tokio::sync::Mutex<()>>>>,
}

impl Default for BidiVideoRegistry {
    fn default() -> Self {
        let dir = super::paths::bsk_home()
            .ok()
            .map(|home| home.join("videos"));
        Self::new(dir)
    }
}

impl BidiVideoRegistry {
    pub fn new(video_dir: Option<PathBuf>) -> Self {
        if let Some(ref dir) = video_dir {
            sweep_orphaned_video_files(dir);
        }
        Self {
            recordings: Mutex::new(HashMap::new()),
            request_index: Mutex::new(HashMap::new()),
            declined_sessions: Mutex::new(HashSet::new()),
            video_dir,
            start_locks: Mutex::new(HashMap::new()),
        }
    }

    fn browser_start_lock(&self, browser_id: &BrowserId) -> Arc<tokio::sync::Mutex<()>> {
        let mut guard = self.start_locks.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(
            guard
                .entry(browser_id.clone())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    /// Reconcile any active recordings whose underlying BiDi connection has closed
    /// (e.g. Firefox crashed or enhanced mode was torn down without explicit stop)
    /// so they never permanently occupy the browser's single recording slot.
    fn reconcile_closed_bidi(&self, browser_id: Option<&BrowserId>) {
        let now = now_unix_ms();
        let mut guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
        for entry in guard.values_mut() {
            if let Some(bid) = browser_id
                && entry.browser_id != *bid
            {
                continue;
            }
            if matches!(
                entry.recording.state,
                VideoState::Starting | VideoState::Recording
            ) && entry.bidi.as_ref().is_some_and(|b| b.is_closed())
            {
                entry.bidi = None;
                entry.screencast_id = None;
                entry.recording.state = VideoState::Failed;
                entry.recording.stop_reason = Some("browser_restarted".into());
                entry.recording.completeness = Some(VideoCompleteness::Partial);
                entry.recording.error = Some("Firefox BiDi session closed while recording".into());
                entry.recording.duration_ms = elapsed_ms(&entry.recording, now);
            }
        }
    }

    /// Gracefully stop any active BiDi recordings on `browser_id` before its BiDi
    /// session is torn down (e.g. `restore-normal`). Shutdown waits at most 5 seconds
    /// per recording; the stop itself keeps running after that so a slow Firefox
    /// cannot leave the entry stuck in `Finalizing`.
    pub async fn stop_browser_recordings(self: &Arc<Self>, browser_id: &BrowserId, reason: &str) {
        let active_ids: Vec<String> = {
            let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .values()
                .filter(|entry| {
                    entry.browser_id == *browser_id
                        && matches!(
                            entry.recording.state,
                            VideoState::Starting | VideoState::Recording | VideoState::Finalizing
                        )
                })
                .map(|entry| entry.recording.recording_id.clone())
                .collect()
        };
        for id in active_ids {
            self.spawn_stop(id, reason.to_string(), Duration::from_secs(5))
                .await;
        }
        self.reconcile_closed_bidi(Some(browser_id));
    }

    /// Gracefully stop all active BiDi recordings across all browsers before daemon
    /// shutdown tears down BiDi sessions.
    pub async fn stop_all_recordings(self: &Arc<Self>, reason: &str) {
        let active_ids: Vec<String> = {
            let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .values()
                .filter(|entry| {
                    matches!(
                        entry.recording.state,
                        VideoState::Starting | VideoState::Recording | VideoState::Finalizing
                    )
                })
                .map(|entry| entry.recording.recording_id.clone())
                .collect()
        };
        for id in active_ids {
            self.spawn_stop(id, reason.to_string(), Duration::from_secs(5))
                .await;
        }
    }

    /// Run `stop_internal` on a detached task. `wait_for` bounds only the caller;
    /// dropping the join handle detaches the task instead of cancelling it.
    async fn spawn_stop(
        self: &Arc<Self>,
        recording_id: String,
        reason: String,
        wait_for: Duration,
    ) {
        let registry = Arc::clone(self);
        let task =
            tokio::spawn(async move { registry.stop_internal(&recording_id, &reason).await });
        let _ = tokio::time::timeout(wait_for, task).await;
    }

    pub fn is_video_enhance_declined(&self, session_id: &SessionId) -> bool {
        let guard = self
            .declined_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.contains(session_id)
    }

    pub fn mark_video_enhance_declined(&self, session_id: &SessionId) {
        let mut guard = self
            .declined_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.insert(session_id.clone());
    }

    pub fn clear_video_enhance_declined(&self, session_id: &SessionId) {
        let mut guard = self
            .declined_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.remove(session_id);
    }

    pub fn has_recording(&self, recording_id: &str) -> bool {
        let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
        guard.contains_key(recording_id)
    }

    /// Clean up per-session declined state and asynchronously stop any active BiDi
    /// screencast owned by the ended session.
    pub fn on_session_ended(self: &Arc<Self>, session_id: &SessionId) {
        self.clear_video_enhance_declined(session_id);
        let active_ids: Vec<String> = {
            let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            guard
                .values()
                .filter(|entry| {
                    entry.recording.session_id == session_id.0
                        && matches!(
                            entry.recording.state,
                            VideoState::Starting | VideoState::Recording
                        )
                })
                .map(|entry| entry.recording.recording_id.clone())
                .collect()
        };
        if active_ids.is_empty() {
            return;
        }
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let registry = Arc::clone(self);
            handle.spawn(async move {
                for id in active_ids {
                    let _ = registry.stop_internal(&id, "session_ended").await;
                }
            });
        } else {
            let mut guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            let now = now_unix_ms();
            for id in active_ids {
                if let Some(entry) = guard.get_mut(&id) {
                    entry.bidi = None;
                    entry.screencast_id = None;
                    entry.recording.state = VideoState::Failed;
                    entry.recording.stop_reason = Some("session_ended".into());
                    entry.recording.completeness = Some(VideoCompleteness::Partial);
                    entry.recording.duration_ms = elapsed_ms(&entry.recording, now);
                }
            }
        }
    }

    /// Start a native Firefox BiDi screencast for `session_id` / `tab_id`.
    #[allow(clippy::too_many_arguments)]
    pub async fn start(
        self: &Arc<Self>,
        state: &Arc<DaemonState>,
        browser: &Arc<BrowserClient>,
        session_id: &SessionId,
        tab_id: Option<i64>,
        max_duration_ms: u32,
        quality: VideoQuality,
        request_id: String,
    ) -> Result<StartScreencastOutcome, RpcError> {
        self.prune_expired();

        if !(1000..=VIDEO_MAX_DURATION_MS).contains(&max_duration_ms) {
            return Err(RpcError {
                code: ErrorCode::InvalidParams,
                message: "max_duration_ms must be between 1000 and 600000".into(),
                data: None,
            });
        }

        let start_permit = self.browser_start_lock(&browser.id).lock_owned().await;
        self.reconcile_closed_bidi(Some(&browser.id));

        // Idempotent replay by (session_id, request_id).
        if let Some(existing) = self.find_by_request(&session_id.0, &request_id) {
            return Ok(StartScreencastOutcome::Started(Box::new(existing)));
        }

        // Reject concurrent active BiDi recordings on the same browser.
        {
            let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            if guard.values().any(|entry| {
                entry.browser_id == browser.id
                    && matches!(
                        entry.recording.state,
                        VideoState::Starting | VideoState::Recording | VideoState::Finalizing
                    )
            }) {
                return Err(RpcError {
                    code: ErrorCode::InvalidParams,
                    message: "A video recording is already in progress on this browser".into(),
                    data: None,
                });
            }
        }

        let resolved = EnhanceCoordinator::resolve_session_tab_for_bidi(
            state,
            &browser.id,
            session_id,
            tab_id,
        )
        .await?;

        let frame_rate = match quality {
            VideoQuality::Clear => 30,
            VideoQuality::Standard => 15,
        };
        let major_version = parse_major_version(&browser.browser_version);
        let destination_folder = if major_version.is_none_or(|v| v >= 158) {
            self.ensure_video_dir().ok()
        } else {
            None
        };

        // Run `browsingContext.startScreencast` in an owned task guarded by a Drop-based
        // cancellation compensator: if the caller's future is cancelled mid-flight (e.g.
        // `ToolQueueRegistry::run_exclusive` cancel select), we hand the per-browser
        // start permit to the background cleanup task so any subsequent `start` waits
        // until the compensating `browsingContext.stopScreencast` completes.
        let bidi_for_start = Arc::clone(&resolved.bidi);
        let ctx_for_start = resolved.context.context.clone();
        let folder_for_start = destination_folder.clone();
        let start_handle = tokio::spawn(async move {
            send_start_screencast(
                &bidi_for_start,
                &ctx_for_start,
                frame_rate,
                folder_for_start.as_deref(),
            )
            .await
        });
        let mut cancel_guard = StartScreencastCancelGuard {
            bidi: Arc::clone(&resolved.bidi),
            context: resolved.context.context.clone(),
            handle: Some(start_handle),
            permit: Some(start_permit),
        };
        let start_result = match cancel_guard
            .handle
            .as_mut()
            .expect("start handle present")
            .await
        {
            Ok(res) => {
                // Disarm: caller owns the result now.
                cancel_guard.handle = None;
                res
            }
            Err(join_err) => {
                cancel_guard.handle = None;
                Err(StartCommandError::Failed(format!(
                    "startScreencast task panicked: {join_err}"
                )))
            }
        };

        let started = match start_result {
            Ok(val) => val,
            Err(StartCommandError::Unsupported) => {
                return Ok(StartScreencastOutcome::UnsupportedFallback);
            }
            Err(StartCommandError::Failed(msg)) => {
                return Err(RpcError {
                    code: ErrorCode::CdpFailed,
                    message: format!("Firefox BiDi startScreencast failed: {msg}"),
                    data: None,
                });
            }
        };

        let initial_path = started
            .get("path")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        let Some(screencast_id) = started
            .get("screencast")
            .or_else(|| started.get("id"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string)
        else {
            // Best-effort cleanup so a started screencast cannot leak until Firefox exits.
            let _ = resolved
                .bidi
                .send_command(
                    "browsingContext.stopScreencast",
                    json!({ "context": resolved.context.context }),
                    Duration::from_secs(5),
                )
                .await;
            if let Some(path) = initial_path {
                let _ = std::fs::remove_file(path);
            }
            return Err(RpcError {
                code: ErrorCode::CdpFailed,
                message: "Firefox BiDi startScreencast returned no screencast id".into(),
                data: None,
            });
        };

        let now = now_unix_ms();
        let recording_id = format!("vid_{}", uuid::Uuid::new_v4().simple());
        let capability = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        // Store the physical Firefox tab id. Client responses translate it back to
        // the stable external id once, in the tool response remapper.
        let recording = VideoRecording {
            recording_id: recording_id.clone(),
            session_id: session_id.0.clone(),
            tab_id: resolved.tab_id,
            title: resolved.title,
            state: VideoState::Recording,
            quality,
            created_at: now,
            started_at: Some(now),
            expires_at: now.saturating_add(VIDEO_RETENTION_MS),
            max_duration_ms,
            duration_ms: 0,
            byte_size: 0,
            width: 0,
            height: 0,
            frames: 0,
            dropped_frames: 0,
            stop_reason: None,
            completeness: None,
            error: None,
            exported: false,
            degraded: None,
            format: Some("webm".into()),
        };
        let grant = VideoGrant {
            recording: recording.clone(),
            capability: capability.clone(),
        };

        {
            let mut guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(
                recording_id.clone(),
                BidiVideoEntry {
                    browser_id: browser.id.clone(),
                    capability,
                    request_id: request_id.clone(),
                    screencast_id: Some(screencast_id),
                    file_path: initial_path,
                    bidi: Some(resolved.bidi),
                    stop_watcher: None,
                    recording,
                },
            );
        }
        {
            let mut idx = self.request_index.lock().unwrap_or_else(|e| e.into_inner());
            idx.insert((session_id.0.clone(), request_id), recording_id.clone());
        }

        // Schedule automatic stop at `max_duration_ms`.
        let registry = Arc::clone(self);
        let auto_id = recording_id.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(u64::from(max_duration_ms))).await;
            let _ = registry.stop_internal(&auto_id, "duration_limit").await;
        });

        Ok(StartScreencastOutcome::Started(Box::new(grant)))
    }

    pub fn list(&self, browser_id: &BrowserId) -> Vec<VideoGrant> {
        self.reconcile_closed_bidi(Some(browser_id));
        self.prune_expired();
        let now = now_unix_ms();
        let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
        guard
            .values()
            .filter(|entry| entry.browser_id == *browser_id)
            .map(|entry| {
                let mut rec = entry.recording.clone();
                if rec.state == VideoState::Recording {
                    rec.duration_ms = elapsed_ms(&rec, now);
                }
                VideoGrant {
                    recording: rec,
                    capability: entry.capability.clone(),
                }
            })
            .collect()
    }

    pub fn status(
        &self,
        browser_id: &BrowserId,
        recording_id: &str,
        capability: &str,
    ) -> Result<VideoRecording, RpcError> {
        self.reconcile_closed_bidi(Some(browser_id));
        self.prune_expired();
        let now = now_unix_ms();
        let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
        let entry = self.authorize_entry(&guard, browser_id, recording_id, capability)?;
        let mut rec = entry.recording.clone();
        if rec.state == VideoState::Recording {
            rec.duration_ms = elapsed_ms(&rec, now);
        }
        Ok(rec)
    }

    pub async fn stop(
        self: &Arc<Self>,
        browser_id: &BrowserId,
        recording_id: &str,
        capability: &str,
    ) -> Result<VideoRecording, RpcError> {
        self.reconcile_closed_bidi(Some(browser_id));
        {
            let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            let entry = self.authorize_entry(&guard, browser_id, recording_id, capability)?;
            if matches!(
                entry.recording.state,
                VideoState::Ready | VideoState::Failed
            ) {
                return Ok(entry.recording.clone());
            }
        }
        // Own the finalizer on a task so cancelling this RPC cannot drop it mid-flight
        // and leave the recording permanently in `Finalizing`.
        let registry = Arc::clone(self);
        let recording_id = recording_id.to_string();
        match tokio::spawn(
            async move { registry.stop_internal(&recording_id, "user_stopped").await },
        )
        .await
        {
            Ok(result) => result,
            Err(join_err) => Err(RpcError {
                code: ErrorCode::ProtocolError,
                message: format!("video stop task failed: {join_err}"),
                data: None,
            }),
        }
    }

    async fn stop_internal(
        &self,
        recording_id: &str,
        reason: &str,
    ) -> Result<VideoRecording, RpcError> {
        let mut wait_rx: Option<watch::Receiver<Option<VideoRecording>>> = None;
        let (bidi_opt, screencast_id, initial_path) = {
            let mut guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = guard.get_mut(recording_id) else {
                return Err(RpcError {
                    code: ErrorCode::NotFound,
                    message: format!("Video recording '{recording_id}' not found"),
                    data: None,
                });
            };
            if matches!(
                entry.recording.state,
                VideoState::Ready | VideoState::Failed
            ) {
                return Ok(entry.recording.clone());
            }
            if entry.recording.state == VideoState::Finalizing {
                if let Some(ref tx) = entry.stop_watcher {
                    wait_rx = Some(tx.subscribe());
                } else {
                    return Ok(entry.recording.clone());
                }
                (None, None, None)
            } else {
                entry.recording.state = VideoState::Finalizing;
                let (tx, _rx) = watch::channel(None);
                entry.stop_watcher = Some(tx);
                (
                    entry.bidi.take(),
                    entry.screencast_id.take(),
                    entry.file_path.clone(),
                )
            }
        };

        if let Some(mut rx) = wait_rx {
            let awaited = tokio::time::timeout(Duration::from_secs(20), async {
                loop {
                    if let Some(done) = rx.borrow_and_update().clone() {
                        return Some(done);
                    }
                    if rx.changed().await.is_err() {
                        return rx.borrow().clone();
                    }
                }
            })
            .await
            .ok()
            .flatten();
            if let Some(done) = awaited {
                return Ok(done);
            }
            let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            return guard
                .get(recording_id)
                .map(|entry| entry.recording.clone())
                .ok_or_else(|| RpcError {
                    code: ErrorCode::NotFound,
                    message: format!("Video recording '{recording_id}' not found"),
                    data: None,
                });
        }

        let mut stop_error: Option<String> = None;
        let mut final_path = initial_path;
        if let (Some(bidi), Some(sc_id)) = (bidi_opt, screencast_id) {
            match bidi
                .send_command(
                    "browsingContext.stopScreencast",
                    json!({ "screencast": sc_id }),
                    Duration::from_secs(15),
                )
                .await
            {
                Ok(resp) => {
                    if let Some(path) = resp
                        .get("path")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        final_path = Some(PathBuf::from(path));
                    }
                }
                Err(err) => {
                    warn!(recording_id, %err, "browsingContext.stopScreencast failed");
                    stop_error = Some(err.to_string());
                }
            }
        }

        let byte_size = match final_path.as_deref() {
            Some(path) => wait_for_video_file(path).await,
            None => None,
        };

        let now = now_unix_ms();
        let (final_recording, watcher) = {
            let mut guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            let Some(entry) = guard.get_mut(recording_id) else {
                return Err(RpcError {
                    code: ErrorCode::NotFound,
                    message: format!("Video recording '{recording_id}' not found"),
                    data: None,
                });
            };
            entry.file_path = final_path;
            entry.recording.duration_ms = elapsed_ms(&entry.recording, now);
            match byte_size {
                Some(size) if size > 0 && size <= VIDEO_MAX_BYTES => {
                    entry.recording.state = VideoState::Ready;
                    entry.recording.byte_size = size;
                    entry.recording.stop_reason = Some(reason.to_string());
                    entry.recording.completeness = Some(
                        if matches!(reason, "user_stopped" | "duration_limit" | "size_limit") {
                            VideoCompleteness::Complete
                        } else {
                            VideoCompleteness::Partial
                        },
                    );
                    entry.recording.error = None;
                }
                Some(size) if size > VIDEO_MAX_BYTES => {
                    if let Some(oversized_path) = entry.file_path.take() {
                        let _ = std::fs::remove_file(&oversized_path);
                    }
                    entry.recording.state = VideoState::Failed;
                    entry.recording.byte_size = size;
                    entry.recording.stop_reason = Some("size_limit".into());
                    entry.recording.completeness = Some(VideoCompleteness::Partial);
                    entry.recording.error = Some("Video artifact exceeded 256 MiB limit".into());
                }
                _ => {
                    entry.recording.state = VideoState::Failed;
                    entry.recording.stop_reason = Some("capture_failed".into());
                    entry.recording.completeness = Some(VideoCompleteness::Partial);
                    entry.recording.error = Some(stop_error.unwrap_or_else(|| {
                        "Firefox BiDi screencast produced no readable video file".into()
                    }));
                }
            }
            (entry.recording.clone(), entry.stop_watcher.take())
        };
        if let Some(tx) = watcher {
            let _ = tx.send(Some(final_recording.clone()));
        }
        Ok(final_recording)
    }

    pub async fn read_async(
        &self,
        browser_id: &BrowserId,
        recording_id: &str,
        capability: &str,
        offset: u64,
    ) -> Result<VideoReadResult, RpcError> {
        let (path, byte_size) = self.resolve_readable_file(browser_id, recording_id, capability)?;
        let recording_id_owned = recording_id.to_string();
        tokio::task::spawn_blocking(move || {
            read_video_chunk(&path, &recording_id_owned, byte_size, offset)
        })
        .await
        .map_err(|err| RpcError {
            code: ErrorCode::CdpFailed,
            message: format!("Video read worker failed: {err}"),
            data: None,
        })?
    }

    fn resolve_readable_file(
        &self,
        browser_id: &BrowserId,
        recording_id: &str,
        capability: &str,
    ) -> Result<(PathBuf, u64), RpcError> {
        let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
        let entry = self.authorize_entry(&guard, browser_id, recording_id, capability)?;
        if entry.recording.state != VideoState::Ready {
            return Err(RpcError {
                code: ErrorCode::InvalidParams,
                message: "Recording is not ready; stop it before reading".into(),
                data: None,
            });
        }
        let Some(path) = entry.file_path.clone() else {
            return Err(RpcError {
                code: ErrorCode::NotFound,
                message: "Recording file is unavailable".into(),
                data: None,
            });
        };
        Ok((path, entry.recording.byte_size))
    }

    pub fn read(
        &self,
        browser_id: &BrowserId,
        recording_id: &str,
        capability: &str,
        offset: u64,
    ) -> Result<VideoReadResult, RpcError> {
        let (path, byte_size) = self.resolve_readable_file(browser_id, recording_id, capability)?;
        read_video_chunk(&path, recording_id, byte_size, offset)
    }

    pub fn discard(
        &self,
        browser_id: &BrowserId,
        recording_id: &str,
        capability: &str,
    ) -> Result<Value, RpcError> {
        self.reconcile_closed_bidi(Some(browser_id));
        let removed = {
            let mut guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            let entry = self.authorize_entry(&guard, browser_id, recording_id, capability)?;
            if matches!(
                entry.recording.state,
                VideoState::Starting | VideoState::Recording | VideoState::Finalizing
            ) {
                return Err(RpcError {
                    code: ErrorCode::InvalidParams,
                    message: "Stop the recording before discarding it".into(),
                    data: None,
                });
            }
            guard.remove(recording_id)
        };
        if let Some(entry) = removed {
            let mut idx = self.request_index.lock().unwrap_or_else(|e| e.into_inner());
            idx.remove(&(entry.recording.session_id, entry.request_id));
            if let Some(path) = entry.file_path
                && let Err(err) = std::fs::remove_file(&path)
                && err.kind() != std::io::ErrorKind::NotFound
            {
                debug!(path = %path.display(), %err, "failed to remove discarded video file");
            }
        }
        Ok(json!({ "discarded": true }))
    }

    pub fn mark_exported(
        &self,
        browser_id: &BrowserId,
        recording_id: &str,
        capability: &str,
    ) -> Result<Value, RpcError> {
        let mut guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
        let entry = self.authorize_entry_mut(&mut guard, browser_id, recording_id, capability)?;
        entry.recording.exported = true;
        Ok(json!({ "exported": true }))
    }

    fn find_by_request(&self, session_id: &str, request_id: &str) -> Option<VideoGrant> {
        let recording_id = {
            let idx = self.request_index.lock().unwrap_or_else(|e| e.into_inner());
            idx.get(&(session_id.to_string(), request_id.to_string()))
                .cloned()
        }?;
        let now = now_unix_ms();
        let guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
        let entry = guard.get(&recording_id)?;
        let mut rec = entry.recording.clone();
        if rec.state == VideoState::Recording {
            rec.duration_ms = elapsed_ms(&rec, now);
        }
        Some(VideoGrant {
            recording: rec,
            capability: entry.capability.clone(),
        })
    }

    fn authorize_entry<'a>(
        &self,
        guard: &'a HashMap<String, BidiVideoEntry>,
        browser_id: &BrowserId,
        recording_id: &str,
        capability: &str,
    ) -> Result<&'a BidiVideoEntry, RpcError> {
        let Some(entry) = guard.get(recording_id) else {
            return Err(RpcError {
                code: ErrorCode::NotFound,
                message: format!("Video recording '{recording_id}' not found"),
                data: None,
            });
        };
        if entry.browser_id != *browser_id || entry.capability != capability {
            return Err(RpcError {
                code: ErrorCode::PermissionDenied,
                message: "Video recording capability or browser mismatch".into(),
                data: None,
            });
        }
        Ok(entry)
    }

    fn authorize_entry_mut<'a>(
        &self,
        guard: &'a mut HashMap<String, BidiVideoEntry>,
        browser_id: &BrowserId,
        recording_id: &str,
        capability: &str,
    ) -> Result<&'a mut BidiVideoEntry, RpcError> {
        let Some(entry) = guard.get_mut(recording_id) else {
            return Err(RpcError {
                code: ErrorCode::NotFound,
                message: format!("Video recording '{recording_id}' not found"),
                data: None,
            });
        };
        if entry.browser_id != *browser_id || entry.capability != capability {
            return Err(RpcError {
                code: ErrorCode::PermissionDenied,
                message: "Video recording capability or browser mismatch".into(),
                data: None,
            });
        }
        Ok(entry)
    }

    fn prune_expired(&self) {
        let now = now_unix_ms();
        let mut expired = Vec::new();
        {
            let mut guard = self.recordings.lock().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<String> = guard
                .values()
                .filter(|entry| {
                    matches!(
                        entry.recording.state,
                        VideoState::Ready | VideoState::Failed
                    ) && entry.recording.expires_at <= now
                })
                .map(|entry| entry.recording.recording_id.clone())
                .collect();
            for id in ids {
                if let Some(entry) = guard.remove(&id) {
                    expired.push(entry);
                }
            }
        }
        if !expired.is_empty() {
            let mut idx = self.request_index.lock().unwrap_or_else(|e| e.into_inner());
            for entry in expired {
                idx.remove(&(entry.recording.session_id, entry.request_id));
                if let Some(path) = entry.file_path {
                    let _ = std::fs::remove_file(path);
                }
            }
        }
    }

    fn ensure_video_dir(&self) -> std::io::Result<PathBuf> {
        let dir = self
            .video_dir
            .clone()
            .unwrap_or_else(|| std::env::temp_dir().join("bsk-videos"));
        std::fs::create_dir_all(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        }
        Ok(dir)
    }
}

struct StartScreencastCancelGuard {
    bidi: Arc<BidiClient>,
    context: String,
    handle: Option<tokio::task::JoinHandle<Result<Value, StartCommandError>>>,
    permit: Option<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for StartScreencastCancelGuard {
    fn drop(&mut self) {
        let Some(handle) = self.handle.take() else {
            return;
        };
        let permit = self.permit.take();
        let bidi = Arc::clone(&self.bidi);
        let context = self.context.clone();
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            rt.spawn(async move {
                // Keep the per-browser start lock held until the in-flight start settles
                // and any compensating `stopScreencast` finishes so a quick retry on the
                // same browser never races with the cancellation cleanup.
                let _permit = permit;
                let Ok(Ok(Ok(started))) =
                    tokio::time::timeout(Duration::from_secs(35), handle).await
                else {
                    return;
                };
                let sc_id = started
                    .get("screencast")
                    .or_else(|| started.get("id"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                let initial_path = started
                    .get("path")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(PathBuf::from);
                let stop_params = match sc_id {
                    Some(id) => json!({ "screencast": id }),
                    None => json!({ "context": context }),
                };
                let stopped_path = bidi
                    .send_command(
                        "browsingContext.stopScreencast",
                        stop_params,
                        Duration::from_secs(10),
                    )
                    .await
                    .ok()
                    .and_then(|resp| {
                        resp.get("path")
                            .and_then(Value::as_str)
                            .filter(|s| !s.is_empty())
                            .map(PathBuf::from)
                    });
                if let Some(path) = stopped_path.or(initial_path) {
                    let _ = std::fs::remove_file(path);
                }
            });
        }
    }
}

#[derive(Debug)]
enum StartCommandError {
    Unsupported,
    Failed(String),
}

async fn send_start_screencast(
    bidi: &BidiClient,
    context: &str,
    frame_rate: u32,
    destination_folder: Option<&Path>,
) -> Result<Value, StartCommandError> {
    let build_params = |folder: Option<&Path>| {
        let mut obj = serde_json::Map::new();
        obj.insert("context".into(), Value::String(context.to_string()));
        obj.insert("video".into(), json!({ "frameRate": frame_rate }));
        if let Some(dir) = folder {
            obj.insert(
                "destinationFolder".into(),
                Value::String(dir.to_string_lossy().into_owned()),
            );
        }
        Value::Object(obj)
    };

    match bidi
        .send_command(
            "browsingContext.startScreencast",
            build_params(destination_folder),
            Duration::from_secs(15),
        )
        .await
    {
        Ok(val) => Ok(Value::Object(val)),
        Err(BidiCommandError::Remote { error, message }) => {
            // Firefox 154–157 supports `startScreencast` without `destinationFolder`.
            if destination_folder.is_some() && error == "invalid argument" {
                match bidi
                    .send_command(
                        "browsingContext.startScreencast",
                        build_params(None),
                        Duration::from_secs(15),
                    )
                    .await
                {
                    Ok(val) => return Ok(Value::Object(val)),
                    Err(BidiCommandError::Remote { error: err2, .. })
                        if err2 == "unknown command" || err2 == "unsupported operation" =>
                    {
                        return Err(StartCommandError::Unsupported);
                    }
                    Err(err2) => return Err(StartCommandError::Failed(err2.to_string())),
                }
            }
            if error == "unknown command" || error == "unsupported operation" {
                Err(StartCommandError::Unsupported)
            } else {
                Err(StartCommandError::Failed(format!("{error}: {message}")))
            }
        }
        Err(err) => Err(StartCommandError::Failed(err.to_string())),
    }
}

async fn wait_for_video_file(path: &Path) -> Option<u64> {
    let mut prev_size: Option<u64> = None;
    for _ in 0..10 {
        if let Ok(meta) = std::fs::metadata(path) {
            let len = meta.len();
            if len > 0 && prev_size == Some(len) {
                return Some(len);
            }
            if len > 0 {
                prev_size = Some(len);
            }
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    std::fs::metadata(path)
        .ok()
        .map(|m| m.len())
        .filter(|&n| n > 0)
}

pub fn parse_major_version(version: &str) -> Option<u32> {
    version
        .split('.')
        .next()
        .and_then(|s| s.parse::<u32>().ok())
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn elapsed_ms(rec: &VideoRecording, now_ms: u64) -> u64 {
    let started = rec.started_at.unwrap_or(rec.created_at);
    now_ms
        .saturating_sub(started)
        .min(u64::from(rec.max_duration_ms))
}

fn sweep_orphaned_video_files(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("webm") {
            continue;
        }
        if entry.file_type().is_ok_and(|ft| ft.is_file()) {
            let _ = std::fs::remove_file(&path);
        }
    }
}

fn read_video_chunk(
    path: &Path,
    recording_id: &str,
    byte_size: u64,
    offset: u64,
) -> Result<VideoReadResult, RpcError> {
    if offset >= byte_size {
        return Err(RpcError {
            code: ErrorCode::InvalidParams,
            message: format!("Read offset {offset} out of bounds for {byte_size}-byte video"),
            data: None,
        });
    }
    let mut file = std::fs::File::open(path).map_err(|err| RpcError {
        code: ErrorCode::NotFound,
        message: format!("Failed to open video file {}: {err}", path.display()),
        data: None,
    })?;
    file.seek(SeekFrom::Start(offset)).map_err(|err| RpcError {
        code: ErrorCode::CdpFailed,
        message: format!("Failed to seek video file: {err}"),
        data: None,
    })?;
    let to_read = usize::try_from((byte_size - offset).min(VIDEO_CHUNK_BYTES as u64))
        .unwrap_or(VIDEO_CHUNK_BYTES);
    let mut buf = vec![0u8; to_read];
    let mut total_read = 0;
    while total_read < to_read {
        let n = file.read(&mut buf[total_read..]).map_err(|err| RpcError {
            code: ErrorCode::CdpFailed,
            message: format!("Failed to read video file: {err}"),
            data: None,
        })?;
        if n == 0 {
            break;
        }
        total_read += n;
    }
    buf.truncate(total_read);
    let next_offset = offset + buf.len() as u64;
    let data_base64 = base64::engine::general_purpose::STANDARD.encode(&buf);

    Ok(VideoReadResult {
        recording_id: recording_id.to_string(),
        offset,
        byte_size,
        next_offset,
        data_base64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::sessions::{Session, SessionId};
    use crate::daemon::start::DaemonConfig;
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio_tungstenite::tungstenite::Message;

    #[tokio::test]
    async fn bidi_screencast_start_stop_read_and_discard_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let video_dir = dir.path().join("videos");
        let output_webm = video_dir.join("recorded.webm");
        let payload_bytes = b"\x1a\x45\xdf\xa3mock-webm-content-0123456789".to_vec();

        // Mock Firefox BiDi WebSocket server supporting session.new, getTree,
        // startScreencast, and stopScreencast.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let out_for_server = output_webm.clone();
        let bytes_for_server = payload_bytes.clone();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let result = match method {
                    "session.new" => json!({ "sessionId": "bidi-s1", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-tab-1", "url": "https://example.com/rec" }
                        ]
                    }),
                    "browsingContext.startScreencast" => {
                        assert_eq!(req["params"]["context"], "ctx-tab-1");
                        assert_eq!(req["params"]["video"]["frameRate"], 30);
                        assert!(req["params"].get("destinationFolder").is_some());
                        json!({
                            "screencast": "sc-42",
                            "path": out_for_server.to_string_lossy(),
                        })
                    }
                    "browsingContext.stopScreencast" => {
                        assert_eq!(req["params"]["screencast"], "sc-42");
                        std::fs::create_dir_all(out_for_server.parent().unwrap()).unwrap();
                        std::fs::write(&out_for_server, &bytes_for_server).unwrap();
                        json!({ "path": out_for_server.to_string_lossy() })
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

        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let browser = Arc::new(BrowserClient {
            id: BrowserId("ff-vid-1".into()),
            origin: "moz-extension://11111111-2222-3333-4444-555555555555".into(),
            engine: bsk_protocol::BrowserEngine::Firefox,
            browser_name: "Firefox".into(),
            browser_version: "158.0".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Firefox".into(),
            sink: crate::daemon::browsers::BrowserSink { tx },
            pending: Mutex::new(crate::daemon::browsers::Pending::default()),
            generation: crate::daemon::browsers::next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: crate::daemon::browsers::Liveness::default(),
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        state.browsers.insert(Arc::clone(&browser));
        // Extension mock responder for `tool.tab_list`.
        let browser_for_ext = Arc::clone(&browser);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let bsk_protocol::Frame::Request(req) = frame
                    && req.method == bsk_protocol::Method::ToolTabList
                {
                    let _ = browser_for_ext.pending.lock().unwrap().resolve(
                        bsk_protocol::ResponseFrame {
                            id: req.id,
                            body: bsk_protocol::ResponseBody::Ok(json!({
                                "tabs": [
                                    {
                                        "tab_id": 77,
                                        "url": "https://example.com/rec",
                                        "title": "Demo Page",
                                        "active": true
                                    }
                                ]
                            })),
                        },
                    );
                }
            }
        });

        let sid = SessionId("sess-vid-1".into());
        state.sessions.insert(Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: browser.id.clone(),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        state.enhance.install_test_bidi(&browser.id, bidi, &[]);

        let registry = Arc::new(BidiVideoRegistry::new(Some(video_dir)));
        let outcome = registry
            .start(
                &state,
                &browser,
                &sid,
                Some(77),
                60_000,
                VideoQuality::Clear,
                "req-12345678".into(),
            )
            .await
            .unwrap();
        let grant = match outcome {
            StartScreencastOutcome::Started(g) => g,
            StartScreencastOutcome::UnsupportedFallback => panic!("expected native BiDi start"),
        };
        assert_eq!(grant.recording.state, VideoState::Recording);
        assert_eq!(grant.recording.tab_id, 77);
        assert_eq!(grant.recording.title, "Demo Page");
        assert_eq!(grant.recording.degraded, None);
        assert_eq!(grant.recording.format.as_deref(), Some("webm"));

        // Idempotent replay with same request_id returns the same grant.
        let replay = registry
            .start(
                &state,
                &browser,
                &sid,
                Some(77),
                60_000,
                VideoQuality::Clear,
                "req-12345678".into(),
            )
            .await
            .unwrap();
        match replay {
            StartScreencastOutcome::Started(g2) => {
                assert_eq!(g2.recording.recording_id, grant.recording.recording_id);
            }
            _ => panic!("expected idempotent replay"),
        }

        let stopped = registry
            .stop(
                &browser.id,
                &grant.recording.recording_id,
                &grant.capability,
            )
            .await
            .unwrap();
        assert_eq!(stopped.state, VideoState::Ready);
        assert_eq!(stopped.byte_size, payload_bytes.len() as u64);
        assert_eq!(stopped.completeness, Some(VideoCompleteness::Complete));
        assert_eq!(stopped.degraded, None);

        let chunk = registry
            .read(
                &browser.id,
                &grant.recording.recording_id,
                &grant.capability,
                0,
            )
            .unwrap();
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&chunk.data_base64)
            .unwrap();
        assert_eq!(decoded, payload_bytes);
        assert_eq!(chunk.next_offset, payload_bytes.len() as u64);

        registry
            .mark_exported(
                &browser.id,
                &grant.recording.recording_id,
                &grant.capability,
            )
            .unwrap();
        let status = registry
            .status(
                &browser.id,
                &grant.recording.recording_id,
                &grant.capability,
            )
            .unwrap();
        assert!(status.exported);

        registry
            .discard(
                &browser.id,
                &grant.recording.recording_id,
                &grant.capability,
            )
            .unwrap();
        assert!(!output_webm.exists());
        assert!(!registry.has_recording(&grant.recording.recording_id));
    }

    #[test]
    fn declined_video_enhance_is_scoped_per_session() {
        let registry = Arc::new(BidiVideoRegistry::new(None));
        let s1 = SessionId("sess-1".into());
        let s2 = SessionId("sess-2".into());
        assert!(!registry.is_video_enhance_declined(&s1));
        assert!(!registry.is_video_enhance_declined(&s2));

        registry.mark_video_enhance_declined(&s1);
        assert!(registry.is_video_enhance_declined(&s1));
        assert!(!registry.is_video_enhance_declined(&s2));

        registry.on_session_ended(&s1);
        assert!(!registry.is_video_enhance_declined(&s1));
    }

    #[tokio::test]
    async fn bidi_screencast_retries_without_destination_folder_and_falls_back_on_unsupported() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut attempts = 0;
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let reply = match method {
                    "session.new" => json!({
                        "type": "success",
                        "id": id,
                        "result": { "sessionId": "bidi-s2", "capabilities": {} }
                    }),
                    "browsingContext.startScreencast" => {
                        attempts += 1;
                        if attempts == 1 {
                            assert!(req["params"].get("destinationFolder").is_some());
                            json!({
                                "type": "error",
                                "id": id,
                                "error": "invalid argument",
                                "message": "destinationFolder unsupported on 154-157"
                            })
                        } else if attempts == 2 {
                            assert!(req["params"].get("destinationFolder").is_none());
                            json!({
                                "type": "success",
                                "id": id,
                                "result": { "screencast": "sc-155", "path": "/tmp/ff155.webm" }
                            })
                        } else {
                            json!({
                                "type": "error",
                                "id": id,
                                "error": "unknown command",
                                "message": "not supported"
                            })
                        }
                    }
                    _ => json!({ "type": "success", "id": id, "result": {} }),
                };
                ws.send(Message::Text(reply.to_string())).await.unwrap();
            }
        });

        let bidi = BidiClient::connect(format!("ws://127.0.0.1:{port}/session"), port)
            .await
            .unwrap();
        // Attempt 1 (with destinationFolder -> invalid argument) retries without it and succeeds.
        let started = send_start_screencast(&bidi, "ctx-1", 15, Some(Path::new("/tmp/videos")))
            .await
            .expect("retry without destinationFolder must succeed");
        assert_eq!(started["screencast"], "sc-155");

        // Attempt 3 returns `unknown command` -> mapped to `Unsupported` for graceful fallback.
        let err = send_start_screencast(&bidi, "ctx-1", 15, None).await;
        assert!(matches!(err, Err(StartCommandError::Unsupported)));
    }

    #[tokio::test]
    async fn concurrent_stop_waits_for_finalizing_and_both_receive_ready() {
        let dir = tempfile::tempdir().unwrap();
        let video_dir = dir.path().join("videos");
        let output_webm = video_dir.join("concurrent.webm");
        let payload_bytes = b"\x1a\x45\xdf\xa3concurrent-stop-payload".to_vec();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let out_for_server = output_webm.clone();
        let bytes_for_server = payload_bytes.clone();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let result = match method {
                    "session.new" => json!({ "sessionId": "bidi-conc", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-conc-1", "url": "https://example.com/conc" }
                        ]
                    }),
                    "browsingContext.startScreencast" => json!({
                        "screencast": "sc-conc",
                        "path": out_for_server.to_string_lossy(),
                    }),
                    "browsingContext.stopScreencast" => {
                        // Simulate slow stop flush so the second stop hits Finalizing.
                        tokio::time::sleep(Duration::from_millis(200)).await;
                        std::fs::create_dir_all(out_for_server.parent().unwrap()).unwrap();
                        std::fs::write(&out_for_server, &bytes_for_server).unwrap();
                        json!({ "path": out_for_server.to_string_lossy() })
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
        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let browser = Arc::new(BrowserClient {
            id: BrowserId("ff-conc-1".into()),
            origin: "moz-extension://11111111-2222-3333-4444-555555555555".into(),
            engine: bsk_protocol::BrowserEngine::Firefox,
            browser_name: "Firefox".into(),
            browser_version: "158.0".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Firefox".into(),
            sink: crate::daemon::browsers::BrowserSink { tx },
            pending: Mutex::new(crate::daemon::browsers::Pending::default()),
            generation: crate::daemon::browsers::next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: crate::daemon::browsers::Liveness::default(),
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        state.browsers.insert(Arc::clone(&browser));
        let browser_for_ext = Arc::clone(&browser);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let bsk_protocol::Frame::Request(req) = frame
                    && req.method == bsk_protocol::Method::ToolTabList
                {
                    let _ = browser_for_ext.pending.lock().unwrap().resolve(
                        bsk_protocol::ResponseFrame {
                            id: req.id,
                            body: bsk_protocol::ResponseBody::Ok(json!({
                                "tabs": [
                                    {
                                        "tab_id": 88,
                                        "url": "https://example.com/conc",
                                        "title": "Concurrent Stop",
                                        "active": true
                                    }
                                ]
                            })),
                        },
                    );
                }
            }
        });

        let sid = SessionId("sess-conc-1".into());
        state.sessions.insert(Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: browser.id.clone(),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        state.enhance.install_test_bidi(&browser.id, bidi, &[]);

        let registry = Arc::new(BidiVideoRegistry::new(Some(video_dir)));
        let grant = match registry
            .start(
                &state,
                &browser,
                &sid,
                Some(88),
                60_000,
                VideoQuality::Standard,
                "req-concurrent-1".into(),
            )
            .await
            .unwrap()
        {
            StartScreencastOutcome::Started(g) => g,
            _ => panic!("expected native BiDi start"),
        };

        let (r1, r2) = tokio::join!(
            registry.stop(
                &browser.id,
                &grant.recording.recording_id,
                &grant.capability
            ),
            async {
                tokio::time::sleep(Duration::from_millis(30)).await;
                registry
                    .stop(
                        &browser.id,
                        &grant.recording.recording_id,
                        &grant.capability,
                    )
                    .await
            }
        );
        let rec1 = r1.unwrap();
        let rec2 = r2.unwrap();
        assert_eq!(rec1.state, VideoState::Ready);
        assert_eq!(rec2.state, VideoState::Ready);
        assert_eq!(rec1.byte_size, payload_bytes.len() as u64);
        assert_eq!(rec2.byte_size, payload_bytes.len() as u64);
    }

    #[tokio::test]
    async fn missing_screencast_id_sends_best_effort_stop_and_cleans_file() {
        let dir = tempfile::tempdir().unwrap();
        let leaked_path = dir.path().join("leaked.webm");
        std::fs::write(&leaked_path, b"partial").unwrap();

        let stopped_context = Arc::new(Mutex::new(None::<String>));
        let stopped_for_server = Arc::clone(&stopped_context);
        let path_for_server = leaked_path.clone();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let result = match method {
                    "session.new" => json!({ "sessionId": "bidi-miss", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-miss-1", "url": "https://example.com/miss" }
                        ]
                    }),
                    "browsingContext.startScreencast" => json!({
                        // Deliberately missing `screencast` id
                        "path": path_for_server.to_string_lossy(),
                    }),
                    "browsingContext.stopScreencast" => {
                        *stopped_for_server.lock().unwrap() =
                            req["params"]["context"].as_str().map(ToString::to_string);
                        json!({})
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
        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let browser = Arc::new(BrowserClient {
            id: BrowserId("ff-miss-1".into()),
            origin: "moz-extension://11111111-2222-3333-4444-555555555555".into(),
            engine: bsk_protocol::BrowserEngine::Firefox,
            browser_name: "Firefox".into(),
            browser_version: "158.0".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Firefox".into(),
            sink: crate::daemon::browsers::BrowserSink { tx },
            pending: Mutex::new(crate::daemon::browsers::Pending::default()),
            generation: crate::daemon::browsers::next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: crate::daemon::browsers::Liveness::default(),
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        state.browsers.insert(Arc::clone(&browser));
        let browser_for_ext = Arc::clone(&browser);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let bsk_protocol::Frame::Request(req) = frame
                    && req.method == bsk_protocol::Method::ToolTabList
                {
                    let _ = browser_for_ext.pending.lock().unwrap().resolve(
                        bsk_protocol::ResponseFrame {
                            id: req.id,
                            body: bsk_protocol::ResponseBody::Ok(json!({
                                "tabs": [
                                    {
                                        "tab_id": 91,
                                        "url": "https://example.com/miss",
                                        "title": "Missing ID",
                                        "active": true
                                    }
                                ]
                            })),
                        },
                    );
                }
            }
        });

        let sid = SessionId("sess-miss-1".into());
        state.sessions.insert(Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: browser.id.clone(),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        state.enhance.install_test_bidi(&browser.id, bidi, &[]);

        let registry = Arc::new(BidiVideoRegistry::new(Some(dir.path().to_path_buf())));
        let err = registry
            .start(
                &state,
                &browser,
                &sid,
                Some(91),
                60_000,
                VideoQuality::Standard,
                "req-missing-id".into(),
            )
            .await
            .expect_err("missing screencast id must fail");
        assert_eq!(err.code, ErrorCode::CdpFailed);
        assert_eq!(
            stopped_context.lock().unwrap().as_deref(),
            Some("ctx-miss-1"),
            "must send best-effort stopScreencast for the context"
        );
        assert!(
            !leaked_path.exists(),
            "must remove leaked partial video file"
        );
    }

    #[tokio::test]
    async fn tab_id_is_not_double_remapped_after_firefox_restart() {
        let dir = tempfile::tempdir().unwrap();
        let output_webm = dir.path().join("remap.webm");

        let started_context = Arc::new(Mutex::new(None::<String>));
        let started_for_server = Arc::clone(&started_context);
        let out_for_server = output_webm.clone();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let result = match method {
                    "session.new" => json!({ "sessionId": "bidi-remap", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-phys-10", "url": "https://example.com/tab-10" },
                            { "context": "ctx-phys-25", "url": "https://example.com/tab-25" }
                        ]
                    }),
                    "browsingContext.startScreencast" => {
                        *started_for_server.lock().unwrap() =
                            req["params"]["context"].as_str().map(ToString::to_string);
                        json!({
                            "screencast": "sc-remap",
                            "path": out_for_server.to_string_lossy(),
                        })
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
        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let browser = Arc::new(BrowserClient {
            id: BrowserId("ff-remap-1".into()),
            origin: "moz-extension://11111111-2222-3333-4444-555555555555".into(),
            engine: bsk_protocol::BrowserEngine::Firefox,
            browser_name: "Firefox".into(),
            browser_version: "158.0".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Firefox".into(),
            sink: crate::daemon::browsers::BrowserSink { tx },
            pending: Mutex::new(crate::daemon::browsers::Pending::default()),
            generation: crate::daemon::browsers::next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: crate::daemon::browsers::Liveness::default(),
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        state.browsers.insert(Arc::clone(&browser));
        let browser_for_ext = Arc::clone(&browser);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let bsk_protocol::Frame::Request(req) = frame
                    && req.method == bsk_protocol::Method::ToolTabList
                {
                    let _ = browser_for_ext.pending.lock().unwrap().resolve(
                        bsk_protocol::ResponseFrame {
                            id: req.id,
                            body: bsk_protocol::ResponseBody::Ok(json!({
                                "tabs": [
                                    {
                                        "tab_id": 10,
                                        "url": "https://example.com/tab-10",
                                        "title": "Target Tab (old 5 -> phys 10)",
                                        "active": true
                                    },
                                    {
                                        "tab_id": 25,
                                        "url": "https://example.com/tab-25",
                                        "title": "Other Tab (old 10 -> phys 25)",
                                        "active": false
                                    }
                                ]
                            })),
                        },
                    );
                }
            }
        });

        let sid = SessionId("sess-remap-1".into());
        state.sessions.insert(Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: browser.id.clone(),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        // Overlapping post-restart remap: old 5 -> phys 10, old 10 -> phys 25.
        state.enhance.install_test_bidi(&browser.id, bidi, &[]);
        state
            .enhance
            .install_test_tab_remap(&browser.id, &[(5, 10), (10, 25)]);

        let registry = Arc::new(BidiVideoRegistry::new(Some(dir.path().to_path_buf())));
        // Caller (`handle_tool_dispatch`) already remapped external tab 5 -> physical tab 10.
        let mapped_physical = state.enhance.resolve_tab_id(&browser.id, 5);
        assert_eq!(mapped_physical, 10);

        let grant = match registry
            .start(
                &state,
                &browser,
                &sid,
                Some(mapped_physical),
                60_000,
                VideoQuality::Standard,
                "req-remap-1234".into(),
            )
            .await
            .unwrap()
        {
            StartScreencastOutcome::Started(g) => g,
            _ => panic!("expected native BiDi start"),
        };
        assert_eq!(
            started_context.lock().unwrap().as_deref(),
            Some("ctx-phys-10"),
            "must record physical tab 10, NOT double-remapped tab 25"
        );
        assert_eq!(
            grant.recording.tab_id, 10,
            "registry stores physical tab 10; response translation happens once later"
        );
    }

    #[tokio::test]
    async fn concurrent_starts_on_same_browser_cannot_both_pass() {
        let dir = tempfile::tempdir().unwrap();
        let output_webm = dir.path().join("race.webm");
        let starts = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let starts_for_server = Arc::clone(&starts);
        let out_for_server = output_webm.clone();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let result = match method {
                    "session.new" => json!({ "sessionId": "bidi-race", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-race", "url": "https://example.com/race" }
                        ]
                    }),
                    "browsingContext.startScreencast" => {
                        starts_for_server.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        tokio::time::sleep(Duration::from_millis(150)).await;
                        json!({
                            "screencast": "sc-race",
                            "path": out_for_server.to_string_lossy(),
                        })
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
        let state = Arc::new(DaemonState::new(crate::daemon::start::DaemonConfig::new(0)));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let browser = Arc::new(BrowserClient {
            id: BrowserId("ff-race-1".into()),
            origin: "moz-extension://11111111-2222-3333-4444-555555555555".into(),
            engine: bsk_protocol::BrowserEngine::Firefox,
            browser_name: "Firefox".into(),
            browser_version: "158.0".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Firefox".into(),
            sink: crate::daemon::browsers::BrowserSink { tx },
            pending: Mutex::new(crate::daemon::browsers::Pending::default()),
            generation: crate::daemon::browsers::next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: crate::daemon::browsers::Liveness::default(),
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        state.browsers.insert(Arc::clone(&browser));
        let browser_for_ext = Arc::clone(&browser);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let bsk_protocol::Frame::Request(req) = frame
                    && req.method == bsk_protocol::Method::ToolTabList
                {
                    let _ = browser_for_ext.pending.lock().unwrap().resolve(
                        bsk_protocol::ResponseFrame {
                            id: req.id,
                            body: bsk_protocol::ResponseBody::Ok(json!({
                                "tabs": [{
                                    "tab_id": 7,
                                    "url": "https://example.com/race",
                                    "title": "Race",
                                    "active": true
                                }]
                            })),
                        },
                    );
                }
            }
        });
        let sid = SessionId("sess-race-1".into());
        state.sessions.insert(Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: browser.id.clone(),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        state
            .enhance
            .install_test_bidi(&browser.id, bidi, &[(7, "ctx-race")]);
        let registry = Arc::new(BidiVideoRegistry::new(Some(dir.path().to_path_buf())));
        let first = {
            let registry = Arc::clone(&registry);
            let state = Arc::clone(&state);
            let browser = Arc::clone(&browser);
            let sid = sid.clone();
            tokio::spawn(async move {
                registry
                    .start(
                        &state,
                        &browser,
                        &sid,
                        Some(7),
                        60_000,
                        VideoQuality::Standard,
                        "req-race-a".into(),
                    )
                    .await
            })
        };
        tokio::time::sleep(Duration::from_millis(30)).await;
        let second = registry
            .start(
                &state,
                &browser,
                &sid,
                Some(7),
                60_000,
                VideoQuality::Standard,
                "req-race-b".into(),
            )
            .await;
        let first = first.await.unwrap();
        let outcomes = [first, second];
        let successes = outcomes
            .iter()
            .filter(|res| matches!(res, Ok(StartScreencastOutcome::Started(_))))
            .count();
        let rejected = outcomes
            .iter()
            .filter(|res| matches!(res, Err(err) if err.message.contains("already in progress")))
            .count();
        assert_eq!(successes, 1, "outcomes={outcomes:?}");
        assert_eq!(rejected, 1, "outcomes={outcomes:?}");
        assert_eq!(starts.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn cancelled_in_flight_start_screencast_sends_compensation_stop() {
        let dir = tempfile::tempdir().unwrap();
        let output_webm = dir.path().join("cancelled.webm");

        let (stopped_tx, stopped_rx) = tokio::sync::oneshot::channel::<String>();
        let stopped_tx = Arc::new(Mutex::new(Some(stopped_tx)));
        let stopped_for_server = Arc::clone(&stopped_tx);
        let out_for_server = output_webm.clone();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let result = match method {
                    "session.new" => json!({ "sessionId": "bidi-cancel", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-cancel-1", "url": "https://example.com/cancel" }
                        ]
                    }),
                    "browsingContext.startScreencast" => {
                        // Delay response so caller cancels mid-flight after request was sent.
                        tokio::time::sleep(Duration::from_millis(120)).await;
                        std::fs::write(&out_for_server, b"orphan-webm").unwrap();
                        json!({
                            "screencast": "sc-cancelled-99",
                            "path": out_for_server.to_string_lossy(),
                        })
                    }
                    "browsingContext.stopScreencast" => {
                        if let Some(sc) = req["params"]["screencast"].as_str()
                            && let Some(tx) = stopped_for_server.lock().unwrap().take()
                        {
                            let _ = tx.send(sc.to_string());
                        }
                        json!({ "path": out_for_server.to_string_lossy() })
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
        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let browser = Arc::new(BrowserClient {
            id: BrowserId("ff-cancel-1".into()),
            origin: "moz-extension://11111111-2222-3333-4444-555555555555".into(),
            engine: bsk_protocol::BrowserEngine::Firefox,
            browser_name: "Firefox".into(),
            browser_version: "158.0".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Firefox".into(),
            sink: crate::daemon::browsers::BrowserSink { tx },
            pending: Mutex::new(crate::daemon::browsers::Pending::default()),
            generation: crate::daemon::browsers::next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: crate::daemon::browsers::Liveness::default(),
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        state.browsers.insert(Arc::clone(&browser));
        let browser_for_ext = Arc::clone(&browser);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let bsk_protocol::Frame::Request(req) = frame
                    && req.method == bsk_protocol::Method::ToolTabList
                {
                    let _ = browser_for_ext.pending.lock().unwrap().resolve(
                        bsk_protocol::ResponseFrame {
                            id: req.id,
                            body: bsk_protocol::ResponseBody::Ok(json!({
                                "tabs": [
                                    {
                                        "tab_id": 66,
                                        "url": "https://example.com/cancel",
                                        "title": "Cancel Mid-Flight",
                                        "active": true
                                    }
                                ]
                            })),
                        },
                    );
                }
            }
        });

        let sid = SessionId("sess-cancel-1".into());
        state.sessions.insert(Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: browser.id.clone(),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        state.enhance.install_test_bidi(&browser.id, bidi, &[]);

        let registry = Arc::new(BidiVideoRegistry::new(Some(dir.path().to_path_buf())));
        // Cancel the start future while `browsingContext.startScreencast` is in flight.
        let cancelled = tokio::select! {
            _ = registry.start(
                &state,
                &browser,
                &sid,
                Some(66),
                60_000,
                VideoQuality::Standard,
                "req-cancel-1234".into(),
            ) => false,
            _ = tokio::time::sleep(Duration::from_millis(30)) => true,
        };
        assert!(cancelled, "start future should be cancelled mid-flight");

        let stopped_id = tokio::time::timeout(Duration::from_secs(2), stopped_rx)
            .await
            .expect("compensation stopScreencast must fire")
            .expect("channel must receive screencast id");
        assert_eq!(stopped_id, "sc-cancelled-99");
        // Allow brief time for file removal after stopScreencast response.
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!output_webm.exists(), "orphan webm file must be deleted");
    }

    #[tokio::test]
    async fn closed_bidi_session_releases_recording_slot_and_allows_new_start() {
        let dir = tempfile::tempdir().unwrap();
        let file1 = dir.path().join("before-close.webm");
        let file2 = dir.path().join("after-close.webm");

        let spawn_mock = |sc_id: &'static str, out_file: PathBuf| async move {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let port = listener.local_addr().unwrap().port();
            tokio::spawn(async move {
                let (stream, _) = listener.accept().await.unwrap();
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                while let Some(Ok(Message::Text(text))) = ws.next().await {
                    let req: Value = serde_json::from_str(&text).unwrap();
                    let id = req["id"].as_u64().unwrap();
                    let method = req["method"].as_str().unwrap();
                    let result = match method {
                        "session.new" => json!({ "sessionId": sc_id, "capabilities": {} }),
                        "browsingContext.getTree" => json!({
                            "contexts": [
                                { "context": "ctx-close-1", "url": "https://example.com/close" }
                            ]
                        }),
                        "browsingContext.startScreencast" => json!({
                            "screencast": sc_id,
                            "path": out_file.to_string_lossy(),
                        }),
                        "browsingContext.stopScreencast" => {
                            std::fs::write(&out_file, b"flushed-webm").unwrap();
                            json!({ "path": out_file.to_string_lossy() })
                        }
                        _ => json!({}),
                    };
                    let reply = json!({ "type": "success", "id": id, "result": result });
                    let _ = ws.send(Message::Text(reply.to_string())).await;
                }
            });
            BidiClient::connect(format!("ws://127.0.0.1:{port}/session"), port)
                .await
                .unwrap()
        };

        let bidi1 = spawn_mock("sc-1", file1.clone()).await;
        let state = Arc::new(DaemonState::new(DaemonConfig::new(0)));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let browser = Arc::new(BrowserClient {
            id: BrowserId("ff-close-1".into()),
            origin: "moz-extension://11111111-2222-3333-4444-555555555555".into(),
            engine: bsk_protocol::BrowserEngine::Firefox,
            browser_name: "Firefox".into(),
            browser_version: "158.0".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Firefox".into(),
            sink: crate::daemon::browsers::BrowserSink { tx },
            pending: Mutex::new(crate::daemon::browsers::Pending::default()),
            generation: crate::daemon::browsers::next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: crate::daemon::browsers::Liveness::default(),
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        state.browsers.insert(Arc::clone(&browser));
        let browser_for_ext = Arc::clone(&browser);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let bsk_protocol::Frame::Request(req) = frame
                    && req.method == bsk_protocol::Method::ToolTabList
                {
                    let _ = browser_for_ext.pending.lock().unwrap().resolve(
                        bsk_protocol::ResponseFrame {
                            id: req.id,
                            body: bsk_protocol::ResponseBody::Ok(json!({
                                "tabs": [{
                                    "tab_id": 88,
                                    "url": "https://example.com/close",
                                    "title": "Close Test",
                                    "active": true
                                }]
                            })),
                        },
                    );
                }
            }
        });
        let sid = SessionId("sess-close-1".into());
        state.sessions.insert(Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: browser.id.clone(),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        state
            .enhance
            .install_test_bidi(&browser.id, Arc::clone(&bidi1), &[(88, "ctx-close-1")]);

        let registry = Arc::new(BidiVideoRegistry::new(Some(dir.path().to_path_buf())));
        let grant1 = match registry
            .start(
                &state,
                &browser,
                &sid,
                Some(88),
                60_000,
                VideoQuality::Standard,
                "req-close-1".into(),
            )
            .await
            .unwrap()
        {
            StartScreencastOutcome::Started(g) => g,
            _ => panic!("expected started"),
        };

        // Simulate BiDi closing unexpectedly without an explicit stop.
        bidi1.shutdown_gracefully().await;
        let st = registry
            .status(
                &browser.id,
                &grant1.recording.recording_id,
                &grant1.capability,
            )
            .unwrap();
        assert_eq!(st.state, VideoState::Failed);
        assert_eq!(st.stop_reason.as_deref(), Some("browser_restarted"));

        // Install a fresh BiDi session and verify a new recording is immediately allowed.
        let bidi2 = spawn_mock("sc-2", file2.clone()).await;
        state
            .enhance
            .install_test_bidi(&browser.id, Arc::clone(&bidi2), &[(88, "ctx-close-1")]);
        let grant2 = match registry
            .start(
                &state,
                &browser,
                &sid,
                Some(88),
                60_000,
                VideoQuality::Standard,
                "req-close-2".into(),
            )
            .await
            .unwrap()
        {
            StartScreencastOutcome::Started(g) => g,
            _ => panic!("expected new start to succeed after closed BiDi"),
        };

        // Graceful browser teardown (`restore-normal` path) stops active recording cleanly to Ready.
        registry
            .stop_browser_recordings(&browser.id, "browser_restarted")
            .await;
        let st2 = registry
            .status(
                &browser.id,
                &grant2.recording.recording_id,
                &grant2.capability,
            )
            .unwrap();
        assert_eq!(st2.state, VideoState::Ready);
        assert_eq!(st2.stop_reason.as_deref(), Some("browser_restarted"));
        bidi2.shutdown_gracefully().await;
    }

    #[tokio::test]
    async fn cancelled_start_holds_browser_lock_until_compensation_stop_completes() {
        let dir = tempfile::tempdir().unwrap();
        let file1 = dir.path().join("order-1.webm");
        let file2 = dir.path().join("order-2.webm");
        let events = Arc::new(Mutex::new(Vec::<String>::new()));
        let events_for_server = Arc::clone(&events);
        let file1_srv = file1.clone();
        let file2_srv = file2.clone();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut start_count = 0usize;
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let req: Value = serde_json::from_str(&text).unwrap();
                let id = req["id"].as_u64().unwrap();
                let method = req["method"].as_str().unwrap();
                let result = match method {
                    "session.new" => json!({ "sessionId": "bidi-order", "capabilities": {} }),
                    "browsingContext.getTree" => json!({
                        "contexts": [
                            { "context": "ctx-order-1", "url": "https://example.com/order" }
                        ]
                    }),
                    "browsingContext.startScreencast" => {
                        start_count += 1;
                        if start_count == 1 {
                            events_for_server.lock().unwrap().push("start-1".into());
                            tokio::time::sleep(Duration::from_millis(80)).await;
                            std::fs::write(&file1_srv, b"orphan").unwrap();
                            json!({
                                "screencast": "sc-order-1",
                                "path": file1_srv.to_string_lossy(),
                            })
                        } else {
                            events_for_server.lock().unwrap().push("start-2".into());
                            json!({
                                "screencast": "sc-order-2",
                                "path": file2_srv.to_string_lossy(),
                            })
                        }
                    }
                    "browsingContext.stopScreencast" => {
                        // Delay compensation stop to prove the second start waits for it.
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        events_for_server.lock().unwrap().push("stop-1-done".into());
                        json!({ "path": file1_srv.to_string_lossy() })
                    }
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
        let (tx, mut rx) = mpsc::unbounded_channel();
        let browser = Arc::new(BrowserClient {
            id: BrowserId("ff-order-1".into()),
            origin: "moz-extension://11111111-2222-3333-4444-555555555555".into(),
            engine: bsk_protocol::BrowserEngine::Firefox,
            browser_name: "Firefox".into(),
            browser_version: "158.0".into(),
            extension_version: "0.5.0".into(),
            extension_protocol_version: "2.1".into(),
            label: "Firefox".into(),
            sink: crate::daemon::browsers::BrowserSink { tx },
            pending: Mutex::new(crate::daemon::browsers::Pending::default()),
            generation: crate::daemon::browsers::next_browser_generation(),
            connected_at_ms: 0,
            version_skew: false,
            liveness: crate::daemon::browsers::Liveness::default(),
            heavy_permits: crate::daemon::browsers::default_heavy_permits(),
            enhance: Mutex::new(Default::default()),
        });
        state.browsers.insert(Arc::clone(&browser));
        let browser_for_ext = Arc::clone(&browser);
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if let bsk_protocol::Frame::Request(req) = frame
                    && req.method == bsk_protocol::Method::ToolTabList
                {
                    let _ = browser_for_ext.pending.lock().unwrap().resolve(
                        bsk_protocol::ResponseFrame {
                            id: req.id,
                            body: bsk_protocol::ResponseBody::Ok(json!({
                                "tabs": [{
                                    "tab_id": 67,
                                    "url": "https://example.com/order",
                                    "title": "Order Test",
                                    "active": true
                                }]
                            })),
                        },
                    );
                }
            }
        });
        let sid = SessionId("sess-order-1".into());
        state.sessions.insert(Session {
            controller: None,
            interaction: None,
            id: sid.clone(),
            browser_id: browser.id.clone(),
            agent_window_id: Some(1),
            created_at_ms: 0,
        });
        state
            .enhance
            .install_test_bidi(&browser.id, bidi, &[(67, "ctx-order-1")]);

        let registry = Arc::new(BidiVideoRegistry::new(Some(dir.path().to_path_buf())));
        let cancelled = tokio::select! {
            _ = registry.start(
                &state,
                &browser,
                &sid,
                Some(67),
                60_000,
                VideoQuality::Standard,
                "req-order-1".into(),
            ) => false,
            _ = tokio::time::sleep(Duration::from_millis(25)) => true,
        };
        assert!(cancelled);

        // Immediately retry start on the same browser; it must wait until stop-1 completes.
        let grant2 = match registry
            .start(
                &state,
                &browser,
                &sid,
                Some(67),
                60_000,
                VideoQuality::Standard,
                "req-order-2".into(),
            )
            .await
            .unwrap()
        {
            StartScreencastOutcome::Started(g) => g,
            _ => panic!("expected second start to succeed"),
        };
        assert_eq!(grant2.recording.state, VideoState::Recording);
        assert_eq!(
            *events.lock().unwrap(),
            vec!["start-1", "stop-1-done", "start-2"],
            "second startScreencast must not run before compensation stopScreencast completes"
        );
    }
}
