//! `bsk snapshot` — aria-tree snapshot of the Agent Window's active
//! tab (M6.3). Text format is human-readable with `@eN` refs the
//! agent feeds back into `bsk click`, `bsk fill`, etc.

use std::path::PathBuf;

use anyhow::Context;
use bsk_protocol::Method;
use bsk_protocol::tools::{SnapshotParams, SnapshotResult};
use clap::Args;

use crate::cli::TOOL_IPC_TIMEOUT;
use crate::cli::dialogs::print_dialog_summaries;
use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{CliError, Format};

#[derive(Debug, Clone, Args)]
pub struct SnapshotArgs {
    /// Include page-provided WebMCP tool descriptors (Chromium, current document).
    #[arg(long)]
    pub webmcp: bool,
    /// Session id (omit to resolve via caller scope).
    #[arg(long)]
    pub session: Option<String>,

    /// Explicit caller scope name for multi-agent isolation.
    #[arg(long)]
    pub scope: Option<String>,

    /// Target tab. Defaults to the Agent Window's active tab.
    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    /// Cap on aria-tree depth before truncating.
    #[arg(long = "max-depth")]
    pub max_depth: Option<u32>,

    /// Soft cap on rendered tokens (estimated; CJK-aware; 0 = unbounded capture).
    #[arg(long = "max-tokens")]
    pub max_tokens: Option<u32>,

    /// Skip folding. Text over 8 KiB uses a line index. Use --json for the original capture.
    #[arg(long)]
    pub full: bool,
}

pub fn dispatch(
    args: SnapshotArgs,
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
    args: SnapshotArgs,
    format: Format,
) -> Result<(), CliError> {
    let params = SnapshotParams {
        webmcp: args.webmcp.then_some(true),
        session_id: args.session.unwrap_or_default(),
        tab_id: args.tab_id,
        max_depth: args.max_depth,
        max_tokens: crate::cli::effective_max_tokens(args.max_tokens),
        context_id: None,
    };
    let reply: SnapshotResult = call(sock, ctx, params)?;
    match format {
        Format::Json => {
            let json = serde_json::to_string_pretty(&reply)
                .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?;
            println!("{json}");
        }
        Format::Human => {
            if reply.text.is_empty() {
                println!("(empty snapshot — page may still be loading)");
            } else {
                let compact = !args.full && args.max_tokens.is_none() && !reply.truncated;
                crate::cli::cooperate::line_view::print_capture(&reply.text, compact);
            }
            if reply.truncated {
                eprintln!(
                    "warning: snapshot truncated (refs={}, tab={}). Increase --max-depth / --max-tokens if needed.",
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
    params: SnapshotParams,
) -> Result<SnapshotResult, CliError> {
    ctx.call::<SnapshotParams, SnapshotResult>(
        sock,
        "snapshot",
        Method::ToolSnapshot,
        Some(params),
        TOOL_IPC_TIMEOUT,
    )
}
