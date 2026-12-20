//! Top-level CLI error type and rendering entry point.
//!
//! The single source of truth for `ErrorCode → { summary, hint,
//! exit_code }` lives in [`super::render_error`]; this module owns
//! [`CliError`] (the wrapper carrying daemon `RpcError`, transport
//! failures, and already-rendered errors) plus the [`render`]
//! function every business / admin command funnels through.
//!
//! Exit codes are documented in [`super::render_error`] and
//! design §3.1.

use std::ffi::OsString;
use std::io::Write;
use std::path::Path;
use std::process::ExitCode;

use anyhow::Error;
use bsk_protocol::{ErrorCode, RpcError, RpcErrorReason};
use clap::CommandFactory;
use clap::error::{ContextKind, ContextValue, ErrorKind};
use serde::Serialize;
use thiserror::Error;

use super::render_error;
use crate::daemon::start_error::recovery_hint;

/// Strongly-typed CLI error. Wraps either a structured daemon error or
/// a transport / setup failure (`anyhow::Error`).
#[derive(Debug, Error)]
pub enum CliError {
    /// Structured validation error, reported locally or by the daemon
    /// (including extension errors forwarded through its RPC layer).
    #[error("{message}")]
    Rpc {
        code: ErrorCode,
        message: String,
        /// Optional structured payload the daemon attaches for richer
        /// rendering (M10.1: `multiple_browsers_online` carries the
        /// browser list; `invalid_params` for ambiguous label match
        /// carries the matching instance ids).
        data: Option<serde_json::Value>,
        #[source]
        source: Option<Error>,
    },

    /// Command already rendered its structured payload; main should only
    /// return the matching non-zero exit code.
    #[error("{message}")]
    Rendered { code: ErrorCode, message: String },

    /// Command already rendered its result and only needs to communicate
    /// a command-specific non-zero status. Unlike `Rendered`, this is not
    /// pretending that a daemon protocol error occurred.
    #[error("command reported an unsuccessful status")]
    RenderedExit { exit_code: u8 },

    /// Local transport / setup failure (e.g. couldn't reach the
    /// daemon, JSON encode failed). Maps to exit code 2.
    #[error("{0:#}")]
    Local(#[from] Error),
}

impl CliError {
    /// Caller-side validation uses the same stable contract as RPC validation,
    /// without suggesting that a healthy daemon needs to be restarted.
    pub(crate) fn invalid_params(error: Error) -> Self {
        Self::Rpc {
            code: ErrorCode::InvalidParams,
            message: format!("{error:#}"),
            data: None,
            source: Some(error),
        }
    }

    /// Classify a local file preflight while retaining its filesystem cause.
    pub(crate) fn file_validation(error: Error, recovery: &str) -> Self {
        let code = match error.downcast_ref::<std::io::Error>().map(|e| e.kind()) {
            Some(std::io::ErrorKind::NotFound) => ErrorCode::NotFound,
            Some(std::io::ErrorKind::PermissionDenied) => ErrorCode::PermissionDenied,
            _ => ErrorCode::InvalidParams,
        };
        Self::Rpc {
            code,
            message: format!("{error:#}"),
            data: Some(serde_json::json!({
                "reason": "local_file_error",
                "recovery": recovery,
            })),
            source: Some(error),
        }
    }

    pub fn from_rpc(err: RpcError) -> Self {
        CliError::Rpc {
            code: err.code,
            message: err.message,
            data: err.data,
            source: None,
        }
    }

    pub fn code(&self) -> Option<ErrorCode> {
        match self {
            CliError::Rpc { code, .. } => Some(*code),
            CliError::Rendered { code, .. } => Some(*code),
            CliError::RenderedExit { .. } => None,
            CliError::Local(_) => None,
        }
    }

    pub fn data(&self) -> Option<&serde_json::Value> {
        match self {
            CliError::Rpc { data, .. } => data.as_ref(),
            _ => None,
        }
    }

    pub(crate) fn is_session_busy(&self) -> bool {
        self.data()
            .and_then(|d| d.get("reason"))
            .and_then(serde_json::Value::as_str)
            == Some(bsk_protocol::RpcErrorReason::SessionBusy.as_str())
    }

    /// Map this error to the CLI exit code (§3.1).
    pub fn exit_code(&self) -> u8 {
        if let CliError::RenderedExit { exit_code } = self {
            return *exit_code;
        }
        match self.code() {
            Some(code) => exit_code_for(code),
            None => 2, // local / protocol-level transport failure
        }
    }
}

/// Re-exported convenience wrapper around
/// [`render_error::exit_code_for`] so existing callers keep working.
pub fn exit_code_for(code: ErrorCode) -> u8 {
    render_error::exit_code_for(code)
}

/// Output rendering format selector for top-level CLI errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Human,
    Json,
}

/// Guidance for `--session` / `--tab-id` given before the subcommand.
const MISPLACED_COMMAND_OPTION_HINT: &str = "--session and --tab-id are command-specific \
     options; place them after a subcommand that supports them, e.g. `bsk click --session <id> \
     --tab-id <tab> --selector '#submit'`; run `bsk <cmd> --help` for supported options";

/// Render clap failures for `args` (the full argv clap parsed) using the
/// CLI's error contract, while preserving successful help/version output
/// and the existing usage-error exit code.
pub fn render_parse_error(err: clap::Error, args: &[OsString]) -> ExitCode {
    if !err.use_stderr() {
        let _ = err.print();
        return ExitCode::SUCCESS;
    }

    // Parsing can fail before clap reaches --json. Only standalone flags
    // before `--` select the error format; values stay literal.
    let json = args
        .iter()
        .skip(1)
        .take_while(|arg| *arg != "--")
        .any(|arg| arg == "--json");
    let format = if json { Format::Json } else { Format::Human };
    let (err, hint) = match misplaced_command_option_error(&err, args) {
        Some(rebuilt) => (rebuilt, Some(MISPLACED_COMMAND_OPTION_HINT)),
        None => (err, None),
    };
    let exit = exit_code_for(ErrorCode::InvalidParams);
    match format {
        Format::Json => {
            let rendered = err.to_string();
            let error = CliError::Rpc {
                code: ErrorCode::InvalidParams,
                message: parse_error_summary(&err, &rendered),
                data: Some(serde_json::json!({
                    "reason": "cli_parse_error",
                    "details": rendered.trim_end(),
                })),
                source: None,
            };
            let hint = hint.or_else(|| render_error::hint_for_code(ErrorCode::InvalidParams));
            println!("{}", json_error_string(&error, exit, hint));
        }
        Format::Human => {
            let _ = err.print();
        }
    }
    ExitCode::from(exit)
}

/// A misplaced command option can resemble an unrelated global flag. Rebuild
/// that suggestion using the actual command scope, while retaining useful local
/// corrections such as daemon's `--session-idle`.
fn misplaced_command_option_error(err: &clap::Error, args: &[OsString]) -> Option<clap::Error> {
    let arg = match (err.kind(), err.get(ContextKind::InvalidArg)) {
        (ErrorKind::UnknownArgument, Some(ContextValue::String(arg)))
            if matches!(arg.as_str(), "--session" | "--tab-id") =>
        {
            arg.clone()
        }
        _ => return None,
    };
    let mut cmd = super::Cli::command();
    // Like clap, name the binary after argv[0], e.g. `bsk.exe` on Windows.
    if let Some(name) = args
        .first()
        .and_then(|arg0| Path::new(arg0).file_name())
        .and_then(|name| name.to_str())
    {
        cmd = cmd.bin_name(name);
    }
    let partial = cmd.clone().ignore_errors(true);
    cmd.build();
    if let Some(ContextValue::String(suggested)) = err.get(ContextKind::SuggestedArg)
        && !cmd.get_arguments().any(|option| {
            option
                .get_long()
                .is_some_and(|long| suggested.strip_prefix("--") == Some(long))
        })
    {
        // This is a command-local correction, not a misleading global suggestion.
        return None;
    }
    let invalid_index = args.iter().position(|value| {
        value
            .to_str()
            .is_some_and(|value| value.split('=').next() == Some(arg.as_str()))
    })?;
    // Let clap distinguish subcommands from option values; a context named "tab"
    // must not change the usage scope. Only parse the already accepted prefix.
    let matches = partial.try_get_matches_from(&args[..invalid_index]).ok()?;
    let mut matches = &matches;
    let mut scope = &mut cmd;
    while let Some((name, nested)) = matches.subcommand() {
        scope = scope.find_subcommand_mut(name)?;
        matches = nested;
    }
    let usage = scope.render_usage();
    let mut rebuilt = clap::Error::new(ErrorKind::UnknownArgument).with_cmd(&cmd);
    rebuilt.insert(ContextKind::InvalidArg, ContextValue::String(arg));
    rebuilt.insert(
        ContextKind::Suggested,
        ContextValue::StyledStrs(vec![MISPLACED_COMMAND_OPTION_HINT.into()]),
    );
    rebuilt.insert(ContextKind::Usage, ContextValue::StyledStr(usage));
    Some(rebuilt)
}

/// One-line `message` for JSON callers. clap renders `error: <summary>`
/// followed by blank-line separated tips and usage, which stay in
/// `data.details`. The summary can wrap, e.g. a missing required argument
/// or the possible values for an invalid one, so join its lines.
fn parse_error_summary(err: &clap::Error, rendered: &str) -> String {
    // A bare subcommand group renders its help page instead of an error.
    if err.kind() == ErrorKind::DisplayHelpOnMissingArgumentOrSubcommand {
        return "a subcommand is required but one was not provided".into();
    }
    let rendered = rendered.strip_prefix("error: ").unwrap_or(rendered);
    rendered
        .split("\n\n")
        .next()
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// `--json` error shape. Top-level fields (review I2 fix to round-1):
/// `{ code, message, hint, exit_code, data }`. The previous shape
/// nested everything under an `"error"` key — design §10 / §3.1
/// describe `error.code` as the daemon-level field name on the
/// **wire**, not as a CLI rendering envelope, so the extra
/// indirection is a leftover from M3.5 that was easy to script
/// against.
#[derive(Debug, Serialize)]
struct JsonError<'a> {
    code: Option<ErrorCode>,
    message: String,
    hint: Option<&'a str>,
    exit_code: u8,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<serde_json::Value>,
}

/// Build the `--json` payload for a [`CliError`]. Pulled out of
/// [`render`] so the JSON shape can be unit-tested without capturing
/// stdout (review I2 fix to round-1).
fn json_error_string(err: &CliError, exit: u8, hint: Option<&str>) -> String {
    let body = JsonError {
        code: err.code(),
        message: err.to_string(),
        hint,
        exit_code: exit,
        data: err.data().cloned(),
    };
    serde_json::to_string_pretty(&body)
        .unwrap_or_else(|_| "{\"message\":\"failed to encode error\"}".into())
}

/// MCP error payload `{ code, message, hint, exit_code, data }` preferring
/// MCP-native recovery hints (`mcp_hint`) before CLI-only `data.recovery`
/// or `hint`, so LLM callers never receive CLI subcommands like `bsk ledger resolve`.
pub(crate) fn mcp_json_error_value(err: &CliError) -> serde_json::Value {
    let body = JsonError {
        code: err.code(),
        message: err.to_string(),
        hint: mcp_hint_for(err),
        exit_code: err.exit_code(),
        data: err.data().cloned(),
    };
    serde_json::to_value(&body)
        .unwrap_or_else(|_| serde_json::json!({"message": "failed to encode error"}))
}

/// Renderer extension hook for commands that want to inject a
/// structured "extra section" between the centralised summary and
/// the centralised hint (review I3 fix to round-1).
///
/// Implementations write directly to a generic `&mut dyn Write` so
/// tests can capture into a `Vec<u8>` and assert on the rendered
/// stderr output. Production callers receive a write handle wrapping
/// `std::io::stderr()`.
///
/// Examples: `bsk session start` writes the connected-browsers table
/// here for `multiple_browsers_online`; the matching ambiguous-label
/// error writes a bullet list of candidate `instance_id`s.
pub trait RenderExtras {
    fn write_extras(&self, out: &mut dyn std::io::Write) -> std::io::Result<()>;
}

impl<F> RenderExtras for F
where
    F: Fn(&mut dyn std::io::Write) -> std::io::Result<()>,
{
    fn write_extras(&self, out: &mut dyn std::io::Write) -> std::io::Result<()> {
        self(out)
    }
}

/// Resolve centralised render metadata for a [`CliError`], when it
/// carries an [`ErrorCode`].
fn render_info_for(err: &CliError) -> Option<render_error::RenderInfo> {
    err.code()
        .map(|code| render_error::info_for_error(code, err.data()))
}

fn human_render_info_for(err: &CliError) -> Option<render_error::RenderInfo> {
    // Local argument validation already includes the failing field or syntax.
    match err {
        CliError::Rpc {
            code: ErrorCode::InvalidParams,
            source: Some(_),
            data: None,
            ..
        } => None,
        _ => render_info_for(err),
    }
}

/// Hint line for human / JSON rendering, including the local-failure
/// fallback when there is no daemon [`ErrorCode`].
fn hint_for<'a>(
    err: &'a CliError,
    render_info: Option<&render_error::RenderInfo>,
) -> Option<&'a str> {
    err.data()
        .and_then(|data| data.get("recovery"))
        .and_then(serde_json::Value::as_str)
        .or_else(|| {
            render_info
                .and_then(|info| info.hint)
                .or_else(|| match err {
                    CliError::Local(error) => recovery_hint(error)
                        .or_else(|| super::update::source_recovery_hint(error))
                        .or(Some(
                            "is the daemon running? try `bsk daemon start` or `bsk status`",
                        )),
                    _ => None,
                })
        })
}

/// Hint line tailored for MCP responses:
///   1. For confirmed upload denials, use the extension's tool-neutral recovery.
///      Otherwise reason-specific `mcp_hint` overrides CLI-only `data.recovery` (such as
///      `uncertain_prior_effect` or `local_file_error`).
///   2. Tool-neutral `data.recovery` from the extension/daemon wins before
///      generic [`ErrorCode`]-level fallbacks.
///   3. Reason-specific `hint`, then base `ErrorCode` `mcp_hint` / `hint`,
///      then the local daemon reachability hint.
fn mcp_hint_for(err: &CliError) -> Option<&str> {
    let data = err.data();
    let recovery = data.and_then(|d| d["recovery"].as_str());
    // The extension can distinguish a CDP refusal from a missing permission.
    // Keep MCP's inspect-before-retry guidance for uncertain transfers.
    if err.code() == Some(ErrorCode::CdpFailed)
        && let Some(data) = data
        && data["effect_state"] == "none"
        && matches!(
            (
                data["reason"].as_str().and_then(RpcErrorReason::from_wire),
                data["phase"].as_str(),
            ),
            (Some(RpcErrorReason::SetFileInputFailed), Some("set_files"))
                | (Some(RpcErrorReason::FileDropFailed), Some("drag_enter"))
        )
        && let Some(hint) = recovery.filter(|hint| !hint.trim().is_empty())
    {
        return Some(hint);
    }

    let reason_info = err
        .code()
        .and_then(|code| render_error::reason_info_for_error(code, data));
    let base_info = err.code().map(render_error::info_for);
    reason_info
        .and_then(|info| info.mcp_hint)
        .or(recovery)
        .or_else(|| reason_info.and_then(|info| info.hint))
        .or_else(|| base_info.and_then(|info| info.mcp_hint))
        .or_else(|| base_info.and_then(|info| info.hint))
        .or_else(|| match err {
            CliError::Local(error) => recovery_hint(error)
                .or_else(|| super::update::source_recovery_hint(error))
                .or(Some(
                    "is the bsk daemon running? check bsk_session(action='browsers') or ask the user to start the bsk daemon",
                )),
            _ => None,
        })
}

/// Render an error to stderr (human-readable) or stdout (`--json`),
/// returning the matching `ExitCode`.
///
/// Both formats route through [`render_error::info_for`] so the
/// summary / hint / exit-code stay in sync. Commands that have
/// already printed a bespoke human-readable rendering must wrap
/// their result in [`CliError::Rendered`] so this function only
/// surfaces the matching exit code.
pub fn render(err: &CliError, format: Format) -> ExitCode {
    render_with_extras(err, format, None)
}

/// Variant of [`render`] that lets a command inject a per-error
/// "extra section" between the summary and the hint without giving
/// up the centralised summary/hint/exit-code table (review I3).
///
/// In `--json` mode the extras are skipped — the structured payload
/// already lives in `error.data` and per-command renderers shouldn't
/// duplicate it. In human mode the order is:
///
/// ```text
///   error: <centralised summary>
///   <extras (caller-controlled)>
///   observed: <structured evidence difference, when the refusal carries one>
///   hint: <centralised hint>
///   details: <raw daemon message, when it adds context>
/// ```
pub fn render_with_extras(
    err: &CliError,
    format: Format,
    extras: Option<&dyn RenderExtras>,
) -> ExitCode {
    let exit = err.exit_code();
    if matches!(
        err,
        CliError::Rendered { .. } | CliError::RenderedExit { .. }
    ) {
        return ExitCode::from(exit);
    }
    let render_info = match format {
        Format::Human => human_render_info_for(err),
        Format::Json => render_info_for(err),
    };
    let hint = hint_for(err, render_info.as_ref());

    match format {
        Format::Json => {
            let json = json_error_string(err, exit, hint);
            println!("{json}");
        }
        Format::Human => {
            let summary = match render_info {
                Some(info) => info.summary.to_string(),
                None => err.to_string(),
            };
            let raw = err.to_string();
            let mut out = std::io::stderr();
            // Prefer the friendly summary from the `render_error`
            // table so users see a clear English error message instead
            // of the daemon's terse machine-oriented message. Fall back to
            // whatever the wrapped error renders for transport /
            // setup failures that have no `ErrorCode`.
            let _ = writeln!(out, "error: {summary}");
            if err.code() == Some(ErrorCode::DialogPending)
                && let Some(data) = err.data()
            {
                let _ = writeln!(
                    out,
                    "{}",
                    serde_json::to_string_pretty(data).unwrap_or_default()
                );
            }
            if let Some(extras) = extras
                && let Err(e) = extras.write_extras(&mut out)
            {
                let _ = writeln!(out, "(failed to render extras: {e})");
            }
            write_observed_change(&mut out, err);
            write_human_hint(&mut out, err, hint);
            // When the wrapped daemon message adds context the
            // summary hides ("session reservation vanished before
            // commit", a CDP description, etc.), surface it on a
            // `details:` line so power users still see it without
            // burying the friendly summary.
            if err.code().is_some() && !raw.is_empty() && raw != summary {
                let _ = writeln!(out, "details: {raw}");
            }
        }
    }
    ExitCode::from(exit)
}

/// Test-only helper that writes the same human-mode output [`render`]
/// would emit to stderr into a string. Used by `bsk session start`'s
/// I3 unit tests to lock in the "summary → extras → hint → details"
/// order without redirecting the real stderr.
#[cfg(test)]
pub(crate) fn render_human_to_string(err: &CliError, extras: Option<&dyn RenderExtras>) -> String {
    let mut buf: Vec<u8> = Vec::new();
    if matches!(
        err,
        CliError::Rendered { .. } | CliError::RenderedExit { .. }
    ) {
        return String::new();
    }
    let render_info = human_render_info_for(err);
    let summary = match render_info {
        Some(info) => info.summary.to_string(),
        None => err.to_string(),
    };
    let hint = hint_for(err, render_info.as_ref());
    let _ = writeln!(buf, "error: {summary}");
    if let Some(extras) = extras
        && let Err(e) = extras.write_extras(&mut buf)
    {
        let _ = writeln!(buf, "(failed to render extras: {e})");
    }
    write_observed_change(&mut buf, err);
    write_human_hint(&mut buf, err, hint);
    let raw = err.to_string();
    if err.code().is_some() && !raw.is_empty() && raw != summary {
        let _ = writeln!(buf, "details: {raw}");
    }
    String::from_utf8(buf).unwrap_or_default()
}

// Keep the extension's specific recovery instructions. Older extensions do
// not explain how the human state header maps to the observation argument.
fn write_human_hint(out: &mut dyn std::io::Write, err: &CliError, hint: Option<&str>) {
    if let Some(h) = hint {
        let _ = writeln!(out, "hint: {h}");
    }
    if let Some(data) = err.data()
        && data["recovery"].is_string()
        && matches!(
            data["reason"].as_str(),
            Some("observation_required" | "observation_changed")
        )
        && hint.is_none_or(|h| !h.contains("obs=oN"))
    {
        let _ = writeln!(
            out,
            "CLI: use the current obs=oN as --observation oN. If the page changed or you lack the VOM, inspect `bsk sync --find '<text>'` first."
        );
    }
}

/// Write the `observed:` line for an evidence refusal that carries the
/// extension's structured diagnosis (`data.observed_change` /
/// `data.observed_changes`). JSON and MCP callers already receive those fields;
/// human output used to show only the generic refusal sentence.
fn write_observed_change(out: &mut dyn std::io::Write, err: &CliError) {
    if let Some(data) = err.data()
        && let Some(line) = render_error::observed_change_line(data)
    {
        let _ = writeln!(out, "{line}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_invalid_params_show_the_specific_error_in_human_mode() {
        let err = CliError::invalid_params(anyhow::anyhow!("step 1: use fill TARGET VALUE"));
        assert_eq!(
            render_human_to_string(&err, None),
            "error: step 1: use fill TARGET VALUE\n"
        );
        assert_eq!(err.code(), Some(ErrorCode::InvalidParams));
    }

    #[test]
    fn exit_code_matches_design_table() {
        // Mirror of `render_error::tests::exit_codes_match_design_table`
        // — keeps both call sites in lockstep with design §3.1.
        assert_eq!(exit_code_for(ErrorCode::InvalidParams), 1);
        assert_eq!(exit_code_for(ErrorCode::NotFound), 1);
        assert_eq!(exit_code_for(ErrorCode::PermissionDenied), 1);
        assert_eq!(exit_code_for(ErrorCode::NoBrowserConnected), 1);
        assert_eq!(exit_code_for(ErrorCode::MultipleBrowsersOnline), 1);
        assert_eq!(exit_code_for(ErrorCode::Unsupported), 1);

        assert_eq!(exit_code_for(ErrorCode::ProtocolError), 2);
        assert_eq!(exit_code_for(ErrorCode::Cancelled), 2);

        assert_eq!(exit_code_for(ErrorCode::CdpFailed), 3);
        assert_eq!(exit_code_for(ErrorCode::Timeout), 4);
        // Review I4: `unknown_method` is a version-mismatch symptom
        // and lives in the version-incompatibility bucket, not the
        // user-error bucket.
        assert_eq!(exit_code_for(ErrorCode::UnknownMethod), 5);
        assert_eq!(exit_code_for(ErrorCode::VersionTooOld), 5);
    }

    #[test]
    fn cli_error_from_rpc_preserves_code() {
        let rpc = RpcError {
            code: ErrorCode::NoBrowserConnected,
            message: "no browser".into(),
            data: None,
        };
        let cli = CliError::from_rpc(rpc);
        assert_eq!(cli.code(), Some(ErrorCode::NoBrowserConnected));
        assert_eq!(cli.exit_code(), 1);
    }

    #[test]
    fn cli_error_from_anyhow_is_protocol_level() {
        let any: CliError = anyhow::anyhow!("daemon unreachable").into();
        assert_eq!(any.code(), None);
        assert_eq!(any.exit_code(), 2);
    }

    #[test]
    fn rendered_error_uses_structured_exit_code() {
        let err = CliError::Rendered {
            code: ErrorCode::CdpFailed,
            message: "already rendered".into(),
        };
        assert_eq!(err.code(), Some(ErrorCode::CdpFailed));
        assert_eq!(err.exit_code(), 3);
    }

    #[test]
    fn rendered_exit_uses_command_specific_status_without_protocol_code() {
        let err = CliError::RenderedExit { exit_code: 1 };
        assert_eq!(err.code(), None);
        assert_eq!(err.exit_code(), 1);
    }

    /// Review I2: the `--json` payload must be flat at the top level.
    /// The previous shape nested everything under `"error"` which was
    /// awkward for shell scripts (`jq -r '.error.code'`) and contradicted
    /// the design's wire-level naming.
    #[test]
    fn json_error_shape_is_flat() {
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::MultipleBrowsersOnline,
            message: "more than one browser".into(),
            data: Some(serde_json::json!({"browsers": [{"instance_id": "alpha"}]})),
        });
        let exit = cli.exit_code();
        let hint = hint_for(&cli, render_info_for(&cli).as_ref());
        let json = json_error_string(&cli, exit, hint);
        let parsed: serde_json::Value =
            serde_json::from_str(&json).expect("--json output must parse");
        assert_eq!(
            parsed.get("code"),
            Some(&serde_json::json!("multiple_browsers_online"))
        );
        assert_eq!(parsed.get("exit_code"), Some(&serde_json::json!(1)));
        assert_eq!(
            parsed.get("message"),
            Some(&serde_json::json!("more than one browser"))
        );
        assert!(
            parsed.get("hint").and_then(|v| v.as_str()).is_some(),
            "every code in the table provides a hint today"
        );
        assert_eq!(
            parsed.get("data"),
            Some(&serde_json::json!({"browsers": [{"instance_id": "alpha"}]}))
        );
        assert!(
            parsed.get("error").is_none(),
            "the deprecated `error` envelope must not appear in --json output"
        );
    }

    #[test]
    fn json_error_shape_omits_data_and_code_for_local_failures() {
        let local: CliError = anyhow::anyhow!("daemon unreachable").into();
        let exit = local.exit_code();
        let hint = hint_for(&local, render_info_for(&local).as_ref()).or(Some(
            "is the daemon running? try `bsk daemon start` or `bsk status`",
        ));
        let json = json_error_string(&local, exit, hint);
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.get("code"), Some(&serde_json::Value::Null));
        assert!(
            parsed.get("data").is_none(),
            "no data field for local failures"
        );
        assert_eq!(parsed.get("exit_code"), Some(&serde_json::json!(2)));
        assert_eq!(
            parsed.get("message"),
            Some(&serde_json::json!("daemon unreachable"))
        );
    }

    #[test]
    fn startup_recovery_survives_contexts_in_human_and_json_output() {
        use crate::daemon::start_error::DaemonStartFailure;

        assert_ne!(
            DaemonStartFailure::AutoStartDisabled.hint(),
            DaemonStartFailure::IndependentStartFailed.hint()
        );
        for (failure, recovery_action) in [
            (
                DaemonStartFailure::AutoStartDisabled,
                "restore the daemon in its owning environment with its original configuration",
            ),
            (
                DaemonStartFailure::IndependentStartFailed,
                "use `bsk daemon start --foreground` in a persistent host task",
            ),
            (
                DaemonStartFailure::BreakawayUnverified,
                "check access to the bsk executable",
            ),
            (
                DaemonStartFailure::ProcessCreationDenied,
                "check access to the bsk executable",
            ),
            (
                DaemonStartFailure::PartialBreakaway,
                "use `bsk daemon start --foreground` in a persistent host task",
            ),
            (DaemonStartFailure::ResumeFailed, "retry `bsk daemon start`"),
        ] {
            let error = anyhow::Error::new(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "startup fixture cause",
            ))
            .context(failure)
            .context("automatic daemon startup failed")
            .context("ensure daemon is running");
            let cli = CliError::Local(error);
            let hint = hint_for(&cli, render_info_for(&cli).as_ref());
            assert_eq!(hint, Some(failure.hint()));
            let json: serde_json::Value =
                serde_json::from_str(&json_error_string(&cli, cli.exit_code(), hint)).unwrap();
            assert!(json["code"].is_null());
            assert_eq!(json["exit_code"], 2);
            assert_eq!(json["hint"], failure.hint());
            assert!(
                json["message"]
                    .as_str()
                    .unwrap()
                    .contains("startup fixture cause")
            );
            // Message-only consumers must still receive an actionable recovery step.
            assert!(json["message"].as_str().unwrap().contains(recovery_action));
            assert!(!json.to_string().contains("run_in_background"));
            assert!(json.get("data").is_none());
            let human = render_human_to_string(&cli, None);
            assert!(human.contains("startup fixture cause"));
            assert!(human.contains(recovery_action));
            assert!(!human.contains("run_in_background"));
            assert!(human.contains(&format!("hint: {}", failure.hint())));
            assert!(!human.contains("try `bsk daemon start` or `bsk status`"));
        }
    }

    #[test]
    fn ordinary_local_errors_keep_their_existing_hint() {
        use crate::daemon::start_error::DaemonStartFailure;

        // Even identical wording must not classify an untyped error as startup recovery.
        let cli = CliError::Local(anyhow::anyhow!(
            DaemonStartFailure::AutoStartDisabled.to_string()
        ));
        assert_eq!(
            hint_for(&cli, None),
            Some("is the daemon running? try `bsk daemon start` or `bsk status`")
        );
    }

    #[test]
    fn permission_denied_element_not_visible_renders_geometry_hint() {
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::PermissionDenied,
            message: "element not visible (no content quads)".into(),
            data: Some(serde_json::json!({ "reason": "element_not_visible" })),
        });
        let stderr = render_human_to_string(&cli, None);
        assert!(stderr.contains("target element has no visible geometry"));
        assert!(stderr.contains("rerun snapshot"));
        assert!(!stderr.contains("Agent Window sandbox"));
        assert!(!stderr.contains("tab borrow"));
        assert!(stderr.contains("details: element not visible"));
    }

    #[test]
    fn permission_denied_agent_window_scope_keeps_sandbox_hint() {
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::PermissionDenied,
            message: "click can only act on tabs inside the Agent Window".into(),
            data: Some(serde_json::json!({ "reason": "agent_window_scope" })),
        });
        let stderr = render_human_to_string(&cli, None);
        assert!(stderr.contains("operation denied by the Agent Window sandbox"));
        assert!(stderr.contains("tab borrow"));
    }

    #[test]
    fn not_found_ref_uses_observe_hint_in_json() {
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::NotFound,
            message: "ref @e99 unknown for tab 7".into(),
            data: Some(serde_json::json!({ "reason": "ref_not_found" })),
        });
        let exit = cli.exit_code();
        let hint = hint_for(&cli, render_info_for(&cli).as_ref());
        let json = json_error_string(&cli, exit, hint);
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed.get("code"), Some(&serde_json::json!("not_found")));
        assert!(
            parsed
                .get("hint")
                .and_then(|v| v.as_str())
                .unwrap()
                .contains("bsk observe")
        );
        assert!(
            !parsed
                .get("hint")
                .and_then(|v| v.as_str())
                .unwrap()
                .contains("bsk browsers")
        );
    }

    #[test]
    fn not_found_selector_uses_selector_hint_in_json() {
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::NotFound,
            message: "selector .missing did not match".into(),
            data: Some(serde_json::json!({ "reason": "selector_not_found" })),
        });
        let exit = cli.exit_code();
        let hint = hint_for(&cli, render_info_for(&cli).as_ref());
        let json = json_error_string(&cli, exit, hint);
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert!(
            parsed
                .get("hint")
                .and_then(|v| v.as_str())
                .unwrap()
                .contains("CSS selector")
        );
    }
    #[test]
    fn pre_input_errors_keep_their_diagnostics_without_a_readiness_reason() {
        for (code, message) in [
            (ErrorCode::Cancelled, "click aborted"),
            (
                ErrorCode::InvalidParams,
                "click_count must be greater than zero",
            ),
            (ErrorCode::CdpFailed, "action geometry query failed"),
        ] {
            let cli = CliError::from_rpc(RpcError {
                code,
                message: message.into(),
                data: Some(serde_json::json!({"effect_state": "none"})),
            });
            let human = render_human_to_string(&cli, None);
            assert!(human.contains(message));
            assert!(!human.contains("did not become ready"));
            assert!(!human.contains("observe the page again before retrying"));
        }
    }

    #[test]
    fn unknown_input_keeps_the_original_message_in_human_and_json_output() {
        let message = "visual target changed after the first click";
        let cli = CliError::from_rpc(RpcError {
            code: ErrorCode::NotFound,
            message: message.into(),
            data: Some(
                serde_json::json!({"reason": "input_outcome_unknown", "effect_state": "unknown"}),
            ),
        });
        let human = render_human_to_string(&cli, None);
        assert!(human.contains("do not repeat the input"));
        assert!(human.contains(&format!("details: {message}")));
        let json: serde_json::Value = serde_json::from_str(&json_error_string(
            &cli,
            cli.exit_code(),
            hint_for(&cli, render_info_for(&cli).as_ref()),
        ))
        .unwrap();
        assert_eq!(json["message"], message);
        assert_eq!(json["data"]["effect_state"], "unknown");
    }
    #[test]
    fn action_recovery_overrides_the_generic_permission_hint() {
        let error = CliError::from_rpc(bsk_protocol::RpcError {
            code: ErrorCode::PermissionDenied,
            message: "Expected price $12; found $15".into(),
            data: Some(serde_json::json!({
                "reason": "precondition_failed", "phase": "preflight", "effect_state": "none",
                "target": "#price", "field": "text", "expected": "$12", "actual": "$15",
                "recovery": "Read the changed price and decide whether to continue."
            })),
        });
        let hint = hint_for(&error, render_info_for(&error).as_ref());
        assert_eq!(
            hint,
            Some("Read the changed price and decide whether to continue.")
        );
        let rendered: serde_json::Value =
            serde_json::from_str(&json_error_string(&error, 1, hint)).unwrap();
        assert_eq!(rendered["data"]["expected"], "$12");
        assert_eq!(rendered["data"]["effect_state"], "none");
    }

    #[test]
    fn human_evidence_refusal_names_the_observed_difference() {
        let err = CliError::from_rpc(RpcError {
            code: ErrorCode::PermissionDenied,
            message: "The action's observed content changed; synchronize and replan".into(),
            data: Some(serde_json::json!({
                "reason": "cooperation_sync_required",
                "effect_state": "none",
                "observed_change": {
                    "part": "media",
                    "change": "changed",
                    "scope": "form",
                    "phase": "decision",
                    "role": "slider",
                    "name": "Preview progress",
                    "field": "value",
                    "before": "12%",
                    "after": "13%"
                },
                "observed_changes": {"changed": 2, "added": 0, "removed": 1}
            })),
        });
        let human = render_human_to_string(&err, None);
        assert!(
            human.contains(
                "observed: part=media change=changed scope=form phase=decision role=\"slider\" \
                 name=\"Preview progress\" field=\"value\" before=\"12%\" after=\"13%\" \
                 (changed=2 added=0 removed=1)"
            ),
            "{human}"
        );
        assert!(human.contains("hint:"));
        assert!(human.contains("details: The action's observed content changed"));
        // The diagnosis is printed before the hint so it is not buried.
        assert!(human.find("observed:").unwrap() < human.find("hint:").unwrap());
        // JSON callers keep receiving the raw structured fields.
        let json = mcp_json_error_value(&err);
        assert_eq!(json["data"]["observed_change"]["field"], "value");
        assert_eq!(json["data"]["observed_changes"]["changed"], 2);
    }

    #[test]
    fn human_observation_hint_keeps_the_extensions_recovery() {
        let err = CliError::from_rpc(RpcError {
            code: ErrorCode::PermissionDenied,
            message: "Missing observation".into(),
            data: Some(serde_json::json!({
                "reason":"observation_required", "recovery":"Inspect the current tab.",
            })),
        });
        let human = render_human_to_string(&err, None);
        assert!(human.contains("Inspect the current tab."));
        assert!(human.contains("obs=oN as --observation oN"));
        assert!(!mcp_json_error_value(&err).to_string().contains("obs=oN"));
    }

    #[test]
    fn human_errors_without_evidence_diagnosis_stay_concise() {
        let err = CliError::from_rpc(RpcError {
            code: ErrorCode::PermissionDenied,
            message: "The action's observed content changed; synchronize and replan".into(),
            data: Some(serde_json::json!({
                "reason": "cooperation_sync_required",
                "effect_state": "none"
            })),
        });
        let human = render_human_to_string(&err, None);
        assert!(!human.contains("observed:"), "{human}");
    }
}

#[cfg(test)]
mod action_timeout_render_tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn cli_and_mcp_preserve_timeout_evidence_without_blind_retry_advice() {
        for effect in ["none", "unknown", "committed"] {
            let data = serde_json::json!({
                "reason": "action_deadline",
                "phase": "execution",
                "effect_state": effect,
                "operation": "tool.fill"
            });
            let error = CliError::from_rpc(RpcError {
                code: ErrorCode::Timeout,
                message: "tool RPC timed out after 400ms".into(),
                data: Some(data.clone()),
            });
            let mcp = mcp_json_error_value(&error);
            let render_info = render_info_for(&error);
            let cli: serde_json::Value = serde_json::from_str(&json_error_string(
                &error,
                error.exit_code(),
                hint_for(&error, render_info.as_ref()),
            ))
            .unwrap();
            assert_eq!(cli["code"], mcp["code"]);
            assert_eq!(cli["message"], mcp["message"]);
            assert_eq!(cli["exit_code"], mcp["exit_code"]);
            assert_eq!(cli["data"], mcp["data"]);
            assert_eq!(cli["data"], data);
            assert_eq!(cli["exit_code"], 4);
            let cli_hint = cli["hint"].as_str().unwrap();
            assert!(cli_hint.contains("inspect the application result"));
            assert!(cli_hint.contains("synchronize"));
            assert!(cli_hint.contains("do not replay"));
            assert!(!cli_hint.contains("retry the command"));
            let mcp_hint = mcp["hint"].as_str().unwrap();
            assert!(mcp_hint.contains("inspect the application result"));
            assert!(mcp_hint.contains("bsk_session(action='sync')"));
            assert!(mcp_hint.contains("do not replay"));
            assert!(!mcp_hint.contains("retry the command"));
        }
    }

    #[test]
    fn mcp_upload_denials_surface_the_extensions_recovery() {
        let recovery = "If file access is already enabled, request a manual upload.";
        for (reason, phase) in [
            ("set_file_input_failed", "set_files"),
            ("file_drop_failed", "drag_enter"),
        ] {
            let err = CliError::from_rpc(RpcError {
                code: ErrorCode::CdpFailed,
                message: "Not allowed".into(),
                data: Some(serde_json::json!({
                    "reason": reason, "phase": phase, "effect_state": "none",
                    "recovery": recovery,
                })),
            });
            let payload = mcp_json_error_value(&err);
            assert_eq!(payload["hint"], recovery, "{reason}");
            assert_eq!(payload["data"]["recovery"], recovery);
        }
    }

    #[test]
    fn mcp_upload_keeps_native_hints_for_uncertain_or_undiagnosed_drops() {
        for (phase, effect, recovery) in [
            ("drop", "unknown", Some("Inspect the page before retrying.")),
            ("drag_enter", "unknown", Some("Check the page.")),
            ("drag_enter", "none", None),
            ("drag_enter", "none", Some("  ")),
        ] {
            let err = CliError::from_rpc(RpcError {
                code: ErrorCode::CdpFailed,
                message: "File drop failed".into(),
                data: Some(serde_json::json!({
                    "reason": "file_drop_failed", "phase": phase, "effect_state": effect,
                    "recovery": recovery,
                })),
            });
            let payload = mcp_json_error_value(&err);
            assert!(payload["hint"].as_str().unwrap().contains("bsk_inspect"));
        }
    }

    #[test]
    fn mcp_error_preserves_tool_neutral_recovery_while_sanitizing_local_file_flags() {
        let read_recovery = "Inspect the current document and target. Use read/extract for data and explicit expect conditions before input.";
        let read_err = CliError::from_rpc(RpcError {
            code: ErrorCode::InvalidParams,
            message: "read requires selector or ref".into(),
            data: Some(serde_json::json!({
                "reason": "read_params_invalid",
                "phase": "read",
                "effect_state": "none",
                "recovery": read_recovery,
            })),
        });
        let read_mcp = mcp_json_error_value(&read_err);
        assert_eq!(read_mcp["hint"].as_str(), Some(read_recovery));

        let file_err = crate::cli::download::output_exists(Path::new("/tmp/already-there.png"));
        let file_mcp = mcp_json_error_value(&file_err);
        let file_hint = file_mcp["hint"].as_str().unwrap();
        assert!(file_hint.contains("overwrite=true"));
        assert!(!file_hint.contains("--out"));
        assert!(!file_hint.contains("--overwrite"));
    }
}
