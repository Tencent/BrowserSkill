//! Stateless live views. Never persist a page or change the daemon's capture budget.
use super::presentation::{self, body, indentation, role_of};
use serde_json::{Value, json};
use std::fmt::Write as _;

pub(crate) const PAGE_BYTES: usize = 8 * 1024;
const OUTLINE_BYTES: usize = 2 * 1024;

/// Standalone captures use the same overflow path as lifecycle receipts.
/// An explicit capture budget or a cursor may skip folding, never the byte cap.
pub(crate) fn print_capture(text: &str, compact: bool) {
    if compact && let Some(view) = presentation::preview(text) {
        println!(
            "[presentation truncated=true complete=false strategy={} omitted_lines={} recover=\"{}\"]",
            view.strategy,
            view.omitted_lines,
            presentation::PREVIEW_RECOVER_HINT
        );
        println!("{}", view.text.trim_end_matches('\n'));
    } else if text.len() > PAGE_BYTES {
        print!("{}", outline(text));
    } else {
        println!("{text}");
    }
}

/// Keep one intact, named link per item. Ranked tables can interleave separate
/// metadata rows (author, timestamp, replies) and unnamed voting links.
/// Never join fields from different rows or collapse duplicate titles.
fn list_links(lines: &[&str]) -> String {
    let mut entries = String::new();
    let mut found = 0;
    let mut shown = 0;
    let mut skip_depth = None;
    let mut item_depth = None;
    let mut eligible = false;
    for (i, line) in lines.iter().enumerate() {
        let depth = indentation(line);
        if skip_depth.is_some_and(|d| depth > d) {
            continue;
        }
        skip_depth = None;
        if item_depth.is_some_and(|d| depth <= d) {
            item_depth = None;
        }
        match role_of(line) {
            Some("navigation" | "banner" | "complementary" | "contentinfo") => {
                skip_depth = Some(depth);
            }
            Some("listitem" | "article") => {
                item_depth = Some(depth);
                eligible = true;
            }
            Some("row") => {
                item_depth = Some(depth);
                eligible = false;
            }
            Some("cell") if item_depth.is_some() && !eligible => {
                eligible = body(line)
                    .strip_prefix("cell \"")
                    .and_then(|s| s.split_once('"'))
                    .is_some_and(|(label, _)| label.trim_end_matches('.').parse::<u32>().is_ok());
            }
            Some("link") if item_depth.is_some() && eligible => {
                let Some(name) = body(line).strip_prefix("link \"") else {
                    continue;
                };
                if name.starts_with('"') || name.is_empty() {
                    continue;
                }
                item_depth = None;
                found += 1;
                // Reserve space for the count and recovery instructions. Never
                // print a partial title as though it were a complete link.
                let line = line.trim();
                if entries.len() + line.len() + 160 <= PAGE_BYTES - OUTLINE_BYTES {
                    let _ = writeln!(entries, "{} | {line}", i + 1);
                    shown += 1;
                }
            }
            _ => {}
        }
    }
    if found < 4 {
        return String::new();
    }
    format!(
        "[list_links shown={shown}/{found} omitted={} recover=\"bsk extract discover\"]\n{entries}",
        found - shown
    )
}

/// A compact map of the entire observation, including pages without semantic
/// headings (tables, trees, generated API indexes). The numbers are VOM lines,
/// never element IDs. Repeating --full cannot dump the page or advance a cursor.
pub(crate) fn outline(text: &str) -> String {
    let lines: Vec<_> = text.lines().collect();
    let mut out = format!(
        "[presentation truncated=true complete=false strategy=line_index total_lines={} bytes={} recover=\"bsk sync --find '<text>' or bsk sync --start-line 1\" save=\"bsk sync --save-full page.json\"]\n",
        lines.len(),
        text.len()
    );
    // Split into equal spans so early menus cannot consume the whole index.
    let links = list_links(&lines);
    let width = lines.len().div_ceil(14).max(1);
    for (i, group) in lines.chunks(width).enumerate() {
        let landmark = group.iter().position(|line| {
            matches!(
                role_of(line),
                Some("heading" | "dialog" | "alert" | "table" | "main" | "form")
            )
        });
        let offset = match landmark {
            Some(i) => i,
            // Avoid duplicating indexed titles or sampling unrelated metadata links.
            None if !links.is_empty() => continue,
            None => group
                .iter()
                .position(|l| l.trim_start().starts_with("@e"))
                .unwrap_or(0),
        };
        let line = group[offset].trim();
        let end = utf8_prefix(line, 100);
        let suffix = if end < line.len() { "…" } else { "" };
        let _ = writeln!(out, "{} | {}{suffix}", i * width + offset + 1, &line[..end]);
    }
    debug_assert!(out.len() <= OUTLINE_BYTES);
    out.push_str(&links);
    debug_assert!(out.len() <= PAGE_BYTES);
    out
}

fn utf8_prefix(line: &str, budget: usize) -> usize {
    let mut end = line.len().min(budget);
    while !line.is_char_boundary(end) {
        end -= 1;
    }
    end
}

/// Keep the state line and navigation handles usable even with page-sized URLs or titles.
pub(crate) fn quote_field(value: &str) -> String {
    let mut end = utf8_prefix(value, 1024);
    loop {
        let quoted = if end == value.len() {
            json!(value).to_string()
        } else {
            json!(format!("{}…", &value[..end])).to_string()
        };
        if quoted.len() <= 1024 {
            return quoted;
        }
        end = utf8_prefix(value, end / 2);
    }
}

/// State fields, diffs and activity can themselves dwarf a small observation.
/// Drop whole trailing lines rather than emitting a partial ref or JSON value.
pub(crate) fn bound_receipt(out: &mut String) {
    const MAX: usize = 12 * 1024;
    const NOTICE: &str = "[presentation truncated=true complete=false strategy=receipt_cap changes_or_activity_may_be_omitted=true recover=\"bsk sync --save-full page.json\"]\n";
    if out.len() > MAX {
        let prefix = &out[..utf8_prefix(out, MAX - NOTICE.len())];
        out.truncate(prefix.rfind('\n').map_or(0, |n| n + 1));
        out.push_str(NOTICE);
    }
}

/// Project a live, 1-based range after hydration. A single overlong line
/// consumes one slot and is marked partial even when it is the only line.
pub(crate) fn window(reply: &mut Value, first: u32, count: u32) {
    let Some(text) = reply.pointer("/observation/text").and_then(Value::as_str) else {
        return;
    };
    let capture_truncated = reply["observation"]["truncated"] == true;
    let total = text.lines().count();
    let start = first as usize - 1;
    let mut out = String::new();
    let mut shown = 0;
    let mut clipped = false;
    for line in text.lines().skip(start).take(count as usize) {
        if line.len() > PAGE_BYTES && shown == 0 {
            out.push_str(&line[..utf8_prefix(line, PAGE_BYTES - '…'.len_utf8())]);
            out.push('…');
            clipped = true;
            shown += 1;
            break;
        }
        if out.len() + usize::from(shown > 0) + line.len() > PAGE_BYTES {
            break;
        }
        if shown > 0 {
            out.push('\n');
        }
        out.push_str(line);
        shown += 1;
    }
    let end = start + shown;
    let filtered = start != 0 || end < total || clipped || text.len() > PAGE_BYTES;
    let truncated = capture_truncated || filtered;
    if filtered {
        reply["observation"]["text"] = out.into();
    }
    reply["observation"]["truncated"] = truncated.into();
    reply["observation"]["capture_truncated"] = capture_truncated.into();
    reply["presentation"] = json!({
        "strategy":"line_window", "filtered":filtered, "complete":!truncated,
        "capture_truncated":capture_truncated, "total_lines":total, "shown_lines":shown,
        "omitted_lines":total - shown, "start_line":first, "line_clipped":clipped,
        "next_line":(end < total).then_some(end + 1)
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranked_rows_keep_all_primary_links_in_source_order() {
        let mut text = String::from("@vom 1\nL1 page\n  table\n");
        for i in 1..=30 {
            let id = i * 4;
            writeln!(text,"    row\n      cell \"{i}.\"\n      cell\n        @e{} link\n      cell \"Story {i}\"\n        @e{id} link \"Story {i}\"\n        @e{} link \"site\"\n    row\n      cell \"123 points\"\n        @e{} link \"author\"\n    row",id-1,id+1,id+2).unwrap();
        }
        let index = outline(&text);
        let links = index
            .split_once("[list_links shown=30/30 omitted=0")
            .unwrap()
            .1;
        assert!(!links.contains("author") && !links.contains("site"));
        for (i, line) in links.lines().skip(1).enumerate() {
            let (number, title) = line.split_once(" | ").unwrap();
            assert_eq!(
                title,
                text.lines()
                    .nth(number.parse::<usize>().unwrap() - 1)
                    .unwrap()
                    .trim()
            );
            assert!(title.ends_with(&format!("\"Story {}\"", i + 1)));
        }
        assert_eq!(links.lines().count(), 31);
    }

    #[test]
    fn card_index_counts_omissions_without_splitting_labels_or_including_navigation() {
        let mut text = String::from(
            "@vom 1\nL1 page\n  navigation\n    listitem\n      @e1 link \"Menu\"\n  main\n    list\n",
        );
        for i in 1..=500 {
            writeln!(text,"      listitem\n        article\n          @e{} link \"同名商品\"\n          @e{} link \"Details\"",2*i,2*i+1).unwrap();
        }
        let index = outline(&text);
        assert!(index.len() <= PAGE_BYTES);
        let links = index.split_once("[list_links ").unwrap().1;
        let shown = links.lines().skip(1).count();
        assert!(shown > 0 && shown < 500);
        assert!(links.starts_with(&format!("shown={shown}/500 omitted={}", 500 - shown)));
        assert!(
            links
                .lines()
                .skip(1)
                .all(|l| l.ends_with("link \"同名商品\""))
        );
    }

    #[test]
    fn windows_cover_whole_lines_and_outline_samples_the_tail() {
        let text = (1..=3000)
            .map(|i| format!("  @e{i} link \"订单 {i}\""))
            .collect::<Vec<_>>()
            .join("\n");
        let index = outline(&text);
        assert!(index.len() <= OUTLINE_BYTES);
        assert!(index.contains("2796 | @e2796"));
        let mut first = 1;
        let mut pages = Vec::new();
        loop {
            let mut reply = json!({"observation":{"text":text,"truncated":false}});
            window(&mut reply, first, 2000);
            let page = reply["observation"]["text"].as_str().unwrap();
            assert!(page.len() <= PAGE_BYTES);
            pages.push(page.to_owned());
            assert_eq!(reply["presentation"]["complete"], false);
            let Some(next) = reply["presentation"]["next_line"].as_u64() else {
                break;
            };
            assert!(next > u64::from(first));
            first = next as u32;
        }
        assert_eq!(pages.join("\n"), text);
    }

    #[test]
    fn oversized_unicode_lines_and_out_of_range_never_dump_the_page() {
        let mut reply =
            json!({"observation":{"text":format!("{}\nend", "界".repeat(9000)), "truncated":true}});
        let mut missing = reply.clone();
        window(&mut reply, 1, 10);
        assert!(reply["observation"]["text"].as_str().unwrap().len() <= PAGE_BYTES);
        assert_eq!(reply["presentation"]["next_line"], 2);
        assert_eq!(reply["presentation"]["line_clipped"], true);
        assert_eq!(reply["presentation"]["capture_truncated"], true);
        window(&mut missing, u32::MAX, 1);
        assert_eq!(missing["observation"]["text"], "");
        assert_eq!(missing["presentation"]["shown_lines"], 0);
        assert_eq!(missing["presentation"]["complete"], false);
    }
}
