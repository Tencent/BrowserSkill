//! Bounded DOM reads: data parameters, never caller JavaScript.
use std::fmt::Write as _;
use std::path::{Path, PathBuf};

use super::{
    TOOL_IPC_TIMEOUT, atomic_output, business_rpc,
    ensure_daemon::ensure_daemon_optimistic as ensure_daemon,
    error::{CliError, Format},
};
use anyhow::Context;
use bsk_protocol::{
    Method,
    tools::{DomRead, ReadField, ReadItem, ReadParams, ReadResult},
};
use clap::Args;
use serde_json::{Value, json};

const READ_HUMAN_BUDGET: usize = 8 * 1024;
const READ_ITEM_MAX_CHARS: usize = 2_000;

#[derive(Debug, Clone, Args)]
pub struct ReadArgs {
    #[arg(long)]
    pub session: Option<String>,
    #[arg(long)]
    pub scope: Option<String>,
    #[arg(long)]
    pub tab_id: Option<i64>,
    /// CSS selector in the main document. Reads all matches, up to max-nodes.
    #[arg(long, conflicts_with = "ref_")]
    pub selector: Option<String>,
    /// Exact observed DOM ref, including iframe/shadow nodes. Never retargeted.
    #[arg(long = "ref", conflicts_with = "selector")]
    pub ref_: Option<String>,
    /// JSON array of {key, read, optional selector/attribute}. Reads: text, attribute,
    /// value, checked, exists. Default: [{"key":"text","read":"text"}]. No JavaScript.
    #[arg(long, conflicts_with = "attrs")]
    pub fields_json: Option<String>,
    /// Shorthand to read element text plus one or more HTML attributes (repeatable, e.g. `--attr href`).
    #[arg(long = "attr", value_name = "NAME", conflicts_with = "fields_json")]
    pub attrs: Vec<String>,
    #[arg(long, value_parser=clap::value_parser!(u32).range(1..=1000))]
    pub max_nodes: Option<u32>,
    #[arg(long, value_parser=clap::value_parser!(u32).range(1024..=1048576))]
    pub max_bytes: Option<u32>,
    #[arg(long, value_parser=clap::value_parser!(u32).range(100..=10000))]
    pub timeout_ms: Option<u32>,
    /// Disable compact terminal presentation cap and print full read output.
    #[arg(long)]
    pub full: bool,
    /// Write full JSON result to this path instead of stdout.
    #[arg(long)]
    pub out: Option<PathBuf>,
}

fn resolve_fields(
    fields_json: Option<&str>,
    attrs: &[String],
) -> Result<Option<Vec<ReadField>>, CliError> {
    if !attrs.is_empty() {
        let mut fields = vec![ReadField {
            key: "text".into(),
            read: DomRead::Text,
            selector: None,
            attribute: None,
        }];
        let mut seen = std::collections::HashSet::new();
        for raw in attrs {
            let attr = raw.trim();
            if attr.is_empty() {
                return Err(CliError::invalid_params(anyhow::anyhow!(
                    "--attr requires a non-empty attribute name"
                )));
            }
            if seen.insert(attr.to_owned()) {
                let key = if attr == "text" {
                    "attr_text".to_owned()
                } else {
                    attr.to_owned()
                };
                fields.push(ReadField {
                    key,
                    read: DomRead::Attribute,
                    selector: None,
                    attribute: Some(attr.to_owned()),
                });
            }
        }
        return Ok(Some(fields));
    }
    fields_json
        .map(serde_json::from_str)
        .transpose()
        .context("parse --fields-json as a DOM read field array")
        .map_err(CliError::invalid_params)
}

pub fn dispatch(
    args: ReadArgs,
    ctx: &business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    if let Some(out) = args.out.as_deref() {
        atomic_output::preflight_new_destination(out)?;
    }
    let fields = resolve_fields(args.fields_json.as_deref(), &args.attrs)?;
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;
    let params = ReadParams {
        session_id: args.session.unwrap_or_default(),
        tab_id: args.tab_id,
        context_id: None,
        selector: args.selector,
        ref_: args.ref_,
        fields,
        max_nodes: args.max_nodes,
        max_bytes: args.max_bytes,
        timeout_ms: args.timeout_ms,
    };
    let reply: ReadResult = op_ctx.call(
        info.sock_path,
        "read",
        Method::ToolRead,
        Some(params),
        TOOL_IPC_TIMEOUT,
    )?;
    render(
        &reply,
        args.out.as_deref(),
        args.full,
        args.max_bytes.is_some(),
        format,
    )
}

fn normalize_ws(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(READ_ITEM_MAX_CHARS));
    for word in raw.split_whitespace() {
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(word);
    }
    out
}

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

fn format_human_item(item: &ReadItem, cap_single_text: Option<usize>) -> (String, bool) {
    if item.values.len() == 1
        && item.redacted.is_empty()
        && let Some(Value::String(raw)) = item.values.get("text")
    {
        let normalized = normalize_ws(raw);
        return match cap_single_text {
            Some(limit) => {
                let (slice, cut) = truncate_utf8(&normalized, limit);
                if cut {
                    (format!("{} {slice}…", item.ref_), true)
                } else {
                    (format!("{} {slice}", item.ref_), false)
                }
            }
            None => (format!("{} {normalized}", item.ref_), false),
        };
    }

    let mut line = item.ref_.clone();
    let mut clipped = false;
    for (key, val) in &item.values {
        let rendered = match val {
            Value::String(s) => {
                let normalized = normalize_ws(s);
                let (slice, cut) = match cap_single_text {
                    Some(limit) => truncate_utf8(&normalized, limit),
                    None => (normalized.as_str(), false),
                };
                clipped |= cut;
                if cut {
                    serde_json::to_string(&format!("{slice}…")).unwrap_or_else(|_| "\"\"".into())
                } else {
                    serde_json::to_string(slice).unwrap_or_else(|_| "\"\"".into())
                }
            }
            other => serde_json::to_string(other).unwrap_or_else(|_| "null".into()),
        };
        let _ = write!(line, " {key}={rendered}");
    }
    if !item.redacted.is_empty() {
        let _ = write!(line, " [redacted: {}]", item.redacted.join(","));
    }
    (line, clipped)
}

fn render_human(reply: &ReadResult, full: bool, explicit_max_bytes: bool) -> String {
    let apply_cap = !full && !explicit_max_bytes;
    let total = reply.items.len();
    let mut body = String::new();
    let mut shown = 0usize;
    let mut clipped_chars = false;
    let item_cap = apply_cap.then_some(READ_ITEM_MAX_CHARS);

    for item in &reply.items {
        let (formatted, item_clipped) = format_human_item(item, item_cap);
        if apply_cap && shown > 0 && body.len() + formatted.len() + 1 > READ_HUMAN_BUDGET {
            break;
        }
        if apply_cap && body.len() + formatted.len() + 1 > READ_HUMAN_BUDGET {
            let room = READ_HUMAN_BUDGET.saturating_sub(body.len() + 4);
            let (slice, cut) = truncate_utf8(&formatted, room);
            body.push_str(slice);
            if cut {
                body.push('…');
                clipped_chars = true;
            }
            body.push('\n');
            shown += 1;
            break;
        }
        clipped_chars |= item_clipped;
        body.push_str(&formatted);
        body.push('\n');
        shown += 1;
    }

    let omitted = total.saturating_sub(shown);
    let quoted_url = serde_json::to_string(&reply.page_url).unwrap_or_else(|_| "\"\"".into());
    let items_summary = if omitted > 0 {
        format!("{shown}/{total}")
    } else {
        total.to_string()
    };
    let mut out = format!(
        "[read tab={} items={items_summary} truncated={} url={quoted_url}]\n",
        reply.tab_id,
        reply.truncated || omitted > 0 || clipped_chars
    );
    out.push_str(&body);
    if omitted > 0 {
        let _ = writeln!(
            out,
            "[… {omitted} items omitted (read cap); narrow --selector/--fields-json, or use --full / --out <file>]"
        );
    } else if clipped_chars {
        let _ = writeln!(
            out,
            "[… item text clipped (read cap); narrow --selector/--fields-json, or use --full / --out <file>]"
        );
    }
    out
}

fn render(
    reply: &ReadResult,
    out: Option<&Path>,
    full: bool,
    explicit_max_bytes: bool,
    format: Format,
) -> Result<(), CliError> {
    if let Some(path) = out {
        let bytes = serde_json::to_vec_pretty(reply).map_err(|e| CliError::Local(e.into()))?;
        atomic_output::write_new_bytes(path, &bytes)?;
        match format {
            Format::Json => {
                let receipt = json!({
                    "tab_id": reply.tab_id,
                    "path": path.to_string_lossy(),
                    "written_bytes": bytes.len(),
                    "item_count": reply.items.len(),
                    "truncated": reply.truncated,
                });
                println!(
                    "{}",
                    serde_json::to_string(&receipt).map_err(|e| CliError::Local(e.into()))?
                );
            }
            Format::Human => {
                println!(
                    "tab={} items={} written_bytes={} truncated={}",
                    reply.tab_id,
                    reply.items.len(),
                    bytes.len(),
                    reply.truncated
                );
            }
        }
        return Ok(());
    }

    match format {
        Format::Json => {
            let rendered = if full {
                serde_json::to_string_pretty(reply)
            } else {
                serde_json::to_string(reply)
            }
            .map_err(|e| CliError::Local(e.into()))?;
            println!("{rendered}");
        }
        Format::Human => {
            print!("{}", render_human(reply, full, explicit_max_bytes));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_reply(count: usize, text_len: usize) -> ReadResult {
        let items: Vec<Value> = (0..count)
            .map(|i| {
                json!({
                    "ref": format!("@e{}", i + 1),
                    "values": {
                        "text": format!("\n\n   Item {i}   \t  {}  \n\n", "shoe rack ".repeat(text_len))
                    },
                    "redacted": []
                })
            })
            .collect();
        serde_json::from_value(json!({
            "tab_id": 7,
            "page_url": "https://shop.test/s",
            "frame_url": "https://shop.test/s",
            "frame_id": "root",
            "title": "Shop",
            "captured_at": "2026-12-17T00:00:00Z",
            "items": items,
            "truncated": false,
            "scope": "current_dom"
        }))
        .expect("sample ReadResult")
    }

    #[test]
    fn human_read_normalizes_whitespace_and_caps_huge_lists() {
        let reply = sample_reply(40, 60);
        let compact = render_human(&reply, false, false);
        assert!(compact.len() <= READ_HUMAN_BUDGET + 256);
        assert!(compact.contains("truncated=true"));
        assert!(compact.contains("items omitted (read cap)"));
        assert!(!compact.contains("\n\n"));

        let full = render_human(&reply, true, false);
        assert!(full.contains("@e40 Item 39"));
        assert!(!full.contains("items omitted"));
    }
}
