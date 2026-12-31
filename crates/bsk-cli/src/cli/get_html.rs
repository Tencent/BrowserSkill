//! `bsk get-html` — dump raw DOM HTML (M6.4). Optionally narrows to a
//! single subtree by `@eN` ref. Defaults its `--max-bytes` budget to
//! the bsk-protocol spec (`524288`) when the user does not override
//! it — the extension would otherwise apply the same default
//! locally.

use std::path::{Path, PathBuf};

use anyhow::Context;
use bsk_protocol::Method;
use bsk_protocol::tools::{GetHtmlParams, GetHtmlResult};
use clap::Args;

use crate::cli::TOOL_IPC_TIMEOUT;
use crate::cli::dialogs::print_dialog_summaries;
use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{CliError, Format};

#[derive(Debug, Clone, Args)]
pub struct GetHtmlArgs {
    /// Optional `@eN` ref from the last `bsk snapshot` (positional shortcut for `--ref`).
    #[arg(value_name = "REF", conflicts_with = "ref_")]
    pub ref_pos: Option<String>,

    /// Session id (omit to resolve via caller scope).
    #[arg(long)]
    pub session: Option<String>,

    /// Explicit caller scope name for multi-agent isolation.
    #[arg(long)]
    pub scope: Option<String>,

    /// Target tab. Defaults to the Agent Window's active tab.
    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    /// Optional `@eN` ref from the last `bsk snapshot`. Scopes the
    /// dump to the matching subtree.
    #[arg(long = "ref")]
    pub ref_: Option<String>,

    /// Maximum HTML bytes to return before truncation (defaults to 16 KiB in human stdout mode; 512 KiB with --out/--json/--max-bytes).
    #[arg(long = "max-bytes")]
    pub max_bytes: Option<u32>,

    /// Widen the 16 KiB human stdout default (human stdout is still capped at 32 KiB unless `--out`, `--max-bytes`, or `--json` is passed).
    #[arg(long)]
    pub full: bool,

    /// Write HTML to this path instead of stdout. With `--json`, stdout reports the
    /// path and sizes without the HTML.
    #[arg(long)]
    pub out: Option<PathBuf>,
}

const DEFAULT_HUMAN_HTML_MAX_BYTES: u32 = 16 * 1024;
const HUMAN_FULL_HTML_STDOUT_CAP: usize = 32 * 1024;

fn truncate_utf8(text: &str, max_bytes: usize) -> (&str, bool) {
    if text.len() <= max_bytes {
        return (text, false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (&text[..end], true)
}

pub fn dispatch(
    args: GetHtmlArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    if let Some(pos) = args.ref_pos.as_deref()
        && !crate::cli::interaction::looks_like_ref(pos)
    {
        return Err(CliError::invalid_params(anyhow::anyhow!(
            "bsk get-html accepts a snapshot ref (e.g. `bsk get-html @e5`), not CSS selector {pos:?}; use `bsk read --selector '<css>' --attr href` for CSS queries"
        )));
    }
    // The dump itself needs a live extension round trip; fail on an unusable
    // destination first, like `bsk download` and `bsk extract` do.
    if let Some(out) = args.out.as_deref() {
        crate::cli::atomic_output::preflight_destination(out)?;
    }
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;
    run(info.sock_path, &op_ctx, args, format)
}

fn run(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    args: GetHtmlArgs,
    format: Format,
) -> Result<(), CliError> {
    let max_bytes = args.max_bytes.or_else(|| {
        if matches!(format, Format::Human) && args.out.is_none() && !args.full {
            Some(DEFAULT_HUMAN_HTML_MAX_BYTES)
        } else {
            None
        }
    });
    let ref_ = args.ref_.clone().or_else(|| args.ref_pos.clone());
    let params = GetHtmlParams {
        session_id: args.session.clone().unwrap_or_default(),
        tab_id: args.tab_id,
        ref_,
        max_bytes,
        context_id: None,
    };
    let reply: GetHtmlResult = call(sock, ctx, params)?;
    if let Some(out) = &args.out {
        std::fs::write(out, reply.html.as_bytes())
            .with_context(|| format!("write HTML to {}", out.display()))
            .map_err(CliError::Local)?;
    }
    match format {
        Format::Json => {
            let json = serde_json::to_string_pretty(&json_reply(&reply, args.out.as_deref()))
                .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?;
            println!("{json}");
        }
        Format::Human => {
            if args.out.is_some() {
                println!(
                    "tab={} bytes={} truncated={}",
                    reply.tab_id, reply.byte_size, reply.truncated
                );
            } else {
                let (shown_html, stdout_capped) = if args.max_bytes.is_none()
                    && args.full
                    && reply.html.len() > HUMAN_FULL_HTML_STDOUT_CAP
                {
                    truncate_utf8(&reply.html, HUMAN_FULL_HTML_STDOUT_CAP)
                } else {
                    (reply.html.as_str(), false)
                };
                println!("{shown_html}");
                if stdout_capped {
                    eprintln!(
                        "warning: HTML stdout capped at {} of {} bytes to protect context size. Prefer `bsk read --selector '<css>' --attr href` or `bsk get-html --ref @eN`; pass `--out <file>`, `--max-bytes N`, or `--json` for the complete dump.",
                        shown_html.len(),
                        reply.byte_size
                    );
                } else if reply.truncated {
                    eprintln!(
                        "warning: HTML truncated to {} of {} bytes. Prefer `bsk read --selector '<css>' --attr href` or `bsk get-html --ref @eN`, or pass `--out <file>` / `--max-bytes N`.",
                        shown_html.len(),
                        reply.byte_size
                    );
                }
            }
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

fn call(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    params: GetHtmlParams,
) -> Result<GetHtmlResult, CliError> {
    ctx.call::<GetHtmlParams, GetHtmlResult>(
        sock,
        "get-html",
        Method::ToolGetHtml,
        Some(params),
        TOOL_IPC_TIMEOUT,
    )
}

/// JSON output. With `--out` the HTML lives only in the file, so stdout reports
/// where it went instead of repeating a payload that can be hundreds of KB.
fn json_reply(reply: &GetHtmlResult, out: Option<&Path>) -> serde_json::Value {
    let Some(out) = out else {
        return serde_json::to_value(reply).unwrap_or(serde_json::Value::Null);
    };
    let mut json = serde_json::json!({
        "tab_id": reply.tab_id,
        "path": out.to_string_lossy(),
        "written_bytes": reply.html.len(),
        "byte_size": reply.byte_size,
        "truncated": reply.truncated,
    });
    if !reply.dialogs.is_empty() {
        json["dialogs"] = serde_json::to_value(&reply.dialogs).unwrap_or_default();
    }
    json
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply() -> GetHtmlResult {
        GetHtmlResult {
            html: "<html><body>secret page body</body></html>".into(),
            truncated: true,
            byte_size: 343_001,
            tab_id: 7,
            dialogs: Vec::new(),
        }
    }

    #[test]
    fn json_with_out_reports_the_file_instead_of_the_html() {
        let json = json_reply(&reply(), Some(Path::new("/tmp/page.html")));
        assert_eq!(
            json,
            serde_json::json!({
                "tab_id": 7,
                "path": "/tmp/page.html",
                "written_bytes": 42,
                "byte_size": 343_001,
                "truncated": true,
            })
        );
        assert!(!json.to_string().contains("secret page body"));
    }

    #[test]
    fn json_without_out_still_returns_the_html() {
        let json = json_reply(&reply(), None);
        assert_eq!(json["html"], "<html><body>secret page body</body></html>");
        assert_eq!(json["byte_size"], 343_001);
    }
}
