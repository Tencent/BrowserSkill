//! Presentation-only views. Never change the captured observation or daemon cache.
use serde_json::{Value, json};
use std::ops::Range;

pub(crate) struct Preview {
    pub(crate) text: String,
    pub(crate) omitted_lines: usize,
    pub(crate) strategy: &'static str,
}

const SOFT_PREVIEW_BUDGET: usize = 4 * 1024;
const HARD_PREVIEW_BUDGET: usize = 6 * 1024;
const HARD_PREVIEW_EDGE_BUDGET: usize = 1024;
const HARD_PREVIEW_MAIN_EDGE_BUDGET: usize = 512;
const HARD_PREVIEW_MARKER_RESERVE: usize = 192;
const FIND_OUTPUT_BUDGET: usize = super::line_view::PAGE_BYTES;
const FIND_MARKER_RESERVE: usize = 128;
const FIND_GAP_MARKER_MAX_BYTES: usize = 36;
const SOFT_PREVIEW_MIN_SAVINGS: usize = 512;
const CHROME_SUBTREE_MIN_LINES: usize = 12;
const CHROME_KEEP_HEAD_LINES: usize = 6;
const DIFF_MIN_PAGE_BYTES: usize = 2 * 1024;
const DIFF_COLLAPSE_REMOVED_MIN: usize = 5;
const DIFF_MAX_DP_CELLS: usize = 200_000;
const SOFT_GAP_MARKER: &str = "[…]\n";
pub(crate) const PREVIEW_RECOVER_HINT: &str =
    "bsk sync --find '<text>', --start-line N, or bsk read/extract";

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct IncrementalDiff {
    pub text: String,
    pub changed_lines: usize,
    pub total_lines: usize,
    pub shown_lines: usize,
    pub omitted_lines: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_observation_id: Option<String>,
}

pub(super) fn indentation(line: &str) -> usize {
    line.len() - line.trim_start_matches(' ').len()
}

pub(super) fn body(line: &str) -> &str {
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
pub(super) fn role_of(line: &str) -> Option<&str> {
    body(line).split_whitespace().next()
}

fn protected(line: &str) -> bool {
    matches!(
        role_of(line),
        Some("form" | "dialog" | "alertdialog" | "alert" | "status" | "search")
    )
}

fn is_chrome_protected_control(line: &str) -> bool {
    protected(line) || matches!(role_of(line), Some("searchbox" | "textbox" | "combobox"))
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

/// On long human receipts, first fold standalone plain text and low-priority
/// chrome (footers and large nav/banner menus outside `main`) toward a soft
/// 4 KiB budget without dropping refs, states, structural lines or protected
/// subtrees. If interactive/structural lines still exceed the hard 6 KiB cap,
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
    let tree = line_tree(&lines);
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
    // toward the soft 4 KiB budget.
    let mut remaining = text.len();
    for &idx in candidates.iter().rev() {
        if remaining <= SOFT_PREVIEW_BUDGET {
            break;
        }
        keep[idx] = false;
        remaining -= lines[idx].len();
    }

    // Pass 2: if still over the soft budget, fold low-priority page chrome
    // outside `main` (footers first, then oversized nav/banner mega-menus while
    // retaining search/form controls and leading links).
    let mut chrome_folded = false;
    if remaining > SOFT_PREVIEW_BUDGET {
        let mut inside_main = vec![false; lines.len()];
        let mut inside_protected = vec![false; lines.len()];
        for (idx, line) in lines.iter().enumerate() {
            if role_of(line) == Some("main") {
                inside_main[idx..tree[idx].subtree_end].fill(true);
            }
            if protected(line) {
                inside_protected[idx..tree[idx].subtree_end].fill(true);
            }
        }
        for pass in 0..2 {
            if remaining <= SOFT_PREVIEW_BUDGET {
                break;
            }
            for (idx, line) in lines.iter().enumerate() {
                if remaining <= SOFT_PREVIEW_BUDGET {
                    break;
                }
                if inside_main[idx] || inside_protected[idx] {
                    continue;
                }
                let role = role_of(line);
                let is_target = match pass {
                    0 => role == Some("contentinfo"),
                    _ => matches!(role, Some("navigation" | "banner" | "complementary")),
                };
                if !is_target {
                    continue;
                }
                let end = tree[idx].subtree_end;
                let subtree_len = end - idx;
                // Do not fold a nav/banner subtree when it IS the majority of the page.
                if pass == 1
                    && (subtree_len < CHROME_SUBTREE_MIN_LINES
                        || subtree_len * 10 >= lines.len() * 6)
                {
                    continue;
                }
                let keep_head = if pass == 0 { 2 } else { CHROME_KEEP_HEAD_LINES };
                let mut protected_in_chrome = vec![false; subtree_len];
                for pos in idx + 1..end {
                    if is_chrome_protected_control(lines[pos]) {
                        let sub_end = tree[pos].subtree_end.min(end);
                        for k in pos..sub_end {
                            protected_in_chrome[k - idx] = true;
                        }
                        let mut anc = tree[pos].parent;
                        while let Some(a) = anc
                            && a >= idx
                        {
                            protected_in_chrome[a - idx] = true;
                            anc = tree[a].parent;
                        }
                    }
                }
                let mut kept_head = 0usize;
                for pos in idx + 1..end {
                    if !keep[pos] {
                        continue;
                    }
                    if protected_in_chrome[pos - idx] {
                        continue;
                    }
                    if kept_head < keep_head {
                        kept_head += 1;
                        continue;
                    }
                    keep[pos] = false;
                    remaining = remaining.saturating_sub(lines[pos].len());
                    chrome_folded = true;
                }
            }
        }
    }

    let pass_omitted = keep.iter().filter(|&&k| !k).count();
    let pass_out = (pass_omitted > 0).then(|| render_preview(&lines, &keep, SOFT_GAP_MARKER));
    let pass_len = pass_out.as_ref().map_or(text.len(), String::len);
    if pass_len <= HARD_PREVIEW_BUDGET {
        let out = pass_out?;
        // Avoid a partial view for marginal savings unless the original page exceeded the hard cap.
        return (text.len() > HARD_PREVIEW_BUDGET
            || out.len() + SOFT_PREVIEW_MIN_SAVINGS < text.len())
        .then_some(Preview {
            text: out,
            omitted_lines: pass_omitted,
            strategy: if chrome_folded {
                "compact_chrome_preview"
            } else {
                "long_text_preview"
            },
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

fn include_protected_indices(
    selection: &mut PreviewSelection<'_>,
    lines: &[&str],
    indices: &[usize],
    budget: usize,
) {
    // Keep messages and dialog headings even when page-sized forms consume the rest.
    for &index in indices {
        if role_of(lines[index]) != Some("form") {
            selection.include(index..index + 1, budget);
        }
    }
    let mut oversized = Vec::new();
    for &index in indices {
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

    let mut inside_main = vec![false; lines.len()];
    let mut has_main = false;
    for (idx, line) in lines.iter().enumerate() {
        if role_of(line) == Some("main") {
            let end = selection.tree[idx].subtree_end;
            inside_main[idx..end].fill(true);
            has_main = true;
        }
    }

    if has_main {
        // Urgent overlays/status notices always come first.
        let urgent: Vec<_> = lines
            .iter()
            .enumerate()
            .filter_map(|(i, l)| {
                matches!(
                    role_of(l),
                    Some("dialog" | "alertdialog" | "alert" | "status")
                )
                .then_some(i)
            })
            .collect();
        include_protected_indices(&mut selection, lines, &urgent, budget);

        // Give `<main>` primary budget so admin sidebars and global nav chrome never
        // crowd out the page's primary forms, tables, and action controls.
        let main_budget = budget.saturating_sub(HARD_PREVIEW_MAIN_EDGE_BUDGET * 2);
        let main_protected: Vec<_> = lines
            .iter()
            .enumerate()
            .filter_map(|(i, l)| (inside_main[i] && protected(l)).then_some(i))
            .collect();
        include_protected_indices(&mut selection, lines, &main_protected, main_budget);

        let main_head_budget = main_budget.saturating_sub(HARD_PREVIEW_MAIN_EDGE_BUDGET);
        for (index, &kept) in soft_keep.iter().enumerate() {
            if kept && inside_main[index] && !selection.include(index..index + 1, main_head_budget)
            {
                break;
            }
        }
        for (index, &kept) in soft_keep.iter().enumerate().rev() {
            if kept && inside_main[index] && !selection.include(index..index + 1, main_budget) {
                break;
            }
        }

        // Compact edge context for global header links and footer/pagination.
        let head_budget = (selection.bytes + HARD_PREVIEW_MAIN_EDGE_BUDGET).min(budget);
        for (index, &kept) in soft_keep.iter().enumerate() {
            if kept && !inside_main[index] && !selection.include(index..index + 1, head_budget) {
                break;
            }
        }
        let tail_budget = (selection.bytes + HARD_PREVIEW_MAIN_EDGE_BUDGET).min(budget);
        for (index, &kept) in soft_keep.iter().enumerate().rev() {
            if kept && !inside_main[index] && !selection.include(index..index + 1, tail_budget) {
                break;
            }
        }

        let outer_protected: Vec<_> = lines
            .iter()
            .enumerate()
            .filter_map(|(i, l)| (!inside_main[i] && protected(l)).then_some(i))
            .collect();
        include_protected_indices(&mut selection, lines, &outer_protected, budget);

        for (index, &kept) in soft_keep.iter().enumerate() {
            if kept && inside_main[index] {
                selection.include(index..index + 1, budget);
            }
        }
        for (index, &kept) in soft_keep.iter().enumerate() {
            if kept && !inside_main[index] {
                selection.include(index..index + 1, budget);
            }
        }
    } else {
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

        let protected_indices: Vec<_> = lines
            .iter()
            .enumerate()
            .filter_map(|(index, line)| protected(line).then_some(index))
            .collect();
        include_protected_indices(&mut selection, lines, &protected_indices, budget);

        for (index, &kept) in soft_keep.iter().enumerate() {
            if kept {
                selection.include(index..index + 1, budget);
            }
        }
    }

    let omitted_lines = selection.keep.iter().filter(|&&kept| !kept).count();
    let noun = if omitted_lines == 1 { "line" } else { "lines" };
    let marker =
        format!("[… {omitted_lines} {noun} omitted (preview cap); use {PREVIEW_RECOVER_HINT} …]\n");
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
        "omitted_lines": omitted, "recover": PREVIEW_RECOVER_HINT,
    });
}

/// Apply a precomputed daemon incremental VOM diff onto a `baseline` post reply.
pub(crate) fn apply_incremental_diff(post: &mut Value, diff: IncrementalDiff) -> bool {
    if post["kind"] != "baseline"
        || post["observation"]["truncated"] == true
        || post["observation"]["capture_truncated"] == true
        || post["observation"]["next_cursor"].is_string()
        || post.get("presentation").is_some()
        || post["observation"]["text"].as_str().is_none()
    {
        return false;
    }
    post["observation"]["text"] = diff.text.into();
    post["observation"]["capture_truncated"] = false.into();
    post["observation"]["truncated"] = true.into();
    let mut presentation = json!({
        "strategy": "incremental_diff",
        "filtered": true,
        "complete": false,
        "capture_truncated": false,
        "changed_lines": diff.changed_lines,
        "total_lines": diff.total_lines,
        "shown_lines": diff.shown_lines,
        "omitted_lines": diff.omitted_lines,
        "recover": PREVIEW_RECOVER_HINT,
    });
    if let Some(prev_obs) = diff.previous_observation_id {
        presentation["previous_observation_id"] = prev_obs.into();
    }
    post["presentation"] = presentation;
    true
}

#[derive(Debug, Clone, Copy)]
enum DiffOp {
    Equal(usize),
    Remove(usize),
    Insert(usize),
}

fn is_framing_header(line: &str) -> bool {
    line.starts_with("@vom ")
        || line.starts_with("@view ")
        || line.starts_with("@layers ")
        || line.starts_with("L1 ")
}

fn lcs_diff_slice(
    prev: &[&str],
    next: &[&str],
    prev_base: usize,
    next_base: usize,
) -> Option<Vec<DiffOp>> {
    let m = prev.len();
    let n = next.len();
    if m == 0 {
        return Some((0..n).map(|j| DiffOp::Insert(next_base + j)).collect());
    }
    if n == 0 {
        return Some((0..m).map(|i| DiffOp::Remove(prev_base + i)).collect());
    }
    if m.checked_mul(n)? > DIFF_MAX_DP_CELLS {
        return None;
    }
    let cols = n + 1;
    let mut dp = vec![0u32; (m + 1) * cols];
    for i in (0..m).rev() {
        for j in (0..n).rev() {
            dp[i * cols + j] = if prev[i] == next[j] {
                dp[(i + 1) * cols + (j + 1)] + 1
            } else {
                dp[(i + 1) * cols + j].max(dp[i * cols + (j + 1)])
            };
        }
    }
    let mut ops = Vec::with_capacity(m + n);
    let (mut i, mut j) = (0, 0);
    while i < m && j < n {
        if prev[i] == next[j] {
            ops.push(DiffOp::Equal(next_base + j));
            i += 1;
            j += 1;
        } else if dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)] {
            ops.push(DiffOp::Remove(prev_base + i));
            i += 1;
        } else {
            ops.push(DiffOp::Insert(next_base + j));
            j += 1;
        }
    }
    while i < m {
        ops.push(DiffOp::Remove(prev_base + i));
        i += 1;
    }
    while j < n {
        ops.push(DiffOp::Insert(next_base + j));
        j += 1;
    }
    Some(ops)
}

fn anchored_diff_slice(
    prev: &[&str],
    next: &[&str],
    prev_base: usize,
    next_base: usize,
) -> Option<Vec<DiffOp>> {
    if prev.len().saturating_mul(next.len()) <= DIFF_MAX_DP_CELLS {
        return lcs_diff_slice(prev, next, prev_base, next_base);
    }
    use std::collections::HashMap;
    // Use lines unique to both windows as anchors so distant small edits on large pages stay fast.
    let mut prev_pos: HashMap<&str, Option<usize>> = HashMap::new();
    for (idx, &line) in prev.iter().enumerate() {
        prev_pos
            .entry(line)
            .and_modify(|slot| *slot = None)
            .or_insert(Some(idx));
    }
    let mut next_pos: HashMap<&str, Option<usize>> = HashMap::new();
    for (idx, &line) in next.iter().enumerate() {
        if prev_pos.get(line).is_some_and(Option::is_some) {
            next_pos
                .entry(line)
                .and_modify(|slot| *slot = None)
                .or_insert(Some(idx));
        }
    }
    let mut anchors: Vec<(usize, usize)> = next_pos
        .into_iter()
        .filter_map(|(line, n_idx)| Some((prev_pos.get(line).copied().flatten()?, n_idx?)))
        .collect();
    anchors.sort_unstable_by_key(|&(p, _)| p);
    // Keep a monotonic subsequence of anchors (greedy on next index).
    let mut monotonic = Vec::new();
    let mut last_n = 0usize;
    for (p, n) in anchors {
        if monotonic.is_empty() || n > last_n {
            monotonic.push((p, n));
            last_n = n;
        }
    }
    if monotonic.is_empty() {
        return None;
    }
    let mut ops = Vec::with_capacity(prev.len() + next.len());
    let (mut pi, mut ni) = (0usize, 0usize);
    for (ap, an) in monotonic {
        let mut sub = lcs_diff_slice(&prev[pi..ap], &next[ni..an], prev_base + pi, next_base + ni)?;
        ops.append(&mut sub);
        ops.push(DiffOp::Equal(next_base + an));
        pi = ap + 1;
        ni = an + 1;
    }
    let mut tail = lcs_diff_slice(&prev[pi..], &next[ni..], prev_base + pi, next_base + ni)?;
    ops.append(&mut tail);
    Some(ops)
}

/// Compute a compact incremental VOM diff between two complete `@vom 1` captures
/// on the same page under stable refs (`target` policy). Returns `None` when the
/// page is small, blocking layers changed, or the diff does not substantially beat
/// returning a fresh preview.
pub(crate) fn diff_vom(
    prev: &str,
    next: &str,
    previous_observation_id: Option<String>,
) -> Option<IncrementalDiff> {
    if next.len() <= DIFF_MIN_PAGE_BYTES
        || !prev.starts_with("@vom 1\n")
        || !next.starts_with("@vom 1\n")
    {
        return None;
    }
    let prev_lines: Vec<&str> = prev.lines().collect();
    let next_lines: Vec<&str> = next.lines().collect();
    if prev_lines.iter().any(|l| l.starts_with('\t'))
        || next_lines.iter().any(|l| l.starts_with('\t'))
    {
        return None;
    }

    let prev_hdr_end = prev_lines
        .iter()
        .take_while(|l| is_framing_header(l))
        .count();
    let next_hdr_end = next_lines
        .iter()
        .take_while(|l| is_framing_header(l))
        .count();
    let prev_layers = prev_lines[..prev_hdr_end]
        .iter()
        .find(|l| l.starts_with("@layers "));
    let next_layers = next_lines[..next_hdr_end]
        .iter()
        .find(|l| l.starts_with("@layers "));
    let prev_l1 = prev_lines[..prev_hdr_end]
        .iter()
        .find(|l| l.starts_with("L1 "));
    let next_l1 = next_lines[..next_hdr_end]
        .iter()
        .find(|l| l.starts_with("L1 "));
    if prev_layers != next_layers || prev_l1 != next_l1 {
        return None;
    }

    let prev_body = &prev_lines[prev_hdr_end..];
    let next_body = &next_lines[next_hdr_end..];

    let mut prefix = 0usize;
    while prefix < prev_body.len()
        && prefix < next_body.len()
        && prev_body[prefix] == next_body[prefix]
    {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while prefix + suffix < prev_body.len()
        && prefix + suffix < next_body.len()
        && prev_body[prev_body.len() - 1 - suffix] == next_body[next_body.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let total_lines = next_lines.len();
    let mut out = String::from("@vom-diff 1\n");
    for &hdr in &next_lines[1..next_hdr_end] {
        out.push_str(hdr);
        out.push('\n');
    }

    if prefix + suffix == prev_body.len() && prefix + suffix == next_body.len() {
        out.push_str("[no visible VOM changes; refs unchanged]\n");
        let shown_lines = next_hdr_end.min(total_lines);
        return Some(IncrementalDiff {
            text: out,
            changed_lines: 0,
            total_lines,
            shown_lines,
            omitted_lines: total_lines.saturating_sub(shown_lines),
            previous_observation_id,
        });
    }

    let prev_mid = &prev_body[prefix..prev_body.len() - suffix];
    let next_mid = &next_body[prefix..next_body.len() - suffix];
    let ops = anchored_diff_slice(
        prev_mid,
        next_mid,
        prev_hdr_end + prefix,
        next_hdr_end + prefix,
    )?;

    let added = ops
        .iter()
        .filter(|op| matches!(op, DiffOp::Insert(_)))
        .count();
    let removed = ops
        .iter()
        .filter(|op| matches!(op, DiffOp::Remove(_)))
        .count();
    let changed_lines = added + removed;
    if added * 100 > next_body.len().max(1) * 45 {
        return None;
    }

    let next_tree = line_tree(&next_lines);
    let mut shown_next = vec![false; total_lines];
    shown_next[..next_hdr_end].fill(true);

    // Emit compact hunks (split whenever >= 3 equal lines separate edits).
    let mut idx = 0usize;
    let mut last_emitted_ancestors: Vec<usize> = Vec::new();
    while idx < ops.len() {
        if matches!(ops[idx], DiffOp::Equal(_)) {
            idx += 1;
            continue;
        }
        // Locate end of this hunk (merge edits bridged by at most 2 equal lines).
        let hunk_start = idx;
        let mut hunk_end = idx;
        let mut equal_run = 0usize;
        while hunk_end < ops.len() {
            match ops[hunk_end] {
                DiffOp::Equal(_) => {
                    equal_run += 1;
                    if equal_run > 2 {
                        break;
                    }
                }
                _ => {
                    equal_run = 0;
                }
            }
            hunk_end += 1;
        }
        while hunk_end > hunk_start && matches!(ops[hunk_end - 1], DiffOp::Equal(_)) {
            hunk_end -= 1;
        }

        // Find the best anchor line in `next_lines` for structural ancestor context.
        let anchor_next = ops[hunk_start..hunk_end]
            .iter()
            .find_map(|op| match *op {
                DiffOp::Insert(n) | DiffOp::Equal(n) => Some(n),
                DiffOp::Remove(_) => None,
            })
            .or_else(|| {
                ops[hunk_end..]
                    .iter()
                    .find_map(|op| match *op {
                        DiffOp::Equal(n) | DiffOp::Insert(n) => Some(n),
                        DiffOp::Remove(_) => None,
                    })
                    .or_else(|| {
                        (next_hdr_end + prefix + next_mid.len() < total_lines)
                            .then_some(next_hdr_end + prefix + next_mid.len())
                    })
            });

        if let Some(anchor) = anchor_next {
            let mut ancestors = Vec::new();
            let mut parent = next_tree[anchor].parent;
            while let Some(p) = parent {
                if p >= next_hdr_end {
                    ancestors.push(p);
                }
                parent = next_tree[p].parent;
            }
            ancestors.reverse();
            let common = ancestors
                .iter()
                .zip(last_emitted_ancestors.iter())
                .take_while(|(a, b)| a == b)
                .count();
            if common == 0 && !last_emitted_ancestors.is_empty() {
                out.push_str(SOFT_GAP_MARKER);
            }
            for &anc in &ancestors[common..] {
                if !shown_next[anc] {
                    shown_next[anc] = true;
                }
                out.push_str("  ");
                out.push_str(next_lines[anc]);
                out.push('\n');
            }
            last_emitted_ancestors = ancestors;
        } else if !last_emitted_ancestors.is_empty() {
            out.push_str(SOFT_GAP_MARKER);
            last_emitted_ancestors.clear();
        }

        let mut pos = hunk_start;
        while pos < hunk_end {
            match ops[pos] {
                DiffOp::Remove(_) => {
                    let run_start = pos;
                    while pos < hunk_end && matches!(ops[pos], DiffOp::Remove(_)) {
                        pos += 1;
                    }
                    let count = pos - run_start;
                    if count >= DIFF_COLLAPSE_REMOVED_MIN {
                        out.push_str(&format!("  [… {count} lines removed]\n"));
                    } else {
                        for op in &ops[run_start..pos] {
                            if let DiffOp::Remove(p) = *op {
                                out.push_str("- ");
                                out.push_str(prev_lines[p]);
                                out.push('\n');
                            }
                        }
                    }
                }
                DiffOp::Insert(n) => {
                    shown_next[n] = true;
                    out.push_str("+ ");
                    out.push_str(next_lines[n]);
                    out.push('\n');
                    pos += 1;
                }
                DiffOp::Equal(n) => {
                    shown_next[n] = true;
                    out.push_str("  ");
                    out.push_str(next_lines[n]);
                    out.push('\n');
                    pos += 1;
                }
            }
            if out.len() > HARD_PREVIEW_BUDGET || out.len() * 2 >= next.len() {
                return None;
            }
        }
        idx = hunk_end;
    }

    if out.len() > HARD_PREVIEW_BUDGET || out.len() * 2 >= next.len() {
        return None;
    }
    let shown_lines = shown_next.iter().filter(|&&k| k).count();
    Some(IncrementalDiff {
        text: out,
        changed_lines,
        total_lines,
        shown_lines,
        omitted_lines: total_lines.saturating_sub(shown_lines),
        previous_observation_id,
    })
}

/// Case-insensitive literal search across a live/cached `@vom 1` observation.
/// Returns only matching lines with their ancestor chain and `context` nearby lines
/// within the same layer, safely bounded by `FIND_OUTPUT_BUDGET` unless `cap_output`
/// is false. Never dumps the entire page on a miss.
pub(crate) fn find(reply: &mut Value, queries: &[String], context: usize, cap_output: bool) {
    let Some(text) = reply.pointer("/observation/text").and_then(Value::as_str) else {
        return;
    };
    let capture_truncated = reply
        .pointer("/observation/truncated")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    let lowered_queries: Vec<String> = queries.iter().map(|q| q.to_lowercase()).collect();
    let hdr_end = lines.iter().take_while(|l| is_framing_header(l)).count();

    let is_layer_line = |line: &str| {
        let rest = line.strip_prefix('L');
        rest.is_some_and(|r| {
            r.split_once(' ')
                .is_some_and(|(num, _)| !num.is_empty() && num.bytes().all(|b| b.is_ascii_digit()))
        })
    };

    // Store the header position itself. Searching backwards for each hit would
    // make broad queries quadratic on a single large layer.
    let mut layer_of = Vec::with_capacity(total);
    let mut cur_layer = None;
    for (i, line) in lines.iter().enumerate() {
        if is_layer_line(line) {
            cur_layer = Some(i);
        }
        layer_of.push(cur_layer);
    }

    let mut counts = vec![0usize; queries.len()];
    let mut matched_indices = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if i < hdr_end || is_layer_line(line) {
            continue;
        }
        let lower = line.to_lowercase();
        let mut hit = false;
        for (qi, q) in lowered_queries.iter().enumerate() {
            if lower.contains(q.as_str()) {
                counts[qi] += 1;
                hit = true;
            }
        }
        if hit {
            matched_indices.push(i);
        }
    }

    let matched = matched_indices.len();
    if matched == 0 {
        let mut out: Vec<String> = lines[..hdr_end].iter().map(|l| (*l).to_owned()).collect();
        out.push(format!(
            "[no VOM lines matched --find {} (total_lines={total}); try another keyword or bsk sync --start-line 1]",
            queries
                .iter()
                .map(|q| serde_json::to_string(q).unwrap_or_else(|_| format!("{q:?}")))
                .collect::<Vec<_>>()
                .join(", ")
        ));
        // Long or repeated literals must not bypass the cap on a miss.
        if cap_output && out.iter().map(|line| line.len() + 1).sum::<usize>() > FIND_OUTPUT_BUDGET {
            out.clear();
            out.push(format!(
                "[no VOM lines matched --find (total_lines={total}); try another keyword or bsk sync --start-line 1]"
            ));
        }
        let shown = out.len() - 1;
        let omitted = total.saturating_sub(shown);
        reply["observation"]["text"] = out.join("\n").into();
        reply["observation"]["capture_truncated"] = capture_truncated.into();
        reply["observation"]["truncated"] = true.into();
        reply["presentation"] = json!({
            "filtered": true,
            "complete": false,
            "capture_truncated": capture_truncated,
            "strategy": "find_filter",
            "find": queries,
            "matches_per_query": counts,
            "context_lines": context,
            "matched_lines": 0,
            "total_lines": total,
            "shown_lines": shown,
            "omitted_lines": omitted,
            "fallback_reason": "no_match",
        });
        return;
    }

    let tree = line_tree(&lines);
    let mut keep = vec![false; total];
    for k in &mut keep[..hdr_end] {
        *k = true;
    }
    let budget = if cap_output {
        FIND_OUTPUT_BUDGET.saturating_sub(FIND_MARKER_RESERVE)
    } else {
        usize::MAX
    };
    let mut kept_bytes: usize = lines[..hdr_end].iter().map(|l| l.len() + 1).sum();
    let mut gap_count: usize = usize::from(hdr_end < total);
    let mut kept_matches = 0usize;
    let mut omitted_matches = 0usize;

    let try_admit = |keep: &mut [bool],
                     kept_bytes: &mut usize,
                     gap_count: &mut usize,
                     indices: &[usize]|
     -> bool {
        let saved_bytes = *kept_bytes;
        let saved_gaps = *gap_count;
        let mut flipped = Vec::with_capacity(indices.len());
        for &k in indices {
            if keep[k] {
                continue;
            }
            let left_false = k > 0 && !keep[k - 1];
            let right_false = k + 1 < total && !keep[k + 1];
            if left_false && right_false {
                *gap_count += 1;
            } else if !left_false && !right_false {
                *gap_count = gap_count.saturating_sub(1);
            }
            keep[k] = true;
            *kept_bytes = kept_bytes.saturating_add(lines[k].len() + 1);
            flipped.push(k);
        }
        if cap_output
            && kept_bytes.saturating_add(gap_count.saturating_mul(FIND_GAP_MARKER_MAX_BYTES))
                > budget
        {
            for k in flipped {
                keep[k] = false;
            }
            *kept_bytes = saved_bytes;
            *gap_count = saved_gaps;
            return false;
        }
        true
    };

    for &mi in &matched_indices {
        // Compute candidate lines for this match: layer header + ancestor chain + ±context in same layer.
        let mut needed = Vec::new();
        let mut anc = tree[mi].parent;
        while let Some(p) = anc {
            if !keep[p] {
                needed.push(p);
            }
            anc = tree[p].parent;
        }
        // Ensure layer line is kept if match is in L2+.
        let layer_idx = layer_of[mi];
        if let Some(li) = layer_idx
            && !keep[li]
        {
            needed.push(li);
        }
        let start = mi.saturating_sub(context).max(hdr_end);
        let end = mi.saturating_add(context).saturating_add(1).min(total);
        for k in start..end {
            if layer_of[k] == layer_of[mi] && !keep[k] {
                needed.push(k);
            }
        }
        needed.sort_unstable();
        needed.dedup();

        if try_admit(&mut keep, &mut kept_bytes, &mut gap_count, &needed) {
            kept_matches += 1;
            continue;
        }
        // Fall back to just the match line + layer + ancestors when the full context window is too big.
        let mut core = Vec::new();
        let mut a = tree[mi].parent;
        while let Some(p) = a {
            if !keep[p] {
                core.push(p);
            }
            a = tree[p].parent;
        }
        if let Some(li) = layer_idx
            && !keep[li]
        {
            core.push(li);
        }
        if !keep[mi] {
            core.push(mi);
        }
        core.sort_unstable();
        core.dedup();
        if try_admit(&mut keep, &mut kept_bytes, &mut gap_count, &core) {
            kept_matches += 1;
        } else {
            omitted_matches += 1;
        }
    }

    let (rendered, shown, omitted, final_omitted_matches) = if cap_output && kept_matches == 0 {
        // Even the first match + ancestors exceeded FIND_OUTPUT_BUDGET: emit a strictly
        // bounded UTF-8 excerpt of the first matching line instead of exceeding the cap.
        let first_idx = matched_indices[0];
        let extra_omitted = matched.saturating_sub(1);
        let notice = if extra_omitted > 0 {
            let noun = if extra_omitted == 1 {
                "match"
            } else {
                "matches"
            };
            format!(
                "[… matched line truncated and {extra_omitted} more matching {noun} omitted (find cap); use --save-full page.json …]"
            )
        } else {
            "[… matched line truncated (find cap); use --save-full page.json …]".to_owned()
        };
        let mut out: Vec<String> = Vec::new();
        let mut used = notice.len() + 1;
        for &hdr in &lines[..hdr_end] {
            if used.saturating_add(hdr.len() + 1) < FIND_OUTPUT_BUDGET {
                out.push(hdr.to_owned());
                used += hdr.len() + 1;
            }
        }
        let max_line_bytes = FIND_OUTPUT_BUDGET.saturating_sub(used + 4);
        let raw_match = lines[first_idx];
        let mut end = max_line_bytes.min(raw_match.len());
        while end > 0 && !raw_match.is_char_boundary(end) {
            end -= 1;
        }
        out.push(format!("{}…", &raw_match[..end]));
        out.push(notice);
        let shown = hdr_end.min(out.len().saturating_sub(2)) + 1;
        let omitted = total.saturating_sub(shown);
        (out.join("\n"), shown, omitted, extra_omitted)
    } else {
        let mut output = Vec::new();
        let mut pending = 0usize;
        for (i, line) in lines.iter().enumerate() {
            if keep[i] {
                if pending > 0 {
                    let noun = if pending == 1 { "line" } else { "lines" };
                    output.push(format!("[… {pending} {noun} omitted …]"));
                    pending = 0;
                }
                output.push((*line).to_owned());
            } else {
                pending += 1;
            }
        }
        if pending > 0 {
            let noun = if pending == 1 { "line" } else { "lines" };
            output.push(format!("[… {pending} {noun} omitted …]"));
        }
        if omitted_matches > 0 {
            let noun = if omitted_matches == 1 {
                "match"
            } else {
                "matches"
            };
            output.push(format!(
                "[… {omitted_matches} more matching {noun} omitted (find cap); narrow --find or use --save-full page.json …]"
            ));
        }
        let omitted = keep.iter().filter(|&&k| !k).count();
        let shown = total - omitted;
        (output.join("\n"), shown, omitted, omitted_matches)
    };
    debug_assert!(
        !cap_output || rendered.len() <= FIND_OUTPUT_BUDGET,
        "find output exceeded budget: {} > {}",
        rendered.len(),
        FIND_OUTPUT_BUDGET
    );
    reply["observation"]["text"] = rendered.into();
    reply["observation"]["capture_truncated"] = capture_truncated.into();
    reply["observation"]["truncated"] = (capture_truncated || omitted > 0).into();
    reply["presentation"] = json!({
        "filtered": omitted > 0 || (cap_output && kept_matches == 0),
        "complete": !capture_truncated && omitted == 0 && !(cap_output && kept_matches == 0),
        "capture_truncated": capture_truncated,
        "strategy": "find_filter",
        "find": queries,
        "matches_per_query": counts,
        "context_lines": context,
        "matched_lines": matched,
        "first_match_line": matched_indices[0] + 1,
        "total_lines": total,
        "shown_lines": shown,
        "omitted_lines": omitted,
        "omitted_matches": final_omitted_matches,
    });
}

pub(crate) fn filter(reply: &mut Value, needles: &[String], context: usize) {
    filter_with_limit(reply, needles, context, usize::MAX);
}

pub(crate) fn filter_with_limit(
    reply: &mut Value,
    needles: &[String],
    context: usize,
    limit: usize,
) {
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
    // An overflow index must refer to the original line numbers, never to
    // synthetic omission markers in a partially filtered page.
    if result.len() > limit {
        return;
    }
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
        assert!(view.text.len() < 5 * 1024 && view.text.ends_with(protected));
        assert_eq!(view.text.matches("一条").count() + view.omitted_lines, 900);
        assert!(preview(&page.replace("@vom 1", "@vom 2")).is_none());
        assert!(preview(&format!("@vom 1\n{}", protected.repeat(20))).is_none());
        let huge_protected = preview(&format!("@vom 1\n{}", protected.repeat(100))).unwrap();
        assert_eq!(huge_protected.strategy, "hard_cap_preview");
        assert!(huge_protected.text.len() <= HARD_PREVIEW_BUDGET);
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
        assert!(view.text.contains(&format!("use {PREVIEW_RECOVER_HINT}")));
        assert!(!view.text.contains("--match-text"));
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
                .contains("form \"Order form 50\"\n    @e50 button \"Update order 50\"")
        );
        assert!(view.text.contains("alert \"Orders may change\""));
    }

    #[test]
    fn preview_folds_footer_and_oversized_nav_chrome_while_keeping_search_and_main() {
        let mut page = String::from(
            "@vom 1\n@view 1280x720\n@layers 1 focus=L1\nL1 page\n  banner\n    search\n      @e1 searchbox \"Search products\" [empty]\n    navigation \"Categories\"\n",
        );
        for i in 1..=120 {
            writeln!(page, "      @e{} link \"Category Department {i}\"", i + 1).unwrap();
        }
        page.push_str("  main\n    heading \"Shoe Racks\"\n");
        for i in 1..=60 {
            writeln!(
                page,
                "    listitem\n      @e{} link \"Shoe Rack Model {i} (12 Pairs Heavy Duty Organizer)\"\n      StaticText \"${i}.99\"",
                200 + i
            )
            .unwrap();
        }
        page.push_str("    navigation \"Pagination\"\n      @e999 link \"Next\"\n");
        page.push_str("  contentinfo\n");
        for i in 1..=60 {
            writeln!(
                page,
                "    @e{} link \"Footer Policy Document {i}\"",
                500 + i
            )
            .unwrap();
        }
        assert!(page.len() > SOFT_PREVIEW_BUDGET);

        let view = preview(&page).expect("large chrome-heavy page must fold");
        assert!(view.text.len() <= HARD_PREVIEW_BUDGET);
        assert!(view.text.contains("searchbox \"Search products\""));
        assert!(view.text.contains("heading \"Shoe Racks\""));
        assert!(view.text.contains("link \"Next\""));
        assert!(!view.text.contains("Footer Policy Document 55"));
        assert!(!view.text.contains("Category Department 110"));
    }

    #[test]
    fn incremental_diff_emits_compact_hunks_and_collapses_large_removals() {
        let mut prev = String::from(
            "@vom 1\n@view 1280x720\n@layers 1 focus=L1\nL1 page\n  main\n    form \"Search\"\n      @e1 textbox \"Query\" [empty]\n      @e2 button \"Go\"\n    list\n",
        );
        for i in 1..=80 {
            writeln!(
                prev,
                "      listitem\n        @e{} link \"Old Item {i}\"",
                10 + i
            )
            .unwrap();
        }
        let next_small = prev.replace(
            "@e1 textbox \"Query\" [empty]",
            "@e1 textbox \"Query\" [filled] =\"shoe rack\"",
        );
        let diff = diff_vom(&prev, &next_small, Some("obs-1".into())).unwrap();
        assert_eq!(diff.changed_lines, 2);
        assert!(diff.text.starts_with("@vom-diff 1\n"));
        assert!(diff.text.contains("form \"Search\""));
        assert!(diff.text.contains("-       @e1 textbox \"Query\" [empty]"));
        assert!(
            diff.text
                .contains("+       @e1 textbox \"Query\" [filled] =\"shoe rack\"")
        );
        assert!(diff.text.len() < 512);

        // Layer switch (modal opening) must return None so full modal is displayed.
        let modal = prev.replace(
            "@layers 1 focus=L1\nL1 page",
            "@layers 2 focus=L1\nL1 dialog",
        );
        assert!(diff_vom(&prev, &modal, None).is_none());

        // Large contiguous removal collapses into a single summary line.
        let mut next_ajax = String::from(
            "@vom 1\n@view 1280x720\n@layers 1 focus=L1\nL1 page\n  main\n    form \"Search\"\n      @e1 textbox \"Query\" [empty]\n      @e2 button \"Go\"\n    list\n",
        );
        for i in 1..=70 {
            writeln!(
                next_ajax,
                "      listitem\n        @e{} link \"Old Item {i}\"",
                10 + i
            )
            .unwrap();
        }
        next_ajax.push_str("      listitem\n        @e900 link \"Filtered Best Match\"\n");
        let ajax_diff = diff_vom(&prev, &next_ajax, Some("obs-1".into())).unwrap();
        assert!(ajax_diff.text.contains("lines removed]"));
        assert!(
            ajax_diff
                .text
                .contains("+         @e900 link \"Filtered Best Match\"")
        );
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

    #[test]
    fn hard_preview_prioritizes_main_over_large_sidebar_and_folds_complementary() {
        use std::fmt::Write as _;
        let mut page = String::from("@vom 1\n@view 1280x800\nL1 page\n  RootWebArea \"Admin\"\n");
        page.push_str("    banner\n");
        for i in 1..=20 {
            let _ = writeln!(page, "      @e{i} link \"Header Item {i}\"");
        }
        page.push_str("    complementary \"Sidebar\"\n");
        for i in 1..=80 {
            let _ = writeln!(
                page,
                "      @e{} link \"Sidebar Module {i} Configuration\"",
                100 + i
            );
        }
        page.push_str("    main\n      heading \"Orders\"\n      form \"Filter Orders\"\n        @e500 textbox \"Order ID\" [empty]\n        @e501 button \"Apply Filter\"\n      table\n");
        for i in 1..=60 {
            let _ = writeln!(
                page,
                "        row \"ORD-{i:04}\"\n          @e{} link \"View\" [ctx: ORD-{i:04}]",
                600 + i
            );
        }

        let view = preview(&page).expect("large admin page must produce compact preview");
        assert!(view.text.len() <= HARD_PREVIEW_BUDGET);
        // Main landmark form + leading table rows must survive instead of being crowded out by sidebar.
        assert!(view.text.contains("main"));
        assert!(view.text.contains("textbox \"Order ID\""));
        assert!(view.text.contains("button \"Apply Filter\""));
        assert!(view.text.contains("ORD-0001"));
        // Oversized complementary sidebar must not dominate the preview.
        assert!(!view.text.contains("Sidebar Module 60"));
    }

    #[test]
    fn find_keeps_layer_boundaries_on_broad_queries_and_caps_misses() {
        let text = format!(
            "@vom 1\n@view 1280x800\n@layers 2 focus=L1\nL1 dialog\n  button \"Dismiss\"\nL2 page\n  main\n{}",
            "    cell \"Value\"\n".repeat(10_000)
        );
        let mut hit = json!({"observation": {"text": text}});
        find(&mut hit, &["value".into()], 4, true);
        let rendered = hit["observation"]["text"].as_str().unwrap();
        assert!(rendered.contains("L2 page\n  main\n    cell"));
        assert!(!rendered.contains("Dismiss"));
        assert_eq!(hit["presentation"]["matched_lines"], 10_000);
        assert!(rendered.len() <= FIND_OUTPUT_BUDGET);

        let mut miss = json!({"observation": {"text": text}});
        find(&mut miss, &["界".repeat(3000)], 4, true);
        assert!(miss["observation"]["text"].as_str().unwrap().len() <= FIND_OUTPUT_BUDGET);
        assert_eq!(miss["presentation"]["fallback_reason"], "no_match");
        assert_eq!(miss["presentation"]["shown_lines"], 0);
    }

    #[test]
    fn find_returns_matching_lines_with_ancestors_bounded_and_never_dumps_on_miss() {
        use std::fmt::Write as _;
        let mut text = String::from(
            "@vom 1\n@view 1280x800\n@layers 1 focus=L1\nL1 page\n  RootWebArea \"Orders\"\n    main\n      table\n",
        );
        for i in 1..=300 {
            let _ = writeln!(
                text,
                "        row \"000000{i:03} Customer {i}\"\n          @e{} checkbox \"Select\" [ctx: 000000{i:03}]\n          @e{} link \"View\" [ctx: 000000{i:03}]\n          cell \"customer{i}@example.com\"",
                i * 2,
                i * 2 + 1
            );
        }

        // 1. Targeted case-insensitive search finds exact row + ancestor chain + nearby action refs.
        let mut hit = json!({"observation": {"text": text, "truncated": false}});
        find(&mut hit, &["CUSTOMER245@EXAMPLE.COM".into()], 2, true);
        let hit_text = hit["observation"]["text"].as_str().unwrap();
        assert!(
            hit_text.len() < 1024,
            "targeted find must stay tiny: {hit_text}"
        );
        assert!(hit_text.contains("main"));
        assert!(hit_text.contains("table"));
        assert!(hit_text.contains("000000245"));
        assert!(hit_text.contains("link \"View\" [ctx: 000000245]"));
        assert_eq!(hit["presentation"]["strategy"], "find_filter");
        assert_eq!(hit["presentation"]["matched_lines"], 1);
        assert_eq!(hit["presentation"]["filtered"], true);

        // 2. Broad / sparse search is strictly capped <= FIND_OUTPUT_BUDGET (8192 bytes)
        //    including all gap markers and footer.
        let mut broad = json!({"observation": {"text": text, "truncated": false}});
        find(&mut broad, &["example.com".into()], 0, true);
        let broad_text = broad["observation"]["text"].as_str().unwrap();
        assert!(
            broad_text.len() <= FIND_OUTPUT_BUDGET,
            "sparse find exceeded 8 KiB cap: {} > {FIND_OUTPUT_BUDGET}",
            broad_text.len()
        );
        assert!(broad_text.contains("more matching"));
        assert_eq!(broad["presentation"]["matched_lines"], 300);

        // 2b. Oversized single first match line (> 8 KiB) is strictly bounded <= FIND_OUTPUT_BUDGET.
        let huge_line = format!(
            "@vom 1\nL1 page\n  RootWebArea \"Huge\"\n    paragraph \"Needle {}\"\n",
            "x".repeat(12_000)
        );
        let mut oversized = json!({"observation": {"text": huge_line, "truncated": false}});
        find(&mut oversized, &["Needle".into()], 2, true);
        let oversized_text = oversized["observation"]["text"].as_str().unwrap();
        assert!(
            oversized_text.len() <= FIND_OUTPUT_BUDGET,
            "oversized single match exceeded 8 KiB cap: {} > {FIND_OUTPUT_BUDGET}",
            oversized_text.len()
        );
        assert!(oversized_text.contains("Needle"));
        assert!(oversized_text.contains("matched line truncated (find cap)"));

        // 3. Zero matches NEVER dumps the whole page.
        let mut miss = json!({"observation": {"text": text, "truncated": false}});
        find(&mut miss, &["does-not-exist-xyz".into()], 4, true);
        let miss_text = miss["observation"]["text"].as_str().unwrap();
        assert!(miss_text.len() < 300);
        assert!(miss_text.contains("[no VOM lines matched --find \"does-not-exist-xyz\""));
        assert_eq!(miss["presentation"]["matched_lines"], 0);
        assert_eq!(miss["presentation"]["fallback_reason"], "no_match");
    }
}
