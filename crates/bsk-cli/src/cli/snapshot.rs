//! `bsk snapshot` — aria-tree snapshot of the Agent Window's active
//! tab (M6.3), or a single-file MHTML archive (`--mhtml`). Text format
//! is human-readable with `@eN` refs the agent feeds back into
//! `bsk click`, `bsk fill`, etc.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Context;
use bsk_protocol::Method;
use bsk_protocol::tools::{
    SnapshotMhtmlParams, SnapshotMhtmlResult, SnapshotParams, SnapshotResult,
};
use clap::Args;

use crate::cli::TOOL_IPC_TIMEOUT;
use crate::cli::atomic_output;
use crate::cli::dialogs::print_dialog_summaries;
use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{CliError, Format};

#[derive(Debug, Clone, Args)]
pub struct SnapshotArgs {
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

    /// Soft cap on rendered tokens (estimated; CJK-aware).
    #[arg(long = "max-tokens")]
    pub max_tokens: Option<u32>,

    /// Export the current tab as a single-file MHTML archive (`Page.captureSnapshot`).
    #[arg(long, conflicts_with_all = ["max_depth", "max_tokens"])]
    pub mhtml: bool,

    /// Output MHTML path (requires `--mhtml`). Defaults to `$TMPDIR/bsk-snapshot-<unix-ms>.mhtml`.
    #[arg(long, requires = "mhtml")]
    pub out: Option<PathBuf>,
}

pub fn dispatch(
    args: SnapshotArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    if args.mhtml
        && let Some(out) = args.out.as_deref()
    {
        atomic_output::preflight_destination(out)?;
    }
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
    if args.mhtml {
        return run_mhtml(sock, ctx, args, format);
    }
    let params = SnapshotParams {
        session_id: args.session.unwrap_or_default(),
        tab_id: args.tab_id,
        max_depth: args.max_depth,
        max_tokens: args.max_tokens,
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
                println!("{}", reply.text);
            }
            if reply.truncated {
                eprintln!(
                    "warning: snapshot truncated (refs={}, tab={}). Increase --max-depth / --max-tokens if needed.",
                    reply.ref_count, reply.tab_id
                );
            }
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

fn run_mhtml(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    args: SnapshotArgs,
    format: Format,
) -> Result<(), CliError> {
    let params = SnapshotMhtmlParams {
        session_id: args.session.unwrap_or_default(),
        tab_id: args.tab_id,
        context_id: None,
    };
    let reply: SnapshotMhtmlResult = ctx.call(
        sock,
        "snapshot-mhtml",
        Method::ToolSnapshotMhtml,
        Some(params),
        TOOL_IPC_TIMEOUT,
    )?;
    let out_path = args.out.unwrap_or_else(default_mhtml_out_path);
    let bytes = reply.data.as_bytes();
    atomic_output::write_bytes_atomically(&out_path, bytes, true, "mhtml")?;
    match format {
        Format::Json => {
            let mut json = serde_json::json!({
                "tab_id": reply.tab_id,
                "format": "mhtml",
                "path": out_path.to_string_lossy(),
                "byte_size": bytes.len(),
            });
            if !reply.dialogs.is_empty() {
                json["dialogs"] = serde_json::to_value(&reply.dialogs).unwrap_or_default();
            }
            println!(
                "{}",
                serde_json::to_string_pretty(&json).map_err(|e| CliError::Local(e.into()))?
            );
        }
        Format::Human => {
            println!("{}", out_path.display());
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

pub(crate) fn default_mhtml_out_path() -> PathBuf {
    let mut dir = std::env::temp_dir();
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    dir.push(format!("bsk-snapshot-{ts}.mhtml"));
    dir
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_mhtml_flags_validate_conflicts_and_requirements() {
        use clap::Parser;
        let parse = |extra: &[&str]| {
            let mut args = vec!["bsk", "snapshot", "--session", "s1"];
            args.extend_from_slice(extra);
            crate::cli::Cli::try_parse_from(args)
        };
        assert!(parse(&[]).is_ok());
        assert!(parse(&["--max-depth", "10", "--max-tokens", "500"]).is_ok());
        assert!(parse(&["--mhtml"]).is_ok());
        assert!(parse(&["--mhtml", "--out", "/tmp/page.mhtml"]).is_ok());
        // --out requires --mhtml
        assert!(parse(&["--out", "/tmp/page.mhtml"]).is_err());
        // --mhtml conflicts with --max-depth and --max-tokens
        assert!(parse(&["--mhtml", "--max-depth", "10"]).is_err());
        assert!(parse(&["--mhtml", "--max-tokens", "500"]).is_err());
    }

    #[test]
    fn default_mhtml_out_path_uses_tmpdir_and_mhtml_extension() {
        let p = default_mhtml_out_path();
        assert!(p.starts_with(std::env::temp_dir()));
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        assert!(name.starts_with("bsk-snapshot-"));
        assert!(name.ends_with(".mhtml"));
    }
}
