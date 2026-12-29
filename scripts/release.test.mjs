import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const scriptPath = fileURLToPath(new URL("./release.mjs", import.meta.url));
const changelogSyncScript = fileURLToPath(new URL("./check-changelog-sync.py", import.meta.url));

function prepareRelease(t, changelog, extraArgs = [], zhChangelog = null, cargoExitCode = 0) {
  const cwd = mkdtempSync(join(tmpdir(), "bsk-release-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ["apps/extension", "packages/dsh-plugin-browserskill", "bin"]) {
    mkdirSync(join(cwd, dir), { recursive: true });
  }
  writeFileSync(join(cwd, "Cargo.toml"), '[workspace.package]\nversion = "0.2.1"\n');
  for (const dir of ["apps/extension", "packages/dsh-plugin-browserskill"]) {
    writeFileSync(join(cwd, dir, "package.json"), '{"version":"0.2.1"}\n');
  }
  writeFileSync(join(cwd, "CHANGELOG.md"), changelog);
  if (zhChangelog !== null) {
    writeFileSync(join(cwd, "CHANGELOG.zh-CN.md"), zhChangelog);
  }
  // Exercise the real file-writing path without compiling Rust or creating Git tags.
  const windows = process.platform === "win32";
  writeFileSync(
    join(cwd, "bin", windows ? "cargo.cmd" : "cargo"),
    windows ? `@exit /b ${cargoExitCode}\r\n` : `#!/bin/sh\nexit ${cargoExitCode}\n`,
    { mode: 0o755 },
  );
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  execFileSync(process.execPath, [scriptPath, "0.3.0", "--no-commit", ...extraArgs], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: {
      ...process.env,
      [pathKey]: `${join(cwd, "bin")}${windows ? ";" : ":"}${process.env[pathKey] ?? ""}`,
    },
  });
  if (zhChangelog !== null) {
    return {
      cwd,
      en: readFileSync(join(cwd, "CHANGELOG.md"), "utf8"),
      zh: readFileSync(join(cwd, "CHANGELOG.zh-CN.md"), "utf8"),
    };
  }
  return readFileSync(join(cwd, "CHANGELOG.md"), "utf8");
}

const history = "## [0.2.1] - 2026-09-09\n\n### Fixed\n\n- Previous fix.\n";
const notes = "### Added\n\n- New release feature.\n\n";
const prepared = `## [0.3.0] - 2026-09-16\n\n${notes}${history}`;

test("moves unreleased notes into the release without an empty heading", (t) => {
  const actual = prepareRelease(t, `# Changelog\n\n## [Unreleased]\n\n${notes}${history}`);
  assert.match(actual, /^# Changelog\n\n## \[0\.3\.0\] - \d{4}-\d{2}-\d{2}\n\n/);
  assert.ok(actual.endsWith(`${notes}${history}`));
  assert.doesNotMatch(actual, /\[Unreleased\]/);
});

test("removes an empty heading without changing a prepared release", (t) => {
  const actual = prepareRelease(t, `# Changelog\n\n## [Unreleased]\n \t\n${prepared}`);
  assert.equal(actual, `# Changelog\n\n${prepared}`);
});

test("preserves future unreleased notes when the target release is already prepared", (t) => {
  const changelog = `# Changelog\n\n## [Unreleased]\n\n### Changed\n\n- Future feature.\n\n${prepared}`;
  assert.equal(prepareRelease(t, changelog), changelog);
});

test("fills a prepared release date and removes its empty unreleased placeholder", (t) => {
  const actual = prepareRelease(
    t,
    `# Changelog\n\n## [Unreleased]\n\n## [0.3.0] - 2026-09-XX\n\n${notes}${history}`,
  );
  assert.match(actual, /^# Changelog\n\n## \[0\.3\.0\] - \d{4}-\d{2}-\d{2}\n\n/);
  assert.ok(actual.endsWith(`${notes}${history}`));
  assert.doesNotMatch(actual, /\[Unreleased\]/);
});

test("leaves a prepared release unchanged when there is no unreleased heading", (t) => {
  const changelog = `# Changelog\n\n${prepared}`;
  assert.equal(prepareRelease(t, changelog), changelog);
});

test("dry run preserves the original changelog", (t) => {
  const changelog = `# Changelog\n\n## [Unreleased]\n\n${notes}${history}`;
  assert.equal(prepareRelease(t, changelog, ["--dry-run"]), changelog);
});

test("updates both CHANGELOG.md and CHANGELOG.zh-CN.md in sync", (t) => {
  const en = `# Changelog\n\n## [Unreleased]\n\n${notes}${history}`;
  const zh =
    "# 更新日志\n\n## [Unreleased]\n\n### 新增\n\n- 新版本功能。\n\n## [0.2.1] - 2026-09-09\n\n### 修复\n\n- 上个版本的修复。\n";
  const actual = prepareRelease(t, en, [], zh);
  assert.match(actual.en, /^# Changelog\n\n## \[0\.3\.0\] - \d{4}-\d{2}-\d{2}\n\n/);
  assert.match(actual.zh, /^# 更新日志\n\n## \[0\.3\.0\] - \d{4}-\d{2}-\d{2}\n\n/);
  assert.doesNotMatch(actual.zh, /\[Unreleased\]/);
  execFileSync(process.platform === "win32" ? "python" : "python3", [changelogSyncScript], {
    cwd: actual.cwd,
  });
});

test("fails when CHANGELOG.md and CHANGELOG.zh-CN.md are out of sync", (t) => {
  const en = `# Changelog\n\n## [Unreleased]\n\n${notes}${history}`;
  const mismatchedZh =
    "# 更新日志\n\n## [Unreleased]\n\n### 新增\n\n- 条目一。\n- 条目二。\n\n## [0.2.1] - 2026-09-09\n\n### 修复\n\n- 上个版本的修复。\n";
  assert.throws(
    () => prepareRelease(t, en, [], mismatchedZh),
    (err) => /Changelog versions, categories or entry counts differ/.test(String(err.stderr)),
  );
});

test("fails when cargo check fails instead of silently continuing", (t) => {
  const en = `# Changelog\n\n## [Unreleased]\n\n${notes}${history}`;
  assert.throws(
    () => prepareRelease(t, en, [], null, 1),
    (err) => /cargo check --workspace/.test(String(err.stderr)),
  );
});

function preparePushTags(t, versions, extraArgs = []) {
  const cwd = mkdtempSync(join(tmpdir(), "bsk-release-push-tags-test-"));
  const remote = mkdtempSync(join(tmpdir(), "bsk-release-remote-test-"));
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
  });
  mkdirSync(join(cwd, "apps/extension"), { recursive: true });
  mkdirSync(join(cwd, "packages/dsh-plugin-browserskill"), { recursive: true });
  writeFileSync(join(cwd, "Cargo.toml"), `[workspace.package]\nversion = "${versions.cli}"\n`);
  writeFileSync(join(cwd, "apps/extension/package.json"), `{"version":"${versions.ext}"}\n`);
  writeFileSync(
    join(cwd, "packages/dsh-plugin-browserskill/package.json"),
    `{"version":"${versions.dsh}"}\n`,
  );
  writeFileSync(join(cwd, "CHANGELOG.md"), "");
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      stdio: "pipe",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    });
  git("init");
  git("init", "--bare", remote);
  git("remote", "add", "origin", remote);
  git("add", ".");
  git("commit", "-m", "base");
  for (const [component, version] of Object.entries(versions)) {
    git("tag", `${{ cli: "cli-v", ext: "ext-v", dsh: "dsh-plugin-v" }[component]}${version}`);
  }
  execFileSync(process.execPath, [scriptPath, "--push-tags", ...extraArgs], { cwd, stdio: "pipe" });
  return execFileSync("git", ["--git-dir", remote, "tag", "--list"], { encoding: "utf8" })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
}

test("push-tags uses the extension version for an extension-only release", (t) => {
  const tags = preparePushTags(t, { cli: "0.3.0", ext: "0.3.1", dsh: "0.3.0" }, ["--only", "ext"]);
  assert.deepEqual(tags, ["ext-v0.3.1"]);
});

test("push-tags does not reuse the CLI version for other components", (t) => {
  const tags = preparePushTags(t, { cli: "0.3.0", ext: "0.3.1", dsh: "0.3.2" });
  assert.deepEqual(tags, ["cli-v0.3.0", "dsh-plugin-v0.3.2", "ext-v0.3.1"]);
});

test("commits and tags both changelogs without swallowing git errors", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "bsk-release-git-test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const dir of ["apps/extension", "packages/dsh-plugin-browserskill", "bin"]) {
    mkdirSync(join(cwd, dir), { recursive: true });
  }
  writeFileSync(join(cwd, "Cargo.toml"), '[workspace.package]\nversion = "0.2.1"\n');
  for (const dir of ["apps/extension", "packages/dsh-plugin-browserskill"]) {
    writeFileSync(join(cwd, dir, "package.json"), '{"version":"0.2.1"}\n');
  }
  writeFileSync(join(cwd, "CHANGELOG.md"), `# Changelog\n\n## [Unreleased]\n\n${notes}${history}`);
  writeFileSync(
    join(cwd, "CHANGELOG.zh-CN.md"),
    "# 更新日志\n\n## [Unreleased]\n\n### 新增\n\n- 新版本功能。\n\n## [0.2.1] - 2026-09-09\n\n### 修复\n\n- 上个版本的修复。\n",
  );
  const windows = process.platform === "win32";
  writeFileSync(
    join(cwd, "bin", windows ? "cargo.cmd" : "cargo"),
    windows ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n",
    { mode: 0o755 },
  );
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const git = (...args) =>
    execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: "pipe" });
  git("init");
  git("add", ".");
  git("commit", "-m", "base");

  const pathKey = Object.keys(gitEnv).find((key) => key.toLowerCase() === "path") ?? "PATH";
  execFileSync(process.execPath, [scriptPath, "0.3.0"], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: {
      ...gitEnv,
      [pathKey]: `${join(cwd, "bin")}${windows ? ";" : ":"}${gitEnv[pathKey] ?? ""}`,
    },
  });

  const committed = git("show", "--name-only", "--pretty=format:", "HEAD").trim().split(/\r?\n/);
  assert.ok(committed.includes("CHANGELOG.md"));
  assert.ok(committed.includes("CHANGELOG.zh-CN.md"));
  assert.ok(committed.includes("Cargo.toml"));
  assert.ok(committed.includes("apps/extension/package.json"));
  assert.ok(committed.includes("packages/dsh-plugin-browserskill/package.json"));
  const tags = git("tag", "--list").trim().split(/\r?\n/).sort();
  assert.deepEqual(tags, ["cli-v0.3.0", "dsh-plugin-v0.3.0", "ext-v0.3.0"]);
});
