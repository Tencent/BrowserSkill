//! `bsk pdf` — export the current tab as a PDF via CDP `Page.printToPDF`.
//!
//! Read-only export: decodes the base64 PDF payload returned by the extension
//! and commits it atomically to `--out` (or `$TMPDIR/bsk-page-<unix-ms>.pdf`).

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, anyhow};
use bsk_protocol::Method;
use bsk_protocol::tools::{PdfPaper, PdfParams, PdfResult};
use clap::Args;

use crate::cli::TOOL_IPC_TIMEOUT;
use crate::cli::atomic_output;
use crate::cli::dialogs::print_dialog_summaries;
use crate::cli::ensure_daemon::ensure_daemon_optimistic as ensure_daemon;
use crate::cli::error::{CliError, Format};
use crate::cli::screenshot::decode_base64;

#[derive(Debug, Clone, Args)]
pub struct PdfArgs {
    /// Session id (omit to resolve via caller scope).
    #[arg(long)]
    pub session: Option<String>,

    /// Explicit caller scope name for multi-agent isolation.
    #[arg(long)]
    pub scope: Option<String>,

    /// Target tab. Defaults to the Agent Window's active tab.
    #[arg(long = "tab-id")]
    pub tab_id: Option<i64>,

    /// Output PDF path. Defaults to `$TMPDIR/bsk-page-<unix-ms>.pdf`.
    #[arg(long)]
    pub out: Option<PathBuf>,

    /// Standard paper size (`A4` or `Letter`). Defaults to US Letter.
    #[arg(long, value_parser = parse_paper)]
    pub paper: Option<PdfPaper>,

    /// Print in landscape orientation.
    #[arg(long)]
    pub landscape: bool,

    /// Include CSS background colors and images.
    #[arg(long)]
    pub background: bool,
}

pub(crate) fn parse_paper(value: &str) -> Result<PdfPaper, String> {
    match value.trim().to_ascii_lowercase().as_str() {
        "a4" => Ok(PdfPaper::A4),
        "letter" => Ok(PdfPaper::Letter),
        other => Err(format!(
            "invalid paper size '{other}': expected A4 or Letter"
        )),
    }
}

pub fn dispatch(
    args: PdfArgs,
    ctx: &crate::cli::business_rpc::ClientContext,
    format: Format,
) -> Result<(), CliError> {
    if let Some(out) = args.out.as_deref() {
        atomic_output::preflight_destination(out)?;
    }
    let op_ctx = ctx.with_scope(args.scope.as_deref());
    let info = ensure_daemon().context("ensure daemon is running")?;
    run(info.sock_path, &op_ctx, args, format)
}

fn run(
    sock: PathBuf,
    ctx: &crate::cli::business_rpc::ClientContext,
    args: PdfArgs,
    format: Format,
) -> Result<(), CliError> {
    let params = PdfParams {
        session_id: args.session.clone().unwrap_or_default(),
        tab_id: args.tab_id,
        paper: args.paper,
        landscape: args.landscape,
        background: args.background,
        context_id: None,
    };
    let reply: PdfResult =
        ctx.call(sock, "pdf", Method::ToolPdf, Some(params), TOOL_IPC_TIMEOUT)?;
    let out_path = args.out.unwrap_or_else(default_out_path);
    let bytes = decode_base64(&reply.pdf_base64)
        .map_err(|e| CliError::Local(anyhow!("decode pdf base64: {e}")))?;
    atomic_output::write_bytes_atomically(&out_path, &bytes, true, "pdf")?;
    match format {
        Format::Json => {
            let mut json = serde_json::json!({
                "tab_id": reply.tab_id,
                "format": "pdf",
                "path": out_path.to_string_lossy(),
                "byte_size": bytes.len(),
            });
            if !reply.dialogs.is_empty() {
                json["dialogs"] = serde_json::to_value(&reply.dialogs).unwrap_or_default();
            }
            println!(
                "{}",
                serde_json::to_string_pretty(&json).map_err(|e| CliError::Local(e.into()))?
            );
        }
        Format::Human => {
            println!("{}", out_path.display());
            print_dialog_summaries(&reply.dialogs);
        }
    }
    Ok(())
}

pub(crate) fn default_out_path() -> PathBuf {
    let mut dir = std::env::temp_dir();
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    dir.push(format!("bsk-page-{ts}.pdf"));
    dir
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pdf_cli_arguments_parse_paper_flags_and_reject_invalid_paper() {
        use clap::Parser;
        let parsed = crate::cli::Cli::try_parse_from([
            "bsk",
            "pdf",
            "--session",
            "s1",
            "--out",
            "/tmp/page.pdf",
            "--paper",
            "A4",
            "--landscape",
            "--background",
        ])
        .unwrap();
        let crate::cli::Command::Pdf(args) = parsed.command else {
            panic!("expected Command::Pdf");
        };
        assert_eq!(args.session.as_deref(), Some("s1"));
        assert_eq!(
            args.out.as_deref(),
            Some(std::path::Path::new("/tmp/page.pdf"))
        );
        assert_eq!(args.paper, Some(PdfPaper::A4));
        assert!(args.landscape);
        assert!(args.background);

        let lower =
            crate::cli::Cli::try_parse_from(["bsk", "pdf", "--session", "s1", "--paper", "letter"])
                .unwrap();
        let crate::cli::Command::Pdf(args) = lower.command else {
            panic!("expected Command::Pdf");
        };
        assert_eq!(args.paper, Some(PdfPaper::Letter));
        assert!(!args.landscape);
        assert!(!args.background);

        assert!(
            crate::cli::Cli::try_parse_from(["bsk", "pdf", "--session", "s1", "--paper", "Legal",])
                .is_err()
        );
    }

    #[test]
    fn default_out_path_uses_tmpdir_and_pdf_extension() {
        let p = default_out_path();
        assert!(p.starts_with(std::env::temp_dir()));
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        assert!(name.starts_with("bsk-page-"));
        assert!(name.ends_with(".pdf"));
    }
}
