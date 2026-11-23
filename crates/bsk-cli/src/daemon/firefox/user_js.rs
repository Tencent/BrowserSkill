//! R-03: Idempotent `user.js` marker-block management with backup & cleanup.
//!
//! Per V2 validation:
//! - `browser.sessionstore.resume_session_once = true` ensures all windows/tabs/groups
//!   restore across the restart, and is removed right after restart succeeds.
//! - `remote.prefs.recommended = false` prevents RemoteAgent from modifying ~111
//!   Firefox security/update/popup preferences, and stays active for the duration
//!   of enhanced mode until `restore_normal` or rollback removes the entire block.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

const BLOCK_START: &str = "// >>> BROWSERSKILL ENHANCED MODE START (auto-managed; do not edit)";
const BLOCK_END: &str = "// <<< BROWSERSKILL ENHANCED MODE END";

pub fn backup_path(profile_dir: &Path) -> PathBuf {
    profile_dir.join("user.js.bsk.bak")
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

/// Prepare `user.js` before restarting into enhanced mode.
/// Creates a backup of any pre-existing user-authored `user.js` once, and appends
/// both `resume_session_once` and `remote.prefs.recommended = false` at the end
/// so they override any earlier settings (e.g. arkenfox).
pub fn write_prepare_block(profile_dir: &Path, include_resume_once: bool) -> Result<()> {
    let path = profile_dir.join("user.js");
    let existing = std::fs::read_to_string(&path).unwrap_or_default();
    let base = strip_marker_block(&existing);
    if !base.is_empty() && !backup_path(profile_dir).exists() {
        std::fs::write(backup_path(profile_dir), &base)
            .with_context(|| format!("backup {}", path.display()))?;
    }

    let mut block_lines = vec![BLOCK_START];
    if include_resume_once {
        block_lines.push("user_pref(\"browser.sessionstore.resume_session_once\", true);");
    }
    block_lines.push("user_pref(\"remote.prefs.recommended\", false);");
    // Prevent Firefox from turning rapid successive dialogs (within 3s) into
    // `alertCheck`/`confirmCheck`/`promptCheck`, which Firefox WebDriver BiDi
    // rejects as unsupported and therefore never emits `userPromptOpened` for.
    block_lines.push("user_pref(\"dom.successive_dialog_time_limit\", 0);");
    // Allow `beforeunload` prompts to fire during programmatic/synthetic sessions
    // without requiring a prior trusted OS user gesture, matching Chromium CDP.
    block_lines.push("user_pref(\"dom.require_user_interaction_for_beforeunload\", false);");
    block_lines.push(BLOCK_END);
    let block = block_lines.join("\n");

    let final_contents = if base.is_empty() {
        format!("{block}\n")
    } else {
        format!("{base}\n{block}\n")
    };
    std::fs::write(&path, final_contents)
        .with_context(|| format!("write {}", path.display()))
}

/// After enhanced-mode restart succeeds, drop `resume_session_once` while
/// keeping `remote.prefs.recommended = false` until normal mode is restored (R-03).
pub fn drop_resume_once_keep_recommended(profile_dir: &Path) -> Result<()> {
    write_prepare_block(profile_dir, false)
}

/// Remove the entire BrowserSkill marker block (rollback or restore-normal).
/// Deletes `user.js` cleanly if no user-authored content remains.
pub fn remove_marker_block(profile_dir: &Path) -> Result<()> {
    let path = profile_dir.join("user.js");
    let Ok(existing) = std::fs::read_to_string(&path) else {
        return Ok(());
    };
    let cleaned = strip_marker_block(&existing);
    if cleaned.is_empty() {
        let _ = std::fs::remove_file(&path);
    } else {
        std::fs::write(&path, cleaned).with_context(|| format!("clean {}", path.display()))?;
    }
    let _ = std::fs::remove_file(backup_path(profile_dir));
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
