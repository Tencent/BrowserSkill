//! Persistent Firefox restart journal (`firefox-restart.json`, Section 5).
//!
//! Written at every phase transition so that if the daemon crashes mid-restart,
//! the next daemon startup can cleanly remove any leftover `user.js` marker block
//! or roll back/relaunch Firefox.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use bsk_protocol::enhance::{EnhanceState, EnhanceTabManifest};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FirefoxRestartJournal {
    pub enhance_id: String,
    pub browser_instance_id: String,
    pub state: EnhanceState,
    pub target_enhanced: bool,
    pub profile_dir: PathBuf,
    pub executable: PathBuf,
    pub original_args: Vec<String>,
    pub updated_at_ms: i64,
    #[serde(default)]
    pub manifest: Option<EnhanceTabManifest>,
}

pub fn save_journal(path: &Path, journal: &FirefoxRestartJournal) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("create parent dir for {}", path.display()))?;
    }
    let tmp = path.with_extension("json.tmp");
    let data = serde_json::to_vec_pretty(journal).context("serialize FirefoxRestartJournal")?;
    std::fs::write(&tmp, data).with_context(|| format!("write {}", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("commit {}", path.display()))?;
    Ok(())
}

pub fn load_journal(path: &Path) -> Option<FirefoxRestartJournal> {
    let raw = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn clear_journal(path: &Path) {
    let _ = std::fs::remove_file(path);
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn journal_round_trips_and_clears() {
        let tmp = TempDir::new().unwrap();
        let path = tmp.path().join("firefox-restart.json");
        let entry = FirefoxRestartJournal {
            enhance_id: "enh-1".into(),
            browser_instance_id: "ff-1".into(),
            state: EnhanceState::Preparing,
            target_enhanced: true,
            profile_dir: PathBuf::from("/tmp/prof"),
            executable: PathBuf::from("/Applications/Firefox.app/Contents/MacOS/firefox"),
            original_args: vec!["-P".into(), "default".into()],
            updated_at_ms: 1_700_000_000_000,
            manifest: Some(EnhanceTabManifest::default()),
        };
        save_journal(&path, &entry).unwrap();
        assert_eq!(load_journal(&path), Some(entry));
        clear_journal(&path);
        assert!(load_journal(&path).is_none());
    }
}
