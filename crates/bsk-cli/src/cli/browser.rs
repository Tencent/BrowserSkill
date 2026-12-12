//! `bsk browser enhance | status | restore-normal` — manage Firefox enhanced mode (R-13).

use std::path::PathBuf;
use std::time::Duration;

use anyhow::Context;
use bsk_protocol::Method;
use bsk_protocol::enhance::{
    BrowserEnhanceAwaitParams, BrowserEnhanceAwaitResult, BrowserEnhanceParams,
    BrowserEnhanceResult, BrowserEnhanceStatusParams, BrowserEnhanceStatusResult,
    BrowserRestoreNormalParams, BrowserRestoreNormalResult,
};
use clap::{Args, Subcommand};

use crate::cli::ensure_daemon::ensure_daemon;
use crate::cli::error::{CliError, Format};

#[derive(Debug, Clone, Args)]
pub struct BrowserCmd {
    #[command(subcommand)]
    pub action: BrowserAction,
}

#[derive(Debug, Clone, Subcommand)]
pub enum BrowserAction {
    /// Request user confirmation to restart Firefox with WebDriver BiDi enabled.
    Enhance(EnhanceArgs),
    /// Show Firefox enhanced-mode status, BiDi port, and affected sessions.
    Status(BrowserStatusArgs),
    /// Restart Firefox back to normal mode (without `--remote-debugging-port`).
    #[command(name = "restore-normal")]
    RestoreNormal(RestoreNormalArgs),
}

#[derive(Debug, Clone, Args)]
pub struct EnhanceArgs {
    /// Target browser instance id or label (required when multiple browsers are online).
    #[arg(long)]
    pub browser: Option<String>,
    /// Wait until consent, restart, BiDi connection, and tab recovery finish.
    #[arg(long, default_value_t = false)]
    pub wait: bool,
    /// Maximum wait duration in seconds when `--wait` is passed (capped at 180s).
    #[arg(long, default_value_t = 180, value_parser = clap::value_parser!(u64).range(1..=180))]
    pub timeout: u64,
    /// Optional capability name displayed in the Firefox consent window.
    #[arg(long)]
    pub capability: Option<String>,
    /// Optional reason displayed in the Firefox consent window.
    #[arg(long)]
    pub reason: Option<String>,
    /// Optional session id initiating enhanced mode.
    #[arg(long)]
    pub session: Option<String>,
}

#[derive(Debug, Clone, Args)]
pub struct BrowserStatusArgs {
    /// Target browser instance id or label.
    #[arg(long)]
    pub browser: Option<String>,
}

#[derive(Debug, Clone, Args)]
pub struct RestoreNormalArgs {
    /// Target browser instance id or label.
    #[arg(long)]
    pub browser: Option<String>,
    /// Optional reason recorded in logs/audit.
    #[arg(long)]
    pub reason: Option<String>,
}

pub fn dispatch(cmd: BrowserCmd, format: Format) -> Result<(), CliError> {
    let info = ensure_daemon().context("ensure daemon is running")?;
    match cmd.action {
        BrowserAction::Enhance(args) => run_enhance(info.sock_path, args, format),
        BrowserAction::Status(args) => run_status(info.sock_path, args, format),
        BrowserAction::RestoreNormal(args) => run_restore_normal(info.sock_path, args, format),
    }
}

fn run_enhance(sock: PathBuf, args: EnhanceArgs, format: Format) -> Result<(), CliError> {
    let started: BrowserEnhanceResult = rpc_call(
        sock.clone(),
        "browser-enhance-1",
        Method::BrowserEnhance,
        BrowserEnhanceParams {
            browser_instance_id: args.browser,
            capability: args.capability,
            reason: args.reason,
            session_id: args.session,
        },
        Duration::from_secs(15),
    )?;

    if !args.wait || started.already_enhanced {
        match format {
            Format::Json => println!(
                "{}",
                serde_json::to_string_pretty(&started)
                    .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
            ),
            Format::Human => {
                if started.already_enhanced {
                    println!(
                        "browser {} is already in enhanced mode (state={})",
                        started.browser_instance_id,
                        started.state.as_str()
                    );
                } else {
                    println!(
                        "enhance started id={} browser={} state={} (run `bsk browser enhance --wait` to await completion)",
                        started.enhance_id,
                        started.browser_instance_id,
                        started.state.as_str()
                    );
                }
            }
        }
        return Ok(());
    }

    let timeout_ms = (args.timeout.min(180) * 1000) as u32;
    let awaited: BrowserEnhanceAwaitResult = rpc_call(
        sock,
        "browser-enhance-await-1",
        Method::BrowserEnhanceAwait,
        BrowserEnhanceAwaitParams {
            enhance_id: started.enhance_id,
            timeout_ms: Some(timeout_ms),
        },
        Duration::from_secs(args.timeout.min(180) + 10),
    )?;

    if let Some(err) = awaited.error {
        return Err(CliError::from_rpc(err));
    }

    match format {
        Format::Json => println!(
            "{}",
            serde_json::to_string_pretty(&awaited)
                .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
        ),
        Format::Human => {
            println!(
                "browser {} enhanced={} state={} bidi_port={}",
                awaited.browser_instance_id,
                awaited.enhanced,
                awaited.state.as_str(),
                awaited
                    .bidi_port
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| "-".into())
            );
        }
    }
    Ok(())
}

fn run_status(sock: PathBuf, args: BrowserStatusArgs, format: Format) -> Result<(), CliError> {
    let status: BrowserEnhanceStatusResult = rpc_call(
        sock,
        "browser-enhance-status-1",
        Method::BrowserEnhanceStatus,
        BrowserEnhanceStatusParams {
            browser_instance_id: args.browser,
        },
        Duration::from_secs(10),
    )?;
    match format {
        Format::Json => println!(
            "{}",
            serde_json::to_string_pretty(&status)
                .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
        ),
        Format::Human => {
            println!(
                "browser={} engine={} enhanced={} state={} bidi_port={} sessions={}",
                status.browser_instance_id,
                status.engine.as_str(),
                status.enhanced,
                status.state.as_str(),
                status
                    .bidi_port
                    .map(|p| p.to_string())
                    .unwrap_or_else(|| "-".into()),
                status.affected_sessions.len()
            );
            if let Some(reason) = status.degraded_reason {
                println!("degraded_reason={reason}");
            }
        }
    }
    Ok(())
}

fn run_restore_normal(
    sock: PathBuf,
    args: RestoreNormalArgs,
    format: Format,
) -> Result<(), CliError> {
    let result: BrowserRestoreNormalResult = rpc_call(
        sock,
        "browser-restore-normal-1",
        Method::BrowserRestoreNormal,
        BrowserRestoreNormalParams {
            browser_instance_id: args.browser,
            reason: args.reason,
        },
        Duration::from_secs(160),
    )?;
    match format {
        Format::Json => println!(
            "{}",
            serde_json::to_string_pretty(&result)
                .map_err(|e| CliError::Local(anyhow::anyhow!(e)))?
        ),
        Format::Human => {
            println!(
                "browser {} restored={} state={}",
                result.browser_instance_id,
                result.restored,
                result.state.as_str()
            );
        }
    }
    Ok(())
}

fn rpc_call<P, R>(
    sock: PathBuf,
    id: &str,
    method: Method,
    params: P,
    timeout: Duration,
) -> Result<R, CliError>
where
    P: serde::Serialize,
    R: serde::de::DeserializeOwned,
{
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .context("build tokio runtime for browser.* RPC")
        .map_err(CliError::Local)?;
    rt.block_on(async move {
        let mut client = crate::ipc_client::IpcClient::connect(sock).await?;
        let outcome = client.call(id, method, Some(params), timeout).await?;
        outcome.map_err(CliError::from_rpc)
    })
}
