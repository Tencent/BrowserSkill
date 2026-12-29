//! `bsk doctor` — guided diagnostics + repair hints.

use std::time::Duration;

use anyhow::{Context, Result};
use bsk_protocol::StatusResult;
use console::style;
use serde::Serialize;

use crate::cli::browser_wait::{
    browser_query_ipc_timeout, doctor_browser_connect_wait, wait_for_browser_ms,
};
use crate::cli::ensure_daemon::{auto_start_enabled, ensure_daemon};
use crate::cli::status::Output;
use crate::cli::update::{
    self,
    state::{Recovery, SkipReason, UpdateRecord, UpdateResult, UpdateSource, UpdateStage},
};
use crate::daemon::info::DaemonInfo;
use crate::daemon::paths;
use crate::daemon::probe::{self, Probe};
use crate::daemon::start_error::{DaemonStartFailure, recovery_hint};
use crate::daemon::state::PROTOCOL_VERSION;

/// Chrome Web Store listing for the browser-skill extension.
const EXTENSION_STORE_URL: &str =
    "https://chromewebstore.google.com/detail/hhcmgoofomhgciiibhipgmgkgnoenaoi";

/// Edge Add-ons listing for the browser-skill extension.
const EXTENSION_STORE_URL_EDGE: &str = "https://microsoftedge.microsoft.com/addons/detail/browserskill/emacgiaaaiojkkpkddmmdfhmokgmnikg";

/// Store listings highlighted in repair hints, in the order they appear.
const EXTENSION_STORE_URLS: [&str; 2] = [EXTENSION_STORE_URL, EXTENSION_STORE_URL_EDGE];

/// A warning needs attention but does not fail the overall health check.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CheckStatus {
    #[default]
    Ok,
    Fail,
    #[serde(rename = "warn")]
    Warning,
    /// The check could not run because its precondition is absent.
    /// Treated as informational and never flips an exit code.
    #[serde(rename = "na")]
    NotApplicable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CheckResult {
    pub name: String,
    /// Backwards-compatible verdict: only a failure is false. Read `status`
    /// to distinguish a warning or a check that is not applicable.
    pub ok: bool,
    /// `ok`, `fail`, `warn`, or `na`.
    #[serde(default)]
    pub status: CheckStatus,
    pub detail: String,
    /// Actionable guidance for a failure or warning.
    pub hint: Option<String>,
}

impl CheckResult {
    fn ok(name: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            ok: true,
            status: CheckStatus::Ok,
            detail: detail.into(),
            hint: None,
        }
    }

    fn fail(name: impl Into<String>, detail: impl Into<String>, hint: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            ok: false,
            status: CheckStatus::Fail,
            detail: detail.into(),
            hint: Some(hint.into()),
        }
    }

    fn warn(name: impl Into<String>, detail: impl Into<String>, hint: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            ok: true,
            status: CheckStatus::Warning,
            detail: detail.into(),
            hint: Some(hint.into()),
        }
    }

    fn na(name: impl Into<String>, detail: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            // `ok = false` would falsely flip a green-build check
            // into a red one; `ok = true` is misleading because we
            // never actually ran the check. We deliberately surface
            // `true` here so legacy boolean readers do not fail the
            // overall doctor run, and rely on `status = "na"` to
            // communicate the truth to newer consumers (review M2).
            ok: true,
            status: CheckStatus::NotApplicable,
            detail: detail.into(),
            hint: None,
        }
    }
}

pub fn run(output: Output) -> Result<Vec<CheckResult>> {
    let state = resolve_daemon_state(output);
    let checks = collect_checks(
        &state,
        check_home_writable(),
        check_skill_up_to_date(),
        Ok(update::state::current()),
        Ok(trust_local(state.status()).unwrap_or(false)),
    );
    match output {
        Output::Human => render_human(&checks),
        Output::Json => render_json(&checks)?,
    }
    Ok(checks)
}

/// Whether the rendered doctor report contains an active failure.
/// Warnings and `NotApplicable` remain informational and do not change the exit code.
pub fn has_failures(checks: &[CheckResult]) -> bool {
    checks.iter().any(|check| check.status == CheckStatus::Fail)
}

/// Ensure the daemon is reachable and give the browser extension time to
/// connect before checks run. Returns a single [`DaemonState`] snapshot
/// for check evaluation.
fn resolve_daemon_state(output: Output) -> DaemonState {
    let mut state = current_state(Duration::ZERO);

    if matches!(state, DaemonState::Missing | DaemonState::NoListener(_)) && auto_start_enabled() {
        if let Err(err) = ensure_daemon() {
            return DaemonState::ProbeError(err);
        }
        state = current_state(Duration::ZERO);
    }

    let wait = if needs_browser_wait(&state) {
        doctor_browser_connect_wait()
    } else {
        Duration::ZERO
    };

    if wait > Duration::ZERO && output == Output::Human {
        // Issue #465 §5: name the two possible causes up front so an
        // installed-but-disconnected extension is not read as "missing".
        eprintln!(
            "waiting for browser extension to connect… (if it is installed: check that a window with the extension enabled is open in the expected profile and that it targets this daemon; reinstall from the store if missing)"
        );
    }

    if wait.is_zero() {
        state
    } else {
        current_state(wait)
    }
}

fn needs_browser_wait(state: &DaemonState) -> bool {
    match state {
        DaemonState::Verified { status, .. } => status.browsers.is_empty(),
        _ => false,
    }
}

/// What the disk + IPC says about a possibly-running daemon. Threaded
/// through every check so they share one snapshot.
enum DaemonState {
    Missing,
    NoListener(DaemonInfo),
    ProbeError(anyhow::Error),
    Verified {
        status: Box<StatusResult>,
        local_identity_error: Option<String>,
        /// Owned by a terminal or supervisor, which must restart it.
        host_managed: bool,
    },
}

impl DaemonState {
    fn status(&self) -> Option<&StatusResult> {
        match self {
            DaemonState::Verified { status, .. } => Some(status),
            _ => None,
        }
    }

    fn host_managed(&self) -> bool {
        matches!(
            self,
            DaemonState::Verified {
                host_managed: true,
                ..
            }
        )
    }
}

/// Snapshot for export. Keep startup, the browser wait, filesystem preparation
/// and skill synchronization exclusively on the interactive doctor path.
pub(super) fn passive_snapshot() -> (Vec<CheckResult>, Option<Box<StatusResult>>) {
    let state = current_state(Duration::ZERO);
    let home = paths::bsk_home().and_then(|path| {
        let metadata = path
            .metadata()
            .with_context(|| format!("inspect {}", path.display()))?;
        anyhow::ensure!(metadata.is_dir(), "{} is not a directory", path.display());
        Ok(path)
    });
    let home_check = match home {
        Ok(path) => CheckResult::na(
            "bsk home writable",
            format!("{} exists; write access was not tested", path.display()),
        ),
        Err(err)
            if err
                .downcast_ref::<std::io::Error>()
                .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound) =>
        {
            CheckResult::na(
                "bsk home writable",
                format!("bsk home is missing; write access was not tested ({err:#})"),
            )
        }
        Err(err) => CheckResult::fail(
            "bsk home writable",
            format!("bsk home unavailable: {err:#}"),
            paths::BSK_HOME_HINT,
        ),
    };
    let checks = collect_checks(
        &state,
        home_check,
        CheckResult::na(
            "agent skill matches bundled CLI",
            "skill synchronization skipped during export",
        ),
        paths::update_state_path().and_then(|path| update::state::read(&path)),
        trust_local(state.status()),
    );
    let status = match state {
        DaemonState::Verified { status, .. } => Some(status),
        _ => None,
    };
    (checks, status)
}

fn collect_checks(
    state: &DaemonState,
    home: CheckResult,
    skill: CheckResult,
    update_record: Result<Option<UpdateRecord>>,
    trust_local: Result<bool>,
) -> Vec<CheckResult> {
    vec![
        home,
        skill,
        check_daemon_running(state),
        check_daemon_management(state),
        check_daemon_supervisor(),
        check_version_compatible(state.status()),
        check_auto_update(
            state.status(),
            state.host_managed(),
            update_record.as_ref().map(Option::as_ref),
        ),
        check_extension_connected(state.status(), state.host_managed()),
        check_local_auth(trust_local),
        check_browsers_protocol_compatible(state.status(), state.host_managed()),
    ]
}

/// An attempt still `in_progress` after this long was interrupted.
const UPDATE_STALLED_AFTER_SECS: u64 = 10 * 60;

fn check_auto_update(
    status: Option<&StatusResult>,
    host_managed: bool,
    record: Result<Option<&UpdateRecord>, &anyhow::Error>,
) -> CheckResult {
    let leftovers = std::env::current_exe()
        .map(|exe| update::update_leftovers(&exe))
        .unwrap_or_default();
    auto_update_check(
        record,
        status.map(|status| (status.daemon_version.as_str(), host_managed)),
        env!("CARGO_PKG_VERSION"),
        &leftovers,
        update::now_epoch_secs(),
    )
}

/// Report the recorded update attempt as it happened, rather than inferring
/// it from which versions exist. `daemon` is the running daemon's version and
/// whether its terminal or supervisor owns it.
fn auto_update_check(
    record: Result<Option<&UpdateRecord>, &anyhow::Error>,
    daemon: Option<(&str, bool)>,
    installed_version: &str,
    leftovers: &[update::Leftover],
    now: u64,
) -> CheckResult {
    let name = "auto-update";
    let mut details = Vec::new();
    let mut hints = Vec::new();
    if let Some((daemon_version, host_managed)) =
        daemon.filter(|(version, _)| *version != installed_version)
    {
        details.push(format!(
            "the daemon runs bsk {daemon_version}, the installed bsk is {installed_version}"
        ));
        hints.push(if host_managed {
            "restart the daemon in its terminal or supervisor to run the installed version"
                .to_string()
        } else {
            "restart the daemon with `bsk daemon restart` to run the installed version".to_string()
        });
    }
    match record {
        Ok(None) => details.push("no update attempt recorded".to_string()),
        Ok(Some(record)) => {
            describe_update(record, installed_version, now, &mut details, &mut hints)
        }
        Err(err) => details.push(format!("update state unavailable: {err:#}")),
    }
    if !leftovers.is_empty() {
        let names = leftovers
            .iter()
            .map(|leftover| leftover.path.display().to_string())
            .collect::<Vec<_>>()
            .join(", ");
        details.push(format!(
            "kept from earlier updates until nothing runs them: {names}"
        ));
    }
    let detail = details.join("; ");
    if !hints.is_empty() {
        CheckResult::warn(name, detail, hints.join("; "))
    } else if record.is_err() {
        CheckResult::na(name, detail)
    } else {
        CheckResult::ok(name, detail)
    }
}

fn describe_update(
    record: &UpdateRecord,
    installed_version: &str,
    now: u64,
    details: &mut Vec<String>,
    hints: &mut Vec<String>,
) {
    let attempt = format!(
        "{} {} -> {} ({})",
        match record.source {
            UpdateSource::Daemon => "auto-update",
            UpdateSource::Command => "`bsk update`",
        },
        record.from_version,
        record.target_version,
        ago(now, record.updated_at_epoch_secs),
    );
    let stage = record.stage.map_or("", |stage| match stage {
        UpdateStage::Download => " while downloading",
        UpdateStage::Install => " while installing",
        UpdateStage::Handover => " while handing over to the new daemon",
        UpdateStage::Restart => " while restarting the daemon",
    });
    // An attempt at a version that is installed by now needs no action.
    let superseded = semver::Version::parse(&record.target_version)
        .ok()
        .zip(semver::Version::parse(installed_version).ok())
        .is_some_and(|(target, installed)| target <= installed);
    let retry = "run `bsk update` to try again now, and check `bsk logs` for details";
    match record.result {
        UpdateResult::Succeeded => details.push(format!("{attempt} succeeded")),
        UpdateResult::InProgress
            if now.saturating_sub(record.updated_at_epoch_secs) < UPDATE_STALLED_AFTER_SECS =>
        {
            details.push(format!("{attempt} in progress{stage}"));
        }
        UpdateResult::InProgress => {
            details.push(format!(
                "{attempt} stopped{stage}; the process running it exited"
            ));
            if !superseded {
                hints.push(retry.to_string());
            }
        }
        UpdateResult::Failed => {
            let error = record.error.as_deref().unwrap_or("unknown error");
            let recovery = match &record.recovery {
                Some(Recovery::Unchanged) | None => "nothing was changed".to_string(),
                Some(Recovery::Restored {
                    daemon_serving: true,
                }) => "the previous version was restored and a daemon kept serving".to_string(),
                Some(Recovery::Restored {
                    daemon_serving: false,
                }) => {
                    hints.push("start the daemon with `bsk daemon start`".to_string());
                    "the previous version was restored, but no daemon was left serving".to_string()
                }
                Some(Recovery::RestoreFailed { action }) => {
                    hints.push(action.clone());
                    "the previous executable could not be put back".to_string()
                }
            };
            let mut detail = format!("{attempt} failed{stage}: {error}; {recovery}");
            if let Some(retry_after) = record.retry_after_epoch_secs.filter(|at| *at > now) {
                detail.push_str(&format!(
                    "; the daemon retries in {}",
                    duration(retry_after - now)
                ));
            }
            details.push(detail);
            if !superseded {
                hints.push(retry.to_string());
            }
        }
        UpdateResult::Skipped => {
            details.push(match record.skip_reason {
                Some(SkipReason::HostManaged) => format!(
                    "bsk {} is available; this daemon belongs to its terminal or supervisor",
                    record.target_version
                ),
                Some(SkipReason::NotWritable) | None => format!(
                    "bsk {} is available, but bsk cannot write next to {}{}",
                    record.target_version,
                    record.executable.display(),
                    record
                        .error
                        .as_deref()
                        .map(|error| format!(": {error}"))
                        .unwrap_or_default()
                ),
            });
            if !superseded {
                hints.push(match record.skip_reason {
                    Some(SkipReason::HostManaged) => {
                        "run `bsk update`, then restart the daemon in its terminal or supervisor"
                            .to_string()
                    }
                    Some(SkipReason::NotWritable) | None => {
                        update::installer_hint(&record.executable)
                    }
                });
            }
        }
    }
}

fn ago(now: u64, then: u64) -> String {
    format!("{} ago", duration(now.saturating_sub(then)))
}

fn duration(secs: u64) -> String {
    match secs {
        0..60 => format!("{secs}s"),
        60..3600 => format!("{}m", secs / 60),
        3600..86400 => format!("{}h", secs / 3600),
        _ => format!("{}d", secs / 86400),
    }
}

fn current_state(browser_wait: Duration) -> DaemonState {
    let params = bsk_protocol::StatusParams {
        wait_for_browser_ms: wait_for_browser_ms(browser_wait),
    };
    let timeout = browser_query_ipc_timeout(browser_wait, Duration::from_secs(2));
    match probe::probe_with_params(timeout, params) {
        Ok(Probe::Ready(daemon)) => DaemonState::Verified {
            local_identity_error: daemon
                .require_local_pid()
                .err()
                .map(|err| format!("{err:#}")),
            host_managed: daemon.info.host_managed,
            status: Box::new(daemon.status),
        },
        Ok(Probe::Absent(Some(info))) => DaemonState::NoListener(info),
        Ok(Probe::Absent(None)) => DaemonState::Missing,
        Err(err) => DaemonState::ProbeError(err),
    }
}

fn check_home_writable() -> CheckResult {
    let name = "bsk home writable";
    match paths::ensure_bsk_home() {
        Ok(home) => CheckResult::ok(name, home.display().to_string()),
        Err(err) => CheckResult::fail(name, format!("{err:#}"), paths::BSK_HOME_HINT),
    }
}

fn check_skill_up_to_date() -> CheckResult {
    let name = "agent skill matches bundled CLI";
    let home = match crate::skill_install::harness::home_dir() {
        Ok(home) => home,
        Err(err) => {
            return CheckResult::fail(
                name,
                format!("cannot resolve $HOME: {err}"),
                "ensure $HOME is set",
            );
        }
    };
    let report = crate::skill_install::sync::sync_installed_skills(&home);

    skill_check_from_report(&report)
}

fn skill_check_from_report(report: &crate::skill_install::sync::SyncReport) -> CheckResult {
    let name = "agent skill matches bundled CLI";
    let mut details = Vec::new();
    for (label, harnesses) in [
        ("synced to bundled CLI", &report.updated),
        ("already matches bundled CLI", &report.up_to_date),
        (
            "custom skill preserved (automatic updates disabled) in",
            &report.protected,
        ),
        ("busy, sync deferred in", &report.busy),
    ] {
        if !harnesses.is_empty() {
            let names = harnesses
                .iter()
                .map(|h| h.cli_name())
                .collect::<Vec<_>>()
                .join(", ");
            details.push(format!("{label}: {names}"));
        }
    }
    let mut hints = Vec::new();
    for (harness, reason) in &report.paused {
        let id = harness.cli_name();
        details.push(format!(
            "automatic updates paused for {id}: {}; content preserved",
            reason.description()
        ));
        for (_, conflicts) in report
            .conflict_details
            .iter()
            .filter(|(id, _)| id == harness)
        {
            details.extend(conflicts.iter().cloned());
        }
        hints.push(format!(
            "{id}: keep your instructions with `bsk install-skill --harness {id} --source <existing-skill-directory> --force`, or restore the bundled skill with `bsk install-skill --harness {id} --force` (overwrites existing instructions)"
        ));
    }
    for (harness, message) in &report.errors {
        details.push(format!("sync failed for {}: {message}", harness.cli_name()));
    }
    if !details.is_empty() {
        details.insert(0, format!("bundled bsk v{}", env!("CARGO_PKG_VERSION")));
    }
    if !report.updated.is_empty() {
        details.push("reload the updated BrowserSkill skill in the agent, or start a new agent conversation; an existing conversation may retain old instructions".into());
    }
    let detail = details.join("; ");

    if !report.errors.is_empty() {
        hints.insert(
            0,
            "check filesystem access for the failing harness, then re-run `bsk doctor`".into(),
        );
        CheckResult::fail(name, detail, hints.join("; "))
    } else if !report.paused.is_empty() {
        CheckResult::warn(name, detail, hints.join("; "))
    } else if !report.updated.is_empty() || !report.up_to_date.is_empty() {
        CheckResult::ok(name, detail)
    } else if !details.is_empty() {
        CheckResult::na(name, detail)
    } else {
        CheckResult::na(name, "no agent skill installed")
    }
}

fn check_daemon_running(state: &DaemonState) -> CheckResult {
    let name = "daemon running";
    match state {
        DaemonState::Verified { status, .. } => CheckResult::ok(
            name,
            format!(
                "pid {} at ws://127.0.0.1:{} (sock {})",
                status.pid, status.ws_port, status.sock_path
            ),
        ),
        DaemonState::Missing => CheckResult::fail(
            name,
            "daemon.json not found",
            if auto_start_enabled() {
                "run `bsk daemon start` or any `bsk` command (daemon is auto-spawned)"
            } else {
                DaemonStartFailure::AutoStartDisabled.hint()
            },
        ),
        DaemonState::NoListener(info) => CheckResult::fail(
            name,
            format!(
                "no daemon listening at {} (recorded pid {})",
                info.sock_path.display(),
                info.pid
            ),
            if auto_start_enabled() {
                "run `bsk daemon start`; check `bsk logs` if startup fails"
            } else {
                DaemonStartFailure::AutoStartDisabled.hint()
            },
        ),
        DaemonState::ProbeError(err) => CheckResult::fail(
            name,
            format!("{err:#}"),
            recovery_hint(err).unwrap_or(
                "check daemon IPC permissions and `bsk logs`; keep existing runtime files",
            ),
        ),
    }
}

fn check_daemon_management(state: &DaemonState) -> CheckResult {
    let name = "daemon local process identity";
    match state {
        DaemonState::Verified {
            local_identity_error: Some(err),
            ..
        } => CheckResult::warn(
            name,
            format!("IPC is available, but local process identity is unverified: {err}"),
            "the daemon may be in another PID namespace, or IPC peer identity may be unavailable; browser commands can use IPC; run daemon management commands in the owning host environment",
        ),
        DaemonState::Verified { .. } => {
            CheckResult::ok(name, "IPC peer PID matches daemon identity")
        }
        _ => CheckResult::na(name, "daemon IPC is unavailable"),
    }
}

fn check_daemon_supervisor() -> CheckResult {
    match crate::daemon::supervisor::inspect_task() {
        Ok(status) => supervisor_check(&status),
        Err(err) => CheckResult::warn(
            "daemon supervisor",
            format!("could not inspect logon supervisor: {err:#}"),
            "run `bsk daemon supervisor status` for details",
        ),
    }
}

fn supervisor_check(status: &crate::daemon::supervisor::TaskStatus) -> CheckResult {
    use crate::daemon::supervisor::TaskState;

    let name = "daemon supervisor";
    let task = &status.task_name;
    match status.state {
        TaskState::NotSupported => CheckResult::na(
            name,
            "not applicable on this platform (Windows logon supervisor)",
        ),
        TaskState::Missing => CheckResult::ok(
            name,
            "not installed; the daemon starts on demand (run `bsk daemon supervisor install` to start it at logon)",
        ),
        TaskState::HiddenSupervisor if !status.enabled => CheckResult::warn(
            name,
            format!("logon task `{task}` is installed but disabled"),
            "run `bsk daemon supervisor install` to re-enable it, or `bsk daemon supervisor uninstall` to remove it",
        ),
        TaskState::HiddenSupervisor if !status.launcher_exists => CheckResult::warn(
            name,
            format!("logon task `{task}` is installed but its hidden launcher is missing"),
            "run `bsk daemon supervisor install` to repair it, or `bsk daemon supervisor uninstall` to remove the task",
        ),
        TaskState::HiddenSupervisor => CheckResult::ok(
            name,
            format!("installed (hidden logon task `{task}`; no console window)"),
        ),
        TaskState::LegacyVisible => CheckResult::warn(
            name,
            format!(
                "legacy logon task `{task}` launches a console/foreground daemon and can open a visible terminal window"
            ),
            "run `bsk daemon supervisor install` to replace it with a hidden supervisor, or `bsk daemon supervisor uninstall` to disable autostart",
        ),
        TaskState::Unknown => CheckResult::warn(
            name,
            format!("unrecognized logon task `{task}`"),
            "inspect it with `schtasks /Query /TN \"BrowserSkill Daemon\" /XML`; run `bsk daemon supervisor uninstall` to remove it",
        ),
    }
}

fn check_version_compatible(status: Option<&StatusResult>) -> CheckResult {
    let name = "protocol compatible";
    let Some(status) = status else {
        return CheckResult::fail(name, "daemon status unavailable", "start the daemon first");
    };
    match bsk_protocol::evaluate_handshake_compat(
        &status.protocol_version,
        None,
        PROTOCOL_VERSION,
        bsk_protocol::catalog::MIN_COMPATIBLE_PROTOCOL,
    ) {
        bsk_protocol::HandshakeCompat::Ok => CheckResult::ok(
            name,
            format!(
                "daemon protocol {} (app {})",
                status.protocol_version, status.daemon_version
            ),
        ),
        bsk_protocol::HandshakeCompat::Skew => CheckResult::warn(
            name,
            format!(
                "daemon protocol {} and CLI protocol {} differ within compatible minor range",
                status.protocol_version, PROTOCOL_VERSION
            ),
            "upgrade and restart the older component if any newer option is unavailable",
        ),
        bsk_protocol::HandshakeCompat::Reject { reason } => CheckResult::fail(
            name,
            format!(
                "daemon protocol {} (expected {}), app {}",
                status.protocol_version, PROTOCOL_VERSION, status.daemon_version
            ),
            format!("{reason}; update bsk and restart its daemon (`bsk daemon stop`)"),
        ),
    }
}

/// `bsk doctor` check: connected browsers should speak a protocol the
/// daemon accepts. A different protocol string is still a live
/// connection — report Ok so agents keep working. The detail is an
/// upgrade reminder, not a blocker.
///
/// Review M2 (round-1 minor): when no browsers are connected, the
/// check has nothing to compare against, so it now reports
/// [`CheckStatus::NotApplicable`] ("N/A") instead of falsely turning
/// green.
fn check_browsers_protocol_compatible(
    status: Option<&StatusResult>,
    host_managed: bool,
) -> CheckResult {
    let name = "browser protocol compatible";
    let Some(status) = status else {
        return CheckResult::fail(
            name,
            "daemon status unavailable",
            "start the daemon and load the extension first",
        );
    };
    if let Some(mismatch) = status.last_protocol_mismatch.as_ref() {
        let detail = format!(
            "rejected extension handshake: {} (ext v{}, daemon v{})",
            mismatch.reason, mismatch.peer_version, mismatch.daemon_version
        );
        let hint = protocol_mismatch_hint(mismatch, host_managed);
        return if status.browsers.is_empty() {
            CheckResult::fail(name, detail, hint)
        } else {
            CheckResult::warn(name, detail, hint)
        };
    }
    if status.browsers.is_empty() {
        return CheckResult::na(name, "no browsers online, nothing to compare");
    }
    if status.version_skew_browsers.is_empty() {
        return CheckResult::ok(
            name,
            format!(
                "all {} online browser(s) are compatible with the daemon",
                status.browsers.len()
            ),
        );
    }
    let stale = status
        .version_skew_browsers
        .iter()
        .map(|s| {
            format!(
                "{} (protocol ext {} vs daemon {}, app ext v{} / daemon v{})",
                s.instance_id,
                display_protocol(&s.client_protocol_version),
                display_protocol(&s.server_protocol_version),
                s.client_version,
                s.server_version
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    CheckResult::ok(
        name,
        format!(
            "{} browser(s) report a different protocol version (still usable — continue, and upgrade soon): {stale}",
            status.version_skew_browsers.len()
        ),
    )
}

fn display_protocol(value: &str) -> &str {
    if value.is_empty() { "unknown" } else { value }
}

fn trust_local(status: Option<&StatusResult>) -> Result<bool> {
    if let Some(auth) = status.and_then(|s| s.local_auth.as_ref()) {
        return Ok(auth.mode == "trust_local");
    }
    use crate::daemon::local_auth::{LocalAuthMode, read_mode};
    Ok(read_mode(&paths::bsk_home()?)? == LocalAuthMode::TrustLocal)
}

fn check_local_auth(trust_local: Result<bool>) -> CheckResult {
    match trust_local {
        Ok(true) => CheckResult::warn(
            "local connection verification",
            "unverified local connections are allowed",
            "run `bsk daemon trust-local off` and turn off skipping in the extension to restore verification",
        ),
        Ok(false) => CheckResult::ok(
            "local connection verification",
            "local pairing verification is available",
        ),
        Err(err) => CheckResult::na(
            "local connection verification",
            format!("settings.json unavailable: {err:#}"),
        ),
    }
}

fn protocol_mismatch_hint(
    mismatch: &bsk_protocol::RejectedHandshake,
    host_managed: bool,
) -> String {
    match bsk_protocol::compare_protocol(
        &mismatch.peer_protocol_version,
        &mismatch.daemon_protocol_version,
    ) {
        Some(std::cmp::Ordering::Greater) => {
            if host_managed {
                "the browser extension is newer than bsk; run `bsk update -y`, then restart the daemon in its host app or terminal".to_string()
            } else {
                "the browser extension is newer than bsk; run `bsk update -y` and restart the daemon (`bsk daemon restart`)".to_string()
            }
        }
        Some(std::cmp::Ordering::Less) => {
            "the browser extension is older than bsk; update the BrowserSkill extension in your browser (or reload it if unpacked)".to_string()
        }
        _ => {
            "update both bsk (`bsk update -y`) and the browser extension to matching releases, then restart the daemon".to_string()
        }
    }
}

fn check_extension_connected(status: Option<&StatusResult>, host_managed: bool) -> CheckResult {
    let name = "extension connected";
    let Some(status) = status else {
        return CheckResult::fail(
            name,
            "daemon status unavailable",
            "start the daemon and load the extension first",
        );
    };
    if status.browsers.is_empty()
        && status
            .local_auth
            .as_ref()
            .is_some_and(|auth| auth.last_unpaired_attempt.is_some())
    {
        return CheckResult::fail(
            name,
            "extension is waiting for local pairing",
            "run `bsk daemon pair`, then paste the link into the extension's connection settings",
        );
    }
    if status.browsers.is_empty()
        && let Some(mismatch) = status.last_protocol_mismatch.as_ref()
    {
        return CheckResult::fail(
            name,
            format!(
                "extension rejected due to protocol mismatch: {} (ext v{}, daemon v{})",
                mismatch.reason, mismatch.peer_version, mismatch.daemon_version
            ),
            protocol_mismatch_hint(mismatch, host_managed),
        );
    }
    let browsers = status.browsers.len();
    let unresponsive = status
        .browsers
        .iter()
        .filter(|browser| browser.unresponsive)
        .count();
    if unresponsive > 0 {
        return CheckResult::warn(
            name,
            format!(
                "{unresponsive} of {browsers} browser(s) connected, but the extension is not responding"
            ),
            "commands fail until the extension sends another frame; reload the extension if this persists",
        );
    }
    if browsers > 0 {
        CheckResult::ok(name, format!("{} browser(s) connected", browsers))
    } else {
        // Issue #465 §5: "0 browsers connected" is true for both "not
        // installed" and "installed but not connected" (another or no
        // browser window, wrong profile, a different daemon or port, a
        // stale extension service worker). Spell both out so the fix
        // does not require guessing which one applies.
        CheckResult::fail(
            name,
            "0 browsers connected",
            format!(
                "if the extension is not installed, install it from {EXTENSION_STORE_URL} (Chrome) \
                 or {EXTENSION_STORE_URL_EDGE} (Edge); \
                 if it is already installed, it is not connected to this daemon — keep a window \
                 of that browser open with the extension enabled in the profile you are using \
                 (the extension is per-profile), point the extension at this daemon's \
                 address/port, and reload the extension if it was just updated"
            ),
        )
    }
}

/// Highlight known URLs in repair hints for terminal output. Plain
/// text is preserved in `--json` and in stored [`CheckResult::hint`].
fn style_hint(hint: &str) -> String {
    let mut styled = hint.to_string();
    for url in EXTENSION_STORE_URLS {
        if !styled.contains(url) {
            continue;
        }
        styled = styled.replace(url, &style(url).cyan().bold().underlined().to_string());
    }
    styled
}

fn render_human(checks: &[CheckResult]) {
    let name_width = checks
        .iter()
        .map(|c| c.name.chars().count())
        .max()
        .unwrap_or(0);
    for c in checks {
        let mark = match c.status {
            CheckStatus::Ok => "ok  ",
            CheckStatus::Fail => "FAIL",
            CheckStatus::Warning => "WARN",
            CheckStatus::NotApplicable => "N/A ",
        };
        let detail = match (&c.hint, c.status) {
            (Some(h), CheckStatus::Fail | CheckStatus::Warning) => {
                format!("{} — hint: {}", c.detail, style_hint(h))
            }
            _ => c.detail.clone(),
        };
        let name = &c.name;
        // Use chars().count() for padding (names are now ASCII).
        let pad = name_width.saturating_sub(name.chars().count());
        let padding = " ".repeat(pad);
        println!("{mark}  {name}{padding}  {detail}");
    }
}

fn render_json(checks: &[CheckResult]) -> Result<()> {
    let json = serde_json::to_string_pretty(checks)?;
    println!("{json}");
    Ok(())
}

#[cfg(test)]
mod m2_tests {
    use super::*;
    use bsk_protocol::StatusResult;
    use bsk_protocol::system::{BrowserStatusEntry, VersionSkewEntry};

    #[test]
    fn startup_probe_errors_preserve_recovery_and_cause() {
        for failure in [
            DaemonStartFailure::AutoStartDisabled,
            DaemonStartFailure::IndependentStartFailed,
            DaemonStartFailure::BreakawayUnverified,
            DaemonStartFailure::ProcessCreationDenied,
            DaemonStartFailure::PartialBreakaway,
            DaemonStartFailure::ResumeFailed,
        ] {
            let error = anyhow::anyhow!("startup fixture cause")
                .context(failure)
                .context("automatic daemon startup failed");
            let check = check_daemon_running(&DaemonState::ProbeError(error));
            assert_eq!(check.status, CheckStatus::Fail);
            assert_eq!(check.hint.as_deref(), Some(failure.hint()));
            assert!(check.detail.contains("startup fixture cause"));
            let json = serde_json::to_value(check).unwrap();
            assert_eq!(json["hint"], failure.hint());
            assert_eq!(json["ok"], false);
        }
    }

    #[test]
    fn ordinary_probe_errors_keep_ipc_guidance() {
        let error = anyhow::anyhow!("IPC fixture failure").context("query daemon status");
        let check = check_daemon_running(&DaemonState::ProbeError(error));
        assert_eq!(check.status, CheckStatus::Fail);
        assert_eq!(check.detail, "query daemon status: IPC fixture failure");
        assert_eq!(
            check.hint.as_deref(),
            Some("check daemon IPC permissions and `bsk logs`; keep existing runtime files")
        );
    }

    fn fake_status(browsers: Vec<BrowserStatusEntry>, skew: Vec<VersionSkewEntry>) -> StatusResult {
        StatusResult {
            local_auth: None,
            daemon_version: env!("CARGO_PKG_VERSION").into(),
            protocol_version: "2.0".into(),
            pid: 1,
            uptime_secs: 0,
            ws_port: 0,
            sock_path: "/tmp/bsk.sock".into(),
            browsers,
            sessions: Vec::new(),
            version_skew_browsers: skew,
            last_protocol_mismatch: None,
            ipc_envelope: true,
        }
    }

    fn attempt(result: UpdateResult) -> UpdateRecord {
        UpdateRecord {
            result,
            from_version: "0.3.1".into(),
            target_version: "0.4.0".into(),
            updated_at_epoch_secs: 1_000,
            ..UpdateRecord::start(
                UpdateSource::Daemon,
                &semver::Version::new(0, 4, 0),
                std::path::Path::new("/home/u/.local/bin/bsk"),
            )
        }
    }

    fn update_check(record: Option<&UpdateRecord>, daemon: Option<&str>) -> CheckResult {
        auto_update_check(Ok(record), daemon.map(|v| (v, false)), "0.3.1", &[], 1_120)
    }

    #[test]
    fn auto_update_check_reports_success_and_version_skew() {
        let none = update_check(None, Some("0.3.1"));
        assert_eq!(none.status, CheckStatus::Ok);
        assert!(none.detail.contains("no update attempt recorded"));

        let succeeded = update_check(Some(&attempt(UpdateResult::Succeeded)), Some("0.3.1"));
        assert_eq!(succeeded.status, CheckStatus::Ok);
        assert!(
            succeeded
                .detail
                .contains("auto-update 0.3.1 -> 0.4.0 (2m ago) succeeded"),
            "{}",
            succeeded.detail
        );

        let skewed = update_check(None, Some("0.3.0"));
        assert_eq!(skewed.status, CheckStatus::Warning);
        assert!(skewed.detail.contains("the daemon runs bsk 0.3.0"));
        assert!(skewed.hint.unwrap().contains("bsk daemon restart"));
        assert!(!has_failures(&[update_check(None, Some("0.3.0"))]));

        // A daemon its terminal or supervisor owns is restarted there.
        let host = auto_update_check(Ok(None), Some(("0.3.0", true)), "0.3.1", &[], 0);
        let hint = host.hint.unwrap();
        assert!(hint.contains("its terminal or supervisor"), "{hint}");
        assert!(!hint.contains("bsk daemon restart"), "{hint}");
    }

    #[test]
    fn auto_update_check_explains_a_failure_and_its_recovery() {
        let mut failed = attempt(UpdateResult::Failed);
        failed.stage = Some(UpdateStage::Handover);
        failed.error = Some("the replacement daemon (pid 7) exited with exit status: 3".into());
        failed.recovery = Some(Recovery::Restored {
            daemon_serving: true,
        });
        failed.retry_after_epoch_secs = Some(1_120 + 2 * 3600);

        let check = update_check(Some(&failed), Some("0.3.1"));

        assert_eq!(check.status, CheckStatus::Warning);
        for text in [
            "failed while handing over to the new daemon",
            "exited with exit status: 3",
            "the previous version was restored and a daemon kept serving",
            "the daemon retries in 2h",
        ] {
            assert!(check.detail.contains(text), "{text}: {}", check.detail);
        }
        assert!(check.hint.unwrap().contains("bsk update"));

        failed.recovery = Some(Recovery::RestoreFailed {
            action: "stop bsk, then move /a to /b".into(),
        });
        let check = update_check(Some(&failed), Some("0.3.1"));
        assert!(check.hint.unwrap().contains("stop bsk, then move /a to /b"));

        // Nothing is left to do once that version is installed.
        let superseded = auto_update_check(
            Ok(Some(&UpdateRecord {
                recovery: Some(Recovery::Unchanged),
                ..failed.clone()
            })),
            Some(("0.4.0", false)),
            "0.4.0",
            &[],
            1_120,
        );
        assert_eq!(superseded.status, CheckStatus::Ok, "{}", superseded.detail);
    }

    #[test]
    fn auto_update_check_flags_an_interrupted_attempt() {
        let mut interrupted = attempt(UpdateResult::InProgress);
        interrupted.stage = Some(UpdateStage::Install);
        let running = auto_update_check(Ok(Some(&interrupted)), None, "0.3.1", &[], 1_060);
        assert_eq!(running.status, CheckStatus::Ok);
        assert!(running.detail.contains("in progress while installing"));

        let stalled = auto_update_check(
            Ok(Some(&interrupted)),
            None,
            "0.3.1",
            &[],
            1_000 + UPDATE_STALLED_AFTER_SECS,
        );
        assert_eq!(stalled.status, CheckStatus::Warning);
        assert!(stalled.detail.contains("stopped while installing"));
    }

    #[test]
    fn auto_update_check_names_who_must_install_a_skipped_version() {
        let mut skipped = attempt(UpdateResult::Skipped);
        skipped.stage = None;
        skipped.skip_reason = Some(SkipReason::HostManaged);
        let host = update_check(Some(&skipped), Some("0.3.1"));
        assert_eq!(host.status, CheckStatus::Warning);
        assert!(
            host.detail
                .contains("belongs to its terminal or supervisor")
        );
        let hint = host.hint.unwrap();
        assert!(
            hint.contains(
                "run `bsk update`, then restart the daemon in its terminal or supervisor"
            ),
            "{hint}"
        );

        skipped.skip_reason = Some(SkipReason::NotWritable);
        skipped.error = Some("permission denied".into());
        let unwritable = update_check(Some(&skipped), Some("0.3.1"));
        assert!(
            unwritable
                .detail
                .contains("cannot write next to /home/u/.local/bin/bsk: permission denied")
        );
        assert!(
            unwritable
                .hint
                .unwrap()
                .contains("installer or package manager")
        );
    }

    #[test]
    fn auto_update_check_lists_leftover_files_without_warning() {
        let leftovers = [update::Leftover {
            path: "/bin/.bsk.old-1-1".into(),
            owner: Some(1),
            expired: true,
        }];
        let check = auto_update_check(Ok(None), None, "0.3.1", &leftovers, 0);
        assert_eq!(check.status, CheckStatus::Ok);
        assert!(check.detail.contains("/bin/.bsk.old-1-1"));
    }

    #[test]
    fn unverified_local_identity_warns_without_failing_usable_ipc() {
        let state = DaemonState::Verified {
            status: Box::new(fake_status(Vec::new(), Vec::new())),
            local_identity_error: Some("peer identity is unavailable".into()),
            host_managed: false,
        };
        let running = check_daemon_running(&state);
        let management = check_daemon_management(&state);
        assert_eq!(running.status, CheckStatus::Ok);
        assert_eq!(management.status, CheckStatus::Warning);
        assert!(management.detail.contains("IPC is available"));
        assert!(!has_failures(&[running, management]));
    }

    #[test]
    fn skill_check_reports_protected_harnesses_with_managed_results() {
        use crate::skill_install::{HarnessId, sync::SyncReport};
        for updated in [true, false] {
            let mut report = SyncReport {
                protected: vec![HarnessId::Cursor],
                ..Default::default()
            };
            if updated {
                report.updated.push(HarnessId::ClaudeCode);
            } else {
                report.up_to_date.push(HarnessId::ClaudeCode);
            }
            let check = skill_check_from_report(&report);
            assert_eq!(check.status, CheckStatus::Ok);
            assert!(check.detail.contains("claude-code"));
            assert!(
                check
                    .detail
                    .contains("preserved (automatic updates disabled) in: cursor")
            );
            let json = serde_json::to_value(&check).unwrap();
            assert_eq!(json["status"], "ok");
            assert!(
                json["detail"]
                    .as_str()
                    .unwrap()
                    .contains("preserved (automatic updates disabled) in: cursor")
            );
        }
    }

    #[test]
    fn skill_check_keeps_all_outcomes_when_another_harness_fails() {
        use crate::skill_install::{HarnessId, sync::SyncReport};
        let check = skill_check_from_report(&SyncReport {
            updated: vec![HarnessId::ClaudeCode],
            up_to_date: vec![HarnessId::PiAgent],
            protected: vec![HarnessId::Cursor],
            busy: vec![HarnessId::Hermes],
            errors: vec![(HarnessId::Workbuddy, "permission denied".into())],
            paused: Vec::new(),
            ..Default::default()
        });
        assert_eq!(check.status, CheckStatus::Fail);
        for text in [
            "synced to bundled CLI: claude-code",
            "already matches bundled CLI: pi",
            "preserved (automatic updates disabled) in: cursor",
            "sync deferred in: hermes",
            "workbuddy: permission denied",
        ] {
            assert!(check.detail.contains(text), "{}", check.detail);
        }
        assert!(!check.hint.unwrap().contains("--force"));
    }

    #[test]
    fn skill_check_scopes_its_claim_to_the_bundled_cli_version() {
        use crate::skill_install::{HarnessId, sync::SyncReport};
        let check = skill_check_from_report(&SyncReport {
            up_to_date: vec![HarnessId::PiAgent],
            ..Default::default()
        });
        assert_eq!(check.name, "agent skill matches bundled CLI");
        assert!(
            check
                .detail
                .contains(&format!("bundled bsk v{}", env!("CARGO_PKG_VERSION")))
        );
        assert!(check.detail.contains("already matches bundled CLI: pi"));
        assert!(!check.detail.contains("up to date"));
    }

    #[test]
    fn paused_skills_warn_with_actions_even_alongside_successful_updates() {
        use crate::skill_install::{
            HarnessId,
            sync::{PauseReason, SyncReport},
        };
        for reason in [
            PauseReason::Untracked,
            PauseReason::MissingBaseline,
            PauseReason::LocalChanges,
            PauseReason::InvalidMarker,
            PauseReason::InterruptedUpdate,
        ] {
            for updated in [false, true] {
                let mut report = SyncReport {
                    paused: vec![(HarnessId::Cursor, reason)],
                    ..Default::default()
                };
                if updated {
                    report.updated.push(HarnessId::ClaudeCode);
                }
                let check = skill_check_from_report(&report);
                assert_eq!(check.status, CheckStatus::Warning);
                assert!(check.detail.contains("automatic updates paused for cursor"));
                assert!(check.detail.contains(reason.description()));
                if updated {
                    assert!(check.detail.contains("synced to bundled CLI: claude-code"));
                }
                assert!(!has_failures(std::slice::from_ref(&check)));
                let json = serde_json::to_value(&check).unwrap();
                assert_eq!(json["status"], "warn");
                assert_eq!(json["ok"], true);
                let hint = json["hint"].as_str().unwrap();
                assert!(
                    hint.contains("--harness cursor --source <existing-skill-directory> --force")
                );
                assert!(hint.contains("--harness cursor --force"));
                assert!(hint.contains("overwrites existing instructions"));
                // An I/O failure takes precedence without hiding paused installations.
                report
                    .errors
                    .push((HarnessId::PiAgent, "permission denied".into()));
                let failed = skill_check_from_report(&report);
                assert_eq!(failed.status, CheckStatus::Fail);
                assert!(
                    failed
                        .detail
                        .contains("automatic updates paused for cursor")
                );
                assert!(failed.hint.as_ref().unwrap().contains("--harness cursor"));
                assert!(has_failures(&[failed]));
            }
        }
    }

    #[test]
    fn skill_check_includes_each_conflict_in_text_and_json() {
        use crate::skill_install::{
            HarnessId,
            sync::{PauseReason, SyncReport},
        };
        let conflicts = vec![
            "references/changed.md: modified".into(),
            "references/missing.md: deleted".into(),
            "references/new.md: new resource conflicts with an existing file".into(),
        ];
        let check = skill_check_from_report(&SyncReport {
            paused: vec![(HarnessId::Cursor, PauseReason::LocalChanges)],
            conflict_details: vec![(HarnessId::Cursor, conflicts.clone())],
            ..Default::default()
        });
        assert_eq!(check.status, CheckStatus::Warning);
        let json = serde_json::to_value(&check).unwrap();
        for conflict in conflicts {
            assert!(check.detail.contains(&conflict));
            assert!(json["detail"].as_str().unwrap().contains(&conflict));
        }
    }

    #[test]
    fn protected_or_busy_skills_are_informational() {
        use crate::skill_install::{HarnessId, sync::SyncReport};
        for report in [
            SyncReport {
                protected: vec![HarnessId::Cursor],
                ..Default::default()
            },
            SyncReport {
                busy: vec![HarnessId::Cursor],
                ..Default::default()
            },
        ] {
            let check = skill_check_from_report(&report);
            assert_eq!(check.status, CheckStatus::NotApplicable);
            assert!(check.detail.contains("cursor"));
            assert!(!has_failures(std::slice::from_ref(&check)));
            assert_eq!(serde_json::to_value(&check).unwrap()["status"], "na");
        }
        let empty = skill_check_from_report(&SyncReport::default());
        assert_eq!(empty.status, CheckStatus::NotApplicable);
        assert_eq!(empty.detail, "no agent skill installed");
    }

    #[test]
    fn extension_check_includes_store_url_when_no_browser_connected() {
        let status = fake_status(Vec::new(), Vec::new());
        let check = check_extension_connected(Some(&status), false);
        assert_eq!(check.status, CheckStatus::Fail);
        assert!(check.detail.contains("0 browsers connected"));
        let hint = check
            .hint
            .expect("extension disconnected should include a hint");
        assert!(
            hint.contains(EXTENSION_STORE_URL),
            "hint should include Chrome Web Store URL: {hint}"
        );
        assert!(
            hint.contains(EXTENSION_STORE_URL_EDGE),
            "hint should include Edge Add-ons URL: {hint}"
        );
        // Issue #465 §5: the hint must not imply "not installed" is the
        // only possibility — an installed-but-disconnected extension is
        // the harder case to diagnose.
        assert!(
            hint.contains("already installed"),
            "hint should name the installed-but-disconnected case: {hint}"
        );
    }

    #[test]
    fn style_hint_preserves_every_store_url() {
        let hint = check_extension_connected(Some(&fake_status(Vec::new(), Vec::new())), false)
            .hint
            .expect("extension disconnected should include a hint");
        let styled = style_hint(&hint);
        // Whether or not the terminal accepts colors, styling must never drop or
        // mangle a URL the user has to click.
        for url in EXTENSION_STORE_URLS {
            assert!(
                styled.contains(url),
                "styled hint should still contain {url}: {styled}"
            );
        }
    }

    #[test]
    fn only_active_failures_make_doctor_unsuccessful() {
        let healthy = vec![
            CheckResult::ok("ok", "ready"),
            CheckResult::na("optional", "not connected"),
        ];
        assert!(!has_failures(&healthy));

        let unhealthy = vec![
            CheckResult::ok("ok", "ready"),
            CheckResult::fail("broken", "not ready", "repair it"),
        ];
        assert!(has_failures(&unhealthy));
    }

    #[test]
    fn extension_check_warns_when_a_connected_browser_is_unresponsive() {
        let mut entry = BrowserStatusEntry {
            instance_id: "alpha".into(),
            browser_name: "chrome".into(),
            browser_version: "131".into(),
            extension_version: "0.1.0-dev.0".into(),
            label: "Personal".into(),
            session_count: 1,
            connected_at_ms: 1,
            version_skew: false,
            extension_protocol_version: "2.0".into(),
            unresponsive: true,
            engine: None,
            enhanced: false,
            bidi_mode: None,
            enhance_state: None,
        };
        let status = fake_status(vec![entry.clone()], Vec::new());
        let check = check_extension_connected(Some(&status), false);
        assert_eq!(check.status, CheckStatus::Warning);
        assert!(check.detail.contains("not responding"));
        assert!(check.ok);

        entry.unresponsive = false;
        let healthy = check_extension_connected(Some(&fake_status(vec![entry], Vec::new())), false);
        assert_eq!(healthy.status, CheckStatus::Ok);
    }

    #[test]
    fn browsers_check_reports_na_when_no_browser_connected() {
        // Review M2: 0 browsers means there is nothing to compare
        // against; the check must surface `N/A`, not a false-positive
        // green.
        let status = fake_status(Vec::new(), Vec::new());
        let check = check_browsers_protocol_compatible(Some(&status), false);
        assert_eq!(check.status, CheckStatus::NotApplicable);
        assert!(check.detail.contains("no browsers online"));
        assert!(check.hint.is_none(), "N/A checks should not surface a hint");
    }

    #[test]
    fn browsers_check_reports_ok_when_all_compatible() {
        let status = fake_status(
            vec![BrowserStatusEntry {
                instance_id: "alpha".into(),
                browser_name: "chrome".into(),
                browser_version: "131".into(),
                extension_version: "0.1.0-dev.0".into(),
                label: "Personal".into(),
                session_count: 0,
                connected_at_ms: 1,
                version_skew: false,
                extension_protocol_version: "2.0".into(),
                unresponsive: false,
                engine: None,
                enhanced: false,
                bidi_mode: None,
                enhance_state: None,
            }],
            Vec::new(),
        );
        let check = check_browsers_protocol_compatible(Some(&status), false);
        assert_eq!(check.status, CheckStatus::Ok);
        assert!(check.detail.contains("compatible with the daemon"));
    }

    #[test]
    fn browsers_check_reports_ok_when_skew_present() {
        let status = fake_status(
            vec![BrowserStatusEntry {
                instance_id: "alpha".into(),
                browser_name: "chrome".into(),
                browser_version: "131".into(),
                extension_version: "0.0.9".into(),
                label: "Personal".into(),
                session_count: 0,
                connected_at_ms: 1,
                version_skew: true,
                extension_protocol_version: "2.1".into(),
                unresponsive: false,
                engine: None,
                enhanced: false,
                bidi_mode: None,
                enhance_state: None,
            }],
            vec![VersionSkewEntry {
                instance_id: "alpha".into(),
                browser_name: "chrome".into(),
                label: "Personal".into(),
                server_version: env!("CARGO_PKG_VERSION").into(),
                client_version: "0.0.9".into(),
                server_protocol_version: "2.0".into(),
                client_protocol_version: "2.1".into(),
            }],
        );
        let check = check_browsers_protocol_compatible(Some(&status), false);
        assert_eq!(check.status, CheckStatus::Ok);
        assert!(check.detail.contains("alpha"));
        assert!(
            check
                .detail
                .contains("still usable — continue, and upgrade soon")
        );
        assert!(
            check.hint.is_none(),
            "a protocol-version note must not hint to stop"
        );
    }

    #[test]
    fn browsers_check_reports_unknown_protocol_for_legacy_skew_payloads() {
        let status = fake_status(
            vec![BrowserStatusEntry {
                instance_id: "legacy".into(),
                browser_name: "chrome".into(),
                browser_version: "131".into(),
                extension_version: "0.0.9".into(),
                label: "Legacy".into(),
                session_count: 0,
                connected_at_ms: 1,
                version_skew: true,
                extension_protocol_version: String::new(),
                unresponsive: false,
                engine: None,
                enhanced: false,
                bidi_mode: None,
                enhance_state: None,
            }],
            vec![VersionSkewEntry {
                instance_id: "legacy".into(),
                browser_name: "chrome".into(),
                label: "Legacy".into(),
                server_version: env!("CARGO_PKG_VERSION").into(),
                client_version: "0.0.9".into(),
                server_protocol_version: String::new(),
                client_protocol_version: String::new(),
            }],
        );
        let check = check_browsers_protocol_compatible(Some(&status), false);
        assert_eq!(check.status, CheckStatus::Ok);
        assert!(
            check
                .detail
                .contains("protocol ext unknown vs daemon unknown")
        );
    }

    /// `--json` consumers must see the tri-state literal `na`. We
    /// also keep `ok = true` for the N/A case so legacy boolean
    /// readers do not blow up — they just lose the distinction.
    #[test]
    fn na_check_serialises_with_status_na_and_legacy_ok_true() {
        let check = CheckResult::na("test", "nothing to check");
        let json = serde_json::to_value(&check).unwrap();
        assert_eq!(json["status"], serde_json::json!("na"));
        assert_eq!(json["ok"], serde_json::json!(true));
        assert_eq!(json["hint"], serde_json::Value::Null);
    }

    #[test]
    fn fail_check_serialises_with_status_fail_and_legacy_ok_false() {
        let check = CheckResult::fail("test", "broken", "please fix");
        let json = serde_json::to_value(&check).unwrap();
        assert_eq!(json["status"], serde_json::json!("fail"));
        assert_eq!(json["ok"], serde_json::json!(false));
        assert_eq!(json["hint"], serde_json::json!("please fix"));
    }

    #[test]
    fn doctor_surfaces_rejected_protocol_mismatch_instead_of_generic_not_connected() {
        let mut status = fake_status(Vec::new(), Vec::new());
        status.last_protocol_mismatch = Some(bsk_protocol::RejectedHandshake {
            at: "2026-12-14T00:00:00Z".into(),
            reason: "protocol major mismatch (peer=3.0, local=2.1)".into(),
            peer_protocol_version: "3.0".into(),
            peer_version: "1.0.0".into(),
            daemon_protocol_version: "2.1".into(),
            daemon_version: "0.7.0".into(),
        });

        let ext = check_extension_connected(Some(&status), false);
        assert_eq!(ext.status, CheckStatus::Fail);
        assert!(ext.detail.contains("protocol major mismatch"));
        let hint = ext
            .hint
            .expect("protocol mismatch must provide upgrade hint");
        assert!(hint.contains("bsk update -y"), "{hint}");
        assert!(hint.contains("bsk daemon restart"), "{hint}");

        let ext_host = check_extension_connected(Some(&status), true);
        let host_hint = ext_host.hint.expect("host-managed mismatch hint");
        assert!(host_hint.contains("bsk update -y"), "{host_hint}");
        assert!(host_hint.contains("host app"), "{host_hint}");

        let proto = check_browsers_protocol_compatible(Some(&status), false);
        assert_eq!(proto.status, CheckStatus::Fail);
        assert!(proto.detail.contains("protocol major mismatch"));

        // Older extension rejected by newer daemon points to updating the extension.
        status.last_protocol_mismatch = Some(bsk_protocol::RejectedHandshake {
            at: "2026-12-14T00:00:00Z".into(),
            reason: "protocol major mismatch (peer=1.8, local=2.1)".into(),
            peer_protocol_version: "1.8".into(),
            peer_version: "0.4.2".into(),
            daemon_protocol_version: "2.1".into(),
            daemon_version: "0.7.0".into(),
        });
        let older_ext = check_extension_connected(Some(&status), false);
        assert_eq!(older_ext.status, CheckStatus::Fail);
        let older_hint = older_ext.hint.expect("older extension hint");
        assert!(
            older_hint.contains("update the BrowserSkill extension"),
            "{older_hint}"
        );
    }
    #[test]
    fn supervisor_check_reports_hidden_legacy_and_missing_states() {
        use crate::daemon::supervisor::{TaskState, TaskStatus};

        let status = |state, enabled, launcher_exists| TaskStatus {
            task_name: "BrowserSkill Daemon".into(),
            state,
            enabled,
            launcher_path: Some("/tmp/supervisor.vbs".into()),
            launcher_exists,
        };

        let unsupported = supervisor_check(&status(TaskState::NotSupported, false, false));
        assert_eq!(unsupported.status, CheckStatus::NotApplicable);

        let missing = supervisor_check(&status(TaskState::Missing, false, false));
        assert_eq!(missing.status, CheckStatus::Ok);
        assert!(missing.detail.contains("not installed"));

        let hidden = supervisor_check(&status(TaskState::HiddenSupervisor, true, true));
        assert_eq!(hidden.status, CheckStatus::Ok);
        assert!(hidden.detail.contains("hidden logon task"));

        let disabled = supervisor_check(&status(TaskState::HiddenSupervisor, false, true));
        assert_eq!(disabled.status, CheckStatus::Warning);
        assert!(disabled.hint.unwrap().contains("supervisor install"));

        let missing_launcher = supervisor_check(&status(TaskState::HiddenSupervisor, true, false));
        assert_eq!(missing_launcher.status, CheckStatus::Warning);
        assert!(missing_launcher.hint.unwrap().contains("repair"));

        let legacy = supervisor_check(&status(TaskState::LegacyVisible, true, false));
        assert_eq!(legacy.status, CheckStatus::Warning);
        assert!(legacy.detail.contains("visible terminal window"));
        let hint = legacy.hint.as_ref().unwrap();
        assert!(hint.contains("supervisor install"));
        assert!(hint.contains("supervisor uninstall"));
        assert!(!has_failures(&[legacy]));

        let unknown = supervisor_check(&status(TaskState::Unknown, true, false));
        assert_eq!(unknown.status, CheckStatus::Warning);
        assert!(unknown.hint.unwrap().contains("schtasks /Query"));
    }
}
