//! `bsk console` — read buffered page console/log/exception messages.

use std::path::PathBuf;

use anyhow::Context;
use bsk_protocol::Method;
use bsk_protocol::tools::{ConsoleEntry, ConsoleParams, ConsoleResult};
use clap::Args;

use crate::cli::TOOL_IPC_TIMEOUT;
use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{CliError, Format};

#[derive(Debug, Clone, Args)]
pub struct ConsoleArgs {
    /// Session id (omit to resolve via caller scope).
    #[arg(long)]
    pub session: Option<String>,

    /// Explicit caller scope name for multi-agent isolation.
    #[arg(long)]
    pub scope: Option<String>,

    /// Target tab. Defaults to the Agent Window's active tab.
    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    /// Return entries with sequence greater than this cursor.
    #[arg(long)]
    pub since: Option<u64>,

    /// Maximum number of entries to return. Defaults to 50; extension caps at 200.
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
    pub limit: Option<u32>,

    /// Maximum characters per entry text. Defaults to 1000; extension caps at 4096.
    #[arg(long = "max-text-chars", value_parser = clap::value_parser!(u32).range(1..))]
    pub max_text_chars: Option<u32>,

    /// Include structured stack frames in JSON/human output.
    #[arg(long = "include-stack", default_value_t = false)]
    pub include_stack: bool,

    /// Include browser-level console messages (Firefox enhanced mode).
    #[arg(long = "include-browser", default_value_t = false)]
    pub include_browser: bool,
}

pub fn dispatch(
    args: ConsoleArgs,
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
    args: ConsoleArgs,
    format: Format,
) -> Result<(), CliError> {
    let params = ConsoleParams {
        session_id: args.session.unwrap_or_default(),
        tab_id: args.tab_id,
        since: args.since,
        limit: args.limit,
        max_text_chars: args.max_text_chars,
        include_stack: args.include_stack.then_some(true),
        include_browser: args.include_browser.then_some(true),
        context_id: None,
    };
    let reply: ConsoleResult = call(sock, ctx, params)?;
    render(&reply, format)
}

fn call(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    params: ConsoleParams,
) -> Result<ConsoleResult, CliError> {
    ctx.call::<ConsoleParams, ConsoleResult>(
        sock,
        "console",
        Method::ToolConsole,
        Some(params),
        TOOL_IPC_TIMEOUT,
    )
}

fn render(reply: &ConsoleResult, format: Format) -> Result<(), CliError> {
    match format {
        Format::Json => {
            let json = serde_json::to_string_pretty(reply)
                .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?;
            println!("{json}");
        }
        Format::Human => {
            if reply.entries.is_empty() {
                println!("(no console messages captured)");
            } else {
                for entry in &reply.entries {
                    println!("{}", render_entry(entry));
                    for frame in &entry.stack_trace {
                        let loc = render_location(frame.url.as_deref(), frame.line, frame.column);
                        let name = frame.function_name.as_deref().unwrap_or("<anonymous>");
                        println!("  at {name} {loc}");
                    }
                }
            }
            if reply.degraded == Some(true) {
                eprintln!(
                    "warning: browser-level console messages are unavailable in Firefox standard mode (degraded); run `bsk browser enhance --wait` for full logs."
                );
            }
            if reply.truncated {
                eprintln!(
                    "warning: console output truncated (next_since={}). Use --since / --limit / --max-text-chars to request a different slice.",
                    reply.next_since
                );
            }
        }
    }
    Ok(())
}

fn render_entry(entry: &ConsoleEntry) -> String {
    let loc = render_location(entry.url.as_deref(), entry.line, entry.column);
    if loc.is_empty() {
        format!(
            "#{} {} {} {}",
            entry.sequence,
            entry.level,
            entry.kind.as_str(),
            entry.text
        )
    } else {
        format!(
            "#{} {} {} {} {}",
            entry.sequence,
            entry.level,
            entry.kind.as_str(),
            loc,
            entry.text
        )
    }
}

fn render_location(url: Option<&str>, line: Option<i64>, column: Option<i64>) -> String {
    let Some(url) = url else {
        return String::new();
    };
    match (line, column) {
        (Some(line), Some(column)) => format!("{url}:{line}:{column}"),
        (Some(line), None) => format!("{url}:{line}"),
        _ => url.to_string(),
    }
}
