//! End-to-end integration tests for `bsk pdf` (`tool.pdf`) and
//! `bsk snapshot --mhtml` (`tool.snapshot_mhtml`) across CLI, daemon,
//! fake extension WS, and MCP (`bsk_inspect`).

use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use bsk::daemon::info::DaemonInfo;
use bsk::daemon::{self, DaemonConfig};
use bsk_protocol::system::{HandshakeParams, HandshakeResult};
use bsk_protocol::tools::{
    PdfParams, PdfResult, SessionStartParams, SessionStartResult, SnapshotMhtmlParams,
    SnapshotMhtmlResult, SnapshotParams, SnapshotResult,
};
use bsk_protocol::{
    BrowserPeerInfo, ErrorCode, Frame, Method, RequestFrame, ResponseBody, ResponseFrame, RpcError,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio_tungstenite::tungstenite::handshake::client::generate_key;
use tokio_tungstenite::tungstenite::http::Request;
use tokio_tungstenite::tungstenite::protocol::Message;

const TEST_EXT_ID: &str = "abcdefghijklmnopabcdefghijklmnop";

type Ws =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect_and_handshake(addr: std::net::SocketAddr) -> (Ws, HandshakeResult) {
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
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    let params = HandshakeParams {
        client: bsk_protocol::EXTENSION_CLIENT_ID.into(),
        version: "0.4.0".parse().unwrap(),
        protocol_version: bsk::daemon::state::PROTOCOL_VERSION.into(),
        instance_id: TEST_EXT_ID.into(),
        browser: BrowserPeerInfo {
            name: "chrome".into(),
            version: "134.0".into(),
        },
        min_compatible_peer: Some("0.1.0-dev.0".parse().unwrap()),
        min_compatible_protocol: Some(bsk::daemon::state::MIN_COMPATIBLE_PROTOCOL.into()),
        label: "Test Chrome".into(),
    };
    let req_frame = RequestFrame {
        id: "hs-1".into(),
        method: Method::SystemHandshake,
        params: Some(serde_json::to_value(params).unwrap()),
        audit_id: None,
        operation_id: None,
    };
    ws.send(Message::Text(serde_json::to_string(&req_frame).unwrap()))
        .await
        .unwrap();
    let reply = ws.next().await.unwrap().unwrap();
    let text = match reply {
        Message::Text(t) => t,
        _ => panic!("expected text handshake response"),
    };
    let resp: ResponseFrame = serde_json::from_str(&text).unwrap();
    let ResponseBody::Ok(val) = resp.body else {
        panic!("handshake failed: {:?}", resp.body);
    };
    (ws, serde_json::from_value(val).unwrap())
}

fn bsk_cmd(home: &std::path::Path) -> Command {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_bsk"));
    cmd.env("BSK_HOME", home)
        .env("BSK_AUTO_START", "0")
        .env("BSK_AUTO_UPDATE", "off")
        .env_remove("BSK_CANCEL_ON_STDIN_CLOSE")
        .env_remove("BSK_SESSION")
        .env_remove("BSK_SCOPE");
    for key in [
        "CLAUDE_CODE_AGENT_ID",
        "CODEX_THREAD_ID",
        "ANTIGRAVITY_CONVERSATION_ID",
        "CURSOR_TRACE_ID",
        "DSH_SESSION_ID",
    ] {
        cmd.env_remove(key);
    }
    cmd
}

#[tokio::test]
async fn cli_pdf_and_snapshot_mhtml_round_trip_through_daemon_and_extension() {
    let home = crate::support::short_tempdir();
    let sock = home.path().join("daemon.sock");
    let handle = daemon::run(
        DaemonConfig::new(0).with_local_auth(bsk::daemon::local_auth::LocalAuthMode::TrustLocal),
        Some(sock.clone()),
    )
    .await
    .unwrap();
    let info = DaemonInfo::now(
        std::process::id(),
        sock.clone(),
        handle.ws_addr().port(),
        "0.4.0",
    );
    std::fs::write(
        home.path().join("daemon.json"),
        serde_json::to_vec(&info).unwrap(),
    )
    .unwrap();

    let (mut ws, _hs) = connect_and_handshake(handle.ws_addr()).await;
    let recorded = Arc::new(Mutex::new(Vec::<(Method, Value)>::new()));
    let recorded_srv = recorded.clone();
    // "%PDF-1.4\nhello\n" -> base64 "JVBERi0xLjQKaGVsbG8K"
    let pdf_bytes = b"%PDF-1.4\nhello\n".to_vec();
    let pdf_b64 = "JVBERi0xLjQKaGVsbG8K".to_string();
    let mhtml_body =
        "From: <Saved by Blink>\r\nMIME-Version: 1.0\r\n\r\n<html>ok</html>".to_string();

    let ext_task = tokio::spawn({
        let pdf_b64 = pdf_b64.clone();
        let mhtml_body = mhtml_body.clone();
        async move {
            while let Some(Ok(Message::Text(text))) = ws.next().await {
                let Ok(Frame::Request(req)) = serde_json::from_str::<Frame>(&text) else {
                    continue;
                };
                let params_val = req.params.clone().unwrap_or(Value::Null);
                recorded_srv
                    .lock()
                    .unwrap()
                    .push((req.method.clone(), params_val.clone()));
                let body = match req.method {
                    Method::ToolSessionStart => {
                        let _p: SessionStartParams = serde_json::from_value(params_val).unwrap();
                        ResponseBody::Ok(
                            serde_json::to_value(SessionStartResult {
                                interaction: None,
                                agent_window_id: Some(10),
                            })
                            .unwrap(),
                        )
                    }
                    Method::ToolSessionStop => ResponseBody::Ok(json!({})),
                    Method::ToolPdf => {
                        let p: PdfParams = serde_json::from_value(params_val).unwrap();
                        if p.tab_id == Some(999) {
                            ResponseBody::Err(RpcError {
                                code: ErrorCode::Unsupported,
                                message:
                                    "Page.printToPDF is not supported by this browser version or mode"
                                        .into(),
                                data: None,
                            })
                        } else {
                            ResponseBody::Ok(
                                serde_json::to_value(PdfResult {
                                    pdf_base64: pdf_b64.clone(),
                                    byte_size: 15,
                                    tab_id: p.tab_id.unwrap_or(42),
                                    dialogs: vec![],
                                })
                                .unwrap(),
                            )
                        }
                    }
                    Method::ToolSnapshotMhtml => {
                        let p: SnapshotMhtmlParams = serde_json::from_value(params_val).unwrap();
                        ResponseBody::Ok(
                            serde_json::to_value(SnapshotMhtmlResult {
                                data: mhtml_body.clone(),
                                byte_size: mhtml_body.len() as u64,
                                tab_id: p.tab_id.unwrap_or(42),
                                dialogs: vec![],
                            })
                            .unwrap(),
                        )
                    }
                    Method::ToolSnapshot => {
                        let p: SnapshotParams = serde_json::from_value(params_val).unwrap();
                        ResponseBody::Ok(
                            serde_json::to_value(SnapshotResult {
                                observation_id: None,
                                text: "root\n  @e1 button \"Save\"\n".into(),
                                ref_count: 1,
                                tab_id: p.tab_id.unwrap_or(42),
                                truncated: false,
                                dialogs: vec![],
                            })
                            .unwrap(),
                        )
                    }
                    other => panic!("unexpected extension method: {other:?}"),
                };
                let resp = ResponseFrame { id: req.id, body };
                ws.send(Message::Text(serde_json::to_string(&resp).unwrap()))
                    .await
                    .unwrap();
            }
        }
    });

    // Start a session first.
    let start_out = bsk_cmd(home.path())
        .args(["session", "start", "--json"])
        .output()
        .await
        .unwrap();
    assert!(
        start_out.status.success(),
        "session start failed: {}",
        String::from_utf8_lossy(&start_out.stderr)
    );
    let started: Value = serde_json::from_slice(&start_out.stdout).unwrap();
    let session_id = started["session_id"].as_str().unwrap().to_owned();

    // 1. `bsk pdf --session S --out page.pdf --paper A4 --landscape --background --json`
    let pdf_path = home.path().join("page.pdf");
    let pdf_out = bsk_cmd(home.path())
        .args([
            "pdf",
            "--session",
            &session_id,
            "--out",
            pdf_path.to_str().unwrap(),
            "--paper",
            "A4",
            "--landscape",
            "--background",
            "--json",
        ])
        .output()
        .await
        .unwrap();
    assert!(
        pdf_out.status.success(),
        "bsk pdf failed: stdout={} stderr={}",
        String::from_utf8_lossy(&pdf_out.stdout),
        String::from_utf8_lossy(&pdf_out.stderr)
    );
    let pdf_json: Value = serde_json::from_slice(&pdf_out.stdout).unwrap();
    assert_eq!(pdf_json["tab_id"], 42);
    assert_eq!(pdf_json["format"], "pdf");
    assert_eq!(pdf_json["path"], pdf_path.to_string_lossy().as_ref());
    assert_eq!(pdf_json["byte_size"], pdf_bytes.len());
    assert_eq!(std::fs::read(&pdf_path).unwrap(), pdf_bytes);

    // 2. `bsk pdf` unsupported error propagation
    let unsupported_out = bsk_cmd(home.path())
        .args(["pdf", "--session", &session_id, "--tab-id", "999", "--json"])
        .output()
        .await
        .unwrap();
    assert_eq!(unsupported_out.status.code(), Some(1));
    let unsupported_json: Value = serde_json::from_slice(&unsupported_out.stdout).unwrap();
    assert_eq!(unsupported_json["code"], "unsupported");

    // 3. `bsk snapshot --session S --mhtml --out page.mhtml --json`
    let mhtml_path = home.path().join("page.mhtml");
    let mhtml_out = bsk_cmd(home.path())
        .args([
            "snapshot",
            "--session",
            &session_id,
            "--mhtml",
            "--out",
            mhtml_path.to_str().unwrap(),
            "--json",
        ])
        .output()
        .await
        .unwrap();
    assert!(
        mhtml_out.status.success(),
        "bsk snapshot --mhtml failed: stdout={} stderr={}",
        String::from_utf8_lossy(&mhtml_out.stdout),
        String::from_utf8_lossy(&mhtml_out.stderr)
    );
    let mhtml_json: Value = serde_json::from_slice(&mhtml_out.stdout).unwrap();
    assert_eq!(mhtml_json["tab_id"], 42);
    assert_eq!(mhtml_json["format"], "mhtml");
    assert_eq!(mhtml_json["path"], mhtml_path.to_string_lossy().as_ref());
    assert_eq!(mhtml_json["byte_size"], mhtml_body.len());
    assert_eq!(std::fs::read_to_string(&mhtml_path).unwrap(), mhtml_body);

    // 4. Plain `bsk snapshot --session S --json` stays backwards-compatible.
    let snap_out = bsk_cmd(home.path())
        .args(["snapshot", "--session", &session_id, "--json"])
        .output()
        .await
        .unwrap();
    assert!(snap_out.status.success());
    let snap_json: Value = serde_json::from_slice(&snap_out.stdout).unwrap();
    assert_eq!(snap_json["ref_count"], 1);
    assert!(snap_json["text"].as_str().unwrap().contains("@e1 button"));

    // 5. MCP `bsk_inspect` (`pdf` and `snapshot` with `mhtml=true`) over real stdio MCP server.
    let mut mcp = bsk_cmd(home.path())
        .args(["mcp"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut mcp_in = mcp.stdin.take().unwrap();
    let mut mcp_out = BufReader::new(mcp.stdout.take().unwrap());

    async fn send_mcp(stdin: &mut tokio::process::ChildStdin, msg: Value) {
        let mut line = serde_json::to_string(&msg).unwrap();
        line.push('\n');
        stdin.write_all(line.as_bytes()).await.unwrap();
        stdin.flush().await.unwrap();
    }
    async fn read_mcp(reader: &mut BufReader<tokio::process::ChildStdout>) -> Value {
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(5), reader.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str::<Value>(&line).unwrap()
    }

    send_mcp(
        &mut mcp_in,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": { "name": "test", "version": "1.0" }
            }
        }),
    )
    .await;
    let init = read_mcp(&mut mcp_out).await;
    assert_eq!(init["id"], 1);

    let mcp_pdf_path = home.path().join("mcp.pdf");
    send_mcp(
        &mut mcp_in,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "bsk_inspect",
                "arguments": {
                    "action": "pdf",
                    "session": session_id,
                    "paper": "Letter",
                    "background": true,
                    "out": mcp_pdf_path
                }
            }
        }),
    )
    .await;
    let mcp_pdf_resp = read_mcp(&mut mcp_out).await;
    assert_eq!(mcp_pdf_resp["result"]["isError"], false, "{mcp_pdf_resp}");
    let mcp_pdf_body: Value = serde_json::from_str(
        mcp_pdf_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(mcp_pdf_body["format"], "pdf");
    assert_eq!(mcp_pdf_body["byte_size"], pdf_bytes.len());
    assert_eq!(std::fs::read(&mcp_pdf_path).unwrap(), pdf_bytes);

    // Without overwrite=true, saving to the same path must fail before reaching the extension.
    send_mcp(
        &mut mcp_in,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "bsk_inspect",
                "arguments": {
                    "action": "pdf",
                    "session": session_id,
                    "out": mcp_pdf_path
                }
            }
        }),
    )
    .await;
    let mcp_overwrite_err = read_mcp(&mut mcp_out).await;
    assert_eq!(mcp_overwrite_err["result"]["isError"], true);

    let mcp_mhtml_path = home.path().join("mcp.mhtml");
    send_mcp(
        &mut mcp_in,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "bsk_inspect",
                "arguments": {
                    "action": "snapshot",
                    "session": session_id,
                    "mhtml": true,
                    "out": mcp_mhtml_path
                }
            }
        }),
    )
    .await;
    let mcp_mhtml_resp = read_mcp(&mut mcp_out).await;
    assert_eq!(
        mcp_mhtml_resp["result"]["isError"], false,
        "{mcp_mhtml_resp}"
    );
    let mcp_mhtml_body: Value = serde_json::from_str(
        mcp_mhtml_resp["result"]["content"][0]["text"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    assert_eq!(mcp_mhtml_body["format"], "mhtml");
    assert_eq!(mcp_mhtml_body["byte_size"], mhtml_body.len());
    assert_eq!(
        std::fs::read_to_string(&mcp_mhtml_path).unwrap(),
        mhtml_body
    );

    // Reject invalid snapshot mhtml + max_depth combination.
    send_mcp(
        &mut mcp_in,
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "bsk_inspect",
                "arguments": {
                    "action": "snapshot",
                    "session": session_id,
                    "mhtml": true,
                    "max_depth": 4
                }
            }
        }),
    )
    .await;
    let mcp_conflict = read_mcp(&mut mcp_out).await;
    assert_eq!(mcp_conflict["result"]["isError"], true);

    // Verify exact wire params sent to extension for CLI pdf call.
    let calls = recorded.lock().unwrap().clone();
    let pdf_call = calls
        .iter()
        .find(|(m, p)| *m == Method::ToolPdf && p.get("paper") == Some(&json!("A4")))
        .expect("expected CLI tool.pdf call with paper=A4");
    assert_eq!(pdf_call.1["landscape"], true);
    assert_eq!(pdf_call.1["background"], true);

    let mcp_pdf_call = calls
        .iter()
        .find(|(m, p)| *m == Method::ToolPdf && p.get("paper") == Some(&json!("Letter")))
        .expect("expected MCP tool.pdf call with paper=Letter");
    assert_eq!(mcp_pdf_call.1["background"], true);

    let mhtml_calls = calls
        .iter()
        .filter(|(m, _)| *m == Method::ToolSnapshotMhtml)
        .count();
    assert_eq!(mhtml_calls, 2);

    drop(mcp_in);
    let _ = mcp.kill().await;
    ext_task.abort();
    handle.shutdown().await;
}
