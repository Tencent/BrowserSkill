//! R-03: Idempotent `user.js` marker-block management with backup & cleanup.
//!
//! Per V2 validation:
//! - `browser.sessionstore.resume_session_once = true` ensures all windows/tabs/groups
//!   restore across the restart, and is removed right after restart succeeds.
//! - `remote.prefs.recommended = false` prevents RemoteAgent from modifying ~111
//!   Firefox security/update/popup preferences, and stays active for the duration
//!   of enhanced mode until `restore_normal` or rollback removes the entire block.

use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow};

const BLOCK_START: &str = "// >>> BROWSERSKILL ENHANCED MODE START (auto-managed; do not edit)";
const BLOCK_END: &str = "// <<< BROWSERSKILL ENHANCED MODE END";

const MANAGED_PREF_KEYS: &[&str] = &[
    "remote.prefs.recommended",
    "dom.successive_dialog_time_limit",
    "dom.require_user_interaction_for_beforeunload",
];

pub fn backup_path(profile_dir: &Path) -> PathBuf {
    profile_dir.join("user.js.bsk.bak")
}

fn prefs_backup_path(profile_dir: &Path) -> PathBuf {
    profile_dir.join("prefs.bsk.orig.json")
}

fn atomic_write_file(path: &Path, data: &[u8]) -> Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| anyhow!("path has no parent directory: {}", path.display()))?;
    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let tmp = parent.join(format!(".{file_name}.bsk.tmp.{}", std::process::id()));
    std::fs::write(&tmp, data).with_context(|| format!("write temp {}", tmp.display()))?;
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("commit {}", path.display()));
    }
    Ok(())
}

fn read_existing_user_js(path: &Path) -> Result<Option<String>> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(anyhow!(
                "refusing to modify symlinked user.js at {} to avoid altering linked dotfiles",
                path.display()
            ));
        }
        Ok(_) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(err).with_context(|| format!("stat {}", path.display())),
    }
    match std::fs::read_to_string(path) {
        Ok(content) => Ok(Some(content)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err).with_context(|| {
            format!(
                "read {} (refusing to overwrite non-UTF-8 or unreadable user.js)",
                path.display()
            )
        }),
    }
}

fn pref_line_key(line: &str) -> Option<&str> {
    let rest = line.trim().strip_prefix("user_pref(\"")?;
    let end = rest.find('"')?;
    Some(&rest[..end])
}

/// Snapshot pre-existing values of BrowserSkill-managed prefs in `prefs.js` once,
/// so `restore_injected_prefs_in_prefs_js` can revert Firefox's persisted copies
/// when returning to normal mode.
fn snapshot_original_prefs_if_needed(profile_dir: &Path) {
    let snap_path = prefs_backup_path(profile_dir);
    if snap_path.exists() {
        return;
    }
    let prefs_path = profile_dir.join("prefs.js");
    let Ok(contents) = std::fs::read_to_string(&prefs_path) else {
        return;
    };
    let mut originals: BTreeMap<String, Option<String>> = MANAGED_PREF_KEYS
        .iter()
        .map(|k| ((*k).to_string(), None))
        .collect();
    for line in contents.lines() {
        if let Some(key) = pref_line_key(line)
            && originals.contains_key(key)
        {
            originals.insert(key.to_string(), Some(line.to_string()));
        }
    }
    if let Ok(bytes) = serde_json::to_vec_pretty(&originals) {
        let _ = atomic_write_file(&snap_path, &bytes);
    }
}

/// Revert any BrowserSkill-injected prefs copied by Firefox from `user.js` into `prefs.js`.
/// Call while Firefox is stopped (e.g. during `restore-normal` or rollback) so security
/// prefs like `dom.successive_dialog_time_limit` and `dom.require_user_interaction_for_beforeunload`
/// are never left permanently weakened.
pub fn restore_injected_prefs_in_prefs_js(profile_dir: &Path) -> Result<()> {
    let snap_path = prefs_backup_path(profile_dir);
    let originals: BTreeMap<String, Option<String>> = match std::fs::read_to_string(&snap_path) {
        Ok(raw) => serde_json::from_str(&raw).unwrap_or_default(),
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(err).with_context(|| format!("read {}", snap_path.display())),
    };
    let prefs_path = profile_dir.join("prefs.js");
    if let Ok(contents) = std::fs::read_to_string(&prefs_path) {
        let mut out = Vec::new();
        for line in contents.lines() {
            if let Some(key) = pref_line_key(line)
                && MANAGED_PREF_KEYS.contains(&key)
            {
                continue;
            }
            out.push(line.to_string());
        }
        for key in MANAGED_PREF_KEYS {
            if let Some(Some(orig_line)) = originals.get(*key) {
                out.push(orig_line.clone());
            }
        }
        let mut rebuilt = out.join("\n");
        if !rebuilt.is_empty() {
            rebuilt.push('\n');
        }
        atomic_write_file(&prefs_path, rebuilt.as_bytes())?;
    }
    let _ = std::fs::remove_file(&snap_path);
    Ok(())
}

/// Strip any previously written BrowserSkill marker block from `contents`.
pub fn strip_marker_block(contents: &str) -> String {
    let mut out = Vec::new();
    let mut inside = false;
    for line in contents.lines() {
        if line.trim() == BLOCK_START {
            inside = true;
            continue;
        }
        if inside {
            if line.trim() == BLOCK_END {
                inside = false;
            }
            continue;
        }
        out.push(line);
    }
    let joined = out.join("\n");
    if joined.trim().is_empty() {
        String::new()
    } else {
        format!("{}\n", joined.trim_end())
    }
}

fn write_managed_block(profile_dir: &Path, lines: &[&str]) -> Result<()> {
    let path = profile_dir.join("user.js");
    let existing = read_existing_user_js(&path)?;
    let base = existing
        .as_deref()
        .map(strip_marker_block)
        .unwrap_or_default();
    if let Some(raw) = existing.as_deref()
        && !base.is_empty()
        && !backup_path(profile_dir).exists()
    {
        // Preserve original user-authored content verbatim in backup (without any marker block).
        let backup_content = if raw.contains(BLOCK_START) {
            &base
        } else {
            raw
        };
        atomic_write_file(&backup_path(profile_dir), backup_content.as_bytes())
            .with_context(|| format!("backup {}", path.display()))?;
    }

    let mut block_lines = Vec::with_capacity(lines.len() + 2);
    block_lines.push(BLOCK_START);
    block_lines.extend_from_slice(lines);
    block_lines.push(BLOCK_END);
    let block = block_lines.join("\n");

    let final_contents = if base.is_empty() {
        format!("{block}\n")
    } else {
        format!("{base}\n{block}\n")
    };
    atomic_write_file(&path, final_contents.as_bytes())
        .with_context(|| format!("write {}", path.display()))
}

/// Prepare `user.js` before restarting into enhanced mode.
/// Creates a backup of any pre-existing user-authored `user.js` once, records
/// pre-existing managed prefs from `prefs.js`, and appends the enhanced-mode block
/// at the end so it overrides any earlier settings (e.g. arkenfox).
pub fn write_prepare_block(profile_dir: &Path, include_resume_once: bool) -> Result<()> {
    snapshot_original_prefs_if_needed(profile_dir);
    let mut lines = Vec::new();
    if include_resume_once {
        lines.push("user_pref(\"browser.sessionstore.resume_session_once\", true);");
    }
    lines.push("user_pref(\"remote.prefs.recommended\", false);");
    // Prevent Firefox from turning rapid successive dialogs (within 3s) into
    // `alertCheck`/`confirmCheck`/`promptCheck`, which Firefox WebDriver BiDi
    // rejects as unsupported and therefore never emits `userPromptOpened` for.
    lines.push("user_pref(\"dom.successive_dialog_time_limit\", 0);");
    // Allow `beforeunload` prompts to fire during programmatic/synthetic sessions
    // without requiring a prior trusted OS user gesture, matching Chromium CDP.
    lines.push("user_pref(\"dom.require_user_interaction_for_beforeunload\", false);");
    write_managed_block(profile_dir, &lines)
}

/// Write ONLY `browser.sessionstore.resume_session_once = true` for normal-mode
/// relaunches (`restore-normal` or crash rollback), without re-applying enhanced
/// mode overrides.
pub fn write_resume_once_only(profile_dir: &Path) -> Result<()> {
    write_managed_block(
        profile_dir,
        &["user_pref(\"browser.sessionstore.resume_session_once\", true);"],
    )
}

/// After enhanced-mode restart succeeds, drop `resume_session_once` while
/// keeping `remote.prefs.recommended = false` until normal mode is restored (R-03).
pub fn drop_resume_once_keep_recommended(profile_dir: &Path) -> Result<()> {
    write_prepare_block(profile_dir, false)
}

/// Remove the entire BrowserSkill marker block (rollback or restore-normal).
/// Restores the original user-authored backup verbatim when present, or deletes
/// `user.js` cleanly if no user-authored content remains.
pub fn remove_marker_block(profile_dir: &Path) -> Result<()> {
    let path = profile_dir.join("user.js");
    let bak = backup_path(profile_dir);
    if bak.exists() {
        let orig = std::fs::read(&bak).with_context(|| format!("read backup {}", bak.display()))?;
        atomic_write_file(&path, &orig).with_context(|| format!("restore {}", path.display()))?;
        let _ = std::fs::remove_file(&bak);
        return Ok(());
    }
    let Some(existing) = read_existing_user_js(&path)? else {
        let _ = std::fs::remove_file(&bak);
        return Ok(());
    };
    let cleaned = strip_marker_block(&existing);
    if cleaned.is_empty() {
        let _ = std::fs::remove_file(&path);
    } else {
        atomic_write_file(&path, cleaned.as_bytes())
            .with_context(|| format!("clean {}", path.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn marker_block_is_idempotent_preserves_user_content_and_cleans_up() {
        let tmp = TempDir::new().unwrap();
        let user_js = tmp.path().join("user.js");
        let original = "// arkenfox\nuser_pref(\"privacy.resistFingerprinting\", false);\n";
        std::fs::write(&user_js, original).unwrap();

        write_prepare_block(tmp.path(), true).unwrap();
        write_prepare_block(tmp.path(), true).unwrap();
        let text = std::fs::read_to_string(&user_js).unwrap();
        assert_eq!(text.matches(BLOCK_START).count(), 1);
        assert!(text.contains("browser.sessionstore.resume_session_once"));
        assert!(text.contains("remote.prefs.recommended"));
        assert!(text.contains("dom.require_user_interaction_for_beforeunload"));
        assert!(text.contains("arkenfox"));
        assert!(backup_path(tmp.path()).exists());

        drop_resume_once_keep_recommended(tmp.path()).unwrap();
        let text2 = std::fs::read_to_string(&user_js).unwrap();
        assert!(!text2.contains("browser.sessionstore.resume_session_once"));
        assert!(text2.contains("remote.prefs.recommended"));

        remove_marker_block(tmp.path()).unwrap();
        let restored = std::fs::read_to_string(&user_js).unwrap();
        assert_eq!(restored, original);
        assert!(!backup_path(tmp.path()).exists());
    }

    #[test]
    fn removes_file_entirely_when_no_user_authored_content() {
        let tmp = TempDir::new().unwrap();
        write_prepare_block(tmp.path(), true).unwrap();
        assert!(tmp.path().join("user.js").exists());
        remove_marker_block(tmp.path()).unwrap();
        assert!(!tmp.path().join("user.js").exists());
    }
}
