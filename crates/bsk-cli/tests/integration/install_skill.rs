//! Tests for `bsk install-skill` parsing and harness helpers.

use bsk::skill_install::{HarnessId, interactive_candidates, parse_harness_id};
use bsk::{Cli, Command};
use clap::Parser;

#[test]
fn parses_install_skill_flags() {
    let cli = Cli::try_parse_from([
        "bsk",
        "install-skill",
        "--harness",
        "cursor",
        "--harness",
        "codex-internal",
        "-y",
        "--force",
    ])
    .expect("parse install-skill");
    let Command::InstallSkill(args) = cli.command else {
        panic!("expected install-skill");
    };
    assert_eq!(args.harness, vec!["cursor", "codex-internal"]);
    assert!(args.yes);
    assert!(args.force);
}

#[test]
fn parse_harness_aliases_include_codebody() {
    assert_eq!(parse_harness_id("codebody").unwrap(), HarnessId::Codebuddy);
}

#[test]
fn interactive_candidates_only_include_detected() {
    let reports = vec![
        sample_report(HarnessId::Cursor, true),
        sample_report(HarnessId::Codex, false),
    ];
    let candidates = interactive_candidates(&reports);
    assert_eq!(candidates.len(), 1);
    assert_eq!(candidates[0].id, HarnessId::Cursor);
}

// Windows does not take the home directory from the environment, so an install
// that ignored the override would reach the real profile there.
#[cfg(unix)]
mod claude_config_dir {
    use std::ffi::OsStr;
    use std::path::Path;

    use tempfile::TempDir;

    fn install(home: &Path, config_dir: &OsStr) {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_bsk"))
            .args(["install-skill", "--harness", "claude-code", "--mcp"])
            .env("HOME", home)
            .env("BSK_HOME", home.join("bsk"))
            .env("BSK_AUTO_START", "0")
            .env("CLAUDE_CONFIG_DIR", config_dir)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[test]
    fn claude_code_install_follows_claude_config_dir() {
        let home = TempDir::new().unwrap();
        // Claude Code keeps surrounding whitespace, so the path must not be trimmed.
        let config_dir = home.path().join("claude work ");
        install(home.path(), config_dir.as_os_str());

        assert!(config_dir.join("skills/browser-skill/SKILL.md").is_file());
        assert!(config_dir.join(".claude.json").is_file());
        assert!(!home.path().join(".claude").exists());
        assert!(!home.path().join(".claude.json").exists());
    }

    #[test]
    fn claude_code_install_treats_empty_claude_config_dir_as_unset() {
        let home = TempDir::new().unwrap();
        install(home.path(), OsStr::new(""));

        assert!(
            home.path()
                .join(".claude/skills/browser-skill/SKILL.md")
                .is_file()
        );
        assert!(home.path().join(".claude.json").is_file());
    }
}

fn sample_report(id: HarnessId, detected: bool) -> bsk::skill_install::HarnessReport {
    bsk::skill_install::HarnessReport {
        id,
        skills_dir: std::path::PathBuf::from("/tmp/skills"),
        detected,
        detection_detail: None,
        installed: false,
    }
}
