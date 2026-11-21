//! R-02: Pre-restart Firefox privacy & sanitize-on-shutdown inspection (7.2).

use std::collections::HashMap;
use std::path::Path;

use bsk_protocol::enhance::EnhancePrivacyWarning;

/// Outcome of scanning `prefs.js` + `user.js` before restarting Firefox.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PrivacyReport {
    /// Permanent private browsing (`browser.privatebrowsing.autostart = true`): hard reject.
    pub permanent_private_browsing: bool,
    /// Cookies/storage cleared on shutdown: restart will log the user out of all websites.
    pub clears_cookies_on_shutdown: bool,
    /// History/sessions cleared on shutdown: native session restore may miss tabs; manifest fallback needed.
    pub clears_sessions_on_shutdown: bool,
    /// Existing user-authored `user.js` (e.g. arkenfox) detected; block must be appended after backup.
    pub has_existing_user_js: bool,
    /// Structured warnings to surface in the consent dialog.
    pub warnings: Vec<EnhancePrivacyWarning>,
}

/// Parse simple boolean `user_pref("key", true/false);` entries from Firefox JS prefs files.
pub fn parse_bool_prefs(contents: &str) -> HashMap<String, bool> {
    let mut map = HashMap::new();
    for raw in contents.lines() {
        let line = raw.trim();
        let Some(rest) = line.strip_prefix("user_pref(") else {
            continue;
        };
        let Some(inner) = rest.strip_suffix(");") else {
            continue;
        };
        let Some((key_part, val_part)) = inner.split_once(',') else {
            continue;
        };
        let Ok(key) = serde_json::from_str::<String>(key_part.trim()) else {
            continue;
        };
        match val_part.trim() {
            "true" => {
                map.insert(key, true);
            }
            "false" => {
                map.insert(key, false);
            }
            _ => {}
        }
    }
    map
}

/// Inspect a Firefox profile's `prefs.js` and `user.js` (later entries override earlier ones).
pub fn inspect_profile_privacy(profile_dir: &Path, private_window_count: u32) -> PrivacyReport {
    let mut prefs = HashMap::new();
    if let Ok(content) = std::fs::read_to_string(profile_dir.join("prefs.js")) {
        prefs.extend(parse_bool_prefs(&content));
    }
    let user_js_path = profile_dir.join("user.js");
    let mut has_existing_user_js = false;
    if let Ok(content) = std::fs::read_to_string(&user_js_path) {
        if !content.trim().is_empty() {
            has_existing_user_js = true;
        }
        prefs.extend(parse_bool_prefs(&content));
    }

    let get = |k: &str| prefs.get(k).copied().unwrap_or(false);
    let permanent_private_browsing = get("browser.privatebrowsing.autostart");
    let sanitize = get("privacy.sanitize.sanitizeOnShutdown");

    let clears_cookies_on_shutdown = sanitize
        && (get("privacy.clearOnShutdown_v2.cookiesAndStorage")
            || get("privacy.clearOnShutdown.cookies")
            || get("privacy.clearOnShutdown.offlineApps"));

    let clears_sessions_on_shutdown = sanitize
        && (get("privacy.clearOnShutdown_v2.browsingHistoryAndDownloads")
            || get("privacy.clearOnShutdown_v2.historyFormDataAndDownloads")
            || get("privacy.clearOnShutdown.history")
            || get("privacy.clearOnShutdown.sessions"));

    let mut warnings = Vec::new();
    if clears_cookies_on_shutdown {
        warnings.push(EnhancePrivacyWarning {
            code: "cookies_cleared_on_shutdown".into(),
            message: "Firefox is configured to clear cookies and site data on exit. Restarting will sign you out of websites.".into(),
            severity: "high".into(),
        });
    }
    if clears_sessions_on_shutdown {
        warnings.push(EnhancePrivacyWarning {
            code: "sessions_cleared_on_shutdown".into(),
            message: "Firefox clears browsing history/sessions on exit. BrowserSkill will reopen your open tab URLs from a temporary manifest, but form inputs and tab history will not be preserved.".into(),
            severity: "medium".into(),
        });
    }
    if private_window_count > 0 {
        warnings.push(EnhancePrivacyWarning {
            code: "private_windows_open".into(),
            message: format!(
                "{private_window_count} Private Browsing window(s) are currently open and will NOT be restored after restart."
            ),
            severity: "high".into(),
        });
    }
    if has_existing_user_js {
        warnings.push(EnhancePrivacyWarning {
            code: "existing_user_js".into(),
            message: "Existing user.js detected; BrowserSkill will back it up before appending temporary restart preferences.".into(),
            severity: "info".into(),
        });
    }

    PrivacyReport {
        permanent_private_browsing,
        clears_cookies_on_shutdown,
        clears_sessions_on_shutdown,
        has_existing_user_js,
        warnings,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn detects_permanent_private_browsing_and_cookie_sanitization() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(
            tmp.path().join("prefs.js"),
            r#"
user_pref("privacy.sanitize.sanitizeOnShutdown", true);
user_pref("privacy.clearOnShutdown_v2.cookiesAndStorage", true);
user_pref("privacy.clearOnShutdown_v2.browsingHistoryAndDownloads", true);
"#,
        )
        .unwrap();
        std::fs::write(
            tmp.path().join("user.js"),
            r#"user_pref("browser.privatebrowsing.autostart", true);"#,
        )
        .unwrap();

        let report = inspect_profile_privacy(tmp.path(), 2);
        assert!(report.permanent_private_browsing);
        assert!(report.clears_cookies_on_shutdown);
        assert!(report.clears_sessions_on_shutdown);
        assert!(report.has_existing_user_js);
        assert_eq!(report.warnings.len(), 4);
    }

    #[test]
    fn clean_profile_produces_no_warnings() {
        let tmp = TempDir::new().unwrap();
        std::fs::write(
            tmp.path().join("prefs.js"),
            r#"user_pref("privacy.sanitize.sanitizeOnShutdown", false);"#,
        )
        .unwrap();
        let report = inspect_profile_privacy(tmp.path(), 0);
        assert!(!report.permanent_private_browsing);
        assert!(!report.clears_cookies_on_shutdown);
        assert!(report.warnings.is_empty());
    }
}
