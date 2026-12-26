//! Wave 3A top-level full-chain integration & adversarial counterexample suite:
//! - Counterexample A: `--max-tokens` truncation budget isolation (`truncated` + `next_cursor`
//!   preserved across `unchanged`, truncated cache never pollutes unbounded `bsk sync`),
//!   `target`-policy text `delta` line patching (`bsk sync --match` hits updated full-page cache
//!   with `presentation` preserved), and form `field` `delta` safety invalidation (`last_vom`
//!   cleared so stale `="..."` is never matched).
//! - Counterexample B: `--max-tokens` + `--wait-for` below-cutoff full-page `tool.snapshot`
//!   fallback succeeds on the first poll with `refs_replaced: true` instead of timing out (exit 4).
//! - Counterexample C: `DialogPending` -> `bsk dialog accept` + `bsk operation await` full
//!   reconciliation closure (`run_logs` resolved to real completed step rather than `Uncertain`,
//!   `intent_wal` unlocked without `uncertain_prior_effect`, `scopes` updated) + `IpcEnvelope`
//!   wire purity (zero private `_` keys in local IPC `params`/`result`, while extension WS frames
//!   carry top-level `operation_id` / `audit_id` without mutating `params`).
//! - Counterexample D: Host-agent scope sharing (`HOST_AGENT_ENV_KEYS` outranks transient
//!   `mcp:<pid>:<nonce>`, surviving MCP `stdio` EOF) vs isolated `bsk mcp` immediate `stdio` EOF
//!   orphan reaping, unified 12-table `DaemonState::teardown_session` bug fixes (idle-timeout
//!   `dialog_operations` cleanup + reason preservation across subsequent `BrowserGone`, unclaimed
//!   `session_requests::cleanup` 12-table teardown), and 256-capacity LRU eviction.
//! - Counterexample F: Bidirectional `IpcEnvelope` rolling-upgrade wire compatibility across
//!   `StatusResult.ipc_envelope` + `DaemonInfo.ipc_envelope` (Scenario A: pre-envelope `"2.0"`
//!   `bsk mcp`/CLI -> new daemon with slim-delta `_scope_meta` guard and `meta` spoof prevention;
//!   Scenario B: new optimistic CLI & `bsk mcp` -> pre-envelope `"2.0"` daemon + live upgrade).

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bsk::daemon::info::DaemonInfo;
use bsk::daemon::run_log::LoggedStep;
use bsk::daemon::sessions::SessionId;
use bsk::daemon::{self, DaemonConfig};
use bsk::ipc_client::{IpcClient, IpcRequestMeta};
use bsk_protocol::system::{HandshakeParams, HandshakeResult};
use bsk_protocol::tools::{SessionStartParams, SessionStartResult};
use bsk_protocol::{
    BrowserPeerInfo, ErrorCode, Frame, Method, RequestFrame, ResponseBody, ResponseFrame,
};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio_tungstenite::tungstenite::handshake::client::generate_key;
use tokio_tungstenite::tungstenite::http::Request;
use tokio_tungstenite::tungstenite::protocol::Message;

const TEST_EXT_ID: &str = "abcdefghijklmnopabcdefghijklmnop";

const PRIVATE_IPC_KEYS: &[&str] = &[
    "_caller_scope",
    "_bind_scope",
    "_reuse_or_start_scope",
    "_explicit_incognito",
    "_return_scope_meta",
    "_audit_id",
    "_operation_id",
    "_scope_meta",
    "_carried_activity",
];

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

fn assert_no_private_ipc_keys(value: &Value, context: &str) {
    match value {
        Value::Object(map) => {
            for key in map.keys() {
                assert!(
                    !PRIVATE_IPC_KEYS.contains(&key.as_str()),
                    "private IPC field `{key}` leaked into business payload ({context}): {value}"
                );
            }
            for (k, v) in map {
                assert_no_private_ipc_keys(v, &format!("{context}.{k}"));
            }
        }
        Value::Array(items) => {
            for (idx, item) in items.iter().enumerate() {
                assert_no_private_ipc_keys(item, &format!("{context}[{idx}]"));
            }
        }
        _ => {}
    }
}

struct IsolatedEnv {
    home: tempfile::TempDir,
    sock: std::path::PathBuf,
    handle: daemon::DaemonHandle,
    ext_requests: Arc<Mutex<Vec<RequestFrame>>>,
}

impl IsolatedEnv {
    async fn start_with_config<F>(config: DaemonConfig, reply: F) -> Self
    where
        F: Fn(&RequestFrame) -> ResponseBody + Send + Sync + 'static,
    {
        let home = crate::support::short_tempdir();
        let sock = home.path().join("ipc.sock");
        let handle = daemon::run(config, Some(sock.clone())).await.unwrap();
        let ws_addr = handle.ws_addr();
        let info = DaemonInfo::now(
            std::process::id(),
            sock.clone(),
            ws_addr.port(),
            bsk::daemon::state::DAEMON_VERSION,
        );
        std::fs::write(
            home.path().join("daemon.json"),
            serde_json::to_vec(&info).unwrap(),
        )
        .unwrap();

        let mut ws = connect_ext(ws_addr).await;
        do_handshake(&mut ws, TEST_EXT_ID).await;

        let ext_requests = Arc::new(Mutex::new(Vec::new()));
        spawn_mock_extension(ws, Arc::clone(&ext_requests), reply);

        Self {
            home,
            sock,
            handle,
            ext_requests,
        }
    }

    async fn start<F>(reply: F) -> Self
    where
        F: Fn(&RequestFrame) -> ResponseBody + Send + Sync + 'static,
    {
        Self::start_with_config(
            DaemonConfig::new(0)
                .with_local_auth(bsk::daemon::local_auth::LocalAuthMode::TrustLocal),
            reply,
        )
        .await
    }

    async fn run_bsk(&self, args: &[&str], envs: &[(&str, &str)]) -> std::process::Output {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_bsk"));
        cmd.env("BSK_HOME", self.home.path())
            .env("BSK_AUTO_START", "0")
            .env("BSK_AUTO_UPDATE", "off")
            .env_remove("BSK_CANCEL_ON_STDIN_CLOSE")
            .env_remove("BSK_SESSION")
            .env_remove("BSK_SCOPE")
            .env_remove("CLAUDE_CODE_AGENT_ID")
            .env_remove("CODEX_THREAD_ID")
            .env_remove("ANTIGRAVITY_CONVERSATION_ID")
            .env_remove("CURSOR_TRACE_ID")
            .env_remove("DSH_SESSION_ID")
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in envs {
            cmd.env(k, v);
        }
        let child = cmd.spawn().unwrap();
        tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
            .await
            .unwrap()
            .unwrap()
    }

    fn take_requests(&self) -> Vec<RequestFrame> {
        std::mem::take(&mut *self.ext_requests.lock().unwrap())
    }

    async fn shutdown(self) {
        self.handle.shutdown().await;
    }
}

async fn connect_ext(addr: std::net::SocketAddr) -> Ws {
    let origin = format!("chrome-extension://{TEST_EXT_ID}");
    let url = format!("ws://{addr}/");
    let req = Request::builder()
        .method("GET")
        .uri(&url)
        .header("Host", addr.to_string())
        .header("Upgrade", "websocket")
        .header("Connection", "Upgrade")
        .header("Sec-WebSocket-Version", "13")
        .header("Sec-WebSocket-Key", generate_key())
        .header("Origin", origin)
        .body(())
        .unwrap();
    let (ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    ws
}

async fn do_handshake(ws: &mut Ws, instance_id: &str) -> HandshakeResult {
    let params = HandshakeParams {
        client: bsk_protocol::EXTENSION_CLIENT_ID.into(),
        version: "0.5.0".parse().unwrap(),
        protocol_version: bsk::daemon::state::PROTOCOL_VERSION.into(),
        instance_id: instance_id.into(),
        browser: BrowserPeerInfo {
            name: "chrome".into(),
            version: "131.0".into(),
        },
        min_compatible_peer: Some("0.5.0".parse().unwrap()),
        min_compatible_protocol: Some(bsk::daemon::state::MIN_COMPATIBLE_PROTOCOL.into()),
        label: "Wave3AMockChrome".into(),
    };
    let req = RequestFrame {
        id: "hs".into(),
        method: Method::SystemHandshake,
        params: Some(serde_json::to_value(params).unwrap()),
        audit_id: None,
        operation_id: None,
    };
    ws.send(Message::Text(serde_json::to_string(&req).unwrap()))
        .await
        .unwrap();
    let resp = ws.next().await.unwrap().unwrap();
    let Message::Text(text) = resp else {
        panic!("expected handshake text frame");
    };
    let frame: ResponseFrame = serde_json::from_str(&text).unwrap();
    match frame.body {
        ResponseBody::Ok(v) => serde_json::from_value(v).unwrap(),
        ResponseBody::Err(e) => panic!("handshake rejected: {e:?}"),
    }
}

fn spawn_mock_extension<F>(ws: Ws, recorded: Arc<Mutex<Vec<RequestFrame>>>, reply: F)
where
    F: Fn(&RequestFrame) -> ResponseBody + Send + Sync + 'static,
{
    let (writer, mut reader): (SplitSink<Ws, Message>, SplitStream<Ws>) = ws.split();
    let writer = Arc::new(tokio::sync::Mutex::new(writer));
    let reply = Arc::new(reply);
    let mut next_window_id: i64 = 200;
    tokio::spawn(async move {
        while let Some(Ok(msg)) = reader.next().await {
            let Message::Text(text) = msg else {
                if matches!(msg, Message::Close(_)) {
                    break;
                }
                continue;
            };
            let Ok(Frame::Request(req)) = serde_json::from_str::<Frame>(&text) else {
                continue;
            };
            recorded.lock().unwrap().push(req.clone());
            let body = match req.method {
                Method::ToolSessionStart => {
                    let _: SessionStartParams =
                        serde_json::from_value(req.params.clone().unwrap()).unwrap();
                    let wid = next_window_id;
                    next_window_id += 1;
                    ResponseBody::Ok(
                        serde_json::to_value(SessionStartResult {
                            interaction: None,
                            agent_window_id: Some(wid),
                        })
                        .unwrap(),
                    )
                }
                Method::ToolSessionStop => ResponseBody::Ok(json!({})),
                _ => reply(&req),
            };
            let resp = ResponseFrame { id: req.id, body };
            let mut w = writer.lock().await;
            if w.send(Message::Text(serde_json::to_string(&resp).unwrap()))
                .await
                .is_err()
            {
                break;
            }
        }
    });
}

struct McpProcess {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    next_id: i64,
}

impl McpProcess {
    async fn spawn(home: &Path, envs: &[(&str, &str)]) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_bsk"));
        cmd.arg("mcp")
            .env("BSK_HOME", home)
            .env("BSK_AUTO_START", "0")
            .env("BSK_AUTO_UPDATE", "off")
            .env_remove("BSK_CANCEL_ON_STDIN_CLOSE")
            .env_remove("BSK_SESSION")
            .env_remove("BSK_SCOPE")
            .env_remove("CLAUDE_CODE_AGENT_ID")
            .env_remove("CODEX_THREAD_ID")
            .env_remove("ANTIGRAVITY_CONVERSATION_ID")
            .env_remove("CURSOR_TRACE_ID")
            .env_remove("DSH_SESSION_ID")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        for (k, v) in envs {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().expect("spawn bsk mcp");
        let stdin = child.stdin.take().expect("mcp stdin");
        let stdout = BufReader::new(child.stdout.take().expect("mcp stdout"));
        let mut proc = Self {
            child,
            stdin: Some(stdin),
            stdout,
            next_id: 1,
        };
        let init = proc
            .rpc(
                "initialize",
                json!({
                    "protocolVersion": "2025-11-25",
                    "capabilities": {},
                    "clientInfo": { "name": "wave3a-e2e", "version": "1.0" }
                }),
            )
            .await;
        assert!(init["result"]["protocolVersion"].is_string());
        proc.notify("notifications/initialized", json!({})).await;
        proc
    }

    async fn notify(&mut self, method: &str, params: Value) {
        let stdin = self.stdin.as_mut().expect("stdin open");
        let line = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
        .unwrap();
        stdin.write_all(line.as_bytes()).await.unwrap();
        stdin.write_all(b"\n").await.unwrap();
        stdin.flush().await.unwrap();
    }

    async fn rpc(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        let stdin = self.stdin.as_mut().expect("stdin open");
        let line = serde_json::to_string(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .unwrap();
        stdin.write_all(line.as_bytes()).await.unwrap();
        stdin.write_all(b"\n").await.unwrap();
        stdin.flush().await.unwrap();

        let mut resp_line = String::new();
        tokio::time::timeout(
            Duration::from_secs(10),
            self.stdout.read_line(&mut resp_line),
        )
        .await
        .expect("mcp reply timeout")
        .expect("read mcp stdout");
        serde_json::from_str(resp_line.trim()).expect("valid mcp json")
    }

    async fn call_tool(&mut self, name: &str, arguments: Value) -> (bool, Value) {
        let reply = self
            .rpc(
                "tools/call",
                json!({ "name": name, "arguments": arguments }),
            )
            .await;
        assert!(reply.get("error").is_none(), "protocol error: {reply}");
        let result = &reply["result"];
        let is_error = result["isError"].as_bool().unwrap_or(false);
        let text = result["content"][0]["text"].as_str().expect("text content");
        (is_error, serde_json::from_str(text).expect("tool json"))
    }

    async fn close_stdin_and_wait(&mut self) -> std::process::ExitStatus {
        self.stdin.take();
        tokio::time::timeout(Duration::from_secs(10), self.child.wait())
            .await
            .expect("mcp exit on stdin EOF timed out")
            .expect("wait mcp")
    }
}

/// Counterexample A:
/// 1) `bsk sync --max-tokens 150` (truncated + `next_cursor`) -> `unchanged` at `--max-tokens 150`
///    preserves `truncated: true` and `next_cursor`, while subsequent unbounded `bsk sync` never
///    reuses the truncated 150-token cache (both when the extension sends a fresh baseline and as
///    defense-in-depth if a peer ever sent `unchanged` against a truncated baseline).
/// 2) Full `bsk sync` -> `target`-policy text `delta` with `observation_patch.lines` patches
///    `last_vom` in-place -> `bsk sync --match` hits the updated full-page cache and preserves
///    `presentation` metadata in both JSON and Human modes.
/// 3) Form `field` `delta` without `observation_patch` clears `last_vom` so `bsk sync --match`
///    never matches a stale `="Alice"`.
#[tokio::test]
async fn counterexample_a_max_tokens_budget_guard_text_delta_patch_and_field_delta_invalidation() {
    let step = Arc::new(Mutex::new(0u32));
    let step_ext = Arc::clone(&step);

    let ctx_1 = "11111111-1111-4111-8111-111111111111";
    let obs_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    let obs_2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    let obs_3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
    let obs_4 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4";
    let obs_5 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa5";
    let obs_6 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa6";

    let env = IsolatedEnv::start(move |req| match &req.method {
        Method::ToolNavigate => ResponseBody::Ok(json!({
            "tab_id": 7,
            "url": "https://app.test/dashboard",
            "final_url": "https://app.test/dashboard",
            "reached": "load"
        })),
        Method::ToolCooperate => {
            let mut seq = step_ext.lock().unwrap();
            *seq += 1;
            let max_tokens = req
                .params
                .as_ref()
                .and_then(|p| p.get("max_tokens"))
                .and_then(Value::as_u64);
            match *seq {
                // Step 1: initial `bsk open` sync (unbounded).
                1 => ResponseBody::Ok(json!({
                    "tab_id": 7,
                    "control_policy": "target",
                    "kind": "baseline",
                    "history_complete": true,
                    "context_id": ctx_1,
                    "observation_id": obs_1,
                    "changes": [],
                    "observation": {
                        "observation_id": obs_1,
                        "tab_id": 7,
                        "url": "https://app.test/dashboard",
                        "title": "Dashboard",
                        "text": "@e1 heading \"Top\"\n@e2 button \"Count: 1\"\n@e3 textbox \"Owner\" [filled] =\"Alice\"",
                        "ref_count": 3,
                        "truncated": false
                    },
                    "state": { "mode": "ready", "revision": 1 }
                })),
                // Step 2: `bsk sync --max-tokens 150` -> truncated 150-token baseline with next_cursor.
                2 => {
                    assert_eq!(max_tokens, Some(150));
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "baseline",
                        "baseline_reason": "token_budget_changed",
                        "history_complete": true,
                        "context_id": ctx_1,
                        "observation_id": obs_2,
                        "changes": [],
                        "observation": {
                            "observation_id": obs_2,
                            "tab_id": 7,
                            "url": "https://app.test/dashboard",
                            "title": "Dashboard",
                            "text": "@e1 heading \"Top\"",
                            "ref_count": 1,
                            "truncated": true,
                            "next_cursor": "cursor-after-e1"
                        },
                        "state": { "mode": "ready", "revision": 2 }
                    }))
                }
                // Step 3 & 4: `bsk sync --max-tokens 150` unchanged (JSON then Human) -> preserves truncated & next_cursor.
                3 | 4 => {
                    assert_eq!(max_tokens, Some(150));
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "unchanged",
                        "history_complete": true,
                        "previous_context_id": ctx_1,
                        "previous_observation_id": obs_2,
                        "context_id": ctx_1,
                        "observation_id": obs_2,
                        "changes": [],
                        "state": { "mode": "ready", "revision": 2 }
                    }))
                }
                // Step 5: Defense-in-depth adversarial check: unbounded `bsk sync` receives a buggy
                // `unchanged` pointing at the 150-token truncated baseline -> Daemon MUST NOT hydrate
                // the truncated `@e1 heading "Top"` cache as if it were the full page!
                5 => {
                    assert_eq!(max_tokens, None);
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "unchanged",
                        "history_complete": true,
                        "previous_context_id": ctx_1,
                        "previous_observation_id": obs_2,
                        "context_id": ctx_1,
                        "observation_id": obs_2,
                        "changes": [],
                        "state": { "mode": "ready", "revision": 2 }
                    }))
                }
                // Step 6: Normal unbounded `bsk sync` -> extension emits full untruncated baseline
                // (`baseline_reason: "token_budget_changed"`).
                6 => {
                    assert_eq!(max_tokens, None);
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "baseline",
                        "baseline_reason": "token_budget_changed",
                        "history_complete": true,
                        "context_id": ctx_1,
                        "observation_id": obs_3,
                        "changes": [],
                        "observation": {
                            "observation_id": obs_3,
                            "tab_id": 7,
                            "url": "https://app.test/dashboard",
                            "title": "Dashboard",
                            "text": "@vom 1\n@e1 heading \"Top\"\n@e2 button \"Count: 1\"\n@e3 textbox \"Owner\" [filled] =\"Alice\"\n@e4 button \"item 1\"\n@e5 button \"item 2\"\n@e6 button \"item 3\"\n@e7 button \"item 4\"\n@e8 button \"item 5\"\n@e9 button \"item 6\"",
                            "ref_count": 9,
                            "truncated": false
                        },
                        "state": { "mode": "ready", "revision": 3 }
                    }))
                }
                // Step 7: `target` policy text `delta` with 1-based `observation_patch.lines`.
                7 => ResponseBody::Ok(json!({
                    "tab_id": 7,
                    "control_policy": "target",
                    "kind": "delta",
                    "history_complete": true,
                    "previous_context_id": ctx_1,
                    "previous_observation_id": obs_3,
                    "context_id": ctx_1,
                    "observation_id": obs_4,
                    "changes": [
                        {
                            "kind": "text",
                            "label": "Count",
                            "previous_value": "Count: 1",
                            "value": "Count: 2"
                        }
                    ],
                    "observation_patch": {
                        "total_lines": 10,
                        "lines": [
                            {
                                "line": 3,
                                "previous": "@e2 button \"Count: 1\"",
                                "text": "@e2 button \"Count: 2\""
                            }
                        ]
                    },
                    "state": { "mode": "ready", "revision": 4 }
                })),
                // Step 8 & 9: `bsk sync --match "Count: 2"` (JSON then Human) receives `unchanged`
                // and hydrates the delta-patched full-page VOM!
                8 | 9 => ResponseBody::Ok(json!({
                    "tab_id": 7,
                    "control_policy": "target",
                    "kind": "unchanged",
                    "history_complete": true,
                    "previous_context_id": ctx_1,
                    "previous_observation_id": obs_4,
                    "context_id": ctx_1,
                    "observation_id": obs_4,
                    "changes": [],
                    "state": { "mode": "ready", "revision": 4 }
                })),
                // Step 10: Adversarial `strict`-style form `field` delta WITHOUT `observation_patch`
                // (Owner input changed from "Alice" to "Bob" in DOM).
                10 => ResponseBody::Ok(json!({
                    "tab_id": 7,
                    "control_policy": "strict",
                    "kind": "delta",
                    "history_complete": true,
                    "previous_context_id": ctx_1,
                    "previous_observation_id": obs_4,
                    "context_id": ctx_1,
                    "observation_id": obs_5,
                    "changes": [
                        { "kind": "field", "summary": "Owner changed to Bob" }
                    ],
                    "state": { "mode": "ready", "revision": 5 }
                })),
                // Step 11: Subsequent `unchanged` must NOT hydrate stale `="Alice"` because
                // Step 10 cleared `last_vom`!
                11 => ResponseBody::Ok(json!({
                    "tab_id": 7,
                    "control_policy": "strict",
                    "kind": "unchanged",
                    "history_complete": true,
                    "previous_context_id": ctx_1,
                    "previous_observation_id": obs_5,
                    "context_id": ctx_1,
                    "observation_id": obs_6,
                    "changes": [],
                    "state": { "mode": "ready", "revision": 5 }
                })),
                other => panic!("unexpected cooperate sequence {other}"),
            }
        }
        other => panic!("unexpected method {other:?}"),
    })
    .await;

    // Step 1: open
    let open = env
        .run_bsk(&["open", "https://app.test/dashboard"], &[])
        .await;
    assert!(open.status.success());

    // Step 2: truncated `--max-tokens 150`
    let trunc_base = env
        .run_bsk(&["sync", "--max-tokens", "150", "--json"], &[])
        .await;
    assert!(trunc_base.status.success());
    let trunc_json: Value = serde_json::from_slice(&trunc_base.stdout).unwrap();
    assert_no_private_ipc_keys(&trunc_json, "trunc_base");
    assert_eq!(trunc_json["truncated"], true);
    assert_eq!(trunc_json["next_cursor"], "cursor-after-e1");

    // Step 3: `--max-tokens 150` unchanged (JSON) -> preserves truncated & next_cursor!
    let trunc_unchanged = env
        .run_bsk(&["sync", "--max-tokens", "150", "--json"], &[])
        .await;
    assert!(trunc_unchanged.status.success());
    let trunc_unchanged_json: Value = serde_json::from_slice(&trunc_unchanged.stdout).unwrap();
    assert_eq!(trunc_unchanged_json["unchanged"], true);
    assert_eq!(trunc_unchanged_json["truncated"], true);
    assert_eq!(trunc_unchanged_json["next_cursor"], "cursor-after-e1");
    assert_eq!(
        trunc_unchanged_json["observation"]["text"],
        "@e1 heading \"Top\""
    );

    // Step 4: `--max-tokens 150` unchanged (Human) -> header surfaces truncated=true and next_cursor!
    let trunc_human = env.run_bsk(&["sync", "--max-tokens", "150"], &[]).await;
    assert!(trunc_human.status.success());
    let trunc_human_str = String::from_utf8(trunc_human.stdout).unwrap();
    let header = trunc_human_str.lines().next().unwrap();
    assert!(header.contains("truncated=true"), "header={header}");
    assert!(
        header.contains("next_cursor=\"cursor-after-e1\""),
        "header={header}"
    );

    // Step 5: Defense-in-depth: unbounded `bsk sync` when peer mistakenly sends `unchanged`
    // referencing the 150-token truncated snapshot -> `observation.text` is empty/null, NEVER the truncated 150-token slice!
    let defense_sync = env.run_bsk(&["sync", "--json"], &[]).await;
    assert!(defense_sync.status.success());
    let defense_json: Value = serde_json::from_slice(&defense_sync.stdout).unwrap();
    assert!(
        defense_json["observation"]["text"]
            .as_str()
            .unwrap_or("")
            .is_empty(),
        "truncated 150-token cache must never leak into unbounded sync: {defense_json}"
    );
    assert_ne!(defense_json["truncated"], true);

    // Step 6: Unbounded `bsk sync` with fixed extension -> returns full untruncated VOM!
    let full_sync = env.run_bsk(&["sync", "--json"], &[]).await;
    assert!(full_sync.status.success());
    let full_json: Value = serde_json::from_slice(&full_sync.stdout).unwrap();
    assert_eq!(full_json["truncated"], false);
    assert!(full_json.get("next_cursor").is_none());
    assert!(
        full_json["observation"]["text"]
            .as_str()
            .unwrap()
            .contains("@e3 textbox \"Owner\" [filled] =\"Alice\"")
    );

    // Step 7: Plain `bsk sync` on `target` text `delta` stays slim while patching `last_vom` in-place.
    let delta_sync = env.run_bsk(&["sync"], &[]).await;
    assert!(delta_sync.status.success());
    let delta_stdout = String::from_utf8(delta_sync.stdout).unwrap();
    assert!(delta_stdout.contains("delta=true"), "stdout={delta_stdout}");
    assert!(
        delta_stdout.contains("[change label=\"Count\" previous=\"Count: 1\" value=\"Count: 2\"]"),
        "stdout={delta_stdout}"
    );
    assert!(
        !delta_stdout.contains("@e3 textbox"),
        "plain delta sync should stay slim without dumping full VOM: {delta_stdout}"
    );

    // Step 8: `bsk sync --match-text "Count: 2" --context-lines 0 --json` hits the delta-patched full-page cache and preserves `presentation`!
    let match_json_out = env
        .run_bsk(
            &[
                "sync",
                "--match-text",
                "Count: 2",
                "--context-lines",
                "0",
                "--json",
            ],
            &[],
        )
        .await;
    assert!(
        match_json_out.status.success(),
        "match-text json failed: stdout={} stderr={}",
        String::from_utf8_lossy(&match_json_out.stdout),
        String::from_utf8_lossy(&match_json_out.stderr)
    );
    let match_json: Value = serde_json::from_slice(&match_json_out.stdout).unwrap();
    assert_eq!(match_json["unchanged"], true);
    assert!(
        match_json["observation"]["text"]
            .as_str()
            .unwrap()
            .contains("@e2 button \"Count: 2\""),
        "expected patched Count: 2 in matched VOM: {match_json}"
    );
    assert_eq!(match_json["presentation"]["filtered"], true);
    assert_eq!(match_json["capture_truncated"], false);

    // Step 9: `bsk sync --match-text "Count: 2" --context-lines 0` (Human) renders `[presentation ...]`.
    let match_human_out = env
        .run_bsk(
            &["sync", "--match-text", "Count: 2", "--context-lines", "0"],
            &[],
        )
        .await;
    assert!(match_human_out.status.success());
    let match_human = String::from_utf8(match_human_out.stdout).unwrap();
    assert!(
        match_human.contains("[presentation filtered=true"),
        "expected presentation line in human output: {match_human}"
    );
    assert!(match_human.contains("@e2 button \"Count: 2\""));

    // Step 10 & 11: Form `field` delta without `observation_patch` invalidates `last_vom`, so
    // `bsk sync --match-text Alice --json` cannot falsely match stale `="Alice"`.
    let field_delta_out = env.run_bsk(&["sync"], &[]).await;
    assert!(field_delta_out.status.success());
    let stale_match_out = env
        .run_bsk(&["sync", "--match-text", "Alice", "--json"], &[])
        .await;
    assert!(stale_match_out.status.success());
    let stale_match_json: Value = serde_json::from_slice(&stale_match_out.stdout).unwrap();
    assert!(
        !stale_match_json["observation"]["text"]
            .as_str()
            .unwrap_or("")
            .contains("Alice"),
        "stale form =\"Alice\" must never survive unpatched field delta: {stale_match_json}"
    );

    env.shutdown().await;
}

/// Counterexample B:
/// On a `--max-tokens` truncated page where `--wait-for` target text lies below the token cutoff,
/// `bsk sync --max-tokens 50 --wait-for "Footer Ready"` immediately falls back to an unbounded
/// `tool.snapshot` check, succeeds on the first poll (exit 0), and marks `refs_replaced: true`.
#[tokio::test]
async fn counterexample_b_wait_for_falls_back_to_full_snapshot_when_max_tokens_truncates_page() {
    let ctx_1 = "22222222-2222-4222-8222-222222222222";
    let obs_1 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";
    let snap_obs = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";

    let env = IsolatedEnv::start(move |req| match &req.method {
        Method::ToolNavigate => ResponseBody::Ok(json!({
            "tab_id": 9,
            "url": "https://app.test/long",
            "final_url": "https://app.test/long",
            "reached": "load"
        })),
        Method::ToolCooperate => {
            let max_tokens = req
                .params
                .as_ref()
                .and_then(|p| p.get("max_tokens"))
                .and_then(Value::as_u64);
            if max_tokens == Some(50) {
                ResponseBody::Ok(json!({
                    "tab_id": 9,
                    "control_policy": "target",
                    "kind": "baseline",
                    "history_complete": true,
                    "context_id": ctx_1,
                    "observation_id": obs_1,
                    "changes": [],
                    "observation": {
                        "observation_id": obs_1,
                        "tab_id": 9,
                        "url": "https://app.test/long",
                        "title": "Long Report",
                        "text": "@e1 heading \"Above Fold Only\"",
                        "ref_count": 1,
                        "truncated": true,
                        "next_cursor": "cur-50"
                    },
                    "state": { "mode": "ready", "revision": 1 }
                }))
            } else {
                ResponseBody::Ok(json!({
                    "tab_id": 9,
                    "control_policy": "target",
                    "kind": "baseline",
                    "history_complete": true,
                    "context_id": ctx_1,
                    "observation_id": obs_1,
                    "changes": [],
                    "observation": {
                        "observation_id": obs_1,
                        "tab_id": 9,
                        "url": "https://app.test/long",
                        "title": "Long Report",
                        "text": "@e1 heading \"Above Fold Only\"\n@e99 status \"Footer Ready\"",
                        "ref_count": 2,
                        "truncated": false
                    },
                    "state": { "mode": "ready", "revision": 1 }
                }))
            }
        }
        Method::ToolSnapshot => {
            let max_tokens = req
                .params
                .as_ref()
                .and_then(|p| p.get("max_tokens"))
                .and_then(Value::as_u64);
            assert_eq!(
                max_tokens, None,
                "--wait-for fallback snapshot must be unbounded"
            );
            ResponseBody::Ok(json!({
                "observation_id": snap_obs,
                "tab_id": 9,
                "url": "https://app.test/long",
                "title": "Long Report",
                "text": "@e1 heading \"Above Fold Only\"\n@e99 status \"Footer Ready\"",
                "ref_count": 2,
                "truncated": false
            }))
        }
        other => panic!("unexpected method {other:?}"),
    })
    .await;

    let open = env.run_bsk(&["open", "https://app.test/long"], &[]).await;
    assert!(open.status.success());
    let _ = env.take_requests();

    let wait_out = env
        .run_bsk(
            &[
                "sync",
                "--max-tokens",
                "50",
                "--wait-for",
                "Footer Ready",
                "--timeout-ms",
                "800",
                "--json",
            ],
            &[],
        )
        .await;
    assert!(
        wait_out.status.success(),
        "expected immediate full-page fallback success instead of exit-4 timeout: stdout={} stderr={}",
        String::from_utf8_lossy(&wait_out.stdout),
        String::from_utf8_lossy(&wait_out.stderr)
    );
    let wait_json: Value = serde_json::from_slice(&wait_out.stdout).unwrap();
    assert_eq!(wait_json["truncated"], true);
    assert_eq!(wait_json["next_cursor"], "cur-50");

    // 1st RPC: budgeted cooperate(max_tokens: 50) -> truncated
    // 2nd RPC: unbounded tool.snapshot(max_tokens: None) -> confirms "Footer Ready" below cutoff!
    // 3rd RPC: re-sync cooperate(max_tokens: 50) (`refs_replaced == true`) so returned `ctx` & refs stay valid!
    let reqs = env.take_requests();
    assert_eq!(
        reqs.len(),
        3,
        "expected cooperate(50) -> snapshot(None) -> re-sync cooperate(50)"
    );
    assert_eq!(reqs[0].method, Method::ToolCooperate);
    assert_eq!(reqs[1].method, Method::ToolSnapshot);
    assert_eq!(reqs[2].method, Method::ToolCooperate);

    env.shutdown().await;
}

/// Counterexample C:
/// 1) Local `IpcEnvelope` wire frames carry request/response metadata outside `params`/`result`,
///    keeping business payloads 100% free of private `_` keys while extension WS frames carry
///    top-level `operation_id`.
/// 2) When a mutating action (`bsk click @e1`) triggers a native modal (`DialogPending`) and is
///    settled via `bsk dialog accept` + `bsk operation await`, the unified completion hook:
///    - resolves `run_logs` in-place to `Outcome::Done` (`uncertain == 0`, never stranded as `Uncertain`),
///    - settles `intent_wal` cleanly (`bsk ledger status` has zero `UNKNOWN` entries, and a
///      subsequent mutating `bsk click @e1` is NOT blocked by `uncertain_prior_effect`),
///    - and updates `scopes` (`cN` / `oN` / `active_tab_id` / `scope_meta`) identically to
///      synchronous completion even when a dialog-gated `cooperate(sync)` or `tab_select` settles
///      through `operation_await`.
#[tokio::test]
async fn counterexample_c_dialog_pending_reconciles_run_logs_wal_and_scopes_with_pure_ipc_envelopes()
 {
    let temp = crate::support::short_tempdir();
    let sock = temp.path().join("ipc.sock");
    let handle = daemon::run(
        DaemonConfig::new(0).with_local_auth(bsk::daemon::local_auth::LocalAuthMode::TrustLocal),
        Some(sock.clone()),
    )
    .await
    .unwrap();
    let state = handle.state();
    let ws_addr = handle.ws_addr();
    let info = DaemonInfo::now(
        std::process::id(),
        sock.clone(),
        ws_addr.port(),
        bsk::daemon::state::DAEMON_VERSION,
    );
    std::fs::write(
        temp.path().join("daemon.json"),
        serde_json::to_vec(&info).unwrap(),
    )
    .unwrap();

    let mut ws = connect_ext(ws_addr).await;
    do_handshake(&mut ws, TEST_EXT_ID).await;

    async fn recv_ws(ws: &mut Ws) -> Value {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match ws.next().await.unwrap().unwrap() {
                    Message::Text(text) => return serde_json::from_str::<Value>(&text).unwrap(),
                    Message::Ping(d) => ws.send(Message::Pong(d)).await.unwrap(),
                    other => panic!("unexpected ws message: {other:?}"),
                }
            }
        })
        .await
        .expect("ws frame timeout")
    }

    let run_bsk = |args: Vec<String>| {
        let home = temp.path().to_path_buf();
        tokio::spawn(async move {
            Command::new(env!("CARGO_BIN_EXE_bsk"))
                .env("BSK_HOME", &home)
                .env("BSK_AUTO_START", "0")
                .env("BSK_AUTO_UPDATE", "off")
                .env_remove("BSK_SESSION")
                .env_remove("BSK_SCOPE")
                .env_remove("CLAUDE_CODE_AGENT_ID")
                .env_remove("CODEX_THREAD_ID")
                .env_remove("ANTIGRAVITY_CONVERSATION_ID")
                .env_remove("CURSOR_TRACE_ID")
                .env_remove("DSH_SESSION_ID")
                .args(&args)
                .output()
                .await
                .unwrap()
        })
    };

    // 1. Open implicit session (`bsk open https://app.test/pay`) and inspect extension WS frames.
    let open_task = run_bsk(vec![
        "open".into(),
        "https://app.test/pay".into(),
        "--json".into(),
    ]);

    let start_req = recv_ws(&mut ws).await;
    assert_eq!(start_req["method"], "tool.session_start");
    ws.send(Message::Text(
        json!({ "id": start_req["id"], "result": { "agent_window_id": 301 } }).to_string(),
    ))
    .await
    .unwrap();

    let nav_req = recv_ws(&mut ws).await;
    assert_eq!(nav_req["method"], "tool.navigate");
    let sid = nav_req["params"]["session_id"].as_str().unwrap().to_owned();
    assert!(nav_req["operation_id"].is_string());
    assert_no_private_ipc_keys(&nav_req["params"], "ws_nav_params");
    ws.send(Message::Text(
        json!({
            "id": nav_req["id"],
            "result": { "tab_id": 11, "url": "https://app.test/pay", "final_url": "https://app.test/pay", "reached": "load" }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let ctx_1 = "33333333-3333-4333-8333-333333333331";
    let obs_1 = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
    let sync_req = recv_ws(&mut ws).await;
    assert_eq!(sync_req["method"], "tool.cooperate");
    ws.send(Message::Text(
        json!({
            "id": sync_req["id"],
            "result": {
                "tab_id": 11,
                "control_policy": "target",
                "kind": "baseline",
                "history_complete": true,
                "context_id": ctx_1,
                "observation_id": obs_1,
                "changes": [],
                "observation": {
                    "observation_id": obs_1,
                    "tab_id": 11,
                    "url": "https://app.test/pay",
                    "title": "Checkout",
                    "text": "@e1 button \"Place Order\"",
                    "ref_count": 1,
                    "truncated": false
                },
                "state": { "mode": "ready", "revision": 1 }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let open_out = open_task.await.unwrap();
    assert!(open_out.status.success());

    // 2. Verify raw local IPC `IpcEnvelope` wire format carries `meta` cleanly outside `params` and `result`.
    let raw_sync_task = {
        let sock = sock.clone();
        tokio::spawn(async move {
            let raw_req = json!({
                "id": "wire-check-1",
                "method": "tool.cooperate",
                "params": { "action": "sync" },
                "meta": {
                    "caller_scope": "default",
                    "return_scope_meta": true
                }
            });
            crate::support::send_raw_ipc(&sock, &raw_req).await
        })
    };
    let wire_ws_req = recv_ws(&mut ws).await;
    assert_eq!(wire_ws_req["method"], "tool.cooperate");
    assert_eq!(wire_ws_req["params"]["session_id"], sid);
    assert!(wire_ws_req["params"].get("_caller_scope").is_none());
    assert!(wire_ws_req["params"].get("_return_scope_meta").is_none());
    ws.send(Message::Text(
        json!({
            "id": wire_ws_req["id"],
            "result": {
                "tab_id": 11,
                "control_policy": "target",
                "kind": "unchanged",
                "history_complete": true,
                "previous_context_id": ctx_1,
                "previous_observation_id": obs_1,
                "context_id": ctx_1,
                "observation_id": obs_1,
                "changes": [],
                "state": { "mode": "ready", "revision": 1 }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let raw_resp = raw_sync_task.await.unwrap();
    assert_no_private_ipc_keys(&raw_resp["result"], "raw_ipc_result");
    assert_eq!(raw_resp["meta"]["scope_meta"]["session_id"], sid);
    assert_eq!(raw_resp["meta"]["scope_meta"]["short_ctx"], "c1");
    assert_eq!(raw_resp["meta"]["scope_meta"]["cache_reusable"], true);

    // 3. Mutating `bsk click @e1` triggers native confirm modal (`DialogPending`).
    let click_task = run_bsk(vec!["click".into(), "@e1".into(), "--json".into()]);
    let click_req = recv_ws(&mut ws).await;
    assert_eq!(click_req["method"], "tool.click");
    let click_op_id = click_req["operation_id"].as_str().unwrap().to_owned();
    assert_no_private_ipc_keys(&click_req["params"], "ws_click_params");
    let dlg = json!({
        "id": "dlg-confirm-1",
        "tab_id": 11,
        "type": "confirm",
        "message": "Confirm order?",
        "sequence": 1,
        "decision_deadline": 60000
    });
    ws.send(Message::Text(
        json!({
            "event": "dialog.changed",
            "payload": {
                "session_id": sid,
                "operation_id": click_op_id,
                "dialog": dlg
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let click_out = click_task.await.unwrap();
    assert!(
        !click_out.status.success(),
        "click should suspend with dialog_pending"
    );
    let click_err: Value = serde_json::from_slice(&click_out.stdout).unwrap();
    assert_eq!(click_err["code"], "dialog_pending");
    assert_eq!(click_err["data"]["operation_id"], click_op_id);

    // 4. Settle the dialog via top-level `bsk dialog accept dlg-confirm-1` + `bsk operation await <op_id>`.
    let accept_task = run_bsk(vec![
        "dialog".into(),
        "accept".into(),
        "dlg-confirm-1".into(),
    ]);
    let accept_req = recv_ws(&mut ws).await;
    assert_eq!(accept_req["method"], "tool.dialog_accept");
    ws.send(Message::Text(
        json!({
            "event": "dialog.changed",
            "payload": {
                "session_id": sid,
                "operation_id": click_op_id,
                "dialog": Value::Null
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    ws.send(Message::Text(
        json!({
            "id": accept_req["id"],
            "result": { "dialog": { "handled": "accepted" }, "effect_state": "committed" }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    assert!(accept_task.await.unwrap().status.success());

    // Extension finishes the suspended `tool.click`.
    ws.send(Message::Text(
        json!({
            "id": click_req["id"],
            "result": {
                "tab_id": 11,
                "x": 40.0,
                "y": 20.0,
                "effect_state": "committed",
                "javascript_dialogs": [{ "handled": "accepted" }]
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let await_out = run_bsk(vec![
        "operation".into(),
        "await".into(),
        click_op_id.clone(),
    ])
    .await
    .unwrap();
    assert!(
        await_out.status.success(),
        "operation await failed: {}",
        String::from_utf8_lossy(&await_out.stderr)
    );
    let await_json: Value = serde_json::from_slice(&await_out.stdout).unwrap();
    assert_no_private_ipc_keys(&await_json, "operation_await");
    assert_eq!(await_json["state"], "completed");

    // 5. Verify `run_logs` resolved in-place to `LoggedStep::Action` (zero `LoggedStep::Uncertain`)!
    let log_view = state.run_logs.read(&sid);
    assert!(
        !log_view
            .steps
            .iter()
            .any(|s| matches!(s, LoggedStep::Uncertain { .. })),
        "DialogPending operation resolved via operation_await must NOT stay Uncertain: {log_view:?}"
    );
    assert!(
        log_view.steps.iter().any(|s| matches!(
            s,
            LoggedStep::Action { action, .. } if action == "click"
        )),
        "expected LoggedStep::Action(click) in run_logs: {log_view:?}"
    );

    // 6. Verify `intent_wal` settled cleanly (`bsk ledger status --json` has 0 UNKNOWN entries,
    // and a follow-up mutating `bsk click @e1` succeeds without `uncertain_prior_effect`).
    let ledger_out = run_bsk(vec!["ledger".into(), "status".into(), "--json".into()])
        .await
        .unwrap();
    assert!(ledger_out.status.success());
    let ledger_json: Value = serde_json::from_slice(&ledger_out.stdout).unwrap();
    assert_eq!(ledger_json["frozen"], false);
    assert_eq!(
        ledger_json["pending_unknown"].as_array().unwrap().len(),
        0,
        "intent_wal must have zero UNKNOWN entries after dialog settlement: {ledger_json}"
    );

    let second_click_task = run_bsk(vec!["click".into(), "@e1".into(), "--json".into()]);
    let second_click_req = recv_ws(&mut ws).await;
    assert_eq!(second_click_req["method"], "tool.click");
    ws.send(Message::Text(
        json!({
            "id": second_click_req["id"],
            "result": { "tab_id": 11, "x": 40.0, "y": 20.0, "effect_state": "committed" }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    assert!(second_click_task.await.unwrap().status.success());

    // 7. Also verify `scopes` reconciliation (`active_tab_id` + `scope_meta`) when a dialog-gated
    // `tool.tab_select` suspends on `beforeunload` and settles via `operation_await`.
    let select_sock = sock.clone();
    let select_sid = sid.clone();
    let select_task = tokio::spawn(async move {
        IpcClient::connect(&select_sock)
            .await
            .unwrap()
            .call_with_id::<_, Value>(
                "tab-select-dlg".into(),
                Method::ToolTabSelect,
                Some(json!({ "session_id": select_sid, "tab_id": 22 })),
                Duration::from_secs(5),
            )
            .await
            .unwrap()
    });
    let select_req = recv_ws(&mut ws).await;
    assert_eq!(select_req["method"], "tool.tab_select");
    let select_op_id = select_req["operation_id"].as_str().unwrap().to_owned();
    ws.send(Message::Text(
        json!({
            "event": "dialog.changed",
            "payload": {
                "session_id": sid,
                "operation_id": select_op_id,
                "dialog": {
                    "id": "dlg-beforeunload",
                    "tab_id": 11,
                    "type": "beforeunload",
                    "message": "Leave site?",
                    "sequence": 2,
                    "decision_deadline": 60000
                }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let select_err = select_task.await.unwrap().unwrap_err();
    assert_eq!(select_err.code, ErrorCode::DialogPending);

    // Settle the beforeunload dialog via top-level `bsk dialog accept dlg-beforeunload`
    // so `ws.rs` processes `dialog.changed: null` (transitioning `Progress::Dialog` ->
    // `Progress::Running`) strictly before `ToolOperationAwait` runs.
    let accept_beforeunload = run_bsk(vec![
        "dialog".into(),
        "accept".into(),
        "dlg-beforeunload".into(),
    ]);
    let accept_select_req = recv_ws(&mut ws).await;
    assert_eq!(accept_select_req["method"], "tool.dialog_accept");
    ws.send(Message::Text(
        json!({
            "event": "dialog.changed",
            "payload": { "session_id": sid, "operation_id": select_op_id, "dialog": Value::Null }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    ws.send(Message::Text(
        json!({
            "id": accept_select_req["id"],
            "result": { "dialog": { "handled": "accepted" }, "effect_state": "committed" }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    assert!(accept_beforeunload.await.unwrap().status.success());

    ws.send(Message::Text(
        json!({
            "id": select_req["id"],
            "result": { "tab_id": 22, "window_id": 301 }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    let (await_res, _) = IpcClient::connect(&sock)
        .await
        .unwrap()
        .call_envelope::<_, Value>(
            "await-tab-select",
            Method::ToolOperationAwait,
            Some(json!({
                "session_id": sid,
                "operation_id": select_op_id,
                "wait_ms": 2000
            })),
            IpcRequestMeta {
                caller_scope: Some("default".into()),
                return_scope_meta: true,
                ..Default::default()
            },
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    assert_eq!(await_res.unwrap()["state"], "completed");
    assert_eq!(
        state.scopes.active_tab_id(&SessionId(sid.clone())),
        Some(22),
        "tab_select completing after DialogPending must update scopes.active_tab_id"
    );

    handle.shutdown().await;
}

/// Counterexample D:
/// 1) With `CODEX_THREAD_ID` set, `bsk mcp` and `bsk` CLI share the same `agent:codex:...`
///    session without opening a second window, and `bsk mcp` `stdio` EOF does NOT kill the
///    shared host-agent session.
/// 2) Without host env vars, `bsk mcp` uses an exclusive transient `mcp:<pid>:<nonce>` scope and
///    immediately stops & tears down its orphan session on `stdio` EOF (without touching the
///    shared host-agent session).
/// 3) Unified `DaemonState::teardown_session` fixes:
///    - idle-timeout teardown clears `dialog_operations` and preserves `"session_idle_timeout"`
///      across subsequent `purge_sessions_of_browser` (`"browser_disconnected"`),
///    - unclaimed `session_requests::cleanup` clears `dialog_operations`, `scopes`, and `intent_wal`,
///    - >256 transient scopes evict inactive tombstones and idle `start_locks` at 256 while keeping
///      active bound scopes intact.
#[tokio::test]
async fn counterexample_d_host_scope_sharing_mcp_eof_reap_unified_teardown_and_lru_cap() {
    let ctx_uuid = "44444444-4444-4444-8444-444444444444";
    let obs_uuid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    let env = IsolatedEnv::start(move |req| match &req.method {
        Method::ToolNavigate => ResponseBody::Ok(json!({
            "tab_id": 5,
            "url": "https://app.test/shared",
            "final_url": "https://app.test/shared",
            "reached": "load"
        })),
        Method::ToolCooperate => ResponseBody::Ok(json!({
            "tab_id": 5,
            "control_policy": "target",
            "kind": "baseline",
            "history_complete": true,
            "context_id": ctx_uuid,
            "observation_id": obs_uuid,
            "changes": [],
            "observation": {
                "observation_id": obs_uuid,
                "tab_id": 5,
                "url": "https://app.test/shared",
                "title": "Shared Workspace",
                "text": "@e1 button \"Run\"",
                "ref_count": 1,
                "truncated": false
            },
            "state": { "mode": "ready", "revision": 1 }
        })),
        other => panic!("unexpected method {other:?}"),
    })
    .await;
    let state = env.handle.state();

    // --- Part 1: Host-agent env var (`CODEX_THREAD_ID`) shares session across `bsk mcp` + `bsk` CLI ---
    let host_env = &[("CODEX_THREAD_ID", "codex-thread-wave3a")];
    let mut shared_mcp = McpProcess::spawn(env.home.path(), host_env).await;
    let (is_err, open_reply) = shared_mcp
        .call_tool(
            "bsk_session",
            json!({ "action": "open", "url": "https://app.test/shared" }),
        )
        .await;
    assert!(!is_err, "mcp open failed: {open_reply}");
    let shared_sid = open_reply["session_id"].as_str().unwrap().to_owned();

    let reqs_after_mcp_open = env.take_requests();
    assert_eq!(
        reqs_after_mcp_open
            .iter()
            .filter(|r| r.method == Method::ToolSessionStart)
            .count(),
        1
    );

    // Run `bsk sync --json` CLI in the same `CODEX_THREAD_ID` without `--session` / `--scope`:
    // must reuse `shared_sid` without starting a second window!
    let cli_sync = env.run_bsk(&["sync", "--json"], host_env).await;
    assert!(
        cli_sync.status.success(),
        "cli sync failed: {}",
        String::from_utf8_lossy(&cli_sync.stderr)
    );
    let cli_sync_json: Value = serde_json::from_slice(&cli_sync.stdout).unwrap();
    assert_eq!(cli_sync_json["session_id"], shared_sid);
    assert_eq!(
        env.take_requests()
            .iter()
            .filter(|r| r.method == Method::ToolSessionStart)
            .count(),
        0,
        "CLI in same host agent thread must share session without opening a second window"
    );

    // Close `shared_mcp` stdin (EOF): shared host-agent session MUST survive!
    let shared_exit = shared_mcp.close_stdin_and_wait().await;
    assert!(shared_exit.success());
    assert!(
        state.sessions.get(&SessionId(shared_sid.clone())).is_some(),
        "closing MCP stdio must NOT kill a shared host-agent session"
    );
    assert_eq!(
        env.take_requests()
            .iter()
            .filter(|r| r.method == Method::ToolSessionStop)
            .count(),
        0
    );

    // --- Part 2: Isolated `bsk mcp` (no host env vars) immediately reaps orphan session on EOF ---
    let mut transient_mcp = McpProcess::spawn(env.home.path(), &[]).await;
    let (is_err, trans_open) = transient_mcp
        .call_tool(
            "bsk_session",
            json!({ "action": "open", "url": "https://app.test/shared" }),
        )
        .await;
    assert!(!is_err, "transient mcp open failed: {trans_open}");
    let transient_sid = trans_open["session_id"].as_str().unwrap().to_owned();
    assert_ne!(transient_sid, shared_sid);
    assert!(
        state
            .sessions
            .get(&SessionId(transient_sid.clone()))
            .is_some()
    );
    let _ = env.take_requests();

    // Drop `transient_mcp` stdin (EOF) -> must immediately stop & tear down `transient_sid`!
    let trans_exit = transient_mcp.close_stdin_and_wait().await;
    assert!(trans_exit.success());
    assert!(
        state
            .sessions
            .get(&SessionId(transient_sid.clone()))
            .is_none(),
        "isolated transient MCP session must be reaped immediately on stdio EOF"
    );
    assert!(
        state.sessions.get(&SessionId(shared_sid.clone())).is_some(),
        "reaping transient MCP session must leave shared host-agent session untouched"
    );
    let stop_reqs = env.take_requests();
    assert_eq!(
        stop_reqs
            .iter()
            .filter(|r| r.method == Method::ToolSessionStop)
            .count(),
        1,
        "expected tool.session_stop on transient MCP EOF"
    );

    // --- Part 3: Idle-timeout teardown clears `dialog_operations` and preserves reason across `BrowserGone` ---
    let (idle_res, _) = IpcClient::connect(&env.sock)
        .await
        .unwrap()
        .call_envelope::<_, Value>(
            "idle-start",
            Method::SessionStart,
            Some(json!({})),
            IpcRequestMeta {
                caller_scope: Some("scope:idle-victim".into()),
                bind_scope: true,
                ..Default::default()
            },
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    let idle_sid = SessionId(idle_res.unwrap()["session_id"].as_str().unwrap().to_owned());
    let idle_op = state
        .dialog_operations
        .register(&idle_sid.0, "idle-rpc", Method::ToolClick)
        .expect("register dialog op on idle session");

    assert!(state.teardown_session(
        &idle_sid,
        bsk_protocol::RpcErrorReason::SessionIdleTimeout.as_str()
    ));
    assert!(
        state
            .dialog_operations
            .get(&idle_sid.0, &idle_op.id)
            .is_none(),
        "teardown_session(session_idle_timeout) must remove dialog_operations"
    );
    // Simulate subsequent browser disconnect attempting to purge sessions of that browser:
    // the original `session_idle_timeout` tombstone reason must NOT be overwritten!
    assert!(!state.teardown_session(
        &idle_sid,
        bsk_protocol::RpcErrorReason::BrowserDisconnected.as_str()
    ));
    assert_eq!(
        state.sessions.end_info(&idle_sid).unwrap().reason,
        bsk_protocol::RpcErrorReason::SessionIdleTimeout.as_str(),
        "subsequent teardown must preserve original session_idle_timeout reason"
    );

    // --- Part 4: Unclaimed `SessionStartTracked` cleanup clears `dialog_operations`, `scopes`, and `intent_wal` ---
    let expiry_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
        + 60_000;
    let request_id = format!("{expiry_ms}:{}", uuid::Uuid::new_v4());
    let _ = IpcClient::connect(&env.sock)
        .await
        .unwrap()
        .call_with_id::<_, Value>(
            "prep-unclaimed".into(),
            Method::SessionRequest,
            Some(json!({
                "request_id": request_id,
                "action": "prepare"
            })),
            Duration::from_secs(5),
        )
        .await
        .unwrap()
        .unwrap();
    let (tracked_res, _) = IpcClient::connect(&env.sock)
        .await
        .unwrap()
        .call_envelope::<_, Value>(
            "start-unclaimed",
            Method::SessionStartTracked,
            Some(json!({
                "request_id": request_id
            })),
            IpcRequestMeta {
                caller_scope: Some("scope:unclaimed-victim".into()),
                bind_scope: true,
                ..Default::default()
            },
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    let unclaimed_sid = SessionId(
        tracked_res.unwrap()["session_id"]
            .as_str()
            .unwrap()
            .to_owned(),
    );
    let unclaimed_op = state
        .dialog_operations
        .register(&unclaimed_sid.0, "unclaimed-rpc", Method::ToolEvaluate)
        .unwrap();
    assert!(
        state
            .scopes
            .active_binding("scope:unclaimed-victim", &state.sessions)
            .is_some()
    );

    let cancel_reply = IpcClient::connect(&env.sock)
        .await
        .unwrap()
        .call_with_id::<_, Value>(
            "cancel-unclaimed".into(),
            Method::SessionRequest,
            Some(json!({
                "request_id": request_id,
                "action": "cancel"
            })),
            Duration::from_secs(5),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cancel_reply["state"], "closed");

    assert!(state.sessions.get(&unclaimed_sid).is_none());
    assert!(
        state
            .scopes
            .active_binding("scope:unclaimed-victim", &state.sessions)
            .is_none(),
        "unclaimed session cleanup must unbind scopes"
    );
    assert!(
        state
            .dialog_operations
            .get(&unclaimed_sid.0, &unclaimed_op.id)
            .is_none(),
        "unclaimed session cleanup must clear dialog_operations"
    );

    // --- Part 5: >256 transient scopes evict inactive tombstones & idle start_locks at 256 ---
    let browser_id = state
        .sessions
        .get(&SessionId(shared_sid.clone()))
        .unwrap()
        .browser_id;
    for idx in 0..300 {
        let transient_scope = format!("mcp:99999:nonce-{idx}");
        let _lock = state.scopes.scope_start_lock(&transient_scope);
        drop(_lock);
        let fake_sid = SessionId(format!("t{idx:03}"));
        state.scopes.bind_scope(
            &transient_scope,
            fake_sid.clone(),
            browser_id.clone(),
            false,
        );
        state.scopes.on_session_ended(
            &fake_sid,
            bsk_protocol::RpcErrorReason::SessionStopped.as_str(),
        );
    }
    assert!(
        state.scopes.inactive_scope_count() <= 256,
        "inactive scope tombstones exceeded 256 cap: {}",
        state.scopes.inactive_scope_count()
    );
    assert!(
        state.scopes.start_lock_count() <= 256,
        "idle start_locks exceeded 256 cap: {}",
        state.scopes.start_lock_count()
    );
    assert!(
        state
            .scopes
            .active_binding("agent:codex:codex-thread-wave3a", &state.sessions)
            .is_some(),
        "256-cap LRU eviction must never evict active bound scopes"
    );

    let _ = HashMap::<String, String>::new();
    env.shutdown().await;
}

/// Counterexample E:
/// 1) Truncated `target`-policy text `delta` (`--max-tokens 150`, `truncated: true`, `grown == 0`)
///    patches `last_vom` in-place and preserves `truncated: true` + `next_cursor` across both
///    `--match-text` on the delta frame and a subsequent `unchanged` `--max-tokens 150` sync.
/// 2) Whitespace-collapsed `target` text `delta` (`observation_patch: { lines: [] }, changes: []`)
///    preserves `last_vom` instead of wiping it.
/// 3) Abrupt `bsk mcp` `stdio` read error (`ConnectionReset` via TCP `SO_LINGER=0` RST on stdin,
///    NOT clean 0-byte EOF) still reaps its exclusive transient `mcp:<pid>:<nonce>` session.
/// 4) A suspended `DialogOperation` (`tool.cooperate` sync) completing *after* `teardown_session`
///    does NOT resurrect a zombie `SessionContextSlot` in `ImplicitScopeRegistry`.
#[tokio::test]
async fn counterexample_e_truncated_delta_whitespace_delta_abrupt_mcp_rst_and_late_teardown_liveness()
 {
    let temp = crate::support::short_tempdir();
    let sock = temp.path().join("ipc.sock");
    let handle = daemon::run(
        DaemonConfig::new(0).with_local_auth(bsk::daemon::local_auth::LocalAuthMode::TrustLocal),
        Some(sock.clone()),
    )
    .await
    .unwrap();
    let state = handle.state();
    let ws_addr = handle.ws_addr();
    let info = DaemonInfo::now(
        std::process::id(),
        sock.clone(),
        ws_addr.port(),
        bsk::daemon::state::DAEMON_VERSION,
    );
    std::fs::write(
        temp.path().join("daemon.json"),
        serde_json::to_vec(&info).unwrap(),
    )
    .unwrap();

    let mut ws = connect_ext(ws_addr).await;
    do_handshake(&mut ws, TEST_EXT_ID).await;

    async fn recv_ws(ws: &mut Ws) -> Value {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match ws.next().await.unwrap().unwrap() {
                    Message::Text(text) => return serde_json::from_str::<Value>(&text).unwrap(),
                    Message::Ping(d) => ws.send(Message::Pong(d)).await.unwrap(),
                    other => panic!("unexpected ws message: {other:?}"),
                }
            }
        })
        .await
        .expect("ws frame timeout")
    }

    let run_bsk = |args: Vec<String>| {
        let home = temp.path().to_path_buf();
        tokio::spawn(async move {
            Command::new(env!("CARGO_BIN_EXE_bsk"))
                .env("BSK_HOME", &home)
                .env("BSK_AUTO_START", "0")
                .env("BSK_AUTO_UPDATE", "off")
                .env_remove("BSK_SESSION")
                .env_remove("BSK_SCOPE")
                .env_remove("CLAUDE_CODE_AGENT_ID")
                .env_remove("CODEX_THREAD_ID")
                .env_remove("ANTIGRAVITY_CONVERSATION_ID")
                .env_remove("CURSOR_TRACE_ID")
                .env_remove("DSH_SESSION_ID")
                .args(&args)
                .output()
                .await
                .unwrap()
        })
    };

    // --- Parts 1 & 2: Truncated `--max-tokens 150` text `delta` + whitespace-collapsed empty `delta` ---
    let ctx_1 = "55555555-5555-4555-8555-555555555551";
    let obs_1 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
    let obs_2 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee2";
    let obs_3 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee3";
    let obs_4 = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee4";

    let open_task = run_bsk(vec![
        "open".into(),
        "https://app.test/feed".into(),
        "--json".into(),
    ]);
    let start_req = recv_ws(&mut ws).await;
    assert_eq!(start_req["method"], "tool.session_start");
    ws.send(Message::Text(
        json!({ "id": start_req["id"], "result": { "agent_window_id": 401 } }).to_string(),
    ))
    .await
    .unwrap();
    let nav_req = recv_ws(&mut ws).await;
    assert_eq!(nav_req["method"], "tool.navigate");
    ws.send(Message::Text(
        json!({
            "id": nav_req["id"],
            "result": { "tab_id": 31, "url": "https://app.test/feed", "final_url": "https://app.test/feed", "reached": "load" }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let init_sync_req = recv_ws(&mut ws).await;
    ws.send(Message::Text(
        json!({
            "id": init_sync_req["id"],
            "result": {
                "tab_id": 31,
                "control_policy": "target",
                "kind": "baseline",
                "history_complete": true,
                "context_id": ctx_1,
                "observation_id": obs_1,
                "changes": [],
                "observation": {
                    "observation_id": obs_1,
                    "tab_id": 31,
                    "url": "https://app.test/feed",
                    "title": "Feed",
                    "text": "@e1 heading \"Orders\"\n@e2 status \"Count: 1\"\n@e3 region \"Below Fold\"",
                    "ref_count": 3,
                    "truncated": false
                },
                "state": { "mode": "ready", "revision": 1 }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    assert!(open_task.await.unwrap().status.success());

    // Step 1a: `bsk sync --max-tokens 150 --json` establishes truncated baseline (`cur-150`).
    let trunc_base_task = run_bsk(vec![
        "sync".into(),
        "--max-tokens".into(),
        "150".into(),
        "--json".into(),
    ]);
    let trunc_base_req = recv_ws(&mut ws).await;
    assert_eq!(trunc_base_req["params"]["max_tokens"], 150);
    ws.send(Message::Text(
        json!({
            "id": trunc_base_req["id"],
            "result": {
                "tab_id": 31,
                "control_policy": "target",
                "kind": "baseline",
                "baseline_reason": "token_budget_changed",
                "history_complete": true,
                "context_id": ctx_1,
                "observation_id": obs_2,
                "changes": [],
                "observation": {
                    "observation_id": obs_2,
                    "tab_id": 31,
                    "url": "https://app.test/feed",
                    "title": "Feed",
                    "text": "@e1 heading \"Orders\"\n@e2 status \"Count: 1\"",
                    "ref_count": 3,
                    "truncated": true,
                    "next_cursor": "cur-150"
                },
                "state": { "mode": "ready", "revision": 1 }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let trunc_base_out = trunc_base_task.await.unwrap();
    assert!(trunc_base_out.status.success());

    // Step 1b: Equal-token text `delta` above the cutoff (`Count: 1` -> `Count: 2`) under `--max-tokens 150 --match-text "Count: 2"`.
    let trunc_delta_task = run_bsk(vec![
        "sync".into(),
        "--max-tokens".into(),
        "150".into(),
        "--match-text".into(),
        "Count: 2".into(),
        "--json".into(),
    ]);
    let trunc_delta_req = recv_ws(&mut ws).await;
    assert_eq!(trunc_delta_req["params"]["max_tokens"], 150);
    ws.send(Message::Text(
        json!({
            "id": trunc_delta_req["id"],
            "result": {
                "tab_id": 31,
                "control_policy": "target",
                "kind": "delta",
                "history_complete": true,
                "previous_context_id": ctx_1,
                "previous_observation_id": obs_2,
                "context_id": ctx_1,
                "observation_id": obs_3,
                "observation_patch": {
                    "lines": [
                        {
                            "line": 2,
                            "previous": "@e2 status \"Count: 1\"",
                            "text": "@e2 status \"Count: 2\""
                        }
                    ]
                },
                "changes": [
                    {
                        "frame_id": 0,
                        "kind": "text",
                        "id": "@e2",
                        "label": "status",
                        "previous_value": "Count: 1",
                        "value": "Count: 2",
                        "lines": [2]
                    }
                ],
                "state": { "mode": "ready", "revision": 2 }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let trunc_delta_out = trunc_delta_task.await.unwrap();
    assert!(trunc_delta_out.status.success());
    let trunc_delta_json: Value = serde_json::from_slice(&trunc_delta_out.stdout).unwrap();
    assert!(
        trunc_delta_json["observation"]["text"]
            .as_str()
            .unwrap()
            .contains("Count: 2"),
        "truncated text delta with matching max_tokens must patch last_vom: {trunc_delta_json}"
    );
    assert_eq!(trunc_delta_json["truncated"], true);
    assert_eq!(trunc_delta_json["next_cursor"], "cur-150");

    // Step 1c: Follow-up `unchanged` `--max-tokens 150` still hydrates patched VOM + truncation metadata.
    let trunc_unchanged_task = run_bsk(vec![
        "sync".into(),
        "--max-tokens".into(),
        "150".into(),
        "--json".into(),
    ]);
    let trunc_unchanged_req = recv_ws(&mut ws).await;
    ws.send(Message::Text(
        json!({
            "id": trunc_unchanged_req["id"],
            "result": {
                "tab_id": 31,
                "control_policy": "target",
                "kind": "unchanged",
                "history_complete": true,
                "previous_context_id": ctx_1,
                "previous_observation_id": obs_3,
                "context_id": ctx_1,
                "observation_id": obs_3,
                "changes": [],
                "state": { "mode": "ready", "revision": 2 }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let trunc_unchanged_out = trunc_unchanged_task.await.unwrap();
    assert!(trunc_unchanged_out.status.success());
    let trunc_unchanged_json: Value = serde_json::from_slice(&trunc_unchanged_out.stdout).unwrap();
    assert_eq!(
        trunc_unchanged_json["observation"]["text"],
        "@e1 heading \"Orders\"\n@e2 status \"Count: 2\""
    );
    assert_eq!(trunc_unchanged_json["truncated"], true);
    assert_eq!(trunc_unchanged_json["next_cursor"], "cur-150");

    // Step 2: Whitespace-collapsed `delta` (`observation_patch: { lines: [] }, changes: []`) preserves `last_vom`.
    let ws_collapse_task = run_bsk(vec![
        "sync".into(),
        "--max-tokens".into(),
        "150".into(),
        "--match-text".into(),
        "Count: 2".into(),
        "--json".into(),
    ]);
    let ws_collapse_req = recv_ws(&mut ws).await;
    ws.send(Message::Text(
        json!({
            "id": ws_collapse_req["id"],
            "result": {
                "tab_id": 31,
                "control_policy": "target",
                "kind": "delta",
                "history_complete": true,
                "previous_context_id": ctx_1,
                "previous_observation_id": obs_3,
                "context_id": ctx_1,
                "observation_id": obs_4,
                "observation_patch": { "lines": [] },
                "changes": [],
                "state": { "mode": "ready", "revision": 3 }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let ws_collapse_out = ws_collapse_task.await.unwrap();
    assert!(ws_collapse_out.status.success());
    let ws_collapse_json: Value = serde_json::from_slice(&ws_collapse_out.stdout).unwrap();
    assert!(
        ws_collapse_json["observation"]["text"]
            .as_str()
            .unwrap()
            .contains("Count: 2"),
        "whitespace-collapsed empty text delta must preserve last_vom: {ws_collapse_json}"
    );
    assert_eq!(ws_collapse_json["truncated"], true);

    // --- Part 3 (Unix): Abrupt TCP `RST` (`ConnectionReset`) on `bsk mcp` stdin still reaps transient session ---
    #[cfg(unix)]
    {
        let tcp_listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let tcp_addr = tcp_listener.local_addr().unwrap();
        let parent_sock = tokio::net::TcpSocket::new_v4().unwrap();
        let mut parent_tx = parent_sock.connect(tcp_addr).await.unwrap();
        let (child_rx_std, _) = tcp_listener.accept().unwrap();
        let child_stdin_fd = std::os::fd::OwnedFd::from(child_rx_std);

        let mut mcp_child = Command::new(env!("CARGO_BIN_EXE_bsk"))
            .arg("mcp")
            .env("BSK_HOME", temp.path())
            .env("BSK_AUTO_START", "0")
            .env("BSK_AUTO_UPDATE", "off")
            .env_remove("BSK_CANCEL_ON_STDIN_CLOSE")
            .env_remove("BSK_SESSION")
            .env_remove("BSK_SCOPE")
            .env_remove("CLAUDE_CODE_AGENT_ID")
            .env_remove("CODEX_THREAD_ID")
            .env_remove("ANTIGRAVITY_CONVERSATION_ID")
            .env_remove("CURSOR_TRACE_ID")
            .env_remove("DSH_SESSION_ID")
            .stdin(Stdio::from(child_stdin_fd))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .expect("spawn bsk mcp with tcp stdin");
        let mut mcp_stdout = BufReader::new(mcp_child.stdout.take().expect("mcp stdout"));

        parent_tx
            .write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-11-25\",\"capabilities\":{},\"clientInfo\":{\"name\":\"rst-test\",\"version\":\"1.0\"}}}\n",
            )
            .await
            .unwrap();
        let mut init_line = String::new();
        mcp_stdout.read_line(&mut init_line).await.unwrap();
        assert!(init_line.contains("\"protocolVersion\""));

        parent_tx
            .write_all(
                b"{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/call\",\"params\":{\"name\":\"bsk_session\",\"arguments\":{\"action\":\"start\"}}}\n",
            )
            .await
            .unwrap();
        let mcp_start_req = recv_ws(&mut ws).await;
        assert_eq!(mcp_start_req["method"], "tool.session_start");
        ws.send(Message::Text(
            json!({ "id": mcp_start_req["id"], "result": { "agent_window_id": 402 } }).to_string(),
        ))
        .await
        .unwrap();
        let mut start_line = String::new();
        mcp_stdout.read_line(&mut start_line).await.unwrap();
        let start_rpc: Value = serde_json::from_str(start_line.trim()).unwrap();
        let start_payload: Value =
            serde_json::from_str(start_rpc["result"]["content"][0]["text"].as_str().unwrap())
                .unwrap();
        let rst_sid = start_payload["session_id"].as_str().unwrap().to_owned();
        assert!(state.sessions.get(&SessionId(rst_sid.clone())).is_some());

        // Write an unterminated fragment so `read_message` blocks mid-line, then trigger TCP RST (`SO_LINGER=0`)!
        parent_tx.write_all(b"{\"jsonrpc\":\"2.0\"").await.unwrap();
        parent_tx.set_zero_linger().unwrap();
        drop(parent_tx);

        // `bsk mcp` must immediately invoke `tool.session_stop` to reap `rst_sid` before exiting on I/O error!
        let mcp_stop_req = recv_ws(&mut ws).await;
        assert_eq!(mcp_stop_req["method"], "tool.session_stop");
        assert_eq!(mcp_stop_req["params"]["session_id"], rst_sid);
        ws.send(Message::Text(
            json!({ "id": mcp_stop_req["id"], "result": {} }).to_string(),
        ))
        .await
        .unwrap();

        let mcp_out = tokio::time::timeout(Duration::from_secs(5), mcp_child.wait_with_output())
            .await
            .unwrap()
            .unwrap();
        assert!(
            !mcp_out.status.success(),
            "expected non-zero exit on stdin ConnectionReset, got success"
        );
        assert!(
            state.sessions.get(&SessionId(rst_sid.clone())).is_none(),
            "transient MCP session must be reaped even when stdin fails with ConnectionReset"
        );
    }

    // --- Part 4: Suspended `DialogOperation` completing AFTER `teardown_session` must NOT resurrect zombie scope slot ---
    let late_sock = sock.clone();
    let late_start_task = tokio::spawn(async move {
        IpcClient::connect(&late_sock)
            .await
            .unwrap()
            .call_envelope::<_, Value>(
                "late-start",
                Method::SessionStart,
                Some(json!({})),
                IpcRequestMeta {
                    caller_scope: Some("scope:late-dialog".into()),
                    bind_scope: true,
                    ..Default::default()
                },
                Duration::from_secs(5),
            )
            .await
            .unwrap()
    });
    let late_ws_start = recv_ws(&mut ws).await;
    assert_eq!(late_ws_start["method"], "tool.session_start");
    ws.send(Message::Text(
        json!({ "id": late_ws_start["id"], "result": { "agent_window_id": 403 } }).to_string(),
    ))
    .await
    .unwrap();
    let (late_start_res, _) = late_start_task.await.unwrap();
    let late_sid = late_start_res.unwrap()["session_id"]
        .as_str()
        .unwrap()
        .to_owned();

    let late_sync_sock = sock.clone();
    let late_sync_sid = late_sid.clone();
    let late_sync_task = tokio::spawn(async move {
        IpcClient::connect(&late_sync_sock)
            .await
            .unwrap()
            .call_with_id::<_, Value>(
                "late-coop-sync".into(),
                Method::ToolCooperate,
                Some(json!({ "session_id": late_sync_sid, "action": "sync" })),
                Duration::from_secs(5),
            )
            .await
            .unwrap()
    });
    let late_sync_ws = recv_ws(&mut ws).await;
    assert_eq!(late_sync_ws["method"], "tool.cooperate");
    let late_op_id = late_sync_ws["operation_id"].as_str().unwrap().to_owned();
    ws.send(Message::Text(
        json!({
            "event": "dialog.changed",
            "payload": {
                "session_id": late_sid,
                "operation_id": late_op_id,
                "dialog": {
                    "id": "dlg-late-1",
                    "tab_id": 77,
                    "type": "alert",
                    "message": "Hold sync",
                    "sequence": 1,
                    "decision_deadline": 60000
                }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    let late_sync_err = late_sync_task.await.unwrap().unwrap_err();
    assert_eq!(late_sync_err.code, ErrorCode::DialogPending);
    let late_op = state
        .dialog_operations
        .get(&late_sid, &late_op_id)
        .expect("dialog operation registered before teardown");

    // Clear the modal on the WS stream BEFORE tearing down `late_sid` so `late_op`
    // transitions to `Progress::Running` (ordered ahead of `stop_late_ws` on the single WS).
    ws.send(Message::Text(
        json!({
            "event": "dialog.changed",
            "payload": {
                "session_id": late_sid,
                "operation_id": late_op_id,
                "dialog": Value::Null
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();

    // Tear down `late_sid` BEFORE the suspended `tool.cooperate` WS call finishes!
    let stop_late_sock = sock.clone();
    let stop_late_sid = late_sid.clone();
    let stop_late_task = tokio::spawn(async move {
        IpcClient::connect(&stop_late_sock)
            .await
            .unwrap()
            .call_with_id::<_, Value>(
                "stop-late".into(),
                Method::SessionStop,
                Some(json!({ "session_id": stop_late_sid, "all": false })),
                Duration::from_secs(5),
            )
            .await
            .unwrap()
            .unwrap()
    });
    let stop_late_ws = recv_ws(&mut ws).await;
    assert_eq!(stop_late_ws["method"], "tool.session_stop");
    ws.send(Message::Text(
        json!({ "id": stop_late_ws["id"], "result": {} }).to_string(),
    ))
    .await
    .unwrap();
    let _ = stop_late_task.await.unwrap();
    assert!(state.sessions.get(&SessionId(late_sid.clone())).is_none());
    let tracked_after_teardown = state.scopes.tracked_session_count();

    // Now the extension delivers the late completion frame for the suspended `tool.cooperate`!
    ws.send(Message::Text(
        json!({
            "id": late_sync_ws["id"],
            "result": {
                "tab_id": 77,
                "control_policy": "target",
                "kind": "baseline",
                "history_complete": true,
                "context_id": "66666666-6666-4666-8666-666666666666",
                "observation_id": "ffffffff-ffff-4fff-8fff-ffffffffffff",
                "changes": [],
                "observation": {
                    "observation_id": "ffffffff-ffff-4fff-8fff-ffffffffffff",
                    "tab_id": 77,
                    "url": "https://app.test/zombie",
                    "title": "Zombie",
                    "text": "@e1 button \"Zombie\"",
                    "ref_count": 1,
                    "truncated": false
                },
                "state": { "mode": "ready", "revision": 1 }
            }
        })
        .to_string(),
    ))
    .await
    .unwrap();
    // Deterministic happens-before barrier: `work.finish(body)` inside the spawned
    // `DialogOperation` task runs strictly AFTER `reconcile_completed_tool_rpc`.
    let settled = late_op.await_result(5_000).await;
    assert!(
        matches!(settled, ResponseBody::Ok(ref v) if v["state"] == "completed"),
        "expected late DialogOperation to settle cleanly, got {settled:?}"
    );

    assert_eq!(
        state.scopes.tracked_session_count(),
        tracked_after_teardown,
        "late DialogOperation completion after teardown_session must NOT resurrect a zombie SessionContextSlot"
    );
    assert_eq!(
        state.scopes.active_tab_id(&SessionId(late_sid)),
        None,
        "torn-down session must have no active_tab_id in scopes"
    );

    handle.shutdown().await;
}

/// Counterexample F (Bidirectional Rolling-Upgrade Wire Compatibility):
/// - Scenario A (`Old 2.0 CLI/MCP -> New Wave 3A Daemon`):
///   An already-running pre-envelope `"2.0"` `bsk mcp` / CLI sends raw `Frame` lines
///   with legacy `_caller_scope`, `_bind_scope`, `_reuse_or_start_scope`,
///   `_explicit_incognito`, and `_return_scope_meta` inside `params` (no `"meta"`).
///   1) Calls route to the caller's bound scope rather than falling back to `"default"`
///      (even when `"default"` is actively bound to a distractor session!).
///   2) Extension WS frames receive zero `_...` scope keys.
///   3) `tool.cooperate(action="sync")` echoes `_scope_meta` in-band with `meta`
///      omitted on wire, suppresses `cache_reusable` on slim `delta` replies so old
///      `"2.0"` CLI never hydrates full-page VOM onto a slim delta, and hydrates the
///      daemon-patched VOM on the subsequent `unchanged` reply.
///   4) When a frame carries BOTH non-empty `"meta"` AND legacy `_caller_scope`,
///      `"meta"` wins unconditionally and legacy keys are stripped.
/// - Scenario B (`New Wave 3A CLI & MCP -> Pre-Envelope 2.0 Daemon` + live upgrade/rollback
///   + `ipc::serve` `RpcHandler` / `full_handler` envelope bridge):
///   1) Against a pre-envelope `"2.0"` daemon (`daemon.json` with `protocol_version: "2.0"`
///      and no `ipc_envelope`, plus `system.status` without `ipc_envelope`) — where `main`'s
///      `bsk_protocol::Frame` `FrameVisitor` would silently ignore any wire `"meta"` field and
///      lose scope directives — both optimistic `bsk` CLI (`bsk sync --json`) and a long-lived
///      `bsk mcp` subprocess omit wire `"meta"`, send legacy `_...` keys, and lift in-band
///      `_scope_meta` without leaking `_scope_meta` into outputs.
///   2) Once the daemon on the same `sock_path` upgrades to `ipc_envelope: true`, the
///      running `bsk mcp` immediately switches to native out-of-band `IpcEnvelope` `meta`.
///   3) If the daemon on the same `sock_path` rolls back to a legacy `daemon.json` lacking
///      `protocol_version` (`ipc_envelope: false`), `bsk mcp` `stdio` EOF reap clears the cached
///      `true` capability and sends `session.stop` with legacy `_caller_scope` in `params`.
///   4) Serving `ipc::full_handler` (through a `RpcHandler` wrapper) via `ipc::serve` preserves
///      out-of-band `IpcRequestMeta` and `IpcResponseMeta` across `bsk open`, `bsk sync --match`,
///      and `bsk click`.
#[tokio::test]
async fn counterexample_f_bidirectional_ipc_envelope_rolling_upgrade_compat() {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    // =========================================================================
    // Scenario A: Pre-envelope `2.0` MCP/CLI -> New Wave 3A Daemon
    // =========================================================================
    let sync_turn = Arc::new(AtomicUsize::new(0));
    let sync_turn_ext = Arc::clone(&sync_turn);
    let env = IsolatedEnv::start(move |req| {
        // Verify zero legacy `_` scope keys ever leak to Chrome Extension WS!
        if let Some(ref params) = req.params {
            for forbidden in [
                "_caller_scope",
                "_bind_scope",
                "_reuse_or_start_scope",
                "_explicit_incognito",
                "_return_scope_meta",
                "_scope_meta",
            ] {
                assert!(
                    params.get(forbidden).is_none(),
                    "legacy IPC key `{forbidden}` leaked onto Extension WS: {params}"
                );
            }
        }
        match &req.method {
            Method::ToolClick => ResponseBody::Ok(json!({
                "tab_id": 11,
                "x": 12.0,
                "y": 34.0,
                "effect_state": "committed"
            })),
            Method::ToolCooperate => {
                let turn = sync_turn_ext.fetch_add(1, Ordering::SeqCst);
                match turn {
                    0 => ResponseBody::Ok(json!({
                        "tab_id": 11,
                        "control_policy": "target",
                        "kind": "baseline",
                        "history_complete": true,
                        "context_id": "10101010-1010-4010-8010-101010101010",
                        "observation_id": "20202020-2020-4020-8020-202020202020",
                        "changes": [],
                        "observation": {
                            "observation_id": "20202020-2020-4020-8020-202020202020",
                            "tab_id": 11,
                            "url": "https://shop.test/cart",
                            "title": "Cart",
                            "text": "@e1 button \"Pay\"\n@e2 text \"Total $10\"",
                            "ref_count": 2,
                            "truncated": false
                        },
                        "state": { "mode": "ready", "revision": 1 }
                    })),
                    1 => ResponseBody::Ok(json!({
                        "tab_id": 11,
                        "control_policy": "target",
                        "kind": "delta",
                        "history_complete": true,
                        "previous_context_id": "10101010-1010-4010-8010-101010101010",
                        "context_id": "30303030-3030-4030-8030-303030303030",
                        "observation_id": "40404040-4040-4040-8040-404040404040",
                        "changes": [{
                            "kind": "text",
                            "label": "Total",
                            "value": "Total $20"
                        }],
                        "observation_patch": {
                            "lines": [{
                                "line": 2,
                                "previous": "@e2 text \"Total $10\"",
                                "text": "@e2 text \"Total $20\""
                            }]
                        },
                        "observation": {
                            "observation_id": "40404040-4040-4040-8040-404040404040",
                            "tab_id": 11,
                            "url": "https://shop.test/cart",
                            "title": "Cart",
                            "ref_count": 2,
                            "truncated": false
                        },
                        "state": { "mode": "ready", "revision": 2 }
                    })),
                    _ => ResponseBody::Ok(json!({
                        "tab_id": 11,
                        "control_policy": "target",
                        "kind": "unchanged",
                        "history_complete": true,
                        "previous_context_id": "30303030-3030-4030-8030-303030303030",
                        "context_id": "30303030-3030-4030-8030-303030303030",
                        "observation_id": "40404040-4040-4040-8040-404040404040",
                        "changes": [],
                        "observation": {
                            "observation_id": "40404040-4040-4040-8040-404040404040",
                            "tab_id": 11,
                            "url": "https://shop.test/cart",
                            "title": "Cart",
                            "ref_count": 2,
                            "truncated": false
                        },
                        "state": { "mode": "ready", "revision": 2 }
                    })),
                }
            }
            other => panic!("unexpected method in Scenario A: {other:?}"),
        }
    })
    .await;

    async fn send_raw_uds(sock: &Path, payload: Value) -> Value {
        crate::support::send_raw_ipc(sock, &payload).await
    }

    // Bind `"default"` scope to a distractor session first so any silent fallback
    // to `"default"` immediately hits the wrong session!
    let (distractor_res, _) = IpcClient::connect(&env.sock)
        .await
        .unwrap()
        .call_envelope::<_, Value>(
            "bind-default-distractor",
            Method::SessionStart,
            Some(json!({})),
            IpcRequestMeta {
                caller_scope: Some("default".into()),
                bind_scope: true,
                reuse_or_start_scope: true,
                ..Default::default()
            },
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    let distractor_sid = distractor_res.unwrap()["session_id"]
        .as_str()
        .unwrap()
        .to_owned();

    // `system.status` advertises `ipc_envelope: true` on the new daemon.
    let status_raw = send_raw_uds(
        &env.sock,
        json!({ "id": "st-1", "method": "system.status", "params": {} }),
    )
    .await;
    assert_eq!(status_raw["result"]["ipc_envelope"], true);

    // Old `2.0` MCP sends legacy `session.start` with `_caller_scope` + `_reuse_or_start_scope` in `params`.
    let legacy_start = send_raw_uds(
        &env.sock,
        json!({
            "id": "old-start-1",
            "method": "session.start",
            "params": {
                "_caller_scope": "agent:codex:old-mcp",
                "_bind_scope": true,
                "_reuse_or_start_scope": true,
                "_explicit_incognito": false
            }
        }),
    )
    .await;
    let old_mcp_sid = legacy_start["result"]["session_id"]
        .as_str()
        .expect("legacy session.start succeeded")
        .to_owned();
    assert_ne!(
        old_mcp_sid, distractor_sid,
        "legacy _caller_scope must isolate session from default scope"
    );

    // Repeating legacy `_reuse_or_start_scope: true` reuses `old_mcp_sid`!
    let legacy_reuse = send_raw_uds(
        &env.sock,
        json!({
            "id": "old-start-2",
            "method": "session.start",
            "params": {
                "_caller_scope": "agent:codex:old-mcp",
                "_bind_scope": true,
                "_reuse_or_start_scope": true,
                "_explicit_incognito": false
            }
        }),
    )
    .await;
    assert_eq!(legacy_reuse["result"]["session_id"], old_mcp_sid);

    // Sync #1 (`baseline`) with legacy `_return_scope_meta: true`:
    // echoes `_scope_meta` in-band with `meta` omitted on wire!
    let sync1 = send_raw_uds(
        &env.sock,
        json!({
            "id": "old-sync-1",
            "method": "tool.cooperate",
            "params": {
                "session_id": "",
                "action": "sync",
                "control_policy": "target",
                "_caller_scope": "agent:codex:old-mcp",
                "_return_scope_meta": true
            }
        }),
    )
    .await;
    assert!(
        sync1.get("meta").is_none(),
        "wire meta must stay omitted for legacy caller: {sync1}"
    );
    assert_eq!(sync1["result"]["_scope_meta"]["session_id"], old_mcp_sid);
    assert_eq!(sync1["result"]["_scope_meta"]["cache_reusable"], true);
    assert_eq!(
        sync1["result"]["_scope_meta"]["cached_vom"],
        "@e1 button \"Pay\"\n@e2 text \"Total $10\""
    );

    // Sync #2 (slim `delta` without `/observation/text`):
    // outgoing legacy `_scope_meta` suppresses `cache_reusable` so old `2.0` CLI keeps delta slim!
    let sync2 = send_raw_uds(
        &env.sock,
        json!({
            "id": "old-sync-2",
            "method": "tool.cooperate",
            "params": {
                "session_id": "",
                "action": "sync",
                "control_policy": "target",
                "_caller_scope": "agent:codex:old-mcp",
                "_return_scope_meta": true
            }
        }),
    )
    .await;
    assert!(sync2.get("meta").is_none());
    assert_eq!(sync2["result"]["kind"], "delta");
    assert_eq!(
        sync2["result"]["_scope_meta"]["cache_reusable"], false,
        "slim delta must NOT advertise cache_reusable=true to pre-envelope 2.0 CLI: {sync2}"
    );
    assert!(sync2["result"]["_scope_meta"]["cached_vom"].is_null());

    // Sync #3 (`unchanged` without `/observation/text`):
    // outgoing legacy `_scope_meta` serves the daemon-patched `$20` VOM with `cache_reusable: true`!
    let sync3 = send_raw_uds(
        &env.sock,
        json!({
            "id": "old-sync-3",
            "method": "tool.cooperate",
            "params": {
                "session_id": "",
                "action": "sync",
                "control_policy": "target",
                "_caller_scope": "agent:codex:old-mcp",
                "_return_scope_meta": true
            }
        }),
    )
    .await;
    assert_eq!(sync3["result"]["kind"], "unchanged");
    assert_eq!(sync3["result"]["_scope_meta"]["cache_reusable"], true);
    assert_eq!(
        sync3["result"]["_scope_meta"]["cached_vom"],
        "@e1 button \"Pay\"\n@e2 text \"Total $20\""
    );

    // Legacy implicit `tool.click` (`session_id: ""` + `_caller_scope`) routes to `old_mcp_sid`
    // and auto-injects `old_mcp_sid`'s `target` `context_id`!
    let _ = env.take_requests();
    let legacy_click = send_raw_uds(
        &env.sock,
        json!({
            "id": "old-click-1",
            "method": "tool.click",
            "params": {
                "session_id": "",
                "target": { "ref": "e1" },
                "_caller_scope": "agent:codex:old-mcp"
            }
        }),
    )
    .await;
    assert_eq!(legacy_click["result"]["effect_state"], "committed");
    let click_ws_reqs = env.take_requests();
    assert_eq!(click_ws_reqs.len(), 1);
    assert_eq!(
        click_ws_reqs[0].params.as_ref().unwrap()["session_id"],
        old_mcp_sid
    );
    assert_eq!(
        click_ws_reqs[0].params.as_ref().unwrap()["context_id"],
        "30303030-3030-4030-8030-303030303030"
    );

    // Adversarial spoof guard: when non-empty `meta` AND legacy `_caller_scope` are both sent,
    // `meta` wins (`old_mcp_sid`), `_caller_scope: "default"` is ignored & stripped, and
    // `_scope_meta` is NOT injected in-band.
    let spoof_click = send_raw_uds(
        &env.sock,
        json!({
            "id": "spoof-1",
            "method": "tool.click",
            "params": {
                "session_id": "",
                "target": { "ref": "e1" },
                "_caller_scope": "default",
                "_return_scope_meta": true
            },
            "meta": {
                "caller_scope": "agent:codex:old-mcp"
            }
        }),
    )
    .await;
    assert!(spoof_click["result"].get("_scope_meta").is_none());
    let spoof_ws_reqs = env.take_requests();
    assert_eq!(spoof_ws_reqs.len(), 1);
    assert_eq!(
        spoof_ws_reqs[0].params.as_ref().unwrap()["session_id"],
        old_mcp_sid
    );

    // Explicit empty `"meta": {}` spoof guard: an envelope-mode frame with `"meta": {}`
    // and forged `_caller_scope` + `_return_scope_meta` in `params` must NOT adopt
    // `_caller_scope` (routes to `"default"` -> `distractor_sid`, NOT `old_mcp_sid`),
    // must strip private `_` keys before WS forwarding, and must NOT inject `_scope_meta`.
    let empty_meta_spoof = send_raw_uds(
        &env.sock,
        json!({
            "id": "spoof-empty-meta",
            "method": "tool.click",
            "params": {
                "session_id": "",
                "target": { "ref": "e1" },
                "_caller_scope": "agent:codex:old-mcp",
                "_return_scope_meta": true
            },
            "meta": {}
        }),
    )
    .await;
    assert!(empty_meta_spoof["result"].get("_scope_meta").is_none());
    let empty_meta_ws_reqs = env.take_requests();
    assert_eq!(empty_meta_ws_reqs.len(), 1);
    assert_eq!(
        empty_meta_ws_reqs[0].params.as_ref().unwrap()["session_id"],
        distractor_sid
    );
    assert!(
        empty_meta_ws_reqs[0]
            .params
            .as_ref()
            .unwrap()
            .get("_caller_scope")
            .is_none()
    );
    assert!(
        empty_meta_ws_reqs[0]
            .params
            .as_ref()
            .unwrap()
            .get("_return_scope_meta")
            .is_none()
    );

    env.shutdown().await;

    // =========================================================================
    // Scenario B: New Wave 3A CLI & MCP -> Pre-Envelope `2.0` Daemon (+ live upgrade)
    // =========================================================================
    let b_home = crate::support::short_tempdir();
    let b_sock = b_home.path().join("legacy20.sock");

    // Pre-envelope `2.0` `daemon.json` written by `main` (`cfe1f84e`):
    // has `protocol_version: Some("2.0")`, does NOT have `ipc_envelope: true`.
    let legacy_info = DaemonInfo::now(std::process::id(), b_sock.clone(), 52888, "0.5.0")
        .with_protocol_version("2.0");
    bsk::daemon::info::write_to_path(&legacy_info, &b_home.path().join("daemon.json")).unwrap();

    let advertise_envelope = Arc::new(AtomicBool::new(false));
    let advertise_for_srv = Arc::clone(&advertise_envelope);
    let captured_frames: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let captured_for_srv = Arc::clone(&captured_frames);
    let sock_for_srv = b_sock.clone();

    let legacy_srv = crate::support::spawn_raw_ipc_server(&b_sock, move |raw| {
        let is_upgraded = advertise_for_srv.load(Ordering::SeqCst);
        if !is_upgraded {
            assert!(
                raw.get("meta").is_none(),
                "pre-envelope 2.0 daemon must NEVER receive wire `meta`: {raw}"
            );
            // Also prove `bsk_protocol::Frame` decodes cleanly.
            let _: Frame = serde_json::from_value(raw.clone()).unwrap();
        }
        captured_for_srv.lock().unwrap().push(raw.clone());
        let id = raw["id"].clone();
        let method = raw["method"].as_str().unwrap_or("");
        let sock_str = sock_for_srv.to_string_lossy().into_owned();
        match method {
            "system.status" => {
                let mut st = json!({
                    "daemon_version": "0.5.0",
                    "protocol_version": "2.0",
                    "pid": std::process::id(),
                    "uptime_secs": 1,
                    "ws_port": 52888,
                    "sock_path": sock_str,
                    "browsers": [],
                    "sessions": []
                });
                if is_upgraded {
                    st["ipc_envelope"] = json!(true);
                }
                json!({ "id": id, "result": st })
            }
            "session.start" => json!({
                "id": id,
                "result": {
                    "session_id": "sess-from-legacy-20",
                    "browser_instance_id": "br-20"
                }
            }),
            "tool.navigate" => json!({
                "id": id,
                "result": {
                    "tab_id": 7,
                    "url": "https://legacy.test/",
                    "final_url": "https://legacy.test/",
                    "reached": "load"
                }
            }),
            "tool.cooperate" => {
                let mut coop_res = json!({
                    "tab_id": 7,
                    "control_policy": "target",
                    "kind": "unchanged",
                    "history_complete": true,
                    "context_id": "70707070-7070-4070-8070-707070707070",
                    "observation_id": "80808080-8080-4080-8080-808080808080",
                    "changes": [],
                    "observation": {
                        "observation_id": "80808080-8080-4080-8080-808080808080",
                        "tab_id": 7,
                        "url": "https://legacy.test/",
                        "title": "Legacy 2.0",
                        "ref_count": 1,
                        "truncated": false
                    },
                    "state": { "mode": "ready", "revision": 1 }
                });
                let scope_meta = json!({
                    "session_id": "sess-from-legacy-20",
                    "tab_id": 7,
                    "short_ctx": "c1",
                    "short_obs": "o1",
                    "cached_vom": "@e1 button \"Legacy OK\"",
                    "cached_vom_truncated": false,
                    "cached_url": "https://legacy.test/",
                    "cached_title": "Legacy 2.0",
                    "cache_reusable": true
                });
                if is_upgraded {
                    json!({
                        "id": id,
                        "result": coop_res,
                        "meta": { "scope_meta": scope_meta }
                    })
                } else {
                    coop_res["_scope_meta"] = scope_meta;
                    json!({ "id": id, "result": coop_res })
                }
            }
            "session.stop" => json!({
                "id": id,
                "result": { "stopped": ["sess-from-legacy-20"] }
            }),
            other => panic!("unexpected method in Scenario B: {other}"),
        }
    });

    // B1. Optimistic single-UDS CLI fastpath (`bsk sync --scope rolling-cli --json`):
    // Zero `system.status` probes, sends legacy `_caller_scope` + `_return_scope_meta`,
    // lifts `_scope_meta` to hydrate `unchanged` VOM, and strips `_scope_meta` from stdout!
    let mut cli_cmd = Command::new(env!("CARGO_BIN_EXE_bsk"));
    cli_cmd
        .args(["sync", "--scope", "rolling-cli", "--json"])
        .env("BSK_HOME", b_home.path())
        .env("BSK_AUTO_START", "0")
        .env("BSK_AUTO_UPDATE", "off")
        .env_remove("BSK_CANCEL_ON_STDIN_CLOSE")
        .env_remove("BSK_SESSION")
        .env_remove("BSK_SCOPE")
        .kill_on_drop(true);
    let cli_out = cli_cmd.output().await.unwrap();
    assert!(
        cli_out.status.success(),
        "bsk sync against pre-envelope 2.0 daemon failed: {}",
        String::from_utf8_lossy(&cli_out.stderr)
    );
    let cli_json: Value = serde_json::from_slice(&cli_out.stdout).unwrap();
    assert_eq!(cli_json["session_id"], "sess-from-legacy-20");
    assert_eq!(cli_json["ctx"], "c1");
    assert_eq!(cli_json["obs"], "o1");
    assert_eq!(cli_json["observation"]["text"], "@e1 button \"Legacy OK\"");
    assert_no_private_ipc_keys(&cli_json, "Scenario B optimistic CLI sync stdout");

    {
        let frames = std::mem::take(&mut *captured_frames.lock().unwrap());
        assert_eq!(
            frames.len(),
            1,
            "optimistic daemon.json fastpath must issue 0 system.status probes: {frames:?}"
        );
        assert_eq!(frames[0]["method"], "tool.cooperate");
        assert!(frames[0].get("meta").is_none());
        assert_eq!(frames[0]["params"]["_caller_scope"], "scope:rolling-cli");
        assert_eq!(frames[0]["params"]["_return_scope_meta"], true);
    }

    // B2. Long-lived `bsk mcp` subprocess talking to pre-envelope `2.0` daemon,
    // THEN live-upgrading on the same socket path to `ipc_envelope: true`!
    let mut mcp = McpProcess::spawn(b_home.path(), &[]).await;
    let (open_err, open_res) = mcp
        .call_tool(
            "bsk_session",
            json!({ "action": "open", "url": "https://legacy.test/" }),
        )
        .await;
    assert!(
        !open_err,
        "MCP open against pre-envelope 2.0 daemon failed: {open_res}"
    );
    assert_eq!(open_res["session_id"], "sess-from-legacy-20");
    assert_no_private_ipc_keys(&open_res, "Scenario B MCP open output");

    let pre_upgrade_frames = std::mem::take(&mut *captured_frames.lock().unwrap());
    let start_frame = pre_upgrade_frames
        .iter()
        .find(|f| f["method"] == "session.start")
        .expect("MCP open issued session.start");
    assert!(start_frame.get("meta").is_none());
    assert!(
        start_frame["params"]["_caller_scope"]
            .as_str()
            .unwrap()
            .starts_with("mcp:")
    );
    assert_eq!(start_frame["params"]["_bind_scope"], true);
    assert_eq!(start_frame["params"]["_reuse_or_start_scope"], true);

    // Flip the daemon on the SAME `sock_path` to `ipc_envelope: true` (simulating `bsk update`)!
    advertise_envelope.store(true, Ordering::SeqCst);
    bsk::daemon::info::write_to_path(
        &legacy_info.with_ipc_envelope(true),
        &b_home.path().join("daemon.json"),
    )
    .unwrap();

    let (sync_err, sync_res) = mcp
        .call_tool(
            "bsk_session",
            json!({ "action": "sync", "match_text": ["Legacy"] }),
        )
        .await;
    assert!(
        !sync_err,
        "MCP sync after rolling daemon upgrade failed: {sync_res}"
    );
    assert_eq!(
        sync_res["context_id"],
        "70707070-7070-4070-8070-707070707070"
    );
    assert_no_private_ipc_keys(&sync_res, "Scenario B MCP sync output after upgrade");

    let post_upgrade_frames = std::mem::take(&mut *captured_frames.lock().unwrap());
    let upgraded_coop = post_upgrade_frames
        .iter()
        .find(|f| f["method"] == "tool.cooperate")
        .expect("MCP sync issued tool.cooperate");
    assert!(
        upgraded_coop["meta"]["caller_scope"]
            .as_str()
            .unwrap()
            .starts_with("mcp:"),
        "after live daemon upgrade, running MCP must switch to native `meta`: {upgraded_coop}"
    );
    assert_eq!(upgraded_coop["meta"]["return_scope_meta"], true);
    assert!(upgraded_coop["params"].get("_caller_scope").is_none());
    assert!(upgraded_coop["params"].get("_return_scope_meta").is_none());

    // Closing MCP `stdio` EOF sends `session.stop` using the upgraded `ipc_envelope: true` header!
    let mcp_exit = mcp.close_stdin_and_wait().await;
    assert!(mcp_exit.success());
    let eof_frames = std::mem::take(&mut *captured_frames.lock().unwrap());
    let stop_frame = eof_frames
        .iter()
        .find(|f| f["method"] == "session.stop")
        .expect("MCP EOF reaped transient session");
    assert!(
        stop_frame["meta"]["caller_scope"]
            .as_str()
            .unwrap()
            .starts_with("mcp:")
    );
    assert!(stop_frame["params"].get("_caller_scope").is_none());

    // B3. Rollback on the SAME `sock_path` to a legacy `daemon.json` WITHOUT `protocol_version`:
    // A second `bsk mcp` first talks while `ipc_envelope: true` is active (caching `true`),
    // then `daemon.json` rolls back to `protocol_version: None` (`ipc_envelope: false`) and
    // `advertise_envelope` flips back to `false` before `stdio` EOF. `reap_orphan_transient_mcp_session`
    // must refresh `(b_sock, false)` and send `session.stop` with `_caller_scope` in `params`!
    let mut mcp_rb = McpProcess::spawn(b_home.path(), &[]).await;
    let (rb_open_err, _) = mcp_rb
        .call_tool(
            "bsk_session",
            json!({ "action": "open", "url": "https://legacy.test/" }),
        )
        .await;
    assert!(!rb_open_err);
    let _ = std::mem::take(&mut *captured_frames.lock().unwrap());

    advertise_envelope.store(false, Ordering::SeqCst);
    let downgraded_no_proto = DaemonInfo::now(std::process::id(), b_sock.clone(), 52888, "0.4.9");
    assert!(downgraded_no_proto.protocol_version.is_none());
    bsk::daemon::info::write_to_path(&downgraded_no_proto, &b_home.path().join("daemon.json"))
        .unwrap();

    let mcp_rb_exit = mcp_rb.close_stdin_and_wait().await;
    assert!(mcp_rb_exit.success());
    let rb_eof_frames = std::mem::take(&mut *captured_frames.lock().unwrap());
    let rb_stop = rb_eof_frames
        .iter()
        .find(|f| f["method"] == "session.stop")
        .expect("MCP EOF after rollback issued session.stop");
    assert!(
        rb_stop.get("meta").is_none(),
        "rolled-back daemon without protocol_version must NOT receive wire meta: {rb_stop}"
    );
    assert!(
        rb_stop["params"]["_caller_scope"]
            .as_str()
            .unwrap()
            .starts_with("mcp:")
    );

    legacy_srv.abort();
    let _ = legacy_srv.await;

    // =========================================================================
    // Scenario B4: `ipc::serve` + `RpcHandler` wrapper around `ipc::full_handler`
    // =========================================================================
    let b4_home = crate::support::short_tempdir();
    let b4_sock = b4_home.path().join("rpc-handler-bridge.sock");
    let b4_daemon = daemon::run(
        DaemonConfig::new(0).with_local_auth(bsk::daemon::local_auth::LocalAuthMode::TrustLocal),
        None,
    )
    .await
    .unwrap();
    let b4_ws_addr = b4_daemon.ws_addr();
    let b4_info = DaemonInfo::now(
        std::process::id(),
        b4_sock.clone(),
        b4_ws_addr.port(),
        bsk::daemon::state::DAEMON_VERSION,
    )
    .with_protocol_version(bsk::daemon::state::PROTOCOL_VERSION)
    .with_ipc_envelope(true);
    bsk::daemon::info::write_to_path(&b4_info, &b4_home.path().join("daemon.json")).unwrap();

    let inner_full = daemon::ipc::full_handler(
        daemon::ipc::DaemonStatus {
            started_at: std::time::Instant::now(),
            ws_port: b4_ws_addr.port(),
            sock_path: b4_sock.clone(),
            daemon_version: bsk::daemon::state::DAEMON_VERSION,
            protocol_version: bsk::daemon::state::PROTOCOL_VERSION,
        },
        b4_daemon.state(),
    );
    let b4_rpc_count = Arc::new(AtomicUsize::new(0));
    let b4_rpc_count_mw = Arc::clone(&b4_rpc_count);
    let wrapped_rpc_handler: daemon::ipc::RpcHandler = Arc::new(move |id, method, params| {
        let count = Arc::clone(&b4_rpc_count_mw);
        let fut = inner_full(id, method, params);
        Box::pin(async move {
            let body = fut.await;
            count.fetch_add(1, Ordering::SeqCst);
            body
        })
    });
    let b4_listener = daemon::ipc::bind(&b4_sock).await.unwrap();
    let (b4_stop_tx, b4_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let b4_srv = tokio::spawn(daemon::ipc::serve(
        b4_listener,
        wrapped_rpc_handler,
        || {},
        || {},
        || {},
        async move {
            let _ = b4_stop_rx.await;
        },
    ));

    let mut b4_ws = connect_ext(b4_ws_addr).await;
    do_handshake(&mut b4_ws, TEST_EXT_ID).await;
    let b4_ext_reqs = Arc::new(Mutex::new(Vec::new()));
    let b4_sync_turn = Arc::new(AtomicUsize::new(0));
    let b4_sync_turn_ext = Arc::clone(&b4_sync_turn);
    spawn_mock_extension(b4_ws, Arc::clone(&b4_ext_reqs), move |req| {
        match &req.method {
            Method::ToolNavigate => ResponseBody::Ok(json!({
                "tab_id": 21,
                "url": "https://bridge.test/",
                "final_url": "https://bridge.test/",
                "reached": "load"
            })),
            Method::ToolClick => ResponseBody::Ok(json!({
                "tab_id": 21,
                "x": 10.0,
                "y": 20.0,
                "effect_state": "committed"
            })),
            Method::ToolCooperate => {
                let turn = b4_sync_turn_ext.fetch_add(1, Ordering::SeqCst);
                if turn == 0 {
                    ResponseBody::Ok(json!({
                        "tab_id": 21,
                        "control_policy": "target",
                        "kind": "baseline",
                        "history_complete": true,
                        "context_id": "90909090-9090-4090-8090-909090909090",
                        "observation_id": "a0a0a0a0-a0a0-40a0-80a0-a0a0a0a0a0a0",
                        "changes": [],
                        "observation": {
                            "observation_id": "a0a0a0a0-a0a0-40a0-80a0-a0a0a0a0a0a0",
                            "tab_id": 21,
                            "url": "https://bridge.test/",
                            "title": "Bridge",
                            "text": "@e1 button \"Submit\"\n@e2 text \"Balance $5\"",
                            "ref_count": 2,
                            "truncated": false
                        },
                        "state": { "mode": "ready", "revision": 1 }
                    }))
                } else {
                    ResponseBody::Ok(json!({
                        "tab_id": 21,
                        "control_policy": "target",
                        "kind": "delta",
                        "history_complete": true,
                        "previous_context_id": "90909090-9090-4090-8090-909090909090",
                        "context_id": "b0b0b0b0-b0b0-40b0-80b0-b0b0b0b0b0b0",
                        "observation_id": "c0c0c0c0-c0c0-40c0-80c0-c0c0c0c0c0c0",
                        "changes": [{
                            "kind": "text",
                            "label": "Balance",
                            "value": "Balance $25"
                        }],
                        "observation_patch": {
                            "lines": [{
                                "line": 2,
                                "previous": "@e2 text \"Balance $5\"",
                                "text": "@e2 text \"Balance $25\""
                            }]
                        },
                        "observation": {
                            "observation_id": "c0c0c0c0-c0c0-40c0-80c0-c0c0c0c0c0c0",
                            "tab_id": 21,
                            "url": "https://bridge.test/",
                            "title": "Bridge",
                            "ref_count": 2,
                            "truncated": false
                        },
                        "state": { "mode": "ready", "revision": 2 }
                    }))
                }
            }
            other => panic!("unexpected method in Scenario B4: {other:?}"),
        }
    });

    // Bind `"default"` on B4 to a distractor session so `--scope bridge-alpha` must be preserved!
    let (b4_default, _) = IpcClient::connect(&b4_sock)
        .await
        .unwrap()
        .call_envelope::<_, Value>(
            "b4-default",
            Method::SessionStart,
            Some(json!({})),
            IpcRequestMeta {
                caller_scope: Some("default".into()),
                bind_scope: true,
                reuse_or_start_scope: true,
                ..Default::default()
            },
            Duration::from_secs(5),
        )
        .await
        .unwrap();
    let b4_default_sid = b4_default.unwrap()["session_id"]
        .as_str()
        .unwrap()
        .to_owned();

    async fn run_b4_bsk(home: &Path, args: &[&str]) -> Value {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_bsk"));
        cmd.args(args)
            .env("BSK_HOME", home)
            .env("BSK_AUTO_START", "0")
            .env("BSK_AUTO_UPDATE", "off")
            .env_remove("BSK_CANCEL_ON_STDIN_CLOSE")
            .env_remove("BSK_SESSION")
            .env_remove("BSK_SCOPE")
            .kill_on_drop(true);
        let out = cmd.output().await.unwrap();
        assert!(
            out.status.success(),
            "bsk {args:?} failed against RpcHandler ipc::serve:\nstdout: {}\nstderr: {}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice(&out.stdout).unwrap()
    }

    let b4_open = run_b4_bsk(
        b4_home.path(),
        &[
            "open",
            "https://bridge.test/",
            "--scope",
            "bridge-alpha",
            "--json",
        ],
    )
    .await;
    let b4_alpha_sid = b4_open["session_id"].as_str().unwrap().to_owned();
    assert_ne!(
        b4_alpha_sid, b4_default_sid,
        "RpcHandler + ipc::serve must preserve caller_scope instead of falling back to default"
    );

    let b4_match = run_b4_bsk(
        b4_home.path(),
        &[
            "sync",
            "--match-text",
            "$25",
            "--scope",
            "bridge-alpha",
            "--json",
        ],
    )
    .await;
    assert_eq!(b4_match["session_id"], b4_alpha_sid);
    assert!(
        b4_match["observation"]["text"]
            .as_str()
            .unwrap()
            .contains("Balance $25"),
        "RpcHandler + ipc::serve must preserve out-of-band ScopeResultMeta on slim text delta: {b4_match}"
    );

    let b4_click = run_b4_bsk(
        b4_home.path(),
        &["click", "@e1", "--scope", "bridge-alpha", "--json"],
    )
    .await;
    assert_eq!(b4_click["tab_id"], 21);
    {
        let reqs = b4_ext_reqs.lock().unwrap();
        let click_req = reqs
            .iter()
            .find(|r| r.method == Method::ToolClick)
            .expect("B4 click dispatched to extension");
        assert_eq!(
            click_req.params.as_ref().unwrap()["session_id"],
            b4_alpha_sid
        );
        assert_eq!(
            click_req.params.as_ref().unwrap()["context_id"],
            "b0b0b0b0-b0b0-40b0-80b0-b0b0b0b0b0b0"
        );
    }
    assert!(
        b4_rpc_count.load(Ordering::SeqCst) >= 5,
        "wrapped RpcHandler middleware must have served all B4 RPCs"
    );

    let _ = b4_stop_tx.send(());
    let _ = b4_srv.await;
    b4_daemon.shutdown().await;
}

/// Issue #755 full-chain regression:
/// `bsk step` and `bsk plan` forward `--max-tokens` to their post-action `tool.cooperate`
/// sync (keeping `baseline.maxTokens` intact for `delta` / `unchanged` reuse and updating
/// daemon `scopes` budget tracking), while omitting `--max-tokens` still requests unbounded syncs.
#[tokio::test]
async fn step_and_plan_forward_max_tokens_and_preserve_delta_budget() {
    let step = Arc::new(Mutex::new(0u32));
    let step_ext = Arc::clone(&step);

    let ctx_1 = "11111111-1111-4111-8111-111111111755";
    let obs_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa751";
    let obs_2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa752";
    let obs_3 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa753";
    let obs_4 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa754";
    let obs_5 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa755";

    let env = IsolatedEnv::start(move |req| match &req.method {
        Method::ToolNavigate => ResponseBody::Ok(json!({
            "tab_id": 7,
            "url": "https://app.test/board",
            "final_url": "https://app.test/board",
            "reached": "load"
        })),
        Method::ToolScrollTo | Method::ToolClick => {
            assert!(
                req.params
                    .as_ref()
                    .and_then(|p| p.get("max_tokens"))
                    .is_none(),
                "action RPC {:?} must not carry max_tokens: {:?}",
                req.method,
                req.params
            );
            ResponseBody::Ok(json!({ "tab_id": 7, "used_ref": "e1" }))
        }
        Method::ToolCooperate => {
            let mut seq = step_ext.lock().unwrap();
            *seq += 1;
            let max_tokens = req
                .params
                .as_ref()
                .and_then(|p| p.get("max_tokens"))
                .and_then(Value::as_u64);
            match *seq {
                // 1: `bsk open --max-tokens 150`
                1 => {
                    assert_eq!(max_tokens, Some(150));
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "baseline",
                        "history_complete": true,
                        "context_id": ctx_1,
                        "observation_id": obs_1,
                        "changes": [],
                        "observation": {
                            "observation_id": obs_1,
                            "tab_id": 7,
                            "url": "https://app.test/board",
                            "title": "Board",
                            "text": "@vom 1\n@e1 heading \"Top\"\n@e2 button \"Count: 1\"",
                            "ref_count": 2,
                            "truncated": true,
                            "next_cursor": "cursor-150"
                        },
                        "state": { "mode": "ready", "revision": 1 }
                    }))
                }
                // 2: `bsk step --max-tokens 150 --save-full step1.json` -> fresh 150-token baseline
                2 => {
                    assert_eq!(max_tokens, Some(150));
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "baseline",
                        "baseline_reason": "structure_changed",
                        "history_complete": true,
                        "context_id": ctx_1,
                        "observation_id": obs_1,
                        "changes": [],
                        "observation": {
                            "observation_id": obs_1,
                            "tab_id": 7,
                            "url": "https://app.test/board",
                            "title": "Board",
                            "text": "@vom 1\n@e1 heading \"Top\"\n@e2 button \"Count: 1\"",
                            "ref_count": 2,
                            "truncated": true,
                            "next_cursor": "cursor-150"
                        },
                        "state": { "mode": "ready", "revision": 2 }
                    }))
                }
                // 3: `bsk step --max-tokens 150 --baseline step1.json --save-full step2.json` -> text delta
                3 => {
                    assert_eq!(max_tokens, Some(150));
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "delta",
                        "history_complete": true,
                        "previous_context_id": ctx_1,
                        "previous_observation_id": obs_1,
                        "context_id": ctx_1,
                        "observation_id": obs_2,
                        "observation_patch": {
                            "lines": [{
                                "line": 3,
                                "previous": "@e2 button \"Count: 1\"",
                                "text": "@e2 button \"Count: 2\""
                            }]
                        },
                        "changes": [{
                            "frame_id": 0,
                            "kind": "text",
                            "id": "t1",
                            "label": "Count",
                            "previous_value": "Count: 1",
                            "value": "Count: 2",
                            "lines": [3]
                        }],
                        "state": { "mode": "ready", "revision": 3 }
                    }))
                }
                // 4: follow-up `bsk sync --max-tokens 150` -> unchanged reuses step-patched cache
                4 => {
                    assert_eq!(max_tokens, Some(150));
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "unchanged",
                        "history_complete": true,
                        "previous_context_id": ctx_1,
                        "previous_observation_id": obs_2,
                        "context_id": ctx_1,
                        "observation_id": obs_2,
                        "changes": [],
                        "state": { "mode": "ready", "revision": 3 }
                    }))
                }
                // 5: `bsk plan --max-tokens 150` -> post-sync receives max_tokens: 150
                5 => {
                    assert_eq!(max_tokens, Some(150));
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "baseline",
                        "baseline_reason": "structure_changed",
                        "history_complete": true,
                        "context_id": ctx_1,
                        "observation_id": obs_3,
                        "changes": [],
                        "observation": {
                            "observation_id": obs_3,
                            "tab_id": 7,
                            "url": "https://app.test/board",
                            "title": "Board",
                            "text": "@vom 1\n@e1 heading \"Top\"\n@e2 button \"Count: 3\"",
                            "ref_count": 2,
                            "truncated": true,
                            "next_cursor": "cursor-plan-150"
                        },
                        "state": { "mode": "ready", "revision": 4 }
                    }))
                }
                // 6: `bsk step` without `--max-tokens` -> omits max_tokens (unbounded)
                6 => {
                    assert_eq!(max_tokens, None);
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "baseline",
                        "baseline_reason": "token_budget_changed",
                        "history_complete": true,
                        "context_id": ctx_1,
                        "observation_id": obs_4,
                        "changes": [],
                        "observation": {
                            "observation_id": obs_4,
                            "tab_id": 7,
                            "url": "https://app.test/board",
                            "title": "Board",
                            "text": "@vom 1\n@e1 heading \"Top\"\n@e2 button \"Count: 3\"\n@e3 text \"Full\"",
                            "ref_count": 3,
                            "truncated": false
                        },
                        "state": { "mode": "ready", "revision": 5 }
                    }))
                }
                // 7: `bsk plan` without `--max-tokens` -> omits max_tokens (unbounded)
                7 => {
                    assert_eq!(max_tokens, None);
                    ResponseBody::Ok(json!({
                        "tab_id": 7,
                        "control_policy": "target",
                        "kind": "unchanged",
                        "history_complete": true,
                        "previous_context_id": ctx_1,
                        "previous_observation_id": obs_4,
                        "context_id": ctx_1,
                        "observation_id": obs_5,
                        "changes": [],
                        "state": { "mode": "ready", "revision": 5 }
                    }))
                }
                other => panic!("unexpected cooperate sequence {other}"),
            }
        }
        other => panic!("unexpected method {other:?}"),
    })
    .await;

    let tmp = tempfile::tempdir().unwrap();
    let step1_saved = tmp.path().join("step1.json");
    let step2_saved = tmp.path().join("step2.json");

    let open = env
        .run_bsk(
            &[
                "open",
                "https://app.test/board",
                "--max-tokens",
                "150",
                "--json",
            ],
            &[],
        )
        .await;
    assert!(
        open.status.success(),
        "{}",
        String::from_utf8_lossy(&open.stderr)
    );
    let open_json: Value = serde_json::from_slice(&open.stdout).unwrap();
    assert_eq!(open_json["truncated"], true);

    let step1_out = env
        .run_bsk(
            &[
                "step",
                "--action",
                "click",
                "--params",
                r#"{"ref":"@e1"}"#,
                "--max-tokens",
                "150",
                "--save-full",
                step1_saved.to_str().unwrap(),
                "--json",
            ],
            &[],
        )
        .await;
    assert!(
        step1_out.status.success(),
        "bsk step1 --max-tokens failed: stdout={} stderr={}",
        String::from_utf8_lossy(&step1_out.stdout),
        String::from_utf8_lossy(&step1_out.stderr)
    );

    let step2_out = env
        .run_bsk(
            &[
                "step",
                "--action",
                "scroll-to",
                "--params",
                r#"{"ref":"@e1"}"#,
                "--max-tokens",
                "150",
                "--baseline",
                step1_saved.to_str().unwrap(),
                "--save-full",
                step2_saved.to_str().unwrap(),
                "--json",
            ],
            &[],
        )
        .await;
    assert!(
        step2_out.status.success(),
        "bsk step2 --max-tokens failed: stdout={} stderr={}",
        String::from_utf8_lossy(&step2_out.stdout),
        String::from_utf8_lossy(&step2_out.stderr)
    );
    let step2_json: Value = serde_json::from_slice(&step2_out.stdout).unwrap();
    assert_eq!(step2_json["ok"], true);
    assert_eq!(step2_json["post"]["kind"], "delta");
    assert_eq!(
        step2_json["post"]["cache_reuse"]["reason"],
        "exact_text_delta_predecessor"
    );
    let merged: Value = serde_json::from_slice(&std::fs::read(&step2_saved).unwrap()).unwrap();
    assert_eq!(merged["post"]["observation_origin"]["kind"], "merged");
    assert!(
        merged["post"]["observation"]["text"]
            .as_str()
            .unwrap()
            .contains("@e2 button \"Count: 2\"")
    );

    // Daemon cache now holds the step-patched 150-token VOM under `last_vom_max_tokens = Some(150)`.
    let sync_150 = env
        .run_bsk(&["sync", "--max-tokens", "150", "--json"], &[])
        .await;
    assert!(sync_150.status.success());
    let sync_150_json: Value = serde_json::from_slice(&sync_150.stdout).unwrap();
    assert_eq!(sync_150_json["unchanged"], true);
    assert_eq!(sync_150_json["truncated"], true);
    assert!(
        sync_150_json["observation"]["text"]
            .as_str()
            .unwrap()
            .contains("@e2 button \"Count: 2\""),
        "expected step delta patch in cached VOM: {sync_150_json}"
    );

    let plan_out = env
        .run_bsk(
            &[
                "plan",
                "--steps",
                r#"[{"action":"scroll-to","ref":"@e1"},{"action":"click","ref":"@e2"}]"#,
                "--max-tokens",
                "150",
                "--json",
            ],
            &[],
        )
        .await;
    assert!(
        plan_out.status.success(),
        "bsk plan --max-tokens failed: stdout={} stderr={}",
        String::from_utf8_lossy(&plan_out.stdout),
        String::from_utf8_lossy(&plan_out.stderr)
    );
    let plan_json: Value = serde_json::from_slice(&plan_out.stdout).unwrap();
    assert_eq!(plan_json["ok"], true);
    assert_eq!(plan_json["completed"], 2);
    assert_eq!(plan_json["post"]["observation"]["truncated"], true);

    let step_unbounded = env
        .run_bsk(
            &[
                "step",
                "--action",
                "scroll-to",
                "--params",
                r#"{"ref":"@e1"}"#,
                "--json",
            ],
            &[],
        )
        .await;
    assert!(step_unbounded.status.success());
    let step_unbounded_json: Value = serde_json::from_slice(&step_unbounded.stdout).unwrap();
    assert_eq!(
        step_unbounded_json["post"]["observation"]["truncated"],
        false
    );

    let plan_unbounded = env
        .run_bsk(
            &[
                "plan",
                "--steps",
                r#"[{"action":"click","ref":"@e2"}]"#,
                "--json",
            ],
            &[],
        )
        .await;
    assert!(plan_unbounded.status.success());

    let coop_reqs: Vec<Value> = env
        .take_requests()
        .into_iter()
        .filter(|r| r.method == Method::ToolCooperate)
        .map(|r| r.params.unwrap_or(Value::Null))
        .collect();
    assert_eq!(coop_reqs.len(), 7);
    assert_eq!(coop_reqs[0]["max_tokens"], 150);
    assert_eq!(coop_reqs[1]["max_tokens"], 150);
    assert_eq!(coop_reqs[2]["max_tokens"], 150);
    assert_eq!(coop_reqs[3]["max_tokens"], 150);
    assert_eq!(coop_reqs[4]["max_tokens"], 150);
    assert!(coop_reqs[5].get("max_tokens").is_none());
    assert!(coop_reqs[6].get("max_tokens").is_none());

    env.shutdown().await;
}

#[tokio::test]
async fn stale_1x_daemon_json_falls_back_to_live_probe_instead_of_blocking_cli() {
    let run_cli = |home: &Path, args: &[&str]| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_bsk"));
        cmd.env("BSK_HOME", home)
            .env("BSK_AUTO_START", "0")
            .env("BSK_AUTO_UPDATE", "off")
            .env_remove("BSK_CANCEL_ON_STDIN_CLOSE")
            .env_remove("BSK_SESSION")
            .env_remove("BSK_SCOPE")
            .env_remove("CLAUDE_CODE_AGENT_ID")
            .env_remove("CODEX_THREAD_ID")
            .env_remove("ANTIGRAVITY_CONVERSATION_ID")
            .env_remove("CURSOR_TRACE_ID")
            .env_remove("DSH_SESSION_ID")
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        async move {
            let child = cmd.spawn().unwrap();
            tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
                .await
                .unwrap()
                .unwrap()
        }
    };

    // 1. Dead leftover 1.9 daemon.json + stale socket inode (or Windows pipe path):
    //    optimistic fast path must NOT reject with cached "daemon protocol 1.9 is incompatible";
    //    it must fall through to the live IPC probe and see that no daemon is listening (so
    //    auto-start can launch a fresh 2.0 daemon when enabled, or report auto-start disabled here).
    let dead_home = crate::support::short_tempdir();
    let dead_sock = dead_home.path().join("stale.sock");
    #[cfg(unix)]
    {
        // Bind and drop a real Unix listener to leave a dead socket inode on disk,
        // matching an uncleanly terminated 0.5.0 daemon (`ConnectionRefused` on connect).
        let _dead_listener = std::os::unix::net::UnixListener::bind(&dead_sock).unwrap();
    }
    let stale_info = DaemonInfo::now(std::process::id(), dead_sock.clone(), 52998, "0.5.0")
        .with_protocol_version("1.9");
    bsk::daemon::info::write_to_path(&stale_info, &dead_home.path().join("daemon.json")).unwrap();

    for args in [
        &["session", "list", "--json"][..],
        &["open", "https://example.com", "--json"][..],
        &[
            "recipe",
            "draft",
            "--session",
            "s-stale",
            "--name",
            "demo",
            "--description",
            "demo",
            "--json",
        ][..],
    ] {
        let out = run_cli(dead_home.path(), args).await;
        assert!(
            !out.status.success(),
            "expected failure with BSK_AUTO_START=0 for {args:?}"
        );
        let combined = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            !combined.contains("daemon protocol 1.9 is incompatible"),
            "stale dead 1.9 daemon.json must not short-circuit before live probe ({args:?}): {combined}"
        );
        assert!(
            combined.contains("auto-start") || combined.contains("BSK_AUTO_START"),
            "live probe should detect absent daemon and hit auto-start gate ({args:?}): {combined}"
        );
    }

    // 2. Stale 1.9 daemon.json pointing at an actually live 2.0 daemon: live probe sees 2.0
    //    and business CLI succeeds instead of trusting the stale 1.9 cache.
    let live20_home = crate::support::short_tempdir();
    let live20_sock = live20_home.path().join("live20.sock");
    let live20 = daemon::run(
        DaemonConfig::new(0).with_local_auth(bsk::daemon::local_auth::LocalAuthMode::TrustLocal),
        Some(live20_sock.clone()),
    )
    .await
    .unwrap();
    let stale_over_20 = DaemonInfo::now(
        std::process::id(),
        live20_sock.clone(),
        live20.ws_addr().port(),
        "0.5.0",
    )
    .with_protocol_version("1.9");
    bsk::daemon::info::write_to_path(&stale_over_20, &live20_home.path().join("daemon.json"))
        .unwrap();

    let ok_out = run_cli(live20_home.path(), &["session", "list", "--json"]).await;
    assert!(
        ok_out.status.success(),
        "live probe against real 2.0 daemon must recover from stale 1.9 daemon.json: stdout={} stderr={}",
        String::from_utf8_lossy(&ok_out.stdout),
        String::from_utf8_lossy(&ok_out.stderr)
    );
    live20.shutdown().await;

    // 3. Live 1.9 IPC listener: live probe confirms 1.9 and both normal CLI commands and
    //    `recipe draft` reject with clear restart-or-update guidance.
    let live19_home = crate::support::short_tempdir();
    let live19_sock = live19_home.path().join("live19.sock");
    let live19_daemon = daemon::run(
        DaemonConfig::new(0).with_local_auth(bsk::daemon::local_auth::LocalAuthMode::TrustLocal),
        None,
    )
    .await
    .unwrap();
    let live19_info = DaemonInfo::now(
        std::process::id(),
        live19_sock.clone(),
        live19_daemon.ws_addr().port(),
        "0.5.0",
    )
    .with_protocol_version("1.9");
    bsk::daemon::info::write_to_path(&live19_info, &live19_home.path().join("daemon.json"))
        .unwrap();

    let handler19 = daemon::ipc::full_handler(
        daemon::ipc::DaemonStatus {
            started_at: std::time::Instant::now(),
            ws_port: live19_daemon.ws_addr().port(),
            sock_path: live19_sock.clone(),
            daemon_version: "0.5.0",
            protocol_version: "1.9",
        },
        live19_daemon.state(),
    );
    let listener19 = daemon::ipc::bind(&live19_sock).await.unwrap();
    let (stop19_tx, stop19_rx) = tokio::sync::oneshot::channel::<()>();
    let srv19 = tokio::spawn(daemon::ipc::serve(
        listener19,
        handler19,
        || {},
        || {},
        || {},
        async move {
            let _ = stop19_rx.await;
        },
    ));

    for args in [
        &["session", "list", "--json"][..],
        &[
            "recipe",
            "draft",
            "--session",
            "s-19",
            "--name",
            "demo",
            "--description",
            "demo",
            "--json",
        ][..],
    ] {
        let out = run_cli(live19_home.path(), args).await;
        assert!(
            !out.status.success(),
            "live 1.9 daemon must be rejected for {args:?}"
        );
        let combined = format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert!(
            combined.contains("daemon protocol 1.9 is incompatible")
                && combined.contains("bsk daemon restart"),
            "expected protocol 1.9 incompatibility with restart hint ({args:?}): {combined}"
        );
    }

    let _ = stop19_tx.send(());
    let _ = srv19.await;
    live19_daemon.shutdown().await;
}

/// Top-level CLI -> Daemon -> Extension integration test for compact token budgets:
/// - `bsk open` applies chrome-aware preview (`truncated=true`), `--max-tokens 0` / `--full` restore full VOM
/// - `bsk step` emits `incremental_diff` + `post.obs`/`post.ctx` on same-doc baseline, while keeping
///   full cache intact and falling back to full preview on `frame_replaced`
/// - `bsk read`, `bsk network`, `bsk console`, `bsk extract`, and `bsk get-html` enforce default caps & `--out`
#[tokio::test]
async fn token_budget_preview_incremental_diff_and_diagnostic_caps_e2e() {
    use std::fmt::Write as _;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let mut page_v1 = String::from(
        "@vom 1\n@view 1280x800\n@layers 1 focus=L1\nL1 page\n  RootWebArea \"Shop\"\n    banner\n      search\n        @e1 searchbox \"Search\" [empty]\n      navigation \"Categories\"\n        list\n",
    );
    for i in 1..=60 {
        let _ = writeln!(page_v1, "          @e{} link \"Category {i}\"", 10 + i);
    }
    page_v1.push_str("    main\n      heading \"Results\"\n      @e2 checkbox \"12+ Pairs\" [unchecked]\n      paragraph \"Showing 1-24\"\n      list\n");
    for i in 1..=35 {
        let _ = writeln!(
            page_v1,
            "        listitem\n          @e{} link \"Heavy Duty Shoe Rack Model {i} (Holds 16 Pairs)\"\n          StaticText \"${}.99\"",
            200 + i,
            19 + i
        );
    }
    page_v1.push_str("    contentinfo\n      navigation \"Footer\"\n        list\n");
    for i in 1..=45 {
        let _ = writeln!(
            page_v1,
            "          @e{} link \"Help Policy Topic {i}\"",
            400 + i
        );
    }

    let page_v2 = page_v1
        .replace(
            "@e2 checkbox \"12+ Pairs\" [unchecked]",
            "@e2 checkbox \"12+ Pairs\" [checked]",
        )
        .replace("paragraph \"Showing 1-24\"", "paragraph \"Filtered 1-12\"");
    let page_v3_nav = page_v1.replace("RootWebArea \"Shop\"", "RootWebArea \"Checkout\"");

    let coop_calls = Arc::new(AtomicUsize::new(0));
    let seen_max_tokens = Arc::new(Mutex::new(Vec::<Option<u64>>::new()));
    let seen_net_limits = Arc::new(Mutex::new(Vec::<Option<u64>>::new()));
    let seen_html_max_bytes = Arc::new(Mutex::new(Vec::<Option<u64>>::new()));

    let coop_calls_h = Arc::clone(&coop_calls);
    let seen_max_tokens_h = Arc::clone(&seen_max_tokens);
    let seen_net_limits_h = Arc::clone(&seen_net_limits);
    let seen_html_max_bytes_h = Arc::clone(&seen_html_max_bytes);
    let p1 = page_v1.clone();
    let p2 = page_v2.clone();
    let p3 = page_v3_nav.clone();

    let env = IsolatedEnv::start(move |req| match &req.method {
        Method::ToolNavigate => ResponseBody::Ok(json!({
            "tab_id": 11,
            "url": "https://shop.test/search",
            "final_url": "https://shop.test/search",
            "reached": "load"
        })),
        Method::ToolClick => ResponseBody::Ok(json!({
            "tab_id": 11,
            "used_ref": "e2",
            "x": 20.0,
            "y": 40.0
        })),
        Method::ToolWaitForElement => {
            let wait = req.params.as_ref().unwrap();
            assert_eq!(wait["tab_id"], 11);
            assert_eq!(wait["selector"], "#filtered-results");
            ResponseBody::Ok(json!({"tab_id": 11, "satisfied": true}))
        }
        Method::ToolCooperate => {
            let max_tok = req
                .params
                .as_ref()
                .and_then(|p| p.get("max_tokens"))
                .and_then(Value::as_u64);
            seen_max_tokens_h.lock().unwrap().push(max_tok);
            let call = coop_calls_h.fetch_add(1, Ordering::SeqCst);
            match call {
                0 => ResponseBody::Ok(json!({
                    "tab_id": 11,
                    "control_policy": "target",
                    "kind": "baseline",
                    "baseline_reason": "no_previous_observation",
                    "history_complete": true,
                    "context_id": "ctx-shop-1",
                    "observation_id": "obs-shop-1",
                    "changes": [],
                    "observation": {
                        "observation_id": "obs-shop-1",
                        "tab_id": 11,
                        "text": p1,
                        "ref_count": 150,
                        "truncated": false
                    },
                    "state": { "mode": "ready", "revision": 1 }
                })),
                1 => ResponseBody::Ok(json!({
                    "tab_id": 11,
                    "control_policy": "target",
                    "kind": "baseline",
                    "baseline_reason": "fields_changed",
                    "history_complete": true,
                    "context_id": "ctx-shop-1",
                    "observation_id": "obs-shop-2",
                    "previous_observation_id": "obs-shop-1",
                    "changes": [],
                    "observation": {
                        "observation_id": "obs-shop-2",
                        "tab_id": 11,
                        "text": p2,
                        "ref_count": 150,
                        "truncated": false
                    },
                    "state": { "mode": "ready", "revision": 2 }
                })),
                2 => ResponseBody::Ok(json!({
                    "tab_id": 11,
                    "control_policy": "target",
                    "kind": "unchanged",
                    "history_complete": true,
                    "context_id": "ctx-shop-1",
                    "previous_context_id": "ctx-shop-1",
                    "observation_id": "obs-shop-2",
                    "previous_observation_id": "obs-shop-2",
                    "changes": [],
                    "state": { "mode": "ready", "revision": 2 }
                })),
                _ => ResponseBody::Ok(json!({
                    "tab_id": 11,
                    "control_policy": "target",
                    "kind": "baseline",
                    "baseline_reason": "frame_replaced",
                    "history_complete": true,
                    "context_id": "ctx-shop-1",
                    "observation_id": "obs-shop-3",
                    "previous_observation_id": "obs-shop-2",
                    "changes": [],
                    "observation": {
                        "observation_id": "obs-shop-3",
                        "tab_id": 11,
                        "text": p3,
                        "ref_count": 150,
                        "truncated": false
                    },
                    "state": { "mode": "ready", "revision": 3 }
                })),
            }
        }
        Method::ToolRead => {
            let items: Vec<Value> = (1..=35)
                .map(|i| {
                    json!({
                        "ref": format!("@e{}", 200 + i),
                        "values": {
                            "text": format!("\n\n   Rack {i}   {}   \n", "durable metal shelf ".repeat(35))
                        },
                        "redacted": []
                    })
                })
                .collect();
            ResponseBody::Ok(json!({
                "tab_id": 11,
                "page_url": "https://shop.test/search",
                "frame_url": "https://shop.test/search",
                "frame_id": "root",
                "title": "Shop",
                "captured_at": "2026-12-17T00:00:00Z",
                "items": items,
                "truncated": false,
                "scope": "current_dom"
            }))
        }
        Method::ToolNetwork => {
            let limit = req
                .params
                .as_ref()
                .and_then(|p| p.get("limit"))
                .and_then(Value::as_u64);
            seen_net_limits_h.lock().unwrap().push(limit);
            let entries: Vec<Value> = (1..=80)
                .map(|i| {
                    let status = if i == 5 { 500 } else { 200 };
                    json!({
                        "sequence": i,
                        "kind": "response",
                        "method": "GET",
                        "url": format!("https://shop.test/api/items?page={i}&pad={}", "x".repeat(160)),
                        "resource_type": "fetch",
                        "status": status,
                        "status_text": if status == 500 { "Internal Server Error" } else { "OK" },
                        "mime_type": "application/json",
                        "timestamp": 1_700_000_000_000.0 + (i as f64),
                        "truncated": false
                    })
                })
                .collect();
            ResponseBody::Ok(json!({
                "tab_id": 11,
                "entries": entries,
                "next_since": 80,
                "truncated": false
            }))
        }
        Method::ToolConsole => {
            let entries: Vec<Value> = (1..=50)
                .map(|i| {
                    json!({
                        "sequence": i,
                        "kind": "console",
                        "level": if i % 10 == 0 { "error" } else { "info" },
                        "text": format!("console event {i} {}", "detail ".repeat(40)),
                        "timestamp": 1_700_000_000_000.0 + (i as f64),
                        "truncated": false
                    })
                })
                .collect();
            ResponseBody::Ok(json!({
                "tab_id": 11,
                "entries": entries,
                "next_since": 50,
                "truncated": false
            }))
        }
        Method::ToolExtract => ResponseBody::Ok(json!({
            "schema_version": 1,
            "kind": "table",
            "tab_id": 11,
            "source": {
                "page_url": "https://shop.test/search",
                "frame_url": "https://shop.test/search",
                "frame_id": "root",
                "title": "Shop",
                "captured_at": "2026-12-17T00:00:00Z",
                "selector": "#results"
            },
            "columns": [
                { "key": "name", "name": "Name", "header_path": ["Name"], "name_source": "header" },
                { "key": "price", "name": "Price", "header_path": ["Price"], "name_source": "header" }
            ],
            "rows": [
                { "name": "Rack A", "price": "$24.99" },
                { "name": "Rack B", "price": "$29.99" }
            ],
            "row_sources": [
                { "row": 0, "source_row": 1, "row_kind": "data", "locator": "tr:nth-of-type(1)" },
                { "row": 1, "source_row": 2, "row_kind": "data", "locator": "tr:nth-of-type(2)" }
            ],
            "spans": [],
            "coverage": {
                "scope": "loaded_dom",
                "rows_returned": 2,
                "truncated": false,
                "dataset_complete": "incomplete"
            },
            "warnings": ["partial_dom_dataset"]
        })),
        Method::ToolGetHtml => {
            let max_bytes = req
                .params
                .as_ref()
                .and_then(|p| p.get("max_bytes"))
                .and_then(Value::as_u64);
            seen_html_max_bytes_h.lock().unwrap().push(max_bytes);
            ResponseBody::Ok(json!({
                "tab_id": 11,
                "html": "<div>ok</div>",
                "truncated": false,
                "byte_size": 13
            }))
        }
        _ => ResponseBody::Ok(json!({})),
    })
    .await;
    // Production daemons advertise envelope + compact_vom capabilities in daemon.json.
    {
        let info_path = env.home.path().join("daemon.json");
        let mut info: DaemonInfo =
            serde_json::from_slice(&std::fs::read(&info_path).unwrap()).unwrap();
        info.ipc_envelope = true;
        info.compact_vom = true;
        info.protocol_version = Some(bsk::daemon::state::PROTOCOL_VERSION.into());
        std::fs::write(&info_path, serde_json::to_vec(&info).unwrap()).unwrap();
    }

    // 1. `bsk open` folds chrome/long page into compact preview with `truncated=true`.
    let open_out = env
        .run_bsk(&["open", "https://shop.test/search"], &[])
        .await;
    assert!(open_out.status.success());
    let open_txt = String::from_utf8(open_out.stdout).unwrap();
    assert!(open_txt.contains("[presentation truncated=true complete=false"));
    assert!(open_txt.contains("@e1 searchbox \"Search\""));
    assert!(open_txt.contains("@e2 checkbox \"12+ Pairs\" [unchecked]"));
    assert!(!open_txt.contains("Help Policy Topic 25"));

    // 2. A successful DOM wait still returns a compact diff and short IDs.
    let step_out = env
        .run_bsk(
            &[
                "step",
                "--action",
                "click",
                "--params",
                r#"{"ref":"e2"}"#,
                "--until-visible",
                "#filtered-results",
            ],
            &[],
        )
        .await;
    assert!(step_out.status.success());
    let step_json: Value = serde_json::from_slice(&step_out.stdout).unwrap();
    assert_eq!(step_json["readiness"]["satisfied"], true);
    assert_eq!(step_json["rpc_calls"], 3);
    assert_eq!(step_json["post"]["obs"], "o2");
    assert_eq!(step_json["post"]["ctx"], "c1");
    assert_eq!(
        step_json["post"]["presentation"]["strategy"],
        "incremental_diff"
    );
    let diff_text = step_json["post"]["observation"]["text"].as_str().unwrap();
    assert!(diff_text.starts_with("@vom-diff 1\n"));
    assert!(diff_text.contains("+       @e2 checkbox \"12+ Pairs\" [checked]"));
    assert!(diff_text.contains("+       paragraph \"Filtered 1-12\""));
    assert!(!diff_text.contains("Help Policy Topic 25"));

    // 3. Unbounded capture still limits stdout. Verify the full cached VOM separately.
    let file = env.home.path().join("unbounded.json");
    let full_out = env
        .run_bsk(
            &[
                "sync",
                "--max-tokens",
                "0",
                "--save-full",
                file.to_str().unwrap(),
            ],
            &[],
        )
        .await;
    assert!(full_out.status.success());
    let human = String::from_utf8(full_out.stdout).unwrap();
    assert!(human.contains("strategy=line_index") && human.len() < 3000);
    assert!(human.contains("list_links shown=35/35 omitted=0"));
    assert_eq!(human.matches("Heavy Duty Shoe Rack Model").count(), 35);
    let saved: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
    let full_txt = saved["observation"]["text"].as_str().unwrap();
    assert!(full_txt.contains("Help Policy Topic 45"));
    assert!(full_txt.contains("paragraph \"Filtered 1-12\""));
    assert_eq!(seen_max_tokens.lock().unwrap().last().copied(), Some(None));

    // 4. `frame_replaced` never uses `incremental_diff` — falls back to preview of the new page.
    let nav_sync_out = env.run_bsk(&["sync"], &[]).await;
    assert!(nav_sync_out.status.success());
    let nav_sync_txt = String::from_utf8(nav_sync_out.stdout).unwrap();
    assert!(nav_sync_txt.contains("RootWebArea \"Checkout\""));
    assert!(!nav_sync_txt.contains("@vom-diff 1"));

    // 5. `bsk read` compacts whitespace, caps human output, and supports `--out`.
    let read_out = env.run_bsk(&["read", "--selector", "li"], &[]).await;
    assert!(read_out.status.success());
    let read_txt = String::from_utf8(read_out.stdout).unwrap();
    assert!(read_txt.contains("truncated=true"));
    assert!(read_txt.contains("items omitted (read cap)"));
    let read_file = env.home.path().join("read-dump.json");
    let read_out_file = env
        .run_bsk(
            &[
                "read",
                "--selector",
                "li",
                "--out",
                read_file.to_str().unwrap(),
            ],
            &[],
        )
        .await;
    assert!(read_out_file.status.success());
    assert!(read_file.exists());
    // Reusing an existing `--out` path must fail before overwriting.
    let read_clobber = env
        .run_bsk(
            &[
                "read",
                "--selector",
                "li",
                "--out",
                read_file.to_str().unwrap(),
            ],
            &[],
        )
        .await;
    assert!(!read_clobber.status.success());

    // 6. `bsk network` caps `--limit 200 --json` with lossless `next_since`, defaults to 25, and supports `--failed` & `--out`.
    let net_def = env.run_bsk(&["network"], &[]).await;
    assert!(net_def.status.success());
    assert_eq!(seen_net_limits.lock().unwrap()[0], Some(25));

    let net_json_out = env
        .run_bsk(&["network", "--limit", "200", "--json"], &[])
        .await;
    assert!(net_json_out.status.success());
    assert!(net_json_out.stdout.len() <= 13 * 1024);
    let net_json: Value = serde_json::from_slice(&net_json_out.stdout).unwrap();
    assert_eq!(net_json["truncated"], true);
    let emitted = net_json["entries"].as_array().unwrap();
    assert!(emitted.len() < 80 && !emitted.is_empty());
    assert_eq!(
        net_json["next_since"].as_u64(),
        emitted.last().unwrap()["sequence"].as_u64()
    );

    let net_failed = env.run_bsk(&["network", "--failed"], &[]).await;
    assert!(net_failed.status.success());
    let failed_txt = String::from_utf8(net_failed.stdout).unwrap();
    assert!(failed_txt.contains("500") && failed_txt.contains("page=5"));
    assert!(!failed_txt.contains("page=1&"));

    // 7. `bsk console --level error` filters cleanly and caps stdout.
    let console_err = env.run_bsk(&["console", "--level", "error"], &[]).await;
    assert!(console_err.status.success());
    let console_txt = String::from_utf8(console_err.stdout).unwrap();
    assert!(console_txt.contains("console event 10"));
    assert!(!console_txt.contains("console event 1 "));

    // 8. `bsk extract table` emits compact tabular human view (surfacing completeness + warnings),
    //    while explicit `--format json` still outputs valid JSON without global `--json`.
    let extract_out = env.run_bsk(&["extract", "table"], &[]).await;
    assert!(extract_out.status.success());
    let extract_txt = String::from_utf8(extract_out.stdout).unwrap();
    assert!(extract_txt.contains("complete=incomplete"));
    assert!(extract_txt.contains("[warnings: partial_dom_dataset]"));
    assert!(extract_txt.contains("Rack A") && extract_txt.contains("$24.99"));
    assert!(!extract_txt.contains("row_sources"));

    let extract_explicit_json = env
        .run_bsk(&["extract", "table", "--format", "json"], &[])
        .await;
    assert!(extract_explicit_json.status.success());
    let parsed_extract: Value = serde_json::from_slice(&extract_explicit_json.stdout).unwrap();
    assert_eq!(parsed_extract["kind"], "table");
    assert_eq!(parsed_extract["rows"].as_array().unwrap().len(), 2);

    // 9. `bsk get-html` defaults to 16 KiB in human stdout and unbounded with `--full`.
    let html_compact = env.run_bsk(&["get-html"], &[]).await;
    assert!(html_compact.status.success());
    let html_full = env.run_bsk(&["get-html", "--full"], &[]).await;
    assert!(html_full.status.success());
    assert_eq!(
        *seen_html_max_bytes.lock().unwrap(),
        vec![Some(16 * 1024), None]
    );

    env.shutdown().await;
}

/// Top-level end-to-end verification across CLI binary -> daemon IPC -> mock extension:
/// 1) `bsk open` + `bsk sync` surface live `state.url`/`state.title` and keep `unchanged=true`
///    1-line slim (`vom_omitted=true`) even with Chrome 159 `inactive_document` `frame_gaps`;
/// 2) `bsk sync --full` reprints the full baseline WITHOUT poisoning `last_vom_diff_eligible`,
///    so the next `bsk sync` emits `@vom-diff 1`;
/// 3) `bsk sync --wait-for` timeout (fail-closed `publish_baseline = false`) keeps the unseen
///    polled baseline out of `vom_omitted=true` (replaying it on the next `unchanged` sync)
///    and prevents unseen bare/recipe syncs from becoming `@vom-diff 1` baselines;
/// 4) Compact `bsk step` strips internal `settle` from `post` while keeping `post.state.url`/`title`.
#[tokio::test]
async fn end_to_end_live_url_title_inactive_frame_gaps_full_sync_diff_and_compact_step() {
    use std::fmt::Write as _;
    use std::sync::atomic::{AtomicU32, Ordering};

    let mut page_a = String::from(
        "@vom 1\n@view 1280x800\n@layers 1 focus=L1\nL1 page\n  RootWebArea \"Catalog\"\n    main\n",
    );
    for i in 1..=60 {
        let _ = writeln!(page_a, "      @e{i} link \"Shoe Model {i} Heavy Duty\"");
    }
    let page_b = page_a.replace("Shoe Model 1 Heavy", "Shoe Model 1 SELECTED");
    let page_c = page_b.replace("Shoe Model 2 Heavy", "Shoe Model 2 SELECTED");
    let page_d = page_c.replace("Shoe Model 3 Heavy", "Shoe Model 3 UNSEEN");
    let page_d2 = page_d.replace("Shoe Model 5 Heavy", "Shoe Model 5 RECIPE_UNSEEN");
    let page_e = page_d2.replace("Shoe Model 4 Heavy", "Shoe Model 4 AFTER_TIMEOUT");

    let phase = Arc::new(AtomicU32::new(1));
    let phase_ext = Arc::clone(&phase);
    let p_a = page_a.clone();
    let p_b = page_b.clone();
    let p_c = page_c.clone();
    let p_d = page_d.clone();
    let p_d2 = page_d2.clone();
    let p_e = page_e.clone();

    let env = IsolatedEnv::start(move |req| match &req.method {
        Method::ToolNavigate => ResponseBody::Ok(json!({
            "tab_id": 11,
            "url": "https://shop.test/shoes",
            "final_url": "https://shop.test/shoes",
            "reached": "load"
        })),
        Method::ToolClick => ResponseBody::Ok(json!({
            "tab_id": 11,
            "clicked": true
        })),
        Method::ToolCooperate => match phase_ext.load(Ordering::SeqCst) {
            // 1. `bsk open` baseline with state.url & state.title.
            1 => ResponseBody::Ok(json!({
                "tab_id": 11,
                "control_policy": "target",
                "kind": "baseline",
                "baseline_reason": "no_previous_observation",
                "history_complete": true,
                "context_id": "ctx-1",
                "observation_id": "obs-1",
                "changes": [],
                "observation": {
                    "observation_id": "obs-1",
                    "tab_id": 11,
                    "text": p_a,
                    "ref_count": 60,
                    "truncated": false
                },
                "state": {
                    "mode": "ready",
                    "revision": 1,
                    "editing": false,
                    "url": "https://shop.test/shoes",
                    "title": "Shoes — Shop"
                }
            })),
            // 2. Plain `bsk sync`: unchanged + Chrome 159 `inactive_document` warmup frame_gap.
            2 => ResponseBody::Ok(json!({
                "tab_id": 11,
                "control_policy": "target",
                "kind": "unchanged",
                "history_complete": true,
                "previous_context_id": "ctx-1",
                "previous_observation_id": "obs-1",
                "context_id": "ctx-1",
                "observation_id": "obs-2",
                "changes": [],
                "frame_gaps": [{
                    "frame_id": 99,
                    "url": "https://www.google.com/search/warmup.html",
                    "reason": "inactive_document"
                }],
                "state": {
                    "mode": "ready",
                    "revision": 2,
                    "editing": false,
                    "url": "https://shop.test/shoes",
                    "title": "Shoes — Shop"
                }
            })),
            // 3. `bsk sync --full`: fresh baseline B -> printed in full, stays diff-eligible.
            3 => ResponseBody::Ok(json!({
                "tab_id": 11,
                "control_policy": "target",
                "kind": "baseline",
                "baseline_reason": "structure_changed",
                "history_complete": true,
                "context_id": "ctx-1",
                "observation_id": "obs-3",
                "changes": [],
                "observation": {
                    "observation_id": "obs-3",
                    "tab_id": 11,
                    "text": p_b,
                    "ref_count": 60,
                    "truncated": false
                },
                "state": {
                    "mode": "ready",
                    "revision": 3,
                    "editing": false,
                    "url": "https://shop.test/shoes",
                    "title": "Shoes — Shop"
                }
            })),
            // 4. Plain `bsk sync`: same-document baseline C -> MUST emit `@vom-diff 1` against B!
            4 => ResponseBody::Ok(json!({
                "tab_id": 11,
                "control_policy": "target",
                "kind": "baseline",
                "baseline_reason": "structure_changed",
                "history_complete": true,
                "context_id": "ctx-1",
                "observation_id": "obs-4",
                "changes": [],
                "observation": {
                    "observation_id": "obs-4",
                    "tab_id": 11,
                    "text": p_c,
                    "ref_count": 60,
                    "truncated": false
                },
                "state": {
                    "mode": "ready",
                    "revision": 4,
                    "editing": false,
                    "url": "https://shop.test/shoes",
                    "title": "Shoes — Shop"
                }
            })),
            // 5. `bsk sync --wait-for "NEVER_PRESENT" --timeout-ms 50` unseen poll D (times out).
            5 => ResponseBody::Ok(json!({
                "tab_id": 11,
                "control_policy": "target",
                "kind": "baseline",
                "baseline_reason": "structure_changed",
                "history_complete": true,
                "context_id": "ctx-1",
                "observation_id": "obs-5",
                "changes": [],
                "observation": {
                    "observation_id": "obs-5",
                    "tab_id": 11,
                    "text": p_d,
                    "ref_count": 60,
                    "truncated": false
                },
                "state": {
                    "mode": "ready",
                    "revision": 5,
                    "editing": false,
                    "url": "https://shop.test/shoes",
                    "title": "Shoes — Shop"
                }
            })),
            // 5b. Unchanged reply right after unseen poll D -> must replay D (no vom_omitted).
            6 => ResponseBody::Ok(json!({
                "tab_id": 11,
                "control_policy": "target",
                "kind": "unchanged",
                "history_complete": true,
                "previous_context_id": "ctx-1",
                "previous_observation_id": "obs-5",
                "context_id": "ctx-1",
                "observation_id": "obs-5b",
                "changes": [],
                "state": {
                    "mode": "ready",
                    "revision": 6,
                    "editing": false,
                    "url": "https://shop.test/shoes",
                    "title": "Shoes — Shop"
                }
            })),
            // 5c. Subsequent unchanged reply after D was replayed -> may omit VOM.
            7 => ResponseBody::Ok(json!({
                "tab_id": 11,
                "control_policy": "target",
                "kind": "unchanged",
                "history_complete": true,
                "previous_context_id": "ctx-1",
                "previous_observation_id": "obs-5b",
                "context_id": "ctx-1",
                "observation_id": "obs-5c",
                "changes": [],
                "state": {
                    "mode": "ready",
                    "revision": 7,
                    "editing": false,
                    "url": "https://shop.test/shoes",
                    "title": "Shoes — Shop"
                }
            })),
            // 5d. Bare non-published sync (e.g. `bsk recipe run` / older client) captures unseen D2.
            8 => ResponseBody::Ok(json!({
                "tab_id": 11,
                "control_policy": "target",
                "kind": "baseline",
                "baseline_reason": "structure_changed",
                "history_complete": true,
                "context_id": "ctx-1",
                "observation_id": "obs-6",
                "changes": [],
                "observation": {
                    "observation_id": "obs-6",
                    "tab_id": 11,
                    "text": p_d2,
                    "ref_count": 60,
                    "truncated": false
                },
                "state": {
                    "mode": "ready",
                    "revision": 8,
                    "editing": false,
                    "url": "https://shop.test/shoes",
                    "title": "Shoes — Shop"
                }
            })),
            // 6. Plain `bsk sync`: baseline E after unseen bare sync D2 -> MUST NOT diff against D2!
            9 => ResponseBody::Ok(json!({
                "tab_id": 11,
                "control_policy": "target",
                "kind": "baseline",
                "baseline_reason": "structure_changed",
                "history_complete": true,
                "context_id": "ctx-1",
                "observation_id": "obs-7",
                "changes": [],
                "observation": {
                    "observation_id": "obs-7",
                    "tab_id": 11,
                    "text": p_e,
                    "ref_count": 60,
                    "truncated": false
                },
                "state": {
                    "mode": "ready",
                    "revision": 9,
                    "editing": false,
                    "url": "https://shop.test/shoes",
                    "title": "Shoes — Shop"
                }
            })),
            // 7. Compact `bsk step` post-sync -> unchanged, strips `settle`, keeps `state.url`/`title`.
            _ => ResponseBody::Ok(json!({
                "tab_id": 11,
                "control_policy": "target",
                "kind": "unchanged",
                "history_complete": true,
                "previous_context_id": "ctx-1",
                "previous_observation_id": "obs-7",
                "context_id": "ctx-1",
                "observation_id": "obs-8",
                "changes": [],
                "state": {
                    "mode": "ready",
                    "revision": 10,
                    "editing": false,
                    "url": "https://shop.test/shoes",
                    "title": "Shoes — Shop"
                }
            })),
        },
        other => panic!("unexpected RPC {other:?}"),
    })
    .await;

    // Enable full envelope + compact_vom + publish_baseline capabilities in daemon.json (matching daemon::start).
    let mut info = DaemonInfo::now(
        std::process::id(),
        env.sock.clone(),
        env.handle.ws_addr().port(),
        bsk::daemon::state::DAEMON_VERSION,
    )
    .with_protocol_version(bsk::daemon::state::PROTOCOL_VERSION)
    .with_ipc_envelope(true);
    info.compact_vom = true;
    info.publish_baseline = true;
    std::fs::write(
        env.home.path().join("daemon.json"),
        serde_json::to_vec(&info).unwrap(),
    )
    .unwrap();

    // 1. `bsk open`
    let open_out = env.run_bsk(&["open", "https://shop.test/shoes"], &[]).await;
    assert!(open_out.status.success());
    let open_txt = String::from_utf8(open_out.stdout).unwrap();
    assert!(open_txt.contains("url=\"https://shop.test/shoes\" title=\"Shoes — Shop\""));

    // 2. Plain `bsk sync` with `inactive_document` warmup frame_gap -> 1-line slim with live url/title.
    phase.store(2, Ordering::SeqCst);
    let sync_unchanged = env.run_bsk(&["sync"], &[]).await;
    assert!(sync_unchanged.status.success());
    let unchanged_txt = String::from_utf8(sync_unchanged.stdout).unwrap();
    assert!(unchanged_txt.contains("unchanged=true vom_omitted=true"));
    assert!(unchanged_txt.contains("url=\"https://shop.test/shoes\" title=\"Shoes — Shop\""));
    assert!(
        !unchanged_txt.contains("Shoe Model"),
        "unchanged sync with inactive_document gap must stay 1-line slim: {unchanged_txt}"
    );

    // 3. `bsk sync --full` reprints full page B AND stays diff-eligible.
    phase.store(3, Ordering::SeqCst);
    let sync_full = env.run_bsk(&["sync", "--full"], &[]).await;
    assert!(sync_full.status.success());
    let full_txt = String::from_utf8(sync_full.stdout).unwrap();
    assert!(full_txt.contains("Shoe Model 1 SELECTED"));
    assert!(!full_txt.contains("@vom-diff 1"));

    // 4. Next plain `bsk sync` emits `@vom-diff 1` against full-displayed B!
    phase.store(4, Ordering::SeqCst);
    let sync_diff = env.run_bsk(&["sync"], &[]).await;
    assert!(sync_diff.status.success());
    let diff_txt = String::from_utf8(sync_diff.stdout).unwrap();
    assert!(
        diff_txt.contains("strategy=incremental_diff")
            && diff_txt.contains("recover=\"bsk sync --find")
            && !diff_txt.contains("--match-text")
            && diff_txt.contains("@vom-diff 1"),
        "sync after `bsk sync --full` must emit incremental diff without recommending --match-text: {diff_txt}"
    );
    assert!(diff_txt.contains("Shoe Model 2 SELECTED"));

    // 5. `bsk sync --wait-for` timeout captures unseen poll D (`publish_baseline = false`).
    phase.store(5, Ordering::SeqCst);
    let wait_timeout = env
        .run_bsk(
            &["sync", "--wait-for", "NEVER_PRESENT", "--timeout-ms", "50"],
            &[],
        )
        .await;
    assert!(!wait_timeout.status.success());

    // 5b. If the page stays still right after timed-out `--wait-for`, plain `bsk sync`
    //     MUST replay unseen D (not hide it behind `vom_omitted=true`), and only then
    //     may a subsequent `unchanged` sync omit VOM.
    phase.store(6, Ordering::SeqCst);
    let replay_unseen = env.run_bsk(&["sync"], &[]).await;
    assert!(replay_unseen.status.success());
    let replay_txt = String::from_utf8(replay_unseen.stdout).unwrap();
    assert!(
        !replay_txt.contains("vom_omitted=true"),
        "must not emit vom_omitted=true for unseen cached baseline D: {replay_txt}"
    );
    assert!(
        replay_txt.contains("Shoe Model 3 UNSEEN"),
        "must replay unseen cached baseline D on next unchanged sync: {replay_txt}"
    );
    phase.store(7, Ordering::SeqCst);
    let after_replay = env.run_bsk(&["sync"], &[]).await;
    assert!(after_replay.status.success());
    let after_replay_txt = String::from_utf8(after_replay.stdout).unwrap();
    assert!(
        after_replay_txt.contains("unchanged=true vom_omitted=true"),
        "once D was replayed, subsequent unchanged sync must omit VOM: {after_replay_txt}"
    );

    // 5c. Bare `bsk cooperate sync` without `publish_baseline` (matching `bsk recipe run`
    //     or older non-publishing clients) fails closed and never poisons the diff baseline.
    phase.store(8, Ordering::SeqCst);
    let bare_sync = env.run_bsk(&["cooperate", "sync"], &[]).await;
    assert!(bare_sync.status.success());

    // 6. Next plain `bsk sync` MUST NOT diff against unseen bare sync D2!
    phase.store(9, Ordering::SeqCst);
    let sync_after_wait = env.run_bsk(&["sync"], &[]).await;
    assert!(sync_after_wait.status.success());
    let after_wait_txt = String::from_utf8(sync_after_wait.stdout).unwrap();
    assert!(
        !after_wait_txt.contains("@vom-diff 1"),
        "must not diff against unseen non-published baseline D2: {after_wait_txt}"
    );
    assert!(after_wait_txt.contains("Shoe Model 4 AFTER_TIMEOUT"));

    // 7. Compact `bsk step` strips internal `settle` from `post` and exposes `post.state.url`/`title`.
    phase.store(10, Ordering::SeqCst);
    let step_out = env
        .run_bsk(
            &["step", "--action", "click", "--params", r#"{"ref":"e1"}"#],
            &[],
        )
        .await;
    assert!(step_out.status.success());
    let step_json: Value = serde_json::from_slice(&step_out.stdout).unwrap();
    assert!(
        step_json["post"].get("settle").is_none(),
        "compact step post must strip internal settle: {step_json}"
    );
    assert_eq!(step_json["post"]["state"]["url"], "https://shop.test/shoes");
    assert_eq!(step_json["post"]["state"]["title"], "Shoes — Shop");

    env.shutdown().await;
}

/// Search the full cached page behind a compact preview, then replay it explicitly.
#[tokio::test]
async fn end_to_end_targeted_sync_find_main_first_preview_and_full_replay() {
    use std::fmt::Write as _;
    use std::sync::atomic::{AtomicU32, Ordering};

    let mut page_v1 = String::from(
        "@vom 1\n@view 1280x800\n@layers 1 focus=L1\nL1 page\n  RootWebArea \"Orders Admin\"\n    complementary \"Admin Menu\"\n",
    );
    for i in 1..=80 {
        let _ = writeln!(page_v1, "      @e{i} link \"Sidebar Item {i} Settings\"");
    }
    page_v1.push_str(
        "    main\n      heading \"Orders\"\n      form \"Search\"\n        @e200 textbox \"Keyword\" [empty]\n        @e201 button \"Filter\"\n      table\n",
    );
    for i in 1..=120 {
        let _ = writeln!(
            page_v1,
            "        row \"000000{i:03} Customer {i}\"\n          @e{} checkbox \"Select\" [ctx: 000000{i:03}]\n          @e{} link \"View\" [ctx: 000000{i:03}]\n          cell \"user{i}@shop.test\"",
            300 + i * 2,
            300 + i * 2 + 1
        );
    }
    let page_v2 = page_v1.replace("user115@shop.test", "user115-updated@shop.test");

    let phase = Arc::new(AtomicU32::new(1));
    let phase_ext = Arc::clone(&phase);
    let p1 = page_v1.clone();
    let p2 = page_v2.clone();
    let obs_seq = Arc::new(AtomicU32::new(1));
    let obs_seq_ext = Arc::clone(&obs_seq);
    let ctx_gen = Arc::new(AtomicU32::new(1));
    let ctx_gen_ext = Arc::clone(&ctx_gen);

    let env = IsolatedEnv::start(move |req| match &req.method {
        Method::ToolNavigate => ResponseBody::Ok(json!({
            "tab_id": 21,
            "url": "https://admin.test/orders",
            "final_url": "https://admin.test/orders",
            "reached": "load"
        })),
        Method::ToolClick => ResponseBody::Ok(json!({
            "tab_id": 21,
            "clicked": true
        })),
        Method::ToolCooperate => {
            let n = obs_seq_ext.fetch_add(1, Ordering::SeqCst);
            let cg = ctx_gen_ext.load(Ordering::SeqCst);
            match phase_ext.load(Ordering::SeqCst) {
                1 => ResponseBody::Ok(json!({
                    "tab_id": 21,
                    "control_policy": "target",
                    "kind": "baseline",
                    "baseline_reason": "no_previous_observation",
                    "history_complete": true,
                    "context_id": format!("ctx-{cg}"),
                    "observation_id": format!("obs-{n}"),
                    "changes": [],
                    "observation": {
                        "observation_id": format!("obs-{n}"),
                        "tab_id": 21,
                        "text": p1,
                        "ref_count": 320,
                        "truncated": false
                    },
                    "state": {
                        "mode": "ready",
                        "revision": n,
                        "editing": false,
                        "url": "https://admin.test/orders",
                        "title": "Orders Admin"
                    }
                })),
                2 => ResponseBody::Ok(json!({
                    "tab_id": 21,
                    "control_policy": "target",
                    "kind": "unchanged",
                    "history_complete": true,
                    "previous_context_id": format!("ctx-{cg}"),
                    "previous_observation_id": format!("obs-{}", n.saturating_sub(1)),
                    "context_id": format!("ctx-{cg}"),
                    "observation_id": format!("obs-{n}"),
                    "changes": [],
                    "state": {
                        "mode": "ready",
                        "revision": n,
                        "editing": false,
                        "url": "https://admin.test/orders",
                        "title": "Orders Admin"
                    }
                })),
                _ => {
                    let next_cg = ctx_gen_ext.fetch_add(1, Ordering::SeqCst) + 1;
                    ResponseBody::Ok(json!({
                        "tab_id": 21,
                        "control_policy": "target",
                        "kind": "baseline",
                        "baseline_reason": "structure_changed",
                        "history_complete": true,
                        "context_id": format!("ctx-{next_cg}"),
                        "observation_id": format!("obs-{n}"),
                        "changes": [],
                        "observation": {
                            "observation_id": format!("obs-{n}"),
                            "tab_id": 21,
                            "text": p2,
                            "ref_count": 320,
                            "truncated": false
                        },
                        "state": {
                            "mode": "ready",
                            "revision": n,
                            "editing": false,
                            "url": "https://admin.test/orders",
                            "title": "Orders Admin"
                        }
                    }))
                }
            }
        }
        other => panic!("unexpected RPC {other:?}"),
    })
    .await;

    let mut info = DaemonInfo::now(
        std::process::id(),
        env.sock.clone(),
        env.handle.ws_addr().port(),
        bsk::daemon::state::DAEMON_VERSION,
    )
    .with_protocol_version(bsk::daemon::state::PROTOCOL_VERSION)
    .with_ipc_envelope(true);
    info.compact_vom = true;
    info.publish_baseline = true;
    std::fs::write(
        env.home.path().join("daemon.json"),
        serde_json::to_vec(&info).unwrap(),
    )
    .unwrap();

    // 1. Compact `bsk open` prioritizes `<main>` over the 80-link sidebar and recommends `--find`.
    let open_out = env
        .run_bsk(&["open", "https://admin.test/orders"], &[])
        .await;
    assert!(open_out.status.success());
    let open_txt = String::from_utf8(open_out.stdout).unwrap();
    assert!(
        open_txt
            .contains("recover=\"bsk sync --find '<text>', --start-line N, or bsk read/extract\"")
    );
    assert!(open_txt.contains("textbox \"Keyword\""));
    assert!(open_txt.contains("000000001"));
    assert!(!open_txt.contains("Sidebar Item 70"));
    assert!(!open_txt.contains("user115@shop.test"));

    // 2. Targeted `bsk sync --find` locates an omitted deep row ref cleanly in < 1 KiB.
    phase.store(2, Ordering::SeqCst);
    let find_hit = env
        .run_bsk(&["sync", "--find", "user115@shop.test"], &[])
        .await;
    assert!(find_hit.status.success());
    let find_txt = String::from_utf8(find_hit.stdout).unwrap();
    assert!(
        find_txt.len() < 1200,
        "find output must be tiny: {find_txt}"
    );
    assert!(find_txt.contains("link \"View\" [ctx: 000000115]"));
    assert!(find_txt.contains("matched_lines=1"));

    // 3. `bsk sync --find` miss never dumps the full page.
    let find_miss = env.run_bsk(&["sync", "--find", "no-such-order"], &[]).await;
    assert!(find_miss.status.success());
    let miss_txt = String::from_utf8(find_miss.stdout).unwrap();
    assert!(miss_txt.len() < 512);
    assert!(miss_txt.contains("[no VOM lines matched --find \"no-such-order\""));

    // Explicit full sync must stay bounded without depending on any previously shown page.
    for args in [
        &["sync", "--full"][..],
        &["sync", "--full"][..],
        &["sync", "--no-compact"][..],
        &["sync", "--max-tokens", "0"][..],
    ] {
        let output = env.run_bsk(args, &[]).await;
        assert!(output.status.success());
        let text = String::from_utf8(output.stdout).unwrap();
        assert!(text.len() < 3000 && text.contains("strategy=line_index"));
        assert!(text.contains("--start-line") && text.contains("--save-full"));
        assert!(!text.contains("vom_omitted=true"));
    }
    assert!(miss_txt.contains("bsk sync --start-line 1") && !miss_txt.contains("--full"));
    let target = page_v1
        .lines()
        .position(|l| l.contains("user115@shop.test"))
        .unwrap()
        + 1;
    assert!(find_txt.contains(&format!("first_match_line={target}")));

    // Paging a cached result must keep the original live references. Save before
    // presenting a window and verify that the file includes both ends of the page.
    let path = env.home.path().join("orders.json");
    let args = [
        "sync",
        "--start-line",
        &target.to_string(),
        "--line-count",
        "2",
        "--save-full",
        path.to_str().unwrap(),
    ];
    let window = env.run_bsk(&args, &[]).await;
    assert!(window.status.success(), "{window:?}");
    let text = String::from_utf8(window.stdout).unwrap();
    assert!(text.contains("user115@shop.test") && !text.contains("Sidebar Item 70"));
    assert!(text.contains(&format!(
        "next=\"bsk sync --start-line {} --line-count 2\"",
        target + 2
    )));
    let data = std::fs::read(&path).unwrap();
    let saved: Value = serde_json::from_slice(&data).unwrap();
    assert_eq!(saved["observation"]["text"], page_v1);
    assert_eq!(saved["observation_origin"]["kind"], "reused");
    let before = obs_seq.load(Ordering::SeqCst);
    assert!(!env.run_bsk(&args, &[]).await.status.success());
    assert_eq!(obs_seq.load(Ordering::SeqCst), before);
    assert_eq!(std::fs::read(&path).unwrap(), data);
    let local = env
        .run_bsk(
            &[
                "view",
                path.to_str().unwrap(),
                "--find",
                "Sidebar Item 70",
                "--line-count",
                "3",
            ],
            &[],
        )
        .await;
    assert!(local.status.success());
    let local: Value = serde_json::from_slice(&local.stdout).unwrap();
    assert_eq!(local["browser_calls"], 0);
    assert!(local["text"].as_str().unwrap().contains("Sidebar Item 70"));

    let ranged = env
        .run_bsk(
            &[
                "sync",
                "--start-line",
                &target.to_string(),
                "--line-count",
                "1",
                "--json",
            ],
            &[],
        )
        .await;
    assert!(ranged.status.success());
    let partial: Value = serde_json::from_slice(&ranged.stdout).unwrap();
    assert_eq!(partial["presentation"]["next_line"], target + 1);
    assert_eq!(partial["observation"]["truncated"], true);
    assert_eq!(partial["capture_truncated"], false);
    assert_eq!(
        partial["observation"]["text"],
        page_v1.lines().nth(target - 1).unwrap()
    );

    // `--full --json` still hydrates full VOM on unchanged pages for programmatic consumers.
    let full_json = env.run_bsk(&["sync", "--full", "--json"], &[]).await;
    assert!(full_json.status.success());
    let parsed: Value = serde_json::from_slice(&full_json.stdout).unwrap();
    assert!(
        parsed["vom"]
            .as_str()
            .unwrap_or("")
            .contains("user115@shop.test")
    );

    // Both re-sampled and cached observations keep the new value addressable.
    for next_phase in [3, 3, 2] {
        phase.store(next_phase, Ordering::SeqCst);
        let output = env
            .run_bsk(
                &[
                    "sync",
                    "--start-line",
                    &target.to_string(),
                    "--line-count",
                    "1",
                ],
                &[],
            )
            .await;
        assert!(output.status.success());
        let text = String::from_utf8(output.stdout).unwrap();
        assert!(text.contains("user115-updated@shop.test"));
        assert!(!text.contains("vom_omitted=true"));
    }

    env.shutdown().await;
}
