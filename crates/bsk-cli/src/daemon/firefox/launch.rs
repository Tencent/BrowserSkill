//! R-05: Detached Firefox relaunch & `WebDriverBiDiServer.json` active-port discovery.
//!
//! Per V3 validation:
//! - Firefox writes `WebDriverBiDiServer.json` ~0.75s after startup when launched
//!   with `--remote-debugging-port=0`.
//! - The file REMAINS in the profile directory after Firefox exits normally, so
//!   existence alone never proves BiDi is active — we must probe TCP connectivity
//!   (and check modification time after launch).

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
        let host = if self.ws_host.contains(':') && !self.ws_host.starts_with('[') {
            format!("[{}]", self.ws_host)
        } else {
            self.ws_host.clone()
        };
        format!("ws://{host}:{}/session", self.ws_port)
    }

    /// Host string with any surrounding IPv6 `[...]` brackets removed for `TcpStream::connect`.
    fn connect_host(&self) -> &str {
        self.ws_host
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(&self.ws_host)
    }
}

/// Filter out `--remote-debugging-port` and transient/unsafe launch flags
/// (`-osint`, `-url`, `--new-tab`, `--new-window`, `-private-window`, `-ProfileManager`,
/// macOS `-psn_*`, and positional URLs) so relaunching Firefox cleanly resumes the
/// target profile without reopening stale URLs or triggering Windows `-osint` rejection.
pub fn strip_remote_debugging_args(args: &[String]) -> Vec<String> {
    let mut cleaned = Vec::with_capacity(args.len());
    let mut skip_next = false;
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        i += 1;
        if skip_next {
            skip_next = false;
            continue;
        }
        let lower = arg.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "--remote-debugging-port"
                | "-remote-debugging-port"
                | "-url"
                | "--url"
                | "-new-tab"
                | "--new-tab"
                | "-new-window"
                | "--new-window"
        ) {
            skip_next = true;
            continue;
        }
        if lower == "-private-window" || lower == "--private-window" {
            // `-private-window` optionally takes a URL argument.
            if let Some(next) = args.get(i)
                && !next.starts_with('-')
            {
                skip_next = true;
            }
            continue;
        }
        if lower.starts_with("--remote-debugging-port=")
            || lower.starts_with("-remote-debugging-port=")
            || lower.starts_with("--url=")
            || lower.starts_with("-url=")
            || lower.starts_with("--new-tab=")
            || lower.starts_with("-new-tab=")
            || lower.starts_with("--new-window=")
            || lower.starts_with("-new-window=")
            || lower.starts_with("--private-window=")
            || lower.starts_with("-private-window=")
            || lower == "-osint"
            || lower == "--osint"
            || lower == "-profilemanager"
            || lower == "--profilemanager"
            || lower.starts_with("-psn_")
        {
            continue;
        }
        // Drop bare positional URLs from earlier OS link activations.
        if !arg.starts_with('-')
            && (lower.starts_with("http://")
                || lower.starts_with("https://")
                || lower.starts_with("file://")
                || lower.starts_with("about:"))
        {
            continue;
        }
        // Bare `-P` / `--profile` with no following argument opens the Profile Manager.
        if (lower == "-p" || lower == "--profile" || lower == "-profile") && i >= args.len() {
            continue;
        }
        cleaned.push(arg.clone());
    }
    cleaned
}

fn has_profile_selector(args: &[String]) -> bool {
    let mut i = 0;
    while i < args.len() {
        let lower = args[i].to_ascii_lowercase();
        if (lower == "-p" || lower == "--profile" || lower == "-profile") && i + 1 < args.len() {
            return true;
        }
        if lower.starts_with("--profile=") || lower.starts_with("-profile=") {
            return true;
        }
        i += 1;
    }
    false
}

/// Build the argv for relaunching Firefox with or without `--remote-debugging-port=0`.
/// When `profile_dir` is provided and `original_args` do not already select a profile,
/// appends `--profile <profile_dir>` so Firefox does not remote-control another profile.
pub fn build_relaunch_args(
    original_args: &[String],
    profile_dir: Option<&Path>,
    enable_remote_debugging: bool,
) -> Vec<String> {
    let mut args = strip_remote_debugging_args(original_args);
    if let Some(dir) = profile_dir
        && !has_profile_selector(&args)
    {
        args.push("--profile".into());
        args.push(dir.to_string_lossy().into_owned());
    }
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
    profile_dir: Option<&Path>,
    enable_remote_debugging: bool,
) -> Result<u32> {
    let args = build_relaunch_args(original_args, profile_dir, enable_remote_debugging);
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

    let mut child = cmd
        .spawn()
        .with_context(|| format!("spawn detached Firefox {}", executable.display()))?;
    let pid = child.id();
    // Reap the spawned child in a lightweight background thread on Unix so it never
    // lingers as a zombie when Firefox later exits (which would otherwise make
    // `kill(pid, 0)` keep returning Ok(()) during `restore-normal`).
    #[cfg(unix)]
    {
        let _ = std::thread::Builder::new()
            .name(format!("ff-reap-{pid}"))
            .spawn(move || {
                let _ = child.wait();
            });
    }
    #[cfg(not(unix))]
    {
        let _ = &mut child;
    }
    Ok(pid)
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
    match tokio::time::timeout(
        Duration::from_millis(500),
        tokio::net::TcpStream::connect((info.connect_host(), info.ws_port)),
    )
    .await
    {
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
                && tokio::time::timeout(
                    Duration::from_millis(400),
                    tokio::net::TcpStream::connect((info.connect_host(), info.ws_port)),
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
            "-osint".into(),
            "-url".into(),
            "https://stale.example".into(),
            "--remote-debugging-port=9222".into(),
            "-remote-debugging-port".into(),
            "0".into(),
            "--new-tab".into(),
            "https://example.com".into(),
            "-psn_0_12345".into(),
        ];
        assert_eq!(
            build_relaunch_args(&orig, Some(Path::new("/tmp/prof")), false),
            vec!["-P", "work"]
        );
        assert_eq!(
            build_relaunch_args(&orig, Some(Path::new("/tmp/prof")), true),
            vec!["-P", "work", "--remote-debugging-port=0"]
        );
        assert_eq!(
            build_relaunch_args(
                &["https://opened.example".into()],
                Some(Path::new("/tmp/prof")),
                true
            ),
            vec!["--profile", "/tmp/prof", "--remote-debugging-port=0"]
        );
    }
}
