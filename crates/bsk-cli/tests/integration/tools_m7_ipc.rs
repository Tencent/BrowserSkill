//! M7 integration: drive interaction and navigation tool RPCs
//! through the IPC + per-session queue + fake extension and assert
//! the wire shapes line up. The extension stub mirrors each method's
//! `*Result` so we exercise the daemon's serialise → forward →
//! deserialise → return path end-to-end.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use bsk::daemon::{self, DaemonConfig};
use bsk::ipc_client::IpcClient;
use bsk_protocol::system::{HandshakeParams, HandshakeResult};
use bsk_protocol::tools::{
    BlurParams, BlurResult, ClickParams, ClickResult, FillParams, FillResult, FocusParams,
    FocusResult, KeyModifier, MouseButton, NavigateBackParams, NavigateBackResult,
    NavigateForwardParams, NavigateForwardResult, NavigateParams, NavigateResult, PressParams,
    PressResult, ReloadParams, ReloadResult, SelectParams, SelectResult, SessionStartParams,
    SessionStartResult, WaitUntil, WheelParams, WheelResult,
};
use bsk_protocol::tools::{ScrollToParams, ScrollToResult};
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
    let sock = tempfile_path("bsk-test-tools-m7");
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
            let Frame::Request(req) = frame else { continue };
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
async fn navigate_round_trips_wait_until_and_reached() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolNavigate);
        let p: NavigateParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        assert_eq!(p.url, "https://example.com/");
        assert_eq!(p.wait_until, Some(WaitUntil::DomContentLoaded));
        ResponseBody::Ok(
            serde_json::to_value(NavigateResult {
                tab_id: 17,
                url: p.url.clone(),
                final_url: Some("https://example.com/landing".into()),
                reached: "domcontentloaded".into(),
                error_text: None,
                dialogs: vec![],
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: NavigateResult = ipc_tool_call(
        &sock,
        Method::ToolNavigate,
        NavigateParams {
            session_id,
            url: "https://example.com/".into(),
            tab_id: None,
            wait_until: Some(WaitUntil::DomContentLoaded),
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .expect("navigate ok");
    assert_eq!(result.tab_id, 17);
    assert_eq!(result.reached, "domcontentloaded");
    assert_eq!(
        result.final_url.as_deref(),
        Some("https://example.com/landing")
    );
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn navigate_back_round_trips_previous_url() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| match &req.method {
        Method::ToolNavigateBack => {
            let _: NavigateBackParams =
                serde_json::from_value(req.params.clone().unwrap()).unwrap();
            ResponseBody::Ok(
                serde_json::to_value(NavigateBackResult {
                    tab_id: 4,
                    previous_url: Some("https://b.example/".into()),
                    final_url: Some("https://a.example/".into()),
                    reached: "load".into(),
                    error_text: None,
                    dialogs: vec![],
                })
                .unwrap(),
            )
        }
        Method::ToolNavigateForward => {
            let _: NavigateForwardParams =
                serde_json::from_value(req.params.clone().unwrap()).unwrap();
            ResponseBody::Ok(
                serde_json::to_value(NavigateForwardResult {
                    tab_id: 4,
                    previous_url: Some("https://a.example/".into()),
                    final_url: Some("https://b.example/".into()),
                    reached: "load".into(),
                    error_text: None,
                    dialogs: vec![],
                })
                .unwrap(),
            )
        }
        Method::ToolReload => {
            let p: ReloadParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
            assert_eq!(p.hard, Some(true));
            ResponseBody::Ok(
                serde_json::to_value(ReloadResult {
                    tab_id: 4,
                    previous_url: Some("https://b.example/".into()),
                    final_url: Some("https://b.example/".into()),
                    reached: "load".into(),
                    error_text: None,
                    dialogs: vec![],
                })
                .unwrap(),
            )
        }
        other => panic!("unexpected method {other:?}"),
    });

    let session_id = ipc_session_start(&sock).await;
    let back: NavigateBackResult = ipc_tool_call(
        &sock,
        Method::ToolNavigateBack,
        NavigateBackParams {
            session_id: session_id.clone(),
            tab_id: None,
            wait_until: Some(WaitUntil::Load),
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .expect("back ok");
    assert_eq!(back.previous_url.as_deref(), Some("https://b.example/"));
    let fwd: NavigateForwardResult = ipc_tool_call(
        &sock,
        Method::ToolNavigateForward,
        NavigateForwardParams {
            session_id: session_id.clone(),
            tab_id: None,
            wait_until: Some(WaitUntil::Load),
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .expect("forward ok");
    assert_eq!(fwd.final_url.as_deref(), Some("https://b.example/"));
    let reload: ReloadResult = ipc_tool_call(
        &sock,
        Method::ToolReload,
        ReloadParams {
            session_id,
            tab_id: None,
            wait_until: Some(WaitUntil::Load),
            timeout_ms: Some(5_000),
            hard: Some(true),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .expect("reload ok");
    assert_eq!(reload.reached, "load");
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn click_round_trips_ref_and_modifiers() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolClick);
        // Verify the wire form: `ref` not `ref_`.
        let params = req.params.clone().unwrap();
        if let Value::Object(map) = &params {
            assert!(map.contains_key("ref"));
            assert!(!map.contains_key("ref_"));
        }
        let p: ClickParams = serde_json::from_value(params).unwrap();
        assert_eq!(p.ref_.as_deref(), Some("@e3"));
        assert_eq!(p.capture_id.as_deref(), Some("capture-test"));
        assert_eq!(p.no_popup_tracking, Some(true));
        assert_eq!(p.image_x, Some(12.5));
        assert_eq!(p.image_y, Some(34.0));
        assert_eq!(p.button, Some(MouseButton::Right));
        assert_eq!(
            p.modifiers,
            Some(vec![KeyModifier::Ctrl, KeyModifier::Shift])
        );
        ResponseBody::Ok(
            serde_json::to_value(ClickResult {
                tab_id: 9,
                used_ref: Some("e3".into()),
                used_selector: None,
                x: 12.5,
                y: 34.0,
                dialogs: vec![],
                input_fidelity: None,
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: ClickResult = ipc_tool_call(
        &sock,
        Method::ToolClick,
        ClickParams {
            no_popup_tracking: Some(true),
            capture_id: Some("capture-test".into()),
            image_x: Some(12.5),
            image_y: Some(34.0),
            session_id,
            ref_: Some("@e3".into()),
            selector: None,
            hover_target: None,
            hover_settle_ms: None,
            tab_id: None,
            button: Some(MouseButton::Right),
            click_count: Some(1),
            modifiers: Some(vec![KeyModifier::Ctrl, KeyModifier::Shift]),
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
            trusted: None,
        },
    )
    .await
    .expect("click ok");
    assert_eq!(result.used_ref.as_deref(), Some("e3"));
    assert!((result.x - 12.5).abs() < f64::EPSILON);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn focus_round_trips_verified_state() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolFocus);
        let params = req.params.clone().unwrap();
        let p: FocusParams = serde_json::from_value(params).unwrap();
        assert_eq!(p.ref_.as_deref(), Some("@e3"));
        ResponseBody::Ok(
            serde_json::to_value(FocusResult {
                tab_id: 9,
                used_ref: Some("e3".into()),
                used_selector: None,
                focused: true,
                dialogs: vec![],
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: FocusResult = ipc_tool_call(
        &sock,
        Method::ToolFocus,
        FocusParams {
            session_id,
            ref_: Some("@e3".into()),
            selector: None,
            tab_id: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .expect("focus ok");
    assert!(result.focused);
    assert_eq!(result.used_ref.as_deref(), Some("e3"));
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn blur_round_trips_previous_focus_state() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolBlur);
        let params = req.params.clone().unwrap();
        let p: BlurParams = serde_json::from_value(params).unwrap();
        assert_eq!(p.selector.as_deref(), Some("#search"));
        ResponseBody::Ok(
            serde_json::to_value(BlurResult {
                tab_id: 9,
                used_ref: None,
                used_selector: Some("#search".into()),
                was_focused: true,
                focused: false,
                dialogs: vec![],
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: BlurResult = ipc_tool_call(
        &sock,
        Method::ToolBlur,
        BlurParams {
            session_id,
            ref_: None,
            selector: Some("#search".into()),
            tab_id: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .expect("blur ok");
    assert!(result.was_focused);
    assert!(!result.focused);
    assert_eq!(result.used_selector.as_deref(), Some("#search"));
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn scroll_to_round_trips_visible_bounds() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolScrollTo);
        let params = req.params.clone().unwrap();
        let parsed: ScrollToParams = serde_json::from_value(params).unwrap();
        assert_eq!(parsed.ref_.as_deref(), Some("@e3"));
        ResponseBody::Ok(
            serde_json::to_value(ScrollToResult {
                tab_id: 9,
                used_ref: Some("e3".into()),
                used_selector: None,
                x: 10.0,
                y: 20.0,
                width: 100.0,
                height: 40.0,
                dialogs: vec![],
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: ScrollToResult = ipc_tool_call(
        &sock,
        Method::ToolScrollTo,
        ScrollToParams {
            session_id,
            ref_: Some("@e3".into()),
            selector: None,
            tab_id: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .expect("scroll-to ok");
    assert_eq!(result.used_ref.as_deref(), Some("e3"));
    assert_eq!(result.width, 100.0);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fill_round_trips_clear_before_default() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolFill);
        let p: FillParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        assert_eq!(p.value, "hello world");
        // clear_before omitted on the wire → None (extension applies default true).
        assert_eq!(p.clear_before, None);
        ResponseBody::Ok(
            serde_json::to_value(FillResult {
                tab_id: 12,
                used_ref: None,
                used_selector: Some(".search".into()),
                value_length: 11,
                actual_value: Some("hello world".into()),
                formatted: None,
                dialogs: vec![],
                input_fidelity: None,
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: FillResult = ipc_tool_call(
        &sock,
        Method::ToolFill,
        FillParams {
            session_id,
            value: "hello world".into(),
            ref_: None,
            selector: Some(".search".into()),
            tab_id: None,
            clear_before: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
            trusted: None,
        },
    )
    .await
    .expect("fill ok");
    assert_eq!(result.value_length, 11);
    assert_eq!(result.used_selector.as_deref(), Some(".search"));
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn press_round_trips_compound_key() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolPress);
        let p: PressParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        assert_eq!(p.key, "Ctrl+A");
        assert_eq!(p.no_popup_tracking, Some(true));
        ResponseBody::Ok(
            serde_json::to_value(PressResult {
                tab_id: 4,
                key: "A".into(),
                code: "KeyA".into(),
                modifiers: vec![KeyModifier::Ctrl],
                dialogs: vec![],
                input_fidelity: None,
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: PressResult = ipc_tool_call(
        &sock,
        Method::ToolPress,
        PressParams {
            no_popup_tracking: Some(true),
            session_id,
            key: "Ctrl+A".into(),
            modifiers: None,
            ref_: None,
            selector: None,
            tab_id: None,
            hold_ms: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
            trusted: None,
        },
    )
    .await
    .expect("press ok");
    assert_eq!(result.code, "KeyA");
    assert_eq!(result.modifiers, vec![KeyModifier::Ctrl]);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn select_round_trips_values() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolSelect);
        let p: SelectParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        assert_eq!(p.values, vec!["us".to_string(), "ca".to_string()]);
        ResponseBody::Ok(
            serde_json::to_value(SelectResult {
                tab_id: 12,
                used_ref: Some("e3".into()),
                used_selector: None,
                multiple: true,
                selected_values: vec!["us".into(), "ca".into()],
                selected_labels: vec!["United States".into(), "Canada".into()],
                dialogs: vec![],
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: SelectResult = ipc_tool_call(
        &sock,
        Method::ToolSelect,
        SelectParams {
            session_id,
            values: vec!["us".into(), "ca".into()],
            ref_: Some("@e3".into()),
            selector: None,
            tab_id: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .expect("select ok");
    assert!(result.multiple);
    assert_eq!(result.selected_values, vec!["us", "ca"]);
    assert_eq!(result.selected_labels, vec!["United States", "Canada"]);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn m7_tools_propagate_extension_errors() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| match &req.method {
        Method::ToolNavigate
        | Method::ToolNavigateBack
        | Method::ToolNavigateForward
        | Method::ToolReload
        | Method::ToolClick
        | Method::ToolFill
        | Method::ToolPress
        | Method::ToolSelect => ResponseBody::Err(RpcError {
            code: ErrorCode::CdpFailed,
            message: format!("forced error for {:?}", req.method),
            data: None,
        }),
        other => panic!("unexpected method {other:?}"),
    });

    let session_id = ipc_session_start(&sock).await;

    let nav = ipc_tool_call::<_, Value>(
        &sock,
        Method::ToolNavigate,
        NavigateParams {
            session_id: session_id.clone(),
            url: "https://example.com/".into(),
            tab_id: None,
            wait_until: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(nav.code, ErrorCode::CdpFailed);

    let back = ipc_tool_call::<_, Value>(
        &sock,
        Method::ToolNavigateBack,
        NavigateBackParams {
            session_id: session_id.clone(),
            tab_id: None,
            wait_until: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(back.code, ErrorCode::CdpFailed);

    let forward = ipc_tool_call::<_, Value>(
        &sock,
        Method::ToolNavigateForward,
        NavigateForwardParams {
            session_id: session_id.clone(),
            tab_id: None,
            wait_until: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(forward.code, ErrorCode::CdpFailed);

    let reload = ipc_tool_call::<_, Value>(
        &sock,
        Method::ToolReload,
        ReloadParams {
            session_id: session_id.clone(),
            tab_id: None,
            wait_until: None,
            timeout_ms: Some(5_000),
            hard: None,
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(reload.code, ErrorCode::CdpFailed);

    let click = ipc_tool_call::<_, Value>(
        &sock,
        Method::ToolClick,
        ClickParams {
            no_popup_tracking: None,
            capture_id: None,
            image_x: None,
            image_y: None,
            session_id: session_id.clone(),
            ref_: Some("@e1".into()),
            selector: None,
            hover_target: None,
            hover_settle_ms: None,
            tab_id: None,
            button: None,
            click_count: None,
            modifiers: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
            trusted: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(click.code, ErrorCode::CdpFailed);

    let fill = ipc_tool_call::<_, Value>(
        &sock,
        Method::ToolFill,
        FillParams {
            session_id: session_id.clone(),
            value: "hello".into(),
            ref_: None,
            selector: Some("input".into()),
            tab_id: None,
            clear_before: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
            trusted: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(fill.code, ErrorCode::CdpFailed);

    let press = ipc_tool_call::<_, Value>(
        &sock,
        Method::ToolPress,
        PressParams {
            no_popup_tracking: None,
            session_id: session_id.clone(),
            key: "Enter".into(),
            modifiers: None,
            ref_: None,
            selector: None,
            tab_id: None,
            hold_ms: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
            trusted: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(press.code, ErrorCode::CdpFailed);

    let select = ipc_tool_call::<_, Value>(
        &sock,
        Method::ToolSelect,
        SelectParams {
            session_id: session_id.clone(),
            values: vec!["a".into()],
            ref_: Some("@e1".into()),
            selector: None,
            tab_id: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
        },
    )
    .await
    .unwrap_err();
    assert_eq!(select.code, ErrorCode::CdpFailed);

    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn wheel_round_trips_native_deltas_and_point() {
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    let _ = do_handshake(&mut ws).await;

    run_extension(ws, |req| {
        assert_eq!(req.method, Method::ToolWheel);
        let params: WheelParams = serde_json::from_value(req.params.clone().unwrap()).unwrap();
        assert_eq!(params.selector.as_deref(), Some("#panel"));
        assert_eq!(params.delta_x, 10.0);
        assert_eq!(params.delta_y, 600.0);
        ResponseBody::Ok(
            serde_json::to_value(WheelResult {
                tab_id: 9,
                used_ref: None,
                used_selector: Some("#panel".into()),
                x: 320.0,
                y: 240.0,
                delta_x: 10.0,
                delta_y: 600.0,
                dialogs: vec![],
                input_fidelity: None,
            })
            .unwrap(),
        )
    });

    let session_id = ipc_session_start(&sock).await;
    let result: WheelResult = ipc_tool_call(
        &sock,
        Method::ToolWheel,
        WheelParams {
            session_id,
            ref_: None,
            selector: Some("#panel".into()),
            tab_id: None,
            delta_x: 10.0,
            delta_y: 600.0,
            modifiers: None,
            timeout_ms: Some(5_000),
            context_id: None,
            observation_id: None,
            depends_on: None,
            expect: None,
            trusted: None,
        },
    )
    .await
    .expect("wheel ok");
    assert_eq!(result.used_selector.as_deref(), Some("#panel"));
    assert_eq!((result.delta_x, result.delta_y), (10.0, 600.0));
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn click_move_click_rejects_pre_2_0_peer_and_forwards_both_drag_modes_under_2_0() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let (handle, sock) = spawn_daemon().await;

    // 1.x extensions must fail at WS handshake before any tool dispatch.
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
    let hs = RequestFrame {
        id: "hs-old".into(),
        method: Method::SystemHandshake,
        params: Some(serde_json::to_value(params).unwrap()),
        audit_id: None,
        operation_id: None,
    };
    old_ws
        .send(Message::Text(serde_json::to_string(&hs).unwrap()))
        .await
        .unwrap();
    let Message::Text(raw) = old_ws.next().await.unwrap().unwrap() else {
        panic!("expected text handshake response");
    };
    let resp: ResponseFrame = serde_json::from_str(&raw).unwrap();
    let ResponseBody::Err(err) = resp.body else {
        panic!("expected handshake rejection for 1.9 peer");
    };
    assert_eq!(err.code, ErrorCode::VersionTooOld);
    drop(old_ws);

    let mut ws = connect_ext(handle.ws_addr()).await;
    do_handshake_protocol(&mut ws, bsk::daemon::state::PROTOCOL_VERSION).await;
    let forwarded = Arc::new(AtomicUsize::new(0));
    let count = forwarded.clone();
    run_extension(ws, move |req| {
        assert_eq!(req.method, Method::ToolDrag);
        let _: bsk_protocol::tools::DragParams =
            serde_json::from_value(req.params.clone().unwrap()).unwrap();
        count.fetch_add(1, Ordering::SeqCst);
        ResponseBody::Ok(json!({"tab_id":17,"source":{"x":10,"y":10},"target":{"x":100,"y":10}}))
    });
    let session = ipc_session_start(&sock).await;
    let mut params = json!({"session_id":session,"source":{"selector":"#start"},"target":{"selector":"#end"},"mode":"click-move-click"});
    let click_move: Value = ipc_tool_call(&sock, Method::ToolDrag, params.clone())
        .await
        .unwrap();
    assert_eq!(click_move["tab_id"], 17);

    params.as_object_mut().unwrap().remove("mode");
    let held: Value = ipc_tool_call(&sock, Method::ToolDrag, params)
        .await
        .unwrap();
    assert_eq!(held["tab_id"], 17);
    assert_eq!(forwarded.load(Ordering::SeqCst), 2);
    handle.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn target_control_and_conditions_forward_intact_under_protocol_2_0() {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let (handle, sock) = spawn_daemon().await;
    let mut ws = connect_ext(handle.ws_addr()).await;
    do_handshake_protocol(&mut ws, bsk::daemon::state::PROTOCOL_VERSION).await;
    let forwarded = Arc::new(AtomicUsize::new(0));
    let count = forwarded.clone();
    run_extension(ws, move |req| {
        count.fetch_add(1, Ordering::SeqCst);
        ResponseBody::Ok(req.params.clone().unwrap())
    });
    let session = ipc_session_start(&sock).await;
    for (method, params) in [
        (
            Method::ToolCooperate,
            json!({"session_id":session,"action":"sync","control_policy":"target"}),
        ),
        (
            Method::ToolCooperate,
            json!({"session_id":session,"action":"sync","control_policy":"auto"}),
        ),
        (
            Method::ToolClick,
            json!({"session_id":session,"ref":"e1","context_id":"c","observation_id":"o", "expect":[{"target":"#price","field":"text","equals":"$12"}]}),
        ),
    ] {
        let result: Value = ipc_tool_call(&sock, method, params.clone()).await.unwrap();
        for (key, value) in params.as_object().unwrap() {
            assert_eq!(&result[key], value);
        }
    }
    for _ in 0..2 {
        let strict: Value = ipc_tool_call(
            &sock,
            Method::ToolCooperate,
            json!({"session_id":session,"action":"sync","control_policy":"strict"}),
        )
        .await
        .unwrap();
        assert_eq!(strict["control_policy"], "strict");
    }
    let observed: Value = ipc_tool_call(
        &sock,
        Method::ToolClick,
        json!({"session_id":session,"ref":"e1","context_id":"c","observation_id":"obs-1"}),
    )
    .await
    .unwrap();
    assert_eq!(observed["observation_id"], "obs-1");
    assert_eq!(forwarded.load(Ordering::SeqCst), 6);
    handle.shutdown().await;
}
