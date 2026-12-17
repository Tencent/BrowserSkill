//! Presentation-only views. Never change the captured observation or daemon cache.
use serde_json::{Value, json};
use std::ops::Range;

pub(crate) struct Preview {
    pub(crate) text: String,
    pub(crate) omitted_lines: usize,
    pub(crate) strategy: &'static str,
}

const SOFT_PREVIEW_BUDGET: usize = 16 * 1024;
const HARD_PREVIEW_BUDGET: usize = 32 * 1024;
const HARD_PREVIEW_EDGE_BUDGET: usize = 4 * 1024;
const HARD_PREVIEW_MARKER_RESERVE: usize = 128;
const SOFT_PREVIEW_MIN_SAVINGS: usize = 1024;
const SOFT_GAP_MARKER: &str = "[…]\n";

fn indentation(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

fn body(line: &str) -> &str {
    let text = line.trim_start_matches(' ');
    if let Some(rest) = text.strip_prefix("@e")
        && let Some((id, rest)) = rest.split_once(' ')
        && !id.is_empty()
        && id.bytes().all(|b| b.is_ascii_digit())
    {
        return rest;
    }
    text
}
fn numbered(line: &str) -> bool {
    // Exact shape only: state, value and context suffixes are always retained.
    body(line)
        .strip_prefix("button \"item ")
        .and_then(|s| s.strip_suffix('"'))
        .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
}
fn protected(line: &str) -> bool {
    matches!(
        body(line).split_whitespace().next(),
        Some("form" | "dialog" | "alertdialog" | "alert" | "status")
    )
}

fn render_preview(lines: &[&str], keep: &[bool], mut gap_marker: &str) -> String {
    let mut out = String::new();
    let mut skipping = false;
    for (&line, &kept) in lines.iter().zip(keep.iter()) {
        if kept {
            skipping = false;
            out.push_str(line);
        } else if !skipping {
            skipping = true;
            out.push_str(gap_marker);
            gap_marker = SOFT_GAP_MARKER;
        }
    }
    out
}

/// On long human receipts, first fold standalone plain text toward a soft
/// 16 KiB budget without dropping refs, states, structural lines or protected
/// subtrees. If interactive/structural lines still exceed the hard 32 KiB cap,
/// prioritize protected subtrees and head/tail context, with an explicit recovery note.
/// Always keeps complete lines so escaped labels and multibyte text cannot be split.
pub(crate) fn preview(text: &str) -> Option<Preview> {
    if text.len() <= SOFT_PREVIEW_BUDGET || !text.starts_with("@vom 1\n") {
        return None;
    }
    let lines: Vec<&str> = text.split_inclusive('\n').collect();
    if lines.iter().any(|l| l.starts_with('\t')) {
        return None;
    }
    let mut keep = vec![true; lines.len()];
    let mut protected_depth = None;
    let mut candidates = Vec::new();
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim_start_matches(' ');
        let indent = line.len() - trimmed.len();
        if protected_depth.is_some_and(|depth| indent > depth) {
            continue;
        }
        protected_depth = protected(line).then_some(indent);
        // Only standalone plain text. No @e refs, state suffixes or table rows.
        if let Some((role, label)) = trimmed.trim_end().split_once(' ')
            && matches!(role, "StaticText" | "text" | "paragraph")
            && label.starts_with('"')
            && label.ends_with('"')
            && line.len() > 32
            && lines
                .get(idx + 1)
                .is_none_or(|next| indentation(next) <= indent)
        {
            candidates.push(idx);
        }
    }
    // Pass 1: reserve all non-text lines first and fold trailing plain text
    // toward the soft 16 KiB budget.
    let mut remaining = text.len();
    for &idx in candidates.iter().rev() {
        if remaining <= SOFT_PREVIEW_BUDGET {
            break;
        }
        keep[idx] = false;
        remaining -= lines[idx].len();
    }
    let pass1_omitted = keep.iter().filter(|&&k| !k).count();
    let pass1_out = (pass1_omitted > 0).then(|| render_preview(&lines, &keep, SOFT_GAP_MARKER));
    let pass1_len = pass1_out.as_ref().map_or(text.len(), String::len);
    if pass1_len <= HARD_PREVIEW_BUDGET {
        let out = pass1_out?;
        // Avoid a partial view for marginal savings unless the original page exceeded the hard cap.
        return (text.len() > HARD_PREVIEW_BUDGET
            || out.len() + SOFT_PREVIEW_MIN_SAVINGS < text.len())
        .then_some(Preview {
            text: out,
            omitted_lines: pass1_omitted,
            strategy: "long_text_preview",
        });
    }

    Some(hard_preview(&lines, &keep))
}

struct LineTree {
    parent: Option<usize>,
    subtree_end: usize,
}

fn line_tree(lines: &[&str]) -> Vec<LineTree> {
    let mut tree: Vec<LineTree> = Vec::with_capacity(lines.len());
    let mut ancestors: Vec<(usize, usize)> = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        let depth = indentation(line);
        while let Some(&(ancestor, indent)) = ancestors.last()
            && indent >= depth
        {
            tree[ancestor].subtree_end = index;
            ancestors.pop();
        }
        tree.push(LineTree {
            parent: ancestors.last().map(|&(index, _)| index),
            subtree_end: lines.len(),
        });
        ancestors.push((index, depth));
    }
    tree
}

struct PreviewSelection<'a> {
    lines: &'a [&'a str],
    tree: Vec<LineTree>,
    keep: Vec<bool>,
    bytes: usize,
}

impl PreviewSelection<'_> {
    /// Select a subtree or single line with all of its ancestors, if it fits.
    fn include(&mut self, range: Range<usize>, budget: usize) -> bool {
        let mut additions = Vec::new();
        let mut parent = self.tree[range.start].parent;
        while let Some(index) = parent
            && !self.keep[index]
        {
            additions.push(index);
            parent = self.tree[index].parent;
        }
        additions.extend(range.filter(|&index| !self.keep[index]));

        let mut bytes = self.bytes;
        for &index in &additions {
            // Filling a gap can remove a marker or split it into two markers.
            let left_gap = index > 0 && !self.keep[index - 1];
            let right_gap = self.keep.get(index + 1) == Some(&false);
            bytes += self.lines[index].len();
            match (left_gap, right_gap) {
                (true, true) => bytes += SOFT_GAP_MARKER.len(),
                (false, false) => bytes -= SOFT_GAP_MARKER.len(),
                _ => {}
            }
            self.keep[index] = true;
        }
        if bytes > budget {
            for index in additions {
                self.keep[index] = false;
            }
            return false;
        }
        self.bytes = bytes;
        true
    }
}

fn hard_preview(lines: &[&str], soft_keep: &[bool]) -> Preview {
    let mut selection = PreviewSelection {
        lines,
        tree: line_tree(lines),
        keep: vec![false; lines.len()],
        bytes: SOFT_GAP_MARKER.len(),
    };
    // The first gap gets a longer marker with the total line count and recovery hint.
    let budget = HARD_PREVIEW_BUDGET - HARD_PREVIEW_MARKER_RESERVE;
    for (index, _) in lines.iter().enumerate().take_while(|(_, line)| {
        line.starts_with("@vom ")
            || line.starts_with("@view ")
            || line.starts_with("@layers ")
            || line.starts_with("L1 ")
    }) {
        selection.include(index..index + 1, budget);
    }

    // Reserve space for navigation at the head and pagination at the tail.
    let head_budget = (selection.bytes + HARD_PREVIEW_EDGE_BUDGET).min(budget);
    for (index, &kept) in soft_keep.iter().enumerate() {
        if kept && !selection.include(index..index + 1, head_budget) {
            break;
        }
    }
    let tail_budget = (selection.bytes + HARD_PREVIEW_EDGE_BUDGET).min(budget);
    for (index, &kept) in soft_keep.iter().enumerate().rev() {
        if kept && !selection.include(index..index + 1, tail_budget) {
            break;
        }
    }

    let protected: Vec<_> = lines
        .iter()
        .enumerate()
        .filter_map(|(index, line)| protected(line).then_some(index))
        .collect();
    // Keep messages and dialog headings even when page-sized forms consume the rest.
    for &index in &protected {
        if body(lines[index]).split_whitespace().next() != Some("form") {
            selection.include(index..index + 1, budget);
        }
    }
    let mut oversized = Vec::new();
    for index in protected {
        let subtree = index..selection.tree[index].subtree_end;
        if !selection.include(subtree.clone(), budget) {
            oversized.push(subtree);
        }
    }
    // If an entire protected region cannot fit, prioritize its controls over ordinary rows.
    for subtree in oversized {
        for index in subtree {
            if body(lines[index]) != lines[index].trim_start_matches(' ') {
                selection.include(index..index + 1, budget);
            }
        }
    }
    for (index, &kept) in soft_keep.iter().enumerate() {
        if kept {
            selection.include(index..index + 1, budget);
        }
    }

    let omitted_lines = selection.keep.iter().filter(|&&kept| !kept).count();
    let noun = if omitted_lines == 1 { "line" } else { "lines" };
    let marker = format!(
        "[… {omitted_lines} {noun} omitted (preview cap); use bsk sync --full or bsk read/extract …]\n"
    );
    let text = render_preview(lines, &selection.keep, &marker);
    debug_assert!(text.len() <= HARD_PREVIEW_BUDGET);
    Preview {
        text,
        omitted_lines,
        strategy: "hard_cap_preview",
    }
}

/// Step/plan always print an envelope. Mark partial display text the same way
/// as an explicit filter so it cannot be mistaken for a saved predecessor.
pub(crate) fn preview_post(post: &mut Value) {
    if post["kind"] != "baseline"
        || post["observation"]["truncated"] == true
        || post["observation"]["capture_truncated"] == true
        || post["observation"]["next_cursor"].is_string()
        || post.get("presentation").is_some()
    {
        return;
    }
    let Some(text) = post["observation"]["text"].as_str() else {
        return;
    };
    let Some(view) = preview(text) else {
        return;
    };
    let total = text.lines().count();
    let omitted = view.omitted_lines;
    post["observation"]["text"] = view.text.into();
    post["observation"]["capture_truncated"] = false.into();
    post["observation"]["truncated"] = true.into();
    post["presentation"] = json!({
        "strategy": view.strategy, "filtered": true, "complete": false,
        "capture_truncated": false, "total_lines": total, "shown_lines": total - omitted,
        "omitted_lines": omitted, "recover": "bsk sync --full",
    });
}

pub(crate) fn filter(reply: &mut Value, needles: &[String], context: usize) {
    let Some(text) = reply.pointer("/observation/text").and_then(Value::as_str) else {
        return;
    };
    let lines: Vec<&str> = text.lines().collect();
    let capture_truncated = reply
        .pointer("/observation/truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let counts: Vec<usize> = needles
        .iter()
        .map(|n| lines.iter().filter(|l| l.contains(n)).count())
        .collect();
    let matched = lines
        .iter()
        .filter(|l| needles.iter().any(|n| l.contains(n)))
        .count();
    let mut keep = vec![true; lines.len()];
    let mut fallback = None;
    if !text.starts_with("@vom 1\n") || lines.iter().any(|l| l.starts_with('\t')) {
        fallback = Some("unknown_format");
    } else if counts.contains(&0) {
        fallback = Some("no_match");
    } else {
        let mut regions: Vec<usize> = Vec::new();
        for (i, line) in lines.iter().enumerate() {
            let indent = line.len() - line.trim_start_matches(' ').len();
            while regions.last().is_some_and(|&depth| depth >= indent) {
                regions.pop();
            }
            if protected(line) {
                regions.push(indent);
            }
            keep[i] = !regions.is_empty() || !numbered(line);
        }
        for (i, line) in lines.iter().enumerate() {
            if needles.iter().any(|n| line.contains(n)) {
                let end = i.saturating_add(context).saturating_add(1).min(lines.len());
                keep[i.saturating_sub(context)..end].fill(true);
            }
        }
        let mut ancestors: Vec<(usize, usize)> = Vec::new();
        for (i, line) in lines.iter().enumerate() {
            let indent = line.len() - line.trim_start_matches(' ').len();
            while ancestors.last().is_some_and(|&(_, depth)| depth >= indent) {
                ancestors.pop();
            }
            if keep[i] {
                for &(parent, _) in &ancestors {
                    keep[parent] = true;
                }
            }
            ancestors.push((i, indent));
        }
    }
    let mut output = Vec::new();
    let mut pending = 0;
    for (i, line) in lines.iter().enumerate() {
        if keep[i] {
            if pending > 0 {
                output.push(format!(
                    "… {pending} numbered controls omitted (partial presentation)"
                ));
                pending = 0;
            }
            output.push((*line).to_owned());
        } else {
            pending += 1;
        }
    }
    if pending > 0 {
        output.push(format!(
            "… {pending} numbered controls omitted (partial presentation)"
        ));
    }
    let candidate = output.join("\n");
    let mut omitted = keep.iter().filter(|&&x| !x).count();
    if omitted > 0 && candidate.len() >= text.len() {
        omitted = 0;
        fallback = Some("no_size_benefit");
    }
    let result = if omitted == 0 {
        text.to_owned()
    } else {
        candidate
    };
    let total = lines.len();
    reply["observation"]["text"] = result.into();
    // Legacy consumers must also see that displayed text is incomplete.
    reply["observation"]["capture_truncated"] = capture_truncated.into();
    reply["observation"]["truncated"] = (capture_truncated || omitted > 0).into();
    reply["presentation"] = json!({
        "filtered": omitted > 0, "complete": !capture_truncated && omitted == 0,
        "capture_truncated": capture_truncated, "strategy": "conservative_numbered_controls",
        "match_text": needles, "matches_per_query": counts, "context_lines": context,
        "matched_lines": matched, "total_lines": total, "shown_lines": total - omitted,
        "omitted_lines": omitted, "fallback_reason": fallback,
        "scope": "CLI display only; original refs, ref_count, context and full observation guard unchanged",
        "warning": "Named controls, business text, state hints and complete forms/dialogs are retained. Omitted numbered controls remain unknown; use the full reply before final business decisions."
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fmt::Write as _;
    #[test]
    fn preview_keeps_controls_alerts_and_nested_form_text() {
        let reviews = "  StaticText \"一条很长的评论。没有可操作的控件。\"\n".repeat(900);
        let protected = concat!(
            "  @e91 button \"Order\"\n",
            "  @e92 form \"Confirm\"\n",
            "    StaticText \"Do not remove this important form constraint\"\n",
            "  dialog \"Confirm\"\n",
            "    paragraph \"This is a critical confirmation message\"\n",
            "  alert \"Payment failed\"\n",
            "  @e93 StaticText \"Text with an actionable reference is kept\"\n",
        );
        let page = format!("@vom 1\n{reviews}{protected}");
        let view = preview(&page).unwrap();
        assert_eq!(view.strategy, "long_text_preview");
        assert!(view.text.len() < 17 * 1024 && view.text.ends_with(protected));
        assert_eq!(view.text.matches("一条").count() + view.omitted_lines, 900);
        assert!(preview(&page.replace("@vom 1", "@vom 2")).is_none());
        assert!(preview(&format!("@vom 1\n{}", protected.repeat(100))).is_none());
    }

    #[test]
    fn hard_cap_preview_bounds_massive_interactive_pages_and_allows_inline_tabs() {
        let mut page = String::from(
            "@vom 1\n@view 1280x720\n@layers 1 focus=L1\nL1 page\n  heading \"Thread Title\"\n",
        );
        // Include an inline tab in a quoted label (must not defeat preview)
        // plus ~260 KiB of interactive comment controls.
        page.push_str("  StaticText \"Code:\tlet x = 1; // inline tab in content\"\n");
        for i in 0..2400 {
            let _ = writeln!(
                page,
                "  @e{} link \"Author {i}\" [→ https://forum.test/u/{i}]\n  @e{} button \"Reply to comment {i}\"",
                i * 2 + 1,
                i * 2 + 2
            );
        }
        page.push_str("  @e9999 link \"Next page\" [→ https://forum.test/p/2]\n");
        assert!(page.len() > 200 * 1024);

        let view = preview(&page).expect("massive page must be hard-capped");
        assert_eq!(view.strategy, "hard_cap_preview");
        assert!(view.text.len() <= HARD_PREVIEW_BUDGET);
        assert!(view.text.starts_with("@vom 1\n"));
        assert!(view.text.contains("heading \"Thread Title\""));
        assert!(view.text.contains("link \"Next page\""));
        assert!(view.text.contains("lines omitted (preview cap)"));
        assert!(view.omitted_lines > 0 && view.omitted_lines < page.lines().count());

        // Tab-indented input still returns None.
        let tab_indented = format!(
            "@vom 1\n\t@e1 button \"A\"\n{}",
            "  @e2 button \"B\"\n".repeat(2500)
        );
        assert!(preview(&tab_indented).is_none());

        // Boundary: a page just over 32 KiB that Pass 1 brings under 32 KiB by < 1 KiB
        // must still return the folded preview instead of escaping the hard cap.
        let mut near_cap = String::from("@vom 1\n");
        while near_cap.len() < HARD_PREVIEW_BUDGET - 64 {
            near_cap.push_str("  @e1 button \"Actionable control row\"\n");
        }
        near_cap.push_str(&format!("  paragraph \"{}\"\n", "x".repeat(240)));
        assert!(near_cap.len() > HARD_PREVIEW_BUDGET);
        let boundary = preview(&near_cap).expect("near-cap page must not escape 32 KiB");
        assert_eq!(boundary.strategy, "long_text_preview");
        assert!(boundary.text.len() <= HARD_PREVIEW_BUDGET);
    }

    #[test]
    fn hard_preview_keeps_controls_when_their_form_is_too_large_to_fit() {
        let giant = "长".repeat(HARD_PREVIEW_BUDGET / 2);
        let page = format!(
            concat!(
                "@vom 1\nL1 page\n  main \"Discussion\"\n{}",
                "    form \"Reply\"\n      paragraph \"{}\"\n      @e17 button \"Post reply\"\n{}",
            ),
            "    row \"A previous message\"\n".repeat(1500),
            giant,
            "    row \"A later message\"\n".repeat(1500),
        );
        let view = preview(&page).unwrap();
        assert!(view.text.len() <= HARD_PREVIEW_BUDGET);
        assert!(view.text.contains("    form \"Reply\"\n"));
        assert!(view.text.contains("      @e17 button \"Post reply\"\n"));
        assert!(!view.text.contains(&giant));
    }

    #[test]
    fn hard_preview_keeps_actions_when_repeated_forms_exceed_the_budget() {
        let mut page = String::from("@vom 1\nL1 page\n  navigation \"Orders\"\n");
        for index in 1..1200 {
            writeln!(
                page,
                "  form \"Order form {index}\"\n    @e{index} button \"Update order {index}\""
            )
            .unwrap();
        }
        page.push_str("  alert \"Orders may change\"\n");
        let view = preview(&page).unwrap();
        assert!(view.text.len() <= HARD_PREVIEW_BUDGET);
        assert!(view.text.contains("navigation \"Orders\""));
        assert!(
            view.text
                .contains("form \"Order form 300\"\n    @e300 button \"Update order 300\"")
        );
        assert!(view.text.contains("alert \"Orders may change\""));
    }

    #[test]
    fn partial_post_is_not_reusable_as_a_page_or_patch_baseline() {
        use crate::cli::observation_view;
        let page = format!(
            "@vom 1\n{}",
            "paragraph \"Detailed text from a long catalogue page\"\n".repeat(900)
        );
        let mut post = json!({
            "kind":"baseline", "context_id":"c1", "observation_id":"o1", "tab_id":7,
            "history_complete":false, "observation":{"text":page,"truncated":false}
        });
        for (path, value) in [
            ("/observation/truncated", json!(true)),
            ("/observation/next_cursor", json!("more")),
            ("/observation/capture_truncated", json!(true)),
            ("/kind", json!("delta")),
        ] {
            let mut protected = post.clone();
            let (parent, key) = path.rsplit_once('/').unwrap();
            protected.pointer_mut(parent).unwrap()[key] = value;
            let original = protected.clone();
            preview_post(&mut protected);
            assert_eq!(protected, original);
        }
        observation_view::attach(&mut post, "s", None);
        preview_post(&mut post);
        assert_eq!(post["history_complete"], false);
        assert_eq!(post["presentation"]["filtered"], true);
        assert_eq!(post["observation"]["truncated"], true);
        assert_eq!(post["observation"]["capture_truncated"], false);
        let mut next = json!({
            "kind":"unchanged", "changes":[], "tab_id":7, "history_complete":true,
            "previous_context_id":"c1", "previous_observation_id":"o1"
        });
        observation_view::attach(&mut next, "s", Some(&post));
        assert_eq!(next["cache_reuse"]["used"], false);
        assert!(next.get("observation").is_none());
    }

    fn page() -> Value {
        let mut text = String::from("@vom 1\nL1 page\n  RootWebArea \"Inventory\"\n");
        for row in 0..30 {
            text.push_str(&format!(
                "    @e{} link \"Product {row}\"\n    StaticText \"Capacity 10\"\n    group\n",
                row * 21
            ));
            for col in 0..20 {
                text.push_str(&format!(
                    "      @e{} button \"item {col}\"\n",
                    row * 21 + col + 1
                ));
            }
        }
        json!({"context_id":"ctx","state":{"mode":"ready"},"activity":[{"type":"edit"}],
            "history_complete":false,"observation":{"text":text,"observation_id":"obs","ref_count":630,"truncated":false,"next_cursor":"cursor"}})
    }
    #[test]
    fn retains_distant_alerts_plain_constraints_prices_and_named_controls() {
        let mut v = page();
        let text = v["observation"]["text"].as_str().unwrap().to_owned();
        let important = "    alert \"Cannot order\"\n      StaticText \"Permission required\"\n    StaticText \"Mandatory fee 80\"\n    @e900 button \"Unavailable\"\n    @e901 button \"item 99\" [disabled]\n    @e902 button \"item 100\" [selected:class]\n    status \"Price changed\"";
        v["observation"]["text"] = format!("{text}{important}").into();
        let original = v.clone();
        filter(&mut v, &["Product 1\"".into()], 12);
        let output = v["observation"]["text"].as_str().unwrap();
        for line in important.lines() {
            assert!(output.contains(line), "lost {line}");
        }
        assert!(output.len() < text.len());
        for key in ["context_id", "state", "activity", "history_complete"] {
            assert_eq!(v[key], original[key]);
        }
        for key in ["observation_id", "ref_count", "next_cursor"] {
            assert_eq!(v["observation"][key], original["observation"][key]);
        }
        assert_eq!(v["observation"]["truncated"], true);
        assert_eq!(v["observation"]["capture_truncated"], false);
        assert_eq!(v["presentation"]["complete"], false);
    }
    #[test]
    fn protects_complete_forms_dialogs_and_state_hints() {
        let mut v = page();
        let region = "    form \"Other form\"\n      @e901 button \"item 99\"\n      @e902 textbox \"Name\" [invalid]\n    dialog \"Review\"\n      @e903 button \"item 100\"\n      StaticText \"No refunds\"\nL2 page … occluded by L1";
        v["observation"]["text"] =
            format!("{}{region}", v["observation"]["text"].as_str().unwrap()).into();
        filter(&mut v, &["Product 1\"".into()], 0);
        assert!(v["observation"]["text"].as_str().unwrap().contains(region));
    }
    #[test]
    fn missing_or_case_mismatched_query_returns_full_view() {
        for queries in [
            vec!["missing".into()],
            vec!["product 1".into()],
            vec!["Product 1".into(), "missing".into()],
        ] {
            let mut v = page();
            let original = v["observation"]["text"].clone();
            filter(&mut v, &queries, 12);
            assert_eq!(v["observation"]["text"], original);
            assert_eq!(v["presentation"]["fallback_reason"], "no_match");
            assert_eq!(v["presentation"]["complete"], true);
        }
    }
    #[test]
    fn truncated_capture_is_never_claimed_complete() {
        let mut v = page();
        v["observation"]["truncated"] = true.into();
        filter(&mut v, &["missing".into()], 0);
        assert_eq!(v["observation"]["capture_truncated"], true);
        assert_eq!(v["observation"]["truncated"], true);
        assert_eq!(v["presentation"]["complete"], false);
    }
    #[test]
    fn duplicate_labels_and_unicode_do_not_silently_select_one() {
        let mut v = page();
        v["observation"]["text"] = v["observation"]["text"]
            .as_str()
            .unwrap()
            .replace("Product 1\"", "商品\"")
            .replace("Product 2\"", "商品\"")
            .into();
        filter(&mut v, &["商品".into()], 24);
        assert_eq!(v["presentation"]["matches_per_query"], json!([2]));
        let text = v["observation"]["text"].as_str().unwrap();
        for label in [
            "@e21 link \"商品\"",
            "@e42 link \"商品\"",
            "@e41 button \"item 19\"",
            "@e62 button \"item 19\"",
        ] {
            assert!(text.contains(label));
        }
    }
    #[test]
    fn unknown_formats_and_small_views_never_expand() {
        for text in [
            "unknown format\n@e1 Target",
            "@vom 1\nL1 page\n  @e1 button \"Target\"\n  @e2 button \"item 0\"",
        ] {
            let mut v = json!({"observation":{"text":text,"truncated":false}});
            filter(&mut v, &["Target".into()], 0);
            assert_eq!(v["observation"]["text"], text);
            assert_eq!(v["presentation"]["filtered"], false);
        }
    }
    #[test]
    fn delta_or_ownership_response_is_unchanged() {
        let mut v = json!({"state":{"mode":"human"},"ready":false});
        let original = v.clone();
        filter(&mut v, &["x".into()], 12);
        assert_eq!(v, original);
    }
}
