//! Process-level coverage for `bsk update` failure classification.

use std::io::{Read as _, Write as _};
use std::net::TcpListener;
use std::path::Path;
use std::process::{Command, Output};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::Duration;

use serde_json::Value;

/// Serves one update manifest for every request until dropped.
struct ManifestServer {
    url: String,
    stop: Arc<AtomicBool>,
    worker: Option<thread::JoinHandle<()>>,
}

impl ManifestServer {
    fn start(manifest: Vec<u8>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/version.json", listener.local_addr().unwrap());
        let stop = Arc::new(AtomicBool::new(false));
        let worker = {
            let stop = Arc::clone(&stop);
            thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    let mut stream = match listener.accept() {
                        Ok((stream, _)) => stream,
                        Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                            thread::sleep(Duration::from_millis(10));
                            continue;
                        }
                        Err(err) => panic!("accept update request: {err}"),
                    };
                    stream.set_nonblocking(false).unwrap();
                    stream
                        .set_read_timeout(Some(Duration::from_secs(5)))
                        .unwrap();
                    let mut request = Vec::new();
                    let mut chunk = [0; 1024];
                    while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                        match stream.read(&mut chunk) {
                            Ok(0) | Err(_) => break,
                            Ok(len) => request.extend_from_slice(&chunk[..len]),
                        }
                    }
                    let _ = write!(
                        stream,
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        manifest.len()
                    );
                    let _ = stream.write_all(&manifest);
                }
            })
        };
        Self {
            url,
            stop,
            worker: Some(worker),
        }
    }
}

impl Drop for ManifestServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = self.worker.take().unwrap().join();
    }
}

fn bsk(exe: &Path, home: &Path, server: &ManifestServer, args: &[&str]) -> Output {
    Command::new(exe)
        .args(args)
        .env("BSK_HOME", home)
        .env("BSK_UPDATE_MANIFEST_URL", &server.url)
        .env("BSK_AUTO_UPDATE", "off")
        .env("BSK_AUTO_START", "0")
        .env("RUST_LOG", "warn")
        .env("NO_PROXY", "127.0.0.1,localhost")
        .env("NO_COLOR", "1")
        .output()
        .expect("run bsk")
}

fn manifest(assets: Value) -> Vec<u8> {
    serde_json::to_vec(&serde_json::json!({
        "name": "bsk",
        "version": "999.0.0",
        "tag": "cli-v999.0.0",
        "assets": assets,
    }))
    .unwrap()
}

fn exe() -> &'static Path {
    Path::new(env!("CARGO_BIN_EXE_bsk"))
}

#[test]
fn update_check_reports_a_missing_platform_asset_without_daemon_hints() {
    let server = ManifestServer::start(manifest(serde_json::json!({})));
    let home = tempfile::tempdir().unwrap();
    let platform = bsk::cli::update::current_platform_key().unwrap();

    let output = bsk(
        exe(),
        home.path(),
        &server,
        &["--json", "update", "--check"],
    );
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(output.stderr.is_empty(), "{output:?}");
    let error: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(error["code"], "unsupported", "{error}");
    assert_eq!(error["exit_code"], 1, "{error}");
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains(&format!("no bsk release asset for platform `{platform}`")),
        "{error}"
    );
    let hint = error["hint"].as_str().unwrap();
    assert!(hint.contains("release assets"), "{hint}");
    assert!(
        !hint.contains("daemon") && !hint.contains("bsk daemon"),
        "{hint}"
    );
    assert!(!home.path().join("daemon.json").exists());

    let human = bsk(exe(), home.path(), &server, &["update", "--check"]);
    assert_eq!(human.status.code(), Some(1), "{human:?}");
    assert!(human.stdout.is_empty(), "{human:?}");
    let stderr = String::from_utf8(human.stderr).unwrap();
    assert!(
        stderr.contains(&format!("no bsk release asset for platform `{platform}`")),
        "{stderr}"
    );
    assert!(stderr.contains("release assets"), "{stderr}");
    assert!(stderr.contains("hint:"), "{stderr}");
    assert!(!stderr.contains("is the daemon running?"), "{stderr}");
    assert!(!home.path().join("daemon.json").exists());
}

#[cfg(unix)]
#[test]
fn read_only_install_reports_local_file_error_not_daemon_hint() {
    use std::os::unix::fs::PermissionsExt;

    let platform = bsk::cli::update::current_platform_key().unwrap();
    let server = ManifestServer::start(manifest(serde_json::json!({
        platform: {
            "url": "http://127.0.0.1:9/bsk.tar.gz",
            "sha256": "0".repeat(64),
        }
    })));

    let tmp = tempfile::tempdir().unwrap();
    let bin_dir = tmp.path().join("bin");
    let home = tmp.path().join("home");
    std::fs::create_dir(&bin_dir).unwrap();
    std::fs::create_dir(&home).unwrap();
    let installed = bin_dir.join("bsk");
    std::fs::copy(exe(), &installed).unwrap();

    std::fs::set_permissions(&bin_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let writable = std::fs::File::create(bin_dir.join("probe")).is_ok();
    let output = if writable {
        None
    } else {
        Some(bsk(
            &installed,
            &home,
            &server,
            &["--json", "update", "--yes"],
        ))
    };
    std::fs::set_permissions(&bin_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    let Some(output) = output else {
        // Running as root: permissions do not apply.
        return;
    };

    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(output.stderr.is_empty(), "{output:?}");
    let error: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(error["code"], "permission_denied", "{error}");
    assert_eq!(error["exit_code"], 1, "{error}");
    assert_eq!(error["data"]["reason"], "local_file_error", "{error}");
    let message = error["message"].as_str().unwrap();
    assert!(message.contains("bsk cannot create files in"), "{message}");
    let hint = error["hint"].as_str().unwrap();
    assert!(
        hint.contains("installer or package manager")
            && hint.contains(&installed.display().to_string()),
        "{hint}"
    );
    assert!(!hint.contains("daemon"), "{hint}");
    assert!(!home.join("daemon.json").exists());
    // The previous executable is untouched and no daemon was needed.
    assert_eq!(
        std::fs::metadata(&installed).unwrap().len(),
        std::fs::metadata(exe()).unwrap().len()
    );
}
