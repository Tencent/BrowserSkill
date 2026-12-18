//! `~/.bsk/daemon.json` — the canonical "where is the running daemon"
//! discovery file written by the daemon and consumed by the CLI.
//!
//! Reads use [`read`]/[`read_valid`]; writes go through [`write`] which
//! atomically renames a temp file into place and stamps mode 0600 on
//! Unix so stale info from an aborted daemon cannot leak credentials or
//! confuse a CLI start-up race.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::daemon::lockfile;
use crate::daemon::paths;

/// Snapshot of a live daemon. Mirrors design doc §3.1's "daemon
/// auto-startup logic" field set: enough for the CLI to connect over IPC
/// and surface a `bsk status` line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DaemonInfo {
    pub pid: u32,
    pub sock_path: PathBuf,
    pub ws_port: u16,
    pub version: String,
    /// `SystemTime` rendered as RFC 3339-ish seconds-since-epoch for
    /// portability across platforms.
    pub started_at_epoch_secs: u64,
    /// Owned by a terminal or supervisor (`--foreground`, server mode) rather
    /// than started by `bsk` in the background. Only its owner restarts it.
    /// Omitted when false, so detached daemons write the same file as before.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub host_managed: bool,
    /// Negotiated IPC protocol version written by >=0.5.0 Wave 3 daemons so
    /// business commands can validate protocol support without opening a
    /// separate `system.status` probe socket.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<String>,
    /// True when the daemon supports out-of-band `IpcEnvelope` `meta` headers
    /// over local IPC. Omitted (defaults to `false`) in `daemon.json` files
    /// written by pre-envelope `"2.0"` daemons so optimistic CLI callers fall
    /// back to legacy `_`-prefixed scope fields during rolling upgrades.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub ipc_envelope: bool,
    /// This daemon recognizes the optional compact_vom request in local IPC.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub compact_vom: bool,
    /// This daemon recognizes the optional publish_baseline request in local IPC.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub publish_baseline: bool,
    /// This daemon recognizes the optional publish_full_shown request in local IPC.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub publish_full_shown: bool,
}

impl DaemonInfo {
    pub fn now(pid: u32, sock_path: PathBuf, ws_port: u16, version: impl Into<String>) -> Self {
        Self {
            pid,
            sock_path,
            ws_port,
            version: version.into(),
            started_at_epoch_secs: SystemTime::now()
                .duration_since(SystemTime::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0),
            host_managed: false,
            protocol_version: None,
            ipc_envelope: false,
            compact_vom: false,
            publish_baseline: false,
            publish_full_shown: false,
        }
    }

    pub fn with_host_managed(mut self, host_managed: bool) -> Self {
        self.host_managed = host_managed;
        self
    }

    pub fn with_protocol_version(mut self, protocol_version: impl Into<String>) -> Self {
        self.protocol_version = Some(protocol_version.into());
        self
    }

    pub fn with_ipc_envelope(mut self, ipc_envelope: bool) -> Self {
        self.ipc_envelope = ipc_envelope;
        self
    }
}

/// Atomically write `info` to `daemon.json`. Temp-file-and-rename keeps
/// the file visible to readers as a coherent unit. Mode is stamped to
/// 0600 on Unix.
pub fn write(info: &DaemonInfo) -> Result<()> {
    paths::ensure_bsk_home()?;
    let final_path = paths::info_path()?;
    write_to_path(info, &final_path)
}

/// Test-friendly variant exposed for integration tests; production code
/// should call [`write`].
pub fn write_to_path(info: &DaemonInfo, final_path: &Path) -> Result<()> {
    let dir = final_path
        .parent()
        .context("info path must have a parent directory")?;
    std::fs::create_dir_all(dir).with_context(|| format!("create {}", dir.display()))?;

    let mut tmp = final_path.to_path_buf();
    let file_name = format!(
        "{}.tmp.{}",
        final_path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("daemon.json"),
        std::process::id()
    );
    tmp.set_file_name(file_name);
    let payload = serde_json::to_vec_pretty(info).context("serialise daemon info")?;

    {
        let file =
            std::fs::File::create(&tmp).with_context(|| format!("create {}", tmp.display()))?;
        let mut file = std::io::BufWriter::new(file);
        use std::io::Write;
        file.write_all(&payload)
            .with_context(|| format!("write {}", tmp.display()))?;
        file.flush()
            .with_context(|| format!("flush {}", tmp.display()))?;
        file.get_ref()
            .sync_all()
            .with_context(|| format!("sync {}", tmp.display()))?;
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))
            .with_context(|| format!("chmod 0600 {}", tmp.display()))?;
    }

    std::fs::rename(&tmp, final_path)
        .with_context(|| format!("rename {} → {}", tmp.display(), final_path.display()))?;
    if let Ok(dir_file) = std::fs::File::open(dir) {
        let _ = dir_file.sync_all();
    }
    Ok(())
}

/// Read `daemon.json`. Returns `Ok(None)` if the file is missing so
/// callers can distinguish "no daemon running" from "I/O error".
pub fn read() -> Result<Option<DaemonInfo>> {
    let p = paths::info_path()?;
    read_from_path(&p).map_err(|err| {
        if err
            .downcast_ref::<std::io::Error>()
            .is_some_and(|io| io.kind() == std::io::ErrorKind::PermissionDenied)
        {
            err.context(paths::BSK_HOME_HINT)
        } else {
            err
        }
    })
}

pub fn read_from_path(path: &Path) -> Result<Option<DaemonInfo>> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let info: DaemonInfo = serde_json::from_slice(&bytes)
                .with_context(|| format!("parse {}", path.display()))?;
            Ok(Some(info))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(anyhow::Error::from(err).context(format!("read {}", path.display()))),
    }
}

/// Read `daemon.json` and only return it if the recorded pid is alive
/// in the caller's PID namespace. This legacy helper does not establish
/// daemon availability or identity; production discovery uses IPC probing.
pub fn read_valid() -> Result<Option<DaemonInfo>> {
    Ok(read()?.filter(|info| lockfile::pid_alive(info.pid)))
}

/// Delete the info file (used when the daemon shuts down cleanly).
pub fn remove() -> Result<()> {
    let p = paths::info_path()?;
    match std::fs::remove_file(&p) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(anyhow::Error::from(err).context(format!("remove {}", p.display()))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn round_trip_through_path() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("daemon.json");
        let info = DaemonInfo::now(
            std::process::id(),
            tmp.path().join("daemon.sock"),
            crate::daemon::DEFAULT_WS_PORT,
            "0.1.0-test",
        );
        write_to_path(&info, &path).unwrap();
        let parsed = read_from_path(&path).unwrap().unwrap();
        assert_eq!(parsed, info);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }

    #[test]
    fn read_from_path_returns_none_when_missing() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("missing.json");
        assert!(read_from_path(&path).unwrap().is_none());
    }

    #[test]
    fn atomic_rename_overwrites_existing() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("daemon.json");
        let a = DaemonInfo::now(1, tmp.path().join("a"), 1, "a");
        write_to_path(&a, &path).unwrap();
        let b = DaemonInfo::now(2, tmp.path().join("b"), 2, "b");
        write_to_path(&b, &path).unwrap();
        let parsed = read_from_path(&path).unwrap().unwrap();
        assert_eq!(parsed.pid, 2);
        assert_eq!(parsed.version, "b");
    }

    #[test]
    fn only_host_managed_daemons_record_their_owner() {
        let detached = DaemonInfo::now(1, "sock".into(), 1, "a");
        let json = serde_json::to_value(&detached).unwrap();
        assert!(json.get("host_managed").is_none(), "{json}");

        let host_managed = detached.clone().with_host_managed(true);
        let json = serde_json::to_value(&host_managed).unwrap();
        assert_eq!(json["host_managed"], true);
        assert_eq!(
            serde_json::from_value::<DaemonInfo>(json).unwrap(),
            host_managed
        );

        // Files written before the field existed describe detached daemons.
        let mut older = serde_json::to_value(&detached).unwrap();
        older.as_object_mut().unwrap().remove("host_managed");
        let parsed_older = serde_json::from_value::<DaemonInfo>(older).unwrap();
        assert!(!parsed_older.host_managed);
        assert!(!parsed_older.ipc_envelope);
        assert!(!parsed_older.compact_vom);

        // `ipc_envelope` is omitted when false and preserved when true.
        assert!(
            serde_json::to_value(&detached)
                .unwrap()
                .get("ipc_envelope")
                .is_none()
        );
        let with_env = detached
            .with_protocol_version("2.0")
            .with_ipc_envelope(true);
        let env_json = serde_json::to_value(&with_env).unwrap();
        assert_eq!(env_json["ipc_envelope"], true);
        assert_eq!(
            serde_json::from_value::<DaemonInfo>(env_json).unwrap(),
            with_env
        );
    }
}
