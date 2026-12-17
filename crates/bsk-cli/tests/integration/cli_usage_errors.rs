//! Process-level coverage of argument errors, output streams, and exit codes.

use std::io::Write;
use std::path::Path;
use std::process::{Command, Output, Stdio};

use serde_json::Value;

/// clap names the binary after argv[0]: `bsk.exe` on Windows.
fn usage(rest: &str) -> String {
    let bin = Path::new(env!("CARGO_BIN_EXE_bsk"))
        .file_name()
        .unwrap()
        .to_str()
        .unwrap();
    format!("Usage: {bin} {rest}")
}

fn bsk(args: &[&str]) -> Output {
    let home = tempfile::tempdir().unwrap();
    Command::new(env!("CARGO_BIN_EXE_bsk"))
        .args(args)
        .env("BSK_HOME", home.path())
        .env("BSK_AUTO_UPDATE", "off")
        .env("NO_COLOR", "1")
        .output()
        .expect("run bsk")
}

fn json_usage_error(output: &Output) -> Value {
    assert_eq!(output.status.code(), Some(1));
    assert!(
        output.stderr.is_empty(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let error: Value = serde_json::from_slice(&output.stdout).unwrap_or_else(|err| {
        panic!(
            "expected JSON error: {err}; stdout: {}",
            String::from_utf8_lossy(&output.stdout)
        )
    });
    assert_eq!(error["code"], "invalid_params");
    assert_eq!(error["exit_code"], 1);
    assert_eq!(error["data"]["reason"], "cli_parse_error");
    let message = error["message"].as_str().unwrap();
    assert!(!message.is_empty());
    assert!(
        !message.contains('\n'),
        "message should be one line: {message:?}"
    );
    assert!(!message.starts_with("error:"), "{message:?}");
    assert!(!message.contains('\x1b'), "{message:?}");
    let details = error["data"]["details"].as_str().unwrap();
    assert!(!details.is_empty());
    assert!(!details.contains('\x1b'), "{details:?}");
    assert!(!error["hint"].as_str().unwrap().is_empty());
    assert!(error.get("error").is_none(), "keep the flat error contract");
    error
}

#[test]
fn fill_rejects_unusable_stdin_before_starting_a_daemon() {
    for cancel_on_close in [false, true] {
        let home = tempfile::tempdir().unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_bsk"))
            .args(["fill", "@e3", "--session", "s1", "--value-stdin", "--json"])
            .env("BSK_HOME", home.path())
            .env("BSK_AUTO_UPDATE", "0")
            .env("BSK_AUTO_START", "0")
            .env(
                "BSK_CANCEL_ON_STDIN_CLOSE",
                if cancel_on_close { "1" } else { "0" },
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take();
        if !cancel_on_close {
            stdin
                .as_mut()
                .unwrap()
                .write_all(b"private-input\xff")
                .unwrap();
            drop(stdin.take());
        }
        // Keep the control pipe open: a conflicting cancellation setting must
        // fail without waiting for EOF or starting a daemon.
        let output = child.wait_with_output().unwrap();
        drop(stdin);
        assert!(!output.status.success());
        assert!(output.stderr.is_empty());
        let error: Value = serde_json::from_slice(&output.stdout).unwrap();
        let message = error["message"].as_str().unwrap();
        if cancel_on_close {
            assert!(message.contains("BSK_CANCEL_ON_STDIN_CLOSE=1"), "{message}");
        } else {
            assert!(
                message.contains("read UTF-8 fill value from stdin"),
                "{message}"
            );
        }
        assert!(!message.contains("private-input"));
        assert!(!home.path().join("daemon.json").exists());
    }
}

#[test]
fn misplaced_session_and_tab_flags_report_json_and_position_guidance() {
    for args in [
        vec!["--session", "s1", "click", "--selector", "#submit"],
        vec!["--session=s1", "click", "--selector", "#submit"],
        vec!["--tab-id", "7", "click", "--session", "s1"],
        vec!["--tab-id=7", "click", "--session", "s1"],
        vec!["tab", "--session", "s1", "list"],
        vec!["--observation", "tab", "tab", "--session", "s1", "list"],
        vec!["tab", "--observation", "click", "--session=s1", "list"],
    ] {
        // clap can stop before it reaches --json. Both placements must work.
        for json_first in [true, false] {
            let mut argv = args.clone();
            if json_first {
                argv.insert(0, "--json");
            } else {
                argv.push("--json");
            }
            let error = json_usage_error(&bsk(&argv));
            let hint = error["hint"].as_str().unwrap();
            assert!(hint.contains("after"), "{hint}");
            assert!(hint.contains("bsk click --session"), "{hint}");
            let message = error["message"].as_str().unwrap();
            assert!(message.starts_with("unexpected argument '--"), "{message}");
            let details = error["data"]["details"].as_str().unwrap();
            assert!(details.contains(hint), "{details}");
            assert!(!details.contains("--version"), "{details}");
            assert!(
                !details.contains("a similar argument exists: '--observation'"),
                "{details}"
            );
        }
    }
}

#[test]
fn json_errors_keep_useful_subcommand_suggestions() {
    for command in ["start", "restart"] {
        for args in [
            vec!["daemon", command, "--session", "30s", "--json"],
            vec!["--json", "daemon", command, "--session=30s"],
        ] {
            let error = json_usage_error(&bsk(&args));
            let details = error["data"]["details"].as_str().unwrap();
            assert!(
                details.contains("a similar argument exists: '--session-idle'"),
                "{details}"
            );
            assert!(
                details.contains(&usage(&format!(
                    "daemon {command} --session-idle <DURATION>"
                ))),
                "{details}"
            );
            assert!(!error["hint"].as_str().unwrap().contains("after"));
        }
    }
}

#[test]
fn human_errors_keep_useful_subcommand_suggestions() {
    for command in ["start", "restart"] {
        let output = bsk(&["daemon", command, "--session", "30s"]);
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(
            stderr.contains("a similar argument exists: '--session-idle'"),
            "{stderr}"
        );
        assert!(
            stderr.contains(&usage(&format!(
                "daemon {command} --session-idle <DURATION>"
            ))),
            "{stderr}"
        );
        assert!(!stderr.contains("tip: --session and --tab-id"), "{stderr}");
    }
}

#[test]
fn all_argument_failures_use_the_json_contract() {
    for args in [
        vec!["--json", "open"],               // missing required URL
        vec!["click", "--json", "--session"], // missing option value
        vec!["click", "--session", "s1", "--tab-id", "bad", "--json"],
        vec!["click", "--session", "s1", "--button", "bad", "--json"],
        vec!["unknown-command", "--json"],
        vec!["status", "--unknown", "--json"],
        vec!["--json"],        // missing command
        vec!["tab", "--json"], // missing nested command
        vec!["--json", "tab"], // bare subcommand group renders help
        vec!["--quiet", "--json", "open"],
        vec!["--json", "--json", "status"], // conflicting flag
    ] {
        json_usage_error(&bsk(&args));
    }
}

#[test]
fn json_message_is_the_clap_summary_and_details_keep_the_full_text() {
    let missing = json_usage_error(&bsk(&["--json", "open"]));
    assert_eq!(
        missing["message"],
        "the following required arguments were not provided: <URL>"
    );
    assert!(
        missing["data"]["details"]
            .as_str()
            .unwrap()
            .contains(&usage("open <URL>"))
    );

    let invalid = json_usage_error(&bsk(&[
        "click",
        "--session",
        "s1",
        "--button",
        "bad",
        "--json",
    ]));
    assert_eq!(
        invalid["message"],
        "invalid value 'bad' for '--button <BUTTON>' [possible values: left, middle, right]"
    );

    let typo = json_usage_error(&bsk(&["clik", "--json"]));
    assert_eq!(typo["message"], "unrecognized subcommand 'clik'");
    assert!(
        typo["data"]["details"]
            .as_str()
            .unwrap()
            .contains("a similar subcommand exists: 'click'")
    );

    let bare_group = json_usage_error(&bsk(&["--json", "tab"]));
    assert_eq!(
        bare_group["message"],
        "a subcommand is required but one was not provided"
    );
    assert!(
        bare_group["data"]["details"]
            .as_str()
            .unwrap()
            .contains(&usage("tab"))
    );
}

#[test]
fn json_errors_stay_plain_text_when_color_is_forced() {
    let home = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_bsk"))
        .args(["--session", "s1", "click", "--json"])
        .env("BSK_HOME", home.path())
        .env("BSK_AUTO_UPDATE", "off")
        .env_remove("NO_COLOR")
        .env("CLICOLOR_FORCE", "1")
        .output()
        .unwrap();
    json_usage_error(&output);
}

#[test]
fn invalid_tab_value_keeps_its_diagnostic_without_a_position_hint() {
    let error = json_usage_error(&bsk(&[
        "click",
        "--session",
        "s1",
        "--tab-id",
        "bad",
        "--json",
    ]));
    assert!(error["message"].as_str().unwrap().contains("bad"));
    assert!(error["hint"].as_str().unwrap().contains("--help"));
    assert!(!error["hint"].as_str().unwrap().contains("after"));
}

#[cfg(unix)]
#[test]
fn non_utf8_arguments_still_produce_a_json_error() {
    use std::os::unix::ffi::OsStringExt;

    let home = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_bsk"))
        .args(["click", "--session"])
        .arg(std::ffi::OsString::from_vec(vec![0xff]))
        .arg("--json")
        .env("BSK_HOME", home.path())
        .env("BSK_AUTO_UPDATE", "off")
        .output()
        .unwrap();
    json_usage_error(&output);
}

#[test]
fn human_usage_errors_keep_stderr_and_replace_the_misleading_suggestion() {
    for (args, usage) in [
        (
            vec!["--session", "s1", "click"],
            usage("[OPTIONS] <COMMAND>"),
        ),
        (vec!["--tab-id", "7", "click"], usage("[OPTIONS] <COMMAND>")),
        (
            vec!["tab", "--session", "s1", "list"],
            usage("tab [OPTIONS] <COMMAND>"),
        ),
        (
            vec!["--context", "tab", "tab", "--session", "s1", "list"],
            usage("tab [OPTIONS] <COMMAND>"),
        ),
    ] {
        let output = bsk(&args);
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        let stderr = String::from_utf8(output.stderr).unwrap();
        assert!(stderr.contains("unexpected argument"), "{stderr}");
        assert!(stderr.contains("tip: --session and --tab-id"), "{stderr}");
        assert!(stderr.contains("bsk click --session"), "{stderr}");
        assert!(stderr.contains(&usage), "{stderr}");
        // clap's did-you-mean pointed `--session` at `--version` (#387).
        assert!(!stderr.contains("--version"), "{stderr}");
    }
    let output = bsk(&["open"]);
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    assert!(String::from_utf8(output.stderr).unwrap().contains("<URL>"));
}

#[test]
fn help_and_version_remain_successful_text_even_with_json() {
    for args in [
        vec!["--help"],
        vec!["--json", "--help"],
        vec!["click", "--json", "--help"],
        vec!["--json", "tab", "list", "--help"],
        vec!["--json", "help", "click"],
        vec!["--version"],
        vec!["--json", "--version"],
    ] {
        let output = bsk(&args);
        assert!(output.status.success(), "{args:?}: {output:?}");
        assert!(output.stderr.is_empty());
        assert!(String::from_utf8(output.stdout).unwrap().contains("bsk"));
    }
}

#[test]
fn json_inside_a_value_or_after_double_dash_does_not_select_json_output() {
    for args in [
        vec!["fill", "--", "--json"],
        vec!["fill", "--selector=--json"],
        vec!["fill", "--selector=#submit --json"],
    ] {
        let output = bsk(&args);
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty(), "{args:?}: {output:?}");
        assert!(!output.stderr.is_empty());
    }
    json_usage_error(&bsk(&["--json", "fill", "--", "--json"]));
}

#[test]
fn redirected_stdout_contains_a_complete_json_error() {
    let home = tempfile::tempdir().unwrap();
    let path = home.path().join("error.json");
    let output = Command::new(env!("CARGO_BIN_EXE_bsk"))
        .args([
            "--session",
            "s1",
            "click",
            "--selector",
            "#submit",
            "--json",
        ])
        .env("BSK_HOME", home.path())
        .env("BSK_AUTO_UPDATE", "off")
        .env("NO_COLOR", "1")
        .stdout(std::fs::File::create(&path).unwrap())
        .output()
        .unwrap();
    json_usage_error(&Output {
        stdout: std::fs::read(path).unwrap(),
        ..output
    });
    assert!(!home.path().join("daemon.json").exists());
}

#[test]
fn version_flag_prints_semver_and_exits_zero() {
    let out = bsk(&["--version"]);
    assert!(out.status.success());
    let body = String::from_utf8(out.stdout).unwrap();
    assert!(
        body.trim_end().starts_with("bsk "),
        "expected `bsk <version>` line, got: {body:?}"
    );
}

#[test]
fn output_commands_reject_an_unusable_destination_before_reaching_the_daemon() {
    let home = tempfile::tempdir().unwrap();
    let missing_out = home.path().join("no-such-dir").join("artifact");
    let existing_dir = home.path().join("existing-dir");
    std::fs::create_dir(&existing_dir).unwrap();
    let missing_str = missing_out.to_str().unwrap();
    let dir_str = existing_dir.to_str().unwrap();

    let invocations: [(&str, Vec<&str>); 8] = [
        (
            "screenshot",
            vec!["--json", "screenshot", "--session", "s1", "--out"],
        ),
        (
            "get-html",
            vec!["--json", "get-html", "--session", "s1", "--out"],
        ),
        (
            "download",
            vec!["--json", "download", "@e1", "--session", "s1", "--out"],
        ),
        (
            "extract",
            vec![
                "--json",
                "extract",
                "table",
                "--session",
                "s1",
                "--selector",
                "table",
                "--out",
            ],
        ),
        (
            "video stop",
            vec![
                "--json",
                "video",
                "stop",
                "--recording",
                "vid_0123456789abcdef0123456789abcdef",
                "--out",
            ],
        ),
        (
            "video save",
            vec![
                "--json",
                "video",
                "save",
                "--recording",
                "vid_0123456789abcdef0123456789abcdef",
                "--out",
            ],
        ),
        (
            "operation await",
            vec![
                "--json",
                "operation",
                "await",
                "op-1",
                "--session",
                "s1",
                "--out",
            ],
        ),
        (
            "recipe draft",
            vec![
                "--json",
                "recipe",
                "draft",
                "--session",
                "s1",
                "--name",
                "demo",
                "--out",
            ],
        ),
    ];

    for (label, base_args) in &invocations {
        for (target, expected_code, expected_prefix) in [
            (missing_str, "not_found", "output directory is not usable:"),
            (
                dir_str,
                "invalid_params",
                "output path is a directory, not a file:",
            ),
        ] {
            let mut args = base_args.clone();
            args.push(target);
            let output = Command::new(env!("CARGO_BIN_EXE_bsk"))
                .args(&args)
                .env("BSK_HOME", home.path())
                .env("BSK_AUTO_UPDATE", "off")
                // Any daemon probe would fail with a different error, so this
                // also proves the destination is checked first.
                .env("BSK_AUTO_START", "0")
                .env("NO_COLOR", "1")
                .output()
                .unwrap();
            assert_eq!(
                output.status.code(),
                Some(1),
                "{label} ({target}): {output:?}"
            );
            assert!(output.stderr.is_empty(), "{label} ({target}): {output:?}");
            let error: Value = serde_json::from_slice(&output.stdout).unwrap();
            assert_eq!(error["code"], expected_code, "{label} ({target}): {error}");
            assert_eq!(error["exit_code"], 1, "{label} ({target}): {error}");
            assert!(
                error["message"]
                    .as_str()
                    .unwrap()
                    .starts_with(expected_prefix),
                "{label} ({target}): {error}"
            );
            assert_eq!(error["data"]["reason"], "local_file_error");
            let hint = error["hint"].as_str().unwrap();
            assert!(hint.contains("--out"), "{label} ({target}): {hint}");
            assert!(!hint.contains("daemon"), "{label} ({target}): {hint}");
        }
    }
    assert!(!home.path().join("daemon.json").exists());
}

/// Local argument validation must never be reported as a daemon failure: exit
/// code 1, `invalid_params`, an argument hint, and no daemon reachability hint
/// or daemon side effect.
fn assert_local_argument_error(output: &Output) -> Value {
    assert_eq!(output.status.code(), Some(1), "{output:?}");
    assert!(output.stderr.is_empty(), "{output:?}");
    let error: Value = serde_json::from_slice(&output.stdout).unwrap_or_else(|err| {
        panic!(
            "expected JSON error: {err}; stdout: {}",
            String::from_utf8_lossy(&output.stdout)
        )
    });
    assert_eq!(error["code"], "invalid_params", "{error}");
    assert_eq!(error["exit_code"], 1, "{error}");
    let hint = error["hint"].as_str().unwrap();
    assert!(hint.contains("check your command arguments"), "{hint}");
    assert!(!hint.contains("daemon"), "{hint}");
    error
}

#[test]
fn local_argument_errors_are_caller_side_and_never_touch_the_daemon() {
    for args in [
        vec!["click", "--json"],
        vec!["--json", "click"],
        vec!["click", "--ref", "@e1", "--selector", "#submit", "--json"],
        vec![
            "extract",
            "table",
            "--format",
            "csv",
            "--json",
            "--selector",
            "a",
        ],
        vec![
            "session",
            "start",
            "--browser",
            "chrome-1",
            "--width",
            "1280",
            "--json",
        ],
    ] {
        let label = args.join(" ");
        let home = tempfile::tempdir().unwrap();
        let output = Command::new(env!("CARGO_BIN_EXE_bsk"))
            .args(&args)
            .env("BSK_HOME", home.path())
            .env("BSK_AUTO_UPDATE", "off")
            // A daemon probe or an auto-start would produce a different error
            // or a daemon.json, so this also proves the argument check runs
            // before any daemon discovery.
            .env("BSK_AUTO_START", "0")
            .env("NO_COLOR", "1")
            .output()
            .expect("run bsk");
        let error = assert_local_argument_error(&output);
        assert!(
            error["message"].as_str().unwrap().len() > 5,
            "{label}: {error}"
        );
        assert!(
            !home.path().join("daemon.json").exists(),
            "{label} contacted the daemon"
        );
    }
}
