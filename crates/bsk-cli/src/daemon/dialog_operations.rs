//! Keep an already-dispatched tool alive when a sequential agent must answer a modal.
//! Only dialog-suspended results are retained. Await never replays a browser action.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bsk_protocol::tools::{OperationAwaitResult, PendingJavaScriptDialog};
use bsk_protocol::{DialogChangedEvent, ErrorCode, Method, ResponseBody, RpcError};
use serde_json::json;
use tokio::sync::watch;

use crate::ipc_client::ScopeResultMeta;

const MAX_OPERATIONS: usize = 64;
const RESULT_TTL: Duration = Duration::from_secs(300);
const MAX_RESULT_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Clone)]
enum Progress {
    Running,
    Dialog(PendingJavaScriptDialog),
    Complete(ResponseBody, Instant),
}

#[derive(Debug)]
pub struct DialogOperation {
    pub id: String,
    pub session_id: String,
    pub cli_rpc_id: String,
    method: Method,
    retained: AtomicBool,
    scope_meta: Mutex<Option<ScopeResultMeta>>,
    progress: watch::Sender<Progress>,
}

impl DialogOperation {
    pub fn set_scope_meta(&self, meta: Option<ScopeResultMeta>) {
        *self
            .scope_meta
            .lock()
            .expect("dialog operation scope_meta poisoned") = meta;
    }

    pub fn scope_meta(&self) -> Option<ScopeResultMeta> {
        self.scope_meta
            .lock()
            .expect("dialog operation scope_meta poisoned")
            .clone()
    }

    pub fn finish(&self, body: ResponseBody) {
        let body = if self.retained.load(Ordering::Acquire) {
            bound_result(body)
        } else {
            body
        };
        self.progress
            .send_replace(Progress::Complete(body, Instant::now()));
    }

    fn pending(&self, dialog: PendingJavaScriptDialog) -> ResponseBody {
        ResponseBody::Err(RpcError {
            code: ErrorCode::DialogPending,
            message: "Original operation is suspended for a dialog decision; do not repeat it"
                .into(),
            data: Some(json!({
                "reason": "dialog_pending", "state": "waiting_for_dialog",
                "dispatched": true,
                "session_id": self.session_id, "operation_id": self.id,
                "method": self.method, "dialog": dialog,
            })),
        })
    }

    pub async fn initial_response(&self) -> (ResponseBody, bool) {
        let mut progress = self.progress.subscribe();
        loop {
            let current = progress.borrow_and_update().clone();
            match current {
                Progress::Dialog(dialog) => {
                    self.retained.store(true, Ordering::Release);
                    self.progress.send_if_modified(|progress| {
                        if let Progress::Complete(body, _) = progress {
                            *body = bound_result(body.clone());
                            return true;
                        }
                        false
                    });
                    return (self.pending(dialog), true);
                }
                Progress::Complete(body, _) => return (body, false),
                Progress::Running => {}
            }
            if progress.changed().await.is_err() {
                return (
                    error(ErrorCode::ProtocolError, "operation observer closed"),
                    false,
                );
            }
        }
    }

    pub async fn await_result(&self, wait_ms: u32) -> ResponseBody {
        let mut progress = self.progress.subscribe();
        let deadline = tokio::time::Instant::now() + Duration::from_millis(wait_ms.into());
        loop {
            let current = progress.borrow_and_update().clone();
            match current {
                Progress::Dialog(dialog) => return self.pending(dialog),
                Progress::Complete(body, _) => {
                    if serde_json::to_vec(&bsk_protocol::ResponseFrame {
                        id: self.id.clone(),
                        body: body.clone(),
                    })
                    .map_or(true, |bytes| bytes.len() > MAX_RESULT_BYTES)
                    {
                        return error(
                            ErrorCode::ProtocolError,
                            "retained operation result exceeds 4 MiB; action was already dispatched and must not be replayed",
                        );
                    }
                    let payload = match body {
                        ResponseBody::Ok(result) => OperationAwaitResult::Completed {
                            operation_id: self.id.clone(),
                            method: self.method.clone(),
                            result,
                        },
                        ResponseBody::Err(error) => OperationAwaitResult::Failed {
                            operation_id: self.id.clone(),
                            method: self.method.clone(),
                            error,
                        },
                    };
                    return ResponseBody::Ok(
                        serde_json::to_value(payload).unwrap_or(serde_json::Value::Null),
                    );
                }
                Progress::Running => {}
            }
            if tokio::time::timeout_at(deadline, progress.changed())
                .await
                .is_err()
            {
                let payload = OperationAwaitResult::Running {
                    operation_id: self.id.clone(),
                    method: self.method.clone(),
                };
                return ResponseBody::Ok(
                    serde_json::to_value(payload).unwrap_or(serde_json::Value::Null),
                );
            }
        }
    }
}

#[derive(Debug, Default)]
pub struct DialogOperations {
    entries: Mutex<HashMap<String, Arc<DialogOperation>>>,
    decision_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// Active daemon-executed operations (e.g. Firefox BiDi `tool.evaluate`) keyed by
    /// `(session_id, physical_tab_id)` -> `operation_id`, so extension-originated
    /// `session.dialog_changed` events with `operation_id: None` can suspend them.
    daemon_active_ops: Mutex<HashMap<(String, i64), String>>,
}

/// RAII registration binding a daemon-executed tab operation to `DialogOperations`.
pub struct DaemonDialogOpGuard {
    ops: Arc<DialogOperations>,
    key: (String, i64),
    operation_id: String,
}

impl Drop for DaemonDialogOpGuard {
    fn drop(&mut self) {
        let mut map = self
            .ops
            .daemon_active_ops
            .lock()
            .expect("daemon_active_ops poisoned");
        if map.get(&self.key).map(String::as_str) == Some(self.operation_id.as_str()) {
            map.remove(&self.key);
        }
    }
}

impl DialogOperations {
    /// Per-session async mutex serializing `tool.dialog_accept` and
    /// `tool.dialog_dismiss` while the primary serial tool queue stays held by
    /// the dialog-suspended action.
    pub fn decision_lock(&self, session_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut locks = self
            .decision_locks
            .lock()
            .expect("dialog decision_locks poisoned");
        if locks.len() >= MAX_OPERATIONS && !locks.contains_key(session_id) {
            locks.retain(|_, lock| Arc::strong_count(lock) > 1);
        }
        Arc::clone(
            locks
                .entry(session_id.to_owned())
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    /// Return the `tab_id` of an active `DialogPending` operation in `session_id` when known.
    pub fn active_dialog_tab_id(&self, session_id: &str) -> Option<i64> {
        let entries = self
            .entries
            .lock()
            .expect("dialog operation registry poisoned");
        entries
            .values()
            .filter(|entry| entry.session_id == session_id)
            .find_map(|entry| match &*entry.progress.borrow() {
                Progress::Dialog(dialog) => Some(dialog.tab_id),
                _ => None,
            })
    }

    pub fn register(
        &self,
        session_id: &str,
        cli_rpc_id: &str,
        method: Method,
    ) -> Result<Arc<DialogOperation>, RpcError> {
        let mut entries = self
            .entries
            .lock()
            .expect("dialog operation registry poisoned");
        entries.retain(|_, entry| !matches!(*entry.progress.borrow(), Progress::Complete(_, at) if at.elapsed() >= RESULT_TTL));
        if entries.len() >= MAX_OPERATIONS {
            let oldest = entries
                .iter()
                .filter_map(|(id, entry)| match *entry.progress.borrow() {
                    Progress::Complete(_, at) => Some((id.clone(), at)),
                    _ => None,
                })
                .min_by_key(|(_, at)| *at)
                .map(|(id, _)| id);
            if let Some(id) = oldest {
                entries.remove(&id);
            }
        }
        if entries.len() >= MAX_OPERATIONS {
            return Err(RpcError {
                code: ErrorCode::ProtocolError,
                message: "dialog operation capacity reached; action was not dispatched".into(),
                data: Some(json!({"dispatched":false})),
            });
        }
        let (progress, _) = watch::channel(Progress::Running);
        let entry = Arc::new(DialogOperation {
            id: format!("op-{}", uuid::Uuid::new_v4()),
            session_id: session_id.into(),
            cli_rpc_id: cli_rpc_id.into(),
            method,
            retained: AtomicBool::new(false),
            scope_meta: Mutex::new(None),
            progress,
        });
        entries.insert(entry.id.clone(), Arc::clone(&entry));
        Ok(entry)
    }

    pub fn get(&self, session_id: &str, id: &str) -> Option<Arc<DialogOperation>> {
        self.entries
            .lock()
            .expect("dialog operation registry poisoned")
            .get(id)
            .filter(|entry| entry.session_id == session_id && !matches!(*entry.progress.borrow(), Progress::Complete(_, at) if at.elapsed() >= RESULT_TTL))
            .cloned()
    }

    pub fn remove(&self, id: &str) {
        self.entries
            .lock()
            .expect("dialog operation registry poisoned")
            .remove(id);
    }

    pub fn bind_daemon_operation(
        self: &Arc<Self>,
        session_id: &str,
        physical_tab_id: i64,
        operation_id: &str,
    ) -> DaemonDialogOpGuard {
        let key = (session_id.to_owned(), physical_tab_id);
        self.daemon_active_ops
            .lock()
            .expect("daemon_active_ops poisoned")
            .insert(key.clone(), operation_id.to_owned());
        DaemonDialogOpGuard {
            ops: Arc::clone(self),
            key,
            operation_id: operation_id.to_owned(),
        }
    }

    pub fn remove_session(&self, session_id: &str) {
        self.entries
            .lock()
            .expect("dialog operation registry poisoned")
            .retain(|_, entry| entry.session_id != session_id);
        self.decision_locks
            .lock()
            .expect("dialog decision_locks poisoned")
            .remove(session_id);
        self.daemon_active_ops
            .lock()
            .expect("daemon_active_ops poisoned")
            .retain(|(sid, _), _| sid != session_id);
    }

    /// WS caller verifies that this browser still owns the payload's session.
    /// Returns the matched `operation_id` (explicit or daemon-active) when an
    /// active operation was updated so callers can sync `inflight.dialog_pending`.
    pub fn dialog_changed(&self, ev: &DialogChangedEvent) -> Option<String> {
        let op_id = match ev.operation_id.as_deref() {
            Some(id) => Some(id.to_owned()),
            None => {
                let tab_id = ev.dialog.as_ref().map(|d| d.tab_id).or(ev.tab_id);
                let map = self
                    .daemon_active_ops
                    .lock()
                    .expect("daemon_active_ops poisoned");
                tab_id
                    .and_then(|tid| map.get(&(ev.session_id.clone(), tid)).cloned())
                    .or_else(|| map.get(&(ev.session_id.clone(), 0)).cloned())
            }
        };
        let id = op_id?;
        let entry = self.get(&ev.session_id, &id)?;
        entry.progress.send_if_modified(|progress| {
            if matches!(progress, Progress::Complete(..)) {
                return false;
            }
            *progress = match &ev.dialog {
                Some(dialog) => Progress::Dialog(dialog.clone()),
                None => Progress::Running,
            };
            true
        });
        Some(id)
    }
}

fn error(code: ErrorCode, message: &str) -> ResponseBody {
    ResponseBody::Err(RpcError {
        code,
        message: message.into(),
        data: None,
    })
}

fn bound_result(body: ResponseBody) -> ResponseBody {
    if serde_json::to_vec(&bsk_protocol::ResponseFrame {
        id: String::new(),
        body: body.clone(),
    })
    .map_or(true, |bytes| bytes.len() > MAX_RESULT_BYTES)
    {
        error(
            ErrorCode::ProtocolError,
            "retained operation result exceeded 4 MiB; the action was dispatched and must not be replayed",
        )
    } else {
        body
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bsk_protocol::tools::JavaScriptDialogType;

    fn sample_dialog(id: &str) -> PendingJavaScriptDialog {
        PendingJavaScriptDialog {
            id: id.into(),
            tab_id: 7,
            dialog_type: JavaScriptDialogType::Confirm,
            message: "Confirm?".into(),
            url: None,
            default_prompt: None,
            sequence: 1,
            decision_deadline: 60_000,
        }
    }

    fn dialog_event(
        session_id: &str,
        operation_id: &str,
        dialog: Option<PendingJavaScriptDialog>,
    ) -> DialogChangedEvent {
        DialogChangedEvent {
            session_id: session_id.into(),
            tab_id: dialog.as_ref().map(|d| d.tab_id),
            dialog,
            operation_id: Some(operation_id.into()),
        }
    }

    #[tokio::test]
    async fn a_sequential_caller_receives_pending_then_the_exact_original_result() {
        let registry = DialogOperations::default();
        let op = registry
            .register("session", "cli-1", Method::ToolEvaluate)
            .unwrap();
        registry.dialog_changed(&dialog_event(
            "session",
            &op.id,
            Some(sample_dialog("first")),
        ));
        let (body, suspended) = op.initial_response().await;
        assert!(suspended);
        let ResponseBody::Err(pending) = body else {
            panic!("expected pending");
        };
        assert_eq!(pending.code, ErrorCode::DialogPending);
        assert_eq!(pending.data.unwrap()["operation_id"], op.id);
        registry.dialog_changed(&dialog_event("session", &op.id, None));
        op.finish(ResponseBody::Ok(json!({"ok":true,"value":false})));
        for _ in 0..2 {
            let ResponseBody::Ok(result) = op.await_result(0).await else {
                panic!("missing retained result");
            };
            assert_eq!(result["state"], "completed");
            assert_eq!(result["result"]["value"], false);
        }
    }

    #[tokio::test]
    async fn dialog_events_cannot_cross_sessions_or_overwrite_a_terminal_result() {
        let registry = DialogOperations::default();
        let op = registry
            .register("owner", "cli-2", Method::ToolClick)
            .unwrap();
        registry.dialog_changed(&dialog_event("other", &op.id, Some(sample_dialog("wrong"))));
        assert!(matches!(*op.progress.borrow(), Progress::Running));
        assert!(registry.get("other", &op.id).is_none());
        op.finish(ResponseBody::Ok(json!("original")));
        registry.dialog_changed(&dialog_event("owner", &op.id, Some(sample_dialog("late"))));
        let ResponseBody::Ok(result) = op.await_result(0).await else {
            panic!("missing result");
        };
        assert_eq!(result["result"], "original");
    }

    #[tokio::test]
    async fn a_second_dialog_keeps_the_operation_identity_and_failure_is_retrievable() {
        let registry = DialogOperations::default();
        let op = registry
            .register("owner", "cli-3", Method::ToolEvaluate)
            .unwrap();
        for id in ["first", "second"] {
            registry.dialog_changed(&dialog_event("owner", &op.id, Some(sample_dialog(id))));
            let ResponseBody::Err(pending) = op.await_result(0).await else {
                panic!("expected pending");
            };
            let data = pending.data.unwrap();
            assert_eq!(data["operation_id"], op.id);
            assert_eq!(data["dialog"]["id"], id);
        }
        op.finish(error(ErrorCode::Cancelled, "cancelled after dispatch"));
        let ResponseBody::Ok(result) = op.await_result(0).await else {
            panic!("missing failure");
        };
        assert_eq!(result["state"], "failed");
        assert_eq!(result["error"]["code"], "cancelled");
    }

    #[test]
    fn operation_capacity_is_bounded() {
        let registry = DialogOperations::default();
        for i in 0..MAX_OPERATIONS {
            registry
                .register("owner", &i.to_string(), Method::ToolEvaluate)
                .unwrap();
        }
        assert!(
            registry
                .register("owner", "overflow", Method::ToolEvaluate)
                .is_err()
        );
    }

    #[test]
    fn completed_receipts_do_not_prevent_new_actions_when_capacity_is_full() {
        let registry = DialogOperations::default();
        let oldest = registry
            .register("owner", "oldest", Method::ToolEvaluate)
            .unwrap();
        oldest.finish(ResponseBody::Ok(json!(false)));
        for i in 1..MAX_OPERATIONS {
            registry
                .register("owner", &i.to_string(), Method::ToolEvaluate)
                .unwrap();
        }
        assert!(
            registry
                .register("owner", "next", Method::ToolEvaluate)
                .is_ok()
        );
        assert!(registry.get("owner", &oldest.id).is_none());
    }

    #[tokio::test]
    async fn oversized_retained_results_fail_without_replaying_the_action() {
        let registry = DialogOperations::default();
        let op = registry
            .register("owner", "large", Method::ToolEvaluate)
            .unwrap();
        registry.dialog_changed(&dialog_event("owner", &op.id, Some(sample_dialog("first"))));
        op.initial_response().await;
        op.finish(ResponseBody::Ok(json!("x".repeat(MAX_RESULT_BYTES + 1))));
        let ResponseBody::Ok(result) = op.await_result(0).await else {
            panic!("missing retained failure");
        };
        assert_eq!(result["state"], "failed");
        assert_eq!(result["error"]["code"], "protocol_error");
        assert!(
            result["error"]["message"]
                .as_str()
                .unwrap()
                .contains("must not be replayed")
        );
    }
}
