//! R-05: Detached Firefox relaunch & `WebDriverBiDiServer.json` active-port discovery.
//!
//! Per V3 validation:
//! - Firefox writes `WebDriverBiDiServer.json` ~0.75s after startup when launched
//!   with `--remote-debugging-port=0`.
//! - The file REMAINS in the profile directory after Firefox exits normally, so
//!   existence alone never proves BiDi is active — we must probe TCP connectivity
//!   (and check modification time after launch).

use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result, anyhow};
use serde::Deserialize;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct BiDiServerFile {
    pub ws_host: String,
    pub ws_port: u16,
}

impl BiDiServerFile {
    pub fn ws_url(&self) -> String {
        format!("ws://{}:{}/session", self.ws_host, self.ws_port)
    }

    pub fn socket_addr(&self) -> Result<SocketAddr> {
        format!("{}:{}", self.ws_host, self.ws_port)
            .parse()
            .with_context(|| format!("parse BiDi address {}:{}", self.ws_host, self.ws_port))
    }
}

/// Filter out any existing `--remote-debugging-port` arguments so we can cleanly
/// either append `--remote-debugging-port=0` (enhanced) or omit it (normal mode).
pub fn strip_remote_debugging_args(args: &[String]) -> Vec<String> {
    let mut cleaned = Vec::with_capacity(args.len());
    let mut skip_next = false;
    for arg in args {
        if skip_next {
            skip_next = false;
            continue;
        }
        if arg == "--remote-debugging-port" || arg == "-remote-debugging-port" {
            skip_next = true;
            continue;
        }
        if arg.starts_with("--remote-debugging-port=") || arg.starts_with("-remote-debugging-port=") {
            continue;
        }
        cleaned.push(arg.clone());
    }
    cleaned
}

/// Build the argv for relaunching Firefox with or without `--remote-debugging-port=0`.
pub fn build_relaunch_args(original_args: &[String], enable_remote_debugging: bool) -> Vec<String> {
    let mut args = strip_remote_debugging_args(original_args);
    if enable_remote_debugging {
        args.push("--remote-debugging-port=0".into());
    }
    args
}

/// Spawn Firefox detached from the daemon process group so daemon exits/restarts
/// never tear down the user's browser (R-05).
pub fn spawn_firefox_detached(
    executable: &Path,
    original_args: &[String],
    enable_remote_debugging: bool,
) -> Result<u32> {
    let args = build_relaunch_args(original_args, enable_remote_debugging);
    let mut cmd = Command::new(executable);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }

    let child = cmd
        .spawn()
        .with_context(|| format!("spawn detached Firefox {}", executable.display()))?;
    Ok(child.id())
}

/// Read `WebDriverBiDiServer.json` from `profile_dir` if present.
pub fn read_bidi_server_file(profile_dir: &Path) -> Option<(BiDiServerFile, Option<SystemTime>)> {
    let path = bidi_server_file_path(profile_dir);
    let meta = std::fs::metadata(&path).ok()?;
    let modified = meta.modified().ok();
    let content = std::fs::read_to_string(&path).ok()?;
    let parsed: BiDiServerFile = serde_json::from_str(&content).ok()?;
    if parsed.ws_port == 0 {
        return None;
    }
    Some((parsed, modified))
}

pub fn bidi_server_file_path(profile_dir: &Path) -> PathBuf {
    profile_dir.join("WebDriverBiDiServer.json")
}

/// Actively probe TCP reachability on the port reported in `WebDriverBiDiServer.json`.
pub async fn probe_bidi_server(profile_dir: &Path) -> Option<BiDiServerFile> {
    let (info, _) = read_bidi_server_file(profile_dir)?;
    let addr = info.socket_addr().ok()?;
    match tokio::time::timeout(Duration::from_millis(500), tokio::net::TcpStream::connect(addr)).await {
        Ok(Ok(_stream)) => Some(info),
        _ => None,
    }
}

/// Poll until Firefox writes a fresh `WebDriverBiDiServer.json` and accepts TCP connections.
pub async fn wait_for_bidi_server(
    profile_dir: &Path,
    launched_at: SystemTime,
    timeout: Duration,
) -> Result<BiDiServerFile> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if let Some((info, modified)) = read_bidi_server_file(profile_dir) {
            let is_fresh = modified
                .map(|m| m + Duration::from_secs(1) >= launched_at)
                .unwrap_or(true);
            if is_fresh
                && let Ok(addr) = info.socket_addr()
                && tokio::time::timeout(
                    Duration::from_millis(400),
                    tokio::net::TcpStream::connect(addr),
                )
                .await
                .is_ok_and(|res| res.is_ok())
            {
                return Ok(info);
            }
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    Err(anyhow!(
        "Timed out waiting {}s for Firefox WebDriverBiDiServer.json in {}",
        timeout.as_secs(),
        profile_dir.display()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strip_and_build_relaunch_args_handles_all_flag_forms() {
        let orig = vec![
            "-P".into(),
            "work".into(),
            "--remote-debugging-port=9222".into(),
            "-remote-debugging-port".into(),
            "0".into(),
            "--new-tab".into(),
            "https://example.com".into(),
        ];
        assert_eq!(
            build_relaunch_args(&orig, false),
            vec!["-P", "work", "--new-tab", "https://example.com"]
        );
        assert_eq!(
            build_relaunch_args(&orig, true),
            vec![
                "-P",
                "work",
                "--new-tab",
                "https://example.com",
                "--remote-debugging-port=0"
            ]
        );
    }
}
