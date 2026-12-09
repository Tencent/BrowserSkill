//! R-06: WebDriver BiDi persistent exclusive-session client (7.13 / V4).
//!
//! Critical invariant verified in V4:
//! Firefox allows only ONE active BiDi session at a time, and dropping the
//! WebSocket WITHOUT sending `session.end` leaves the session slot orphaned
//! until Firefox restarts. Therefore:
//!   1. `BidiClient` holds a single long-lived connection for the entire
//!      enhanced-mode lifetime.
//!   2. Every clean shutdown path (daemon stop, restore-normal, update) MUST
//!      call `shutdown_gracefully()` to send `session.end` before closing WS.
//!   3. If `session.new` returns `session not created`, `connect()` surfaces
//!      `BidiConnectError::SessionOrphaned` so the state machine enters
//!      `degraded` (`bidi_session_orphaned`).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::{Map, Value, json};
use thiserror::Error;
use tokio::sync::{broadcast, mpsc, oneshot};
use tokio_tungstenite::tungstenite::Message;
use tracing::{debug, warn};

const DEFAULT_BIDI_EVENTS: &[&str] = &[
    "browsingContext.userPromptOpened",
    "browsingContext.userPromptClosed",
    "browsingContext.contextDestroyed",
    "log.entryAdded",
    "input.fileDialogOpened",
];

#[derive(Debug, Clone)]
pub struct BidiIncomingEvent {
    pub method: String,
    pub params: Map<String, Value>,
}

#[derive(Debug, Error)]
pub enum BidiConnectError {
    #[error("BiDi session slot is already occupied (orphaned session): {0}")]
    SessionOrphaned(String),
    #[error("BiDi WebSocket connection failed: {0}")]
    Transport(String),
    #[error("BiDi handshake failed: {0}")]
    Protocol(String),
}

#[derive(Debug, Error)]
pub enum BidiCommandError {
    #[error("BiDi client is disconnected")]
    Disconnected,
    #[error("BiDi command {method} timed out")]
    Timeout { method: String },
    #[error("BiDi error ({error}): {message}")]
    Remote { error: String, message: String },
}

type PendingBidiMap = HashMap<u64, oneshot::Sender<Result<Map<String, Value>, BidiCommandError>>>;

enum OutboundMsg {
    Text(String),
    Close,
}

pub struct BidiClient {
    ws_url: String,
    port: u16,
    session_id: String,
    next_id: AtomicU64,
    closed: Arc<AtomicBool>,
    shutdown_notify: Arc<tokio::sync::Notify>,
    tx: mpsc::UnboundedSender<OutboundMsg>,
    pending: Arc<Mutex<PendingBidiMap>>,
    events_tx: broadcast::Sender<BidiIncomingEvent>,
}

impl std::fmt::Debug for BidiClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BidiClient")
            .field("ws_url", &self.ws_url)
            .field("port", &self.port)
            .field("session_id", &self.session_id)
            .field("closed", &self.is_closed())
            .finish()
    }
}

impl BidiClient {
    /// Connect to Firefox RemoteAgent BiDi endpoint, claim the exclusive session
    /// via `session.new`, and subscribe to core browser events.
    pub async fn connect(ws_url: String, port: u16) -> Result<Arc<Self>, BidiConnectError> {
        let (ws_stream, _) = tokio::time::timeout(
            Duration::from_secs(10),
            tokio_tungstenite::connect_async(&ws_url),
        )
        .await
        .map_err(|_| BidiConnectError::Transport("connect timed out".into()))?
        .map_err(|err| BidiConnectError::Transport(err.to_string()))?;

        let (mut writer, mut reader) = ws_stream.split();
        let (tx, mut rx) = mpsc::unbounded_channel::<OutboundMsg>();
        let pending: Arc<Mutex<PendingBidiMap>> = Arc::new(Mutex::new(HashMap::new()));
        let closed = Arc::new(AtomicBool::new(false));
        let shutdown_notify = Arc::new(tokio::sync::Notify::new());
        let (events_tx, _) = broadcast::channel(256);

        let pending_reader = Arc::clone(&pending);
        let closed_reader = Arc::clone(&closed);
        let shutdown_reader = Arc::clone(&shutdown_notify);
        let events_reader = events_tx.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    outbound = rx.recv() => {
                        match outbound {
                            Some(OutboundMsg::Text(text)) => {
                                if writer.send(Message::Text(text)).await.is_err() {
                                    break;
                                }
                            }
                            Some(OutboundMsg::Close) | None => {
                                let _ = writer.send(Message::Close(None)).await;
                                break;
                            }
                        }
                    }
                    inbound = reader.next() => {
                        match inbound {
                            Some(Ok(Message::Text(text))) => {
                                handle_bidi_frame(&text, &pending_reader, &events_reader);
                            }
                            Some(Ok(Message::Ping(payload))) => {
                                let _ = writer.send(Message::Pong(payload)).await;
                            }
                            Some(Ok(Message::Close(_))) | None => break,
                            Some(Err(err)) => {
                                warn!(%err, "BiDi WebSocket read error");
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }
            closed_reader.store(true, Ordering::Release);
            shutdown_reader.notify_waiters();
            let mut guard = pending_reader.lock().unwrap_or_else(|e| e.into_inner());
            for (_, waiter) in guard.drain() {
                let _ = waiter.send(Err(BidiCommandError::Disconnected));
            }
        });

        let client = Arc::new(Self {
            ws_url,
            port,
            session_id: String::new(),
            next_id: AtomicU64::new(1),
            closed: Arc::clone(&closed),
            shutdown_notify: Arc::clone(&shutdown_notify),
            tx,
            pending,
            events_tx,
        });

        let capability_attempts = [
            json!({
                "capabilities": {
                    "alwaysMatch": {
                        "unhandledPromptBehavior": {
                            "default": "ignore",
                            "alert": "ignore",
                            "confirm": "ignore",
                            "prompt": "ignore",
                            "beforeUnload": "ignore"
                        }
                    }
                }
            }),
            json!({
                "capabilities": {
                    "alwaysMatch": {
                        "unhandledPromptBehavior": "ignore"
                    }
                }
            }),
            json!({ "capabilities": {} }),
        ];
        let mut new_res = None;
        let mut last_err = None;
        for (idx, caps) in capability_attempts.into_iter().enumerate() {
            match client
                .send_command("session.new", caps, Duration::from_secs(10))
                .await
            {
                Ok(res) => {
                    new_res = Some(res);
                    break;
                }
                Err(BidiCommandError::Remote { ref error, .. })
                    if idx < 2
                        && (error == "invalid argument" || error == "unsupported operation") =>
                {
                    continue;
                }
                Err(err) => {
                    last_err = Some(err);
                    break;
                }
            }
        }
        let new_res = match new_res {
            Some(res) => res,
            None => {
                let _ = client.tx.send(OutboundMsg::Close);
                let err = last_err.unwrap_or(BidiCommandError::Disconnected);
                return Err(match err {
                    BidiCommandError::Remote { error, message }
                        if error == "session not created"
                            || message.contains("Maximum number of active sessions") =>
                    {
                        BidiConnectError::SessionOrphaned(message)
                    }
                    other => BidiConnectError::Protocol(other.to_string()),
                });
            }
        };

        let session_id = new_res
            .get("sessionId")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();

        // Batch-subscribe first; if an older Firefox/ESR rejects any single event
        // (e.g. `input.fileDialogOpened` on Firefox < 147), fall back to subscribing
        // individually so core dialog/log/context events are never lost.
        if client
            .send_command(
                "session.subscribe",
                json!({ "events": DEFAULT_BIDI_EVENTS }),
                Duration::from_secs(5),
            )
            .await
            .is_err()
        {
            for event_name in DEFAULT_BIDI_EVENTS {
                if let Err(err) = client
                    .send_command(
                        "session.subscribe",
                        json!({ "events": [event_name] }),
                        Duration::from_secs(3),
                    )
                    .await
                {
                    debug!(event = event_name, %err, "BiDi event unsupported on this Firefox build");
                }
            }
        }

        let finalized = Arc::new(Self {
            ws_url: client.ws_url.clone(),
            port: client.port,
            session_id,
            next_id: AtomicU64::new(client.next_id.load(Ordering::Relaxed)),
            closed,
            shutdown_notify,
            tx: client.tx.clone(),
            pending: Arc::clone(&client.pending),
            events_tx: client.events_tx.clone(),
        });
        Ok(finalized)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire) || self.tx.is_closed()
    }

    pub fn shutdown_notifier(&self) -> Arc<tokio::sync::Notify> {
        Arc::clone(&self.shutdown_notify)
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<BidiIncomingEvent> {
        self.events_tx.subscribe()
    }

    pub async fn send_command(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Map<String, Value>, BidiCommandError> {
        self.send_command_with_deadline(method, params, tokio::time::sleep(timeout))
            .await
    }

    pub async fn send_command_with_deadline(
        &self,
        method: &str,
        params: Value,
        deadline: impl std::future::Future<Output = ()>,
    ) -> Result<Map<String, Value>, BidiCommandError> {
        if self.is_closed() {
            return Err(BidiCommandError::Disconnected);
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let payload = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            if self.is_closed() {
                return Err(BidiCommandError::Disconnected);
            }
            guard.insert(id, tx);
        }
        if self
            .tx
            .send(OutboundMsg::Text(payload.to_string()))
            .is_err()
        {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.remove(&id);
            return Err(BidiCommandError::Disconnected);
        }
        tokio::pin!(deadline);
        tokio::select! {
            res = rx => match res {
                Ok(result) => result,
                Err(_) => Err(BidiCommandError::Disconnected),
            },
            _ = &mut deadline => {
                let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
                guard.remove(&id);
                Err(BidiCommandError::Timeout {
                    method: method.to_string(),
                })
            }
        }
    }

    /// Cleanly release Firefox's single exclusive BiDi session slot via `session.end` (7.13),
    /// then close the WebSocket so the background reader/forwarder tasks terminate immediately.
    pub async fn shutdown_gracefully(&self) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        // Bypass the `closed` guard for the final `session.end` frame.
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let frame = json!({ "id": id, "method": "session.end", "params": {} });
        let (tx, rx) = oneshot::channel();
        {
            let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            guard.insert(id, tx);
        }
        if self.tx.send(OutboundMsg::Text(frame.to_string())).is_ok() {
            let _ = tokio::time::timeout(Duration::from_secs(3), rx).await;
        }
        let _ = self.tx.send(OutboundMsg::Close);
        self.shutdown_notify.notify_waiters();
        let mut guard = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        for (_, waiter) in guard.drain() {
            let _ = waiter.send(Err(BidiCommandError::Disconnected));
        }
        debug!(session_id = %self.session_id, port = self.port, "BiDi session ended gracefully");
    }
}

fn handle_bidi_frame(
    text: &str,
    pending: &Mutex<PendingBidiMap>,
    events_tx: &broadcast::Sender<BidiIncomingEvent>,
) {
    let Ok(val) = serde_json::from_str::<Value>(text) else {
        return;
    };
    let frame_type = val.get("type").and_then(Value::as_str).unwrap_or_default();
    match frame_type {
        "success" => {
            if let Some(id) = val.get("id").and_then(Value::as_u64) {
                let result = val
                    .get("result")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let waiter = pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&id);
                if let Some(tx) = waiter {
                    let _ = tx.send(Ok(result));
                }
            }
        }
        "error" => {
            if let Some(id) = val.get("id").and_then(Value::as_u64) {
                let error = val
                    .get("error")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown error")
                    .to_string();
                let message = val
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let waiter = pending
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&id);
                if let Some(tx) = waiter {
                    let _ = tx.send(Err(BidiCommandError::Remote { error, message }));
                }
            }
        }
        "event" => {
            if let Some(method) = val.get("method").and_then(Value::as_str) {
                let params = val
                    .get("params")
                    .and_then(Value::as_object)
                    .cloned()
                    .unwrap_or_default();
                let _ = events_tx.send(BidiIncomingEvent {
                    method: method.to_string(),
                    params,
                });
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[tokio::test]
    async fn socket_disconnect_marks_client_closed() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (drop_tx, drop_rx) = oneshot::channel::<()>();

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            let mut drop_rx = drop_rx;
            loop {
                tokio::select! {
                    _ = &mut drop_rx => {
                        let _ = ws.send(Message::Close(None)).await;
                        break;
                    }
                    msg = ws.next() => {
                        let Some(Ok(Message::Text(text))) = msg else { break };
                        let req: Value = serde_json::from_str(&text).unwrap();
                        let id = req["id"].as_u64().unwrap();
                        let method = req["method"].as_str().unwrap_or("");
                        let result = if method == "session.new" {
                            json!({ "sessionId": "test-bidi-1", "capabilities": {} })
                        } else {
                            json!({})
                        };
                        let reply = json!({ "type": "success", "id": id, "result": result });
                        let _ = ws.send(Message::Text(reply.to_string())).await;
                    }
                }
            }
        });

        let client = BidiClient::connect(format!("ws://127.0.0.1:{port}/session"), port)
            .await
            .unwrap();
        assert!(!client.is_closed());
        assert_eq!(client.session_id(), "test-bidi-1");

        let _ = drop_tx.send(());
        let _ = server.await;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !client.is_closed() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(
            client.is_closed(),
            "BidiClient must report is_closed() after WebSocket disconnects"
        );
        let err = client
            .send_command("session.status", json!({}), Duration::from_secs(1))
            .await
            .unwrap_err();
        assert!(matches!(err, BidiCommandError::Disconnected));
    }
}
