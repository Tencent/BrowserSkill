//! Public CLI contracts that must work (or fail locally) without any browser/daemon.
use serde_json::{Value, json};
use std::process::Command;
fn command(home: &std::path::Path) -> Command {
    let mut c = Command::new(env!("CARGO_BIN_EXE_bsk"));
    c.env("BSK_HOME", home)
        .env("BSK_AUTO_START", "0")
        .env("BSK_AUTO_UPDATE", "off");
    c
}
#[test]
fn local_view_never_starts_or_requires_a_daemon_and_keeps_duplicate_matches() {
    let d = tempfile::tempdir().unwrap();
    let home = d.path().join("no-daemon");
    let file = d.path().join("saved.json");
    std::fs::write(&file,serde_json::to_vec(&json!({"context_id":"historical","tab_id":42,"observation":{"text":"@vom 1\n@e1 button \"A\"\n@e2 button \"A\"","truncated":false}})).unwrap()).unwrap();
    let out = command(&home)
        .args([
            "view",
            file.to_str().unwrap(),
            "--find",
            "button",
            "--line-count",
            "2",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["browser_calls"], 0);
    assert_eq!(v["historical"], true);
    assert!(v.get("context_id").is_none());
    assert_eq!(v["matching_lines"], json!([2, 3]));
    assert_eq!(v["partial_view"], true);
    assert!(!home.exists());
}
#[test]
fn local_view_file_failures_are_caller_side_and_never_suggest_a_daemon() {
    let d = tempfile::tempdir().unwrap();
    let home = d.path().join("no-daemon");
    let missing = d.path().join("missing.json");
    let malformed = d.path().join("malformed.json");
    let no_reply = d.path().join("no-reply.json");
    std::fs::write(&malformed, "not json").unwrap();
    std::fs::write(&no_reply, r#"{"post":null}"#).unwrap();
    for (path, code) in [
        (&missing, "not_found"),
        (&malformed, "invalid_params"),
        (&no_reply, "invalid_params"),
    ] {
        let out = command(&home)
            .args(["view", path.to_str().unwrap(), "--json"])
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(1), "{out:?}");
        assert!(out.stderr.is_empty(), "{out:?}");
        let v: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(v["code"], code, "{v}");
        assert_eq!(v["exit_code"], 1, "{v}");
        assert_eq!(v["data"]["reason"], "local_file_error", "{v}");
        let hint = v["hint"].as_str().unwrap();
        assert!(hint.contains("bsk view"), "{hint}");
        assert!(!hint.contains("daemon"), "{hint}");
        assert!(!home.exists(), "bsk view contacted the daemon");
    }
    let out = command(&home)
        .args(["view", missing.to_str().unwrap()])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    let stderr = String::from_utf8(out.stderr).unwrap();
    assert!(stderr.contains("hint:"), "{stderr}");
    assert!(!stderr.contains("daemon"), "{stderr}");
    assert!(!home.exists());

    let saved = d.path().join("saved.json");
    std::fs::write(
        &saved,
        serde_json::to_vec(&json!({"observation":{"text":"@vom 1\nline one"}})).unwrap(),
    )
    .unwrap();
    let out = command(&home)
        .args(["view", saved.to_str().unwrap(), "--find", "", "--json"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1), "{out:?}");
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["code"], "invalid_params", "{v}");
    assert!(!v["hint"].as_str().unwrap().contains("daemon"), "{v}");
    assert!(!home.exists());
}
#[test]
fn malformed_action_fails_before_any_runtime_or_output_is_created() {
    let d = tempfile::tempdir().unwrap();
    let home = d.path().join("no-daemon");
    let file = d.path().join("out.json");
    let out = command(&home)
        .args([
            "step",
            "--session",
            "s",
            "--action",
            "click",
            "--params",
            r#"{"ref":"e1","typo":1}"#,
            "--save-full",
            file.to_str().unwrap(),
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!out.status.success());
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert!(v["message"].as_str().unwrap().contains("typo"));
    assert!(!file.exists());
    assert!(!home.exists());
}
#[test]
fn existing_step_output_fails_locally_and_is_not_overwritten() {
    let d = tempfile::tempdir().unwrap();
    let home = d.path().join("no-daemon");
    let file = d.path().join("out.json");
    std::fs::write(&file, "previous result").unwrap();
    let out = command(&home)
        .args([
            "step",
            "--session",
            "s",
            "--action",
            "click",
            "--params",
            r#"{"ref":"e1"}"#,
            "--save-full",
            file.to_str().unwrap(),
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!out.status.success());
    assert_eq!(std::fs::read_to_string(file).unwrap(), "previous result");
    assert!(!home.exists());
}
#[test]
fn invalid_step_and_plan_params_echo_expected_action_schema_before_daemon() {
    let d = tempfile::tempdir().unwrap();
    let home = d.path().join("no-daemon");
    for (args, expected_hint) in [
        (
            vec![
                "step",
                "--session",
                "s",
                "--action",
                "fill",
                "--params",
                r#"{"ref":"e1","text":"Ada"}"#,
                "--json",
            ],
            r#"fill expects {"ref":"eN","value":"..."}"#,
        ),
        (
            vec![
                "step",
                "--session",
                "s",
                "--action",
                "select",
                "--params",
                r#"{"ref":"e1","value":"36"}"#,
                "--json",
            ],
            r#"select expects {"ref":"eN","values":["..."]}"#,
        ),
        (
            vec![
                "plan",
                "--session",
                "s",
                "--steps",
                r#"[{"action":"select","ref":"e1","value":"36"}]"#,
                "--json",
            ],
            r#"select expects {"ref":"eN","values":["..."]}"#,
        ),
        (
            vec![
                "plan",
                "--steps",
                r#"[{"action":"wait-for-element","state":"visible"}]"#,
                "--json",
            ],
            r#"wait-for-element expects {"selector":"...","state":"visible"} or {"ref":"eN","state":"visible"}"#,
        ),
    ] {
        let out = command(&home).args(&args).output().unwrap();
        assert!(!out.status.success(), "{args:?}");
        let v: Value = serde_json::from_slice(&out.stdout).unwrap();
        let msg = v["message"].as_str().unwrap();
        assert!(msg.contains(expected_hint), "got: {msg}");
        assert!(!home.exists());
    }
}
