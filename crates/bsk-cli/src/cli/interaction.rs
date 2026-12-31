//! `bsk click` / `bsk focus` / `bsk blur` / `bsk fill` / `bsk press`
//! interaction tools.
//!
//! The `<target>` positional accepts either a snapshot ref (`@e3`,
//! `e3`) or a CSS selector. Use `--ref` / `--selector` explicitly when
//! the value is ambiguous.

use std::path::PathBuf;

use anyhow::Context;
use bsk_protocol::Method;
use bsk_protocol::tools::{
    BlurParams, BlurResult, ClickParams, ClickResult, FillParams, FillResult, FocusParams,
    FocusResult, HoverParams, HoverResult, KeyModifier, MouseButton, PressParams, PressResult,
    SelectParams, SelectResult,
};
use clap::{Args, ValueEnum};

use crate::cli::business_rpc::ipc_timeout;
use crate::cli::dialogs::print_dialog_summaries;
use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{CliError, Format};
use crate::cli::navigate::parse_timeout_ms;

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum CliMouseButton {
    Left,
    Middle,
    Right,
}

impl From<CliMouseButton> for MouseButton {
    fn from(v: CliMouseButton) -> Self {
        match v {
            CliMouseButton::Left => MouseButton::Left,
            CliMouseButton::Middle => MouseButton::Middle,
            CliMouseButton::Right => MouseButton::Right,
        }
    }
}

/// Decide whether a token is a named special key (`Enter`, `Tab`, `F5`, `ArrowDown`, …)
/// or a modifier combo (`Ctrl+A`, `Shift+Tab`, …) accepted by `tool.press`.
/// None of these tokens are standard HTML element tags or CSS selectors.
pub(crate) fn is_named_or_modified_key(token: &str) -> bool {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.contains('+') {
        let mut parts: Vec<&str> = trimmed
            .split('+')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if trimmed.trim_end().ends_with("++")
            && !parts.is_empty()
            && parts.iter().all(|p| is_key_modifier_token(p))
        {
            parts.push("+");
        }
        if parts.len() >= 2 {
            let (mods, base) = parts.split_at(parts.len() - 1);
            return mods.iter().all(|p| is_key_modifier_token(p))
                && (is_named_special_key(base[0]) || base[0].chars().count() == 1);
        }
        return false;
    }
    is_named_special_key(trimmed)
}

/// Decide whether a token can be parsed as a valid key spec for `tool.press`
/// (named special key, modifier combo, or single character).
pub(crate) fn looks_like_key_spec(token: &str) -> bool {
    let trimmed = token.trim();
    is_named_or_modified_key(trimmed) || trimmed.chars().count() == 1
}

fn is_key_modifier_token(token: &str) -> bool {
    matches!(
        token.to_ascii_lowercase().as_str(),
        "alt"
            | "option"
            | "opt"
            | "ctrl"
            | "control"
            | "meta"
            | "cmd"
            | "command"
            | "super"
            | "shift"
    )
}

fn is_named_special_key(token: &str) -> bool {
    matches!(
        token.to_ascii_lowercase().as_str(),
        "enter"
            | "escape"
            | "tab"
            | "backspace"
            | "delete"
            | "home"
            | "end"
            | "pageup"
            | "pagedown"
            | "arrowleft"
            | "arrowup"
            | "arrowright"
            | "arrowdown"
            | "space"
            | "f1"
            | "f2"
            | "f3"
            | "f4"
            | "f5"
            | "f6"
            | "f7"
            | "f8"
            | "f9"
            | "f10"
            | "f11"
            | "f12"
    )
}

/// Resolve an unordered `(first, second)` pair for `press` into `(key, target)`.
/// Accepts both `<KEY> <TARGET>` and `<TARGET> <KEY>` whenever refs, CSS selectors,
/// or named/modified keys disambiguate the pair; otherwise preserves the command's
/// default order (`target_first_default`).
pub(crate) fn resolve_press_pair<'a>(
    first: &'a str,
    second: &'a str,
    target_first_default: bool,
) -> (&'a str, &'a str) {
    if looks_like_ref(first) && !looks_like_ref(second) {
        return (second, first);
    }
    if !looks_like_ref(first) && looks_like_ref(second) {
        return (first, second);
    }
    if !looks_like_key_spec(first) && looks_like_key_spec(second) {
        return (second, first);
    }
    if looks_like_key_spec(first) && !looks_like_key_spec(second) {
        return (first, second);
    }
    if !is_named_or_modified_key(first) && is_named_or_modified_key(second) {
        return (second, first);
    }
    if is_named_or_modified_key(first) && !is_named_or_modified_key(second) {
        return (first, second);
    }
    if target_first_default {
        (second, first)
    } else {
        (first, second)
    }
}

/// Decide whether a target string looks like a snapshot ref. Refs are
/// `@e<N>` or `e<N>` (decimal); anything else is treated as a CSS
/// selector.
pub(crate) fn looks_like_ref(target: &str) -> bool {
    let stripped = target.strip_prefix('@').unwrap_or(target);
    if let Some(rest) = stripped.strip_prefix('e') {
        return !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit());
    }
    false
}

/// Parse a CLI modifier list like `"ctrl,shift"` into the protocol
/// enum. Empty / blank string → empty vec.
pub(crate) fn parse_modifiers(input: &str) -> Result<Vec<KeyModifier>, String> {
    let mut out = Vec::new();
    for raw in input.split(',') {
        let m = raw.trim();
        if m.is_empty() {
            continue;
        }
        let normalised = match m.to_lowercase().as_str() {
            "alt" | "option" | "opt" => KeyModifier::Alt,
            "ctrl" | "control" => KeyModifier::Ctrl,
            "meta" | "cmd" | "command" | "super" => KeyModifier::Meta,
            "shift" => KeyModifier::Shift,
            other => return Err(format!("unknown modifier '{other}'")),
        };
        if !out.contains(&normalised) {
            out.push(normalised);
        }
    }
    Ok(out)
}

pub(crate) fn split_target(
    positional: Option<String>,
    explicit_ref: Option<String>,
    explicit_selector: Option<String>,
) -> Result<(Option<String>, Option<String>), CliError> {
    match (positional, explicit_ref, explicit_selector) {
        (None, None, None) => Err(CliError::invalid_params(anyhow::anyhow!(
            "missing target: pass <ref-or-selector>, --ref @eN, or --selector <css>"
        ))),
        (None, Some(r), None) => Ok((Some(r), None)),
        (None, None, Some(s)) => Ok((None, Some(s))),
        (Some(t), None, None) => {
            if looks_like_ref(&t) {
                Ok((Some(t), None))
            } else {
                Ok((None, Some(t)))
            }
        }
        _ => Err(CliError::invalid_params(anyhow::anyhow!(
            "pass exactly one of: <target>, --ref, or --selector"
        ))),
    }
}

// ---------------------------------------------------------------------------
// bsk click
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Args)]
pub struct ClickArgs {
    /// Skip the popup observation wait for in-page input. New tabs will not be claimed.
    #[arg(long)]
    pub no_popup_tracking: bool,

    /// Bind a Canvas point click to the image returned by screenshot --ref.
    #[arg(long = "capture", requires_all = ["image_x", "image_y"], conflicts_with = "selector")]
    pub capture_id: Option<String>,
    /// X coordinate in the original screenshot PNG, not viewport CSS pixels.
    #[arg(long, requires = "capture_id")]
    pub image_x: Option<f64>,
    /// Y coordinate in the original screenshot PNG.
    #[arg(long, requires = "capture_id")]
    pub image_y: Option<f64>,
    /// Snapshot ref (`@e3`, `e3`) or CSS selector. Optional when `--ref`/`--selector` is used.
    pub target: Option<String>,

    /// Force-treat the value as a snapshot ref (overrides positional detection).
    #[arg(long = "ref")]
    pub ref_: Option<String>,

    /// Force-treat the value as a CSS selector.
    #[arg(long = "selector")]
    pub selector: Option<String>,

    #[arg(long)]
    pub session: Option<String>,

    #[arg(long)]
    pub scope: Option<String>,

    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    #[arg(long, value_enum, default_value_t = CliMouseButton::Left)]
    pub button: CliMouseButton,

    /// Number of consecutive presses (double-click = 2).
    #[arg(
        long = "click-count",
        alias = "count",
        default_value_t = 1,
        value_parser = clap::value_parser!(u32).range(1..)
    )]
    pub click_count: u32,

    /// Comma-separated modifiers (`alt,ctrl,shift,meta`).
    #[arg(long, default_value = "")]
    pub modifiers: String,

    #[arg(long, default_value = "30s", value_parser = parse_timeout_ms)]
    pub timeout: u32,

    /// Dispatch trusted browser-level input (Firefox enhanced mode; ignored on Chromium).
    #[arg(long, default_value_t = false)]
    pub trusted: bool,
}

pub fn dispatch_click(
    args: ClickArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let (ref_, selector) = split_target(
        args.target.clone(),
        args.ref_.clone(),
        args.selector.clone(),
    )?;
    let modifiers = parse_modifiers(&args.modifiers)
        .map_err(|e| CliError::Local(anyhow::anyhow!("--modifiers: {e}")))?;
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let params = ClickParams {
        no_popup_tracking: args.no_popup_tracking.then_some(true),
        capture_id: args.capture_id.clone(),
        image_x: args.image_x,
        image_y: args.image_y,
        session_id: args.session.clone().unwrap_or_default(),
        ref_,
        selector,
        tab_id: args.tab_id,
        button: Some(args.button.into()),
        click_count: Some(args.click_count),
        modifiers: if modifiers.is_empty() {
            None
        } else {
            Some(modifiers)
        },
        timeout_ms: Some(args.timeout),
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
        trusted: args.trusted.then_some(true),
    };
    crate::cli::orchestration::validate_click_params(&params)
        .map_err(|msg| CliError::invalid_params(anyhow::anyhow!(msg)))?;
    let info = ensure_daemon().context("ensure daemon is running")?;
    let reply: ClickResult = call(
        info.sock_path,
        &op_ctx,
        Method::ToolClick,
        params,
        "click-1",
        args.timeout,
    )?;
    match format {
        Format::Json => {
            println!(
                "{}",
                serde_json::to_string_pretty(&reply)
                    .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
            );
        }
        Format::Human => {
            let target =
                format_used_target(reply.used_ref.as_deref(), reply.used_selector.as_deref());
            let fidelity = synthetic_fidelity_suffix(reply.input_fidelity);
            println!(
                "click ok tab={} target={target} at=({}, {}){fidelity}",
                reply.tab_id, reply.x, reply.y
            );
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// bsk hover
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Args)]
pub struct HoverArgs {
    /// Snapshot ref (`@e3`, `e3`) or CSS selector. Optional when `--ref`/`--selector` is used.
    pub target: Option<String>,

    /// Force-treat the value as a snapshot ref (overrides positional detection).
    #[arg(long = "ref")]
    pub ref_: Option<String>,

    /// Force-treat the value as a CSS selector.
    #[arg(long = "selector")]
    pub selector: Option<String>,

    #[arg(long)]
    pub session: Option<String>,

    #[arg(long)]
    pub scope: Option<String>,

    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    /// Comma-separated modifiers (`alt,ctrl,shift,meta`).
    #[arg(long, default_value = "")]
    pub modifiers: String,

    /// Wait after moving the mouse so hover-triggered UI can settle.
    #[arg(long = "settle", default_value = "350ms", value_parser = parse_timeout_ms)]
    pub settle: u32,

    #[arg(long, default_value = "30s", value_parser = parse_timeout_ms)]
    pub timeout: u32,

    /// Dispatch trusted browser-level input (Firefox enhanced mode; ignored on Chromium).
    #[arg(long, default_value_t = false)]
    pub trusted: bool,
}

pub fn dispatch_hover(
    args: HoverArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let (ref_, selector) = split_target(
        args.target.clone(),
        args.ref_.clone(),
        args.selector.clone(),
    )?;
    let modifiers = parse_modifiers(&args.modifiers)
        .map_err(|e| CliError::Local(anyhow::anyhow!("--modifiers: {e}")))?;
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;
    let params = HoverParams {
        session_id: args.session.clone().unwrap_or_default(),
        ref_,
        selector,
        tab_id: args.tab_id,
        modifiers: if modifiers.is_empty() {
            None
        } else {
            Some(modifiers)
        },
        settle_ms: Some(args.settle),
        timeout_ms: Some(args.timeout),
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
        trusted: args.trusted.then_some(true),
    };
    let reply: HoverResult = call(
        info.sock_path,
        &op_ctx,
        Method::ToolHover,
        params,
        "hover-1",
        args.timeout,
    )?;
    match format {
        Format::Json => {
            println!(
                "{}",
                serde_json::to_string_pretty(&reply)
                    .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
            );
        }
        Format::Human => {
            let target =
                format_used_target(reply.used_ref.as_deref(), reply.used_selector.as_deref());
            let fidelity = synthetic_fidelity_suffix(reply.input_fidelity);
            println!(
                "hover ok tab={} target={target} at=({}, {}){fidelity}",
                reply.tab_id, reply.x, reply.y
            );
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// bsk focus / bsk blur
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Args)]
pub struct FocusArgs {
    /// Snapshot ref (`@e3`, `e3`) or CSS selector. Optional when `--ref`/`--selector` is used.
    pub target: Option<String>,

    #[arg(long = "ref")]
    pub ref_: Option<String>,

    #[arg(long = "selector")]
    pub selector: Option<String>,

    #[arg(long)]
    pub session: Option<String>,

    #[arg(long)]
    pub scope: Option<String>,

    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    #[arg(long, default_value = "30s", value_parser = parse_timeout_ms)]
    pub timeout: u32,
}

pub fn dispatch_focus(
    args: FocusArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let (ref_, selector) = split_target(args.target, args.ref_, args.selector)?;
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;
    let params = FocusParams {
        session_id: args.session.unwrap_or_default(),
        ref_,
        selector,
        tab_id: args.tab_id,
        timeout_ms: Some(args.timeout),
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
    };
    let reply: FocusResult = call(
        info.sock_path,
        &op_ctx,
        Method::ToolFocus,
        params,
        "focus-1",
        args.timeout,
    )?;
    match format {
        Format::Json => println!(
            "{}",
            serde_json::to_string_pretty(&reply)
                .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
        ),
        Format::Human => {
            let target =
                format_used_target(reply.used_ref.as_deref(), reply.used_selector.as_deref());
            println!(
                "focus ok tab={} target={target} focused={}",
                reply.tab_id, reply.focused
            );
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Args)]
pub struct BlurArgs {
    /// Snapshot ref (`@e3`, `e3`) or CSS selector. Optional when `--ref`/`--selector` is used.
    pub target: Option<String>,

    #[arg(long = "ref")]
    pub ref_: Option<String>,

    #[arg(long = "selector")]
    pub selector: Option<String>,

    #[arg(long)]
    pub session: Option<String>,

    #[arg(long)]
    pub scope: Option<String>,

    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    #[arg(long, default_value = "30s", value_parser = parse_timeout_ms)]
    pub timeout: u32,
}

pub fn dispatch_blur(
    args: BlurArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let (ref_, selector) = split_target(args.target, args.ref_, args.selector)?;
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;
    let params = BlurParams {
        session_id: args.session.unwrap_or_default(),
        ref_,
        selector,
        tab_id: args.tab_id,
        timeout_ms: Some(args.timeout),
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
    };
    let reply: BlurResult = call(
        info.sock_path,
        &op_ctx,
        Method::ToolBlur,
        params,
        "blur-1",
        args.timeout,
    )?;
    match format {
        Format::Json => println!(
            "{}",
            serde_json::to_string_pretty(&reply)
                .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
        ),
        Format::Human => {
            let target =
                format_used_target(reply.used_ref.as_deref(), reply.used_selector.as_deref());
            println!(
                "blur ok tab={} target={target} was_focused={} focused={}",
                reply.tab_id, reply.was_focused, reply.focused
            );
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// bsk fill
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Args)]
pub struct FillArgs {
    /// Snapshot ref (`@e3`, `e3`) or CSS selector. Optional when `--ref`/`--selector` is used.
    #[arg(value_name = "TARGET")]
    pub target: Option<String>,

    /// Text to type into the element (positional shortcut for `--value`).
    #[arg(value_name = "VALUE", conflicts_with_all = ["value", "value_stdin"])]
    pub value_pos: Option<String>,

    /// Text to type into the element.
    #[arg(long, required_unless_present_any = ["value_pos", "value_stdin", "ref_", "selector"])]
    pub value: Option<String>,

    /// Read UTF-8 text (up to 1 MiB) from stdin, stripping one final LF or CRLF.
    #[arg(long, conflicts_with_all = ["value", "value_pos"])]
    pub value_stdin: bool,

    #[arg(long = "ref")]
    pub ref_: Option<String>,

    #[arg(long = "selector")]
    pub selector: Option<String>,

    #[arg(long)]
    pub session: Option<String>,

    #[arg(long)]
    pub scope: Option<String>,

    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    /// Skip the default "wipe the field first" pass.
    #[arg(long)]
    pub no_clear: bool,

    #[arg(long, default_value = "30s", value_parser = parse_timeout_ms)]
    pub timeout: u32,

    /// Dispatch trusted browser-level input (Firefox enhanced mode; ignored on Chromium).
    #[arg(long, default_value_t = false)]
    pub trusted: bool,
}

fn resolve_fill_target_and_value(
    args: &FillArgs,
) -> Result<(Option<String>, Option<String>, String), CliError> {
    let explicit_target = args.ref_.is_some() || args.selector.is_some();
    if args.value_stdin {
        if explicit_target && args.target.is_some() {
            return Err(CliError::invalid_params(anyhow::anyhow!(
                "--value-stdin cannot be combined with a positional value"
            )));
        }
        let (ref_, selector) = split_target(
            args.target.clone(),
            args.ref_.clone(),
            args.selector.clone(),
        )?;
        let mut value = super::business_rpc::read_bounded_stdin("fill value")
            .map_err(CliError::invalid_params)?;
        // Remove only a conventional line terminator, not whitespace or interior newlines.
        if value.ends_with('\n') {
            value.pop();
            if value.ends_with('\r') {
                value.pop();
            }
        }
        return Ok((ref_, selector, value));
    }
    let (positional_target, value) = match (&args.value, &args.value_pos) {
        (Some(v), _) | (None, Some(v)) => (args.target.clone(), v.clone()),
        (None, None) if explicit_target && args.target.is_some() => {
            (None, args.target.clone().expect("checked is_some"))
        }
        (None, None) => {
            return Err(CliError::invalid_params(anyhow::anyhow!(
                "missing value: pass `bsk fill <target> <value>`, `--value <value>`, or `--value-stdin`"
            )));
        }
    };
    let (ref_, selector) =
        split_target(positional_target, args.ref_.clone(), args.selector.clone())?;
    Ok((ref_, selector, value))
}

pub fn dispatch_fill(
    args: FillArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let (ref_, selector, value) = resolve_fill_target_and_value(&args)?;
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;
    let params = FillParams {
        session_id: args.session.clone().unwrap_or_default(),
        value,
        ref_,
        selector,
        tab_id: args.tab_id,
        clear_before: if args.no_clear { Some(false) } else { None },
        timeout_ms: Some(args.timeout),
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
        trusted: args.trusted.then_some(true),
    };
    let reply: FillResult = call(
        info.sock_path,
        &op_ctx,
        Method::ToolFill,
        params,
        "fill-1",
        args.timeout,
    )?;
    match format {
        Format::Json => {
            println!(
                "{}",
                serde_json::to_string_pretty(&reply)
                    .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
            );
        }
        Format::Human => {
            let fidelity = synthetic_fidelity_suffix(reply.input_fidelity);
            println!("{}{fidelity}", fill_summary(&reply));
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// bsk press
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Args)]
pub struct PressArgs {
    /// Skip the popup observation wait for in-page input. New tabs will not be claimed.
    #[arg(long)]
    pub no_popup_tracking: bool,

    /// Key spec (`Enter`, `Ctrl+A`, `ArrowLeft`, `a`). When a second positional target
    /// is supplied, `bsk press @e3 Enter` and `bsk press '#search' Enter` are also accepted.
    pub key: String,

    /// Optional snapshot ref (`@e3`) or CSS selector to focus before dispatching the key.
    #[arg(value_name = "TARGET", conflicts_with_all = ["ref_", "selector"])]
    pub target: Option<String>,

    #[arg(long)]
    pub session: Option<String>,

    #[arg(long)]
    pub scope: Option<String>,

    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    /// Comma-separated modifiers in addition to anything baked into `<key>`.
    #[arg(long, default_value = "")]
    pub modifiers: String,

    /// Optional snapshot ref to focus before dispatching the key.
    #[arg(long = "ref")]
    pub ref_: Option<String>,

    /// Optional CSS selector to focus before dispatching the key.
    #[arg(long = "selector")]
    pub selector: Option<String>,

    /// Hold the key down for N milliseconds between keyDown and keyUp.
    #[arg(long = "hold-ms")]
    pub hold_ms: Option<u32>,

    #[arg(long, default_value = "30s", value_parser = parse_timeout_ms)]
    pub timeout: u32,

    /// Dispatch trusted browser-level input (Firefox enhanced mode; ignored on Chromium).
    #[arg(long, default_value_t = false)]
    pub trusted: bool,
}

fn resolve_press_key_and_target(
    args: &PressArgs,
) -> Result<(String, Option<String>, Option<String>), CliError> {
    if let Some(second) = &args.target {
        let (key, target) = resolve_press_pair(&args.key, second, false);
        if looks_like_ref(key) {
            return Err(CliError::invalid_params(anyhow::anyhow!(
                "missing key: pass `bsk press <KEY> [TARGET]` (e.g. `bsk press Enter {key}` or `bsk press {key} Enter`)"
            )));
        }
        let (ref_, selector) = split_target(Some(target.to_owned()), None, None)?;
        return Ok((key.to_owned(), ref_, selector));
    }
    if looks_like_ref(&args.key) {
        return Err(CliError::invalid_params(anyhow::anyhow!(
            "missing key: pass `bsk press <KEY> [TARGET]` (e.g. `bsk press Enter {}` or `bsk press {} Enter`)",
            args.key,
            args.key
        )));
    }
    Ok((args.key.clone(), args.ref_.clone(), args.selector.clone()))
}

pub fn dispatch_press(
    args: PressArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let (key, ref_, selector) = resolve_press_key_and_target(&args)?;
    let modifiers = parse_modifiers(&args.modifiers)
        .map_err(|e| CliError::Local(anyhow::anyhow!("--modifiers: {e}")))?;
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;
    let params = PressParams {
        no_popup_tracking: args.no_popup_tracking.then_some(true),
        session_id: args.session.clone().unwrap_or_default(),
        key,
        modifiers: if modifiers.is_empty() {
            None
        } else {
            Some(modifiers)
        },
        ref_,
        selector,
        tab_id: args.tab_id,
        hold_ms: args.hold_ms,
        timeout_ms: Some(args.timeout),
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
        trusted: args.trusted.then_some(true),
    };
    let reply: PressResult = call(
        info.sock_path,
        &op_ctx,
        Method::ToolPress,
        params,
        "press-1",
        args.timeout,
    )?;
    match format {
        Format::Json => {
            println!(
                "{}",
                serde_json::to_string_pretty(&reply)
                    .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
            );
        }
        Format::Human => {
            let mods = if reply.modifiers.is_empty() {
                String::new()
            } else {
                format!(
                    " modifiers=[{}]",
                    reply
                        .modifiers
                        .iter()
                        .map(modifier_label)
                        .collect::<Vec<_>>()
                        .join(",")
                )
            };
            let fidelity = synthetic_fidelity_suffix(reply.input_fidelity);
            println!(
                "press ok tab={} key={} code={}{mods}{fidelity}",
                reply.tab_id, reply.key, reply.code
            );
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// bsk select
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Args)]
pub struct SelectArgs {
    /// Snapshot ref (`@e3`, `e3`) or CSS selector. Optional when `--ref`/`--selector` is used.
    #[arg(value_name = "TARGET")]
    pub target: Option<String>,

    /// Option `value` to select (positional shortcut for `--value`). Repeat for multi-select.
    #[arg(value_name = "VALUE", conflicts_with = "values")]
    pub values_pos: Vec<String>,

    /// Option `value` to select. Repeat for multi-select (`--value a --value b`).
    #[arg(long = "value", required_unless_present_any = ["values_pos", "ref_", "selector"])]
    pub values: Vec<String>,

    #[arg(long = "ref")]
    pub ref_: Option<String>,

    #[arg(long = "selector")]
    pub selector: Option<String>,

    #[arg(long)]
    pub session: Option<String>,

    #[arg(long)]
    pub scope: Option<String>,

    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    #[arg(long, default_value = "30s", value_parser = parse_timeout_ms)]
    pub timeout: u32,
}

type ResolvedSelectTarget = (Option<String>, Option<String>, Vec<String>);

fn resolve_select_target_and_values(args: &SelectArgs) -> Result<ResolvedSelectTarget, CliError> {
    let explicit_target = args.ref_.is_some() || args.selector.is_some();
    let (positional_target, values) = if !args.values.is_empty() {
        (args.target.clone(), args.values.clone())
    } else if explicit_target && args.target.is_some() {
        let mut combined = Vec::with_capacity(1 + args.values_pos.len());
        combined.push(args.target.clone().expect("checked is_some"));
        combined.extend(args.values_pos.iter().cloned());
        (None, combined)
    } else if !args.values_pos.is_empty() {
        (args.target.clone(), args.values_pos.clone())
    } else {
        return Err(CliError::invalid_params(anyhow::anyhow!(
            "missing value: pass `bsk select <target> <value>` or `--value <value>`"
        )));
    };
    let (ref_, selector) =
        split_target(positional_target, args.ref_.clone(), args.selector.clone())?;
    Ok((ref_, selector, values))
}

pub fn dispatch_select(
    args: SelectArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let (ref_, selector, values) = resolve_select_target_and_values(&args)?;
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;
    let params = SelectParams {
        session_id: args.session.clone().unwrap_or_default(),
        values,
        ref_,
        selector,
        tab_id: args.tab_id,
        timeout_ms: Some(args.timeout),
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
    };
    let reply: SelectResult = call(
        info.sock_path,
        &op_ctx,
        Method::ToolSelect,
        params,
        "select-1",
        args.timeout,
    )?;
    match format {
        Format::Json => {
            println!(
                "{}",
                serde_json::to_string_pretty(&reply)
                    .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
            );
        }
        Format::Human => {
            let target =
                format_used_target(reply.used_ref.as_deref(), reply.used_selector.as_deref());
            let values = reply.selected_values.join(",");
            let labels = reply.selected_labels.join(",");
            println!(
                "select ok tab={} target={target} multiple={} values=[{values}] labels=[{labels}]",
                reply.tab_id, reply.multiple
            );
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

pub(crate) fn synthetic_fidelity_suffix(
    input_fidelity: Option<bsk_protocol::InputFidelity>,
) -> &'static str {
    if matches!(input_fidelity, Some(bsk_protocol::InputFidelity::Synthetic)) {
        " input_fidelity=synthetic (pass --trusted for browser-trusted input)"
    } else {
        ""
    }
}

/// Human fill receipt. A sensitive control reports `formatted` without its value.
fn fill_summary(reply: &FillResult) -> String {
    let target = format_used_target(reply.used_ref.as_deref(), reply.used_selector.as_deref());
    let mut line = format!(
        "fill ok tab={} target={target} length={}",
        reply.tab_id, reply.value_length
    );
    if reply.formatted == Some(true) {
        match reply.actual_value.as_deref() {
            Some(actual) => line.push_str(&format!(" actual_value={actual:?}")),
            None => line.push_str(" formatted=true"),
        }
    }
    line
}

fn format_used_target(used_ref: Option<&str>, used_selector: Option<&str>) -> String {
    used_ref
        .map(|r| format!("@{r}"))
        .or_else(|| used_selector.map(str::to_string))
        .unwrap_or_else(|| "?".into())
}

fn modifier_label(m: &KeyModifier) -> &'static str {
    match m {
        KeyModifier::Alt => "alt",
        KeyModifier::Ctrl => "ctrl",
        KeyModifier::Meta => "meta",
        KeyModifier::Shift => "shift",
    }
}

fn call<P, R>(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    method: Method,
    params: P,
    id: &'static str,
    timeout_ms: u32,
) -> Result<R, CliError>
where
    P: serde::Serialize + Send + 'static,
    R: serde::de::DeserializeOwned + Send + 'static,
{
    ctx.call::<P, R>(sock, id, method, Some(params), ipc_timeout(timeout_ms))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fill_summary_reports_formatting_without_a_sensitive_value() {
        let reply = |actual_value: Option<&str>, formatted: Option<bool>| FillResult {
            tab_id: 4,
            used_ref: Some("e1".into()),
            used_selector: None,
            value_length: 6,
            actual_value: actual_value.map(Into::into),
            formatted,
            dialogs: Vec::new(),
            input_fidelity: None,
        };
        assert_eq!(
            fill_summary(&reply(None, None)),
            "fill ok tab=4 target=@e1 length=6"
        );
        assert_eq!(
            fill_summary(&reply(Some("(555)"), Some(true))),
            "fill ok tab=4 target=@e1 length=6 actual_value=\"(555)\""
        );
        // Password and card fields omit the value but still report the change.
        assert_eq!(
            fill_summary(&reply(None, Some(true))),
            "fill ok tab=4 target=@e1 length=6 formatted=true"
        );
    }

    #[test]
    fn looks_like_ref_handles_both_forms() {
        assert!(looks_like_ref("@e3"));
        assert!(looks_like_ref("e42"));
        assert!(!looks_like_ref("button"));
        assert!(!looks_like_ref(".btn"));
        assert!(!looks_like_ref("@"));
        assert!(!looks_like_ref("e"));
    }

    #[test]
    fn parse_modifiers_round_trips() {
        assert!(parse_modifiers("").unwrap().is_empty());
        let v = parse_modifiers("ctrl,Shift").unwrap();
        assert_eq!(v, vec![KeyModifier::Ctrl, KeyModifier::Shift]);
        let v = parse_modifiers("cmd").unwrap();
        assert_eq!(v, vec![KeyModifier::Meta]);
        let v = parse_modifiers("ctrl,ctrl").unwrap();
        assert_eq!(v, vec![KeyModifier::Ctrl]);
        assert!(parse_modifiers("garbage").is_err());
    }

    #[test]
    fn split_target_picks_ref_path_for_ref_strings() {
        let (r, s) = split_target(Some("@e3".into()), None, None).unwrap();
        assert_eq!(r.as_deref(), Some("@e3"));
        assert!(s.is_none());
    }

    #[test]
    fn split_target_picks_selector_for_anything_else() {
        let (r, s) = split_target(Some(".btn".into()), None, None).unwrap();
        assert!(r.is_none());
        assert_eq!(s.as_deref(), Some(".btn"));
    }

    #[test]
    fn fill_clap_accepts_target_positional_with_value_flag() {
        use clap::Parser;

        #[derive(Parser)]
        #[command(name = "fill")]
        struct Wrapper {
            #[command(flatten)]
            args: FillArgs,
        }

        let parsed =
            Wrapper::try_parse_from(["fill", "@e138", "--value", "deepseek", "--session", "ohli"])
                .expect("fill args should parse");
        assert_eq!(parsed.args.target.as_deref(), Some("@e138"));
        assert_eq!(parsed.args.value.as_deref(), Some("deepseek"));
        assert_eq!(parsed.args.session.as_deref(), Some("ohli"));
        let (r, s, v) = resolve_fill_target_and_value(&parsed.args).unwrap();
        assert_eq!(r.as_deref(), Some("@e138"));
        assert!(s.is_none());
        assert_eq!(v, "deepseek");

        let positional = Wrapper::try_parse_from(["fill", "@e138", "deepseek"]).unwrap();
        assert_eq!(
            resolve_fill_target_and_value(&positional.args).unwrap(),
            (Some("@e138".into()), None, "deepseek".into())
        );

        let ref_pos = Wrapper::try_parse_from(["fill", "--ref", "@e138", "deepseek"]).unwrap();
        assert_eq!(
            resolve_fill_target_and_value(&ref_pos.args).unwrap(),
            (Some("@e138".into()), None, "deepseek".into())
        );

        let missing = Wrapper::try_parse_from(["fill", "@e138"]);
        assert!(missing.is_err());

        let missing_with_ref = Wrapper::try_parse_from(["fill", "--ref", "@e138"]).unwrap();
        assert!(resolve_fill_target_and_value(&missing_with_ref.args).is_err());
    }

    #[test]
    fn select_and_press_accept_positional_shortcuts_alongside_flags() {
        use clap::Parser;

        #[derive(Parser)]
        #[command(name = "select")]
        struct SelectWrapper {
            #[command(flatten)]
            args: SelectArgs,
        }

        let parsed = SelectWrapper::try_parse_from([
            "select",
            "@e138",
            "--value",
            "us",
            "--value",
            "ca",
            "--session",
            "ohli",
        ])
        .expect("select args should parse");
        assert_eq!(parsed.args.target.as_deref(), Some("@e138"));
        assert_eq!(parsed.args.values, vec!["us", "ca"]);
        assert_eq!(parsed.args.session.as_deref(), Some("ohli"));

        let pos = SelectWrapper::try_parse_from(["select", "@e138", "us", "ca"]).unwrap();
        assert_eq!(
            resolve_select_target_and_values(&pos.args).unwrap(),
            (Some("@e138".into()), None, vec!["us".into(), "ca".into()])
        );

        let ref_pos = SelectWrapper::try_parse_from(["select", "--ref", "@e138", "us"]).unwrap();
        assert_eq!(
            resolve_select_target_and_values(&ref_pos.args).unwrap(),
            (Some("@e138".into()), None, vec!["us".into()])
        );

        #[derive(Parser)]
        #[command(name = "press")]
        struct PressWrapper {
            #[command(flatten)]
            args: PressArgs,
        }

        let key_first = PressWrapper::try_parse_from(["press", "Enter", "@e5"]).unwrap();
        assert_eq!(
            resolve_press_key_and_target(&key_first.args).unwrap(),
            ("Enter".into(), Some("@e5".into()), None)
        );
        let ref_first = PressWrapper::try_parse_from(["press", "@e5", "Enter"]).unwrap();
        assert_eq!(
            resolve_press_key_and_target(&ref_first.args).unwrap(),
            ("Enter".into(), Some("@e5".into()), None)
        );
    }
}
