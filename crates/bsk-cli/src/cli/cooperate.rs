use super::{
    TOOL_IPC_TIMEOUT, business_rpc,
    ensure_daemon::ensure_daemon_optimistic as ensure_daemon,
    error::{CliError, Format},
};
use anyhow::Context;
use bsk_protocol::{
    Method,
    tools::{ControlPolicy, CooperateAction, CooperateParams},
};
use clap::{Args, ValueEnum};
use std::{path::PathBuf, time::Duration};

pub(crate) mod line_view;
pub(crate) mod presentation;
pub(crate) mod saved_reply;
pub(crate) mod settle;

pub(crate) fn cooperate_ipc_timeout(timeout_ms: Option<u64>) -> Duration {
    timeout_ms.map_or(TOOL_IPC_TIMEOUT, |ms| {
        TOOL_IPC_TIMEOUT.max(Duration::from_millis(ms).saturating_add(Duration::from_secs(25)))
    })
}

pub(crate) fn cooperate_rpc_ipc_timeout(method: &Method, req_val: &serde_json::Value) -> Duration {
    if *method == Method::ToolCooperate {
        cooperate_ipc_timeout(
            req_val
                .get("timeout_ms")
                .and_then(serde_json::Value::as_u64),
        )
    } else {
        TOOL_IPC_TIMEOUT
    }
}

#[derive(Debug, Clone, ValueEnum)]
pub enum Action {
    Enable,
    Status,
    Sync,
    Wait,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum Policy {
    Auto,
    Strict,
    Target,
}
impl From<Policy> for ControlPolicy {
    fn from(value: Policy) -> Self {
        match value {
            Policy::Auto => Self::Auto,
            Policy::Strict => Self::Strict,
            Policy::Target => Self::Target,
        }
    }
}

#[derive(Debug, Clone, Args)]
pub struct CooperateArgs {
    /// Synchronize default shared control, inspect ownership, or wait for hand-back.
    /// Enable remains an optional alias for synchronization and task-tab binding.
    #[arg(value_enum)]
    pub action: Action,
    #[arg(long)]
    pub session: Option<String>,
    #[arg(long)]
    pub scope: Option<String>,
    /// Session control policy (sync/enable only). Auto preserves an existing choice or starts target control.
    #[arg(long, value_enum)]
    pub policy: Option<Policy>,
    #[arg(long)]
    pub tab_id: Option<i64>,
    /// Bounded wait, up to 25 seconds. Waiting never holds the action queue.
    #[arg(long, value_parser = clap::value_parser!(u64).range(0..=25000))]
    pub timeout_ms: Option<u64>,
    #[arg(long)]
    pub max_tokens: Option<u32>,
    /// Fold only plain numbered fallback buttons outside literal-match windows (repeatable, sync only).
    ///
    /// Only stateless `button "item N"` lines may be omitted. Keeps business text,
    /// named/stateful controls and complete forms/dialogs. Use `bsk view <saved.json>
    /// --find <text>` for text search. Changes CLI presentation only; refs and guards are unchanged.
    #[arg(long, value_parser = nonempty_text)]
    pub match_text: Vec<String>,
    /// Keep numbered fallback buttons within this many lines before/after each match.
    #[arg(long, requires = "match_text", value_parser = clap::value_parser!(u32).range(0..=200))]
    pub context_lines: Option<u32>,
    /// Save the unfiltered reply to a new local JSON file before presenting it (sync only).
    #[arg(long)]
    pub save_full: Option<PathBuf>,
    /// Saved unfiltered predecessor; its VOM is reused for an exact unchanged reply and
    /// patched for an exact text delta. Save the merged reply with --save-full to keep the chain.
    #[arg(long)]
    pub baseline: Option<PathBuf>,
    /// Recover transient read-only sync refusals with wait then sync, at most 3 attempts.
    /// Never repeats a browser action. A human hold returns without a context.
    #[arg(long)]
    pub settle: bool,
}

pub fn dispatch(
    args: CooperateArgs,
    ctx: &business_rpc::ClientContext,
    _format: Format,
) -> Result<(), CliError> {
    if args.policy.is_some() && !matches!(args.action, Action::Sync | Action::Enable) {
        return Err(CliError::Local(anyhow::anyhow!(
            "--policy requires cooperate sync or enable"
        )));
    }
    let control_policy = matches!(args.action, Action::Sync | Action::Enable)
        .then(|| ControlPolicy::from(args.policy.unwrap_or(Policy::Auto)));
    if !matches!(args.action, Action::Sync)
        && (!args.match_text.is_empty()
            || args.save_full.is_some()
            || args.settle
            || args.baseline.is_some())
    {
        return Err(CliError::Local(anyhow::anyhow!(
            "--match-text, --save-full, --baseline and --settle require cooperate sync"
        )));
    }
    let baseline = args
        .baseline
        .as_deref()
        .map(super::observation_view::read)
        .transpose()?;
    let session = args.session.clone().unwrap_or_default();
    let saved = args
        .save_full
        .as_ref()
        .map(|path| saved_reply::SavedReply::prepare(path))
        .transpose()?;
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let daemon = ensure_daemon().context("ensure daemon is running")?;
    let params = CooperateParams {
        control_policy,
        session_id: session.clone(),
        tab_id: args.tab_id,
        action: match args.action {
            Action::Enable => CooperateAction::Enable,
            Action::Status => CooperateAction::Status,
            Action::Sync => CooperateAction::Sync,
            Action::Wait => CooperateAction::Wait,
        },
        timeout_ms: args.timeout_ms,
        max_tokens: super::effective_max_tokens(args.max_tokens),
    };
    let need_scope_meta = session.trim().is_empty();
    let mut resolved_session: Option<String> = None;
    let mut reply: serde_json::Value = if args.settle {
        let budget = args.timeout_ms.map(Duration::from_millis);
        settle::run_bounded(budget, |action, rem| {
            let rem_ms = rem.map(|d| d.as_nanos().div_ceil(1_000_000) as u64);
            let mut current = params.clone();
            current.action = action;
            if matches!(action, CooperateAction::Wait) {
                current.control_policy = None;
                current.timeout_ms = Some(rem_ms.unwrap_or(1000).min(25_000));
            } else if let Some(ms) = rem_ms {
                current.timeout_ms = Some(ms.min(25_000));
            }
            let meta = crate::ipc_client::IpcRequestMeta {
                return_scope_meta: need_scope_meta
                    && matches!(
                        current.action,
                        CooperateAction::Sync | CooperateAction::Enable
                    ),
                ..Default::default()
            };
            let ipc_timeout = cooperate_ipc_timeout(current.timeout_ms);
            let (val, resp_meta) = op_ctx.call_envelope(
                daemon.sock_path.clone(),
                "cooperate",
                Method::ToolCooperate,
                Some(current),
                meta,
                ipc_timeout,
            )?;
            if let Some(sm) = resp_meta.scope_meta {
                resolved_session = Some(sm.session_id);
            }
            Ok(val)
        })?
    } else {
        let meta = crate::ipc_client::IpcRequestMeta {
            return_scope_meta: need_scope_meta
                && matches!(
                    params.action,
                    CooperateAction::Sync | CooperateAction::Enable
                ),
            ..Default::default()
        };
        let ipc_timeout = cooperate_ipc_timeout(params.timeout_ms);
        let (val, resp_meta) = op_ctx.call_envelope(
            daemon.sock_path,
            "cooperate",
            Method::ToolCooperate,
            Some(params),
            meta,
            ipc_timeout,
        )?;
        if let Some(sm) = resp_meta.scope_meta {
            resolved_session = Some(sm.session_id);
        }
        val
    };
    verify_policy(&reply, control_policy)?;
    let effective_session = resolved_session.as_deref().unwrap_or(&session);
    super::observation_view::attach(&mut reply, effective_session, baseline.as_ref());
    if let Some(saved) = saved {
        saved.finish(&reply)?;
        super::observation_view::omit_saved_merge(&mut reply);
    }
    if !args.match_text.is_empty() {
        presentation::filter(
            &mut reply,
            &args.match_text,
            args.context_lines.unwrap_or(12) as usize,
        );
    }
    if let Some(path) = args.save_full {
        reply["full_output_path"] = serde_json::json!(path);
    }
    println!(
        "{}",
        serde_json::to_string_pretty(&reply).context("render cooperation result")?
    );
    Ok(())
}

pub(crate) fn verify_policy(
    reply: &serde_json::Value,
    policy: Option<ControlPolicy>,
) -> Result<(), CliError> {
    // A not-ready settle reply carries no authority to use. Legacy strict clients
    // remain compatible with replies issued before policy negotiation existed.
    let acknowledged = match policy {
        Some(ControlPolicy::Auto) => {
            matches!(reply["control_policy"].as_str(), Some("target" | "strict"))
        }
        Some(ControlPolicy::Target) => reply["control_policy"] == "target",
        _ => true,
    };
    if reply.get("context_id").is_some() && !acknowledged {
        return Err(CliError::from_rpc(bsk_protocol::RpcError {
            code: bsk_protocol::ErrorCode::Unsupported,
            message: "Control policy was not acknowledged; update the CLI, restart its daemon, and update the extension. Control policy and expect conditions require protocol 2.0+".into(),
            data: Some(serde_json::json!({"reason":"unsupported_feature", "phase":"negotiate", "effect_state":"none", "required_protocol": bsk_protocol::catalog::MIN_COMPATIBLE_PROTOCOL, "requested_policy":policy})),
        }));
    }
    Ok(())
}

fn nonempty_text(value: &str) -> Result<String, String> {
    if value.trim().is_empty() || value.contains(['\r', '\n']) {
        return Err("match text must be a nonempty single-line literal".into());
    }
    Ok(value.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[derive(Parser)]
    struct Command {
        #[command(flatten)]
        cooperate: CooperateArgs,
    }

    #[test]
    fn parses_literal_matches_and_requires_a_match_for_context() {
        let parsed = Command::try_parse_from([
            "cooperate",
            "sync",
            "--session",
            "s",
            "--match-text",
            "a[b]",
            "--match-text",
            "时间",
            "--context-lines",
            "0",
        ])
        .unwrap()
        .cooperate;
        assert_eq!(parsed.match_text, ["a[b]", "时间"]);
        assert_eq!(parsed.context_lines, Some(0));
        for tail in [
            vec!["--match-text", " "],
            vec!["--context-lines", "3"],
            vec!["--match-text", "x", "--context-lines", "201"],
        ] {
            let mut argv = vec!["cooperate", "sync", "--session", "s"];
            argv.extend(tail);
            assert!(Command::try_parse_from(argv).is_err());
        }
    }

    #[test]
    fn rejects_filtered_wait_before_contacting_daemon() {
        let args =
            Command::try_parse_from(["cooperate", "wait", "--session", "s", "--match-text", "x"])
                .unwrap()
                .cooperate;
        assert!(
            dispatch(args, &business_rpc::ClientContext::default(), Format::Json)
                .unwrap_err()
                .to_string()
                .contains("require cooperate sync")
        );
    }

    #[test]
    fn existing_full_output_is_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("observation.json");
        std::fs::write(&path, "previous evidence").unwrap();
        let args = Command::try_parse_from([
            "cooperate",
            "sync",
            "--session",
            "s",
            "--save-full",
            path.to_str().unwrap(),
        ])
        .unwrap()
        .cooperate;
        assert!(dispatch(args, &business_rpc::ClientContext::default(), Format::Json).is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "previous evidence");
    }
    #[test]
    fn target_policy_requires_an_explicit_acknowledgement() {
        for reply in [
            serde_json::json!({"context_id":"old"}),
            serde_json::json!({"context_id":"c", "control_policy":"strict"}),
        ] {
            let error = verify_policy(&reply, Some(ControlPolicy::Target)).unwrap_err();
            assert_eq!(error.code(), Some(bsk_protocol::ErrorCode::Unsupported));
            assert_eq!(error.data().unwrap()["effect_state"], "none");
        }
        assert!(
            verify_policy(
                &serde_json::json!({"context_id":"c", "control_policy":"target"}),
                Some(ControlPolicy::Target)
            )
            .is_ok()
        );
        assert!(
            verify_policy(
                &serde_json::json!({"ready":false}),
                Some(ControlPolicy::Target)
            )
            .is_ok()
        );
        assert!(
            verify_policy(
                &serde_json::json!({"context_id":"old"}),
                Some(ControlPolicy::Strict)
            )
            .is_ok()
        );
    }

    #[test]
    fn policy_is_only_valid_for_sync_or_enable() {
        let args =
            Command::try_parse_from(["cooperate", "wait", "--session", "s", "--policy", "target"])
                .unwrap()
                .cooperate;
        assert!(
            dispatch(args, &business_rpc::ClientContext::default(), Format::Json)
                .unwrap_err()
                .to_string()
                .contains("--policy requires")
        );
        let args =
            Command::try_parse_from(["cooperate", "sync", "--session", "s", "--policy", "strict"])
                .unwrap()
                .cooperate;
        assert!(matches!(args.policy, Some(Policy::Strict)));
    }
    #[test]
    fn automatic_policy_requires_acknowledgement_and_accepts_existing_strict_sessions() {
        for selected in ["strict", "target"] {
            assert!(
                verify_policy(
                    &serde_json::json!({"context_id":"c", "control_policy":selected}),
                    Some(ControlPolicy::Auto)
                )
                .is_ok()
            );
        }
        assert!(
            verify_policy(
                &serde_json::json!({"context_id":"c"}),
                Some(ControlPolicy::Auto)
            )
            .is_err()
        );
        let args =
            Command::try_parse_from(["cooperate", "sync", "--session", "s", "--policy", "auto"])
                .unwrap()
                .cooperate;
        assert!(matches!(args.policy, Some(Policy::Auto)));
    }
}
