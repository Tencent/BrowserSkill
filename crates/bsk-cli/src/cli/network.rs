//! `bsk network` — read buffered page network responses / failures.

use std::path::{Path, PathBuf};

use anyhow::Context;
use bsk_protocol::Method;
use bsk_protocol::tools::{NetworkEntry, NetworkEntryKind, NetworkParams, NetworkResult};
use clap::Args;
use serde_json::json;

use crate::cli::TOOL_IPC_TIMEOUT;
use crate::cli::atomic_output;
use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{CliError, Format};

const DEFAULT_CLI_NETWORK_LIMIT: u32 = 25;
const FILTER_SCAN_LIMIT: u32 = 200;
const DEFAULT_HUMAN_MAX_TEXT_CHARS: u32 = 240;
const NETWORK_HUMAN_BUDGET: usize = 8 * 1024;
const NETWORK_JSON_BUDGET: usize = 12 * 1024;

#[derive(Debug, Clone, Args)]
pub struct NetworkArgs {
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

    /// Maximum characters per URL / error text. Defaults to 240 in human mode (1000 with --json/--full); extension caps at 4096.
    #[arg(long = "max-text-chars", value_parser = clap::value_parser!(u32).range(1..))]
    pub max_text_chars: Option<u32>,

    /// Only include failed requests or responses with HTTP status >= 400.
    #[arg(long)]
    pub failed: bool,

    /// Case-insensitive URL substring filter applied to returned entries.
    #[arg(long)]
    pub url: Option<String>,

    /// Disable stdout size cap and compact limits.
    #[arg(long)]
    pub full: bool,

    /// Write full network output to this path instead of stdout.
    #[arg(long)]
    pub out: Option<PathBuf>,
}

pub fn dispatch(
    args: NetworkArgs,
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
    args: NetworkArgs,
    format: Format,
) -> Result<(), CliError> {
    let has_filter = args.failed || args.url.is_some();
    let limit = args.limit.or_else(|| {
        if has_filter {
            Some(FILTER_SCAN_LIMIT)
        } else if args.full || args.out.is_some() {
            None
        } else {
            Some(DEFAULT_CLI_NETWORK_LIMIT)
        }
    });
    let max_text_chars = args.max_text_chars.or_else(|| {
        if matches!(format, Format::Human) && !args.full && args.out.is_none() {
            Some(DEFAULT_HUMAN_MAX_TEXT_CHARS)
        } else {
            None
        }
    });
    let params = NetworkParams {
        session_id: args.session.clone().unwrap_or_default(),
        tab_id: args.tab_id,
        since: args.since,
        limit,
        max_text_chars,
        context_id: None,
    };
    let mut reply: NetworkResult = call(sock, ctx, params)?;
    if has_filter {
        filter_entries(&mut reply, args.failed, args.url.as_deref());
    }
    render(&reply, args.out.as_deref(), args.full, format)
}

fn filter_entries(reply: &mut NetworkResult, failed_only: bool, url_filter: Option<&str>) {
    let needle = url_filter.map(str::to_lowercase);
    reply.entries.retain(|entry| {
        if failed_only
            && entry.kind != NetworkEntryKind::Failure
            && !entry.status.is_some_and(|s| s >= 400)
        {
            return false;
        }
        if let Some(ref needle) = needle {
            let matches_url = entry
                .url
                .as_deref()
                .is_some_and(|u| u.to_lowercase().contains(needle));
            if !matches_url {
                return false;
            }
        }
        true
    });
}

fn call(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    params: NetworkParams,
) -> Result<NetworkResult, CliError> {
    ctx.call::<NetworkParams, NetworkResult>(
        sock,
        "network",
        Method::ToolNetwork,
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

fn cap_single_json_entry(entry: &NetworkEntry, budget: usize) -> NetworkEntry {
    let mut clipped = entry.clone();
    let field_budget = (budget / 2).max(256);
    if let Some(url) = clipped.url.as_deref() {
        let (slice, cut) = truncate_utf8(url, field_budget);
        if cut {
            clipped.url = Some(format!("{slice}…"));
            clipped.truncated = true;
        }
    }
    if let Some(err) = clipped.error_text.as_deref() {
        let (slice, cut) = truncate_utf8(err, field_budget / 2);
        if cut {
            clipped.error_text = Some(format!("{slice}…"));
            clipped.truncated = true;
        }
    }
    clipped.truncated = true;
    clipped
}

fn cap_json_reply(
    reply: &NetworkResult,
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
        let candidate = NetworkResult {
            tab_id: reply.tab_id,
            entries: reply.entries[..mid].to_vec(),
            next_since,
            truncated: true,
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
    let single = NetworkResult {
        tab_id: reply.tab_id,
        entries: vec![cap_single_json_entry(&reply.entries[0], budget)],
        next_since,
        truncated: true,
    };
    let encoded =
        serde_json::to_string(&single).map_err(|e| CliError::Local(anyhow::anyhow!(e)))?;
    Ok((encoded, 1, next_since, true))
}

fn render(
    reply: &NetworkResult,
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
                    text.push_str(&render_entry(entry));
                    text.push('\n');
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
                    cap_json_reply(reply, NETWORK_JSON_BUDGET)?;
                println!("{encoded}");
                if shown < total || clipped_first {
                    eprintln!(
                        "warning: network output capped at {} KiB (showing {shown}/{total} entries, next_since={next_since}); use --since {next_since}, --failed, --url <substr>, --out <file>, or --full.",
                        NETWORK_JSON_BUDGET / 1024
                    );
                }
            }
        }
        Format::Human => {
            let mut cli_truncated = false;
            if reply.entries.is_empty() {
                println!("(no network activity captured)");
            } else {
                let total = reply.entries.len();
                let mut bytes = 0usize;
                let mut shown = 0usize;
                let mut last_seq = reply.next_since;
                let mut clipped_first = false;
                for entry in &reply.entries {
                    let line = render_entry(entry);
                    if !full && shown > 0 && bytes + line.len() + 1 > NETWORK_HUMAN_BUDGET {
                        break;
                    }
                    if !full && bytes + line.len() + 1 > NETWORK_HUMAN_BUDGET {
                        let room = NETWORK_HUMAN_BUDGET.saturating_sub(bytes + 4);
                        let (slice, cut) = truncate_utf8(&line, room);
                        if cut {
                            println!("{slice}…");
                            clipped_first = true;
                        } else {
                            println!("{slice}");
                        }
                        shown += 1;
                        last_seq = entry.sequence;
                        break;
                    }
                    println!("{line}");
                    bytes += line.len() + 1;
                    shown += 1;
                    last_seq = entry.sequence;
                }
                if shown < total || clipped_first {
                    cli_truncated = true;
                    eprintln!(
                        "warning: network output capped at {} KiB (showing {shown}/{total} entries, next_since={last_seq}); use --since {last_seq}, --failed, --url <substr>, --out <file>, or --full.",
                        NETWORK_HUMAN_BUDGET / 1024
                    );
                }
            }
            if reply.truncated && !cli_truncated {
                eprintln!(
                    "warning: network output truncated (next_since={}). Use --since / --limit / --max-text-chars to request a different slice.",
                    reply.next_since
                );
            }
        }
    }
    Ok(())
}

fn render_entry(entry: &NetworkEntry) -> String {
    let method = entry.method.as_deref().unwrap_or("?");
    let url = entry.url.as_deref().unwrap_or("(unknown)");
    match entry.kind {
        NetworkEntryKind::Failure => {
            let err = entry.error_text.as_deref().unwrap_or("failed");
            format!("#{} FAILED {method} {url} - {err}", entry.sequence)
        }
        NetworkEntryKind::Response => {
            let status = entry
                .status
                .map(|s| s.to_string())
                .unwrap_or_else(|| "?".to_string());
            format!("#{} {status} {method} {url}", entry.sequence)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bsk_protocol::tools::NetworkEntryKind;

    #[test]
    fn human_failure_output_uses_ascii_and_displays_unknown_url() {
        let entry = NetworkEntry {
            sequence: 7,
            kind: NetworkEntryKind::Failure,
            method: Some("GET".into()),
            url: None,
            status: None,
            status_text: None,
            mime_type: None,
            resource_type: Some("Fetch".into()),
            error_text: Some("net::ERR_FAILED".into()),
            timestamp: None,
            truncated: false,
        };

        assert_eq!(
            render_entry(&entry),
            "#7 FAILED GET (unknown) - net::ERR_FAILED"
        );
    }

    #[test]
    fn json_cap_bounds_large_network_dumps_and_preserves_cursor() {
        let entries: Vec<NetworkEntry> = (1..=200)
            .map(|seq| NetworkEntry {
                sequence: seq,
                kind: NetworkEntryKind::Response,
                method: Some("GET".into()),
                url: Some(format!(
                    "https://shop.test/media/catalog/product/cache/{seq}/very-long-asset-name.jpg?token=abcdef1234567890"
                )),
                status: Some(200),
                status_text: Some("OK".into()),
                mime_type: Some("image/jpeg".into()),
                resource_type: Some("Image".into()),
                error_text: None,
                timestamp: Some(1_700_000_000.0 + seq as f64),
                truncated: false,
            })
            .collect();
        let reply = NetworkResult {
            tab_id: 7,
            entries,
            next_since: 200,
            truncated: false,
        };
        let (encoded, shown, next_since, clipped_first) =
            cap_json_reply(&reply, NETWORK_JSON_BUDGET).unwrap();
        assert!(!clipped_first);
        assert!(encoded.len() <= NETWORK_JSON_BUDGET);
        assert!(shown > 0 && shown < 200);
        assert_eq!(next_since, shown as u64);
        let parsed: NetworkResult = serde_json::from_str(&encoded).unwrap();
        assert_eq!(parsed.entries.len(), shown);
        assert_eq!(parsed.next_since, next_since);
        assert!(parsed.truncated);
    }

    #[test]
    fn filters_failed_and_url_entries() {
        let mut reply = NetworkResult {
            tab_id: 7,
            entries: vec![
                NetworkEntry {
                    sequence: 1,
                    kind: NetworkEntryKind::Response,
                    method: Some("GET".into()),
                    url: Some("https://shop.test/api/items".into()),
                    status: Some(200),
                    status_text: None,
                    mime_type: None,
                    resource_type: None,
                    error_text: None,
                    timestamp: None,
                    truncated: false,
                },
                NetworkEntry {
                    sequence: 2,
                    kind: NetworkEntryKind::Response,
                    method: Some("POST".into()),
                    url: Some("https://shop.test/api/cart".into()),
                    status: Some(500),
                    status_text: None,
                    mime_type: None,
                    resource_type: None,
                    error_text: None,
                    timestamp: None,
                    truncated: false,
                },
                NetworkEntry {
                    sequence: 3,
                    kind: NetworkEntryKind::Failure,
                    method: Some("GET".into()),
                    url: Some("https://cdn.test/img.png".into()),
                    status: None,
                    status_text: None,
                    mime_type: None,
                    resource_type: None,
                    error_text: Some("net::ERR_FAILED".into()),
                    timestamp: None,
                    truncated: false,
                },
            ],
            next_since: 3,
            truncated: false,
        };
        filter_entries(&mut reply, true, Some("API"));
        assert_eq!(reply.entries.len(), 1);
        assert_eq!(reply.entries[0].sequence, 2);
    }
}
