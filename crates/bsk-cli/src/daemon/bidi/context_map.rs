//! R-07: `tab_id <-> browsingContext` mapping with URL/window matching and
//! activation-probe disambiguation (7.7 / V9).

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{Value, json};

use super::client::{BidiClient, BidiCommandError};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BidiContextInfo {
    pub context: String,
    pub url: String,
    pub client_window: Option<String>,
}

/// Cached bidirectional mapping between extension `tab_id` and BiDi `browsingContext` id.
#[derive(Debug, Default)]
pub struct ContextMap {
    inner: Mutex<ContextMapInner>,
}

#[derive(Debug, Default)]
struct ContextMapInner {
    tab_to_context: HashMap<i64, String>,
    context_to_tab: HashMap<String, i64>,
}

impl ContextMap {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn bind(&self, tab_id: i64, context: String) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(old_ctx) = g.tab_to_context.insert(tab_id, context.clone()) {
            g.context_to_tab.remove(&old_ctx);
        }
        if let Some(old_tab) = g.context_to_tab.insert(context, tab_id)
            && old_tab != tab_id
        {
            g.tab_to_context.remove(&old_tab);
        }
    }

    pub fn context_for_tab(&self, tab_id: i64) -> Option<String> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .tab_to_context
            .get(&tab_id)
            .cloned()
    }

    pub fn tab_for_context(&self, context: &str) -> Option<i64> {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .context_to_tab
            .get(context)
            .copied()
    }

    pub fn invalidate_tab(&self, tab_id: i64) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ctx) = g.tab_to_context.remove(&tab_id) {
            g.context_to_tab.remove(&ctx);
        }
    }

    pub fn invalidate_context(&self, context: &str) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tab_id) = g.context_to_tab.remove(context) {
            g.tab_to_context.remove(&tab_id);
        }
    }

    pub fn clear(&self) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.tab_to_context.clear();
        g.context_to_tab.clear();
    }

    /// Query top-level contexts from Firefox via `browsingContext.getTree({ maxDepth: 0 })`.
    pub async fn list_top_level_contexts(
        client: &BidiClient,
    ) -> Result<Vec<BidiContextInfo>, BidiCommandError> {
        let result = client
            .send_command(
                "browsingContext.getTree",
                json!({ "maxDepth": 0 }),
                Duration::from_secs(5),
            )
            .await?;
        let contexts = result
            .get("contexts")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let mut out = Vec::with_capacity(contexts.len());
        for entry in contexts {
            let Some(context) = entry.get("context").and_then(Value::as_str) else {
                continue;
            };
            let url = entry
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let client_window = entry
                .get("clientWindow")
                .and_then(Value::as_str)
                .map(ToString::to_string);
            out.push(BidiContextInfo {
                context: context.to_string(),
                url,
                client_window,
            });
        }
        Ok(out)
    }

    /// Best-effort URL-based resolution when a tab is not yet cached.
    /// When a unique URL match exists, binds and returns it; when multiple tabs
    /// share the same URL, callers can disambiguate using `activate_probe`.
    pub async fn resolve_by_url_or_single(
        &self,
        client: &BidiClient,
        tab_id: i64,
        expected_url: Option<&str>,
    ) -> Result<Option<String>, BidiCommandError> {
        if let Some(cached) = self.context_for_tab(tab_id) {
            return Ok(Some(cached));
        }
        let contexts = Self::list_top_level_contexts(client).await?;
        if let Some(url) = expected_url {
            let matches: Vec<&BidiContextInfo> = contexts
                .iter()
                .filter(|c| c.url == url)
                .collect();
            if matches.len() == 1 {
                let ctx = matches[0].context.clone();
                self.bind(tab_id, ctx.clone());
                return Ok(Some(ctx));
            }
        }
        if contexts.len() == 1 {
            let ctx = contexts[0].context.clone();
            self.bind(tab_id, ctx.clone());
            return Ok(Some(ctx));
        }
        Ok(None)
    }

    /// Activation probe (7.7 / V9): activate a candidate BiDi context inside the
    /// Agent Window so the extension observes `tabs.onActivated` and confirms ownership.
    pub async fn activate_context(
        client: &BidiClient,
        context: &str,
    ) -> Result<(), BidiCommandError> {
        client
            .send_command(
                "browsingContext.activate",
                json!({ "context": context }),
                Duration::from_secs(3),
            )
            .await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn context_map_maintains_bijection_and_invalidation() {
        let map = ContextMap::new();
        map.bind(10, "ctx-a".into());
        map.bind(20, "ctx-b".into());
        assert_eq!(map.context_for_tab(10).as_deref(), Some("ctx-a"));
        assert_eq!(map.tab_for_context("ctx-b"), Some(20));

        // Re-binding replaces previous mapping cleanly.
        map.bind(10, "ctx-b".into());
        assert_eq!(map.context_for_tab(10).as_deref(), Some("ctx-b"));
        assert_eq!(map.tab_for_context("ctx-a"), None);
        assert_eq!(map.context_for_tab(20), None);

        map.invalidate_context("ctx-b");
        assert_eq!(map.context_for_tab(10), None);
    }
}
