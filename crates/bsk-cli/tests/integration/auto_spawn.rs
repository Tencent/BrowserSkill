//! Exercise automatic daemon startup and reuse through the real `bsk status`
//! command, so ensure_daemon's current_exe() points to the CLI binary.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use tempfile::TempDir;

fn bsk_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_bsk"))
}

fn command(home: &Path, args: &[&str]) -> Command {
    let mut cmd = Command::new(bsk_bin());
    cmd.args(args)
        .env("BSK_HOME", home)
        .env("HOME", home)
        .env("CLAUDE_CONFIG_DIR", home.join(".claude"))
        .env_remove("BSK_AUTO_START")
        .env("BSK_AUTO_UPDATE", "off")
        // Disabling installation still allows a background manifest fetch.
        .env("BSK_UPDATE_MANIFEST_URL", "http://127.0.0.1:1/disabled")
        .env("BSK_BROWSER_WAIT_MS", "0")
        .env("BSK_DOCTOR_BROWSER_WAIT_MS", "0")
        .env("RUST_LOG", "warn");
    cmd
}

struct StopOnDrop(PathBuf);

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        let _ = command(&self.0, &["daemon", "stop"]).output();
    }
}

#[test]
fn status_and_pair_auto_spawn_from_an_empty_home() {
    // BSK_HOME isolates files, not the production default WS port. Exercise
    // the real default on clean CI hosts; never stop a developer's daemon.
    match std::net::TcpListener::bind(("127.0.0.1", bsk::cli::daemon::DEFAULT_WS_PORT)) {
        Ok(port) => drop(port),
        Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => {
            assert!(
                std::env::var_os("CI").is_none(),
                "CI must provide a free default WS port for the auto-spawn regression: {err}"
            );
            eprintln!("skipping default-port auto-spawn test: port 52800 is already in use");
            return;
        }
        Err(err) => panic!("check default WS port: {err}"),
    }
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().join("bsk");
    let _cleanup = StopOnDrop(home.clone());
    assert!(!home.exists());

    let out = command(&home, &["--json", "status"]).output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let reported: bsk_protocol::StatusResult = serde_json::from_slice(&out.stdout).unwrap();
    let info: bsk::daemon::info::DaemonInfo =
        serde_json::from_slice(&std::fs::read(home.join("daemon.json")).unwrap()).unwrap();
    assert_eq!(reported.pid, info.pid);
    assert_eq!(reported.sock_path.as_str(), info.sock_path.as_os_str());
    assert!(info.pid > 0);
    assert!(home.join("daemon.lock").exists());

    // A second status must use the same successfully started instance.
    let again = command(&home, &["--json", "status"]).output().unwrap();
    assert!(again.status.success());
    let reused: bsk_protocol::StatusResult = serde_json::from_slice(&again.stdout).unwrap();
    assert_eq!(reused.pid, info.pid);

    // Pairing must print a usable link, not leave the user with an offline
    // daemon. Run sequentially with the status case to share the default port.
    let stop = command(&home, &["daemon", "stop"]).output().unwrap();
    assert!(
        stop.status.success(),
        "daemon stop failed: {:?}\nstdout: {}\nstderr: {}",
        stop.status,
        String::from_utf8_lossy(&stop.stdout),
        String::from_utf8_lossy(&stop.stderr)
    );
    let pair_home = tmp.path().join("pair");
    let _pair_cleanup = StopOnDrop(pair_home.clone());
    let pair = command(&pair_home, &["daemon", "pair"]).output().unwrap();
    assert!(
        pair.status.success(),
        "{}",
        String::from_utf8_lossy(&pair.stderr)
    );
    let info: bsk::daemon::info::DaemonInfo =
        serde_json::from_slice(&std::fs::read(pair_home.join("daemon.json")).unwrap()).unwrap();
    assert!(String::from_utf8_lossy(&pair.stdout).starts_with(&format!(
        "ws://127.0.0.1:{}/#{}",
        info.ws_port,
        bsk_protocol::LOCAL_PAIRING_FRAGMENT_PREFIX
    )));
    assert!(std::net::TcpStream::connect(("127.0.0.1", info.ws_port)).is_ok());
}

fn wait_for_pid_exit(pid: i32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        let alive = unsafe { libc::kill(pid, 0) } == 0;
        if !alive {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

#[test]
fn ensure_daemon_idempotent_when_already_running() {
    // Use BSK_HOME to isolate.
    let tmp = TempDir::new().unwrap();
    let home = tmp.path().join("bsk");
    std::fs::create_dir_all(&home).unwrap();

    // Start a daemon manually first.
    let _cleanup = StopOnDrop(home.clone());
    let out = command(
        &home,
        &["daemon", "start", "--port", "0", "--daemon-idle", "60s"],
    )
    .output()
    .unwrap();
    assert!(out.status.success());

    let info_path = home.join("daemon.json");
    let info: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&info_path).unwrap()).unwrap();
    let pid_before = info["pid"].as_u64().unwrap() as i32;

    // Exercise ensure_daemon through status, not a second explicit start.
    let status = command(&home, &["--json", "status"]).output().unwrap();
    assert!(
        status.status.success(),
        "{}",
        String::from_utf8_lossy(&status.stderr)
    );
    let reported: bsk_protocol::StatusResult = serde_json::from_slice(&status.stdout).unwrap();
    assert_eq!(reported.pid, pid_before as u32);

    let info_after: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&info_path).unwrap()).unwrap();
    let pid_after = info_after["pid"].as_u64().unwrap() as i32;
    assert_eq!(pid_before, pid_after, "daemon pid should not change");

    // Clean up.
    let stop = command(&home, &["daemon", "stop"]).output().unwrap();
    assert!(
        stop.status.success(),
        "daemon stop failed: {:?}\nstdout: {}\nstderr: {}",
        stop.status,
        String::from_utf8_lossy(&stop.stdout),
        String::from_utf8_lossy(&stop.stderr)
    );
    assert!(wait_for_pid_exit(pid_before, Duration::from_secs(5)));
}

#[test]
fn disabled_auto_start_leaves_missing_and_stale_discovery_alone() {
    for stale in [false, true] {
        let temp = TempDir::new().unwrap();
        let home = temp.path().join("bsk");
        let info_path = home.join("daemon.json");
        if stale {
            std::fs::create_dir(&home).unwrap();
            let sock = home.join("daemon.sock");
            // Leave a socket file with no listener, as after a forced exit.
            drop(std::os::unix::net::UnixListener::bind(&sock).unwrap());
            let info = bsk::daemon::info::DaemonInfo::now(0x3fff_fffe, sock, 0, "0.2.1");
            bsk::daemon::info::write_to_path(&info, &info_path).unwrap();
        }
        let original = std::fs::read(&info_path).ok();
        for args in [
            vec!["--json", "status"],
            vec!["--json", "session", "start"],
            vec!["--json", "daemon", "pair"],
        ] {
            let out = command(&home, &args)
                .env("BSK_AUTO_START", "0")
                .output()
                .unwrap();
            assert!(!out.status.success());
            let error = String::from_utf8_lossy(&out.stdout);
            assert!(error.contains("BSK_AUTO_START=0"), "{error}");
            let json: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(json["exit_code"], 2);
            assert!(json["code"].is_null());
            let hint = json["hint"].as_str().unwrap();
            assert!(hint.contains("--foreground"), "{hint}");
            assert!(!hint.contains("run_in_background"), "{hint}");
            assert!(!hint.contains("try `bsk daemon start` or `bsk status`"));
            let human = command(&home, &["status"])
                .env("BSK_AUTO_START", "0")
                .output()
                .unwrap();
            assert_eq!(human.status.code(), Some(2));
            assert!(String::from_utf8_lossy(&human.stderr).contains(hint));
            assert_eq!(std::fs::read(&info_path).ok(), original);
            assert!(!home.join("daemon.lock").exists());
        }
        if !stale {
            assert!(!home.exists(), "browser commands must not create a home");
        }

        let out = command(&home, &["--json", "doctor"])
            .env("BSK_AUTO_START", "0")
            .output()
            .unwrap();
        assert!(!out.status.success());
        let checks: Vec<serde_json::Value> = serde_json::from_slice(&out.stdout).unwrap();
        let daemon = checks
            .iter()
            .find(|c| c["name"] == "daemon running")
            .unwrap();
        assert_eq!(daemon["status"], "fail");
        assert!(
            daemon["hint"]
                .as_str()
                .unwrap()
                .contains("BSK_AUTO_START=0")
        );
        let identity = checks
            .iter()
            .find(|c| c["name"] == "daemon local process identity")
            .unwrap();
        assert_eq!(identity["status"], "na");
        assert_eq!(std::fs::read(&info_path).ok(), original);
        assert!(!home.join("daemon.lock").exists());
        if stale {
            assert!(home.join("daemon.sock").exists());
        }
    }
}

#[test]
fn disabled_auto_start_allows_explicit_start_and_reuses_daemon_across_commands() {
    let temp = TempDir::new().unwrap();
    let home = temp.path().join("bsk");
    let _cleanup = StopOnDrop(home.clone());
    let out = command(
        &home,
        &["daemon", "start", "--port", "0", "--daemon-idle", "60s"],
    )
    .env("BSK_AUTO_START", "0")
    .output()
    .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let original = std::fs::read(home.join("daemon.json")).unwrap();
    let info: bsk::daemon::info::DaemonInfo = serde_json::from_slice(&original).unwrap();
    for _ in 0..2 {
        let out = command(&home, &["--json", "status"])
            .env("BSK_AUTO_START", "0")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stdout)
        );
        let status: bsk_protocol::StatusResult = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(status.pid, info.pid);
    }
    let doctor = command(&home, &["--json", "doctor"])
        .env("BSK_AUTO_START", "0")
        .output()
        .unwrap();
    let checks: Vec<serde_json::Value> = serde_json::from_slice(&doctor.stdout).unwrap();
    let identity = checks
        .iter()
        .find(|c| c["name"] == "daemon local process identity")
        .unwrap();
    assert_eq!(identity["status"], "ok");
    assert_eq!(std::fs::read(home.join("daemon.json")).unwrap(), original);

    let stop = command(&home, &["daemon", "stop"])
        .env("BSK_AUTO_START", "0")
        .output()
        .unwrap();
    assert!(
        stop.status.success(),
        "daemon stop failed: {:?}\nstdout: {}\nstderr: {}",
        stop.status,
        String::from_utf8_lossy(&stop.stdout),
        String::from_utf8_lossy(&stop.stderr)
    );
    assert!(!home.join("daemon.json").exists());
    let status = command(&home, &["--json", "status"])
        .env("BSK_AUTO_START", "0")
        .output()
        .unwrap();
    assert!(!status.status.success());
    assert!(String::from_utf8_lossy(&status.stdout).contains("BSK_AUTO_START=0"));
    assert!(
        !home.join("daemon.json").exists(),
        "must not replace the stopped host daemon"
    );
}
