//! Firefox enhanced-mode & WebDriver BiDi wire payloads (v0.5 / protocol 2.1).

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::error::RpcError;
use crate::system::BrowserEngine;

/// Lifecycle state of the per-browser Firefox enhanced-mode state machine.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EnhanceState {
    #[default]
    Unavailable,
    AwaitingConsent,
    Preflight,
    Preparing,
    Quitting,
    Relaunching,
    Connecting,
    Recovering,
    Enhanced,
    Degraded,
    UnexpectedEnhanced,
}

impl EnhanceState {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unavailable => "unavailable",
            Self::AwaitingConsent => "awaiting_consent",
            Self::Preflight => "preflight",
            Self::Preparing => "preparing",
            Self::Quitting => "quitting",
            Self::Relaunching => "relaunching",
            Self::Connecting => "connecting",
            Self::Recovering => "recovering",
            Self::Enhanced => "enhanced",
            Self::Degraded => "degraded",
            Self::UnexpectedEnhanced => "unexpected_enhanced",
        }
    }

    pub const fn is_in_progress(self) -> bool {
        matches!(
            self,
            Self::AwaitingConsent
                | Self::Preflight
                | Self::Preparing
                | Self::Quitting
                | Self::Relaunching
                | Self::Connecting
                | Self::Recovering
        )
    }
}

/// Kind of user-facing consent dialog requested by the daemon.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EnhanceConsentAction {
    Enhance,
    RestoreNormal,
    DegradedRecovery,
    UnexpectedEnhanced,
}

/// Summary of an active BrowserSkill session affected by a Firefox restart.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhanceAffectedSession {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// Privacy / profile warning surfaced in the consent window before restarting Firefox.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhancePrivacyWarning {
    pub code: String,
    pub message: String,
    #[serde(default)]
    pub severity: String,
}

// ---------------------------------------------------------------------------
// CLI / Agent <-> Daemon RPCs (`browser.enhance*`, `browser.restore_normal`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct BrowserEnhanceParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_instance_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capability: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BrowserEnhanceResult {
    pub enhance_id: String,
    pub browser_instance_id: String,
    pub state: EnhanceState,
    pub already_enhanced: bool,
    #[serde(default)]
    pub affected_sessions: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct BrowserEnhanceAwaitParams {
    pub enhance_id: String,
    /// Maximum wait duration in milliseconds (capped at 180000 ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schemars(range(min = 1, max = 180000))]
    pub timeout_ms: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BrowserEnhanceAwaitResult {
    pub enhance_id: String,
    pub browser_instance_id: String,
    pub state: EnhanceState,
    pub enhanced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bidi_port: Option<u16>,
    #[serde(default)]
    pub affected_sessions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct BrowserEnhanceStatusParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_instance_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BrowserEnhanceStatusResult {
    pub browser_instance_id: String,
    pub engine: BrowserEngine,
    pub state: EnhanceState,
    pub enhanced: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bidi_port: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enhanced_since_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub enhance_id: Option<String>,
    #[serde(default)]
    pub affected_sessions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub degraded_reason: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct BrowserRestoreNormalParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub browser_instance_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BrowserRestoreNormalResult {
    pub enhance_id: String,
    pub browser_instance_id: String,
    pub state: EnhanceState,
    pub restored: bool,
}

// ---------------------------------------------------------------------------
// Extension <-> Daemon BiDi bridge (`bidi.send` / `bidi.event`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct BidiSendParams {
    pub session_id: String,
    pub tab_id: i64,
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BidiSendResult {
    pub result: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct BidiEventPayload {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
    pub method: String,
    #[serde(default)]
    pub params: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct BrowserEnhanceProgressEvent {
    pub enhance_id: String,
    pub browser_instance_id: String,
    pub state: EnhanceState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

// ---------------------------------------------------------------------------
// Daemon -> Extension restart coordination (consent, prepare, recover)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhanceTabRecord {
    pub tab_id: i64,
    pub window_id: i64,
    pub url: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group_id: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub controlled: bool,
    #[serde(default)]
    pub borrowed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin_window_id: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhanceWindowRecord {
    pub window_id: i64,
    #[serde(default)]
    pub incognito: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default)]
    pub focused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub width: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub height: Option<i64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhanceTabManifest {
    #[serde(default)]
    pub windows: Vec<EnhanceWindowRecord>,
    #[serde(default)]
    pub tabs: Vec<EnhanceTabRecord>,
    #[serde(default)]
    pub private_window_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct EnhanceConsentRequestParams {
    pub enhance_id: String,
    pub action: EnhanceConsentAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capability: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default)]
    pub affected_sessions: Vec<EnhanceAffectedSession>,
    #[serde(default)]
    pub privacy_warnings: Vec<EnhancePrivacyWarning>,
    pub timeout_ms: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhanceConsentResult {
    pub approved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub choice: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct EnhancePrepareParams {
    pub enhance_id: String,
    #[serde(default)]
    pub session_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhancePrepareResult {
    pub manifest: EnhanceTabManifest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhanceTabIdMapping {
    pub old_tab_id: i64,
    pub new_tab_id: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhanceRecoveredSession {
    pub session_id: String,
    pub agent_window_id: i64,
    #[serde(default)]
    pub tab_mappings: Vec<EnhanceTabIdMapping>,
    #[serde(default)]
    pub reopened_urls: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct EnhanceRecoverParams {
    pub enhance_id: String,
    pub manifest: EnhanceTabManifest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhanceRecoverResult {
    #[serde(default)]
    pub recovered_sessions: Vec<EnhanceRecoveredSession>,
    #[serde(default)]
    pub tab_mappings: Vec<EnhanceTabIdMapping>,
    #[serde(default)]
    pub reopened_tab_count: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum EnhanceProbeWindowAction {
    Open,
    Close,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct EnhanceProbeWindowParams {
    pub session_id: String,
    pub action: EnhanceProbeWindowAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct EnhanceProbeWindowResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tab_id: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enhance_state_serialises_snake_case() {
        assert_eq!(
            serde_json::to_value(EnhanceState::AwaitingConsent).unwrap(),
            serde_json::json!("awaiting_consent")
        );
        assert_eq!(
            serde_json::to_value(EnhanceState::UnexpectedEnhanced).unwrap(),
            serde_json::json!("unexpected_enhanced")
        );
    }

    #[test]
    fn bidi_send_round_trips_object_params() {
        let mut params = serde_json::Map::new();
        params.insert("context".into(), serde_json::json!("ctx-1"));
        let req = BidiSendParams {
            session_id: "sess-1".into(),
            tab_id: 7,
            method: "input.performActions".into(),
            params,
        };
        let wire = serde_json::to_value(&req).unwrap();
        let back: BidiSendParams = serde_json::from_value(wire).unwrap();
        assert_eq!(back, req);
    }
}
