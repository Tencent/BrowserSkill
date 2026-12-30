//! `bsk session start|stop|list` — session lifecycle commands (M5).
//!
//! Each subcommand auto-spawns the daemon (via [`ensure_daemon`]) and
//! issues a typed RPC over the JSON-line IPC transport. Output is
//! human-readable by default; pass the global `--json` flag to get
//! structured JSON instead.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use anyhow::Context;
use bsk_protocol::system::{BrowserStatusEntry, SessionStatusEntry};
use bsk_protocol::tools::ReturnFailure;
use bsk_protocol::{ErrorCode, Method};
use clap::{Args, Subcommand};
use serde::{Deserialize, Serialize};

use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{self, CliError, Format, RenderExtras};
use crate::daemon::browsers::EXTENSION_CONNECT_WAIT;

const SESSION_STOP_IPC_TIMEOUT: Duration = Duration::from_secs(60 * 60);

/// IPC read budget for `session.start`. The daemon holds this RPC open
/// while it polls for the extension to (re)connect for up to
/// [`EXTENSION_CONNECT_WAIT`], so the CLI-side timeout must exceed that
/// window plus scheduling slack — otherwise the CLI would give up and
/// surface a spurious timeout before the daemon ever answers.
const SESSION_START_IPC_TIMEOUT: Duration =
    EXTENSION_CONNECT_WAIT.saturating_add(Duration::from_secs(35));

/// `bsk session …` subcommand tree.
#[derive(Debug, Clone, Args)]
pub struct SessionCmd {
    #[command(subcommand)]
    pub sub: SessionSub,
}

#[derive(Debug, Clone, Subcommand)]
pub enum SessionSub {
    /// Start a browser session with automatic human collaboration.
    Start(SessionStartArgs),
    /// Stop a single session, or all sessions with `--all`.
    Stop(SessionStopArgs),
    /// List active sessions.
    List,
    /// Inspect, claim, or cancel a recoverable start request.
    Request(SessionRequestArgs),
}

#[derive(Debug, Clone, Args)]
pub struct SessionStartArgs {
    /// Agent name displayed in the browser control overlay (1..=80 characters).
    #[arg(long)]
    pub agent_name: Option<String>,
    /// Project label displayed alongside the agent (1..=120 characters).
    #[arg(long, requires = "agent_name")]
    pub project: Option<String>,
    /// Controller marker color as #RRGGBB (default: stable per-session color).
    #[arg(long, requires = "agent_name")]
    pub controller_color: Option<String>,
    /// Deprecated compatibility flag. Automation settings in the extension take precedence.
    #[arg(long)]
    pub unattended: bool,
    /// Recoverable request token: <expiry-unix-ms>:<UUID>. Valid for at most ten minutes.
    #[arg(long)]
    pub request_id: Option<String>,
    /// Optional task name displayed in local operation history.
    #[arg(long)]
    pub name: Option<String>,
    /// Target browser instance ID or unique label. Always set this when
    /// a specific browser profile is required.
    #[arg(long)]
    pub browser: Option<String>,

    /// Open an incognito Agent Window (requires the extension's Allow in incognito setting).
    #[arg(long)]
    pub incognito: bool,

    /// Agent Window outer width in CSS pixels (100..=7680). Both
    /// `--width` and `--height` must be given to take effect.
    #[arg(long, value_parser = window_size)]
    pub width: Option<u32>,

    /// Agent Window outer height in CSS pixels (100..=7680). Both
    /// `--width` and `--height` must be given to take effect.
    #[arg(long, value_parser = window_size)]
    pub height: Option<u32>,

    /// Keep the Agent Window in the background (the default).
    #[arg(long, conflicts_with = "focus")]
    pub no_focus: bool,

    /// Bring the new Agent Window to the foreground.
    #[arg(long)]
    pub focus: bool,

    /// Optional caller scope name to bind this session to.
    #[arg(long)]
    pub scope: Option<String>,
}

/// Parse a `--width` / `--height` Agent Window dimension (CSS pixels).
pub(crate) fn window_size(s: &str) -> Result<u32, String> {
    let value: u32 = s
        .parse()
        .map_err(|_| format!("invalid window dimension {s:?}: expected a positive integer"))?;
    if (100..=7680).contains(&value) {
        Ok(value)
    } else {
        Err(format!(
            "window dimension {value} out of range (100..=7680)"
        ))
    }
}

#[derive(Debug, Clone, Args)]
pub struct SessionStopArgs {
    /// Session id to stop (omit when `--all` is set).
    #[arg(value_name = "SESSION_ID", conflicts_with = "all")]
    pub session_id: Option<String>,

    /// Stop every active session.
    #[arg(long)]
    pub all: bool,
}

#[derive(Debug, Clone, Args)]
pub struct SessionRequestArgs {
    pub request_id: String,
    #[arg(long, conflicts_with_all = ["claim", "prepare"])]
    pub cancel: bool,
    #[arg(long, conflicts_with = "claim")]
    pub prepare: bool,
    #[arg(long)]
    pub claim: bool,
}

#[derive(Debug, Serialize)]
struct StartParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    controller: Option<bsk_protocol::tools::ControllerInfo>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    incognito: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    task_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    browser_instance_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    focused: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct StartReply {
    #[serde(default)]
    pub interaction: Option<bsk_protocol::tools::InteractionPolicy>,
    pub session_id: String,
    pub browser_instance_id: String,
    #[serde(default)]
    pub agent_window_id: Option<i64>,
}

#[derive(Debug, Serialize)]
struct StopParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    session_id: Option<String>,
    all: bool,
}

#[derive(Debug, Deserialize)]
pub struct StopReply {
    pub stopped: Vec<String>,
    #[serde(default)]
    pub failed: Vec<StopFailure>,
    #[serde(default)]
    pub returned_tab_ids: Vec<i64>,
    #[serde(default)]
    pub return_failures: Vec<ReturnFailure>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct StopFailure {
    pub session_id: String,
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Debug, Deserialize)]
struct ListReply {
    sessions: Vec<SessionStatusEntry>,
}

pub fn dispatch(
    cmd: SessionCmd,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    // Validate local start flags before daemon discovery, like `bsk open`, so a
    // bad flag pair never starts the daemon or runs the skill sync first.
    if let SessionSub::Start(args) = &cmd.sub {
        validate_start_args(args)?;
    }
    let info = ensure_daemon().context("ensure daemon is running")?;
    match cmd.sub {
        SessionSub::Start(args) => {
            // Embedded clients use their own tool instructions. Keep recoverable
            // lifecycle requests free of unrelated harness filesystem writes.
            if args.request_id.is_none() {
                run_skill_sync_for_session_start(format);
            }
            run_start(info.sock_path, ctx, args, format)
        }
        SessionSub::Stop(args) => run_stop(info.sock_path, ctx, args, format),
        SessionSub::List => run_list(info.sock_path, ctx, format),
        SessionSub::Request(args) => {
            let action = if args.prepare {
                "prepare"
            } else if args.cancel {
                "cancel"
            } else if args.claim {
                "claim"
            } else {
                "status"
            };
            let reply: serde_json::Value = call(
                info.sock_path,
                ctx,
                Method::SessionRequest,
                Some(serde_json::json!({"request_id": args.request_id, "action": action})),
                Duration::from_secs(40),
            )?;
            println!(
                "{}",
                serde_json::to_string_pretty(&reply).context("encode request status")?
            );
            Ok(())
        }
    }
}

/// Reject inconsistent local start flags before the daemon is contacted.
fn validate_start_args(args: &SessionStartArgs) -> Result<(), CliError> {
    if args.width.is_some() != args.height.is_some() {
        return Err(CliError::invalid_params(anyhow::anyhow!(
            "--width and --height must be given together"
        )));
    }
    Ok(())
}

fn run_start(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    args: SessionStartArgs,
    format: Format,
) -> Result<(), CliError> {
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    if args.unattended {
        crate::cli::interaction_policy::warn_legacy_override("--unattended");
    }
    // The daemon may hold `session.start` open for up to
    // `EXTENSION_CONNECT_WAIT` while a just-woken service worker
    // reconnects. Let the user know we are waiting rather than hung —
    // but only if it actually takes a moment, so the common (already
    // connected) fast path stays silent. Human output only; the hint
    // goes to stderr so it never contaminates the session id on stdout.
    let waited = Arc::new(AtomicBool::new(false));
    if matches!(format, Format::Human) {
        let waited = Arc::clone(&waited);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(750));
            if !waited.swap(true, Ordering::SeqCst) {
                eprintln!("waiting for browser extension to connect…");
            }
        });
    }
    let result = start_session_with_context(
        sock,
        &op_ctx,
        SessionStartOptions {
            controller: args
                .agent_name
                .map(|name| bsk_protocol::tools::ControllerInfo {
                    name,
                    project: args.project,
                    color: args.controller_color,
                }),
            incognito: args.incognito,
            name: args.name,
            request_id: args.request_id,
            browser: args.browser,
            width: args.width,
            height: args.height,
            focused: Some(args.focus),
            bind_scope: true,
        },
    );
    waited.store(true, Ordering::SeqCst);
    match result {
        Ok(reply) => match format {
            Format::Json => {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&serde_json::json!({
                        "session_id": reply.session_id,
                        "browser_instance_id": reply.browser_instance_id,
                        "agent_window_id": reply.agent_window_id,
                        "interaction": reply.interaction,
                    }))
                    .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
                );
            }
            Format::Human => {
                println!("{}", reply.session_id);
            }
        },
        Err(err) => return Err(handle_start_error(err, format)),
    }
    Ok(())
}

/// Options for [`start_session`]: browser selection plus Agent Window
/// creation hints. `None` fields keep the extension-side defaults
/// (background window, browser-chosen size).
#[derive(Debug, Default, Clone)]
pub struct SessionStartOptions {
    pub controller: Option<bsk_protocol::tools::ControllerInfo>,
    pub incognito: bool,
    pub request_id: Option<String>,
    pub name: Option<String>,
    pub browser: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub focused: Option<bool>,
    pub bind_scope: bool,
}

/// Start a session and open the Agent Window. Used by `session start` and `record start`.
pub fn start_session(sock: PathBuf, opts: SessionStartOptions) -> Result<StartReply, CliError> {
    start_session_with_context(
        sock,
        &crate::cli::business_rpc::ClientContext::default(),
        opts,
    )
}

/// Start a session and open the Agent Window under the caller's request context.
pub fn start_session_with_context(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    opts: SessionStartOptions,
) -> Result<StartReply, CliError> {
    if let Some(controller) = &opts.controller {
        controller
            .validate()
            .map_err(|err| CliError::Local(anyhow::anyhow!(err)))?;
    }
    let method = if opts.request_id.is_some() {
        Method::SessionStartTracked
    } else {
        Method::SessionStart
    };
    let payload = StartParams {
        controller: opts.controller,
        incognito: opts.incognito,
        request_id: opts.request_id,
        task_name: opts.name,
        browser_instance_id: opts.browser,
        width: opts.width,
        height: opts.height,
        focused: Some(opts.focused.unwrap_or(false)),
    };
    let caller_scope = ctx.resolved_caller_scope();
    let meta = if opts.bind_scope && crate::daemon::scopes::is_isolated_scope(&caller_scope) {
        crate::ipc_client::IpcRequestMeta {
            caller_scope: Some(caller_scope),
            bind_scope: true,
            ..Default::default()
        }
    } else {
        crate::ipc_client::IpcRequestMeta::default()
    };
    ctx.call_envelope::<StartParams, StartReply>(
        sock,
        "session",
        method,
        Some(payload),
        meta,
        SESSION_START_IPC_TIMEOUT,
    )
    .map(|(reply, _)| reply)
}

/// Stop a single session by id.
pub fn stop_session(sock: PathBuf, session_id: &str) -> Result<StopReply, CliError> {
    stop_session_with_context(
        sock,
        &crate::cli::business_rpc::ClientContext::default(),
        session_id,
    )
}

/// Stop a single session by id under the caller's request context.
pub fn stop_session_with_context(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    session_id: &str,
) -> Result<StopReply, CliError> {
    call(
        sock,
        ctx,
        Method::SessionStop,
        Some(StopParams {
            session_id: Some(session_id.to_string()),
            all: false,
        }),
        SESSION_STOP_IPC_TIMEOUT,
    )
}

pub(super) fn stop_record_session_with_context(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    session_id: &str,
) -> Result<(), CliError> {
    let reply: StopReply = call(
        sock,
        ctx,
        Method::SessionStop,
        Some(serde_json::json!({ "session_id": session_id, "recording": true })),
        SESSION_STOP_IPC_TIMEOUT,
    )?;
    if let Some(failure) = reply.failed.into_iter().next() {
        return Err(CliError::Rpc {
            code: failure.code,
            message: failure.message,
            data: Some(serde_json::json!({
                "session_id": session_id,
                "return_failures": reply.return_failures,
            })),
            source: None,
        });
    }
    Ok(())
}

/// Render a `session.start` failure (review I3).
///
/// The previous implementation hand-rolled `eprintln!("error: ...")`
/// plus a self-written hint and returned [`CliError::Rendered`] so
/// the centralised renderer would skip those errors entirely — which
/// is the very thing review I3 flagged as breaking the "single source
/// of truth" property of `render_error`.
///
/// Now we always go through [`error::render_with_extras`] so the
/// summary, hint, exit code, and `details:` line all come from the
/// central table; we only contribute the structured "extras section"
/// (the connected-browsers table for `multiple_browsers_online`, the
/// candidate `instance_ids` bullet list for `invalid_params`
/// ambiguous-label) via the [`RenderExtras`] hook. In `--json` mode
/// the structured payload still rides inside `error.data` so script
/// consumers can read it without parsing prose.
pub(crate) fn handle_start_error(err: CliError, format: Format) -> CliError {
    if matches!(format, Format::Json) {
        return err;
    }
    let CliError::Rpc { code, message, .. } = &err else {
        return err;
    };
    let extras = StartExtras::new(&err);
    let _ = error::render_with_extras(&err, format, Some(&extras));
    CliError::Rendered {
        code: *code,
        message: message.clone(),
    }
}

/// [`RenderExtras`] adapter that turns a `session.start` `CliError`
/// into the structured "extras section" for human-mode rendering. No
/// summary / hint logic lives here — those come from the centralised
/// `render_error` table (review I3).
pub(crate) struct StartExtras<'a> {
    err: &'a CliError,
}

impl<'a> StartExtras<'a> {
    pub(crate) fn new(err: &'a CliError) -> Self {
        Self { err }
    }
}

impl RenderExtras for StartExtras<'_> {
    fn write_extras(&self, out: &mut dyn std::io::Write) -> std::io::Result<()> {
        let CliError::Rpc { code, data, .. } = self.err else {
            return Ok(());
        };
        match code {
            ErrorCode::MultipleBrowsersOnline => {
                let browsers = parse_browsers_data(data.as_ref());
                if browsers.is_empty() {
                    return Ok(());
                }
                writeln!(out, "connected browsers:")?;
                write_browser_table(out, &browsers)
            }
            ErrorCode::InvalidParams => {
                let Some(data) = data.as_ref() else {
                    return Ok(());
                };
                let Some(label) = data.get("label").and_then(|v| v.as_str()) else {
                    return Ok(());
                };
                let Some(ids) = data.get("instance_ids").and_then(|v| v.as_array()) else {
                    return Ok(());
                };
                writeln!(out, "label \"{label}\" matches multiple online browsers:")?;
                for id in ids.iter().filter_map(|v| v.as_str()) {
                    writeln!(out, "  - {id}")?;
                }
                Ok(())
            }
            ErrorCode::NotFound => {
                // Same table as `multiple_browsers_online`, but for a
                // selector that matched nothing. Absent / empty
                // `browsers` data (an older daemon, or a miss against an
                // empty registry) renders nothing, so unrelated
                // `not_found` errors keep their current output.
                let browsers = parse_browsers_data(data.as_ref());
                if browsers.is_empty() {
                    return Ok(());
                }
                writeln!(
                    out,
                    "no online browser matches the requested selector; connected browsers:"
                )?;
                write_browser_table(out, &browsers)?;
                // The table answers "what is connected", not "what did you
                // mean": a mistyped selector and an offline browser look
                // identical here, so name the question it cannot answer
                // rather than let the caller switch instances by accident.
                writeln!(
                    out,
                    "the list shows what is connected now; it cannot tell a mistyped selector from an offline browser, so check or reconnect the intended browser before starting on another instance"
                )
            }
            _ => Ok(()),
        }
    }
}

fn parse_browsers_data(value: Option<&serde_json::Value>) -> Vec<BrowserStatusEntry> {
    let Some(v) = value else {
        return Vec::new();
    };
    let Some(arr) = v.get("browsers").and_then(|v| v.as_array()) else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| serde_json::from_value::<BrowserStatusEntry>(item.clone()).ok())
        .collect()
}

fn write_browser_table(
    out: &mut dyn std::io::Write,
    browsers: &[BrowserStatusEntry],
) -> std::io::Result<()> {
    let rows: Vec<[String; 4]> = browsers
        .iter()
        .map(|b| {
            [
                b.instance_id.clone(),
                format!("{} {}", b.browser_name, b.browser_version),
                if b.label.is_empty() {
                    "-".into()
                } else {
                    b.label.clone()
                },
                b.session_count.to_string(),
            ]
        })
        .collect();
    let headers = ["INSTANCE", "BROWSER", "LABEL", "SESSIONS"];
    let widths: [usize; 4] = std::array::from_fn(|i| {
        rows.iter()
            .map(|r| r[i].len())
            .max()
            .unwrap_or(0)
            .max(headers[i].len())
    });
    writeln!(
        out,
        "  {:<w0$}  {:<w1$}  {:<w2$}  {}",
        headers[0],
        headers[1],
        headers[2],
        headers[3],
        w0 = widths[0],
        w1 = widths[1],
        w2 = widths[2],
    )?;
    for r in &rows {
        writeln!(
            out,
            "  {:<w0$}  {:<w1$}  {:<w2$}  {}",
            r[0],
            r[1],
            r[2],
            r[3],
            w0 = widths[0],
            w1 = widths[1],
            w2 = widths[2],
        )?;
    }
    Ok(())
}

fn run_stop(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    args: SessionStopArgs,
    format: Format,
) -> Result<(), CliError> {
    if !args.all && args.session_id.is_none() {
        return Err(CliError::Local(anyhow::anyhow!(
            "session stop requires SESSION_ID or --all"
        )));
    }
    let reply: StopReply = call(
        sock,
        ctx,
        Method::SessionStop,
        Some(StopParams {
            session_id: args.session_id,
            all: args.all,
        }),
        SESSION_STOP_IPC_TIMEOUT,
    )?;
    match format {
        Format::Json => {
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "stopped": reply.stopped,
                    "failed": reply.failed,
                    "returned_tab_ids": reply.returned_tab_ids,
                    "return_failures": reply.return_failures,
                }))
                .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
            );
        }
        Format::Human => {
            for id in &reply.stopped {
                println!("stopped {id}");
            }
            if !reply.returned_tab_ids.is_empty() {
                println!("returned borrowed tabs: {:?}", reply.returned_tab_ids);
            }
            for failure in &reply.return_failures {
                eprintln!(
                    "failed to return borrowed tab {}: {:?} - {}",
                    failure.tab_id, failure.code, failure.message
                );
            }
            for failure in &reply.failed {
                eprintln!(
                    "failed to stop {}: {:?} - {}",
                    failure.session_id, failure.code, failure.message
                );
            }
        }
    }
    if !reply.failed.is_empty() {
        let code = reply
            .failed
            .first()
            .map(|failure| failure.code)
            .unwrap_or(ErrorCode::ProtocolError);
        return Err(CliError::Rendered {
            code,
            message: format!("failed to stop {} session(s)", reply.failed.len()),
        });
    }
    Ok(())
}

fn run_list(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let reply: ListReply =
        call::<(), _>(sock, ctx, Method::SessionList, None, Duration::from_secs(5))?;
    match format {
        Format::Json => {
            println!(
                "{}",
                serde_json::to_string_pretty(&reply.sessions)
                    .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
            );
        }
        Format::Human => {
            if reply.sessions.is_empty() {
                println!("(no active sessions)");
                return Ok(());
            }
            let headers = ("SESSION", "BROWSER", "AGENT WINDOW", "CONTROLLER / PROJECT");
            let session_w = reply
                .sessions
                .iter()
                .map(|s| s.session_id.len())
                .max()
                .unwrap_or(0)
                .max(headers.0.len());
            let browser_w = reply
                .sessions
                .iter()
                .map(|s| s.browser_instance_id.len())
                .max()
                .unwrap_or(0)
                .max(headers.1.len());
            println!(
                "{:<session_w$}  {:<browser_w$}  {}  {}",
                headers.0, headers.1, headers.2, headers.3,
            );
            for s in &reply.sessions {
                let window = s
                    .agent_window_id
                    .map(|w| w.to_string())
                    .unwrap_or_else(|| "-".into());
                println!(
                    "{:<session_w$}  {:<browser_w$}  {}  {}",
                    s.session_id,
                    s.browser_instance_id,
                    window,
                    s.controller.as_ref().map_or_else(
                        || "-".into(),
                        |c| {
                            c.project.as_ref().map_or_else(
                                || c.name.clone(),
                                |project| format!("{} / {project}", c.name),
                            )
                        }
                    ),
                );
            }
        }
    }
    Ok(())
}

fn call<P, R>(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    method: Method,
    params: Option<P>,
    timeout: Duration,
) -> Result<R, CliError>
where
    P: serde::Serialize + Send + 'static,
    R: serde::de::DeserializeOwned + Send + 'static,
{
    ctx.call::<P, R>(sock, "session", method, params, timeout)
}

/// Best-effort: bring installed agent skills up to date with the
/// bundled `SKILL.md`. Runs on every `bsk session start` because that
/// is the user's main "I'm about to use browser-skill" entry point.
///
/// Errors are logged via `tracing::warn!` and never block the session.
/// Per-harness `up_to_date` outcomes intentionally produce no output.
/// In `Format::Json` mode the user-facing `≈ skill updated …` line is
/// suppressed to keep stderr machine-quiet for harnesses parsing it.
fn run_skill_sync_for_session_start(format: Format) {
    let home = match crate::skill_install::harness::home_dir() {
        Ok(home) => home,
        Err(err) => {
            tracing::warn!(error = %err, "skill sync skipped: cannot resolve $HOME");
            return;
        }
    };
    let report = crate::skill_install::sync::sync_installed_skills(&home);
    if matches!(format, Format::Human) {
        for harness in &report.updated {
            eprintln!("≈ skill updated for {}", harness.cli_name());
        }
        for (harness, reason) in &report.paused {
            eprintln!(
                "! skill auto-update paused for {}: {}; run `bsk doctor` for options",
                harness.cli_name(),
                reason.description()
            );
        }
    }
    for (harness, msg) in &report.errors {
        tracing::warn!(harness = harness.cli_name(), error = %msg, "skill sync failed");
    }
}

#[cfg(test)]
mod start_params_tests {
    use super::*;

    #[test]
    fn controller_flags_require_an_agent_name() {
        use clap::Parser;
        for flags in [
            vec!["--project", "Search"],
            vec!["--controller-color", "#2563eb"],
        ] {
            assert!(
                crate::cli::Cli::try_parse_from([vec!["bsk", "session", "start"], flags].concat())
                    .is_err()
            );
        }
        let cli = crate::cli::Cli::try_parse_from([
            "bsk",
            "session",
            "start",
            "--agent-name",
            "Codex",
            "--project",
            "Search",
            "--controller-color",
            "#2563eb",
        ])
        .unwrap();
        let crate::cli::Command::Session(SessionCmd {
            sub: SessionSub::Start(args),
        }) = cli.command
        else {
            panic!("expected start")
        };
        assert_eq!(args.agent_name.as_deref(), Some("Codex"));
        assert_eq!(args.project.as_deref(), Some("Search"));
        assert_eq!(args.controller_color.as_deref(), Some("#2563eb"));
    }

    #[test]
    fn stop_session_id_conflicts_with_all() {
        use clap::Parser;
        // Passing both used to parse fine and silently stop every session,
        // ignoring the id. It must be a parse error, like `bsk close`.
        assert!(
            crate::cli::Cli::try_parse_from(["bsk", "session", "stop", "abc123", "--all"]).is_err()
        );
        assert!(crate::cli::Cli::try_parse_from(["bsk", "session", "stop", "abc123"]).is_ok());
        assert!(crate::cli::Cli::try_parse_from(["bsk", "session", "stop", "--all"]).is_ok());
    }

    #[test]
    fn incognito_flag_is_opt_in() {
        use clap::Parser;
        for (flags, expected) in [
            (vec!["bsk", "session", "start"], false),
            (vec!["bsk", "session", "start", "--incognito"], true),
        ] {
            let cli = crate::cli::Cli::try_parse_from(flags).unwrap();
            let crate::cli::Command::Session(SessionCmd {
                sub: SessionSub::Start(args),
            }) = cli.command
            else {
                panic!("expected session start")
            };
            assert_eq!(args.incognito, expected);
        }
    }

    #[test]
    fn start_params_send_task_name_without_policy_overrides() {
        for task_name in [None, Some("Check settings".to_string())] {
            let params = StartParams {
                controller: None,
                incognito: false,
                request_id: None,
                task_name: task_name.clone(),
                browser_instance_id: None,
                width: None,
                height: None,
                focused: None,
            };
            let expected = task_name.map_or_else(
                || serde_json::json!({}),
                |name| serde_json::json!({"task_name": name}),
            );
            assert_eq!(serde_json::to_value(params).unwrap(), expected);
        }
    }
}

#[cfg(test)]
mod i3_tests {
    use super::*;
    use crate::cli::error::render_human_to_string;
    use bsk_protocol::RpcError;

    /// Review I3 contract: the centralised `summary:` and `hint:` lines
    /// come from `render_error::info_for(MultipleBrowsersOnline)` and
    /// only the structured browsers table is rendered by the
    /// `StartExtras` hook.
    #[test]
    fn multiple_browsers_extras_render_table_between_summary_and_hint() {
        let data = serde_json::json!({
            "browsers": [
                {
                    "instance_id": "alpha",
                    "browser_name": "chrome",
                    "browser_version": "131",
                    "extension_version": "0.1.0-dev.0",
                    "label": "Personal",
                    "session_count": 0_u32,
                    "connected_at_ms": 1_i64,
                    "version_skew": false,
                },
                {
                    "instance_id": "beta",
                    "browser_name": "edge",
                    "browser_version": "130",
                    "extension_version": "0.1.0-dev.0",
                    "label": "",
                    "session_count": 1_u32,
                    "connected_at_ms": 2_i64,
                    "version_skew": false,
                },
            ]
        });
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::MultipleBrowsersOnline,
            message: "more than one browser is online".into(),
            data: Some(data),
        });
        let extras = StartExtras::new(&cli);
        let stderr = render_human_to_string(&cli, Some(&extras));
        // Order assertions: `error:` (centralised summary), then the
        // browsers table (caller extras), then `hint:` (centralised),
        // then `details:` (raw daemon message).
        let summary_idx = stderr
            .find("error:")
            .expect("centralised summary line missing");
        let table_idx = stderr
            .find("connected browsers:")
            .expect("extras section missing");
        let alpha_idx = stderr
            .find("alpha")
            .expect("alpha row must appear in the extras table");
        let hint_idx = stderr.find("hint:").expect("centralised hint missing");
        assert!(
            summary_idx < table_idx && table_idx < alpha_idx && alpha_idx < hint_idx,
            "stderr order must be summary → extras → hint, got:\n{stderr}"
        );
        // The summary text comes from the centralised `render_error`
        // table (now in English), not the daemon's raw message.
        assert!(
            stderr.contains("error: multiple browsers are online"),
            "centralised summary missing: {stderr}"
        );
        // The extras table includes both browsers.
        assert!(stderr.contains("alpha"));
        assert!(stderr.contains("beta"));
        assert!(stderr.contains("INSTANCE"));
        // Centralised hint advertises `--browser <instance_id-or-label>`.
        assert!(stderr.contains("--browser <instance_id-or-label>"));
        // The raw daemon message lives on a `details:` line.
        assert!(stderr.contains("details: more than one browser is online"));
    }

    /// Review I3: ambiguous-label `invalid_params` errors render the
    /// candidate `instance_id` bullet list in the extras section,
    /// while the centralised summary/hint still come from the
    /// `render_error` table.
    #[test]
    fn ambiguous_label_extras_render_instance_ids_between_summary_and_hint() {
        let data = serde_json::json!({
            "label": "Personal",
            "instance_ids": ["alpha", "beta"],
        });
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::InvalidParams,
            message: "label 'Personal' matches 2 connected browsers".into(),
            data: Some(data),
        });
        let extras = StartExtras::new(&cli);
        let stderr = render_human_to_string(&cli, Some(&extras));
        assert!(stderr.contains("error: invalid command parameters"));
        assert!(
            stderr.contains("label \"Personal\" matches multiple online browsers:"),
            "extras must list candidate matches"
        );
        assert!(stderr.contains("- alpha"));
        assert!(stderr.contains("- beta"));
        assert!(stderr.contains("hint: check your command arguments"));
    }

    /// Errors that don't carry structured data still flow through the
    /// centralised renderer; the extras hook just emits nothing.
    #[test]
    fn extras_emit_nothing_for_codes_without_structured_data() {
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::NotFound,
            message: "requested browser is not connected".into(),
            data: None,
        });
        let extras = StartExtras::new(&cli);
        let stderr = render_human_to_string(&cli, Some(&extras));
        assert!(stderr.contains("error: requested resource does not exist"));
        assert!(!stderr.contains("connected browsers:"));
        assert!(!stderr.contains("matches multiple online browsers"));
        assert!(stderr.contains("hint:"));
        assert!(stderr.contains("details: requested browser is not connected"));
    }

    /// A selector that matches nothing renders the connected-browser
    /// table, so the user (or agent) can pick a real instance id or
    /// label in one round trip instead of cycling through every
    /// connected browser until one starts.
    #[test]
    fn selector_miss_extras_render_candidate_table() {
        let data = serde_json::json!({
            "browsers": [
                {
                    "instance_id": "alpha",
                    "browser_name": "chrome",
                    "browser_version": "131",
                    "extension_version": "0.1.0-dev.0",
                    "label": "Personal",
                    "session_count": 0_u32,
                    "connected_at_ms": 1_i64,
                    "version_skew": false,
                },
                {
                    "instance_id": "beta",
                    "browser_name": "edge",
                    "browser_version": "130",
                    "extension_version": "0.1.0-dev.0",
                    "label": "",
                    "session_count": 1_u32,
                    "connected_at_ms": 2_i64,
                    "version_skew": false,
                },
            ]
        });
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::NotFound,
            message: "requested browser is not connected".into(),
            data: Some(data),
        });
        let extras = StartExtras::new(&cli);
        let stderr = render_human_to_string(&cli, Some(&extras));
        assert!(stderr.contains("error: requested resource does not exist"));
        assert!(
            stderr.contains("no online browser matches the requested selector"),
            "extras must explain the miss: {stderr}"
        );
        assert!(stderr.contains("INSTANCE"));
        assert!(stderr.contains("alpha"));
        assert!(stderr.contains("beta"));
        assert!(stderr.contains("Personal"));
        // The table must not read as "pick another instance": it cannot
        // distinguish a mistyped selector from an offline browser.
        assert!(
            stderr.contains("cannot tell a mistyped selector from an offline browser"),
            "extras must state what the list cannot tell: {stderr}"
        );
        // Ordering contract unchanged: summary → extras → hint.
        let summary_idx = stderr.find("error:").expect("summary line missing");
        let table_idx = stderr
            .find("connected browsers:")
            .expect("candidate table missing");
        let caveat_idx = stderr
            .find("cannot tell a mistyped selector")
            .expect("scope caveat missing");
        let hint_idx = stderr.find("hint:").expect("hint line missing");
        assert!(
            summary_idx < table_idx && table_idx < caveat_idx && caveat_idx < hint_idx,
            "stderr order must be summary → table → caveat → hint, got:\n{stderr}"
        );
        assert!(stderr.contains("details: requested browser is not connected"));
    }

    /// An empty candidate list (miss against an empty registry) renders
    /// no extras, so the change is additive for existing output.
    #[test]
    fn selector_miss_with_empty_candidates_renders_no_extras() {
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::NotFound,
            message: "requested browser is not connected".into(),
            data: Some(serde_json::json!({ "browsers": [] })),
        });
        let extras = StartExtras::new(&cli);
        let stderr = render_human_to_string(&cli, Some(&extras));
        assert!(!stderr.contains("connected browsers:"));
        assert!(stderr.contains("details: requested browser is not connected"));
    }
}
