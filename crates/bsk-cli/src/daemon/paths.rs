//! Filesystem layout for the local daemon home (`~/.bsk` by default).
//!
//! Per design §3.2 the daemon owns a per-user home directory containing:
//!
//! ```text
//! ~/.bsk/
//!   daemon.lock      advisory file lock (M2.2)
//!   daemon.sock      UDS socket  (Unix only, M2.3) — actually under run/
//!   daemon.pid       deprecated; pid lives in daemon.json
//!   daemon.json      DaemonInfo (M2.4)
//!   daemon.log       rotating daily file (M3.4)
//!   run/             ephemeral runtime artifacts (sockets etc.)
//! ```
//!
//! Tests override the location via `BSK_HOME` so the user's real `~/.bsk`
//! is never touched. On Unix the home is created with mode 0700.

use std::env;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

/// Environment variable that overrides the home directory.
pub const BSK_HOME_ENV: &str = "BSK_HOME";

pub(crate) const BSK_HOME_HINT: &str = "set BSK_HOME to a writable private directory; \
    when using a host daemon, use the same shared directory and allow access to it \
    and its IPC endpoint in the sandbox settings";

/// Resolve the bsk home directory:
/// 1. `BSK_HOME` env var (any non-empty value); or
/// 2. `~/.bsk` (using [`dirs::home_dir`]).
pub fn bsk_home() -> Result<PathBuf> {
    if let Ok(p) = env::var(BSK_HOME_ENV) {
        if !p.is_empty() {
            return Ok(PathBuf::from(p));
        }
    }
    let home = dirs::home_dir()
        .with_context(|| format!("could not determine user home directory; {BSK_HOME_HINT}"))?;
    Ok(home.join(".bsk"))
}

/// Ensure `~/.bsk` (or `$BSK_HOME`) exists, creating it with restrictive
/// permissions on Unix (`chmod 0700`). Returns the resolved path.
pub fn ensure_bsk_home() -> Result<PathBuf> {
    let home = bsk_home()?;
    prepare_home(&home).with_context(|| {
        let source = if env::var(BSK_HOME_ENV).is_ok_and(|value| !value.is_empty()) {
            "BSK_HOME"
        } else {
            "platform home lookup"
        };
        format!(
            "cannot prepare bsk home {} (from {source}); {BSK_HOME_HINT}",
            home.display()
        )
    })?;
    Ok(home)
}

fn prepare_home(home: &Path) -> Result<()> {
    if !home.exists() {
        std::fs::create_dir_all(home)
            .with_context(|| format!("create bsk home {}", home.display()))?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o700);
        std::fs::set_permissions(home, perms)
            .with_context(|| format!("chmod 0700 {}", home.display()))?;
    }
    ensure_run_dir(home)
}

fn ensure_run_dir(home: &Path) -> Result<()> {
    let run = home.join("run");
    if !run.exists() {
        std::fs::create_dir_all(&run).with_context(|| format!("create {}", run.display()))?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let perms = std::fs::Permissions::from_mode(0o700);
        std::fs::set_permissions(&run, perms)
            .with_context(|| format!("chmod 0700 {}", run.display()))?;
    }
    Ok(())
}

pub fn lock_path() -> Result<PathBuf> {
    Ok(bsk_home()?.join("daemon.lock"))
}

pub fn info_path() -> Result<PathBuf> {
    Ok(bsk_home()?.join("daemon.json"))
}

pub fn log_path() -> Result<PathBuf> {
    Ok(bsk_home()?.join("daemon.log"))
}

pub fn update_check_path() -> Result<PathBuf> {
    Ok(bsk_home()?.join("update-check.json"))
}

/// Outcome of the most recent update attempt (`update-state.json`).
pub fn update_state_path() -> Result<PathBuf> {
    Ok(bsk_home()?.join("update-state.json"))
}

/// Why a replacement daemon failed to start, for the daemon handing over to it.
pub fn replacement_failure_path(pid: u32) -> Result<PathBuf> {
    Ok(bsk_home()?
        .join("run")
        .join(format!("replacement-{pid}.error")))
}

pub fn log_dir() -> Result<PathBuf> {
    bsk_home()
}

/// Path to the IPC socket (Unix UDS). On Windows the IPC layer uses a
/// named-pipe whose name is derived from [`pipe_name`].
pub fn sock_path() -> Result<PathBuf> {
    Ok(bsk_home()?.join("run").join("daemon.sock"))
}

/// Path to the in-progress recording session state (`record-session.json`).
pub fn record_session_path() -> Result<PathBuf> {
    Ok(bsk_home()?.join("record-session.json"))
}

/// Path to a completed Trace saved before bundle export (`record-recovery.json`).
///
/// Kept until export succeeds so a failed `--output` write cannot drop the
/// recording the extension already returned.
pub fn record_recovery_path() -> Result<PathBuf> {
    Ok(bsk_home()?.join("record-recovery.json"))
}

/// Path to the append-only Intent WAL ledger (`intent_ledger.jsonl`, `RM-03`).
pub fn intent_ledger_path() -> Result<PathBuf> {
    Ok(bsk_home()?.join("intent_ledger.jsonl"))
}

/// Path to the Firefox enhanced-mode restart journal (`firefox-restart.json`, v0.5).
pub fn firefox_restart_journal_path() -> Result<PathBuf> {
    Ok(bsk_home()?.join("firefox-restart.json"))
}

/// Windows named-pipe name. Include the resolved `BSK_HOME` path in the
/// token so test homes and custom installs do not share a predictable
/// per-username pipe.
///
/// The name is hash-only (`bsk-daemon-<hex>`): the hash already covers
/// user + home, so uniqueness and per-user isolation are unchanged, and
/// the pipe name never contains raw username characters. Usernames with
/// apostrophes/spaces/non-ASCII characters (e.g. `z'z'f'l'g'y`) make
/// NPFS misbehave — `CreateNamedPipeW` reports success yet clients get
/// `ERROR_FILE_NOT_FOUND` opening the very same name (issue #75).
#[cfg(windows)]
pub fn pipe_name() -> String {
    let user = env::var("USERNAME").unwrap_or_else(|_| "default".to_string());
    let home = bsk_home()
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "unknown-home".to_string());
    render_pipe_name(&user, &home)
}

/// Resolve an IPC endpoint path on Windows into a valid NPFS `\\.\pipe\...` name.
///
/// Production `start.rs` passes `PathBuf::from(paths::pipe_name())`
/// (`r"\\.\pipe\bsk-daemon-<hex>"`), which is returned unchanged. Ad-hoc
/// integration tests pass isolated temp file paths (such as `temp.join("ipc.sock")`);
/// hashing `(user, endpoint)` yields a deterministic, safe-charset named pipe per
/// test endpoint so `daemon::run` and `IpcClient::connect` agree without mutating `BSK_HOME`.
#[cfg(windows)]
pub fn endpoint_pipe_name(path: &Path) -> String {
    let raw = path.to_string_lossy();
    if raw.is_empty() {
        return pipe_name();
    }
    let user = env::var("USERNAME").unwrap_or_else(|_| "default".to_string());
    render_endpoint_pipe_name(&user, &raw)
}

/// Process-wide lock for tests that mutate `BSK_HOME`.
#[cfg(test)]
pub(crate) fn test_env_lock() -> std::sync::MutexGuard<'static, ()> {
    static GUARD: std::sync::Mutex<()> = std::sync::Mutex::new(());
    GUARD.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(any(windows, test))]
fn render_endpoint_pipe_name(user: &str, raw_endpoint: &str) -> String {
    if raw_endpoint.starts_with(r"\\.\pipe\") {
        return raw_endpoint.to_string();
    }
    render_pipe_name(user, raw_endpoint)
}

/// Render the Windows named-pipe name for a user/home pair. Kept
/// platform-agnostic so unit tests on any host can pin the output
/// character set.
#[cfg(any(windows, test))]
fn render_pipe_name(user: &str, home: &str) -> String {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};

    let mut hasher = DefaultHasher::new();
    user.hash(&mut hasher);
    home.hash(&mut hasher);
    format!(r"\\.\pipe\bsk-daemon-{:016x}", hasher.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn with_temp_home<F: FnOnce(&Path)>(f: F) {
        let _lock = test_env_lock();
        let tmp = TempDir::new().unwrap();
        // SAFETY: serialised by test_env_lock above.
        unsafe {
            std::env::set_var(BSK_HOME_ENV, tmp.path().join("bsk"));
        }
        f(tmp.path());
        unsafe {
            std::env::remove_var(BSK_HOME_ENV);
        }
    }

    #[test]
    fn ensure_creates_home() {
        with_temp_home(|root| {
            let home = ensure_bsk_home().unwrap();
            assert!(home.starts_with(root));
            assert!(home.exists());
            assert!(home.join("run").exists());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&home).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o700);
            }
        });
    }

    #[test]
    fn computes_expected_paths() {
        with_temp_home(|_| {
            let home = ensure_bsk_home().unwrap();
            assert_eq!(lock_path().unwrap(), home.join("daemon.lock"));
            assert_eq!(info_path().unwrap(), home.join("daemon.json"));
            assert_eq!(log_path().unwrap(), home.join("daemon.log"));
            assert_eq!(update_check_path().unwrap(), home.join("update-check.json"));
            assert_eq!(sock_path().unwrap(), home.join("run").join("daemon.sock"));
            assert_eq!(
                record_session_path().unwrap(),
                home.join("record-session.json")
            );
            assert_eq!(
                record_recovery_path().unwrap(),
                home.join("record-recovery.json")
            );
        });
    }

    /// Issue #75: usernames with apostrophes/spaces/non-ASCII characters
    /// must not leak into the pipe name — NPFS misbehaves on such names
    /// (CreateNamedPipeW succeeds, yet clients opening the same name get
    /// ERROR_FILE_NOT_FOUND). The name must be hash-only.
    #[test]
    fn pipe_name_uses_safe_charset_for_special_usernames() {
        for user in ["z'z'f'l'g'y", "user name", "用户", "a\"b\\c", "plain"] {
            let name = render_pipe_name(user, r"C:\Users\whatever\.bsk");
            let suffix = name
                .strip_prefix(r"\\.\pipe\bsk-daemon-")
                .unwrap_or_else(|| panic!("unexpected pipe name shape: {name}"));
            assert_eq!(
                suffix.len(),
                16,
                "pipe name {name} must carry a 16-hex-char hash"
            );
            assert!(
                suffix.chars().all(|c| c.is_ascii_hexdigit()),
                "pipe name {name} must be hash-only (did user {user:?} leak?)"
            );
        }
    }

    /// The hash-only name stays unique per (user, home) and deterministic
    /// across calls (daemon and CLI exchange it via daemon.json, but a
    /// stable value keeps logs/diagnostics comparable).
    #[test]
    fn pipe_name_is_deterministic_and_scoped() {
        let a = render_pipe_name("alice", r"C:\Users\alice\.bsk");
        assert_eq!(a, render_pipe_name("alice", r"C:\Users\alice\.bsk"));
        assert_ne!(a, render_pipe_name("bob", r"C:\Users\alice\.bsk"));
        assert_ne!(a, render_pipe_name("alice", r"D:\alt-home\.bsk"));

        let existing = r"\\.\pipe\bsk-daemon-0123456789abcdef";
        assert_eq!(render_endpoint_pipe_name("alice", existing), existing);
        let sock_a = render_endpoint_pipe_name("alice", r"C:\Temp\t1\ipc.sock");
        let sock_b = render_endpoint_pipe_name("alice", r"C:\Temp\t2\ipc.sock");
        assert!(sock_a.starts_with(r"\\.\pipe\bsk-daemon-"));
        assert_ne!(sock_a, sock_b);
        assert_eq!(
            sock_a,
            render_endpoint_pipe_name("alice", r"C:\Temp\t1\ipc.sock")
        );
    }
}
