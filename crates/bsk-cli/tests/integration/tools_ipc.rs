//! M6 integration: drive `tool.*` RPCs (tab_list / screenshot /
//! snapshot / get_html / extract) through the IPC + per-session queue + fake
//! extension and assert the wire shapes line up.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use bsk::daemon::{self, DaemonConfig};
use bsk::ipc_client::IpcClient;
use bsk_protocol::system::{HandshakeParams, HandshakeResult};
use bsk_protocol::tools::{
    ConsoleEntry, ConsoleEntryKind, ConsoleParams, ConsoleResult, ExtractAction, ExtractParams,
    ExtractResult, GetHtmlParams, GetHtmlResult, NetworkEntry, NetworkEntryKind, NetworkParams,
    NetworkResult, ObserveParams, ObserveResult, ScreenshotParams, ScreenshotResult,
    SessionStartParams, SessionStartResult, SnapshotParams, SnapshotResult, TabInfo, TabListParams,
    TabListResult, TabScope,
};
use bsk_protocol::{
    BrowserPeerInfo, ErrorCode, Frame, Method, RequestFrame, ResponseBody, ResponseFrame, RpcError,
};
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use rand::Rng;
use serde_json::{Value, json};
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::handshake::client::generate_key;
use tokio_tungstenite::tungstenite::http::Request;
use tokio_tungstenite::tungstenite::protocol::Message;

const TEST_EXT_ID: &str = "abcdefghijklmnopabcdefghijklmnop";

fn tempfile_path(prefix: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    let mut rng = rand::thread_rng();
    let suffix: String = (0..8)
        .map(|_| char::from_digit(rng.gen_range(0..16), 16).unwrap())
        .collect();
    p.push(format!("{prefix}-{}-{suffix}.sock", std::process::id()));
    p
}

async fn spawn_daemon() -> (daemon::DaemonHandle, PathBuf) {
    let port = 0;
    let sock = tempfile_path("bsk-test-tools");
    let handle = daemon::run(
        DaemonConfig::new(port).with_local_auth(bsk::daemon::local_auth::LocalAuthMode::TrustLocal),
        Some(sock.clone()),
    )
    .await
    .unwrap();
    (handle, sock)
}

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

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

async fn do_handshake(ws: &mut Ws) -> HandshakeResult {
    do_handshake_protocol(ws, bsk::daemon::state::PROTOCOL_VERSION).await
}
async fn do_handshake_protocol(ws: &mut Ws, protocol: &str) -> HandshakeResult {
    let params = HandshakeParams {
        client: bsk_protocol::EXTENSION_CLIENT_ID.into(),
        version: "0.1.0-dev.0".parse().unwrap(),
        protocol_version: protocol.into(),
        instance_id: TEST_EXT_ID.into(),
        browser: BrowserPeerInfo {
            name: "chrome".into(),
            version: "131.0".into(),
        },
        min_compatible_peer: Some("0.1.0-dev.0".parse().unwrap()),
        min_compatible_protocol: Some(bsk::daemon::state::MIN_COMPATIBLE_PROTOCOL.into()),
        label: "Test".into(),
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
    let text = match resp {
        Message::Text(t) => t,
        _ => panic!("expected text"),
    };
    let frame: ResponseFrame = serde_json::from_str(&text).unwrap();
    match frame.body {
        ResponseBody::Ok(v) => serde_json::from_value(v).unwrap(),
        ResponseBody::Err(e) => panic!("handshake rejected: {e:?}"),
    }
}

/// Fake extension that auto-replies to `tool.session_start` /
/// `tool.session_stop` and routes everything else through a closure
/// supplied by the test.
fn run_extension<F>(ws: Ws, reply: F)
where
    F: Fn(&RequestFrame) -> ResponseBody + Send + Sync + 'static,
{
    let (writer, reader) = ws.split();
    let writer: Arc<Mutex<SplitSink<Ws, Message>>> = Arc::new(Mutex::new(writer));
    let mut reader: SplitStream<Ws> = reader;
    let reply = Arc::new(reply);
    let mut window_id: i64 = 100;
    tokio::spawn(async move {
        while let Some(Ok(msg)) = reader.next().await {
            let text = match msg {
                Message::Text(t) => t,
                Message::Close(_) => break,
                _ => continue,
            };
            let frame: Frame = match serde_json::from_str(&text) {
                Ok(f) => f,
                Err(_) => continue,
            };
            let Frame::Request(req) = frame else {
                continue;
            };
            let body = match req.method {
                Method::ToolSessionStart => {
                    let _: SessionStartParams =
                        serde_json::from_value(req.params.clone().unwrap()).unwrap();
                    let id = window_id;
                    window_id += 1;
                    ResponseBody::Ok(
                        serde_json::to_value(SessionStartResult {
                            interaction: None,
                            agent_window_id: Some(id),
                        })
                        .unwrap(),
                    )
                }
                Method::ToolSessionStop => ResponseBody::Ok(json!({})),
                _ => reply(&req),
            };
            let resp = ResponseFrame {
                id: req.id.clone(),
                body,
            };
            let mut w = writer.lock().await;
            w.send(Message::Text(serde_json::to_string(&resp).unwrap()))
                .await
                .unwrap();
        }
    });
}

async fn ipc_session_start(sock: &PathBuf) -> String {
    let mut ipc = IpcClient::connect(sock).await.unwrap();
    #[derive(serde::Deserialize)]
    struct R {
        session_id: String,
    }
    let r: R = ipc
        .call::<(), _>("s", Method::SessionStart, None, Duration::from_secs(5))
        .await
        .unwrap()
        .expect("session.start ok");
    r.session_id
}

async fn ipc_tool_call<P: serde::Serialize, R: serde::de::DeserializeOwned>(
    sock: &PathBuf,
    method: Method,
    params: P,
) -> Result<R, RpcError> {
    let mut ipc = IpcClient::connect(sock).await.unwrap();
    ipc.call::<P, R>("t", method, Some(params), Duration::from_secs(15))
        .await
        .unwrap()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tab_list_round_trips_through_ipc_queue_and_ws() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        // Echo a representative tab list result.
        assert_eq!(req.method, Method::ToolTabList);
        let _: TabListParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        ResponseBody::Ok(
            serde_json::to_value(TabListResult {
                tabs: vec![TabInfo {
                    tab_id: 42,
                    title: Some("Example".into()),
                    url: Some("https://example.com/".into()),
                    window_id: Some(100),
                    active: Some(true),
                    scope: Some(TabScope::User),
                }],
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: TabListResult = ipc_tool_call(
        &sock,
        Method::ToolTabList,
        TabListParams {
            session_id: session_id.clone(),
            scope: TabScope::User,
        },
    )
    .await
    .expect("tab_list ok");
    assert_eq!(result.tabs.len(), 1);
    assert_eq!(result.tabs[0].tab_id, 42);
    assert_eq!(result.tabs[0].scope, Some(TabScope::User));
    handle.shutdown().await;
}

async fn disconnect_during_call(method: Method, mut params: Value) -> (String, RpcError) {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;
    // Answers session start, then drops the socket instead of answering the
    // tool call, as a crashed service worker would.
    let extension = tokio::spawn(async move {
        while let Some(Ok(Message::Text(text))) = ws.next().await {
            let Ok(Frame::Request(req)) = serde_json::from_str::<Frame>(&text) else {
                continue;
            };
            match req.method {
                Method::ToolSessionStart => {
                    let resp = ResponseFrame {
                        id: req.id,
                        body: ResponseBody::Ok(
                            serde_json::to_value(SessionStartResult {
                                interaction: None,
                                agent_window_id: Some(100),
                            })
                            .unwrap(),
                        ),
                    };
                    ws.send(Message::Text(serde_json::to_string(&resp).unwrap()))
                        .await
                        .unwrap();
                }
                Method::ToolTabList | Method::ToolClick => {
                    let _ = ws.close(None).await;
                    return;
                }
                _ => {}
            }
        }
    });

    let session_id = ipc_session_start(&sock).await;
    params["session_id"] = json!(session_id);
    let started = std::time::Instant::now();
    let err = ipc_tool_call::<_, Value>(&sock, method, params)
        .await
        .expect_err("the socket closed before answering");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "the disconnect must settle the call, elapsed {:?}",
        started.elapsed()
    );
    extension.await.unwrap();
    handle.shutdown().await;
    (session_id, err)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_call_in_flight_when_the_extension_disconnects_names_the_disconnect() {
    let (_, err) =
        disconnect_during_call(Method::ToolTabList, json!({"scope": TabScope::User})).await;
    assert_eq!(err.code, ErrorCode::ProtocolError);
    assert_eq!(err.data.unwrap()["reason"], "extension_disconnected");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn click_disconnect_preserves_the_link_cause_and_uncertain_effect() {
    let (session_id, err) =
        disconnect_during_call(Method::ToolClick, json!({"ref": "@e1", "tab_id": 42})).await;
    assert_eq!(err.code, ErrorCode::ProtocolError);
    let data = err.data.unwrap();
    assert_eq!(data["reason"], "input_outcome_unknown");
    assert_eq!(data["effect_state"], "unknown");
    assert_eq!(data["phase"], "transport");
    assert_eq!(data["transport_reason"], "extension_disconnected");
    assert_eq!(data["session_id"], session_id);
    assert_eq!(data["browser_id"], TEST_EXT_ID);
    assert_eq!(data["tab_id"], 42);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn screenshot_returns_image_base64_with_dimensions() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolScreenshot);
        let _: ScreenshotParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        ResponseBody::Ok(
            serde_json::to_value(ScreenshotResult {
                capture_id: None,
                capture_unavailable: None,
                image_base64: "iVBORw0KGgo=".into(),
                width: 800,
                height: 600,
                format: "png".into(),
                tab_id: 7,
                dialogs: vec![],
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: ScreenshotResult = ipc_tool_call(
        &sock,
        Method::ToolScreenshot,
        ScreenshotParams {
            session_id,
            tab_id: Some(7),
            ref_: None,
            context_id: None,
        },
    )
    .await
    .expect("screenshot ok");
    assert_eq!(result.image_base64, "iVBORw0KGgo=");
    assert_eq!(result.width, 800);
    assert_eq!(result.height, 600);
    assert_eq!(result.tab_id, 7);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn screenshot_forwards_ref_to_extension() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolScreenshot);
        let params_value = req.params.clone().unwrap();
        let Value::Object(map) = &params_value else {
            panic!("screenshot params should be an object");
        };
        assert_eq!(map.get("ref").and_then(Value::as_str), Some("@e5"));
        assert!(map.get("ref_").is_none());
        let params: ScreenshotParams = serde_json::from_value(params_value).unwrap();
        assert_eq!(params.ref_.as_deref(), Some("@e5"));
        ResponseBody::Ok(
            serde_json::to_value(ScreenshotResult {
                capture_id: Some("capture-test".into()),
                capture_unavailable: None,
                image_base64: "iVBORw0KGgo=".into(),
                width: 100,
                height: 60,
                format: "png".into(),
                tab_id: 7,
                dialogs: vec![],
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: ScreenshotResult = ipc_tool_call(
        &sock,
        Method::ToolScreenshot,
        ScreenshotParams {
            session_id,
            tab_id: Some(7),
            ref_: Some("@e5".into()),
            context_id: None,
        },
    )
    .await
    .expect("screenshot with ref ok");
    assert_eq!(result.capture_id.as_deref(), Some("capture-test"));
    assert_eq!(result.width, 100);
    assert_eq!(result.height, 60);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn console_returns_buffered_entries() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolConsole);
        let params: ConsoleParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        assert_eq!(params.tab_id, Some(7));
        assert_eq!(params.since, Some(3));
        assert_eq!(params.limit, Some(50));
        assert_eq!(params.max_text_chars, Some(1000));
        assert_eq!(params.include_stack, Some(false));
        ResponseBody::Ok(
            serde_json::to_value(ConsoleResult {
                tab_id: 7,
                entries: vec![ConsoleEntry {
                    sequence: 4,
                    kind: ConsoleEntryKind::Console,
                    level: "warn".into(),
                    text: "deprecated API".into(),
                    url: Some("https://example.test/app.js".into()),
                    line: Some(10),
                    column: Some(2),
                    timestamp: None,
                    stack_trace: vec![],
                    truncated: false,
                }],
                next_since: 4,
                truncated: false,
                degraded: None,
                capture_started_at: None,
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: ConsoleResult = ipc_tool_call(
        &sock,
        Method::ToolConsole,
        ConsoleParams {
            session_id,
            tab_id: Some(7),
            since: Some(3),
            limit: Some(50),
            max_text_chars: Some(1000),
            include_stack: Some(false),
            include_browser: None,
            context_id: None,
        },
    )
    .await
    .expect("console ok");
    assert_eq!(result.tab_id, 7);
    assert_eq!(result.next_since, 4);
    assert_eq!(result.entries[0].text, "deprecated API");
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn network_returns_buffered_entries() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolNetwork);
        let params: NetworkParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        assert_eq!(params.tab_id, Some(7));
        assert_eq!(params.since, Some(3));
        assert_eq!(params.limit, Some(50));
        assert_eq!(params.max_text_chars, Some(1000));
        ResponseBody::Ok(
            serde_json::to_value(NetworkResult {
                tab_id: 7,
                entries: vec![NetworkEntry {
                    sequence: 4,
                    kind: NetworkEntryKind::Response,
                    method: Some("GET".into()),
                    url: Some("https://example.test/api".into()),
                    status: Some(404),
                    status_text: Some("Not Found".into()),
                    mime_type: Some("application/json".into()),
                    resource_type: Some("Fetch".into()),
                    error_text: None,
                    timestamp: None,
                    truncated: false,
                }],
                next_since: 4,
                truncated: false,
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: NetworkResult = ipc_tool_call(
        &sock,
        Method::ToolNetwork,
        NetworkParams {
            session_id,
            tab_id: Some(7),
            since: Some(3),
            limit: Some(50),
            max_text_chars: Some(1000),
            context_id: None,
        },
    )
    .await
    .expect("network ok");
    assert_eq!(result.tab_id, 7);
    assert_eq!(result.next_since, 4);
    assert_eq!(result.entries[0].status, Some(404));
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn snapshot_returns_text_and_ref_count() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolSnapshot);
        let _: SnapshotParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        ResponseBody::Ok(
            serde_json::to_value(SnapshotResult {
                observation_id: None,
                text: "@e1 link \"home\"\n@e2 button \"submit\"\n".into(),
                ref_count: 2,
                tab_id: 13,
                truncated: false,
                dialogs: vec![],
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: SnapshotResult = ipc_tool_call(
        &sock,
        Method::ToolSnapshot,
        SnapshotParams {
            session_id,
            tab_id: None,
            max_depth: None,
            max_tokens: None,
            context_id: None,
        },
    )
    .await
    .expect("snapshot ok");
    assert_eq!(result.ref_count, 2);
    assert!(result.text.contains("@e1"));
    assert_eq!(result.tab_id, 13);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn observe_returns_semantic_text_and_ref_count() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolObserve);
        let _: ObserveParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        ResponseBody::Ok(
            serde_json::to_value(ObserveResult {
                observation_id: None,
                next_cursor: None,
                text: "@vom 1\n  @e1 button \"Products\" [hover: Shoes]\n".into(),
                ref_count: 1,
                tab_id: 13,
                truncated: false,
                dialogs: vec![],
                hover_probe: None,
                debug: None,
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: ObserveResult = ipc_tool_call(
        &sock,
        Method::ToolObserve,
        ObserveParams {
            cursor: None,
            session_id,
            tab_id: None,
            max_depth: None,
            max_tokens: None,
            debug_surfaces: false,
            probe_hover: false,
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .expect("observe ok");
    assert_eq!(result.ref_count, 1);
    assert!(result.text.contains("[hover: Shoes]"));
    assert_eq!(result.tab_id, 13);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn get_html_round_trips_with_ref_alias() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        // Assert the wire payload uses `ref` (not `ref_`).
        let params = req.params.clone().unwrap();
        if let Value::Object(map) = &params {
            assert!(map.contains_key("ref"));
            assert!(!map.contains_key("ref_"));
        }
        let _: GetHtmlParams = serde_json::from_value(params).unwrap();
        ResponseBody::Ok(
            serde_json::to_value(GetHtmlResult {
                html: "<html><body>hi</body></html>".into(),
                truncated: false,
                byte_size: 28,
                tab_id: 4,
                dialogs: vec![],
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: GetHtmlResult = ipc_tool_call(
        &sock,
        Method::ToolGetHtml,
        GetHtmlParams {
            session_id,
            tab_id: Some(4),
            ref_: Some("e3".into()),
            max_bytes: None,
            context_id: None,
        },
    )
    .await
    .expect("get_html ok");
    assert_eq!(result.byte_size, 28);
    assert!(!result.truncated);
    assert_eq!(result.tab_id, 4);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn extract_round_trips_with_ref_alias_and_row_values() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolExtract);
        let params = req.params.clone().unwrap();
        if let Value::Object(map) = &params {
            assert!(map.contains_key("ref"));
            assert!(!map.contains_key("ref_"));
        }
        let params: ExtractParams = serde_json::from_value(params).unwrap();
        assert_eq!(params.action, ExtractAction::Table);
        assert_eq!(params.max_rows, Some(2));
        ResponseBody::Ok(json!({
            "schema_version": 1, "kind": "table", "tab_id": 9,
            "source": {"page_url": "https://example.com/", "frame_url": "https://example.com/",
                "frame_id": "root", "title": "Orders", "captured_at": "2026-10-12T00:00:00Z"},
            "columns": [
                {"key": "c1", "name": "Order", "header_path": ["Order"], "name_source": "header"},
                {"key": "c2", "name": "Note", "header_path": ["Note"], "name_source": "header"}
            ],
            "rows": [{"c1": "000123", "c2": null}],
            "row_sources": [{"row": 0, "source_row": 2, "row_kind": "data", "locator": "#r1"}],
            "spans": [],
            "coverage": {"scope": "loaded_dom", "rows_returned": 1, "truncated": true,
                "dataset_complete": "incomplete", "stop_reason": "row_limit"},
            "warnings": ["partial_dom_dataset"]
        }))
    });

    let session_id = ipc_session_start(&sock).await;
    let result: ExtractResult = ipc_tool_call(
        &sock,
        Method::ToolExtract,
        ExtractParams {
            session_id,
            action: ExtractAction::Table,
            tab_id: Some(9),
            selector: None,
            ref_: Some("e4".into()),
            target_id: None,
            item_selector: None,
            fields: None,
            max_rows: Some(2),
            max_columns: None,
            max_bytes: None,
            timeout_ms: None,
            context_id: None,
        },
    )
    .await
    .expect("extract ok");
    assert_eq!(result.tab_id, 9);
    // Leading zeroes and null (missing) cells survive the daemon relay.
    assert_eq!(result.rows[0]["c1"].as_deref(), Some("000123"));
    assert_eq!(result.rows[0]["c2"], None);
    assert_eq!(result.coverage.stop_reason.as_deref(), Some("row_limit"));
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tool_dispatch_rejects_missing_session_id() {
    let (handle, sock) = spawn_daemon().await;
    let mut ipc = IpcClient::connect(&sock).await.unwrap();
    let outcome: Result<TabListResult, RpcError> = ipc
        .call::<Value, TabListResult>(
            "x",
            Method::ToolTabList,
            Some(json!({})),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
    let err = outcome.expect_err("expected invalid_params");
    assert_eq!(err.code, ErrorCode::InvalidParams);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tool_dispatch_rejects_unknown_session() {
    let (handle, sock) = spawn_daemon().await;
    let mut ipc = IpcClient::connect(&sock).await.unwrap();
    let outcome: Result<TabListResult, RpcError> = ipc
        .call::<Value, TabListResult>(
            "x",
            Method::ToolTabList,
            Some(json!({"session_id": "zzzz"})),
            Duration::from_secs(2),
        )
        .await
        .unwrap();
    let err = outcome.expect_err("expected not_found");
    assert_eq!(err.code, ErrorCode::NotFound);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn dom_read_forwards_directly_and_rejects_pre_2_0_extensions_at_handshake() {
    let (handle, sock) = spawn_daemon().await;
    let mut old_ws = connect_ext(handle.ws_addr()).await;
    let params = HandshakeParams {
        client: bsk_protocol::EXTENSION_CLIENT_ID.into(),
        version: "0.4.0".parse().unwrap(),
        protocol_version: "1.9".into(),
        instance_id: TEST_EXT_ID.into(),
        browser: BrowserPeerInfo {
            name: "chrome".into(),
            version: "131.0".into(),
        },
        min_compatible_peer: None,
        min_compatible_protocol: None,
        label: "Legacy".into(),
    };
    let req = RequestFrame {
        id: "hs-old".into(),
        method: Method::SystemHandshake,
        params: Some(serde_json::to_value(params).unwrap()),
        audit_id: None,
        operation_id: None,
    };
    old_ws
        .send(Message::Text(serde_json::to_string(&req).unwrap()))
        .await
        .unwrap();
    let Message::Text(raw) = old_ws.next().await.unwrap().unwrap() else {
        panic!("expected handshake rejection frame");
    };
    let resp: ResponseFrame = serde_json::from_str(&raw).unwrap();
    let ResponseBody::Err(err) = resp.body else {
        panic!("expected handshake error for 1.9 peer");
    };
    assert_eq!(err.code, bsk_protocol::ErrorCode::VersionTooOld);
    drop(old_ws);

    let mut ws = connect_ext(handle.ws_addr()).await;
    do_handshake_protocol(&mut ws, bsk::daemon::state::PROTOCOL_VERSION).await;
    let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let seen = count.clone();
    run_extension(ws, move |req| {
        seen.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(req.method, Method::ToolRead);
        ResponseBody::Ok(json!({
            "tab_id": 9,
            "page_url": "https://example.test/",
            "frame_url": "https://example.test/",
            "frame_id": "root",
            "title": "Test",
            "captured_at": "2026-11-13T00:00:00Z",
            "scope": "current_dom",
            "items": [],
            "truncated": false
        }))
    });
    let session_id = ipc_session_start(&sock).await;
    let result = ipc_tool_call::<_, Value>(
        &sock,
        Method::ToolRead,
        json!({"session_id":session_id,"selector":"#data"}),
    )
    .await
    .unwrap();
    assert_eq!(result["scope"], "current_dom");
    assert_eq!(count.load(std::sync::atomic::Ordering::SeqCst), 1);
    handle.shutdown().await;
}
