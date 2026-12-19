//! Explicit, guarded invocation of a document-scoped WebMCP tool.
use super::{
    TOOL_IPC_TIMEOUT,
    business_rpc::{self, ClientContext},
    dialogs::print_dialog_summaries,
    ensure_daemon::ensure_daemon_optimistic_with_protocol,
    error::{CliError, Format},
};
use anyhow::Context;
use bsk_protocol::{
    Method,
    tools::{WebMcpCallParams, WebMcpCallResult},
};
use clap::Args;

#[derive(Debug, Clone, Args)]
pub struct WebMcpArgs {
    /// Opaque, single-use ID returned by observe --webmcp or snapshot --webmcp.
    pub tool_id: String,
    /// Tool input as a JSON object.
    #[arg(long, default_value = "{}")]
    pub args_json: String,
    #[arg(long)]
    pub session: Option<String>,
    #[arg(long)]
    pub scope: Option<String>,
    #[arg(long)]
    pub tab_id: Option<i64>,
}

pub(super) fn validate(id: &str, input: &str) -> Result<(), &'static str> {
    if id.trim().is_empty() || id.len() > 128 {
        return Err("expected a WebMCP tool ID from a fresh observation");
    }
    if input.len() > 32768
        || serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(input).is_err()
    {
        return Err("args_json must be a JSON object of at most 32 KiB");
    }
    Ok(())
}

pub fn dispatch(args: WebMcpArgs, ctx: &ClientContext, format: Format) -> Result<(), CliError> {
    validate(&args.tool_id, &args.args_json)
        .map_err(|msg| CliError::invalid_params(anyhow::anyhow!(msg)))?;
    let ctx = ctx.with_scope(args.scope.as_deref());
    let (info, protocol) =
        ensure_daemon_optimistic_with_protocol().context("ensure daemon is running")?;
    business_rpc::check_daemon_protocol(&protocol)?;
    let params = WebMcpCallParams {
        session_id: args.session.unwrap_or_default(),
        tab_id: args.tab_id,
        tool_id: args.tool_id,
        args_json: args.args_json,
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
    };
    let reply: WebMcpCallResult = ctx.call(
        info.sock_path,
        "webmcp-call",
        Method::ToolWebMcpCall,
        Some(params),
        TOOL_IPC_TIMEOUT,
    )?;
    if matches!(format, Format::Human) {
        print_dialog_summaries(&reply.dialogs);
    }
    println!(
        "{}",
        serde_json::to_string(&reply).map_err(|err| CliError::Local(err.into()))?
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validate_before_dispatch() {
        assert!(validate("tool", r#"{"x":1}"#).is_ok());
        for invalid in ["null", "true", "[]", "not json"] {
            assert!(validate("tool", invalid).is_err());
        }
        assert!(validate("", "{}").is_err());
        assert!(validate("tool", &" ".repeat(32769)).is_err());
    }
}
