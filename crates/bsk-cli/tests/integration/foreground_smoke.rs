//! Smoke-test the foreground daemon: spawn the bin, wait for the heartbeat,
//! send SIGTERM (Unix) / CTRL_BREAK (Windows), and verify a clean exit.

use std::fs::{self, File};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use tempfile::TempDir;

struct ForegroundDaemon {
    _tmp: TempDir,
    home: PathBuf,
    stderr_path: PathBuf,
    child: Child,
}

fn spawn_foreground(extra_args: &[&str]) -> ForegroundDaemon {
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().join("bsk");
    fs::create_dir_all(&home).unwrap();
    let stderr_path = tmp.path().join("stderr.txt");
    let child = Command::new(crate::support::bsk_bin())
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
        // Let the global --quiet/--verbose flags choose the console filter.
        .env_remove("RUST_LOG")
        .stdout(Stdio::null())
        .stderr(Stdio::from(File::create(&stderr_path).unwrap()))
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
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let stderr = daemon.stderr();
        if stderr.contains("DEBUG") || stderr.contains("periodic update check failed") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "daemon did not reach its startup update check within 5s; stderr: {stderr}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    daemon.stop();
    let stderr = daemon.stderr();
    assert!(
        stderr.contains("DEBUG"),
        "verbose foreground daemon wrote no DEBUG logs to stderr: {stderr}"
    );
}
