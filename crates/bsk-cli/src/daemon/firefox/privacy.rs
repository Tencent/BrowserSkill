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

fn strip_line_comments(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0;
    let mut in_double = false;
    let mut in_single = false;
    while i < chars.len() {
        let c = chars[i];
        if (in_double || in_single) && c == '\\' && i + 1 < chars.len() {
            out.push(c);
            out.push(chars[i + 1]);
            i += 2;
            continue;
        }
        if c == '"' && !in_single {
            in_double = !in_double;
            out.push(c);
            i += 1;
            continue;
        }
        if c == '\'' && !in_double {
            in_single = !in_single;
            out.push(c);
            i += 1;
            continue;
        }
        if !in_double && !in_single && c == '/' && i + 1 < chars.len() {
            if chars[i + 1] == '/' {
                break;
            }
            if chars[i + 1] == '*' {
                i += 2;
                while i + 1 < chars.len() && !(chars[i] == '*' && chars[i + 1] == '/') {
                    i += 1;
                }
                i = (i + 2).min(chars.len());
                continue;
            }
        }
        out.push(c);
        i += 1;
    }
    out
}

fn parse_pref_entries(contents: &str) -> (HashMap<String, bool>, HashMap<String, i64>) {
    let mut bools = HashMap::new();
    let mut ints = HashMap::new();
    for raw in contents.lines() {
        let cleaned = strip_line_comments(raw);
        let line = cleaned.trim();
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
        let val = val_part.trim();
        match val {
            "true" => {
                bools.insert(key, true);
            }
            "false" => {
                bools.insert(key, false);
            }
            _ => {
                if let Ok(num) = val.parse::<i64>() {
                    ints.insert(key, num);
                }
            }
        }
    }
    (bools, ints)
}

/// Parse simple boolean `user_pref("key", true/false);` entries from Firefox JS prefs files.
pub fn parse_bool_prefs(contents: &str) -> HashMap<String, bool> {
    parse_pref_entries(contents).0
}

/// Inspect a Firefox profile's `prefs.js` and `user.js` (later entries override earlier ones).
pub fn inspect_profile_privacy(profile_dir: &Path, private_window_count: u32) -> PrivacyReport {
    let mut prefs = HashMap::new();
    let mut int_prefs = HashMap::new();
    if let Ok(content) = std::fs::read_to_string(profile_dir.join("prefs.js")) {
        let (b, i) = parse_pref_entries(&content);
        prefs.extend(b);
        int_prefs.extend(i);
    }
    let user_js_path = profile_dir.join("user.js");
    let mut has_existing_user_js = false;
    if let Ok(content) = std::fs::read_to_string(&user_js_path) {
        if !content.trim().is_empty() {
            has_existing_user_js = true;
        }
        let (b, i) = parse_pref_entries(&content);
        prefs.extend(b);
        int_prefs.extend(i);
    }

    let get = |k: &str| prefs.get(k).copied().unwrap_or(false);
    let get_default_true = |k: &str| prefs.get(k).copied().unwrap_or(true);
    let permanent_private_browsing = get("browser.privatebrowsing.autostart");
    let sanitize = get("privacy.sanitize.sanitizeOnShutdown");

    let cookie_lifetime_session_only =
        int_prefs.get("network.cookie.lifetimePolicy").copied() == Some(2);
    let clears_cookies_on_shutdown = cookie_lifetime_session_only
        || (sanitize
            && (get("privacy.clearOnShutdown_v2.cookiesAndStorage")
                || get("privacy.clearOnShutdown.cookies")
                || get("privacy.clearOnShutdown.offlineApps")));

    // In Firefox 128+, `privacy.clearOnShutdown_v2.historyFormDataAndDownloads` defaults to `true`
    // and is omitted from `prefs.js` unless explicitly unchecked by the user.
    let clears_sessions_on_shutdown = sanitize
        && (get_default_true("privacy.clearOnShutdown_v2.historyFormDataAndDownloads")
            || get("privacy.clearOnShutdown_v2.browsingHistoryAndDownloads")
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
