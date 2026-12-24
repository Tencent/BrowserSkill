//! Smoke-test the foreground daemon: spawn the bin, wait for the heartbeat,
//! send SIGTERM (Unix) / CTRL_BREAK (Windows), and verify a clean exit.

use std::fs::{self, File};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use tempfile::TempDir;

/// Dependency crates that log at DEBUG/TRACE during the startup update check.
/// `-v`/`-vv` raise only the `bsk` target, so none of them may reach stderr.
const DEPENDENCY_LOG_TARGETS: [&str; 4] = [
    "reqwest::",
    "hyper_util::",
    "rustls::",
    "rustls_platform_verifier",
];

struct ForegroundDaemon {
    _tmp: TempDir,
    home: PathBuf,
    stderr_path: PathBuf,
    child: Child,
}

fn spawn_foreground(extra_args: &[&str]) -> ForegroundDaemon {
    spawn_foreground_with(extra_args, &[])
}

fn spawn_foreground_with(extra_args: &[&str], env: &[(&str, &str)]) -> ForegroundDaemon {
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().join("bsk");
    fs::create_dir_all(&home).unwrap();
    let stderr_path = tmp.path().join("stderr.txt");
    let mut command = Command::new(crate::support::bsk_bin());
    command
        .args([
            "daemon",
            "start",
            "--foreground",
            "--port",
            "0",
            "--daemon-idle",
            "60s",
        ])
        .args(extra_args)
        .env("BSK_HOME", &home)
        // Shutdown waits for blocking update work, so keep the startup check local.
        .env("BSK_UPDATE_MANIFEST_URL", "http://127.0.0.1:1/disabled")
        .env("NO_PROXY", "127.0.0.1")
        // Let the global --quiet/--verbose flags (or RUST_LOG) choose the console filter.
        .env_remove("RUST_LOG")
        .stdout(Stdio::null())
        .stderr(Stdio::from(File::create(&stderr_path).unwrap()));
    for (key, value) in env {
        command.env(key, value);
    }
    let child = command
        .spawn()
        .expect("spawn bsk daemon start --foreground");
    ForegroundDaemon {
        _tmp: tmp,
        home,
        stderr_path,
        child,
    }
}

impl ForegroundDaemon {
    fn wait_ready(&mut self) {
        let info_path = self.home.join("daemon.json");
        let boot_deadline = Instant::now() + Duration::from_secs(5);
        while !info_path.exists() {
            assert!(
                self.child.try_wait().expect("try_wait").is_none(),
                "daemon exited before publishing daemon.json"
            );
            assert!(
                Instant::now() < boot_deadline,
                "daemon did not publish daemon.json within 5s"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        // Wait until the daemon answers IPC so its Tokio select! shutdown signal
        // handlers are already installed before we deliver SIGTERM.
        loop {
            let ready = Command::new(crate::support::bsk_bin())
                .args(["status", "--json"])
                .env("BSK_HOME", &self.home)
                .env("BSK_BROWSER_WAIT_MS", "0")
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status()
                .expect("probe bsk status");
            if ready.success() {
                break;
            }
            assert!(
                self.child.try_wait().expect("try_wait").is_none(),
                "daemon exited before answering status"
            );
            assert!(
                Instant::now() < boot_deadline,
                "daemon did not answer status within 5s"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn stop(&mut self) {
        let pid = self.child.id() as i32;
        // SAFETY: sending SIGTERM to our own child.
        unsafe {
            let _ = libc::kill(pid, libc::SIGTERM);
        }
        let started = Instant::now();
        let status = loop {
            if let Some(status) = self.child.try_wait().expect("try_wait after SIGTERM") {
                break status;
            }
            if started.elapsed() > Duration::from_secs(5) {
                let _ = self.child.kill();
                panic!("daemon did not exit within 5s of SIGTERM");
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        assert!(
            status.success() || status.code() == Some(0),
            "daemon exited with non-success status: {status:?}"
        );
    }

    fn stderr(&self) -> String {
        fs::read_to_string(&self.stderr_path).unwrap_or_default()
    }

    /// Wait until the startup update check has run, so any HTTP-client log
    /// output it produces is complete before the console filter is inspected.
    fn wait_for_startup_update_check(&self) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let stderr = self.stderr();
            if stderr.contains("periodic update check failed") {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "daemon did not reach its startup update check within 5s; stderr: {stderr}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn daemon_log(&self) -> String {
        let mut output = String::new();
        for entry in fs::read_dir(&self.home).unwrap() {
            let path = entry.unwrap().path();
            if path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("daemon.log"))
            {
                output.push_str(&fs::read_to_string(path).unwrap());
            }
        }
        output
    }
}

#[test]
fn foreground_daemon_starts_and_stops() {
    let mut daemon = spawn_foreground(&[]);
    daemon.wait_ready();
    assert!(
        daemon.child.try_wait().expect("try_wait").is_none(),
        "daemon should still be running"
    );
    daemon.stop();
}

#[test]
fn foreground_quiet_hides_console_info_but_keeps_daemon_log() {
    let mut daemon = spawn_foreground(&["--quiet"]);
    daemon.wait_ready();
    daemon.stop();
    let stderr = daemon.stderr();
    assert!(
        !stderr.contains("INFO"),
        "quiet foreground daemon wrote INFO to stderr: {stderr}"
    );
    assert!(
        !stderr.contains("daemon ready"),
        "quiet foreground daemon mirrored readiness to stderr: {stderr}"
    );
    let log = daemon.daemon_log();
    assert!(
        log.contains("\"message\":\"daemon ready\""),
        "quiet suppressed the rotated daemon log: {log}"
    );
}

#[test]
fn foreground_verbose_enables_console_debug_logs() {
    let mut daemon = spawn_foreground(&["-v"]);
    daemon.wait_ready();
    daemon.wait_for_startup_update_check();
    daemon.stop();
    let stderr = daemon.stderr();
    let debug_line = stderr
        .lines()
        .find(|line| line.contains("ws server shutdown signal received"))
        .unwrap_or_else(|| {
            panic!("verbose foreground daemon wrote no bsk DEBUG logs to stderr: {stderr}")
        });
    assert!(
        debug_line.contains("DEBUG") && debug_line.contains("bsk::daemon::ws"),
        "expected a bsk DEBUG line, got: {debug_line}"
    );
    for target in DEPENDENCY_LOG_TARGETS {
        assert!(
            !stderr.contains(target),
            "-v enabled {target} console logs on stderr: {stderr}"
        );
    }
}

#[test]
fn foreground_double_verbose_raises_only_bsk_target() {
    let mut daemon = spawn_foreground(&["-vv"]);
    daemon.wait_ready();
    daemon.wait_for_startup_update_check();
    daemon.stop();
    let stderr = daemon.stderr();
    assert!(
        stderr.contains("ws server shutdown signal received"),
        "-vv foreground daemon wrote no bsk DEBUG logs to stderr: {stderr}"
    );
    for target in DEPENDENCY_LOG_TARGETS {
        assert!(
            !stderr.contains(target),
            "-vv enabled {target} console logs on stderr: {stderr}"
        );
    }
}

#[test]
fn foreground_rust_log_overrides_console_flags() {
    let mut daemon = spawn_foreground_with(&["--quiet"], &[("RUST_LOG", "debug")]);
    daemon.wait_ready();
    daemon.wait_for_startup_update_check();
    daemon.stop();
    let stderr = daemon.stderr();
    assert!(
        stderr.contains("INFO") && stderr.contains("bsk::daemon::start"),
        "RUST_LOG=debug did not override --quiet: {stderr}"
    );
    for target in ["reqwest::", "hyper_util::"] {
        assert!(
            stderr.contains(target),
            "RUST_LOG=debug lost its global filter for {target}: {stderr}"
        );
    }
}
