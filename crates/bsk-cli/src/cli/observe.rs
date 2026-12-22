//! `bsk observe` — semantic VOM observation with bounded perception probes.

use std::path::PathBuf;

use anyhow::Context;
use bsk_protocol::Method;
use bsk_protocol::tools::{ObserveParams, ObserveResult};
use clap::Args;

use crate::cli::TOOL_IPC_TIMEOUT;
use crate::cli::dialogs::print_dialog_summaries;
use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{CliError, Format};

#[derive(Debug, Clone, Args)]
pub struct ObserveArgs {
    /// Include page-provided WebMCP tool descriptors (Chromium, current document).
    #[arg(long, conflicts_with = "cursor")]
    pub webmcp: bool,
    /// Continue the same observation. Use current refs before continuing.
    #[arg(long, conflicts_with_all = ["max_depth", "probe_hover", "debug_surfaces"])]
    pub cursor: Option<String>,
    /// Session id (omit to resolve via caller scope).
    #[arg(long)]
    pub session: Option<String>,

    /// Explicit caller scope name for multi-agent isolation.
    #[arg(long)]
    pub scope: Option<String>,

    /// Target tab. Defaults to the Agent Window's active tab.
    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    /// Cap on VOM tree depth before truncating.
    #[arg(long = "max-depth")]
    pub max_depth: Option<u32>,

    /// Soft cap on rendered tokens (estimated; CJK-aware; 0 = unbounded capture).
    #[arg(long = "max-tokens")]
    pub max_tokens: Option<u32>,

    /// Skip folding. Text over 8 KiB uses a line index. Use --json for the original capture.
    #[arg(long)]
    pub full: bool,

    /// Include conditional surface probe diagnostics in JSON output.
    #[arg(long = "debug-surfaces")]
    pub debug_surfaces: bool,

    /// Actively hover page controls to reveal hover-only menus and tooltips.
    /// Costs seconds of wall clock and touches the live page, so it is off
    /// unless a static observation looks like it is missing hover content.
    #[arg(long = "probe-hover")]
    pub probe_hover: bool,
}

pub fn dispatch(
    args: ObserveArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;
    run(info.sock_path, &op_ctx, args, format)
}

fn run(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    args: ObserveArgs,
    format: Format,
) -> Result<(), CliError> {
    let has_cursor = args.cursor.is_some();
    let params = ObserveParams {
        webmcp: args.webmcp.then_some(true),
        cursor: args.cursor,
        session_id: args.session.unwrap_or_default(),
        tab_id: args.tab_id,
        max_depth: args.max_depth,
        max_tokens: if has_cursor && args.max_tokens == Some(0) {
            Some(0)
        } else {
            crate::cli::effective_max_tokens(args.max_tokens)
        },
        debug_surfaces: args.debug_surfaces,
        probe_hover: args.probe_hover,
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
    };
    let reply: ObserveResult = call(sock, ctx, params)?;
    match format {
        Format::Json => {
            let json = serde_json::to_string_pretty(&reply)
                .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?;
            println!("{json}");
        }
        Format::Human => {
            if reply.text.is_empty() {
                println!("(empty observation — page may still be loading)");
            } else {
                let compact = !args.full
                    && args.max_tokens.is_none()
                    && !reply.truncated
                    && !has_cursor
                    && reply.next_cursor.is_none();
                crate::cli::cooperate::line_view::print_capture(&reply.text, compact);
            }
            if reply.truncated && reply.next_cursor.is_none() {
                eprintln!(
                    "warning: observation truncated (refs={}, tab={}). Increase --max-depth / --max-tokens if needed.",
                    reply.ref_count, reply.tab_id
                );
            }
            if let Some(tools) = &reply.webmcp {
                let label = if reply.webmcp_truncated == Some(true) {
                    "WebMCP (untrusted page metadata, truncated)"
                } else {
                    "WebMCP (untrusted page metadata)"
                };
                println!(
                    "{label}: {}",
                    serde_json::to_string(tools).map_err(|e| CliError::Local(e.into()))?
                );
            } else if reply.webmcp_truncated == Some(true) {
                println!("WebMCP: page tools omitted (exceeded 32 tools / 32 KiB limit)");
            }
            if let Some(err) = &reply.webmcp_error {
                println!("WebMCP: {err}");
            }
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

fn call(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    params: ObserveParams,
) -> Result<ObserveResult, CliError> {
    ctx.call::<ObserveParams, ObserveResult>(
        sock,
        "observe",
        Method::ToolObserve,
        Some(params),
        TOOL_IPC_TIMEOUT,
    )
}

#[cfg(test)]
mod tests {
    use super::ObserveArgs;
    use clap::Parser;

    #[derive(Parser)]
    struct Command {
        #[command(flatten)]
        observe: ObserveArgs,
    }

    #[test]
    fn cursor_accepts_a_page_budget() {
        let parsed = Command::try_parse_from([
            "observe",
            "--session",
            "s1",
            "--cursor",
            "page-two",
            "--max-tokens",
            "100",
        ])
        .unwrap();
        assert_eq!(parsed.observe.cursor.as_deref(), Some("page-two"));
        assert_eq!(parsed.observe.max_tokens, Some(100));
    }

    #[test]
    fn cursor_cannot_change_capture_options() {
        for option in ["--probe-hover", "--debug-surfaces", "--webmcp"] {
            assert!(
                Command::try_parse_from([
                    "observe",
                    "--session",
                    "s1",
                    "--cursor",
                    "page-two",
                    option,
                ])
                .is_err()
            );
        }
        assert!(
            Command::try_parse_from([
                "observe",
                "--session",
                "s1",
                "--cursor",
                "page-two",
                "--max-depth",
                "2",
            ])
            .is_err()
        );
    }
}
