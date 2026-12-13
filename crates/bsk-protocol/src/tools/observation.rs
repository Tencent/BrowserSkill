//! Observation tools (`tool.snapshot`, `tool.snapshot_mhtml`, `tool.observe`, `tool.get_html`, `tool.screenshot`, `tool.pdf`).

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::{ActionExpectation, JavaScriptDialogInfo};

// ---------------------------------------------------------------------------
// snapshot
// ---------------------------------------------------------------------------

/// Parameters for `tool.snapshot` — produce an indented accessibility
/// tree for one tab plus a fresh `@e<N>` ref-store on the extension
/// side (design §4 / §7).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SnapshotParams {
    pub session_id: String,
    /// Optional target tab. Defaults to the Agent Window's currently
    /// active tab.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    /// Cap the depth of the rendered tree (defense against very deep
    /// pages). Implementation-defined default; agents typically use
    /// `Some(16)` for "browse and read" prompts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<u32>,
    /// Soft cap on rendered tokens (approximate; extension uses a
    /// best-effort heuristic based on character count).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    /// Optional cooperation context validated by the extension without renewing control.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SnapshotResult {
    /// Token identifying the current ref map; pass to drag to reject stale refs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observation_id: Option<String>,
    /// Indented aria-snapshot text. Refs are rendered as `@e<N>` so the
    /// agent can copy them into subsequent `tool.click` / `tool.fill`
    /// selectors.
    pub text: String,
    /// Number of `@e<N>` refs registered for this session by this
    /// snapshot. Equivalent to the size of the new ref-store map.
    pub ref_count: u32,
    /// Tab the snapshot was actually computed for (after resolving the
    /// optional `tab_id` default).
    pub tab_id: i64,
    /// Whether the rendered tree was truncated because of `max_depth` /
    /// `max_tokens`. Agents may re-run with looser caps.
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dialogs: Vec<JavaScriptDialogInfo>,
}

// ---------------------------------------------------------------------------
// observe
// ---------------------------------------------------------------------------

/// Parameters for `tool.observe` — produce a semantic VOM observation
/// for one tab plus a fresh `@e<N>` ref-store on the extension side.
///
/// Unlike `tool.snapshot`, this path may run bounded perception probes
/// such as hover-surface discovery, but only when `probe_hover` asks for
/// them. It must not submit input, click, navigate, or otherwise commit
/// page state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ObserveParams {
    /// Continue a retained observation; does not recapture the page.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub session_id: String,
    /// Optional target tab. Defaults to the Agent Window's currently
    /// active tab.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    /// Cap the depth of the rendered VOM tree.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_depth: Option<u32>,
    /// Soft cap on rendered tokens (approximate; extension uses a
    /// best-effort heuristic based on character count).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    /// Include implementation diagnostics for conditional surface probes.
    #[serde(default)]
    pub debug_surfaces: bool,
    /// Opt in to active hover probing: the extension moves the real cursor
    /// over a bounded set of controls to discover hover-only menus and
    /// tooltips.
    ///
    /// Off by default. Probing costs seconds of wall clock, mutates the live
    /// page, and pays off only on pages whose content is genuinely hidden
    /// behind hover. Request it when a static observation looks like it is
    /// missing hover-revealed structure.
    #[serde(default)]
    pub probe_hover: bool,
    /// Context actually returned by sync. Reusable for target-policy DOM actions;
    /// strict policy consumes it after one action. Never fill it from cached state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String")]
    pub context_id: Option<String>,
    /// Sync's single-use baseline for untargeted/visual actions under target policy,
    /// including untargeted keys and displacement-only drags. Drags with a
    /// target ref/selector need only context_id. A script needs it only when it
    /// states no expect facts; passing both checks the whole page as well.
    /// Strict-policy drag instead accepts its legacy ref-map observation token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observation_id: Option<String>,
    /// Strict policy only: observed decision regions. Target policy requires exact
    /// business facts in expect; regions cannot be translated to facts automatically.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<String>", length(max = 16))]
    pub depends_on: Option<Vec<String>>,
    /// Literal conditions checked before input. Selectors search the main document;
    /// use observed refs for iframe/shadow-root targets. Text includes all whitespace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<ActionExpectation>", length(max = 16))]
    pub expect: Option<Vec<ActionExpectation>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SurfaceProbePoint {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SurfaceProbeDebug {
    pub trigger_backend_node_id: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trigger_point: Option<SurfaceProbePoint>,
    pub trigger_action: String,
    pub sub_items: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confidence: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ObserveDebug {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub surface_probes: Vec<SurfaceProbeDebug>,
}

/// Reports what active hover probing did during an observation, so the agent
/// can judge how far the live page may have drifted from the returned text.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct HoverProbeReport {
    /// The real cursor was moved over page content during this observation.
    pub performed: bool,
    /// Hovering surfaced content the static tree does not contain, so the page
    /// reacts to the cursor and may not have fully reverted.
    pub revealed_content: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ObserveResult {
    /// Token identifying the current ref map; pass to drag to reject stale refs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observation_id: Option<String>,
    /// Continue omitted content from this same observation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    /// Semantic VOM observation text. Refs are rendered as `@e<N>` so
    /// the agent can copy them into subsequent interaction tools.
    pub text: String,
    /// Number of `@e<N>` refs registered for this session by this
    /// observation. Equivalent to the size of the new ref-store map.
    pub ref_count: u32,
    /// Tab the observation was computed for.
    pub tab_id: i64,
    /// Whether the rendered tree was truncated because of `max_depth` /
    /// `max_tokens`. Agents may re-run with looser caps.
    #[serde(default)]
    pub truncated: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dialogs: Vec<JavaScriptDialogInfo>,
    /// Present only when `probe_hover` was requested and probing actually ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hover_probe: Option<HoverProbeReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub debug: Option<ObserveDebug>,
}

// ---------------------------------------------------------------------------
// get_html
// ---------------------------------------------------------------------------

/// Parameters for `tool.get_html`. Either give a tab and (optionally) a
/// snapshot ref to scope the dump to one subtree, or leave both empty
/// to fall back to the Agent Window's active tab and the document
/// root.
///
/// The wire field is `"ref"` (a Rust keyword); the Rust binding lives
/// in [`Self::ref_`] and uses serde rename / alias so JSON stays clean.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GetHtmlParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    /// Optional `@e<N>` ref allocated by the last `tool.snapshot`.
    /// Accepts both `"e3"` and `"@e3"`. When given the extension calls
    /// `DOM.getOuterHTML({ backendNodeId })` for the matching node;
    /// otherwise it fetches the document element.
    #[serde(
        rename = "ref",
        alias = "ref_",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub ref_: Option<String>,
    /// Truncate the HTML to at most this many bytes. Optional;
    /// extension applies a sensible default (`524288` = 512 KiB) when
    /// omitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<u32>,
    /// Optional cooperation context validated by the extension without renewing control.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct GetHtmlResult {
    pub html: String,
    /// True when `html` was truncated to honour `max_bytes`. Agents
    /// should treat the missing tail as elided.
    #[serde(default)]
    pub truncated: bool,
    /// Total byte length of the original (un-truncated) HTML payload.
    pub byte_size: u64,
    pub tab_id: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dialogs: Vec<JavaScriptDialogInfo>,
}

// ---------------------------------------------------------------------------
// screenshot
// ---------------------------------------------------------------------------

/// Parameters for `tool.screenshot`. Omit `ref` to capture the visible
/// tab; pass an `@e<N>` ref from the last `tool.snapshot` to crop to
/// that element.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ScreenshotParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    /// Optional `@e<N>` ref allocated by the last `tool.snapshot`.
    /// Accepts both `"e3"` and `"@e3"`.
    #[serde(
        rename = "ref",
        alias = "ref_",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub ref_: Option<String>,
    /// Optional cooperation context validated by the extension without renewing control.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScreenshotResult {
    /// Single-use visual point-click capture, in the original PNG coordinate space.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_id: Option<String>,
    /// Image remains viewable but cannot authorize a point click.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_unavailable: Option<String>,
    /// Base64-encoded PNG payload (no `data:` prefix).
    pub image_base64: String,
    /// Pixel width parsed from the PNG IHDR. May be `0` when parsing
    /// fails (extension only logs a warning in that case so the agent
    /// still gets the image).
    #[serde(default)]
    pub width: u32,
    /// Pixel height (see [`Self::width`]).
    #[serde(default)]
    pub height: u32,
    /// Always `"png"` in v0.1; reserved for future JPEG / WebP support.
    pub format: String,
    pub tab_id: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dialogs: Vec<JavaScriptDialogInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum ScreenshotScope {
    Follow,
    Current,
}

/// Scroll the session's active web page from top to bottom. PNG bytes are
/// exported in bounded chunks through `tool.screenshot_read`, then released.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ScreenshotFullPageParams {
    /// Follow appended content (default), or capture the initial document height.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScreenshotScope>,
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    /// Capture and PNG encoding deadline; defaults to 120000 milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u32>,
    /// Context actually returned by sync. Reusable for target-policy DOM actions;
    /// strict policy consumes it after one action. Never fill it from cached state.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String")]
    pub context_id: Option<String>,
    /// Sync's single-use baseline for untargeted/visual actions under target policy,
    /// including untargeted keys and displacement-only drags. Drags with a
    /// target ref/selector need only context_id. A script needs it only when it
    /// states no expect facts; passing both checks the whole page as well.
    /// Strict-policy drag instead accepts its legacy ref-map observation token.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observation_id: Option<String>,
    /// Strict policy only: observed decision regions. Target policy requires exact
    /// business facts in expect; regions cannot be translated to facts automatically.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<String>", length(max = 16))]
    pub depends_on: Option<Vec<String>>,
    /// Literal conditions checked before input. Selectors search the main document;
    /// use observed refs for iframe/shadow-root targets. Text includes all whitespace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(with = "Vec<ActionExpectation>", length(max = 16))]
    pub expect: Option<Vec<ActionExpectation>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScreenshotFullPageResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScreenshotScope>,
    /// Opaque, session-scoped export capability. Never an agent filesystem path.
    pub capture_id: String,
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub tab_id: i64,
    pub byte_size: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dialogs: Vec<JavaScriptDialogInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ScreenshotReadParams {
    pub session_id: String,
    pub capture_id: String,
    /// Byte offset, allowing an interrupted chunk request to be retried.
    pub offset: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScreenshotReadResult {
    /// At most 256 KiB of PNG bytes, base64 encoded.
    pub data_base64: String,
    pub next_offset: u64,
    pub eof: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ScreenshotReleaseParams {
    pub session_id: String,
    pub capture_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ScreenshotReleaseResult {
    pub released: bool,
}

// ---------------------------------------------------------------------------
// pdf
// ---------------------------------------------------------------------------

/// Standard paper size presets for `tool.pdf` (`Page.printToPDF`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum PdfPaper {
    #[serde(rename = "A4", alias = "a4")]
    A4,
    #[serde(rename = "Letter", alias = "letter")]
    Letter,
}

/// Parameters for `tool.pdf` — export a tab to PDF via CDP `Page.printToPDF`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct PdfParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    /// Standard paper size preset (`"A4"` or `"Letter"`). Defaults to Chrome's
    /// default (US Letter, 8.5 × 11 in) when omitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paper: Option<PdfPaper>,
    /// Print in landscape orientation (defaults to portrait / `false`).
    #[serde(default)]
    pub landscape: bool,
    /// Include CSS background colors and images (`printBackground`, defaults to `false`).
    #[serde(default)]
    pub background: bool,
    /// Optional cooperation context validated by the extension without renewing control.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct PdfResult {
    /// Base64-encoded PDF payload returned by `Page.printToPDF`.
    pub pdf_base64: String,
    /// Decoded byte length of the PDF payload.
    pub byte_size: u64,
    pub tab_id: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dialogs: Vec<JavaScriptDialogInfo>,
}

// ---------------------------------------------------------------------------
// snapshot_mhtml
// ---------------------------------------------------------------------------

/// Parameters for `tool.snapshot_mhtml` — capture a single-file MHTML archive
/// of one tab via CDP `Page.captureSnapshot({ format: "mhtml" })`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SnapshotMhtmlParams {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    /// Optional cooperation context validated by the extension without renewing control.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SnapshotMhtmlResult {
    /// Raw MHTML archive text returned by `Page.captureSnapshot`.
    pub data: String,
    /// UTF-8 byte length of the MHTML archive.
    pub byte_size: u64,
    pub tab_id: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dialogs: Vec<JavaScriptDialogInfo>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn get_html_params_serialises_with_ref_field_name() {
        let p = GetHtmlParams {
            session_id: "abcd".into(),
            tab_id: Some(7),
            ref_: Some("@e3".into()),
            max_bytes: Some(1024),
            context_id: None,
        };
        let v = serde_json::to_value(&p).unwrap();
        // Wire field name is `ref`, never `ref_`.
        assert_eq!(v.get("ref").and_then(|v| v.as_str()), Some("@e3"));
        assert!(v.get("ref_").is_none());
        let round: GetHtmlParams = serde_json::from_value(v).unwrap();
        assert_eq!(round, p);
    }

    #[test]
    fn get_html_params_accepts_both_ref_aliases() {
        let from_wire: GetHtmlParams =
            serde_json::from_value(json!({ "session_id": "a", "ref": "e1" })).unwrap();
        assert_eq!(from_wire.ref_.as_deref(), Some("e1"));

        let from_alias: GetHtmlParams =
            serde_json::from_value(json!({ "session_id": "a", "ref_": "e2" })).unwrap();
        assert_eq!(from_alias.ref_.as_deref(), Some("e2"));
    }

    #[test]
    fn snapshot_result_round_trips_with_ref_count() {
        let r = SnapshotResult {
            observation_id: None,
            text: "root\n  @e1 button \"submit\"\n".into(),
            ref_count: 1,
            tab_id: 42,
            truncated: false,
            dialogs: vec![],
        };
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["ref_count"], 1);
        assert_eq!(v["text"], "root\n  @e1 button \"submit\"\n");
        let round: SnapshotResult = serde_json::from_value(v).unwrap();
        assert_eq!(round, r);
    }

    #[test]
    fn screenshot_params_serialises_with_ref_field_name() {
        let p = ScreenshotParams {
            session_id: "abcd".into(),
            tab_id: Some(7),
            ref_: Some("@e3".into()),
            context_id: None,
        };
        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v.get("ref").and_then(|v| v.as_str()), Some("@e3"));
        assert!(v.get("ref_").is_none());
        let round: ScreenshotParams = serde_json::from_value(v).unwrap();
        assert_eq!(round, p);
    }

    #[test]
    fn screenshot_params_accepts_both_ref_aliases() {
        let from_wire: ScreenshotParams =
            serde_json::from_value(json!({ "session_id": "a", "ref": "e1" })).unwrap();
        assert_eq!(from_wire.ref_.as_deref(), Some("e1"));

        let from_alias: ScreenshotParams =
            serde_json::from_value(json!({ "session_id": "a", "ref_": "e2" })).unwrap();
        assert_eq!(from_alias.ref_.as_deref(), Some("e2"));
    }

    #[test]
    fn screenshot_result_round_trips_with_image_fields() {
        let r = ScreenshotResult {
            capture_id: None,
            capture_unavailable: None,
            image_base64: "iVBORw0KGgo=".into(),
            width: 800,
            height: 600,
            format: "png".into(),
            tab_id: 7,
            dialogs: vec![],
        };
        let v = serde_json::to_value(&r).unwrap();
        let round: ScreenshotResult = serde_json::from_value(v).unwrap();
        assert_eq!(round, r);
    }

    #[test]
    fn observe_result_round_trips_with_ref_count() {
        let r = ObserveResult {
            observation_id: None,
            next_cursor: None,
            text: "@vom 1\n  @e1 button \"submit\"\n".into(),
            ref_count: 1,
            tab_id: 42,
            truncated: false,
            dialogs: Vec::new(),
            hover_probe: None,
            debug: None,
        };
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v.get("ref_count").and_then(|v| v.as_u64()), Some(1));
        let round: ObserveResult = serde_json::from_value(v).unwrap();
        assert_eq!(round, r);
    }

    #[test]
    fn observe_cursor_round_trips_without_changing_snapshot() {
        let params: ObserveParams = serde_json::from_value(json!({
            "session_id": "s1", "cursor": "next-page", "max_tokens": 100
        }))
        .unwrap();
        assert_eq!(params.cursor.as_deref(), Some("next-page"));
        assert_eq!(serde_json::to_value(params).unwrap()["cursor"], "next-page");
        let result: ObserveResult = serde_json::from_value(json!({
            "text": "@more", "ref_count": 0, "tab_id": 4,
            "truncated": true, "next_cursor": "next-page"
        }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(result).unwrap()["next_cursor"],
            "next-page"
        );
    }

    #[test]
    fn observe_params_default_to_no_hover_probing() {
        let params: ObserveParams =
            serde_json::from_value(serde_json::json!({ "session_id": "s1" })).unwrap();
        assert!(!params.probe_hover);
    }

    #[test]
    fn observe_result_round_trips_with_hover_probe_report() {
        let r = ObserveResult {
            observation_id: None,
            next_cursor: None,
            text: "@vom 1\n".into(),
            ref_count: 0,
            tab_id: 42,
            truncated: false,
            dialogs: Vec::new(),
            hover_probe: Some(HoverProbeReport {
                performed: true,
                revealed_content: true,
            }),
            debug: None,
        };
        let v = serde_json::to_value(&r).unwrap();
        let round: ObserveResult = serde_json::from_value(v).unwrap();
        assert_eq!(round, r);
    }

    #[test]
    fn pdf_params_and_result_round_trip() {
        let p = PdfParams {
            session_id: "s1".into(),
            tab_id: Some(9),
            paper: Some(PdfPaper::A4),
            landscape: true,
            background: true,
            context_id: None,
        };
        let v = serde_json::to_value(&p).unwrap();
        assert_eq!(v["paper"], "A4");
        assert_eq!(v["landscape"], true);
        assert_eq!(v["background"], true);
        let round: PdfParams = serde_json::from_value(v).unwrap();
        assert_eq!(round, p);

        // Case-insensitive paper aliases and defaults.
        let minimal: PdfParams =
            serde_json::from_value(json!({ "session_id": "s1", "paper": "letter" })).unwrap();
        assert_eq!(minimal.paper, Some(PdfPaper::Letter));
        assert!(!minimal.landscape);
        assert!(!minimal.background);

        let r = PdfResult {
            pdf_base64: "JVBERi0xLjQ=".into(),
            byte_size: 8,
            tab_id: 9,
            dialogs: vec![],
        };
        let rv = serde_json::to_value(&r).unwrap();
        let rround: PdfResult = serde_json::from_value(rv).unwrap();
        assert_eq!(rround, r);
    }

    #[test]
    fn snapshot_mhtml_params_and_result_round_trip() {
        let p = SnapshotMhtmlParams {
            session_id: "s1".into(),
            tab_id: Some(3),
            context_id: None,
        };
        let v = serde_json::to_value(&p).unwrap();
        let round: SnapshotMhtmlParams = serde_json::from_value(v).unwrap();
        assert_eq!(round, p);

        let r = SnapshotMhtmlResult {
            data: "From: <Saved by Blink>\r\nMIME-Version: 1.0\r\n".into(),
            byte_size: 42,
            tab_id: 3,
            dialogs: vec![],
        };
        let rv = serde_json::to_value(&r).unwrap();
        let rround: SnapshotMhtmlResult = serde_json::from_value(rv).unwrap();
        assert_eq!(rround, r);
    }
}
