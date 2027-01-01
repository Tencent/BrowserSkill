//! Several already-decided actions in one call, then one read-only sync.
//!
//! A plan removes only the model's round trips between actions. Each step is the
//! request its single command would send, so the extension still checks control,
//! the target and `expect` immediately before every input. It is not a transaction:
//! the first step that does not complete ends the plan, and nothing is retried.
use super::{
    GlobalFlags, business_rpc, cooperate, ensure_daemon,
    error::{CliError, Format},
    orchestration, step,
};
use anyhow::{Context, ensure};
use bsk_protocol::{
    ErrorCode, Method,
    tools::{WaitForElementParams, parse_expectations},
};
use clap::{Args, ValueEnum};
use serde_json::{Map, Value, json};
use std::{
    fmt::Write as _,
    io::Read,
    path::PathBuf,
    time::{Duration, Instant},
};

const MAX_STEPS: usize = 20;
const MAX_STDIN_BYTES: u64 = 1024 * 1024;
const DEFAULT_WAIT_MS: u64 = 5000;
/// Checked between steps. A step in flight finishes under its own timeout, because
/// cutting it short would turn a clean result into an unknown effect.
const BUDGET: Duration = Duration::from_secs(120);
/// Receipt fields that only repeat the request or what the final sync shows.
const RECEIPT_NOISE: [&str; 15] = [
    "tab_id",
    "used_ref",
    "used_selector",
    "x",
    "y",
    "key",
    "code",
    "modifiers",
    "multiple",
    "selected_values",
    "selected_labels",
    "value_length",
    "satisfied",
    "attached",
    "elapsed_ms",
];

#[derive(Debug, Clone, Args)]
pub struct PlanArgs {
    #[arg(long)]
    pub session: Option<String>,
    #[arg(long)]
    pub scope: Option<String>,
    #[arg(long)]
    pub tab_id: Option<i64>,
    /// JSON array of 1-20 steps with action fields and optional per-step expect checks
    /// (pass `-` to read JSON from stdin). Supports wheel, drag, multiple select values
    /// and custom action fields.
    #[arg(
        long,
        required_unless_present_any = ["actions", "stdin"],
        conflicts_with_all = ["actions", "stdin"]
    )]
    pub steps: Option<String>,
    /// Read one inline action per line from stdin (heredoc friendly; supports quotes and `#` comments).
    #[arg(long, conflicts_with_all = ["steps", "actions"])]
    pub stdin: bool,
    /// Actions after --, e.g. `bsk plan -- fill @e1 'Ada Lovelace' click @e2`.
    ///
    /// Pass TARGET after click, hover, scroll-to (scroll) or wait-for-element (wait).
    /// Use fill TARGET VALUE, select TARGET VALUE, press TARGET KEY, wheel TARGET DELTA_Y
    /// or drag SOURCE TARGET for other actions. A target is a ref or CSS selector.
    #[arg(last = true, value_name = "ACTION", num_args = 1..)]
    pub actions: Vec<String>,
    /// Known CSS selector (main document and accessible iframes) that should become visible after the last step.
    #[arg(long)]
    pub until_visible: Option<String>,
    /// Readiness budget in milliseconds, independent of the steps' timeouts.
    #[arg(long, default_value_t = 5000, value_parser = clap::value_parser!(u32).range(1..=25000))]
    pub wait_timeout_ms: u32,
    /// Token budget for the post-plan VOM observation (0 = unbounded, disables compact preview). Keep the same budget across syncs, steps, and plans to preserve cache reuse.
    #[arg(long = "max-tokens")]
    pub max_tokens: Option<u32>,
    #[command(flatten)]
    pub output: super::PageOutput,
    /// Save the unfiltered combined result, atomically, without overwriting.
    #[arg(long)]
    pub save_full: Option<PathBuf>,
    /// Exact saved predecessor for an unchanged post-plan sync.
    #[arg(long)]
    pub baseline: Option<PathBuf>,
    /// Fold only plain numbered fallback buttons outside literal-match windows (repeatable).
    #[arg(long)]
    pub match_text: Vec<String>,
    /// Keep numbered fallback buttons within this many lines before/after each match.
    #[arg(long, default_value_t = 12, value_parser = clap::value_parser!(u32).range(0..=200))]
    pub context_lines: u32,
}

#[derive(Debug)]
pub(crate) struct Step {
    action: String,
    method: Method,
    params: Value,
    /// Untargeted input, which also needs the sync's observation.
    strict: bool,
    /// Read-only, so it carries no evidence.
    wait: bool,
    timeout: Duration,
}

#[derive(Debug)]
pub(crate) struct Plan {
    pub(crate) session: String,
    pub(crate) tab_id: Option<i64>,
    pub(crate) context: Option<String>,
    pub(crate) observation: Option<String>,
    pub(crate) steps: Vec<Step>,
    pub(crate) until_visible: Option<String>,
    pub(crate) wait_timeout_ms: u32,
    pub(crate) max_tokens: Option<u32>,
    pub(crate) hydrate_cache: bool,
    pub(crate) compact: bool,
    pub(crate) publish_baseline: bool,
    pub(crate) budget: Duration,
}

impl Plan {
    /// Validate everything before anything reaches the daemon.
    pub(crate) fn prepare(
        session: String,
        steps: &Value,
        context: Option<String>,
        observation: Option<String>,
    ) -> anyhow::Result<Self> {
        let list = steps.as_array().context("steps must be a JSON array")?;
        ensure!(
            (1..=MAX_STEPS).contains(&list.len()),
            "a plan needs 1 to {MAX_STEPS} steps"
        );
        let steps = list
            .iter()
            .enumerate()
            .map(|(index, step)| {
                prepare_step(&session, step).with_context(|| format!("step {index}"))
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        // A strict observation authorizes one action against the page as observed,
        // and any earlier step of the plan could already have changed that page.
        if let Some(index) = steps.iter().skip(1).position(|step| step.strict) {
            anyhow::bail!(
                "step {}: only the first step may be untargeted; give it a ref or selector",
                index + 1
            );
        }
        ensure!(
            !steps[0].strict || observation.is_some(),
            "step 0: an untargeted {} also needs the sync's observation_id",
            steps[0].action
        );
        Ok(Self {
            session,
            tab_id: None,
            context,
            observation,
            steps,
            until_visible: None,
            wait_timeout_ms: DEFAULT_WAIT_MS as u32,
            max_tokens: None,
            hydrate_cache: true,
            compact: false,
            publish_baseline: false,
            budget: BUDGET,
        })
    }

    fn request_pinned(
        &self,
        step: &Step,
        session: Option<&str>,
        tab: Option<i64>,
        context: Option<&str>,
    ) -> Value {
        let mut params = step.params.clone();
        if let Some(sid) = session.filter(|s| !s.trim().is_empty()) {
            params["session_id"] = sid.into();
        }
        if let Some(tab) = tab {
            params["tab_id"] = tab.into();
        }
        if !step.wait
            && let Some(context) = context
        {
            params["context_id"] = context.into();
        }
        if step.strict
            && let Some(observation) = &self.observation
        {
            params["observation_id"] = observation.as_str().into();
        }
        params
    }
}

fn prepare_step(session: &str, step: &Value) -> anyhow::Result<Step> {
    let mut fields = step
        .as_object()
        .context("a step must be a JSON object")?
        .clone();
    let action = fields
        .remove("action")
        .and_then(|action| action.as_str().map(str::to_owned))
        .context("a step needs an action")?;
    let name = action.replace('_', "-");
    if name == "wait-for-element" {
        return wait_step(session, action, fields);
    }
    let expect = fields.remove("expect");
    let kind = step::Action::from_str(&name, true)
        .ok()
        .filter(|kind| !matches!(kind, step::Action::Navigate))
        .with_context(|| {
            format!(
                "unsupported action {action}; use click, fill, select, press, hover, scroll-to, \
                 wheel, drag or wait-for-element, and navigate or evaluate on their own"
            )
        })?;
    let (method, mut params) = step::action_params(session, None, kind, Value::Object(fields))?;
    let strict = is_strict(kind, &params);
    if let Some(expect) = expect {
        let conditions = parse_expectations(&expect.to_string()).map_err(anyhow::Error::msg)?;
        params["expect"] = serde_json::to_value(conditions)?;
    }
    let timeout = orchestration::tool_ipc_timeout(&method, &params);
    Ok(Step {
        action,
        method,
        params,
        strict,
        wait: false,
        timeout,
    })
}

fn wait_step(
    session: &str,
    action: String,
    mut fields: Map<String, Value>,
) -> anyhow::Result<Step> {
    step::reject_reserved(&fields)?;
    let timeout_ms = fields
        .get("timeout_ms")
        .map_or(Some(DEFAULT_WAIT_MS), Value::as_u64)
        .filter(|ms| (1..=25_000).contains(ms))
        .context("wait timeout_ms must be 1..=25000")?;
    fields.insert("timeout_ms".into(), timeout_ms.into());
    fields.insert("session_id".into(), session.into());
    fields
        .entry("state")
        .or_insert_with(|| Value::from("visible"));
    let shape = r#"wait-for-element expects {"selector":"...","state":"visible"} or {"ref":"eN","state":"visible"}"#;
    let params = step::typed::<WaitForElementParams>(&Value::Object(fields)).context(shape)?;
    step::target(&params, true).context(shape)?;
    let timeout = orchestration::tool_ipc_timeout(&Method::ToolWaitForElement, &params);
    Ok(Step {
        action,
        method: Method::ToolWaitForElement,
        params,
        strict: false,
        wait: true,
        timeout,
    })
}

fn target_object(target: &str) -> Value {
    let field = if super::interaction::looks_like_ref(target) {
        "ref"
    } else {
        "selector"
    };
    json!({ (field): target })
}

fn read_bounded_stdin() -> anyhow::Result<String> {
    super::business_rpc::mark_stdin_consumed();
    let mut raw = Vec::new();
    std::io::stdin()
        .take(MAX_STDIN_BYTES + 1)
        .read_to_end(&mut raw)
        .context("read plan from stdin")?;
    ensure!(
        raw.len() as u64 <= MAX_STDIN_BYTES,
        "stdin plan exceeds 1 MiB limit"
    );
    String::from_utf8(raw).context("stdin plan must be valid UTF-8")
}

/// Split shell-style quoted lines into action tokens, skipping blank lines and `#` comments.
pub(crate) fn parse_stdin_actions(input: &str) -> anyhow::Result<Vec<String>> {
    let mut out = Vec::new();
    for (line_idx, line) in input.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let line_no = line_idx + 1;
        let mut chars = trimmed.chars().peekable();
        while let Some(&ch) = chars.peek() {
            if ch.is_whitespace() {
                chars.next();
                continue;
            }
            let mut token = String::new();
            while let Some(&c) = chars.peek() {
                if c.is_whitespace() {
                    break;
                }
                match c {
                    '\'' => {
                        chars.next();
                        let mut closed = false;
                        for next in chars.by_ref() {
                            if next == '\'' {
                                closed = true;
                                break;
                            }
                            token.push(next);
                        }
                        ensure!(closed, "line {line_no}: unclosed single quote");
                    }
                    '"' => {
                        chars.next();
                        let mut closed = false;
                        while let Some(next) = chars.next() {
                            if next == '"' {
                                closed = true;
                                break;
                            }
                            if next == '\\' {
                                let escaped = chars
                                    .next()
                                    .with_context(|| format!("line {line_no}: dangling escape"))?;
                                match escaped {
                                    '\\' | '"' => token.push(escaped),
                                    'n' => token.push('\n'),
                                    't' => token.push('\t'),
                                    other => {
                                        token.push('\\');
                                        token.push(other);
                                    }
                                }
                            } else {
                                token.push(next);
                            }
                        }
                        ensure!(closed, "line {line_no}: unclosed double quote");
                    }
                    _ => {
                        token.push(c);
                        chars.next();
                    }
                }
            }
            out.push(token);
        }
    }
    ensure!(
        !out.is_empty(),
        "stdin plan is empty; write one action per line, e.g. `fill @e1 'Ada'`"
    );
    Ok(out)
}

/// Translate shell arguments into the same step objects as --steps.
fn inline_steps(words: &[String]) -> anyhow::Result<Value> {
    let mut steps = Vec::new();
    let mut words = words.iter().map(String::as_str);
    while let Some(raw_action) = words.next() {
        let index = steps.len();
        ensure!(index < MAX_STEPS, "a plan needs 1 to {MAX_STEPS} steps");
        let action = match raw_action {
            "scroll" => "scroll-to",
            "wait" => "wait-for-element",
            other => other,
        };
        let step = match action {
            "click" | "hover" | "scroll-to" | "wait-for-element" => {
                let target = words
                    .next()
                    .with_context(|| format!("step {index}: use {action} TARGET"))?;
                let mut obj = target_object(target);
                obj["action"] = action.into();
                obj
            }
            "fill" => {
                let missing = || format!("step {index}: use fill TARGET VALUE");
                let target = words.next().with_context(missing)?;
                let value = words.next().with_context(missing)?;
                let mut obj = target_object(target);
                obj["action"] = "fill".into();
                obj["value"] = value.into();
                obj
            }
            "select" => {
                let missing = || format!("step {index}: use select TARGET VALUE");
                let target = words.next().with_context(missing)?;
                let value = words.next().with_context(missing)?;
                let mut obj = target_object(target);
                obj["action"] = "select".into();
                obj["values"] = json!([value]);
                obj
            }
            "press" => {
                let missing = || format!("step {index}: use press TARGET KEY");
                let first = words.next().with_context(missing)?;
                let second = words.next().with_context(missing)?;
                // Accept both `press @e5 Enter` / `press '#search' Enter` and `press Enter @e5` / `press Enter '#search'`.
                let (key, target) = super::interaction::resolve_press_pair(first, second, true);
                ensure!(
                    !super::interaction::looks_like_ref(key),
                    "step {index}: use press TARGET KEY (e.g. press @e5 Enter)"
                );
                let mut obj = target_object(target);
                obj["action"] = "press".into();
                obj["key"] = key.into();
                obj
            }
            "wheel" => {
                let missing = || format!("step {index}: use wheel TARGET DELTA_Y");
                let target = words.next().with_context(missing)?;
                let raw_dy = words.next().with_context(missing)?;
                let dy: f64 = raw_dy
                    .parse()
                    .ok()
                    .filter(|v: &f64| v.is_finite() && *v != 0.0)
                    .with_context(|| {
                        format!("step {index}: wheel DELTA_Y must be a nonzero number")
                    })?;
                let mut obj = target_object(target);
                obj["action"] = "wheel".into();
                obj["delta_y"] = json!(dy);
                obj
            }
            "drag" => {
                let missing = || format!("step {index}: use drag SOURCE TARGET");
                let source = words.next().with_context(missing)?;
                let dest = words.next().with_context(missing)?;
                json!({
                    "action": "drag",
                    "source": target_object(source),
                    "target": target_object(dest),
                })
            }
            _ => anyhow::bail!(
                "step {index}: unsupported inline action {raw_action:?}; use click, fill, select, press, hover, scroll-to (scroll), wheel, drag, wait-for-element (wait), or --steps JSON"
            ),
        };
        steps.push(step);
    }
    Ok(Value::Array(steps))
}

/// Mirrors what the extension's target policy treats as a DOM-targeted action.
fn is_strict(kind: step::Action, params: &Value) -> bool {
    let targeted = |value: &Value| value.get("ref").is_some() || value.get("selector").is_some();
    let visual = ["capture_id", "image_x", "image_y"]
        .iter()
        .any(|key| params.get(*key).is_some());
    visual
        || match kind {
            step::Action::Press | step::Action::Wheel => !targeted(params),
            step::Action::Drag => params.get("target").is_none(),
            _ => false,
        }
}

fn effect_state(error: &CliError) -> Value {
    let data = error.data();
    match data {
        Some(data) if data["dispatched"] == false => "none".into(),
        Some(data) if data["effect_state"].is_string() => data["effect_state"].clone(),
        Some(data) if data["reason"] == "cancelled_before_dispatch" => "none".into(),
        // Without evidence that nothing was sent, the caller must not assume so.
        _ => "unknown".into(),
    }
}

/// Reading after a failed step lets the caller replan in the same reply. Not after
/// a stop request, while a dialog blocks the page, or when the page or link is gone.
fn can_read_after(error: &CliError) -> bool {
    !step::interrupted(error)
        && error.code().is_some_and(|code| code != ErrorCode::Timeout)
        && error.data().is_none_or(|data| {
            !["dialog_pending", "input_outcome_unknown"]
                .contains(&data["reason"].as_str().unwrap_or_default())
        })
}

/// Keep only what a completed step's receipt adds, such as a handled dialog.
fn receipt_note(index: usize, step: &Step, mut receipt: Value) -> Option<Value> {
    let fields = receipt.as_object_mut()?;
    for key in RECEIPT_NOISE {
        fields.remove(key);
    }
    if step.wait {
        fields.remove("visible");
    }
    (!fields.is_empty()).then(|| json!({"index":index,"action":step.action,"result":receipt}))
}

pub(crate) fn run(
    plan: &Plan,
    mut call: impl FnMut(Method, Value, Duration) -> Result<Value, CliError>,
) -> (Value, u8) {
    run_with_meta(plan, |method, params, timeout, _| {
        call(method, params, timeout).map(|val| (val, None))
    })
}

pub(crate) fn run_with_meta(
    plan: &Plan,
    mut call: impl FnMut(
        Method,
        Value,
        Duration,
        bool,
    ) -> Result<(Value, Option<crate::ipc_client::ScopeResultMeta>), CliError>,
) -> (Value, u8) {
    run_with_output(plan, step::ErrorStyle::Cli, |m, p, t, meta| {
        call(m, p, t, meta.return_scope_meta)
    })
}

pub(crate) fn run_mcp_with_meta(
    plan: &Plan,
    mut call: impl FnMut(
        Method,
        Value,
        Duration,
        bool,
    ) -> Result<(Value, Option<crate::ipc_client::ScopeResultMeta>), CliError>,
) -> (Value, u8) {
    run_with_output(plan, step::ErrorStyle::Mcp, |m, p, t, meta| {
        call(m, p, t, meta.return_scope_meta)
    })
}

fn run_with_output(
    plan: &Plan,
    error_style: step::ErrorStyle,
    mut call: impl FnMut(
        Method,
        Value,
        Duration,
        crate::ipc_client::IpcRequestMeta,
    ) -> Result<(Value, Option<crate::ipc_client::ScopeResultMeta>), CliError>,
) -> (Value, u8) {
    let start = Instant::now();
    // Pin every request to the plan's resolved session, tab, and context; never follow
    // a human's active tab or re-resolve an implicit context mid-batch.
    let mut pinned_session = (!plan.session.trim().is_empty()).then(|| plan.session.clone());
    let mut pinned_context = plan.context.clone();
    let mut tab = plan.tab_id;
    let mut completed = 0;
    let mut notes = Vec::new();
    let mut stopped = None;
    let mut exit = 0;
    let mut read_after = true;
    for (index, step) in plan.steps.iter().enumerate() {
        if index > 0 && start.elapsed() > plan.budget {
            exit = 1;
            stopped = Some((
                index,
                json!({"index":index,"action":step.action,"effect_state":"none",
                    "reason":"plan_budget_exceeded"}),
            ));
            break;
        }
        let want_meta = pinned_session.is_none()
            || (!step.wait
                && (pinned_context.is_none()
                    || pinned_context
                        .as_deref()
                        .is_some_and(|c| crate::daemon::scopes::is_short_alias(c, 'c'))));
        let req = plan.request_pinned(
            step,
            pinned_session.as_deref(),
            tab,
            pinned_context.as_deref(),
        );
        match call(
            step.method.clone(),
            req,
            step.timeout,
            crate::ipc_client::IpcRequestMeta::scope(want_meta),
        ) {
            Ok((receipt, scope_meta)) => {
                if let Some(sm) = scope_meta {
                    if !sm.session_id.is_empty() {
                        pinned_session = Some(sm.session_id);
                    }
                    tab = tab.or(sm.tab_id);
                    if !step.wait
                        && let Some(ctx) = sm.short_ctx.filter(|s| !s.is_empty())
                    {
                        pinned_context = Some(ctx);
                    }
                }
                tab = tab.or(receipt["tab_id"].as_i64());
                if step.wait && receipt["satisfied"] != true {
                    exit = 1;
                    stopped = Some((
                        index,
                        json!({"index":index,"action":step.action,"effect_state":"none",
                            "reason":"wait_unsatisfied"}),
                    ));
                    break;
                }
                completed += 1;
                notes.extend(receipt_note(index, step, receipt));
            }
            Err(error) => {
                exit = error.exit_code();
                read_after = can_read_after(&error);
                stopped = Some((
                    index,
                    json!({"index":index,"action":step.action,"effect_state":effect_state(&error),
                        "error":error_style.render(&error)}),
                ));
                break;
            }
        }
    }
    let mut reply = json!({"ok":false,"completed":completed,"total":plan.steps.len()});
    if !notes.is_empty() {
        reply["notes"] = notes.into();
    }
    let finished = stopped.is_none();
    if let Some((index, stop)) = stopped {
        let not_run = plan.steps.len();
        reply["stopped"] = stop;
        reply["not_run"] = (index + 1..not_run).collect::<Vec<_>>().into();
    }
    let final_session = pinned_session.as_deref().unwrap_or(&plan.session);
    if finished && let Some(selector) = &plan.until_visible {
        let mut plain_call = |method: Method, params: Value, timeout: Duration| {
            call(method, params, timeout, Default::default()).map(|(val, _)| val)
        };
        if step::await_ready(
            step::AwaitReadyOptions {
                session: final_session,
                tab,
                selector,
                wait_timeout_ms: plan.wait_timeout_ms,
                error_style,
            },
            &mut reply,
            &mut exit,
            &mut plain_call,
        ) {
            read_after = false;
        }
    }
    if read_after {
        step::post_sync_with_meta(
            step::PostSyncOptions {
                session: final_session,
                policy: cooperate::Policy::Auto,
                tab,
                max_tokens: plan.max_tokens,
                hydrate_cache: plan.hydrate_cache,
                compact: plan.compact,
                publish_baseline: plan.publish_baseline,
                error_style,
            },
            &mut reply,
            &mut exit,
            &mut call,
        );
    }
    reply["ok"] = (exit == 0).into();
    reply["elapsed_ms"] = json!(start.elapsed().as_millis());
    (reply, exit)
}

/// Validate daemon protocol compatibility before running a plan.
pub(crate) fn check_protocol(protocol: &str) -> anyhow::Result<()> {
    business_rpc::check_daemon_protocol(protocol)
}

fn compact_post(args: &PlanArgs) -> bool {
    args.output.is_compact()
        && args.max_tokens != Some(0)
        && args.baseline.is_none()
        && args.save_full.is_none()
        && args.match_text.is_empty()
}

fn prepare_with_stdin(
    args: &PlanArgs,
    flags: &GlobalFlags,
    read_stdin: impl FnOnce() -> anyhow::Result<String>,
) -> anyhow::Result<Plan> {
    ensure!(
        flags.expect.is_none() && flags.depends_on.is_empty(),
        "--expect and --depends-on do not apply to a plan; put expect on the steps it protects"
    );
    step::check_follow_args(args.until_visible.as_deref(), &args.match_text)?;
    let steps = if args.stdin {
        let words = parse_stdin_actions(&read_stdin()?)?;
        inline_steps(&words)?
    } else {
        match args.steps.as_deref() {
            Some("-") => serde_json::from_str(&read_stdin()?).context("parse --steps JSON")?,
            Some(steps) => serde_json::from_str(steps).context("parse --steps JSON")?,
            None => inline_steps(&args.actions)?,
        }
    };
    let mut plan = Plan::prepare(
        args.session.clone().unwrap_or_default(),
        &steps,
        flags.context.clone(),
        flags.observation.clone(),
    )?;
    plan.tab_id = args.tab_id;
    plan.until_visible = args.until_visible.clone();
    plan.wait_timeout_ms = args.wait_timeout_ms;
    plan.max_tokens = super::effective_max_tokens(args.max_tokens);
    plan.hydrate_cache = args.baseline.is_none();
    plan.compact = compact_post(args);
    plan.publish_baseline = plan.hydrate_cache && args.match_text.is_empty();
    Ok(plan)
}

fn prepare(args: &PlanArgs, flags: &GlobalFlags) -> anyhow::Result<Plan> {
    prepare_with_stdin(args, flags, read_bounded_stdin)
}

fn render_plan_human(reply: &Value, session_fallback: &str, full: bool) -> String {
    let mut out = String::new();
    let ok = reply["ok"].as_bool().unwrap_or(false);
    let completed = reply["completed"].as_u64().unwrap_or(0);
    let total = reply["total"].as_u64().unwrap_or(0);
    let elapsed_ms = reply["elapsed_ms"].as_u64().unwrap_or(0);
    if ok {
        let _ = write!(
            out,
            "[plan ok completed={completed}/{total} elapsed_ms={elapsed_ms}"
        );
    } else {
        let _ = write!(
            out,
            "[plan failed completed={completed}/{total} elapsed_ms={elapsed_ms}"
        );
    }
    if let Some(path) = reply.get("full_output_path").and_then(Value::as_str) {
        let _ = write!(
            out,
            " full_output_path={}",
            serde_json::to_string(path).unwrap_or_else(|_| "\"\"".into())
        );
    }
    if reply["cancelled"] == true {
        out.push_str(" cancelled=true");
    }
    out.push_str("]\n");

    if let Some(err) = reply.get("storage_error").and_then(Value::as_str) {
        let _ = writeln!(out, "storage_error: {err}");
    }
    if let Some(notes) = reply.get("notes").and_then(Value::as_array) {
        for note in notes {
            let idx = note["index"].as_u64().unwrap_or(0);
            let action = note["action"].as_str().unwrap_or("step");
            let res = serde_json::to_string(&note["result"]).unwrap_or_default();
            let _ = writeln!(out, "[note step={} action={action} {res}]", idx + 1);
        }
    }
    if let Some(stopped) = reply.get("stopped") {
        let idx = stopped["index"].as_u64().unwrap_or(0);
        let action = stopped["action"].as_str().unwrap_or("step");
        let effect = stopped["effect_state"].as_str().unwrap_or("unknown");
        let _ = write!(
            out,
            "stopped step={}/{total} action={action} effect_state={effect}",
            idx + 1
        );
        if let Some(reason) = stopped.get("reason").and_then(Value::as_str) {
            let _ = write!(out, " reason={reason}");
        }
        if let Some(not_run) = reply
            .get("not_run")
            .and_then(Value::as_array)
            .filter(|a| !a.is_empty())
        {
            let skipped: Vec<String> = not_run
                .iter()
                .filter_map(Value::as_u64)
                .map(|i| (i + 1).to_string())
                .collect();
            if !skipped.is_empty() {
                let _ = write!(out, " not_run=[{}]", skipped.join(","));
            }
        }
        out.push('\n');
        if let Some(err) = stopped.get("error") {
            render_rendered_error(&mut out, err);
        }
    }
    if let Some(readiness) = reply.get("readiness") {
        if let Some(err) = readiness.get("error") {
            out.push_str("readiness error:\n");
            render_rendered_error(&mut out, err);
        } else if readiness["satisfied"] == false {
            let sel = readiness["selector"].as_str().unwrap_or("");
            let _ = writeln!(out, "readiness unsatisfied selector={sel:?}");
        }
    }
    if let Some(post_err) = reply.get("post_error") {
        out.push_str("post-sync error:\n");
        render_rendered_error(&mut out, post_err);
    }
    if let Some(post) = reply.get("post") {
        render_plan_post_human(&mut out, post, session_fallback, full);
    }
    if !full {
        cooperate::line_view::bound_receipt(&mut out);
    }
    out
}

fn render_rendered_error(out: &mut String, err: &Value) {
    if let Some(msg) = err.get("message").and_then(Value::as_str) {
        let _ = writeln!(out, "error: {msg}");
    }
    let op_id = err.pointer("/data/operation_id").and_then(Value::as_str);
    let dialog_id = err
        .pointer("/data/dialog/dialog_id")
        .and_then(Value::as_str)
        .or_else(|| err.pointer("/data/dialog_id").and_then(Value::as_str));
    let dialog_type = err.pointer("/data/dialog/type").and_then(Value::as_str);
    if op_id.is_some() || dialog_id.is_some() {
        let mut first = true;
        if let Some(op_id) = op_id {
            let _ = write!(out, "operation_id={op_id}");
            first = false;
        }
        if let Some(dialog_id) = dialog_id {
            if !first {
                out.push(' ');
            }
            let _ = write!(out, "dialog_id={dialog_id}");
            first = false;
        }
        if let Some(dialog_type) = dialog_type {
            if !first {
                out.push(' ');
            }
            let _ = write!(out, "dialog_type={dialog_type}");
        }
        out.push('\n');
    }
    if let Some(dmsg) = err
        .pointer("/data/dialog/message")
        .and_then(Value::as_str)
        .filter(|m| !m.is_empty())
    {
        let _ = writeln!(out, "dialog: {}", cooperate::line_view::quote_field(dmsg));
    }
    if let Some(hint) = err
        .get("hint")
        .and_then(Value::as_str)
        .or_else(|| err.pointer("/data/recovery").and_then(Value::as_str))
    {
        let _ = writeln!(out, "hint: {hint}");
    }
    if let Some(details) = err
        .get("details")
        .and_then(Value::as_str)
        .filter(|d| Some(*d) != err.get("message").and_then(Value::as_str))
    {
        let _ = writeln!(out, "details: {details}");
    }
}

fn render_plan_post_human(out: &mut String, post: &Value, session_fallback: &str, full: bool) {
    let session_id = post
        .pointer("/observation_origin/session_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| post.pointer("/state/session_id").and_then(Value::as_str))
        .unwrap_or(session_fallback);
    let tab_id = post.get("tab_id").and_then(Value::as_i64).unwrap_or(0);
    let ctx = post
        .get("ctx")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| post.get("context_id").and_then(Value::as_str))
        .unwrap_or("");
    let obs = post
        .get("obs")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| post.get("observation_id").and_then(Value::as_str));
    let kind = post.get("kind").and_then(Value::as_str);
    let url = post
        .pointer("/observation/url")
        .and_then(Value::as_str)
        .or_else(|| post.pointer("/state/url").and_then(Value::as_str))
        .unwrap_or("");
    let title = post
        .pointer("/observation/title")
        .and_then(Value::as_str)
        .or_else(|| post.pointer("/state/title").and_then(Value::as_str))
        .unwrap_or("");
    let quoted_url = cooperate::line_view::quote_field(url);
    let quoted_title = cooperate::line_view::quote_field(title);
    let mut extra = String::new();
    if let Some(obs) = obs {
        let _ = write!(extra, " obs={obs}");
    }
    if kind == Some("unchanged") {
        extra.push_str(" unchanged=true");
    } else if kind == Some("delta") {
        extra.push_str(" delta=true");
    }
    if post.get("vom_omitted").and_then(Value::as_bool) == Some(true) {
        extra.push_str(" vom_omitted=true");
    }
    if post
        .pointer("/observation/truncated")
        .and_then(Value::as_bool)
        == Some(true)
    {
        extra.push_str(" truncated=true");
    }
    if post.get("history_complete").and_then(Value::as_bool) == Some(false) {
        extra.push_str(" history_complete=false");
    }
    let _ = writeln!(
        out,
        "[state session={session_id} tab={tab_id} ctx={ctx}{extra} url={quoted_url} title={quoted_title}]"
    );
    if let Some(p) = post.get("presentation") {
        let strategy = p.get("strategy").and_then(Value::as_str);
        let omitted = p.get("omitted_lines").and_then(Value::as_u64).unwrap_or(0);
        let complete = p.get("complete").and_then(Value::as_bool).unwrap_or(false);
        let mut line = format!("[presentation complete={complete}");
        if let Some(strategy) = strategy {
            let _ = write!(line, " strategy={strategy}");
        }
        if let Some(changed) = p.get("changed_lines").and_then(Value::as_u64) {
            let _ = write!(line, " changed_lines={changed}");
        }
        let _ = write!(line, " omitted_lines={omitted}");
        if let Some(recover) = p.get("recover").and_then(Value::as_str) {
            let _ = write!(line, " recover={recover:?}");
        }
        line.push(']');
        let _ = writeln!(out, "{line}");
    }
    if let Some(vom) = post.pointer("/observation/text").and_then(Value::as_str)
        && !vom.is_empty()
    {
        if !full && vom.len() > cooperate::line_view::PAGE_BYTES {
            out.push_str(&cooperate::line_view::outline(vom));
        } else {
            let _ = writeln!(out, "{}", vom.trim_end_matches('\n'));
        }
    } else if let Some(patch_lines) = post
        .pointer("/observation_patch/lines")
        .and_then(Value::as_array)
        && !patch_lines.is_empty()
    {
        for entry in patch_lines {
            if let Some(text) = entry.get("text").and_then(Value::as_str) {
                let _ = writeln!(out, "+ {text}");
            }
        }
    }
    if let Some(changes) = post.get("changes").and_then(Value::as_array) {
        for change in changes {
            let label = change.get("label").and_then(Value::as_str).unwrap_or("");
            let value = change.get("value").and_then(Value::as_str).unwrap_or("");
            let _ = writeln!(
                out,
                "[change label={} value={}]",
                serde_json::to_string(label).unwrap_or_else(|_| "\"\"".into()),
                serde_json::to_string(value).unwrap_or_else(|_| "\"\"".into())
            );
        }
    }
    if let Some(activity) = post.get("activity").and_then(Value::as_array) {
        for event in activity {
            let kind = event
                .get("type")
                .and_then(Value::as_str)
                .unwrap_or("activity");
            let label = event.get("label").and_then(Value::as_str).unwrap_or("");
            let _ = writeln!(
                out,
                "[activity type={kind} label={}]",
                serde_json::to_string(label).unwrap_or_else(|_| "\"\"".into())
            );
        }
    }
}

pub fn dispatch(
    args: PlanArgs,
    flags: &GlobalFlags,
    ctx: &business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    let plan = prepare(&args, flags).map_err(CliError::invalid_params)?;
    let session = args.session.as_deref().unwrap_or_default();
    let output = step::Output::prepare(
        session,
        args.baseline.as_deref(),
        args.save_full.as_deref(),
        &args.match_text,
        args.context_lines,
    )?;
    let op_ctx = ctx
        .with_scope(args.scope.as_deref())
        .without_action_metadata();
    let (daemon, protocol) = ensure_daemon::ensure_daemon_optimistic_with_protocol()
        .context("ensure daemon is running")?;
    check_protocol(&protocol)?;
    let mut resolved_session: Option<String> = None;
    let mut incremental_diff = None;
    let (reply, exit) = run_with_output(
        &plan,
        step::ErrorStyle::Cli,
        |method, params, timeout, meta| {
            let is_cooperate = method == Method::ToolCooperate;
            let (val, resp_meta) = op_ctx.call_envelope(
                daemon.sock_path.clone(),
                "plan",
                method,
                Some(params),
                meta.for_daemon(&daemon),
                timeout,
            )?;
            if let Some(ref sm) = resp_meta.scope_meta {
                if !sm.session_id.is_empty() {
                    resolved_session = Some(sm.session_id.clone());
                }
                if is_cooperate {
                    incremental_diff = sm.incremental_diff.clone();
                }
            }
            Ok((val, resp_meta.scope_meta))
        },
    );
    let compact = args.output.is_compact() && args.max_tokens != Some(0);
    let preview = matches!(format, Format::Human)
        && args.output.is_compact()
        && args.max_tokens.is_none()
        && args.baseline.is_none();
    let output = output
        .with_resolved_session(resolved_session.as_deref())
        .with_incremental_diff(incremental_diff);
    match format {
        Format::Json => output.finish(reply, exit, compact, preview),
        Format::Human => {
            let effective_session = resolved_session.as_deref().unwrap_or(session);
            let (final_reply, final_exit) = output.finalize(reply, exit, preview);
            print!(
                "{}",
                render_plan_human(
                    &final_reply,
                    effective_session,
                    args.output.full || args.max_tokens == Some(0),
                )
            );
            if final_exit == 0 {
                Ok(())
            } else {
                Err(CliError::RenderedExit {
                    exit_code: final_exit,
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bsk_protocol::RpcError;
    use clap::Parser;

    #[test]
    fn inline_actions_use_the_same_plan_validation_and_keep_literal_arguments() {
        let cli = super::super::Cli::try_parse_from([
            "bsk",
            "plan",
            "--context",
            "c1",
            "--",
            "fill",
            "@e1",
            "--Ada Lovelace",
            "select",
            "#preferences select",
            "monthly plan",
            "wait-for-element",
            "#summary",
            "press",
            "e5",
            "Enter",
        ])
        .unwrap();
        let super::super::Command::Plan(args) = cli.command else {
            panic!("expected plan");
        };
        let plan = prepare(&args, &cli.flags).unwrap();
        assert_eq!(plan.context.as_deref(), Some("c1"));
        assert_eq!(plan.steps.len(), 4);
        assert_eq!(plan.steps[0].params["ref"], "@e1");
        assert_eq!(plan.steps[0].params["value"], "--Ada Lovelace");
        assert_eq!(plan.steps[1].params["selector"], "#preferences select");
        assert_eq!(plan.steps[1].params["values"], json!(["monthly plan"]));
        assert_eq!(plan.steps[2].params["state"], "visible");
        assert_eq!(plan.steps[3].params["key"], "Enter");
        assert!(plan.compact);
    }

    #[test]
    fn inline_plan_rejects_incomplete_or_mixed_inputs_before_running() {
        let parse = |argv: &[&str]| {
            super::super::Cli::try_parse_from(
                ["bsk", "plan"].into_iter().chain(argv.iter().copied()),
            )
        };
        assert!(parse(&[]).is_err());
        assert!(parse(&["--steps", "[]", "--", "click", "@e1"]).is_err());
        let cli = parse(&["--", "click", "@e1", "fill", "@e2"]).unwrap();
        let super::super::Command::Plan(args) = cli.command else {
            panic!("expected plan");
        };
        let error = prepare(&args, &cli.flags).unwrap_err();
        assert_eq!(error.to_string(), "step 1: use fill TARGET VALUE");
    }

    #[test]
    fn inline_and_stdin_plans_support_extended_actions_and_press_order() {
        let cli = super::super::Cli::try_parse_from([
            "bsk", "plan", "--", "press", "Enter", "@e5", "wheel", "@e2", "600", "drag", "@e1",
            "@e3", "scroll", "@e4", "wait", "#done",
        ])
        .unwrap();
        let super::super::Command::Plan(args) = cli.command else {
            panic!("expected plan");
        };
        let plan = prepare(&args, &cli.flags).unwrap();
        assert_eq!(plan.steps.len(), 5);
        assert_eq!(plan.steps[0].params["ref"], "@e5");
        assert_eq!(plan.steps[0].params["key"], "Enter");
        assert_eq!(plan.steps[1].params["ref"], "@e2");
        assert_eq!(plan.steps[1].params["delta_y"], 600.0);
        assert_eq!(plan.steps[2].params["source"]["ref"], "@e1");
        assert_eq!(plan.steps[2].params["target"]["ref"], "@e3");
        assert_eq!(plan.steps[3].method, Method::ToolScrollTo);
        assert_eq!(plan.steps[4].method, Method::ToolWaitForElement);

        let bad_press =
            super::super::Cli::try_parse_from(["bsk", "plan", "--", "press", "@e1", "@e2"])
                .unwrap();
        let super::super::Command::Plan(bad_args) = bad_press.command else {
            panic!();
        };
        assert!(prepare(&bad_args, &bad_press.flags).is_err());

        let stdin_cli = super::super::Cli::try_parse_from(["bsk", "plan", "--stdin"]).unwrap();
        let super::super::Command::Plan(stdin_args) = stdin_cli.command else {
            panic!();
        };
        let stdin_plan = prepare_with_stdin(&stdin_args, &stdin_cli.flags, || {
            Ok(
                "# fill form\nfill @e1 \"Ada \\\"Lovelace\\\"\"\nselect @e2 'CN'\nclick @e3\n"
                    .into(),
            )
        })
        .unwrap();
        assert_eq!(stdin_plan.steps.len(), 3);
        assert_eq!(stdin_plan.steps[0].params["value"], "Ada \"Lovelace\"");
        assert_eq!(stdin_plan.steps[1].params["values"], json!(["CN"]));
        assert_eq!(stdin_plan.steps[2].params["ref"], "@e3");
    }

    fn prepared(steps: Value) -> Plan {
        Plan::prepare("s".into(), &steps, Some("c".into()), Some("o".into())).unwrap()
    }
    fn form() -> Plan {
        prepared(json!([
            {"action":"fill","ref":"@e1","value":"Ada"},
            {"action":"select","ref":"@e2","values":["CN"]},
            {"action":"click","ref":"@e3"},
        ]))
    }
    fn refused(code: ErrorCode, effect: &str) -> CliError {
        CliError::from_rpc(RpcError {
            code,
            message: "refused".into(),
            data: Some(json!({"reason":"target_unavailable","effect_state":effect})),
        })
    }
    fn sync() -> Value {
        json!({"tab_id":42,"context_id":"next","control_policy":"target","observation":{"text":"done"}})
    }

    #[test]
    fn compact_plan_preserves_verified_text_patch_and_action_counts() {
        use crate::ipc_client::ScopeResultMeta;
        let mut plan = prepared(json!([{"action":"click","ref":"e1"}]));
        plan.compact = true;
        let (r, exit) = run_with_meta(&plan, |method, _, _, _| match method {
            Method::ToolClick => Ok((json!({"tab_id":7}), None)),
            Method::ToolCooperate => Ok((
                json!({
                    "tab_id":7,"control_policy":"target","kind":"delta",
                    "context_id":"ctx","previous_context_id":"ctx","history_complete":true,
                    "observation_id":"second","previous_observation_id":"first",
                    "changes":[{"kind":"text"}],
                    "observation_patch":{"lines":[{"line":2,"previous":"  status \"A\"","text":"  status \"B\""}]}
                }),
                Some(ScopeResultMeta {
                    cached_vom: Some("@vom 1\n  status \"B\"".into()),
                    cache_reusable: true,
                    ..Default::default()
                }),
            )),
            _ => panic!("unexpected RPC"),
        });
        assert_eq!(exit, 0);
        assert_eq!(r["completed"], 1);
        assert!(r["post"].get("observation").is_none());
        assert!(r["post"].get("vom_omitted").is_none());
        assert_eq!(r["post"]["observation_patch"]["lines"][0]["line"], 2);
        assert_eq!(r["post"]["previous_observation_id"], "first");
        assert_eq!(r["post"]["observation_id"], "second");
    }

    #[test]
    fn steps_run_in_order_with_one_context_on_one_tab_then_sync() {
        let plan = form();
        let mut calls = Vec::new();
        let (reply, exit) = run(&plan, |method, params, _| {
            calls.push((method.clone(), params));
            Ok(match method {
                Method::ToolCooperate => sync(),
                _ => json!({"tab_id":42,"used_ref":"e1","x":1,"y":2}),
            })
        });
        assert_eq!(exit, 0);
        assert_eq!(reply["ok"], true);
        assert_eq!(reply["completed"], 3);
        assert_eq!(reply["post"]["context_id"], "next");
        assert!(reply.get("stopped").is_none() && reply.get("notes").is_none());
        let methods: Vec<_> = calls.iter().map(|(method, _)| method.clone()).collect();
        assert_eq!(
            methods,
            [
                Method::ToolFill,
                Method::ToolSelect,
                Method::ToolClick,
                Method::ToolCooperate
            ]
        );
        for (_, params) in &calls[..3] {
            assert_eq!(params["context_id"], "c");
            assert!(params.get("observation_id").is_none());
        }
        // The first reply pins the tab for every later request.
        assert!(calls[0].1.get("tab_id").is_none());
        for (_, params) in &calls[1..] {
            assert_eq!(params["tab_id"], 42);
        }
    }

    #[test]
    fn the_first_failure_stops_the_plan_and_nothing_is_retried() {
        for effect in ["none", "committed", "unknown"] {
            let plan = form();
            let mut calls = Vec::new();
            let (reply, exit) = run(&plan, |method, _, _| {
                calls.push(method.clone());
                match method {
                    Method::ToolSelect => Err(refused(ErrorCode::PermissionDenied, effect)),
                    Method::ToolCooperate => Ok(sync()),
                    _ => Ok(json!({"tab_id":42})),
                }
            });
            assert_ne!(exit, 0);
            assert_eq!(reply["ok"], false);
            assert_eq!(reply["completed"], 1);
            assert_eq!(reply["stopped"]["index"], 1);
            assert_eq!(reply["stopped"]["action"], "select");
            assert_eq!(reply["stopped"]["effect_state"], effect);
            assert_eq!(reply["not_run"], json!([2]));
            assert_eq!(
                calls,
                [Method::ToolFill, Method::ToolSelect, Method::ToolCooperate],
                "effect {effect}"
            );
            // The caller can replan from the same reply.
            assert_eq!(reply["post"]["context_id"], "next");
        }
    }

    #[test]
    fn no_read_follows_a_stop_a_dialog_a_timeout_or_a_lost_link() {
        type Failure = fn() -> CliError;
        let cases: [(Failure, &str); 5] = [
            (|| refused(ErrorCode::Cancelled, "none"), "none"),
            (|| refused(ErrorCode::UserAborted, "unknown"), "unknown"),
            (|| refused(ErrorCode::Timeout, "unknown"), "unknown"),
            (
                || {
                    CliError::from_rpc(RpcError {
                        code: ErrorCode::Unsupported,
                        message: "blocked".into(),
                        data: Some(json!({"reason":"dialog_pending","operation_id":"op"})),
                    })
                },
                "unknown",
            ),
            (
                || CliError::Local(anyhow::anyhow!("connection reset")),
                "unknown",
            ),
        ];
        for (error, effect) in cases {
            let plan = form();
            let mut calls = 0;
            let (reply, exit) = run(&plan, |_, _, _| {
                calls += 1;
                Err(error())
            });
            assert_eq!(calls, 1);
            assert_ne!(exit, 0);
            assert!(reply.get("post").is_none());
            assert_eq!(reply["stopped"]["effect_state"], effect);
            assert_eq!(reply["not_run"], json!([1, 2]));
        }
    }

    #[test]
    fn an_unsatisfied_wait_stops_the_plan_without_claiming_an_effect() {
        let plan = prepared(json!([
            {"action":"select","ref":"@e1","values":["ZJ"]},
            {"action":"wait_for_element","selector":"#city option","state":"attached","timeout_ms":100},
            {"action":"select","ref":"@e2","values":["HZ"]},
        ]));
        let mut calls = Vec::new();
        let (reply, exit) = run(&plan, |method, params, _| {
            calls.push((method.clone(), params));
            Ok(match method {
                Method::ToolCooperate => sync(),
                Method::ToolWaitForElement => json!({"tab_id":42,"satisfied":false}),
                _ => json!({"tab_id":42}),
            })
        });
        assert_eq!(exit, 1);
        assert_eq!(reply["completed"], 1);
        assert_eq!(reply["stopped"]["reason"], "wait_unsatisfied");
        assert_eq!(reply["stopped"]["effect_state"], "none");
        assert_eq!(reply["post"]["context_id"], "next");
        assert_eq!(calls.len(), 3);
        // A wait is a read: it carries no authority.
        assert!(calls[1].1.get("context_id").is_none());
        assert_eq!(calls[1].1["timeout_ms"], 100);
    }

    #[test]
    fn evidence_goes_only_on_the_step_it_protects() {
        let plan = prepared(json!([
            {"action":"wheel","delta_y":100},
            {"action":"fill","ref":"@e1","value":"x",
             "expect":[{"target":"@e9","field":"text","equals":"Price 12"}]},
            {"action":"click","selector":"#go"},
        ]));
        let mut requests = Vec::new();
        run(&plan, |method, params, _| {
            requests.push(params);
            Ok(match method {
                Method::ToolCooperate => sync(),
                _ => json!({"tab_id":42}),
            })
        });
        assert_eq!(requests[0]["observation_id"], "o");
        assert!(requests[1].get("observation_id").is_none());
        assert_eq!(requests[1]["expect"][0]["equals"], "Price 12");
        assert!(requests[2].get("expect").is_none());
        assert!(requests[3].get("context_id").is_none());
        assert_eq!(requests[3]["action"], "sync");
    }

    #[test]
    fn readiness_runs_only_after_every_step_completed() {
        let mut plan = form();
        plan.until_visible = Some("#done".into());
        let mut calls = Vec::new();
        let (reply, exit) = run(&plan, |method, params, _| {
            calls.push(method.clone());
            Ok(match method {
                Method::ToolCooperate => sync(),
                Method::ToolWaitForElement => {
                    assert_eq!(params["selector"], "#done");
                    json!({"tab_id":42,"satisfied":false})
                }
                _ => json!({"tab_id":42}),
            })
        });
        assert_eq!(exit, 1);
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["completed"], 3);
        assert_eq!(reply["readiness"]["satisfied"], false);
        assert_eq!(reply["post"]["context_id"], "next");

        let mut calls = Vec::new();
        run(&plan, |method, _, _| {
            calls.push(method.clone());
            match method {
                Method::ToolFill => Err(refused(ErrorCode::PermissionDenied, "none")),
                _ => Ok(sync()),
            }
        });
        assert_eq!(calls, [Method::ToolFill, Method::ToolCooperate]);
    }

    #[test]
    fn interruption_during_readiness_prevents_the_sync() {
        let mut plan = prepared(json!([{"action":"click","ref":"@e1"}]));
        plan.until_visible = Some("#done".into());
        let mut calls = Vec::new();
        let (reply, exit) = run(&plan, |method, _, _| {
            calls.push(method.clone());
            match method {
                Method::ToolClick => Ok(json!({"tab_id":42})),
                _ => Err(refused(ErrorCode::Cancelled, "none")),
            }
        });
        assert_ne!(exit, 0);
        assert_eq!(calls, [Method::ToolClick, Method::ToolWaitForElement]);
        assert!(reply.get("post").is_none());
        assert_eq!(reply["completed"], 1);
    }

    #[test]
    fn a_spent_budget_stops_between_steps() {
        let mut plan = form();
        plan.budget = Duration::ZERO;
        let mut calls = Vec::new();
        let (reply, exit) = run(&plan, |method, _, _| {
            calls.push(method.clone());
            std::thread::sleep(Duration::from_millis(2));
            Ok(match method {
                Method::ToolCooperate => sync(),
                _ => json!({"tab_id":42}),
            })
        });
        assert_eq!(exit, 1);
        assert_eq!(calls, [Method::ToolFill, Method::ToolCooperate]);
        assert_eq!(reply["stopped"]["reason"], "plan_budget_exceeded");
        assert_eq!(reply["stopped"]["effect_state"], "none");
        assert_eq!(reply["not_run"], json!([2]));
    }

    #[test]
    fn receipts_keep_only_what_the_final_state_cannot_say() {
        let plan = form();
        let (reply, _) = run(&plan, |method, _, _| {
            Ok(match method {
                Method::ToolFill => json!({"tab_id":42,"used_ref":"e1","value_length":3}),
                Method::ToolSelect => {
                    json!({"tab_id":42,"multiple":false,"selected_values":["CN"],"selected_labels":["China"]})
                }
                Method::ToolClick => json!({"tab_id":42,"x":1,"y":2,
                    "dialogs":[{"type":"alert","message":"saved"}]}),
                _ => sync(),
            })
        });
        assert_eq!(
            reply["notes"],
            json!([{"index":2,"action":"click",
                "result":{"dialogs":[{"type":"alert","message":"saved"}]}}])
        );
    }

    #[test]
    fn every_supported_action_uses_its_protocol_shape() {
        for (step, method) in [
            (json!({"action":"click","ref":"@e1"}), Method::ToolClick),
            (
                json!({"action":"fill","ref":"e1","value":"x"}),
                Method::ToolFill,
            ),
            (
                json!({"action":"select","selector":"#a","values":["a"]}),
                Method::ToolSelect,
            ),
            (
                json!({"action":"press","key":"Enter","ref":"@e1"}),
                Method::ToolPress,
            ),
            (json!({"action":"hover","ref":"@e1"}), Method::ToolHover),
            (
                json!({"action":"scroll-to","ref":"@e1"}),
                Method::ToolScrollTo,
            ),
            (
                json!({"action":"scroll_to","ref":"@e1"}),
                Method::ToolScrollTo,
            ),
            (
                json!({"action":"wheel","ref":"@e1","delta_y":1,"delta_x":0}),
                Method::ToolWheel,
            ),
            (
                json!({"action":"drag","source":{"ref":"@e1"},"target":{"ref":"@e2"}}),
                Method::ToolDrag,
            ),
            (
                json!({"action":"wait-for-element","selector":"#a"}),
                Method::ToolWaitForElement,
            ),
        ] {
            let plan = prepared(json!([step]));
            assert_eq!(plan.steps[0].method, method);
            assert!(!plan.steps[0].strict);
            assert_eq!(plan.steps[0].params["session_id"], "s");
        }
    }

    #[test]
    fn an_invalid_plan_is_rejected_before_anything_is_sent() {
        let too_many: Vec<Value> = (0..21)
            .map(|_| json!({"action":"click","ref":"@e1"}))
            .collect();
        for steps in [
            json!({"action":"click","ref":"@e1"}),
            json!([]),
            Value::Array(too_many),
            json!(["click"]),
            json!([{"ref":"@e1"}]),
            json!([{"action":"teleport","ref":"@e1"}]),
            json!([{"action":"navigate","url":"https://example.org/"}]),
            json!([{"action":"evaluate","expression":"1"}]),
            json!([{"action":"click"}]),
            json!([{"action":"click","ref":"@e1","selector":"#a"}]),
            json!([{"action":"click","ref":"@e1","typo":1}]),
            json!([{"action":"fill","ref":"@e1"}]),
            json!([{"action":"click","ref":"@e1","timeout_ms":30001}]),
            json!([{"action":"click","ref":"@e1","context_id":"old"}]),
            json!([{"action":"click","ref":"@e1","session_id":"other"}]),
            json!([{"action":"click","ref":"@e1","observation_id":"old"}]),
            json!([{"action":"click","ref":"@e1","expect":{}}]),
            json!([{"action":"click","ref":"@e1","expect":[{"target":"@e1","field":"nope"}]}]),
            json!([{"action":"wait_for_element"}]),
            json!([{"action":"wait_for_element","selector":"#a","expect":[]}]),
            json!([{"action":"wait_for_element","selector":"#a","timeout_ms":25001}]),
            json!([{"action":"wait_for_element","selector":"#a","state":"gone"}]),
            // A strict observation authorizes one action on the page as observed.
            json!([{"action":"click","ref":"@e1"},{"action":"press","key":"Tab"}]),
            json!([{"action":"wheel","delta_y":1},{"action":"wheel","delta_y":1}]),
            json!([{"action":"click","ref":"@e1"},{"action":"drag","source":{"ref":"@e1"},"delta":{"x":1,"y":0}}]),
        ] {
            assert!(
                Plan::prepare("s".into(), &steps, Some("c".into()), Some("o".into())).is_err(),
                "{steps}"
            );
        }
        let untargeted = json!([{"action":"press","key":"Tab"}]);
        let error = Plan::prepare("s".into(), &untargeted, Some("c".into()), None).unwrap_err();
        assert!(error.to_string().contains("observation_id"));
    }

    #[test]
    fn dispatched_false_overrides_generic_unknown_effect_state() {
        let err = CliError::from_rpc(RpcError {
            code: ErrorCode::CdpFailed,
            message: "clock unavailable".into(),
            data: Some(json!({
                "reason": "input_clock_unavailable",
                "effect_state": "unknown",
                "dispatched": false
            })),
        });
        assert_eq!(effect_state(&err), json!("none"));
    }

    #[test]
    fn mcp_plan_preserves_mcp_hint_on_stopped_step_error() {
        let plan = prepared(json!([{"action": "click", "ref": "@e1"}]));
        let (reply, exit) = run_mcp_with_meta(&plan, |_, _, _, _| {
            Err(CliError::from_rpc(RpcError {
                code: ErrorCode::PermissionDenied,
                message: "moved".into(),
                data: Some(json!({
                    "reason": "target_moved",
                    "effect_state": "unknown",
                    "press_sent": false,
                    "context_valid": true
                })),
            }))
        });
        assert_ne!(exit, 0);
        let hint = reply["stopped"]["error"]["hint"].as_str().unwrap();
        assert!(hint.contains("bsk_session(action='sync')"), "{hint}");
    }
}
