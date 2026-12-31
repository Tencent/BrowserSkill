//! Exercise `bsk plan` through the actual CLI process against a fake daemon.
use bsk::daemon::info::DaemonInfo;
use serde_json::{Value, json};
use std::{
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

/// `refuse` names the IPC method that answers with a structured refusal.
async fn run_cli(
    protocol: &'static str,
    args: &[&str],
    refuse: Option<&'static str>,
) -> (std::process::Output, Vec<Value>) {
    run_cli_with_options(protocol, args, refuse, "button Done", None).await
}

async fn run_cli_with_vom(
    protocol: &'static str,
    args: &[&str],
    refuse: Option<&'static str>,
    vom_text: &str,
) -> (std::process::Output, Vec<Value>) {
    run_cli_with_options(protocol, args, refuse, vom_text, None).await
}

async fn run_cli_with_options(
    protocol: &'static str,
    args: &[&str],
    refuse: Option<&'static str>,
    vom_text: &str,
    stdin_input: Option<&str>,
) -> (std::process::Output, Vec<Value>) {
    run_cli_with_env(protocol, args, refuse, vom_text, stdin_input, false).await
}

async fn run_cli_with_env(
    protocol: &'static str,
    args: &[&str],
    refuse: Option<&'static str>,
    vom_text: &str,
    stdin_input: Option<&str>,
    cancel_on_stdin_close: bool,
) -> (std::process::Output, Vec<Value>) {
    let home = crate::support::short_tempdir();
    let sock = home.path().join("ipc.sock");
    let info = DaemonInfo::now(std::process::id(), sock.clone(), 0, "0.4.0");
    std::fs::write(
        home.path().join("daemon.json"),
        serde_json::to_vec(&info).unwrap(),
    )
    .unwrap();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let captured = requests.clone();
    let sock_for_srv = sock.clone();
    let vom = vom_text.to_owned();
    let server = crate::support::spawn_raw_ipc_server(&sock, move |request| {
        captured.lock().unwrap().push(request.clone());
        let method = request["method"].as_str().unwrap();
        let mut response = json!({"id":request["id"]});
        if refuse == Some(method) {
            response["error"] = json!({"code":"permission_denied","message":"Page changed",
                "data":{"reason":"target_unavailable","effect_state":"none"}});
        } else {
            response["result"] = match method {
                "system.status" => {
                    json!({"daemon_version":"0.4.0","protocol_version":protocol,
                    "pid":std::process::id(),"uptime_secs":0,"ws_port":0,"sock_path":sock_for_srv,
                    "browsers":[],"sessions":[]})
                }
                "tool.navigate" => json!({"tab_id":7,"url":request["params"]["url"],
                    "final_url":request["params"]["url"],"reached":"load"}),
                "tool.fill" => json!({"tab_id":7,"used_ref":request["params"]["ref"],
                    "value_length":request["params"]["value"].as_str().map_or(0, str::len)}),
                "tool.select" => json!({"tab_id":7,"used_ref":request["params"]["ref"],
                    "multiple":false,"selected_values":request["params"]["values"],
                    "selected_labels":request["params"]["values"]}),
                "tool.press" => {
                    json!({"tab_id":7,"key":request["params"]["key"],"code":"Enter","modifiers":[]})
                }
                "tool.drag" => {
                    json!({"tab_id":7,"source":{"x":10.0,"y":10.0},"target":{"x":50.0,"y":50.0}})
                }
                "tool.wheel" => json!({
                    "tab_id": 7,
                    "used_ref": request["params"]["ref"],
                    "used_selector": request["params"]["selector"],
                    "x": 10.0,
                    "y": 20.0,
                    "delta_x": request["params"]["delta_x"],
                    "delta_y": request["params"]["delta_y"]
                }),
                "tool.tab_create" => {
                    json!({"tab_id":9,"window_id":1,"url":request["params"]["url"].as_str().unwrap_or("about:blank")})
                }
                "tool.wait_for_element" => json!({"tab_id":7,"satisfied":true}),
                "tool.get_html" => json!({
                    "tab_id": 7,
                    "html": vom,
                    "byte_size": vom.len(),
                    "truncated": false
                }),
                "tool.read" => json!({
                    "tab_id": 7,
                    "page_url": "https://example.test/",
                    "frame_url": "https://example.test/",
                    "frame_id": "main",
                    "title": "Example",
                    "captured_at": "2026-12-28T00:00:00Z",
                    "items": [{"ref": "@e1", "values": {"text": "Repo", "href": "/org/repo"}, "redacted": []}],
                    "truncated": false,
                    "scope": "live_sample"
                }),
                "tool.observe" | "tool.snapshot" => json!({
                    "tab_id":7, "text":vom, "ref_count":42, "truncated":false
                }),
                "tool.cooperate" => {
                    json!({"tab_id":7,"context_id":"next","observation_id":"obs-next",
                    "control_policy":"target","kind":"baseline","history_complete":false,
                    "observation":{"text":vom,"truncated":false}})
                }
                _ => json!({"tab_id":7}),
            };
        }
        response
    });
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_bsk"));
    cmd.env("BSK_HOME", home.path())
        .env("BSK_AUTO_START", "0")
        .env("BSK_AUTO_UPDATE", "off");
    if cancel_on_stdin_close {
        cmd.env("BSK_CANCEL_ON_STDIN_CLOSE", "1");
    } else {
        cmd.env_remove("BSK_CANCEL_ON_STDIN_CLOSE");
    }
    let mut command = cmd
        .args(args)
        .stdin(if stdin_input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    if let Some(body) = stdin_input {
        let mut stdin = command.stdin.take().unwrap();
        stdin.write_all(body.as_bytes()).await.unwrap();
        drop(stdin);
    }
    let output = tokio::time::timeout(Duration::from_secs(5), command.wait_with_output())
        .await
        .unwrap()
        .unwrap();
    server.abort();
    let _ = server.await;
    let requests = requests.lock().unwrap().clone();
    (output, requests)
}

const FORM: &str = r##"[
    {"action":"fill","ref":"@e1","value":"Ada"},
    {"action":"click","ref":"@e2","expect":[{"target":"@e9","field":"text","equals":"$12"}]}
]"##;

fn tools(requests: &[Value]) -> Vec<&str> {
    requests
        .iter()
        .map(|request| request["method"].as_str().unwrap())
        .filter(|method| *method != "system.status")
        .collect()
}

#[tokio::test]
async fn context_reaches_only_the_actions_and_expect_only_its_own_step() {
    let args = [
        "plan",
        "--json",
        "--session",
        "s",
        "--context",
        "c",
        "--observation",
        "unused",
        "--steps",
        FORM,
    ];
    let (output, requests) = run_cli("2.0", &args, None).await;
    assert!(output.status.success(), "{output:?}");
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["completed"], 2);
    assert_eq!(reply["post"]["context_id"], "next");
    assert_eq!(
        tools(&requests),
        ["tool.fill", "tool.click", "tool.cooperate"]
    );
    let actions: Vec<_> = requests
        .iter()
        .filter(|request| matches!(request["method"].as_str(), Some("tool.fill" | "tool.click")))
        .collect();
    for action in &actions {
        assert_eq!(action["params"]["context_id"], "c");
        assert!(action["params"].get("observation_id").is_none());
    }
    assert!(actions[0]["params"].get("expect").is_none());
    assert_eq!(actions[1]["params"]["expect"][0]["equals"], "$12");
    assert_eq!(actions[1]["params"]["tab_id"], 7);
}

#[tokio::test]
async fn a_refused_step_stops_the_plan_with_a_nonzero_exit_and_fresh_state() {
    let args = [
        "plan",
        "--json",
        "--session",
        "s",
        "--context",
        "c",
        "--steps",
        FORM,
    ];
    let (output, requests) = run_cli("2.0", &args, Some("tool.fill")).await;
    assert!(!output.status.success());
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], false);
    assert_eq!(reply["completed"], 0);
    assert_eq!(reply["stopped"]["effect_state"], "none");
    assert_eq!(reply["stopped"]["action"], "fill");
    assert_eq!(reply["not_run"], json!([1]));
    assert_eq!(reply["post"]["context_id"], "next");
    assert_eq!(tools(&requests), ["tool.fill", "tool.cooperate"]);
}

#[tokio::test]
async fn an_old_daemon_is_rejected_before_any_step() {
    for protocol in ["1.9", "3.0"] {
        let args = ["plan", "--session", "s", "--context", "c", "--steps", FORM];
        let (output, requests) = run_cli(protocol, &args, None).await;
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("incompatible") && stderr.contains("2.0"),
            "{stderr}"
        );
        assert!(tools(&requests).is_empty());
    }
}

#[tokio::test]
async fn an_invalid_plan_or_global_expect_never_reaches_the_daemon() {
    let expect = r##"[{"target":"#price","field":"text","equals":"$12"}]"##;
    for args in [
        vec!["plan", "--session", "s", "--steps", "not json"],
        vec!["plan", "--session", "s", "--steps", "[]"],
        vec![
            "plan",
            "--session",
            "s",
            "--steps",
            r#"[{"action":"navigate","url":"https://example.org/"}]"#,
        ],
        vec![
            "plan",
            "--session",
            "s",
            "--expect",
            expect,
            "--steps",
            FORM,
        ],
        vec![
            "plan",
            "--session",
            "s",
            "--depends-on",
            "@e1",
            "--steps",
            FORM,
        ],
    ] {
        let (output, requests) = run_cli("2.0", &args, None).await;
        assert!(!output.status.success(), "{args:?}");
        assert!(requests.is_empty(), "{args:?}");
    }
}

#[tokio::test]
async fn standalone_captures_bound_human_output_without_changing_json() {
    let page = format!(
        "@vom 1\nL1 page\n{}",
        "  paragraph \"正文很长\"\n".repeat(5000)
    );
    for command in ["observe", "snapshot"] {
        for flags in [
            &[][..],
            &["--full"],
            &["--max-tokens", "0"],
            &["--max-tokens", "50000"],
        ] {
            let mut args = vec![command, "--session", "s"];
            args.extend_from_slice(flags);
            let (output, _) = run_cli_with_vom("2.0", &args, None, &page).await;
            assert!(output.status.success(), "{output:?}");
            let text = String::from_utf8(output.stdout).unwrap();
            assert!(text.len() <= 8192 && text.contains("complete=false"));
            assert!(text.contains("bsk sync --find") && !text.contains(" --full"));
        }
        let (raw, _) = run_cli_with_vom(
            "2.0",
            &[command, "--session", "s", "--full", "--json"],
            None,
            &page,
        )
        .await;
        assert!(raw.status.success());
        assert_eq!(
            serde_json::from_slice::<Value>(&raw.stdout).unwrap()["text"],
            page
        );
        let (small, _) = run_cli_with_vom(
            "2.0",
            &[command, "--session", "s", "--full"],
            None,
            "@vom 1\nL1 page",
        )
        .await;
        assert_eq!(small.stdout, b"@vom 1\nL1 page\n");
    }
    let (cursor, _) = run_cli_with_vom(
        "2.0",
        &["observe", "--session", "s", "--cursor", "part2", "--full"],
        None,
        &page,
    )
    .await;
    assert!(cursor.status.success() && cursor.stdout.len() <= 8192);
    assert!(
        String::from_utf8(cursor.stdout)
            .unwrap()
            .contains("strategy=line_index")
    );
}

#[tokio::test]
async fn large_fresh_observation_is_capped_with_forms_and_tail_context() {
    use std::fmt::Write as _;
    let mut huge = String::from(
        "@vom 1\n@view 1280x720\n@layers 1 focus=L1\nL1 page\n  heading \"Mega Thread\"\n  StaticText \"Snippet:\talpha\"\n  region \"Earlier comments\"\n",
    );
    let form = concat!(
        "  form \"Reply to thread\"\n",
        "    StaticText \"Reply is visible to all participants\"\n",
        "    @e9900 textbox \"Your reply\" [empty]\n",
        "    @e9901 button \"Post reply\"\n",
    );
    let status = "  alert \"Draft could not be saved\"\n";
    let tail_parent = "  region \"Later comments\"\n";
    let tail_link = "    @e9999 link \"Next\" [→ https://forum.test/page/2]\n";
    for i in 0..3200 {
        if i == 1600 {
            huge.push_str(form);
            huge.push_str(status);
            huge.push_str(tail_parent);
        }
        writeln!(
            huge,
            "    @e{} link \"User {i}\" [→ https://forum.test/u/{i}]\n    @e{} button \"Reply {i}\"",
            i * 2 + 1,
            i * 2 + 2
        )
        .unwrap();
    }
    huge.push_str(tail_link);
    assert!(huge.len() > 250 * 1024);

    let assert_preview = |text: &str| {
        assert!(text.len() <= 32 * 1024, "len={}", text.len());
        for line in [
            "heading \"Mega Thread\"",
            form,
            status,
            tail_parent,
            tail_link,
        ] {
            assert!(text.contains(line), "preview lost {line:?}");
        }
    };

    // A fresh baseline can follow a navigation or an action on a different document.
    for args in [vec![
        "step",
        "--session",
        "s",
        "--context",
        "c",
        "--action",
        "click",
        "--params",
        r#"{"ref":"e1"}"#,
    ]] {
        let (output, _) = run_cli_with_vom("2.0", &args, None, &huge).await;
        assert!(output.status.success(), "{args:?} => {output:?}");
        let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
        let text = reply["post"]["observation"]["text"].as_str().unwrap();
        assert_preview(text);
        assert_eq!(reply["post"]["history_complete"], false);
        assert_eq!(
            reply["post"]["presentation"]["strategy"],
            "hard_cap_preview"
        );
        assert_eq!(reply["post"]["presentation"]["filtered"], true);
        assert_eq!(reply["post"]["observation"]["truncated"], true);
        assert_eq!(reply["post"]["observation"]["capture_truncated"], false);
        let total = reply["post"]["presentation"]["total_lines"]
            .as_u64()
            .unwrap();
        let shown = reply["post"]["presentation"]["shown_lines"]
            .as_u64()
            .unwrap();
        let omitted = reply["post"]["presentation"]["omitted_lines"]
            .as_u64()
            .unwrap();
        assert_eq!(shown + omitted, total);
        assert_eq!(
            shown as usize,
            text.lines().filter(|line| !line.starts_with("[…")).count()
        );
        assert!(omitted > 1000);
    }

    // Default human `bsk plan` renders concise human text (no raw JSON noise) with bounded preview.
    for args in [
        vec!["plan", "--session", "s", "--context", "c", "--steps", FORM],
        vec![
            "plan",
            "--session",
            "s",
            "--context",
            "c",
            "--steps",
            r#"[{"action":"click","ref":"e1"},{"action":"wait-for-element","ref":"e9901"}]"#,
        ],
    ] {
        let (output, _) = run_cli_with_vom("2.0", &args, None, &huge).await;
        assert!(output.status.success(), "{args:?} => {output:?}");
        let text = String::from_utf8(output.stdout).unwrap();
        assert!(text.starts_with("[plan ok completed=2/2 "), "{text}");
        assert!(text.contains("[state session=s tab=7 ctx=next"), "{text}");
        assert!(text.contains("history_complete=false"), "{text}");
        assert!(text.contains("strategy=hard_cap_preview"), "{text}");
        assert!(!text.contains("payload_sha256"), "{text}");
        let (_, vom) = text.split_once("@vom 1\n").unwrap();
        assert_preview(&format!("@vom 1\n{vom}"));
    }

    // `--full` and `--json` preserve the complete 250+ KiB observation intact.
    for extra in ["--full", "--json"] {
        let args = [
            "step",
            "--session",
            "s",
            "--context",
            "c",
            "--action",
            "click",
            "--params",
            r#"{"ref":"e1"}"#,
            extra,
        ];
        let (output, _) = run_cli_with_vom("2.0", &args, None, &huge).await;
        assert!(output.status.success(), "{extra} => {output:?}");
        let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(reply["post"]["observation"]["text"], huge);
        assert_eq!(reply["post"]["observation"]["truncated"], false);
    }

    for args in [
        vec!["open", "https://forum.test/thread", "--session", "s"],
        vec!["sync", "--session", "s"],
    ] {
        let (output, _) = run_cli_with_vom("2.0", &args, None, &huge).await;
        assert!(output.status.success(), "{args:?} => {output:?}");
        let output = String::from_utf8(output.stdout).unwrap();
        assert!(output.contains("history_complete=false"));
        assert!(output.contains("strategy=hard_cap_preview"));
        let (_, vom) = output.split_once("@vom 1\n").unwrap();
        assert_preview(&format!("@vom 1\n{vom}"));
    }

    let (sync_full, _) =
        run_cli_with_vom("2.0", &["sync", "--session", "s", "--full"], None, &huge).await;
    assert!(sync_full.status.success(), "{sync_full:?}");
    let full_out = String::from_utf8(sync_full.stdout).unwrap();
    assert!(full_out.len() < 3000 && full_out.contains("strategy=line_index"));
    for args in [
        vec![
            "open",
            "https://forum.test/thread",
            "--session",
            "s",
            "--full",
        ],
        vec!["sync", "--session", "s", "--full", "--find", "button"],
        vec![
            "sync",
            "--session",
            "s",
            "--start-line",
            "10",
            "--line-count",
            "2000",
        ],
    ] {
        let (output, _) = run_cli_with_vom("2.0", &args, None, &huge).await;
        assert!(output.status.success(), "{args:?} => {output:?}");
        assert!(output.stdout.len() <= 12 * 1024);
        assert!(
            String::from_utf8(output.stdout)
                .unwrap()
                .contains("complete=false")
        );
    }
    let (raw, _) = run_cli_with_vom(
        "2.0",
        &["sync", "--session", "s", "--full", "--json"],
        None,
        &huge,
    )
    .await;
    assert!(raw.status.success());
    let parsed: Value = serde_json::from_slice(&raw.stdout).unwrap();
    assert_eq!(parsed["vom"], huge);
    assert_eq!(parsed["observation"]["text"], huge);
}

#[tokio::test]
async fn plan_stdin_and_extended_inline_actions_dispatch_through_real_cli() {
    let heredoc = "\
# fill form and submit
fill @e1 'Ada Lovelace'
select @e2 CN
wheel @e3 600
drag @e4 @e5
press Enter @e1
scroll @e6
wait #summary
click @e7
";
    let (output, requests) = run_cli_with_options(
        "2.0",
        &[
            "plan",
            "--json",
            "--session",
            "s",
            "--context",
            "c",
            "--stdin",
        ],
        None,
        "button Done",
        Some(heredoc),
    )
    .await;
    assert!(output.status.success(), "{output:?}");
    let reply: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(reply["ok"], true);
    assert_eq!(reply["completed"], 8);
    assert_eq!(
        tools(&requests),
        [
            "tool.fill",
            "tool.select",
            "tool.wheel",
            "tool.drag",
            "tool.press",
            "tool.scroll_to",
            "tool.wait_for_element",
            "tool.click",
            "tool.cooperate",
        ]
    );
    let press_req = requests
        .iter()
        .find(|r| r["method"] == "tool.press")
        .unwrap();
    assert_eq!(press_req["params"]["ref"], "@e1");
    assert_eq!(press_req["params"]["key"], "Enter");

    // Even with BSK_CANCEL_ON_STDIN_CLOSE=1, consuming stdin for `--steps -` or
    // `--stdin` must not treat input EOF as parent cancellation.
    let (json_stdin, json_reqs) = run_cli_with_env(
        "2.0",
        &["plan", "--session", "s", "--context", "c", "--steps", "-"],
        None,
        "button Done",
        Some(FORM),
        true,
    )
    .await;
    assert!(json_stdin.status.success(), "{json_stdin:?}");
    assert_eq!(
        tools(&json_reqs),
        ["tool.fill", "tool.click", "tool.cooperate"]
    );

    let (cancel_env_out, cancel_env_reqs) = run_cli_with_env(
        "2.0",
        &["plan", "--session", "s", "--context", "c", "--stdin"],
        None,
        "button Done",
        Some("fill @e1 'Ada'\nclick @e2\n"),
        true,
    )
    .await;
    assert!(cancel_env_out.status.success(), "{cancel_env_out:?}");
    assert_eq!(
        tools(&cancel_env_reqs),
        ["tool.fill", "tool.click", "tool.cooperate"]
    );
}

#[tokio::test]
async fn standalone_positional_shortcuts_and_aliases_dispatch_through_real_cli() {
    let cases: &[(&[&str], &str, &str, Value)] = &[
        (
            &["fill", "@e1", "Ada", "--session", "s"],
            "tool.fill",
            "value",
            json!("Ada"),
        ),
        (
            &["select", "@e2", "us", "ca", "--session", "s"],
            "tool.select",
            "values",
            json!(["us", "ca"]),
        ),
        (
            &["press", "@e5", "Enter", "--session", "s"],
            "tool.press",
            "key",
            json!("Enter"),
        ),
        (
            &["drag", "@e1", "@e2", "--session", "s"],
            "tool.drag",
            "target",
            json!({"ref": "@e2"}),
        ),
        (
            &["wheel", "@e3", "600", "--session", "s"],
            "tool.wheel",
            "delta_y",
            json!(600.0),
        ),
        (
            &["wheel", "@e3", "-300", "--session", "s"],
            "tool.wheel",
            "delta_y",
            json!(-300.0),
        ),
        (
            &["wheel", "#list", "-150", "--session", "s"],
            "tool.wheel",
            "delta_y",
            json!(-150.0),
        ),
        (
            &["wheel", "--ref", "@e3", "-200", "--session", "s"],
            "tool.wheel",
            "delta_y",
            json!(-200.0),
        ),
        (
            &["tab", "new", "https://example.test/", "--session", "s"],
            "tool.tab_create",
            "url",
            json!("https://example.test/"),
        ),
        (
            &["goto", "https://example.test/next", "--session", "s"],
            "tool.navigate",
            "url",
            json!("https://example.test/next"),
        ),
    ];
    for (args, expected_method, param_key, expected_value) in cases {
        let (output, requests) = run_cli("2.0", args, None).await;
        assert!(
            output.status.success(),
            "{args:?} failed: stderr={}",
            String::from_utf8_lossy(&output.stderr)
        );
        let req = requests
            .iter()
            .find(|r| r["method"] == *expected_method)
            .unwrap_or_else(|| panic!("missing {expected_method} in {requests:?}"));
        assert_eq!(req["params"][*param_key], *expected_value, "{args:?}");
    }
}

#[tokio::test]
async fn press_selector_and_key_order_works_consistently_in_cli_and_plan() {
    for (args, expected_key, expected_selector, expected_ref) in [
        (
            vec!["press", "#search", "Enter", "--session", "s"],
            "Enter",
            Some("#search"),
            None,
        ),
        (
            vec!["press", "Enter", "#search", "--session", "s"],
            "Enter",
            Some("#search"),
            None,
        ),
        (
            vec![
                "press",
                "input[placeholder=\"Search\"]",
                "Ctrl+Enter",
                "--session",
                "s",
            ],
            "Ctrl+Enter",
            Some("input[placeholder=\"Search\"]"),
            None,
        ),
        (
            vec!["press", "@e5", "Tab", "--session", "s"],
            "Tab",
            None,
            Some("@e5"),
        ),
    ] {
        let (output, requests) = run_cli("2.0", &args, None).await;
        assert!(
            output.status.success(),
            "{args:?} failed: stderr={}",
            String::from_utf8_lossy(&output.stderr)
        );
        let req = requests
            .iter()
            .find(|r| r["method"] == "tool.press")
            .unwrap();
        assert_eq!(req["params"]["key"], expected_key, "{args:?}");
        assert_eq!(
            req["params"].get("selector").and_then(Value::as_str),
            expected_selector,
            "{args:?}"
        );
        assert_eq!(
            req["params"].get("ref").and_then(Value::as_str),
            expected_ref,
            "{args:?}"
        );
    }

    // Single ref with no key must fail locally with invalid_params before hitting the daemon.
    let (missing_key, requests) = run_cli("2.0", &["press", "@e5", "--session", "s"], None).await;
    assert!(!missing_key.status.success());
    assert!(requests.is_empty());
    let stderr = String::from_utf8_lossy(&missing_key.stderr);
    assert!(stderr.contains("missing key"), "{stderr}");

    // `bsk plan --` supports both `press '#search' Enter` and `press Enter '#search'`.
    let (plan_out, plan_reqs) = run_cli(
        "2.0",
        &[
            "plan",
            "--session",
            "s",
            "--context",
            "c",
            "--",
            "press",
            "#search",
            "Enter",
            "press",
            "Enter",
            ".submit",
        ],
        None,
    )
    .await;
    assert!(plan_out.status.success(), "{plan_out:?}");
    let presses: Vec<_> = plan_reqs
        .iter()
        .filter(|r| r["method"] == "tool.press")
        .collect();
    assert_eq!(presses.len(), 2);
    assert_eq!(presses[0]["params"]["selector"], "#search");
    assert_eq!(presses[0]["params"]["key"], "Enter");
    assert_eq!(presses[1]["params"]["selector"], ".submit");
    assert_eq!(presses[1]["params"]["key"], "Enter");
}

#[tokio::test]
async fn plan_human_mode_renders_compact_text_on_success_and_refusal() {
    let (ok_out, _) = run_cli_with_vom(
        "2.0",
        &[
            "plan",
            "--session",
            "s",
            "--context",
            "c",
            "--",
            "fill",
            "@e1",
            "Ada",
            "click",
            "@e2",
        ],
        None,
        "@vom 1\nL1 page\n  @e2 button \"Done\"",
    )
    .await;
    assert!(ok_out.status.success(), "{ok_out:?}");
    let stdout = String::from_utf8(ok_out.stdout).unwrap();
    assert!(stdout.starts_with("[plan ok completed=2/2 "), "{stdout}");
    assert!(
        stdout.contains("[state session=s tab=7 ctx=next"),
        "{stdout}"
    );
    assert!(stdout.contains("@e2 button \"Done\""), "{stdout}");
    assert!(!stdout.contains("\"frame_gaps\""), "{stdout}");
    assert!(!stdout.contains("\"completed\":"), "{stdout}");

    let (fail_out, _) = run_cli_with_vom(
        "2.0",
        &["plan", "--session", "s", "--context", "c", "--steps", FORM],
        Some("tool.fill"),
        "@vom 1\nL1 page\n  @e1 textbox \"Name\"",
    )
    .await;
    assert!(!fail_out.status.success());
    let fail_stdout = String::from_utf8(fail_out.stdout).unwrap();
    assert!(
        fail_stdout.starts_with("[plan failed completed=0/2 "),
        "{fail_stdout}"
    );
    assert!(
        fail_stdout.contains("stopped step=1/2 action=fill"),
        "{fail_stdout}"
    );
    assert!(
        fail_stdout.contains("[state session=s tab=7 ctx=next"),
        "{fail_stdout}"
    );
    assert!(!fail_stdout.contains("\"not_run\":"), "{fail_stdout}");

    // A step suspended on a native JS dialog must expose `operation_id` and `dialog_id`
    // in human mode so the caller can run `bsk operation await <operation_id>` afterward.
    let home = crate::support::short_tempdir();
    let sock = home.path().join("ipc.sock");
    let info = DaemonInfo::now(std::process::id(), sock.clone(), 0, "0.4.0");
    std::fs::write(
        home.path().join("daemon.json"),
        serde_json::to_vec(&info).unwrap(),
    )
    .unwrap();
    let sock_for_srv = sock.clone();
    let server = crate::support::spawn_raw_ipc_server(&sock, move |request| {
        if request["method"].as_str() == Some("system.status") {
            return json!({
                "id": request["id"],
                "result": {
                    "daemon_version": "0.4.0",
                    "protocol_version": "2.0",
                    "pid": std::process::id(),
                    "uptime_secs": 0,
                    "ws_port": 0,
                    "sock_path": sock_for_srv,
                    "browsers": [],
                    "sessions": []
                }
            });
        }
        if request["method"].as_str() == Some("tool.click") {
            return json!({
                "id": request["id"],
                "error": {
                    "code": "dialog_pending",
                    "message": "Original operation is suspended for a dialog decision; do not repeat it",
                    "data": {
                        "reason": "dialog_pending",
                        "state": "waiting_for_dialog",
                        "dispatched": true,
                        "session_id": "s",
                        "operation_id": "op-42",
                        "method": "tool.click",
                        "dialog": {
                            "dialog_id": "dlg-9",
                            "type": "confirm",
                            "message": "Delete item?"
                        }
                    }
                }
            });
        }
        json!({
            "id": request["id"],
            "result": {
                "tab_id": 7, "context_id": "next", "observation_id": "obs-next",
                "control_policy": "target", "kind": "baseline", "history_complete": false,
                "observation": {"text": "@vom 1\nL1 page", "truncated": false}
            }
        })
    });
    let dlg_out = Command::new(env!("CARGO_BIN_EXE_bsk"))
        .env("BSK_HOME", home.path())
        .env("BSK_AUTO_START", "0")
        .env("BSK_AUTO_UPDATE", "off")
        .args([
            "plan",
            "--session",
            "s",
            "--context",
            "c",
            "--",
            "click",
            "@e2",
        ])
        .output()
        .await
        .unwrap();
    server.abort();
    let _ = server.await;
    assert!(!dlg_out.status.success());
    let dlg_stdout = String::from_utf8(dlg_out.stdout).unwrap();
    assert!(
        dlg_stdout.contains("operation_id=op-42 dialog_id=dlg-9 dialog_type=confirm"),
        "{dlg_stdout}"
    );
    assert!(
        dlg_stdout.contains("dialog: \"Delete item?\""),
        "{dlg_stdout}"
    );
}

#[tokio::test]
async fn get_html_full_caps_human_stdout_and_read_attr_forwards_attribute_fields() {
    let huge_html = format!("<html><body>{}</body></html>", "a".repeat(60 * 1024));

    // Positional `@e1` ref forwards as `ref` and rejects raw CSS selectors locally.
    let (pos_ok, pos_reqs) = run_cli_with_vom(
        "2.0",
        &["get-html", "@e1", "--session", "s"],
        None,
        "<div>hi</div>",
    )
    .await;
    assert!(pos_ok.status.success(), "{pos_ok:?}");
    let get_html_req = pos_reqs
        .iter()
        .find(|r| r["method"] == "tool.get_html")
        .unwrap();
    assert_eq!(get_html_req["params"]["ref"], "@e1");

    let (bad_pos, bad_reqs) = run_cli("2.0", &["get-html", "#main", "--session", "s"], None).await;
    assert!(!bad_pos.status.success());
    assert!(bad_reqs.is_empty());
    assert!(
        String::from_utf8_lossy(&bad_pos.stderr).contains("bsk read --selector"),
        "{}",
        String::from_utf8_lossy(&bad_pos.stderr)
    );

    // `bsk get-html --full` without `--out`/`--max-bytes`/`--json` caps human stdout at 32 KiB.
    let (capped, _) = run_cli_with_vom(
        "2.0",
        &["get-html", "--full", "--session", "s"],
        None,
        &huge_html,
    )
    .await;
    assert!(capped.status.success(), "{capped:?}");
    assert!(
        capped.stdout.len() <= 32 * 1024 + 1,
        "len={}",
        capped.stdout.len()
    );
    let cap_stderr = String::from_utf8_lossy(&capped.stderr);
    assert!(
        cap_stderr.contains("HTML stdout capped at 32768"),
        "{cap_stderr}"
    );
    assert!(cap_stderr.contains("--attr href"), "{cap_stderr}");

    // `--json` and `--out` remain uncapped.
    let (json_out, _) = run_cli_with_vom(
        "2.0",
        &["get-html", "--full", "--json", "--session", "s"],
        None,
        &huge_html,
    )
    .await;
    assert!(json_out.status.success());
    let parsed: Value = serde_json::from_slice(&json_out.stdout).unwrap();
    assert_eq!(parsed["html"].as_str().unwrap().len(), huge_html.len());

    let out_dir = crate::support::short_tempdir();
    let out_file = out_dir.path().join("page.html");
    let (file_out, _) = run_cli_with_vom(
        "2.0",
        &[
            "get-html",
            "--full",
            "--out",
            out_file.to_str().unwrap(),
            "--session",
            "s",
        ],
        None,
        &huge_html,
    )
    .await;
    assert!(file_out.status.success(), "{file_out:?}");
    assert_eq!(std::fs::read_to_string(&out_file).unwrap(), huge_html);

    // `bsk read --selector 'main a' --attr href --attr title` builds text + attribute fields.
    let (read_out, read_reqs) = run_cli(
        "2.0",
        &[
            "read",
            "--selector",
            "main a",
            "--attr",
            "href",
            "--attr",
            "title",
            "--session",
            "s",
        ],
        None,
    )
    .await;
    assert!(read_out.status.success(), "{read_out:?}");
    let read_req = read_reqs
        .iter()
        .find(|r| r["method"] == "tool.read")
        .unwrap();
    assert_eq!(
        read_req["params"]["fields"],
        json!([
            {"key": "text", "read": "text"},
            {"key": "href", "read": "attribute", "attribute": "href"},
            {"key": "title", "read": "attribute", "attribute": "title"}
        ])
    );
    let read_stdout = String::from_utf8(read_out.stdout).unwrap();
    assert!(read_stdout.contains("href=\"/org/repo\""), "{read_stdout}");
}

#[tokio::test]
async fn observation_changed_and_observation_required_render_distinct_actionable_errors() {
    for (reason, expected_msg, expected_hint) in [
        (
            "observation_changed",
            "the page changed since the supplied observation",
            "bsk read",
        ),
        (
            "observation_required",
            "this action needs an explicit current observation",
            "single-use",
        ),
    ] {
        let home = crate::support::short_tempdir();
        let sock = home.path().join("ipc.sock");
        let info = DaemonInfo::now(std::process::id(), sock.clone(), 0, "0.4.0");
        std::fs::write(
            home.path().join("daemon.json"),
            serde_json::to_vec(&info).unwrap(),
        )
        .unwrap();
        let sock_for_srv = sock.clone();
        let server = crate::support::spawn_raw_ipc_server(&sock, move |request| {
            if request["method"].as_str() == Some("system.status") {
                return json!({
                    "id": request["id"],
                    "result": {
                        "daemon_version": "0.4.0",
                        "protocol_version": "2.0",
                        "pid": std::process::id(),
                        "uptime_secs": 0,
                        "ws_port": 0,
                        "sock_path": sock_for_srv,
                        "browsers": [],
                        "sessions": []
                    }
                });
            }
            json!({
                "id": request["id"],
                "error": {
                    "code": "permission_denied",
                    "message": "strict observation check failed",
                    "data": { "reason": reason, "effect_state": "none" }
                }
            })
        });
        let output = Command::new(env!("CARGO_BIN_EXE_bsk"))
            .env("BSK_HOME", home.path())
            .env("BSK_AUTO_START", "0")
            .env("BSK_AUTO_UPDATE", "off")
            .args(["eval", "1+1", "--session", "s"])
            .output()
            .await
            .unwrap();
        server.abort();
        let _ = server.await;
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains(expected_msg), "{reason}: {stderr}");
        assert!(stderr.contains(expected_hint), "{reason}: {stderr}");
    }
}
