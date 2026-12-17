//! Exercise `bsk plan` through the actual CLI process against a fake daemon.
use bsk::daemon::info::DaemonInfo;
use serde_json::{Value, json};
use std::{
    process::Stdio,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::process::Command;

/// `refuse` names the IPC method that answers with a structured refusal.
async fn run_cli(
    protocol: &'static str,
    args: &[&str],
    refuse: Option<&'static str>,
) -> (std::process::Output, Vec<Value>) {
    run_cli_with_vom(protocol, args, refuse, "button Done").await
}

async fn run_cli_with_vom(
    protocol: &'static str,
    args: &[&str],
    refuse: Option<&'static str>,
    vom_text: &str,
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
                "tool.wait_for_element" => json!({"tab_id":7,"satisfied":true}),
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
    let command = Command::new(env!("CARGO_BIN_EXE_bsk"))
        .env("BSK_HOME", home.path())
        .env("BSK_AUTO_START", "0")
        .env("BSK_AUTO_UPDATE", "off")
        .env_remove("BSK_CANCEL_ON_STDIN_CLOSE")
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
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
    let args = ["plan", "--session", "s", "--context", "c", "--steps", FORM];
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
    for args in [
        vec![
            "step",
            "--session",
            "s",
            "--context",
            "c",
            "--action",
            "click",
            "--params",
            r#"{"ref":"e1"}"#,
        ],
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
    assert!(full_out.contains(&huge));
}
