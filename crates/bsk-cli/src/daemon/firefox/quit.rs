//! R-04: Cross-platform graceful Firefox shutdown (7.3 / V6 / V11).
//!
//! - macOS: `NSRunningApplication.runningApplicationWithProcessIdentifier(pid).terminate()`
//!   via JXA (`osascript -l JavaScript`). NEVER uses SIGTERM (V6 proved SIGTERM drops windows).
//! - Windows: Restart Manager (`RmStartSession` + `RmRegisterResources(parent.lock)` + `RmShutdown`).
//!   NEVER sends per-window `WM_CLOSE` (which only preserves the last closed window).
//! - Linux: `SIGTERM` on the target PID with exit polling.

use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};

const POLL_INTERVAL: Duration = Duration::from_millis(150);

/// Request graceful quit for Firefox running at `pid` (and holding `profile_dir`)
/// and wait up to `timeout` for the process to exit completely.
pub async fn quit_firefox_gracefully(
    pid: u32,
    profile_dir: &Path,
    timeout: Duration,
) -> Result<()> {
    send_graceful_quit_signal(pid, profile_dir)?;

    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !is_process_alive(pid) {
            return Ok(());
        }
        tokio::time::sleep(POLL_INTERVAL).await;
    }

    Err(anyhow!(
        "Firefox (pid {pid}) did not exit within {}s — a beforeunload or download prompt may be blocking shutdown",
        timeout.as_secs()
    ))
}

fn send_graceful_quit_signal(pid: u32, profile_dir: &Path) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let _ = profile_dir;
        // V6 verified: NSRunningApplication.terminate by PID cleanly saves all windows & tab groups
        // in 0.4–1.4s without prompting for Accessibility permissions.
        // Note: In JXA ObjC bridge, zero-argument ObjC selectors (`app.terminate`) are invoked
        // on property access and return a boolean; calling `app.terminate()` throws TypeError.
        let script = format!(
            "ObjC.import('AppKit'); \
             const app = $.NSRunningApplication.runningApplicationWithProcessIdentifier({pid}); \
             (!app || app.isNil()) ? 'missing' : (app.terminate ? 'sent' : 'refused')"
        );
        let output = std::process::Command::new("osascript")
            .args(["-l", "JavaScript", "-e", &script])
            .output()
            .context("invoke osascript NSRunningApplication.terminate")?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(anyhow!("macOS terminate failed for pid {pid}: {stderr}"));
        }
        let outcome = String::from_utf8_lossy(&output.stdout).trim().to_string();
        match outcome.as_str() {
            "sent" => Ok(()),
            "missing" => Err(anyhow!("macOS NSRunningApplication not found for pid {pid}")),
            "refused" => Err(anyhow!(
                "macOS refused NSRunningApplication.terminate for pid {pid}"
            )),
            other => Err(anyhow!(
                "unexpected macOS terminate result for pid {pid}: {other}"
            )),
        }
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = profile_dir;
        use nix::sys::signal::{Signal, kill};
        use nix::unistd::Pid;
        kill(Pid::from_raw(pid as i32), Signal::SIGTERM)
            .with_context(|| format!("send SIGTERM to Firefox pid {pid}"))?;
        Ok(())
    }

    #[cfg(windows)]
    {
        let _ = pid;
        let lock_file = profile_dir.join("parent.lock");
        let ps = format!(
            "$p = '{}'; Add-Type -TypeDefinition @'\n\
            using System; using System.Runtime.InteropServices;\n\
            public class RmQuit {{\n\
              [DllImport(\"rstrtmgr.dll\", CharSet=CharSet.Unicode)] public static extern int RmStartSession(out uint h, int f, string k);\n\
              [DllImport(\"rstrtmgr.dll\", CharSet=CharSet.Unicode)] public static extern int RmRegisterResources(uint h, uint n, string[] r, uint na, IntPtr a, uint ns, string[] s);\n\
              [DllImport(\"rstrtmgr.dll\")] public static extern int RmShutdown(uint h, uint flags, IntPtr cb);\n\
              [DllImport(\"rstrtmgr.dll\")] public static extern int RmEndSession(uint h);\n\
            }}\n\
            '@; $h = 0; $rc = [RmQuit]::RmStartSession([ref]$h, 0, [Guid]::NewGuid().ToString()); if ($rc -ne 0) {{ exit $rc }}; try {{ [RmQuit]::RmRegisterResources($h, 1, @($p), 0, [IntPtr]::Zero, 0, $null) | Out-Null; $rc = [RmQuit]::RmShutdown($h, 0, [IntPtr]::Zero); if ($rc -ne 0) {{ exit $rc }} }} finally {{ [RmQuit]::RmEndSession($h) | Out-Null }}",
            lock_file.to_string_lossy().replace('\'', "''")
        );
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &ps])
            .output()
            .context("invoke Windows Restart Manager RmShutdown")?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(anyhow!("Windows Restart Manager shutdown failed: {stderr}"));
        }
        Ok(())
    }
}

pub fn is_process_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        use nix::sys::signal::kill;
        use nix::unistd::Pid;
        match kill(Pid::from_raw(pid as i32), None) {
            Ok(()) => true,
            Err(nix::errno::Errno::EPERM) => true,
            Err(_) => false,
        }
    }

    #[cfg(windows)]
    {
        let output = std::process::Command::new("tasklist")
            .args(["/FI", &format!("PID eq {pid}"), "/NH"])
            .output();
        match output {
            Ok(out) => String::from_utf8_lossy(&out.stdout).contains(&pid.to_string()),
            Err(_) => false,
        }
    }
}
