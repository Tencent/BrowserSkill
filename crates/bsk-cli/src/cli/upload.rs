//! `bsk upload` — stage caller-readable files and attach them to a page.

use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::Context;
use base64::Engine;
use bsk_protocol::Method;
use bsk_protocol::tools::{
    TransferBeginParams, TransferBeginResult, TransferChunkParams, TransferChunkResult,
    TransferIdParams, TransferReadyResult, UploadFile, UploadMode, UploadParams, UploadResult,
};
use clap::{Args, ValueEnum};

use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{CliError, Format};
use crate::cli::interaction::split_target;
use crate::cli::navigate::parse_timeout_ms;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum UploadModeArg {
    #[default]
    Input,
    Drop,
}

impl From<UploadModeArg> for UploadMode {
    fn from(value: UploadModeArg) -> Self {
        match value {
            UploadModeArg::Input => Self::Input,
            UploadModeArg::Drop => Self::Drop,
        }
    }
}

#[derive(Debug, Clone, Args)]
pub struct UploadArgs {
    /// Observed ref (`@e3`) of the visible upload button/trigger (preferred), CSS selector/ref for `input[type=file]` (including hidden/iframe inputs), or drop target.
    pub target: Option<String>,
    #[arg(long = "ref")]
    pub ref_: Option<String>,
    #[arg(long = "selector")]
    pub selector: Option<String>,
    /// Local file to upload. Repeat for a multiple-file input.
    #[arg(long = "file", required = true)]
    pub files: Vec<PathBuf>,
    /// Browser mechanism used to deliver the staged files.
    #[arg(long, value_enum, default_value_t)]
    pub mode: UploadModeArg,
    #[arg(long)]
    pub session: Option<String>,
    #[arg(long)]
    pub scope: Option<String>,
    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,
    #[arg(long, default_value = "2m", value_parser = parse_timeout_ms)]
    pub timeout: u32,
}

pub fn dispatch(
    args: UploadArgs,
    flags: &crate::cli::GlobalFlags,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    if args.files.len() > crate::daemon::file_transfer::MAX_UPLOAD_FILES {
        return Err(CliError::invalid_params(anyhow::anyhow!(
            "upload accepts at most {} files",
            crate::daemon::file_transfer::MAX_UPLOAD_FILES
        )));
    }
    let (ref_, selector) =
        split_target(args.target, args.ref_, args.selector).map_err(|error| match error {
            CliError::Local(error) => CliError::invalid_params(error),
            error => error,
        })?;
    let sources = args
        .files
        .iter()
        .map(|path| UploadSource::open(path))
        .collect::<Result<Vec<_>, _>>()?;
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let aux_ctx = op_ctx.without_action_metadata();
    let session = args.session.unwrap_or_default();
    let info = ensure_daemon().context("ensure daemon is running")?;
    let mut staged = Vec::new();
    for source in sources {
        if let Err(err) = stage_file(&info.sock_path, &aux_ctx, &session, source, &mut staged) {
            let _ = crate::cli::business_rpc::release_transfers(
                &info.sock_path,
                staged.iter().map(|(id, _)| id.as_str()),
            );
            return Err(err);
        }
    }
    let params = UploadParams {
        session_id: session,
        ref_,
        selector,
        tab_id: args.tab_id,
        files: staged
            .iter()
            .map(|(id, name)| UploadFile {
                transfer_id: id.clone(),
                name: name.clone(),
                staged_path: None,
                bytes_base64: None,
                mime_type: None,
            })
            .collect(),
        mode: args.mode.into(),
        timeout_ms: Some(args.timeout),
        context_id: None,
        observation_id: None,
        depends_on: None,
        expect: None,
    };
    let result = op_ctx.call::<_, UploadResult>(
        info.sock_path.clone(),
        "upload",
        Method::ToolUpload,
        Some(params),
        ipc_timeout(args.timeout),
    );
    // The helper can reject cancellation before handing any request to the
    // daemon. In that case staging still belongs to this CLI.
    if result.as_ref().is_err_and(|err| {
        err.data()
            .is_some_and(|data| data["reason"] == "cancelled_before_dispatch")
    }) {
        let _ = crate::cli::business_rpc::release_transfers(
            &info.sock_path,
            staged.iter().map(|(id, _)| id.as_str()),
        );
    }
    // Once tool.upload is dispatched, staging ownership belongs to the
    // session. A transport timeout cannot prove that Chrome did not attach
    // the file, so releasing here could invalidate a late successful attach.
    // Session teardown remains the single cleanup boundary after dispatch.
    let reply = result?;
    match format {
        Format::Json => println!("{}", serde_json::to_string_pretty(&reply).unwrap()),
        Format::Human => println!(
            "upload ok tab={} files={}",
            reply.tab_id,
            reply.file_names.join(", ")
        ),
    }
    // #873: staging belongs to the session and teardown is the single cleanup
    // boundary after dispatch (see the note above), so closing the session
    // deletes the bytes the page's <input type=file> still points at. The form
    // keeps showing the file name while a submit fails with
    // net::ERR_FILE_NOT_FOUND. Say so before handoff instead of leaving a
    // returned draft that looks submittable.
    // The note is informational, so the global --quiet flag suppresses it.
    if !flags.quiet {
        eprintln!(
            "note: uploaded files are staged until the session ends; submit the form or re-select the files before closing the session"
        );
    }
    Ok(())
}

pub(crate) struct UploadSource {
    file: File,
    name: String,
    byte_size: u64,
}

impl UploadSource {
    /// Open every source before starting the daemon or staging any transfer.
    pub(crate) fn open(path: &Path) -> Result<Self, CliError> {
        let file_error = |error| {
            CliError::file_validation(
                error,
                "check --file: provide an existing readable regular file",
            )
        };
        let file = File::open(path)
            .with_context(|| format!("open upload file {}", path.display()))
            .map_err(file_error)?;
        let meta = file
            .metadata()
            .with_context(|| format!("read upload file metadata {}", path.display()))
            .map_err(file_error)?;
        if !meta.is_file() {
            return Err(file_error(anyhow::anyhow!(
                "upload source is not a regular file: {}",
                path.display()
            )));
        }
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .filter(|v| !v.is_empty())
            .ok_or_else(|| file_error(anyhow::anyhow!("upload file has no valid basename")))?
            .to_string();
        Ok(Self {
            file,
            name,
            byte_size: meta.len(),
        })
    }
}

pub(crate) fn stage_file(
    sock: &Path,
    ctx: &crate::cli::business_rpc::ClientContext,
    session: &str,
    source: UploadSource,
    staged: &mut Vec<(String, String)>,
) -> Result<(), CliError> {
    let UploadSource {
        mut file,
        name,
        byte_size,
    } = source;
    let begin: TransferBeginResult = ctx.call(
        sock.to_path_buf(),
        "transfer-begin",
        Method::TransferBegin,
        Some(TransferBeginParams {
            session_id: session.to_string(),
            name: name.clone(),
            byte_size,
        }),
        Duration::from_secs(10),
    )?;
    // Record ownership immediately so one error path releases both completed
    // files and the current partially staged file.
    staged.push((begin.transfer_id.clone(), name));
    let mut offset = 0u64;
    let mut buf = vec![0u8; begin.chunk_size as usize];
    loop {
        let n = file.read(&mut buf).map_err(|e| CliError::Local(e.into()))?;
        if n == 0 {
            break;
        }
        let reply: TransferChunkResult = ctx.call(
            sock.to_path_buf(),
            "transfer-chunk",
            Method::TransferChunk,
            Some(TransferChunkParams {
                transfer_id: begin.transfer_id.clone(),
                offset,
                data_base64: base64::engine::general_purpose::STANDARD.encode(&buf[..n]),
            }),
            Duration::from_secs(30),
        )?;
        offset = reply.next_offset;
    }
    let _: TransferReadyResult = ctx.call(
        sock.to_path_buf(),
        "transfer-finish",
        Method::TransferFinish,
        Some(TransferIdParams {
            transfer_id: begin.transfer_id.clone(),
        }),
        Duration::from_secs(10),
    )?;
    Ok(())
}

fn ipc_timeout(timeout_ms: u32) -> Duration {
    Duration::from_millis(u64::from(timeout_ms) + 5_000)
}
