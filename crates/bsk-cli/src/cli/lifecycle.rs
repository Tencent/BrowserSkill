//! Zero-ceremony lifecycle primitives (`RM-02`): `bsk open`, `bsk sync`, `bsk close`.
//!
//! Outputs byte-deterministic state headers (free of elapsed millisecond jitter)
//! to maximize LLM prompt prefix cache hit rates across turns.

use std::fmt::Write as _;
use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::Context;
use bsk_protocol::system::{BrowserListResult, SessionListResult};
use bsk_protocol::tools::{
    ControlPolicy, CooperateAction, CooperateParams, NavigateParams, NavigateResult,
    SnapshotParams, SnapshotResult,
};
use bsk_protocol::{ErrorCode, Method, RpcError};
use clap::Args;
use serde_json::{Value, json};

use super::cooperate::{self, Policy};
use super::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use super::error::{CliError, Format};
use super::navigate::CliWaitUntil;
use super::session::{StartReply, StopReply, handle_start_error, window_size};
use super::{TOOL_IPC_TIMEOUT, business_rpc};
use crate::ipc_client::{IpcRequestMeta, IpcResponseMeta, ScopeResultMeta};

#[derive(Debug, Clone, Default)]
pub(crate) struct SyncedState {
    pub reply: Value,
    pub scope_meta: Option<ScopeResultMeta>,
    pub carried_activity: bool,
}

const SESSION_START_TIMEOUT: Duration = Duration::from_secs(75);
const SESSION_STOP_TIMEOUT: Duration = Duration::from_secs(55);
const DEFAULT_WAIT_BUDGET_MS: u32 = 5_000;
const DEFAULT_NAV_TIMEOUT_MS: u32 = 30_000;
const WAIT_POLL_INTERVAL: Duration = Duration::from_millis(150);

#[derive(Debug, Clone, Args)]
pub struct OpenArgs {
    #[command(flatten)]
    pub output: super::PageOutput,

    /// Destination URL to open.
    pub url: String,

    /// Target browser instance ID or user label.
    #[arg(long)]
    pub browser: Option<String>,

    /// Explicit caller scope name for multi-agent isolation.
    #[arg(long)]
    pub scope: Option<String>,

    /// Explicit live session ID to reuse instead of caller scope resolution.
    #[arg(long)]
    pub session: Option<String>,

    /// Open the Agent Window in an incognito profile.
    #[arg(long)]
    pub incognito: bool,

    /// Bring a newly created Agent Window to the foreground.
    #[arg(long)]
    pub focus: bool,

    /// Keep a newly created Agent Window in the background (default).
    #[arg(long = "no-focus", conflicts_with = "focus")]
    pub no_focus: bool,

    /// Agent Window outer width in CSS pixels (100..=7680). Requires `--height`.
    #[arg(long, value_parser = window_size)]
    pub width: Option<u32>,

    /// Agent Window outer height in CSS pixels (100..=7680). Requires `--width`.
    #[arg(long, value_parser = window_size)]
    pub height: Option<u32>,

    /// Wait until the rendered VOM contains this substring, ignoring `@vom`/`@view`/`@layers`/`Lx` framing lines unless queried directly (bounded polling).
    #[arg(long = "wait-for")]
    pub wait_for: Option<String>,

    /// Wait until the rendered VOM no longer contains this substring, ignoring `@vom`/`@view`/`@layers`/`Lx` framing lines unless queried directly (bounded polling).
    #[arg(long = "wait-not")]
    pub wait_not: Option<String>,

    /// Lifecycle phase to wait for during navigation. Defaults to `load`.
    #[arg(long = "wait-until", value_enum, default_value_t = CliWaitUntil::Load)]
    pub wait_until: CliWaitUntil,

    /// Bounded readiness / navigation timeout in milliseconds (default 5000ms for wait checks).
    #[arg(long = "timeout-ms", value_parser = clap::value_parser!(u32).range(1..=120_000))]
    pub timeout_ms: Option<u32>,

    /// Token budget for capture (0 = unbounded). Human output remains bounded.
    #[arg(long = "max-tokens")]
    pub max_tokens: Option<u32>,
}

#[derive(Debug, Clone, Args)]
pub struct SyncArgs {
    #[command(flatten)]
    pub output: super::PageOutput,

    /// Explicit session ID (omit to resolve via caller scope).
    #[arg(long)]
    pub session: Option<String>,

    /// Explicit caller scope name for multi-agent isolation.
    #[arg(long)]
    pub scope: Option<String>,

    /// Target tab ID (defaults to the session's active/default tab).
    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    /// Cooperation control policy (`auto`, `target`, or `strict`).
    #[arg(long, value_enum, default_value_t = Policy::Auto)]
    pub policy: Policy,

    /// Wait until the rendered VOM contains this substring, ignoring `@vom`/`@view`/`@layers`/`Lx` framing lines unless queried directly (bounded polling).
    #[arg(long = "wait-for")]
    pub wait_for: Option<String>,

    /// Wait until the rendered VOM no longer contains this substring, ignoring `@vom`/`@view`/`@layers`/`Lx` framing lines unless queried directly (bounded polling).
    #[arg(long = "wait-not")]
    pub wait_not: Option<String>,

    /// Bounded wait timeout in milliseconds (default 5000ms for `--wait-for` / `--wait-not`).
    #[arg(long = "timeout-ms", value_parser = clap::value_parser!(u32).range(1..=120_000))]
    pub timeout_ms: Option<u32>,

    /// Token budget for capture (0 = unbounded). Human output remains bounded.
    #[arg(long = "max-tokens")]
    pub max_tokens: Option<u32>,

    /// Read a live 1-based VOM window (up to 8 KiB). Use --find if the page changed.
    #[arg(long, conflicts_with_all = ["find", "match_text"], value_parser = clap::value_parser!(u32).range(1..))]
    pub start_line: Option<u32>,

    /// Number of lines to request with --start-line (default 100).
    #[arg(long, requires = "start_line", value_parser = clap::value_parser!(u32).range(1..=2000))]
    pub line_count: Option<u32>,

    /// Save the unfiltered observation before display limits to a new local JSON file for bsk view.
    #[arg(long, value_name = "FILE")]
    pub save_full: Option<std::path::PathBuf>,

    /// Return only VOM lines matching this case-insensitive literal, with ancestors and nearby context (repeatable).
    #[arg(
        long = "find",
        value_name = "TEXT",
        value_parser = nonempty_single_line,
        conflicts_with = "match_text"
    )]
    pub find: Vec<String>,

    /// Fold stateless numbered fallback buttons outside literal-match windows (repeatable).
    #[arg(long = "match-text", value_parser = nonempty_single_line)]
    pub match_text: Vec<String>,

    /// Context lines to keep around each `--find` (default 4) or `--match-text` (default 12) match.
    #[arg(long = "context-lines", value_parser = clap::value_parser!(u32).range(0..=200))]
    pub context_lines: Option<u32>,
}

#[derive(Debug, Clone, Args)]
pub struct CloseArgs {
    /// Optional positional session ID to close.
    #[arg(value_name = "SESSION_ID", conflicts_with_all = ["session", "all"])]
    pub session_id: Option<String>,

    /// Optional explicit session ID flag.
    #[arg(long, conflicts_with_all = ["session_id", "all"])]
    pub session: Option<String>,

    /// Explicit caller scope name whose bound session should be closed.
    #[arg(long, conflicts_with = "all")]
    pub scope: Option<String>,

    /// Close every active session across the daemon.
    #[arg(long)]
    pub all: bool,
}

fn nonempty_single_line(value: &str) -> Result<String, String> {
    if value.trim().is_empty() || value.contains(['\r', '\n']) {
        return Err("match text must be a nonempty single-line literal".into());
    }
    Ok(value.to_owned())
}

fn open_navigate_params(
    session_id: String,
    args: &OpenArgs,
    nav_timeout_ms: u32,
) -> NavigateParams {
    NavigateParams {
        session_id,
        url: args.url.clone(),
        tab_id: None,
        wait_until: Some(args.wait_until.into()),
        timeout_ms: Some(nav_timeout_ms),
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
    }
}

pub fn dispatch_open(
    args: OpenArgs,
    ctx: &business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    if args.url.trim().is_empty() {
        return Err(CliError::invalid_params(anyhow::anyhow!(
            "open requires a non-empty URL"
        )));
    }
    if args.width.is_some() != args.height.is_some() {
        return Err(CliError::invalid_params(anyhow::anyhow!(
            "--width and --height must be given together"
        )));
    }
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let aux_ctx = op_ctx.without_action_metadata();

    let info = ensure_daemon().context("ensure daemon is running")?;
    let session_id = resolve_or_start_open_session(&info.sock_path, &aux_ctx, &args, format)?;

    let nav_timeout_ms = args.timeout_ms.unwrap_or(DEFAULT_NAV_TIMEOUT_MS);
    let nav_reply: NavigateResult = op_ctx.call(
        info.sock_path.clone(),
        "open-nav",
        Method::ToolNavigate,
        Some(open_navigate_params(
            session_id.clone(),
            &args,
            nav_timeout_ms,
        )),
        business_rpc::ipc_timeout(nav_timeout_ms),
    )?;
    if nav_reply.reached == "timeout" {
        let target_url = nav_reply
            .final_url
            .as_deref()
            .unwrap_or(nav_reply.url.as_str());
        return Err(CliError::from_rpc(
            super::orchestration::open_navigation_timeout_error(
                &session_id,
                Some(nav_reply.tab_id),
                target_url,
                nav_reply.error_text.as_deref(),
                nav_timeout_ms,
            ),
        ));
    }

    let unbounded = args.max_tokens == Some(0);
    let full = args.output.full || unbounded;
    let compact = args.output.is_compact() && !unbounded;
    let effective_max_tokens = super::effective_max_tokens(args.max_tokens);
    let wait_budget = args.timeout_ms.unwrap_or(DEFAULT_WAIT_BUDGET_MS);
    let reply = settled_sync_with_conditions(
        &info,
        &aux_ctx,
        Some(session_id.as_str()),
        Some(nav_reply.tab_id),
        ControlPolicy::Auto,
        effective_max_tokens,
        args.wait_for.as_deref(),
        args.wait_not.as_deref(),
        wait_budget,
        "committed",
        full,
        SyncIpcOptions {
            compact_vom: compact && args.wait_for.is_none() && args.wait_not.is_none(),
            publish_baseline: args.wait_for.is_none() && args.wait_not.is_none(),
        },
    )?;

    render_state_receipt(
        reply,
        Some(session_id.as_str()),
        Some(nav_reply.tab_id),
        nav_reply
            .final_url
            .as_deref()
            .or(Some(nav_reply.url.as_str())),
        None,
        ReceiptOptions {
            compact,
            full,
            has_wait_conditions: args.wait_for.is_some() || args.wait_not.is_some(),
            explicit_budget: args.max_tokens.is_some(),
            ..Default::default()
        },
        format,
    )
}

pub fn dispatch_sync(
    args: SyncArgs,
    ctx: &business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let has_wait_conditions = args.wait_for.is_some() || args.wait_not.is_some();
    if let Some(ms) = args.timeout_ms {
        super::orchestration::validate_sync_timeout_ms(u64::from(ms), has_wait_conditions, false)
            .map_err(|msg| CliError::invalid_params(anyhow::anyhow!(msg)))?;
    }
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    op_ctx.prepare_params(&Method::ToolCooperate, Some(json!({})))?;
    let aux_ctx = op_ctx.without_action_metadata();
    let control_policy = ControlPolicy::from(args.policy);

    let unbounded = args.max_tokens == Some(0);
    let full = args.output.full || unbounded;
    let compact = args.output.is_compact() && !unbounded;
    let saved = args
        .save_full
        .as_deref()
        .map(|path| {
            cooperate::saved_reply::SavedReply::prepare(path)
                .map(|pending| (pending, path))
                .map_err(|err| {
                    CliError::file_validation(
                        err,
                        "use a new --save-full path in a writable directory",
                    )
                })
        })
        .transpose()?;
    let has_find = !args.find.is_empty();
    let filtered = has_find || !args.match_text.is_empty() || args.start_line.is_some();
    let effective_max_tokens = super::effective_max_tokens(args.max_tokens);
    let info = ensure_daemon().context("ensure daemon is running")?;
    let wait_budget = args.timeout_ms.unwrap_or(DEFAULT_WAIT_BUDGET_MS);
    let context_lines = args.context_lines.unwrap_or(if has_find { 4 } else { 12 });
    let reply = settled_sync_with_conditions(
        &info,
        &aux_ctx,
        args.session.as_deref(),
        args.tab_id,
        control_policy,
        effective_max_tokens,
        args.wait_for.as_deref(),
        args.wait_not.as_deref(),
        wait_budget,
        "none",
        full || has_find || args.start_line.is_some() || saved.is_some(),
        SyncIpcOptions {
            compact_vom: compact && !has_wait_conditions && !filtered && saved.is_none(),
            publish_baseline: !has_wait_conditions && !filtered,
        },
    )?;

    render_state_receipt(
        reply,
        args.session.as_deref(),
        args.tab_id,
        None,
        None,
        ReceiptOptions {
            sync: true,
            compact,
            full,
            has_wait_conditions,
            explicit_budget: args.max_tokens.is_some(),
            window: args
                .start_line
                .map(|first| (first, args.line_count.unwrap_or(100))),
            saved,
            find: &args.find,
            match_text: &args.match_text,
            context_lines,
        },
        format,
    )
}

pub fn dispatch_close(
    args: CloseArgs,
    ctx: &business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;

    let explicit_sid = args
        .session_id
        .or(args.session)
        .filter(|s| !s.trim().is_empty());

    let mut payload = json!({
        "all": args.all,
    });
    if let Some(ref sid) = explicit_sid {
        payload["session_id"] = Value::String(sid.clone());
    }
    let stop_meta = if explicit_sid.is_none() && !args.all {
        IpcRequestMeta {
            caller_scope: Some(op_ctx.resolved_caller_scope()),
            ..Default::default()
        }
    } else {
        IpcRequestMeta::default()
    };

    let (reply, _): (StopReply, _) = op_ctx.call_envelope(
        info.sock_path,
        "close",
        Method::SessionStop,
        Some(payload),
        stop_meta,
        SESSION_STOP_TIMEOUT,
    )?;

    if let Some(first_fail) = reply.failed.first() {
        return Err(CliError::from_rpc(RpcError {
            code: first_fail.code,
            message: first_fail.message.clone(),
            data: Some(json!({
                "session_id": first_fail.session_id,
                "return_failures": reply.return_failures,
            })),
        }));
    }

    match format {
        Format::Json => {
            let out = if args.all {
                json!({
                    "closed": true,
                    "all": true,
                    "stopped": reply.stopped,
                    "returned_tab_ids": reply.returned_tab_ids,
                })
            } else {
                let sid = reply
                    .stopped
                    .first()
                    .cloned()
                    .or(explicit_sid)
                    .unwrap_or_default();
                json!({
                    "closed": true,
                    "session_id": sid,
                    "stopped": reply.stopped,
                    "returned_tab_ids": reply.returned_tab_ids,
                })
            };
            println!(
                "{}",
                serde_json::to_string_pretty(&out).map_err(|e| CliError::Local(e.into()))?
            );
        }
        Format::Human => {
            if args.all {
                if reply.stopped.len() == 1 {
                    println!("[closed session={}]", reply.stopped[0]);
                } else if reply.stopped.is_empty() {
                    println!("[closed session=none]");
                } else {
                    println!("[closed sessions={}]", reply.stopped.join(","));
                }
            } else {
                let sid = reply
                    .stopped
                    .first()
                    .cloned()
                    .or(explicit_sid)
                    .unwrap_or_default();
                println!("[closed session={sid}]");
            }
        }
    }
    Ok(())
}

fn resolve_or_start_open_session(
    sock: &Path,
    ctx: &business_rpc::ClientContext,
    args: &OpenArgs,
    format: Format,
) -> Result<String, CliError> {
    if let Some(ref explicit_sid) = args.session {
        if args.browser.is_some() {
            verify_explicit_session_browser(
                sock,
                ctx,
                explicit_sid,
                args.browser.as_deref().unwrap(),
            )?;
        }
        return Ok(explicit_sid.clone());
    }

    let mut start_payload = json!({
        "incognito": args.incognito,
        "focused": args.focus,
    });
    if let Some(ref browser) = args.browser {
        start_payload["browser_instance_id"] = Value::String(browser.clone());
    }
    if let (Some(w), Some(h)) = (args.width, args.height) {
        start_payload["width"] = w.into();
        start_payload["height"] = h.into();
    }
    let start_meta = IpcRequestMeta {
        caller_scope: Some(ctx.resolved_caller_scope()),
        bind_scope: true,
        reuse_or_start_scope: true,
        explicit_incognito: args.incognito,
        ..Default::default()
    };

    match ctx.call_envelope::<Value, StartReply>(
        sock.to_path_buf(),
        "open-start",
        Method::SessionStart,
        Some(start_payload),
        start_meta,
        SESSION_START_TIMEOUT,
    ) {
        Ok((reply, _)) => Ok(reply.session_id),
        Err(err) => Err(handle_start_error(err, format)),
    }
}

fn verify_explicit_session_browser(
    sock: &Path,
    ctx: &business_rpc::ClientContext,
    session_id: &str,
    requested_browser: &str,
) -> Result<(), CliError> {
    let list: SessionListResult = ctx.call(
        sock.to_path_buf(),
        "open-sessions",
        Method::SessionList,
        Some(json!({})),
        TOOL_IPC_TIMEOUT,
    )?;
    let bound_browser =
        super::orchestration::find_session_bound_browser(&list.sessions, session_id)
            .map_err(CliError::from_rpc)?;
    if bound_browser == requested_browser {
        return Ok(());
    }
    let browsers: BrowserListResult = ctx.call(
        sock.to_path_buf(),
        "open-browsers",
        Method::BrowserList,
        Some(json!({})),
        TOOL_IPC_TIMEOUT,
    )?;
    super::orchestration::check_explicit_session_browser_conflict(
        session_id,
        bound_browser,
        requested_browser,
        &browsers.browsers,
    )
    .map_err(CliError::from_rpc)
}

#[derive(Debug, Clone, Copy)]
struct SyncIpcOptions {
    compact_vom: bool,
    publish_baseline: bool,
}

#[allow(clippy::too_many_arguments)]
fn settled_sync_with_conditions(
    daemon: &crate::daemon::info::DaemonInfo,
    ctx: &business_rpc::ClientContext,
    explicit_session: Option<&str>,
    tab_id: Option<i64>,
    control_policy: ControlPolicy,
    max_tokens: Option<u32>,
    wait_for: Option<&str>,
    wait_not: Option<&str>,
    wait_budget_ms: u32,
    prior_effect_state: &'static str,
    require_vom: bool,
    ipc_opts: SyncIpcOptions,
) -> Result<SyncedState, CliError> {
    settled_sync_with_output(
        explicit_session,
        tab_id,
        control_policy,
        max_tokens,
        wait_for,
        wait_not,
        wait_budget_ms,
        prior_effect_state,
        require_vom,
        |prefix, method, req_val, mut meta| {
            meta.compact_vom = ipc_opts.compact_vom && meta.return_scope_meta;
            meta.publish_baseline = ipc_opts.publish_baseline && meta.return_scope_meta;
            let ipc_timeout = super::cooperate::cooperate_rpc_ipc_timeout(&method, &req_val);
            ctx.call_envelope(
                daemon.sock_path.clone(),
                prefix,
                method,
                Some(req_val),
                meta.for_daemon(daemon),
                ipc_timeout,
            )
        },
        std::thread::sleep,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn settled_sync_with_conditions_using(
    explicit_session: Option<&str>,
    tab_id: Option<i64>,
    control_policy: ControlPolicy,
    max_tokens: Option<u32>,
    wait_for: Option<&str>,
    wait_not: Option<&str>,
    wait_budget_ms: u32,
    prior_effect_state: &'static str,
    call_rpc: impl FnMut(
        &'static str,
        Method,
        Value,
        IpcRequestMeta,
    ) -> Result<(Value, IpcResponseMeta), CliError>,
    pause: impl FnMut(Duration),
) -> Result<SyncedState, CliError> {
    settled_sync_with_output(
        explicit_session,
        tab_id,
        control_policy,
        max_tokens,
        wait_for,
        wait_not,
        wait_budget_ms,
        prior_effect_state,
        false,
        call_rpc,
        pause,
    )
}

#[allow(clippy::too_many_arguments)]
fn settled_sync_with_output(
    explicit_session: Option<&str>,
    tab_id: Option<i64>,
    control_policy: ControlPolicy,
    max_tokens: Option<u32>,
    wait_for: Option<&str>,
    wait_not: Option<&str>,
    wait_budget_ms: u32,
    prior_effect_state: &'static str,
    require_vom: bool,
    mut call_rpc: impl FnMut(
        &'static str,
        Method,
        Value,
        IpcRequestMeta,
    ) -> Result<(Value, IpcResponseMeta), CliError>,
    mut pause: impl FnMut(Duration),
) -> Result<SyncedState, CliError> {
    let start = Instant::now();
    let deadline = Duration::from_millis(u64::from(wait_budget_ms));
    // Every sync advances the extension's baseline, so changes, activity and
    // missing history reported by a frame this wait does not return would be lost.
    let mut carried = CarriedObservation::default();
    let mut last_snapshot_error: Option<String> = None;

    loop {
        let sync_budget = deadline.saturating_sub(start.elapsed());
        let mut state = run_settled_cooperate_sync(
            explicit_session.unwrap_or_default(),
            tab_id,
            explicit_session,
            tab_id,
            control_policy,
            max_tokens,
            sync_budget,
            prior_effect_state,
            &mut call_rpc,
        )?;

        // A field-only delta may invalidate the daemon cache. For --full, recover
        // through the same pinned snapshot + sync as a wait, never with stale refs.
        if wait_for.is_none()
            && wait_not.is_none()
            && (!require_vom || authoritative_full_vom(&state).is_some())
        {
            if let Some(obj) = state.reply.as_object_mut() {
                obj.remove("settle");
            }
            return Ok(state);
        }

        // Slim `delta` and uncached `unchanged` frames carry no full VOM, and a
        // `max_tokens` budget can cut text off. A substring check against
        // `[change ...]` lines, empty text or a truncated page would pass
        // `--wait-not` while the text is still visible, or time out `--wait-for`
        // when it is in the static page. Read the full page with `tool.snapshot`
        // instead. That replaces the session refs, so a matching wait syncs again
        // for a current context; otherwise the next poll's sync is a baseline.
        let mut refs_replaced = false;
        let mut evaluation = authoritative_full_vom(&state)
            .map(|(text, truncated)| WaitEvaluation::new(text, truncated, wait_for, wait_not));
        if evaluation.is_none() {
            match read_snapshot(&state, explicit_session, tab_id, max_tokens, &mut call_rpc) {
                Ok((text, truncated)) => {
                    refs_replaced = true;
                    evaluation = Some(WaitEvaluation::new(&text, truncated, wait_for, wait_not));
                }
                Err(error) => last_snapshot_error = Some(error.to_string()),
            }
        }
        // A truncated prefix cannot prove absence below the cutoff: neither that
        // `--wait-not` is gone from the page, nor that `--wait-for` is missing
        // below `--max-tokens`. Re-read the unbounded full page once.
        if let Some(found) = evaluation.as_mut()
            && found.truncated
            && ((!found.for_ok && wait_for.is_some()) || (found.met() && wait_not.is_some()))
        {
            match read_snapshot(&state, explicit_session, tab_id, None, &mut call_rpc) {
                Ok((text, truncated)) => {
                    refs_replaced = true;
                    *found = WaitEvaluation::new(&text, truncated, wait_for, wait_not);
                }
                Err(error) => {
                    if wait_not.is_some() {
                        found.not_ok = false;
                    }
                    last_snapshot_error = Some(error.to_string());
                }
            }
        }
        let (for_ok, not_ok) = evaluation
            .as_ref()
            .map_or((false, false), |found| (found.for_ok, found.not_ok));

        if for_ok && not_ok {
            if refs_replaced {
                // The snapshot replaced the refs this frame's context names;
                // synchronize the session and tab it read.
                let (session_id, target_tab) = frame_target(&state, explicit_session, tab_id);
                let resync_budget = deadline.saturating_sub(start.elapsed());
                let resynced = run_settled_cooperate_sync(
                    &session_id,
                    target_tab,
                    explicit_session,
                    tab_id,
                    control_policy,
                    max_tokens,
                    resync_budget,
                    prior_effect_state,
                    &mut call_rpc,
                )?;
                carried.absorb(&state.reply);
                state = resynced;
                if authoritative_full_vom(&state).is_none()
                    && (require_vom || start.elapsed() < deadline)
                {
                    // Another caller synchronized in between; poll again rather
                    // than return a frame without the page it was checked against.
                    carried.absorb(&state.reply);
                    if start.elapsed() >= deadline {
                        return Err(CliError::from_rpc(RpcError {
                            code: ErrorCode::Timeout,
                            message: "could not obtain the current observation".into(),
                            data: Some(json!({"effect_state":prior_effect_state})),
                        }));
                    }
                    pause(WAIT_POLL_INTERVAL.min(deadline.saturating_sub(start.elapsed())));
                    continue;
                }
            }
            carried.apply(&mut state);
            if let Some(obj) = state.reply.as_object_mut() {
                obj.remove("settle");
            }
            return Ok(state);
        }

        let elapsed = start.elapsed();
        if elapsed >= deadline {
            let mut unmet = Vec::new();
            if require_vom && evaluation.is_none() {
                unmet.push("current observation".to_owned());
            }
            if !for_ok && let Some(w) = wait_for {
                unmet.push(format!("--wait-for {w:?}"));
            }
            if !not_ok && let Some(w) = wait_not {
                unmet.push(format!("--wait-not {w:?}"));
            }
            let mut data = json!({
                "effect_state": prior_effect_state,
            });
            if let Some(sid) = explicit_session.filter(|s| !s.is_empty()) {
                data["session_id"] = Value::String(sid.to_string());
            }
            if let Some(tid) = tab_id {
                data["tab_id"] = Value::from(tid);
            }
            if let Some(error) = &last_snapshot_error {
                data["last_snapshot_error"] = Value::String(error.clone());
            }
            return Err(CliError::from_rpc(RpcError {
                code: ErrorCode::Timeout,
                message: format!(
                    "timed out after {wait_budget_ms}ms waiting for VOM condition ({})",
                    unmet.join(", ")
                ),
                data: Some(data),
            }));
        }
        carried.absorb(&state.reply);
        pause(WAIT_POLL_INTERVAL.min(deadline - elapsed));
    }
}

/// `--wait-for` / `--wait-not` outcome on one page text.
struct WaitEvaluation {
    for_ok: bool,
    not_ok: bool,
    truncated: bool,
}

impl WaitEvaluation {
    fn new(text: &str, truncated: bool, wait_for: Option<&str>, wait_not: Option<&str>) -> Self {
        use crate::cli::recipe::vom::vom_contains_substring;
        Self {
            for_ok: wait_for.is_none_or(|needle| vom_contains_substring(text, needle)),
            not_ok: wait_not.is_none_or(|needle| !vom_contains_substring(text, needle)),
            truncated,
        }
    }

    fn met(&self) -> bool {
        self.for_ok && self.not_ok
    }
}

/// The session and tab a sync frame describes, falling back to the request.
fn frame_target(
    state: &SyncedState,
    explicit_session: Option<&str>,
    tab_id: Option<i64>,
) -> (String, Option<i64>) {
    let session_id = state
        .scope_meta
        .as_ref()
        .map(|m| m.session_id.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            state
                .reply
                .pointer("/state/session_id")
                .and_then(Value::as_str)
        })
        .or(explicit_session)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
        .to_string();
    let tab_id = state
        .reply
        .get("tab_id")
        .and_then(Value::as_i64)
        .or_else(|| state.scope_meta.as_ref().and_then(|m| m.tab_id))
        .or(tab_id);
    (session_id, tab_id)
}

/// Reads the full page of the frame's session and tab with `tool.snapshot`.
fn read_snapshot(
    state: &SyncedState,
    explicit_session: Option<&str>,
    tab_id: Option<i64>,
    max_tokens: Option<u32>,
    call_rpc: &mut impl FnMut(
        &'static str,
        Method,
        Value,
        IpcRequestMeta,
    ) -> Result<(Value, IpcResponseMeta), CliError>,
) -> Result<(String, bool), CliError> {
    let (session_id, tab_id) = frame_target(state, explicit_session, tab_id);
    let request = serde_json::to_value(SnapshotParams {
        webmcp: None,
        session_id,
        tab_id,
        max_depth: None,
        max_tokens,
        context_id: None,
    })
    .map_err(|e| CliError::Local(e.into()))?;
    let (snapshot_val, _) = call_rpc(
        "sync-snapshot",
        Method::ToolSnapshot,
        request,
        IpcRequestMeta::default(),
    )?;
    let snapshot: SnapshotResult =
        serde_json::from_value(snapshot_val).map_err(|e| CliError::Local(e.into()))?;
    Ok((snapshot.text, snapshot.truncated))
}

/// Changes, activity and history gaps from frames a wait polled but discarded.
#[derive(Default)]
struct CarriedObservation {
    changes: Vec<Value>,
    activity: Vec<Value>,
    history_incomplete: bool,
}

impl CarriedObservation {
    fn absorb(&mut self, reply: &Value) {
        self.history_incomplete |=
            reply.get("history_complete").and_then(Value::as_bool) == Some(false);
        for change in reply
            .get("changes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let key = |c: &Value| {
                (
                    c.get("frame_id").cloned(),
                    c.get("id").or_else(|| c.get("label")).cloned(),
                )
            };
            // A field changed twice keeps its first previous value and its last value.
            match self.changes.iter_mut().find(|old| key(old) == key(change)) {
                Some(old) => {
                    let previous = old.get("previous_value").cloned();
                    *old = change.clone();
                    match previous {
                        Some(previous) => old["previous_value"] = previous,
                        None => {
                            if let Some(obj) = old.as_object_mut() {
                                obj.remove("previous_value");
                            }
                        }
                    }
                }
                None => self.changes.push(change.clone()),
            }
        }
        for event in reply
            .get("activity")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            if !self.activity.contains(event) {
                self.activity.push(event.clone());
            }
        }
    }

    /// Adds what the discarded frames reported to the frame the wait returns.
    fn apply(mut self, state: &mut SyncedState) {
        if !state.reply.is_object()
            || (self.changes.is_empty() && self.activity.is_empty() && !self.history_incomplete)
        {
            return;
        }
        let carried_activity = !self.activity.is_empty();
        self.absorb(&state.reply);
        if !self.changes.is_empty() {
            state.reply["changes"] = Value::Array(self.changes);
        }
        if !self.activity.is_empty() {
            state.reply["activity"] = Value::Array(self.activity);
        }
        if carried_activity {
            state.carried_activity = true;
        }
        if self.history_incomplete {
            state.reply["history_complete"] = Value::Bool(false);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn run_settled_cooperate_sync(
    session_id_param: &str,
    tab_id_param: Option<i64>,
    explicit_session: Option<&str>,
    explicit_tab_id: Option<i64>,
    control_policy: ControlPolicy,
    max_tokens: Option<u32>,
    sync_budget: Duration,
    prior_effect_state: &'static str,
    call_rpc: &mut impl FnMut(
        &'static str,
        Method,
        Value,
        IpcRequestMeta,
    ) -> Result<(Value, IpcResponseMeta), CliError>,
) -> Result<SyncedState, CliError> {
    let mut latest_meta: Option<ScopeResultMeta> = None;
    let reply = cooperate::settle::run_bounded(Some(sync_budget), |action, rem| {
        let rem_ms = rem.map(|d| d.as_nanos().div_ceil(1_000_000) as u64);
        let is_sync = matches!(action, CooperateAction::Sync);
        let is_wait = matches!(action, CooperateAction::Wait);
        let req_val = serde_json::to_value(CooperateParams {
            control_policy: is_sync.then_some(control_policy),
            session_id: session_id_param.to_string(),
            tab_id: tab_id_param,
            action,
            timeout_ms: if is_sync {
                rem_ms.filter(|&ms| ms > 0).map(|ms| ms.min(25_000))
            } else if is_wait {
                Some(rem_ms.unwrap_or(1_000).min(5_000))
            } else {
                None
            },
            max_tokens,
        })
        .map_err(|e| CliError::Local(e.into()))?;
        let meta = IpcRequestMeta {
            return_scope_meta: is_sync,
            ..Default::default()
        };
        let (val, resp_meta) = call_rpc("sync", Method::ToolCooperate, req_val, meta)?;
        if is_sync {
            latest_meta = resp_meta.scope_meta;
        }
        Ok(val)
    })?;
    cooperate::verify_policy(&reply, Some(control_policy))?;
    if reply["settle"]["outcome"] == "not_ready" {
        let mut data = json!({
            "reason": "control_held",
            "effect_state": prior_effect_state,
        });
        if let Some(sid) = explicit_session.filter(|s| !s.is_empty()) {
            data["session_id"] = Value::String(sid.to_string());
        }
        if let Some(tid) = explicit_tab_id {
            data["tab_id"] = Value::from(tid);
        }
        return Err(CliError::from_rpc(RpcError {
            code: ErrorCode::PermissionDenied,
            message:
                "tab control is currently held by the user; wait for hand-back and run 'bsk sync'"
                    .into(),
            data: Some(data),
        }));
    }
    Ok(SyncedState {
        reply,
        scope_meta: latest_meta,
        carried_activity: false,
    })
}

/// The frame's full page text, and whether a `max_tokens` budget cut it: a
/// baseline's observation, or the cached VOM of an exact unchanged frame.
fn authoritative_full_vom(state: &SyncedState) -> Option<(&str, bool)> {
    if let Some(text) = state
        .reply
        .pointer("/observation/text")
        .and_then(Value::as_str)
    {
        let truncated = state
            .reply
            .pointer("/observation/truncated")
            .and_then(Value::as_bool)
            == Some(true);
        return Some((text, truncated));
    }
    let kind = state.reply.get("kind").and_then(Value::as_str);
    let is_patchable_text_delta = kind == Some("delta")
        && state
            .reply
            .pointer("/observation_patch/lines")
            .and_then(Value::as_array)
            .is_some()
        && state
            .reply
            .get("changes")
            .and_then(Value::as_array)
            .is_some_and(|changes| {
                changes
                    .iter()
                    .all(|c| c.get("kind").and_then(Value::as_str) == Some("text"))
            });
    if (kind == Some("unchanged") || is_patchable_text_delta)
        && let Some(meta) = state.scope_meta.as_ref()
        && meta.cache_reusable
    {
        return meta
            .cached_vom
            .as_deref()
            .map(|text| (text, meta.cached_vom_truncated));
    }
    None
}

fn format_delta_change_lines(reply: &Value) -> Vec<String> {
    let Some(changes) = reply.get("changes").and_then(Value::as_array) else {
        return Vec::new();
    };
    changes
        .iter()
        .map(|change| {
            let label = change.get("label").and_then(Value::as_str).unwrap_or("");
            let value = change.get("value").and_then(Value::as_str).unwrap_or("");
            let quoted_label = serde_json::to_string(label).unwrap_or_else(|_| "\"\"".into());
            let quoted_value = serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into());
            let mut parts = Vec::with_capacity(4);
            if let Some(id) = change
                .get("id")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                let quoted_id = serde_json::to_string(id).unwrap_or_else(|_| "\"\"".into());
                parts.push(format!("id={quoted_id}"));
            }
            parts.push(format!("label={quoted_label}"));
            if let Some(prev) = change.get("previous_value").and_then(Value::as_str) {
                let quoted_prev = serde_json::to_string(prev).unwrap_or_else(|_| "\"\"".into());
                parts.push(format!("previous={quoted_prev}"));
            }
            parts.push(format!("value={quoted_value}"));
            format!("[change {}]", parts.join(" "))
        })
        .collect()
}

fn format_activity_lines(reply: &Value) -> Vec<String> {
    let Some(activity) = reply.get("activity").and_then(Value::as_array) else {
        return Vec::new();
    };
    activity
        .iter()
        .map(|event| {
            if let Ok(typed) =
                serde_json::from_value::<bsk_protocol::tools::CooperateActivity>(event.clone())
            {
                let quoted_label =
                    serde_json::to_string(&typed.label).unwrap_or_else(|_| "\"\"".into());
                format!(
                    "[activity type={} label={quoted_label}]",
                    typed.activity_type
                )
            } else {
                let kind = event
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("activity");
                let label = event.get("label").and_then(Value::as_str).unwrap_or("");
                let quoted_label = serde_json::to_string(label).unwrap_or_else(|_| "\"\"".into());
                format!("[activity type={kind} label={quoted_label}]")
            }
        })
        .collect()
}

#[derive(Default)]
struct ReceiptOptions<'a> {
    sync: bool,
    compact: bool,
    full: bool,
    explicit_budget: bool,
    has_wait_conditions: bool,
    window: Option<(u32, u32)>,
    saved: Option<(cooperate::saved_reply::SavedReply, &'a Path)>,
    find: &'a [String],
    match_text: &'a [String],
    context_lines: u32,
}

fn render_state_receipt(
    state: SyncedState,
    fallback_session: Option<&str>,
    fallback_tab_id: Option<i64>,
    fallback_url: Option<&str>,
    fallback_title: Option<&str>,
    options: ReceiptOptions<'_>,
    format: Format,
) -> Result<(), CliError> {
    let rendered = format_state_receipt(
        state,
        fallback_session,
        fallback_tab_id,
        fallback_url,
        fallback_title,
        options,
        format,
    )?;
    print!("{rendered}");
    Ok(())
}

fn format_state_receipt(
    mut state: SyncedState,
    fallback_session: Option<&str>,
    fallback_tab_id: Option<i64>,
    fallback_url: Option<&str>,
    fallback_title: Option<&str>,
    options: ReceiptOptions<'_>,
    format: Format,
) -> Result<String, CliError> {
    let ReceiptOptions {
        sync,
        compact,
        full,
        explicit_budget,
        has_wait_conditions,
        saved,
        window,
        find,
        match_text,
        context_lines,
    } = options;
    let SyncedState {
        ref mut reply,
        ref scope_meta,
        carried_activity,
    } = state;
    let meta = scope_meta.as_ref();

    let kind = reply.get("kind").and_then(Value::as_str).map(str::to_owned);
    let is_delta = kind.as_deref() == Some("delta");
    let unchanged = kind.as_deref() == Some("unchanged");
    let cache_reusable = meta.is_some_and(|m| m.cache_reusable);
    let history_incomplete = reply.get("history_complete").and_then(Value::as_bool) == Some(false);

    // Hydrate `observation.text` (along with `cached_vom_truncated` and
    // `cached_vom_next_cursor`) from `ScopeResultMeta` when `cache_reusable`
    // confirms an exact unchanged or text-delta-patched predecessor (`bsk open`,
    // `bsk sync --json`, `bsk sync --full`, `bsk sync --find`, `bsk sync --match-text`,
    // or `bsk sync --wait-for/--wait-not`). Plain human `bsk sync` on `unchanged`
    // or `delta` stays slim. Paging and saving need the entire source. Unpatched field deltas
    // set `cache_reusable = false` and `cached_vom = None`, so stale VOM is never
    // resurrected.
    let reuse = compact
        && sync
        && !has_wait_conditions
        && match_text.is_empty()
        && find.is_empty()
        && window.is_none()
        && saved.is_none()
        && !carried_activity;
    let omit = reuse && super::orchestration::can_omit_cached_vom(reply, meta);
    let patch = reuse
        && matches!(format, Format::Json)
        && super::orchestration::can_return_text_patch(reply, meta);
    let must_hydrate_cached = meta.is_some_and(|m| {
        m.cached_vom_unseen
            || (compact
                && unchanged
                && (m.cached_vom_truncated || m.cached_vom_next_cursor.is_some()))
    });
    let hydrated_from_cache = !omit
        && !patch
        && (!sync
            || full
            || saved.is_some()
            || window.is_some()
            || must_hydrate_cached
            || has_wait_conditions
            || !find.is_empty()
            || !match_text.is_empty()
            || matches!(format, Format::Json))
        && cache_reusable
        && super::orchestration::hydrate_cached_observation(reply, meta);

    // Save the hydrated observation before any display projection. Only explicit
    // saves touch disk, and publication never overwrites an existing file.
    let saved_path = saved.as_ref().map(|(_, path)| *path);
    if let Some((pending, _)) = saved {
        let session = meta
            .map(|m| m.session_id.as_str())
            .filter(|id| !id.is_empty())
            .or(fallback_session)
            .unwrap_or_default();
        if reply
            .pointer("/observation/text")
            .and_then(Value::as_str)
            .is_none()
        {
            return Err(CliError::Local(anyhow::anyhow!(
                "no observation available to save"
            )));
        }
        super::observation_view::attach(reply, session, None);
        if hydrated_from_cache {
            reply["observation_origin"]["kind"] = if is_delta { "merged" } else { "reused" }.into();
        }
        pending
            .finish(reply)
            .context("save unfiltered sync observation")?;
    }

    if let Some((first, count)) = window {
        cooperate::line_view::window(reply, first, count);
    } else if !find.is_empty() {
        cooperate::presentation::find(
            reply,
            find,
            context_lines as usize,
            !full || matches!(format, Format::Human),
        );
    } else if !match_text.is_empty() {
        let limit = match format {
            Format::Human => cooperate::line_view::PAGE_BYTES,
            Format::Json => usize::MAX,
        };
        cooperate::presentation::filter_with_limit(
            reply,
            match_text,
            context_lines as usize,
            limit,
        );
    }

    let session_id = meta
        .map(|m| m.session_id.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| reply.pointer("/state/session_id").and_then(Value::as_str))
        .or(fallback_session)
        .unwrap_or("");

    let tab_id = reply
        .get("tab_id")
        .and_then(Value::as_i64)
        .or_else(|| meta.and_then(|m| m.tab_id))
        .or(fallback_tab_id)
        .unwrap_or(0);

    let context_id = reply
        .get("context_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    let short_ctx = meta
        .and_then(|m| m.short_ctx.as_deref())
        .filter(|s| !s.is_empty())
        .unwrap_or(context_id);

    let observation_id = reply.get("observation_id").and_then(Value::as_str);
    let short_obs = meta
        .and_then(|m| m.short_obs.as_deref())
        .filter(|s| !s.is_empty());

    let url = reply
        .pointer("/observation/url")
        .and_then(Value::as_str)
        .or_else(|| reply.pointer("/state/url").and_then(Value::as_str))
        .or_else(|| meta.and_then(|m| m.cached_url.as_deref()))
        .or(fallback_url)
        .unwrap_or("");

    let title = reply
        .pointer("/observation/title")
        .and_then(Value::as_str)
        .or_else(|| reply.pointer("/state/title").and_then(Value::as_str))
        .or_else(|| meta.and_then(|m| m.cached_title.as_deref()))
        .or(fallback_title)
        .unwrap_or("");

    let vom = reply
        .pointer("/observation/text")
        .and_then(Value::as_str)
        .unwrap_or("");
    let obs_truncated = reply
        .pointer("/observation/truncated")
        .and_then(Value::as_bool)
        .or_else(|| {
            (matches!(format, Format::Human) && unchanged && cache_reusable)
                .then(|| meta.filter(|m| m.cached_vom_truncated).map(|_| true))
                .flatten()
        });
    let obs_capture_truncated = reply
        .pointer("/observation/capture_truncated")
        .and_then(Value::as_bool);
    let obs_next_cursor = reply
        .pointer("/observation/next_cursor")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            (matches!(format, Format::Human) && unchanged && cache_reusable)
                .then(|| meta.and_then(|m| m.cached_vom_next_cursor.as_deref()))
                .flatten()
                .filter(|s| !s.is_empty())
        });

    match format {
        Format::Json => {
            let mut out = json!({
                "session_id": session_id,
                "tab_id": tab_id,
                "ctx": short_ctx,
                "context_id": context_id,
                "observation_id": observation_id,
                "url": url,
                "title": title,
            });
            if let Some(path) = saved_path {
                out["full_output_path"] = json!(path);
            }
            if !compact {
                out["vom"] = Value::String(vom.to_owned());
            }
            if omit || patch {
                if patch {
                    out["observation_patch"] = reply["observation_patch"].clone();
                } else {
                    out["vom_omitted"] = Value::Bool(true);
                }
                out["previous_context_id"] = reply["previous_context_id"].clone();
                if let Some(id) = reply.get("previous_observation_id") {
                    out["previous_observation_id"] = id.clone();
                }
            }
            if let Some(obs) = short_obs {
                out["obs"] = Value::String(obs.to_string());
            }
            if let Some(truncated) = obs_truncated {
                out["truncated"] = Value::Bool(truncated);
            }
            if let Some(capture_truncated) = obs_capture_truncated {
                out["capture_truncated"] = Value::Bool(capture_truncated);
            }
            if let Some(cursor) = obs_next_cursor {
                out["next_cursor"] = Value::String(cursor.to_string());
            }
            if let Some(presentation) = reply.get("presentation") {
                out["presentation"] = presentation.clone();
            }
            if reply.pointer("/observation/text").is_some() {
                out["observation"] = reply["observation"].clone();
                crate::cli::observation_view::attach(&mut out, session_id, None);
                if hydrated_from_cache {
                    out["observation_origin"]["kind"] =
                        Value::String(if is_delta { "merged" } else { "reused" }.into());
                }
            }
            if sync || unchanged {
                out["unchanged"] = Value::Bool(unchanged);
            }
            if is_delta {
                out["kind"] = Value::String("delta".into());
            }
            if let Some(changes) = reply.get("changes").and_then(Value::as_array)
                && (is_delta || !changes.is_empty())
            {
                out["changes"] = Value::Array(changes.clone());
            }
            if let Some(activity) = reply.get("activity").and_then(Value::as_array)
                && !activity.is_empty()
            {
                out["activity"] = Value::Array(activity.clone());
            }
            if history_incomplete {
                out["history_complete"] = Value::Bool(false);
            }
            let mut rendered = if compact {
                serde_json::to_string(&out)
            } else {
                serde_json::to_string_pretty(&out)
            }
            .map_err(|e| CliError::Local(e.into()))?;
            rendered.push('\n');
            Ok(rendered)
        }
        Format::Human => {
            let mut rendered = String::new();
            let quoted_url = cooperate::line_view::quote_field(url);
            let quoted_title = cooperate::line_view::quote_field(title);
            let mut extra_flags = String::new();
            if let Some(obs) = short_obs.or(observation_id) {
                let _ = write!(extra_flags, " obs={obs}");
            }
            if sync && unchanged {
                extra_flags.push_str(" unchanged=true");
            } else if is_delta {
                extra_flags.push_str(" delta=true");
            }
            if let Some(path) = saved_path {
                let _ = write!(extra_flags, " full_output_path={}", json!(path));
            }
            if omit {
                extra_flags.push_str(" vom_omitted=true");
            }
            if obs_truncated == Some(true) {
                extra_flags.push_str(" truncated=true");
            }
            if let Some(cursor) = obs_next_cursor {
                let quoted_cursor = serde_json::to_string(cursor).unwrap_or_else(|_| "\"\"".into());
                let _ = write!(extra_flags, " next_cursor={quoted_cursor}");
            }
            if history_incomplete {
                extra_flags.push_str(" history_complete=false");
            }
            let _ = writeln!(
                rendered,
                "[state session={session_id} tab={tab_id} ctx={short_ctx}{extra_flags} url={quoted_url} title={quoted_title}]"
            );
            let preview_eligible = compact
                && !explicit_budget
                && !has_wait_conditions
                && window.is_none()
                && find.is_empty()
                && match_text.is_empty()
                && obs_truncated != Some(true)
                && obs_capture_truncated != Some(true)
                && obs_next_cursor.is_none()
                && (!history_incomplete || kind.as_deref() == Some("baseline"));
            if preview_eligible
                && sync
                && kind.as_deref() == Some("baseline")
                && let Some(diff) = meta.and_then(|m| m.incremental_diff.as_ref())
            {
                let _ = writeln!(
                    rendered,
                    "[presentation complete=false strategy=incremental_diff changed_lines={} omitted_lines={} recover=\"{}\"]",
                    diff.changed_lines,
                    diff.omitted_lines,
                    cooperate::presentation::PREVIEW_RECOVER_HINT
                );
                let _ = writeln!(rendered, "{}", diff.text.trim_end_matches('\n'));
            } else if preview_eligible && let Some(preview) = cooperate::presentation::preview(vom)
            {
                let _ = writeln!(
                    rendered,
                    "[presentation truncated=true complete=false strategy={} omitted_lines={} recover=\"{}\"]",
                    preview.strategy,
                    preview.omitted_lines,
                    cooperate::presentation::PREVIEW_RECOVER_HINT
                );
                let _ = writeln!(rendered, "{}", preview.text.trim_end_matches('\n'));
            } else if vom.len() > cooperate::line_view::PAGE_BYTES {
                rendered.push_str(&cooperate::line_view::outline(vom));
            } else if !vom.is_empty() {
                let _ = writeln!(rendered, "{vom}");
            }
            if let Some(p) = reply.get("presentation") {
                let filtered = p.get("filtered").and_then(Value::as_bool).unwrap_or(false);
                let complete = p.get("complete").and_then(Value::as_bool).unwrap_or(false);
                let capture_truncated = p
                    .get("capture_truncated")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let matched = p.get("matched_lines").and_then(Value::as_u64).unwrap_or(0);
                let shown = p.get("shown_lines").and_then(Value::as_u64).unwrap_or(0);
                let total = p.get("total_lines").and_then(Value::as_u64).unwrap_or(0);
                let omitted = p.get("omitted_lines").and_then(Value::as_u64).unwrap_or(0);
                let mut line = format!(
                    "[presentation filtered={filtered} complete={complete} capture_truncated={capture_truncated} shown_lines={shown}/{total} omitted_lines={omitted}"
                );
                if let Some(first) = p["start_line"].as_u64() {
                    let _ = write!(line, " strategy=line_window start_line={first}");
                    if let Some(next) = p["next_line"].as_u64()
                        && let Some((_, count)) = window
                    {
                        let _ = write!(
                            line,
                            " next=\"bsk sync --start-line {next} --line-count {count}\""
                        );
                    }
                    if p["line_clipped"] == true {
                        line.push_str(
                            " line_clipped=true recover=\"bsk sync --save-full page.json\"",
                        );
                    }
                } else {
                    let _ = write!(line, " matched_lines={matched}");
                    if let Some(first) = p["first_match_line"].as_u64() {
                        let _ = write!(line, " first_match_line={first}");
                    }
                }
                if let Some(reason) = p.get("fallback_reason").and_then(Value::as_str) {
                    let _ = write!(line, " fallback_reason={reason}");
                }
                line.push(']');
                let _ = writeln!(rendered, "{line}");
            }
            if is_delta
                || reply
                    .get("changes")
                    .and_then(Value::as_array)
                    .is_some_and(|c| !c.is_empty())
            {
                for line in format_delta_change_lines(reply) {
                    let _ = writeln!(rendered, "{line}");
                }
            }
            if is_delta || vom.is_empty() || carried_activity {
                for line in format_activity_lines(reply) {
                    let _ = writeln!(rendered, "{line}");
                }
            }
            cooperate::line_view::bound_receipt(&mut rendered);
            Ok(rendered)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::daemon::scopes::ImplicitScopeRegistry;
    use crate::daemon::sessions::SessionId;

    fn authoritative_full_vom_is_some(state: &SyncedState) -> bool {
        authoritative_full_vom(state).is_some()
    }

    fn recorded_envelope(
        scopes: &ImplicitScopeRegistry,
        sid: &SessionId,
        req: &Value,
        reply: Value,
    ) -> (Value, IpcResponseMeta) {
        let budget = req
            .get("max_tokens")
            .and_then(Value::as_u64)
            .and_then(|n| u32::try_from(n).ok());
        let meta = scopes.record_cooperate_result_with_budget(sid, budget, &reply);
        (
            reply,
            IpcResponseMeta {
                scope_meta: Some(meta),
            },
        )
    }

    fn compact_receipt(state: SyncedState, opts: ReceiptOptions<'_>, format: Format) -> String {
        format_state_receipt(
            state,
            None,
            None,
            None,
            None,
            ReceiptOptions {
                compact: true,
                sync: true,
                ..opts
            },
            format,
        )
        .unwrap()
    }

    #[test]
    fn page_commands_default_to_compact_and_have_an_explicit_opt_out() {
        use crate::cli::{Cli, Command};
        use clap::Parser;
        for args in [
            &["bsk", "open", "https://example.test/"][..],
            &["bsk", "sync", "--json"],
            &["bsk", "step", "--action", "click", "--params", "{}"],
            &["bsk", "plan", "--steps", "[]"],
        ] {
            for (extra, expected) in [
                (&[][..], true),
                (&["--compact"], true),
                (&["--full"], false),
                (&["--no-compact"], false),
            ] {
                let cli = Cli::try_parse_from(args.iter().chain(extra)).unwrap();
                let output = match cli.command {
                    Command::Open(a) => a.output,
                    Command::Sync(a) => a.output,
                    Command::Step(a) => a.output,
                    Command::Plan(a) => a.output,
                    _ => unreachable!(),
                };
                assert_eq!(output.is_compact(), expected);
            }
            assert!(Cli::try_parse_from(args.iter().chain(&["--compact", "--full"])).is_err());
        }
    }

    #[test]
    fn human_overflow_is_bounded_even_when_compact_preview_is_disabled() {
        let text = format!(
            "@vom 1\n{}",
            "  paragraph \"Long text on a product page for review\"\n".repeat(800)
        );
        let state = SyncedState {
            reply: json!({"observation":{"text":text}}),
            ..Default::default()
        };
        let preview = compact_receipt(state.clone(), Default::default(), Format::Human);
        assert!(
            preview.contains("complete=false")
                && preview.contains(&format!(
                    "recover=\"{}\"",
                    cooperate::presentation::PREVIEW_RECOVER_HINT
                ))
                && !preview.contains("--match-text")
        );
        let json: Value = serde_json::from_str(&compact_receipt(
            state.clone(),
            Default::default(),
            Format::Json,
        ))
        .unwrap();
        assert_eq!(json["observation"]["text"], text);
        for opts in [
            ReceiptOptions {
                explicit_budget: true,
                ..Default::default()
            },
            ReceiptOptions {
                has_wait_conditions: true,
                ..Default::default()
            },
            ReceiptOptions {
                match_text: &["Long".into()],
                ..Default::default()
            },
        ] {
            let result = compact_receipt(state.clone(), opts, Format::Human);
            assert!(result.len() < 3000 && result.contains("strategy=line_index"));
            assert!(result.contains("complete=false") && !result.contains("complete=true"));
        }
    }

    #[test]
    fn full_text_is_unchanged_up_to_the_display_limit() {
        let limit = cooperate::line_view::PAGE_BYTES;
        for size in [limit, limit + 1] {
            let mut text = String::from("@vom 1\n  paragraph \"");
            text.push_str(&"x".repeat(size - text.len() - 1));
            text.push('"');
            let human = format_state_receipt(
                SyncedState {
                    reply: json!({"observation":{"text":text}}),
                    ..Default::default()
                },
                None,
                None,
                None,
                None,
                ReceiptOptions {
                    full: true,
                    sync: true,
                    ..Default::default()
                },
                Format::Human,
            )
            .unwrap();
            assert_eq!(human.contains(&text), size == limit);
            assert_eq!(human.contains("strategy=line_index"), size > limit);
        }
    }

    #[test]
    fn large_metadata_and_changes_preserve_state_and_bounded_page() {
        let state = SyncedState {
            reply: json!({"context_id":"c42","observation_id":"o17",
                "observation":{"text":"@vom 1\n  @e1 link \"Read\"","title":"界\"".repeat(9000),"url":"a".repeat(20000)},
                "changes":[{"value":"z".repeat(20000)}],
                "activity":[{"type":"input","label":"漢".repeat(9000)}]}),
            carried_activity: true,
            ..Default::default()
        };
        let human = compact_receipt(state.clone(), Default::default(), Format::Human);
        assert!(human.len() <= 12 * 1024);
        assert!(human.contains("ctx=c42 obs=o17") && human.contains("@e1 link"));
        assert!(human.contains("strategy=receipt_cap") && !human.contains("[change "));
        let machine = compact_receipt(state, Default::default(), Format::Json);
        assert!(machine.contains(&"a".repeat(20000)));
    }

    #[test]
    fn line_windows_validate_ranges_and_filters_before_sync() {
        use crate::cli::Cli;
        use clap::Parser;
        for args in [
            &["--start-line", "0"][..],
            &["--line-count", "3"],
            &["--start-line", "2", "--line-count", "2001"],
            &["--start-line", "2", "--find", "needle"],
            &["--start-line", "2", "--match-text", "needle"],
        ] {
            assert!(Cli::try_parse_from(["bsk", "sync"].iter().chain(args)).is_err());
        }
    }

    #[test]
    fn compact_sync_omits_only_an_exact_complete_replay() {
        let state = SyncedState {
            reply: json!({
                "kind":"unchanged", "tab_id":7, "context_id":"ctx2",
                "observation_id":"obs2", "previous_observation_id":"obs1",
                "previous_context_id":"ctx1", "history_complete":true, "changes":[],
            }),
            scope_meta: Some(ScopeResultMeta {
                cache_reusable: true,
                session_id: "one".into(),
                cached_vom: Some("@vom 1\n  @e1 button \"Save\"".into()),
                short_obs: Some("o2".into()),
                ..Default::default()
            }),
            ..Default::default()
        };
        let human = compact_receipt(state.clone(), Default::default(), Format::Human);
        assert!(human.contains("obs=o2 unchanged=true vom_omitted=true"));
        assert!(!human.contains("@vom"));
        let slim: Value = serde_json::from_str(&compact_receipt(
            state.clone(),
            Default::default(),
            Format::Json,
        ))
        .unwrap();
        assert_eq!(slim["previous_observation_id"], "obs1");
        assert_eq!(slim["observation_id"], "obs2");
        assert_eq!(slim["vom_omitted"], true);
        assert!(slim.get("observation").is_none() && slim.get("vom").is_none());

        for options in [
            ReceiptOptions {
                has_wait_conditions: true,
                ..Default::default()
            },
            ReceiptOptions {
                match_text: &["Save".into()],
                ..Default::default()
            },
        ] {
            let out = compact_receipt(state.clone(), options, Format::Json);
            assert!(!out.contains("vom_omitted"));
            assert_eq!(out.matches("@vom").count(), 1);
            assert!(out.contains("observation_origin"));
        }
        let mut truncated = state.clone();
        let meta = truncated.scope_meta.as_mut().unwrap();
        meta.cached_vom_truncated = true;
        meta.cached_vom_next_cursor = Some("next".into());
        let human = compact_receipt(truncated.clone(), Default::default(), Format::Human);
        assert!(human.contains("next_cursor=") && human.contains("Save"));
        assert!(!human.contains("vom_omitted"));
        let out = compact_receipt(truncated, Default::default(), Format::Json);
        assert!(out.contains("\"next_cursor\"") && out.contains("Save"));
        for change in [
            json!({"history_complete":false}),
            json!({"previous_observation_id":null}),
            json!({"frame_gaps":[{"frame_id":2}]}),
            json!({"frame_gaps":[{"frame_id":2,"reason":"load_error","url":"https://a.test/f"}]}),
            json!({"frame_gaps":[{"frame_id":2,"reason":"hidden_frame","url":"https://a.test/h"}]}),
            json!({"changes":[{"value":"new"}]}),
            json!({"kind":"delta","observation_patch":{"lines":[]}}),
            json!({"kind":"baseline","observation":{"text":"new"}}),
        ] {
            let mut changed = state.clone();
            changed
                .reply
                .as_object_mut()
                .unwrap()
                .extend(change.as_object().unwrap().clone());
            assert!(!super::super::orchestration::can_omit_cached_vom(
                &changed.reply,
                changed.scope_meta.as_ref()
            ));
        }
        // Benign Chrome prerender/bfcache `inactive_document` frame_gaps must NOT block
        // predecessor reuse, and even when an active frame_gap blocks `vom_omitted=true`,
        // plain human `bsk sync` on untruncated `unchanged=true` must NOT re-dump full VOM.
        let mut warmup_gap = state.clone();
        warmup_gap.reply["frame_gaps"] = json!([{
            "frame_id": 12,
            "reason": "inactive_document",
            "url": "https://www.google.com/search/warmup.html"
        }]);
        assert!(super::super::orchestration::can_omit_cached_vom(
            &warmup_gap.reply,
            warmup_gap.scope_meta.as_ref()
        ));
        let warmup_human = compact_receipt(warmup_gap, Default::default(), Format::Human);
        assert!(warmup_human.contains("unchanged=true vom_omitted=true"));
        assert!(!warmup_human.contains("Save"));

        let mut active_gap = state.clone();
        active_gap.reply["frame_gaps"] = json!([{
            "frame_id": 2,
            "reason": "load_error",
            "url": "https://a.test/frame"
        }]);
        let active_gap_human = compact_receipt(active_gap, Default::default(), Format::Human);
        assert!(active_gap_human.contains("unchanged=true"));
        assert!(!active_gap_human.contains("vom_omitted"));
        assert!(
            !active_gap_human.contains("Save"),
            "plain human unchanged sync must not re-dump untruncated cached VOM: {active_gap_human}"
        );
        let mut uncached = state;
        uncached.scope_meta.as_mut().unwrap().cache_reusable = false;
        let out = compact_receipt(uncached, Default::default(), Format::Human);
        assert!(!out.contains("vom_omitted") && !out.contains("Save"));
    }

    #[test]
    fn compact_json_returns_only_a_verified_text_patch_with_both_predecessor_ids() {
        let scopes = ImplicitScopeRegistry::new();
        let sid = SessionId("one".into());
        scopes.record_cooperate_result(
            &sid,
            &json!({
                "kind":"baseline", "tab_id":7, "context_id":"ctx", "observation_id":"obs1",
                "observation":{"text":"@vom 1\n  status \"Pending\"\n  @e1 button \"Details\""}
            }),
        );
        let reply = json!({
            "kind":"delta", "tab_id":7, "context_id":"ctx", "previous_context_id":"ctx",
            "observation_id":"obs2", "previous_observation_id":"obs1", "history_complete":true,
            "changes":[{"kind":"text","previous_value":"Pending","value":"Ready","lines":[2]}],
            "observation_patch":{"lines":[{"line":2,"previous":"  status \"Pending\"","text":"  status \"Ready\""}]}
        });
        let state = SyncedState {
            scope_meta: Some(scopes.record_cooperate_result(&sid, &reply)),
            reply,
            ..Default::default()
        };
        let render = |s| compact_receipt(s, Default::default(), Format::Json);
        let slim: Value = serde_json::from_str(&render(state.clone())).unwrap();
        assert_eq!(slim["kind"], "delta");
        assert_eq!(slim["unchanged"], false);
        assert_eq!(slim["previous_context_id"], "ctx");
        assert_eq!(slim["previous_observation_id"], "obs1");
        assert_eq!(slim["observation_id"], "obs2");
        assert_eq!(slim["observation_patch"], state.reply["observation_patch"]);
        assert_eq!(slim["changes"], state.reply["changes"]);
        assert!(slim.get("observation").is_none() && slim.get("vom_omitted").is_none());
        let full = format_state_receipt(
            state.clone(),
            None,
            None,
            None,
            None,
            ReceiptOptions {
                sync: true,
                ..Default::default()
            },
            Format::Json,
        )
        .unwrap();
        assert!(full.contains("Ready") && full.contains("Details"));
        for opts in [
            ReceiptOptions {
                has_wait_conditions: true,
                ..Default::default()
            },
            ReceiptOptions {
                match_text: &["Ready".into()],
                ..Default::default()
            },
        ] {
            let out = compact_receipt(state.clone(), opts, Format::Json);
            assert!(out.contains("Details") && !out.contains("observation_patch"));
        }
        for change in [
            json!({"previous_observation_id":null}),
            json!({"frame_gaps":[{"frame_id":2}]}),
            json!({"history_complete":false}),
            json!({"changes":[{"kind":"field"}]}),
            json!({"observation_patch":{"lines":[]}}),
        ] {
            let mut incomplete = state.clone();
            incomplete
                .reply
                .as_object_mut()
                .unwrap()
                .extend(change.as_object().unwrap().clone());
            assert!(render(incomplete).contains("Details"));
        }
        let mut truncated = state.clone();
        truncated.scope_meta.as_mut().unwrap().cached_vom_truncated = true;
        assert!(render(truncated).contains("Details"));
        let mut carried = state.clone();
        carried.carried_activity = true;
        assert!(render(carried).contains("Details"));
        let mut rejected = state;
        rejected.scope_meta.as_mut().unwrap().cache_reusable = false;
        assert!(!render(rejected).contains("observation_patch"));
    }

    #[test]
    fn has_authoritative_full_vom_distinguishes_baseline_cached_unchanged_and_slim_frames() {
        assert!(authoritative_full_vom_is_some(&SyncedState {
            reply: json!({
                "kind": "baseline",
                "observation": { "text": "@e1 button \"Ready\"" }
            }),
            scope_meta: None,
            carried_activity: false,
        }));
        assert!(authoritative_full_vom_is_some(&SyncedState {
            reply: json!({ "kind": "unchanged" }),
            scope_meta: Some(ScopeResultMeta {
                cache_reusable: true,
                cached_vom: Some("@e1 button \"Ready\"".into()),
                ..Default::default()
            }),
            carried_activity: false,
        }));
        assert!(!authoritative_full_vom_is_some(&SyncedState {
            reply: json!({}),
            scope_meta: Some(ScopeResultMeta {
                cache_reusable: true,
                cached_vom: Some("@e1 button \"Ready\"".into()),
                ..Default::default()
            }),
            carried_activity: false,
        }));

        // Delta frames never carry authoritative full VOM for wait loops.
        assert!(!authoritative_full_vom_is_some(&SyncedState {
            reply: json!({
                "kind": "delta",
                "changes": [{ "label": "Query", "value": "foo" }],
            }),
            scope_meta: Some(ScopeResultMeta {
                cache_reusable: false,
                cached_vom: None,
                ..Default::default()
            }),
            carried_activity: false,
        }));
        // Uncached `unchanged` frames (e.g. post-delta or incomplete history) are not authoritative.
        assert!(!authoritative_full_vom_is_some(&SyncedState {
            reply: json!({ "kind": "unchanged" }),
            scope_meta: Some(ScopeResultMeta {
                cache_reusable: false,
                cached_vom: None,
                ..Default::default()
            }),
            carried_activity: false,
        }));
        assert!(!authoritative_full_vom_is_some(&SyncedState {
            reply: json!({ "kind": "unchanged" }),
            scope_meta: None,
            carried_activity: false,
        }));
        assert!(!authoritative_full_vom_is_some(&SyncedState {
            reply: json!({
                "kind": "delta",
                "unchanged": true,
            }),
            scope_meta: Some(ScopeResultMeta {
                cache_reusable: true,
                cached_vom: Some("@e1 button \"Stale\"".into()),
                ..Default::default()
            }),
            carried_activity: false,
        }));
    }

    #[test]
    fn wait_not_on_delta_promotes_to_full_baseline_and_reuses_cached_vom_until_gone() {
        let scopes = ImplicitScopeRegistry::new();
        let sid = SessionId("s1a2".into());

        // Seed an earlier strict baseline in ScopeRegistry before the field delta happens.
        scopes.record_cooperate_result_with_budget(
            &sid,
            Some(4096),
            &json!({
                "tab_id": 7,
                "context_id": "ctx-0",
                "control_policy": "strict",
                "kind": "baseline",
                "observation": {
                    "url": "https://app.test/search",
                    "title": "Search",
                    "text": "@vom 1\n  status \"Loading...\"\n  @e1 textbox \"Query\" [empty]"
                }
            }),
        );

        let mut calls: Vec<(Method, Value, IpcRequestMeta)> = Vec::new();
        let mut sync_call = 0usize;

        let state = settled_sync_with_conditions_using(
            None,
            None,
            ControlPolicy::Strict,
            Some(4096),
            None,
            Some("Loading..."),
            5_000,
            "none",
            |_prefix, method, req, meta| {
                calls.push((method.clone(), req.clone(), meta));
                match method {
                    Method::ToolSnapshot => Ok((
                        json!({
                            "text": "@vom 1\n  status \"Loading...\"\n  @e1 textbox \"Query\" [filled] =\"foo\"",
                            "ref_count": 1,
                            "tab_id": 7,
                            "truncated": false
                        }),
                        IpcResponseMeta::default(),
                    )),
                    Method::ToolCooperate => {
                        sync_call += 1;
                        let raw = match sync_call {
                            // Poll 1 initial sync: slim delta with unrelated field change,
                            // while "Loading..." is STILL visible in static page VOM!
                            1 => json!({
                                "tab_id": 7,
                                "context_id": "ctx-1-delta",
                                "previous_context_id": "ctx-0",
                                "control_policy": "strict",
                                "kind": "delta",
                                "history_complete": true,
                                "changes": [{
                                    "frame_id": 0,
                                    "label": "Query",
                                    "previous_value": "",
                                    "value": "foo"
                                }],
                                "state": { "mode": "ready", "revision": 2 }
                            }),
                            // Poll 1 post-snapshot sync: refStore.revision bumped -> full baseline!
                            // Still contains "Loading...", so --wait-not must NOT succeed yet.
                            2 => json!({
                                "tab_id": 7,
                                "context_id": "ctx-2-promoted",
                                "control_policy": "strict",
                                "kind": "baseline",
                                "observation": {
                                    "url": "https://app.test/search",
                                    "title": "Search",
                                    "text": "@vom 1\n  status \"Loading...\"\n  @e1 textbox \"Query\" [filled] =\"foo\""
                                },
                                "state": { "mode": "ready", "revision": 2 }
                            }),
                            // Poll 2 sync: nothing changed yet -> `unchanged` with `cache_reusable: true`.
                            // Must reuse `scope_meta.cached_vom` with ZERO extra ToolSnapshot calls!
                            3 => json!({
                                "tab_id": 7,
                                "context_id": "ctx-3-unchanged",
                                "previous_context_id": "ctx-2-promoted",
                                "control_policy": "strict",
                                "kind": "unchanged",
                                "history_complete": true,
                                "changes": [],
                                "state": { "mode": "ready", "revision": 2 }
                            }),
                            // Poll 3 sync: "Loading..." finally disappears from the page!
                            4 => json!({
                                "tab_id": 7,
                                "context_id": "ctx-4-done",
                                "control_policy": "strict",
                                "kind": "baseline",
                                "observation": {
                                    "url": "https://app.test/search",
                                    "title": "Search",
                                    "text": "@vom 1\n  status \"Results ready\"\n  @e1 textbox \"Query\" [filled] =\"foo\""
                                },
                                "state": { "mode": "ready", "revision": 3 }
                            }),
                            other => panic!("unexpected sync_call #{other}"),
                        };
                        Ok(recorded_envelope(&scopes, &sid, &req, raw))
                    }
                    other => panic!("unexpected RPC method: {other:?}"),
                }
            },
            |_| {},
        )
        .expect("wait-not should succeed once Loading... disappears");

        let methods: Vec<Method> = calls.iter().map(|(m, _, _)| m.clone()).collect();
        assert_eq!(
            methods,
            vec![
                Method::ToolCooperate,
                Method::ToolSnapshot,
                Method::ToolCooperate,
                Method::ToolCooperate,
                Method::ToolCooperate,
            ],
            "ToolSnapshot must be called once for baseline promotion and skipped on cached unchanged poll"
        );
        // Verify resolved session_id, tab_id, and max_tokens were forwarded to ToolSnapshot.
        assert_eq!(calls[1].1["session_id"], "s1a2");
        assert_eq!(calls[1].1["tab_id"], 7);
        assert_eq!(calls[1].1["max_tokens"], 4096);
        // "Loading..." is still in the full page, so this poll does not sync
        // again: the next poll's sync returns the baseline, and requests scope_meta out-of-band.
        assert!(calls[2].2.return_scope_meta);
        assert!(
            calls[2]
                .1
                .as_object()
                .unwrap()
                .keys()
                .all(|k| !k.starts_with('_'))
        );

        assert_eq!(state.reply["context_id"], "ctx-4-done");
        assert_eq!(
            state.reply["observation"]["text"],
            "@vom 1\n  status \"Results ready\"\n  @e1 textbox \"Query\" [filled] =\"foo\""
        );
        assert!(state.reply.get("settle").is_none());
    }

    #[test]
    fn wait_for_on_uncached_unchanged_and_delta_promotes_immediately_without_timeout() {
        // Case A: `kind: "unchanged"` with `cache_reusable: false` (e.g. post-delta or uncached session)
        let scopes = ImplicitScopeRegistry::new();
        let sid = SessionId("s-uncached".into());
        let mut calls_a = Vec::new();
        let mut coop_a = 0usize;

        let state_a = settled_sync_with_conditions_using(
            Some("s-uncached"),
            Some(9),
            ControlPolicy::Auto,
            None,
            Some("Ready"),
            None,
            5_000,
            "committed",
            |_prefix, method, req, _meta| {
                calls_a.push((method.clone(), req.clone()));
                match method {
                    Method::ToolSnapshot => Ok((
                        json!({
                            "text": "Banner: Ready\n@e1 button \"Continue\"",
                            "ref_count": 1,
                            "tab_id": 9,
                            "truncated": false
                        }),
                        IpcResponseMeta::default(),
                    )),
                    Method::ToolCooperate => {
                        coop_a += 1;
                        let raw = match coop_a {
                            1 => json!({
                                "tab_id": 9,
                                "context_id": "ctx-u1",
                                "previous_context_id": "ctx-prior-unknown",
                                "control_policy": "target",
                                "observation_id": "obs-u1",
                                "kind": "unchanged",
                                "history_complete": true,
                                "changes": [],
                                "state": { "mode": "ready", "revision": 1 }
                            }),
                            2 => json!({
                                "tab_id": 9,
                                "context_id": "ctx-u1",
                                "control_policy": "target",
                                "observation_id": "obs-u2",
                                "kind": "baseline",
                                "observation": {
                                    "url": "https://app.test/ready",
                                    "title": "ReadyPage",
                                    "text": "Banner: Ready\n@e1 button \"Continue\""
                                },
                                "state": { "mode": "ready", "revision": 1 }
                            }),
                            other => panic!("unexpected cooperate call #{other}"),
                        };
                        Ok(recorded_envelope(&scopes, &sid, &req, raw))
                    }
                    other => panic!("unexpected method: {other:?}"),
                }
            },
            |_| panic!("must succeed on first poll without sleeping"),
        )
        .expect("uncached unchanged should promote and match Ready immediately");

        assert_eq!(calls_a.len(), 3);
        assert_eq!(calls_a[0].0, Method::ToolCooperate);
        assert_eq!(calls_a[1].0, Method::ToolSnapshot);
        assert_eq!(calls_a[2].0, Method::ToolCooperate);
        assert_eq!(state_a.reply["observation_id"], "obs-u2");
        assert_eq!(
            state_a.reply["observation"]["text"],
            "Banner: Ready\n@e1 button \"Continue\""
        );

        // Case B: `kind: "delta"` where "Ready" is in static VOM, NOT in `changes`.
        let scopes_b = ImplicitScopeRegistry::new();
        let sid_b = SessionId("s-delta".into());
        let mut calls_b = Vec::new();
        let mut coop_b = 0usize;

        let state_b = settled_sync_with_conditions_using(
            None,
            None,
            ControlPolicy::Strict,
            None,
            Some("Ready"),
            None,
            5_000,
            "none",
            |_prefix, method, req, _meta| {
                calls_b.push((method.clone(), req.clone()));
                match method {
                    Method::ToolSnapshot => Ok((
                        json!({
                            "text": "@vom 1\n  heading \"Ready\"\n  @e1 textbox \"Note\" [filled] =\"typed\"",
                            "ref_count": 1,
                            "tab_id": 4,
                            "truncated": false
                        }),
                        IpcResponseMeta::default(),
                    )),
                    Method::ToolCooperate => {
                        coop_b += 1;
                        let raw = match coop_b {
                            1 => json!({
                                "tab_id": 4,
                                "context_id": "ctx-d1",
                                "control_policy": "strict",
                                "kind": "delta",
                                "history_complete": true,
                                "changes": [{
                                    "frame_id": 0,
                                    "label": "Note",
                                    "previous_value": "",
                                    "value": "typed"
                                }],
                                "state": { "mode": "ready", "revision": 2 }
                            }),
                            2 => json!({
                                "tab_id": 4,
                                "context_id": "ctx-d2-fresh",
                                "control_policy": "strict",
                                "kind": "baseline",
                                "observation": {
                                    "url": "https://app.test/note",
                                    "title": "Note",
                                    "text": "@vom 1\n  heading \"Ready\"\n  @e1 textbox \"Note\" [filled] =\"typed\""
                                },
                                "state": { "mode": "ready", "revision": 2 }
                            }),
                            other => panic!("unexpected cooperate call #{other}"),
                        };
                        Ok(recorded_envelope(&scopes_b, &sid_b, &req, raw))
                    }
                    other => panic!("unexpected method: {other:?}"),
                }
            },
            |_| panic!("must succeed on first poll without sleeping"),
        )
        .expect("delta should promote to baseline and match static Ready text");

        assert_eq!(calls_b.len(), 3);
        assert_eq!(state_b.reply["context_id"], "ctx-d2-fresh");
        assert_eq!(state_b.reply["kind"], "baseline");
    }

    #[test]
    fn explicit_full_restores_a_missing_page_without_reusing_replaced_refs() {
        let mut calls = Vec::new();
        let state = settled_sync_with_output(
            Some("s"), Some(7), ControlPolicy::Strict, Some(1234), None, None, 5000, "none", true,
            |_, method, params, _| {
                calls.push(method.clone());
                assert_eq!(params["max_tokens"], 1234);
                assert_eq!(params["tab_id"], 7);
                assert_eq!(params["session_id"], "s");
                let reply = match calls.len() {
                    1 => json!({"tab_id":7,"control_policy":"strict","kind":"unchanged","context_id":"old"}),
                    2 => json!({"tab_id":7,"text":"@vom 1","truncated":false,"ref_count":0}),
                    3 => json!({"tab_id":7,"control_policy":"strict","kind":"baseline","context_id":"fresh",
                        "observation":{"text":"@vom 1\n  @e2 button \"Save\""}}),
                    _ => panic!("unexpected read"),
                };
                Ok((reply, IpcResponseMeta::default()))
            }, |_| panic!("unexpected wait"),
        ).unwrap();
        assert_eq!(
            calls,
            [
                Method::ToolCooperate,
                Method::ToolSnapshot,
                Method::ToolCooperate
            ]
        );
        assert_eq!(state.reply["context_id"], "fresh");
        assert!(
            state.reply["observation"]["text"]
                .as_str()
                .unwrap()
                .contains("@e2")
        );
    }

    #[test]
    fn sync_without_wait_conditions_preserves_slim_delta_and_unchanged_with_zero_snapshots() {
        let mut methods = Vec::new();
        let state = settled_sync_with_conditions_using(
            None,
            None,
            ControlPolicy::Strict,
            None,
            None,
            None,
            5_000,
            "none",
            |_prefix, method, _req, _meta| {
                methods.push(method.clone());
                Ok((
                    json!({
                        "tab_id": 7,
                        "context_id": "ctx-slim-delta",
                        "control_policy": "strict",
                        "kind": "delta",
                        "history_complete": true,
                        "changes": [{
                            "frame_id": 0,
                            "label": "Email",
                            "previous_value": "old@app.test",
                            "value": "new@app.test"
                        }],
                    }),
                    IpcResponseMeta {
                        scope_meta: Some(ScopeResultMeta {
                            session_id: "s1".into(),
                            tab_id: Some(7),
                            short_ctx: Some("c2".into()),
                            cached_vom: None,
                            cached_url: Some("https://app.test/form".into()),
                            cached_title: Some("Form".into()),
                            cache_reusable: false,
                            ..Default::default()
                        }),
                    },
                ))
            },
            |_| panic!("must not sleep when no wait conditions are given"),
        )
        .unwrap();

        assert_eq!(methods, vec![Method::ToolCooperate]);
        assert_eq!(state.reply["kind"], "delta");
        assert!(state.reply.pointer("/observation/text").is_none());

        let human = format_state_receipt(
            state,
            None,
            None,
            None,
            None,
            ReceiptOptions {
                sync: true,
                ..Default::default()
            },
            Format::Human,
        )
        .unwrap();
        assert_eq!(
            human,
            "[state session=s1 tab=7 ctx=c2 delta=true url=\"https://app.test/form\" title=\"Form\"]\n[change label=\"Email\" previous=\"old@app.test\" value=\"new@app.test\"]\n"
        );
    }

    #[test]
    fn cached_unchanged_wait_match_hydrates_vom_cleanly_in_human_and_json_formats() {
        let mut methods = Vec::new();
        let state = settled_sync_with_conditions_using(
            None,
            None,
            ControlPolicy::Auto,
            None,
            Some("Ready"),
            Some("Loading..."),
            5_000,
            "none",
            |_prefix, method, _req, _meta| {
                methods.push(method);
                Ok((
                    json!({
                        "tab_id": 7,
                        "context_id": "uuid-ctx-2",
                        "observation_id": "uuid-obs-2",
                        "control_policy": "target",
                        "kind": "unchanged",
                    }),
                    IpcResponseMeta {
                        scope_meta: Some(ScopeResultMeta {
                            session_id: "s1".into(),
                            tab_id: Some(7),
                            short_ctx: Some("c1".into()),
                            short_obs: Some("o2".into()),
                            cached_vom: Some("Status: Ready\n@e1 button \"Submit\"".into()),
                            cached_url: Some("https://app.test/dashboard".into()),
                            cached_title: Some("Dashboard".into()),
                            cache_reusable: true,
                            ..Default::default()
                        }),
                    },
                ))
            },
            |_| panic!("must not sleep"),
        )
        .unwrap();

        assert_eq!(methods, vec![Method::ToolCooperate]);

        let human_plain = format_state_receipt(
            state.clone(),
            None,
            None,
            None,
            None,
            ReceiptOptions {
                sync: true,
                ..Default::default()
            },
            Format::Human,
        )
        .unwrap();
        assert_eq!(
            human_plain,
            "[state session=s1 tab=7 ctx=c1 obs=o2 unchanged=true url=\"https://app.test/dashboard\" title=\"Dashboard\"]\n"
        );

        let human_wait = format_state_receipt(
            state.clone(),
            None,
            None,
            None,
            None,
            ReceiptOptions {
                sync: true,
                has_wait_conditions: true,
                ..Default::default()
            },
            Format::Human,
        )
        .unwrap();
        assert_eq!(
            human_wait,
            "[state session=s1 tab=7 ctx=c1 obs=o2 unchanged=true url=\"https://app.test/dashboard\" title=\"Dashboard\"]\nStatus: Ready\n@e1 button \"Submit\"\n"
        );

        let human_full = format_state_receipt(
            state.clone(),
            None,
            None,
            None,
            None,
            ReceiptOptions {
                sync: true,
                full: true,
                ..Default::default()
            },
            Format::Human,
        )
        .unwrap();
        assert_eq!(human_full, human_wait);

        let json_out: Value = serde_json::from_str(
            &format_state_receipt(
                state,
                None,
                None,
                None,
                None,
                ReceiptOptions {
                    sync: true,
                    ..Default::default()
                },
                Format::Json,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(json_out["unchanged"], true);
        assert_eq!(json_out["truncated"], false);
        assert_eq!(json_out["ctx"], "c1");
        assert_eq!(json_out["obs"], "o2");
        assert_eq!(json_out["vom"], "Status: Ready\n@e1 button \"Submit\"");
    }

    #[test]
    fn a_frame_without_the_checked_page_after_the_snapshot_is_polled_again() {
        // Another caller can sync between the snapshot and the wait's own sync,
        // so that sync is a delta again. Return only a frame with the page.
        let mut coop_count = 0usize;
        let mut pauses = 0usize;
        let state = settled_sync_with_conditions_using(
            Some("s-mock"),
            Some(5),
            ControlPolicy::Strict,
            None,
            Some("Ready"),
            Some("Spinner"),
            5_000,
            "none",
            |_prefix, method, _req, _meta| match method {
                Method::ToolSnapshot => Ok((
                    json!({
                        "text": "@vom 1\n  banner \"Ready\"\n  @e1 textbox \"Field\" [filled] =\"v2\"",
                        "ref_count": 1,
                        "tab_id": 5,
                        "truncated": false
                    }),
                    IpcResponseMeta::default(),
                )),
                Method::ToolCooperate => {
                    coop_count += 1;
                    if coop_count < 3 {
                        return Ok((
                            json!({
                                "tab_id": 5,
                                "context_id": format!("ctx-{coop_count}"),
                                "control_policy": "strict",
                                "kind": "delta",
                                "changes": [{ "label": "Field", "value": "v2" }],
                            }),
                            IpcResponseMeta::default(),
                        ));
                    }
                    Ok((
                        json!({
                            "tab_id": 5,
                            "context_id": "ctx-3",
                            "control_policy": "strict",
                            "kind": "baseline",
                            "observation": { "text": "@vom 1\n  banner \"Ready\"\n  @e1 textbox \"Field\" [filled] =\"v2\"" },
                        }),
                        IpcResponseMeta::default(),
                    ))
                }
                other => panic!("unexpected method: {other:?}"),
            },
            |_| pauses += 1,
        )
        .unwrap();

        assert_eq!(coop_count, 3);
        assert_eq!(pauses, 1);
        assert_eq!(state.reply["context_id"], "ctx-3");
        assert_eq!(state.reply["kind"], "baseline");
        // Both discarded deltas reported the field; it is still listed once.
        assert_eq!(
            state.reply["changes"],
            json!([{ "label": "Field", "value": "v2" }])
        );
    }

    #[test]
    fn discarded_frames_keep_human_changes_activity_and_missing_history() {
        let mut coop_count = 0usize;
        let state = settled_sync_with_conditions_using(
            Some("s1"),
            Some(7),
            ControlPolicy::Strict,
            None,
            Some("Total 1000"),
            None,
            5_000,
            "none",
            |_prefix, method, _req, _meta| match method {
                Method::ToolSnapshot => Ok((
                    json!({
                        "text": "@vom 1\n  status \"Total 10\"\n  @e1 textbox \"Amount\" [filled] =\"1000\"",
                        "ref_count": 1,
                        "tab_id": 7,
                        "truncated": false
                    }),
                    IpcResponseMeta::default(),
                )),
                Method::ToolCooperate => {
                    coop_count += 1;
                    Ok((
                        match coop_count {
                            // The user changed Amount; the extension reports it once.
                            1 => json!({
                                "tab_id": 7,
                                "context_id": "ctx-1",
                                "control_policy": "strict",
                                "kind": "delta",
                                "history_complete": false,
                                "changes": [{ "frame_id": 0, "label": "Amount", "previous_value": "10", "value": "100" }],
                                "activity": [{
                                    "sequence": 1,
                                    "type": "pointerdown",
                                    "label": "Amount",
                                    "at": 1000.0,
                                    "frame_id": 0,
                                    "document": "doc-1",
                                    "cursor": 1,
                                }],
                            }),
                            2 => json!({
                                "tab_id": 7,
                                "context_id": "ctx-2",
                                "control_policy": "strict",
                                "kind": "delta",
                                "changes": [{ "frame_id": 0, "label": "Amount", "previous_value": "100", "value": "1000" }],
                            }),
                            _ => json!({
                                "tab_id": 7,
                                "context_id": "ctx-3",
                                "control_policy": "strict",
                                "kind": "baseline",
                                "history_complete": true,
                                "activity": [],
                                "observation": { "text": "@vom 1\n  status \"Total 1000\"\n  @e1 textbox \"Amount\" [filled] =\"1000\"" },
                            }),
                        },
                        IpcResponseMeta::default(),
                    ))
                }
                other => panic!("unexpected method: {other:?}"),
            },
            |_| {},
        )
        .unwrap();

        assert_eq!(state.reply["context_id"], "ctx-3");
        assert_eq!(
            state.reply["changes"],
            json!([{ "frame_id": 0, "label": "Amount", "previous_value": "10", "value": "1000" }])
        );
        let typed_activity: Vec<bsk_protocol::tools::CooperateActivity> = serde_json::from_value(
            state.reply["activity"].clone(),
        )
        .expect("activity fixture must conform to canonical CooperateActivity wire contract");
        assert_eq!(typed_activity.len(), 1);
        assert_eq!(typed_activity[0].activity_type, "pointerdown");
        assert_eq!(typed_activity[0].label, "Amount");
        assert_eq!(
            state.reply["activity"],
            json!([{
                "sequence": 1,
                "type": "pointerdown",
                "label": "Amount",
                "at": 1000.0,
                "frame_id": 0,
                "document": "doc-1",
                "cursor": 1,
            }])
        );
        assert_eq!(state.reply["history_complete"], false);
        assert!(state.carried_activity);
        let human = format_state_receipt(
            state.clone(),
            None,
            None,
            None,
            None,
            ReceiptOptions {
                sync: true,
                ..Default::default()
            },
            Format::Human,
        )
        .unwrap();
        assert!(human.contains("history_complete=false"), "{human}");
        assert!(
            human.contains("[activity type=pointerdown label=\"Amount\"]"),
            "{human}"
        );
        let json_out: Value = serde_json::from_str(
            &format_state_receipt(
                state,
                None,
                None,
                None,
                None,
                ReceiptOptions {
                    sync: true,
                    ..Default::default()
                },
                Format::Json,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(json_out["activity"][0]["type"], "pointerdown");
    }

    #[test]
    fn a_nonmatching_delta_snapshot_defers_sync_until_the_next_poll() {
        let poll = std::cell::Cell::new(1);
        let mut calls = Vec::new();
        let state = settled_sync_with_conditions_using(
            Some("s1"),
            Some(7),
            ControlPolicy::Strict,
            None,
            Some("Done"),
            None,
            DEFAULT_WAIT_BUDGET_MS,
            "none",
            |_prefix, method, _req, _meta| {
                let poll_number = poll.get();
                calls.push((method.clone(), poll_number));
                match (poll_number, method) {
                    (1, Method::ToolCooperate) => Ok((
                        json!({
                            "tab_id": 7,
                            "context_id": "ctx-1",
                            "kind": "delta",
                            "changes": [{ "label": "Clock", "value": "1" }]
                        }),
                        IpcResponseMeta::default(),
                    )),
                    (1, Method::ToolSnapshot) => Ok((
                        json!({
                            "text": "Progress",
                            "ref_count": 0,
                            "tab_id": 7,
                            "truncated": false
                        }),
                        IpcResponseMeta::default(),
                    )),
                    (2, Method::ToolCooperate) => Ok((
                        json!({
                            "tab_id": 7,
                            "context_id": "ctx-2",
                            "kind": "baseline",
                            "observation": { "text": "Done" }
                        }),
                        IpcResponseMeta::default(),
                    )),
                    (_, other) => panic!("unexpected method in poll {poll_number}: {other:?}"),
                }
            },
            |_| poll.set(poll.get() + 1),
        )
        .unwrap();

        assert_eq!(state.reply["context_id"], "ctx-2");
        assert_eq!(
            calls,
            [
                (Method::ToolCooperate, 1),
                (Method::ToolSnapshot, 1),
                (Method::ToolCooperate, 2),
            ]
        );
    }

    #[test]
    fn a_failed_snapshot_keeps_waiting_instead_of_ending_the_wait() {
        let mut snapshots = 0usize;
        let mut coop_count = 0usize;
        let state = settled_sync_with_conditions_using(
            Some("s1"),
            Some(7),
            ControlPolicy::Strict,
            None,
            Some("Ready"),
            None,
            5_000,
            "committed",
            |_prefix, method, _req, _meta| match method {
                Method::ToolSnapshot => {
                    snapshots += 1;
                    Err(CliError::from_rpc(RpcError {
                        code: ErrorCode::CdpFailed,
                        message: "Execution context was destroyed".into(),
                        data: None,
                    }))
                }
                Method::ToolCooperate => {
                    coop_count += 1;
                    Ok((
                        if coop_count == 1 {
                            json!({ "tab_id": 7, "context_id": "ctx-1", "kind": "delta", "changes": [] })
                        } else {
                            json!({ "tab_id": 7, "context_id": "ctx-2", "kind": "baseline", "observation": { "text": "Ready" } })
                        },
                        IpcResponseMeta::default(),
                    ))
                }
                other => panic!("unexpected method: {other:?}"),
            },
            |_| {},
        )
        .unwrap();
        assert_eq!(snapshots, 1);
        assert_eq!(state.reply["context_id"], "ctx-2");
    }

    #[test]
    fn wait_not_checks_the_whole_page_when_the_budget_truncated_it() {
        let scopes = ImplicitScopeRegistry::new();
        let sid = SessionId("s1".into());
        let mut frames = [
            json!({
                "tab_id": 7,
                "context_id": "ctx-1",
                "kind": "baseline",
                "observation": { "text": "Header", "truncated": true }
            }),
            json!({
                "tab_id": 7,
                "context_id": "ctx-2",
                "previous_context_id": "ctx-1",
                "kind": "unchanged",
                "history_complete": true,
                "changes": []
            }),
            json!({
                "tab_id": 7,
                "context_id": "ctx-3",
                "kind": "baseline",
                "observation": { "text": "Ready", "truncated": false }
            }),
        ]
        .into_iter();
        let mut snapshot_budgets = Vec::new();
        let state = settled_sync_with_conditions_using(
            None,
            None,
            ControlPolicy::Strict,
            Some(20),
            None,
            Some("Loading"),
            DEFAULT_WAIT_BUDGET_MS,
            "none",
            |_prefix, method, req, _meta| match method {
                Method::ToolSnapshot => {
                    snapshot_budgets.push(req["max_tokens"].clone());
                    // The spinner is below the token budget.
                    Ok((
                        json!({
                            "text": "Header\nLoading...",
                            "ref_count": 0,
                            "tab_id": 7,
                            "truncated": false
                        }),
                        IpcResponseMeta::default(),
                    ))
                }
                Method::ToolCooperate => {
                    let frame = frames.next().expect("unexpected sync");
                    Ok(recorded_envelope(&scopes, &sid, &req, frame))
                }
                other => panic!("unexpected method: {other:?}"),
            },
            |_| {},
        )
        .unwrap();

        // The truncated baseline and the cached, truncated unchanged frame were
        // both checked against the untruncated page.
        assert_eq!(state.reply["context_id"], "ctx-3");
        assert_eq!(snapshot_budgets, [Value::Null, Value::Null]);
    }

    #[test]
    fn wait_for_checks_the_whole_page_when_the_budget_truncated_it() {
        let scopes = ImplicitScopeRegistry::new();
        let sid = SessionId("s-trunc-wait-for".into());
        let mut frames = [
            json!({
                "tab_id": 7,
                "context_id": "ctx-trunc-1",
                "control_policy": "target",
                "observation_id": "obs-trunc-1",
                "kind": "baseline",
                "observation": {
                    "url": "https://app.test/long",
                    "title": "LongPage",
                    "text": "Header only above budget",
                    "truncated": true,
                    "next_cursor": "line:10"
                }
            }),
            json!({
                "tab_id": 7,
                "context_id": "ctx-trunc-1",
                "control_policy": "target",
                "observation_id": "obs-trunc-2",
                "kind": "baseline",
                "observation": {
                    "url": "https://app.test/long",
                    "title": "LongPage",
                    "text": "Header only above budget",
                    "truncated": true,
                    "next_cursor": "line:10"
                }
            }),
        ]
        .into_iter();
        let mut snapshot_budgets = Vec::new();
        let state = settled_sync_with_conditions_using(
            None,
            None,
            ControlPolicy::Auto,
            Some(25),
            Some("BelowCutoffFooter"),
            None,
            DEFAULT_WAIT_BUDGET_MS,
            "none",
            |_prefix, method, req, _meta| match method {
                Method::ToolSnapshot => {
                    snapshot_budgets.push(req["max_tokens"].clone());
                    Ok((
                        json!({
                            "text": "Header only above budget\nBelowCutoffFooter",
                            "ref_count": 2,
                            "tab_id": 7,
                            "truncated": false
                        }),
                        IpcResponseMeta::default(),
                    ))
                }
                Method::ToolCooperate => {
                    let frame = frames.next().expect("unexpected sync");
                    Ok(recorded_envelope(&scopes, &sid, &req, frame))
                }
                other => panic!("unexpected method: {other:?}"),
            },
            |_| panic!("must succeed on first poll via unbounded snapshot fallback"),
        )
        .expect("wait-for below cutoff should succeed via full-page snapshot fallback");

        assert_eq!(snapshot_budgets, [Value::Null]);
        assert_eq!(state.reply["observation_id"], "obs-trunc-2");
        assert_eq!(state.reply["observation"]["truncated"], true);
    }

    #[test]
    fn format_state_receipt_preserves_truncated_next_cursor_and_presentation_across_cached_hydration()
     {
        let mut vom = String::from("@vom 1\nL1 page\n  RootWebArea \"Inventory\"\n");
        for i in 1..=25 {
            let _ = writeln!(vom, "    @e{i} button \"item {i}\"");
        }
        vom.push_str("    @e99 button \"Checkout\"");

        let state = SyncedState {
            reply: json!({
                "tab_id": 7,
                "context_id": "uuid-ctx-9",
                "observation_id": "uuid-obs-9",
                "control_policy": "target",
                "kind": "unchanged",
            }),
            scope_meta: Some(ScopeResultMeta {
                session_id: "s-trunc".into(),
                tab_id: Some(7),
                short_ctx: Some("c1".into()),
                short_obs: Some("o1".into()),
                cached_vom: Some(vom),
                cached_vom_omitted: false,
                cached_vom_truncated: true,
                cached_vom_next_cursor: Some("line:28".into()),
                cached_url: Some("https://app.test/shop".into()),
                cached_title: Some("Shop".into()),
                cache_reusable: true,
                cached_vom_unseen: false,
                incremental_diff: None,
            }),
            carried_activity: false,
        };

        let json_out: Value = serde_json::from_str(
            &format_state_receipt(
                state.clone(),
                None,
                None,
                None,
                None,
                ReceiptOptions {
                    sync: true,
                    match_text: &["Checkout".into()],
                    context_lines: 1,
                    ..Default::default()
                },
                Format::Json,
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(json_out["truncated"], true);
        assert_eq!(json_out["capture_truncated"], true);
        assert_eq!(json_out["next_cursor"], "line:28");
        assert_eq!(json_out["presentation"]["filtered"], true);
        assert_eq!(json_out["presentation"]["capture_truncated"], true);
        assert_eq!(json_out["presentation"]["complete"], false);

        let human = format_state_receipt(
            state,
            None,
            None,
            None,
            None,
            ReceiptOptions {
                sync: true,
                match_text: &["Checkout".into()],
                context_lines: 1,
                ..Default::default()
            },
            Format::Human,
        )
        .unwrap();
        assert!(human.contains("truncated=true"), "{human}");
        assert!(human.contains("next_cursor=\"line:28\""), "{human}");
        assert!(
            human.contains("[presentation filtered=true complete=false capture_truncated=true"),
            "{human}"
        );
    }

    #[test]
    fn wait_not_on_uncached_unchanged_does_not_falsely_pass_on_empty_text() {
        let scopes = ImplicitScopeRegistry::new();
        let sid = SessionId("s-wait-not".into());
        let mut coop_count = 0usize;

        let state = settled_sync_with_conditions_using(
            Some("s-wait-not"),
            Some(3),
            ControlPolicy::Strict,
            None,
            None,
            Some("Loading..."),
            5_000,
            "none",
            |_prefix, method, req, _meta| match method {
                Method::ToolSnapshot => Ok((
                    json!({
                        "text": "Overlay: Loading...\n@e1 button \"Cancel\"",
                        "ref_count": 1,
                        "tab_id": 3,
                        "truncated": false
                    }),
                    IpcResponseMeta::default(),
                )),
                Method::ToolCooperate => {
                    coop_count += 1;
                    let raw = match coop_count {
                        // Uncached `unchanged` frame (`cache_reusable: false`): must NOT evaluate
                        // `!"Loading...".contains` against `""`!
                        1 => json!({
                            "tab_id": 3,
                            "context_id": "ctx-u1",
                            "previous_context_id": "ctx-missing",
                            "control_policy": "strict",
                            "kind": "unchanged",
                            "history_complete": true,
                            "changes": []
                        }),
                        // Promoted baseline confirms "Loading..." is still present.
                        2 => json!({
                            "tab_id": 3,
                            "context_id": "ctx-u2",
                            "control_policy": "strict",
                            "kind": "baseline",
                            "observation": {
                                "url": "https://app.test/wait",
                                "title": "Wait",
                                "text": "Overlay: Loading...\n@e1 button \"Cancel\""
                            }
                        }),
                        // Next poll: overlay clears.
                        3 => json!({
                            "tab_id": 3,
                            "context_id": "ctx-u3",
                            "control_policy": "strict",
                            "kind": "baseline",
                            "observation": {
                                "url": "https://app.test/wait",
                                "title": "Wait",
                                "text": "Main content\n@e2 button \"Save\""
                            }
                        }),
                        other => panic!("unexpected cooperate call #{other}"),
                    };
                    Ok(recorded_envelope(&scopes, &sid, &req, raw))
                }
                other => panic!("unexpected method: {other:?}"),
            },
            |_| {},
        )
        .unwrap();

        assert_eq!(coop_count, 3);
        assert_eq!(state.reply["context_id"], "ctx-u3");
        assert_eq!(
            state.reply["observation"]["text"],
            "Main content\n@e2 button \"Save\""
        );
    }

    #[test]
    fn control_held_during_baseline_promotion_preserves_prior_effect_state() {
        let mut coop_step = 0usize;
        let err = settled_sync_with_conditions_using(
            Some("s-open"),
            Some(7),
            ControlPolicy::Auto,
            None,
            Some("Dashboard"),
            None,
            5_000,
            "committed",
            |_prefix, method, _req, _meta| match method {
                Method::ToolSnapshot => Ok((
                    json!({
                        "text": "Dashboard",
                        "ref_count": 0,
                        "tab_id": 7,
                        "truncated": false
                    }),
                    IpcResponseMeta::default(),
                )),
                Method::ToolCooperate => {
                    coop_step += 1;
                    match coop_step {
                        1 => Ok((
                            json!({
                                "tab_id": 7,
                                "context_id": "ctx-1",
                                "control_policy": "target",
                                "kind": "unchanged",
                            }),
                            IpcResponseMeta {
                                scope_meta: Some(ScopeResultMeta {
                                    session_id: "s-open".into(),
                                    tab_id: Some(7),
                                    cache_reusable: false,
                                    cached_vom: None,
                                    ..Default::default()
                                }),
                            },
                        )),
                        // Post-snapshot sync hits transient recoverable refusal, then Wait sees human hold!
                        2 => Err(CliError::from_rpc(RpcError {
                            code: ErrorCode::PermissionDenied,
                            message: "The user is still operating this tab; wait for hand-back"
                                .into(),
                            data: Some(json!({
                                "reason": "cooperation_sync_required",
                                "effect_state": "none"
                            })),
                        })),
                        3 => Ok((
                            json!({
                                "ready": false,
                                "state": { "mode": "held" }
                            }),
                            IpcResponseMeta::default(),
                        )),
                        other => panic!("unexpected cooperate step #{other}"),
                    }
                }
                other => panic!("unexpected method: {other:?}"),
            },
            |_| {},
        )
        .unwrap_err();

        assert_eq!(err.code(), Some(ErrorCode::PermissionDenied));
        let data = err.data().expect("error data");
        assert_eq!(data["reason"], "control_held");
        assert_eq!(data["effect_state"], "committed");
        assert_eq!(data["session_id"], "s-open");
        assert_eq!(data["tab_id"], 7);
    }

    #[test]
    fn settled_sync_forwards_caller_wait_budget_to_cooperate_sync() {
        let mut seen_timeout_ms = Vec::new();
        let state = settled_sync_with_conditions_using(
            Some("s-heavy"),
            Some(9),
            ControlPolicy::Target,
            None,
            None,
            None,
            20_000,
            "none",
            |_prefix, method, req, _meta| match method {
                Method::ToolCooperate => {
                    seen_timeout_ms.push(req["timeout_ms"].as_u64());
                    Ok((
                        json!({
                            "tab_id": 9,
                            "context_id": "ctx-heavy",
                            "observation_id": "obs-heavy",
                            "control_policy": "target",
                            "kind": "baseline",
                            "observation": {
                                "url": "https://lark.test/base",
                                "title": "Base",
                                "text": "@e1 button \"Add\""
                            }
                        }),
                        IpcResponseMeta::default(),
                    ))
                }
                other => panic!("unexpected method: {other:?}"),
            },
            |_| {},
        )
        .unwrap();

        assert_eq!(seen_timeout_ms.len(), 1);
        let forwarded = seen_timeout_ms[0].expect("timeout_ms should be forwarded");
        assert!(
            (19_000..=20_000).contains(&forwarded),
            "expected forwarded timeout_ms in 19000..=20000, got {forwarded}"
        );
        assert_eq!(state.reply["context_id"], "ctx-heavy");
    }

    #[test]
    fn open_defaults_and_forwards_wait_until_into_navigate_params() {
        use bsk_protocol::tools::WaitUntil;
        use clap::Parser;

        let default_cli = crate::cli::Cli::try_parse_from(["bsk", "open", "https://example.com"])
            .expect("open without --wait-until should parse");
        let crate::cli::Command::Open(default_args) = default_cli.command else {
            panic!("expected Command::Open");
        };
        assert_eq!(default_args.wait_until, CliWaitUntil::Load);
        let default_params =
            open_navigate_params("s-open".into(), &default_args, DEFAULT_NAV_TIMEOUT_MS);
        assert_eq!(default_params.wait_until, Some(WaitUntil::Load));
        assert_eq!(default_params.timeout_ms, Some(DEFAULT_NAV_TIMEOUT_MS));

        for (flag, expected_cli, expected_proto) in [
            ("load", CliWaitUntil::Load, WaitUntil::Load),
            (
                "domcontentloaded",
                CliWaitUntil::DomContentLoaded,
                WaitUntil::DomContentLoaded,
            ),
            (
                "networkidle",
                CliWaitUntil::NetworkIdle,
                WaitUntil::NetworkIdle,
            ),
            ("commit", CliWaitUntil::Commit, WaitUntil::Commit),
        ] {
            let parsed = crate::cli::Cli::try_parse_from([
                "bsk",
                "open",
                "https://example.com",
                "--wait-until",
                flag,
            ])
            .expect("open with valid --wait-until should parse");
            let crate::cli::Command::Open(args) = parsed.command else {
                panic!("expected Command::Open");
            };
            assert_eq!(args.wait_until, expected_cli);
            let params = open_navigate_params("s-open".into(), &args, 15_000);
            assert_eq!(params.wait_until, Some(expected_proto));
            assert_eq!(params.timeout_ms, Some(15_000));
        }

        assert!(
            crate::cli::Cli::try_parse_from([
                "bsk",
                "open",
                "https://example.com",
                "--wait-until",
                "invalid-phase",
            ])
            .is_err()
        );
    }
}
