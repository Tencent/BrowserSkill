//! `bsk console` — read buffered page console/log/exception messages.

use std::path::{Path, PathBuf};

use anyhow::Context;
use bsk_protocol::Method;
use bsk_protocol::tools::{ConsoleEntry, ConsoleParams, ConsoleResult};
use clap::Args;
use serde_json::json;

use crate::cli::TOOL_IPC_TIMEOUT;
use crate::cli::atomic_output;
use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{CliError, Format};

const DEFAULT_CLI_CONSOLE_LIMIT: u32 = 25;
const FILTER_SCAN_LIMIT: u32 = 200;
const DEFAULT_HUMAN_MAX_TEXT_CHARS: u32 = 300;
const CONSOLE_HUMAN_BUDGET: usize = 8 * 1024;
const CONSOLE_JSON_BUDGET: usize = 12 * 1024;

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

    /// Maximum number of entries to return. Defaults to 25 (50 with --full/--out); extension caps at 200.
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..))]
    pub limit: Option<u32>,

    /// Maximum characters per entry text. Defaults to 300 in human mode (1000 with --json/--full); extension caps at 4096.
    #[arg(long = "max-text-chars", value_parser = clap::value_parser!(u32).range(1..))]
    pub max_text_chars: Option<u32>,

    /// Include structured stack frames in JSON/human output.
    #[arg(long = "include-stack", default_value_t = false)]
    pub include_stack: bool,

    /// Include browser-level console messages (Firefox enhanced mode).
    #[arg(long = "include-browser", default_value_t = false)]
    pub include_browser: bool,

    /// Case-insensitive level filter (e.g. `error`, `warning`, `log`).
    #[arg(long)]
    pub level: Option<String>,

    /// Disable stdout size cap and compact limits.
    #[arg(long)]
    pub full: bool,

    /// Write full console output to this path instead of stdout.
    #[arg(long)]
    pub out: Option<PathBuf>,
}

pub fn dispatch(
    args: ConsoleArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    if let Some(out) = args.out.as_deref() {
        atomic_output::preflight_new_destination(out)?;
    }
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
    let has_filter = args.level.is_some();
    let limit = args.limit.or_else(|| {
        if has_filter {
            Some(FILTER_SCAN_LIMIT)
        } else if args.full || args.out.is_some() {
            None
        } else {
            Some(DEFAULT_CLI_CONSOLE_LIMIT)
        }
    });
    let max_text_chars = args.max_text_chars.or_else(|| {
        if matches!(format, Format::Human) && !args.full && args.out.is_none() {
            Some(DEFAULT_HUMAN_MAX_TEXT_CHARS)
        } else {
            None
        }
    });
    let params = ConsoleParams {
        session_id: args.session.clone().unwrap_or_default(),
        tab_id: args.tab_id,
        since: args.since,
        limit,
        max_text_chars,
        include_stack: args.include_stack.then_some(true),
        include_browser: args.include_browser.then_some(true),
        context_id: None,
    };
    let mut reply: ConsoleResult = call(sock, ctx, params)?;
    if let Some(ref level) = args.level {
        let wanted = level.to_lowercase();
        reply
            .entries
            .retain(|entry| entry.level.to_lowercase() == wanted);
    }
    render(&reply, args.out.as_deref(), args.full, format)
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

fn truncate_utf8(s: &str, max_bytes: usize) -> (&str, bool) {
    if s.len() <= max_bytes {
        return (s, false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (&s[..end], true)
}

fn cap_single_json_entry(entry: &ConsoleEntry, budget: usize) -> ConsoleEntry {
    let mut clipped = entry.clone();
    let text_budget = (budget / 2).max(256);
    let (slice, cut) = truncate_utf8(&clipped.text, text_budget);
    if cut {
        clipped.text = format!("{slice}…");
    }
    if clipped.stack_trace.len() > 5 {
        clipped.stack_trace.truncate(5);
    }
    clipped.truncated = true;
    clipped
}

fn cap_json_reply(
    reply: &ConsoleResult,
    budget: usize,
) -> Result<(String, usize, u64, bool), CliError> {
    let full = serde_json::to_string(reply).map_err(|e| CliError::Local(anyhow::anyhow!(e)))?;
    if full.len() <= budget || reply.entries.is_empty() {
        return Ok((full, reply.entries.len(), reply.next_since, false));
    }
    let mut lo = 1usize;
    let mut hi = reply.entries.len();
    let mut best: Option<(String, usize, u64)> = None;
    while lo <= hi {
        let mid = lo + (hi - lo) / 2;
        let next_since = reply.entries[mid - 1].sequence;
        let candidate = ConsoleResult {
            tab_id: reply.tab_id,
            entries: reply.entries[..mid].to_vec(),
            next_since,
            truncated: true,
            degraded: reply.degraded,
            capture_started_at: reply.capture_started_at,
        };
        let encoded =
            serde_json::to_string(&candidate).map_err(|e| CliError::Local(anyhow::anyhow!(e)))?;
        if encoded.len() <= budget {
            best = Some((encoded, mid, next_since));
            lo = mid + 1;
        } else {
            hi = mid.saturating_sub(1);
        }
    }
    if let Some((encoded, shown, next_since)) = best {
        return Ok((encoded, shown, next_since, false));
    }
    let next_since = reply.entries[0].sequence;
    let single = ConsoleResult {
        tab_id: reply.tab_id,
        entries: vec![cap_single_json_entry(&reply.entries[0], budget)],
        next_since,
        truncated: true,
        degraded: reply.degraded,
        capture_started_at: reply.capture_started_at,
    };
    let encoded =
        serde_json::to_string(&single).map_err(|e| CliError::Local(anyhow::anyhow!(e)))?;
    Ok((encoded, 1, next_since, true))
}

fn format_entry_block(entry: &ConsoleEntry, max_stack_frames: Option<usize>) -> (String, bool) {
    let mut block = render_entry(entry);
    block.push('\n');
    let mut clipped_stack = false;
    let limit = max_stack_frames.unwrap_or(entry.stack_trace.len());
    for frame in entry.stack_trace.iter().take(limit) {
        let loc = render_location(frame.url.as_deref(), frame.line, frame.column);
        let name = frame.function_name.as_deref().unwrap_or("<anonymous>");
        block.push_str(&format!("  at {name} {loc}\n"));
    }
    if entry.stack_trace.len() > limit {
        clipped_stack = true;
        block.push_str(&format!(
            "  … {} more stack frames\n",
            entry.stack_trace.len() - limit
        ));
    }
    (block, clipped_stack)
}

fn render(
    reply: &ConsoleResult,
    out: Option<&Path>,
    full: bool,
    format: Format,
) -> Result<(), CliError> {
    if let Some(path) = out {
        let bytes = match format {
            Format::Json => {
                serde_json::to_vec_pretty(reply).map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
            }
            Format::Human => {
                let mut text = String::new();
                for entry in &reply.entries {
                    text.push_str(&format_entry_block(entry, None).0);
                }
                text.into_bytes()
            }
        };
        atomic_output::write_new_bytes(path, &bytes)?;
        match format {
            Format::Json => {
                let receipt = json!({
                    "tab_id": reply.tab_id,
                    "path": path.to_string_lossy(),
                    "written_bytes": bytes.len(),
                    "entries": reply.entries.len(),
                    "next_since": reply.next_since,
                    "truncated": reply.truncated,
                });
                println!(
                    "{}",
                    serde_json::to_string(&receipt).map_err(|e| CliError::Local(e.into()))?
                );
            }
            Format::Human => {
                println!(
                    "tab={} entries={} written_bytes={} next_since={} truncated={}",
                    reply.tab_id,
                    reply.entries.len(),
                    bytes.len(),
                    reply.next_since,
                    reply.truncated
                );
            }
        }
        return Ok(());
    }

    match format {
        Format::Json => {
            if full {
                let json = serde_json::to_string_pretty(reply)
                    .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?;
                println!("{json}");
            } else {
                let total = reply.entries.len();
                let (encoded, shown, next_since, clipped_first) =
                    cap_json_reply(reply, CONSOLE_JSON_BUDGET)?;
                println!("{encoded}");
                if shown < total || clipped_first {
                    eprintln!(
                        "warning: console output capped at {} KiB (showing {shown}/{total} entries, next_since={next_since}); use --since {next_since}, --level <lvl>, --out <file>, or --full.",
                        CONSOLE_JSON_BUDGET / 1024
                    );
                }
            }
        }
        Format::Human => {
            let mut cli_truncated = false;
            if reply.entries.is_empty() {
                println!("(no console messages captured)");
            } else {
                let total = reply.entries.len();
                let mut bytes = 0usize;
                let mut shown = 0usize;
                let mut last_seq = reply.next_since;
                let mut clipped = false;
                let stack_limit = (!full).then_some(5);
                for entry in &reply.entries {
                    let (block, stack_cut) = format_entry_block(entry, stack_limit);
                    if !full && shown > 0 && bytes + block.len() > CONSOLE_HUMAN_BUDGET {
                        break;
                    }
                    if !full && bytes + block.len() > CONSOLE_HUMAN_BUDGET {
                        let room = CONSOLE_HUMAN_BUDGET.saturating_sub(bytes + 4);
                        let (slice, cut) = truncate_utf8(&block, room);
                        if cut {
                            println!("{slice}…");
                            clipped = true;
                        } else {
                            print!("{slice}");
                        }
                        shown += 1;
                        last_seq = entry.sequence;
                        break;
                    }
                    clipped |= stack_cut;
                    print!("{block}");
                    bytes += block.len();
                    shown += 1;
                    last_seq = entry.sequence;
                }
                if shown < total || clipped {
                    cli_truncated = true;
                    eprintln!(
                        "warning: console output capped at {} KiB (showing {shown}/{total} entries, next_since={last_seq}); use --since {last_seq}, --level <lvl>, --out <file>, or --full.",
                        CONSOLE_HUMAN_BUDGET / 1024
                    );
                }
            }
            if reply.degraded == Some(true) {
                eprintln!(
                    "warning: browser-level console messages are unavailable in Firefox standard mode (degraded); run `bsk browser enhance --wait` for full logs."
                );
            }
            if reply.truncated && !cli_truncated {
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
