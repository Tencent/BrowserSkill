#!/usr/bin/env node
/**
 * Cross-platform on-demand installer and updater for the `bsk` CLI bundled
 * inside `@wxg-prc-cpg/browser-skill-dsh-plugin`.
 *
 * Usage:
 *   node bin/install-bsk.mjs                     # install if missing, upgrade if older than plugin version
 *   node bin/install-bsk.mjs --check             # exit 0 if `bsk` is installed and meets expected version, 1 otherwise
 *   node bin/install-bsk.mjs --force             # run bundled platform installer unconditionally
 *   node bin/install-bsk.mjs --min-version X.Y.Z # override minimum expected CLI version (defaults to package.json version)
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const isWin = process.platform === "win32";
const exeName = isWin ? "bsk.exe" : "bsk";

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const BSK_VERSION_LINE_RE =
  /^\s*bsk\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\s|$)/i;

function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return { major, minor, patch, prerelease: match[4] ? match[4].split(".") : [] };
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  for (const [left, right] of [
    [pa.major, pb.major],
    [pa.minor, pb.minor],
    [pa.patch, pb.patch],
  ]) {
    if (left < right) return -1;
    if (left > right) return 1;
  }
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const an = Number(ai);
      const bn = Number(bi);
      if (an < bn) return -1;
      if (an > bn) return 1;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else {
      return ai < bi ? -1 : 1;
    }
  }
  if (aPre.length < bPre.length) return -1;
  if (aPre.length > bPre.length) return 1;
  return 0;
}

function parseBskVersionOutput(output) {
  if (typeof output !== "string") return null;
  const match = BSK_VERSION_LINE_RE.exec(output);
  if (!match?.[1]) return null;
  return parseSemver(match[1]) ? match[1] : null;
}

function isVersionOutdated(installed, expected) {
  if (!installed || !expected) return false;
  return compareSemver(installed, expected) === -1;
}

function parseCliArgs(rawArgs) {
  let checkOnly = false;
  let forceInstall = false;
  let minVersionOverride = null;
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === "--check") {
      checkOnly = true;
    } else if (arg === "--force") {
      forceInstall = true;
    } else if (arg === "--min-version") {
      const next = rawArgs[i + 1];
      if (!next || !parseSemver(next)) {
        console.error(`error: --min-version requires a valid semver (got ${JSON.stringify(next)})`);
        process.exit(1);
      }
      minVersionOverride = next;
      i++;
    } else if (arg.startsWith("--min-version=")) {
      const value = arg.slice("--min-version=".length);
      if (!parseSemver(value)) {
        console.error(
          `error: --min-version requires a valid semver (got ${JSON.stringify(value)})`,
        );
        process.exit(1);
      }
      minVersionOverride = value;
    }
  }
  return { checkOnly, forceInstall, minVersionOverride };
}

function readExpectedVersion(override) {
  if (override) return override;
  try {
    const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
    if (typeof pkg.version === "string" && parseSemver(pkg.version)) {
      return pkg.version;
    }
  } catch {
    // Allow standalone invocations without an adjacent package.json.
  }
  return null;
}

function expandHome(rawPath, home) {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(home, rawPath.slice(2));
  }
  return rawPath;
}

function resolveInstallDir() {
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const custom = process.env.BSK_INSTALL_DIR?.trim();
  return custom ? resolve(expandHome(custom, home)) : join(home, ".local", "bin");
}

function probeBinary(candidate) {
  const res = spawnSync(candidate, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    windowsHide: true,
  });
  if (res.error || res.status !== 0) return null;
  const version = (res.stdout || res.stderr || "").trim() || "ok";
  return {
    path: candidate,
    version,
    semver: parseBskVersionOutput(version),
  };
}

function findInstalledBsk() {
  const installCandidate = join(resolveInstallDir(), exeName);
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  const entries = (process.env[pathKey] ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);

  const candidates = [...entries.map((dir) => join(dir, exeName)), installCandidate];
  const seen = new Set();
  for (const candidate of candidates) {
    const key = isWin ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!existsSync(candidate)) continue;
    const probed = probeBinary(candidate);
    if (probed !== null) {
      return probed;
    }
  }
  return null;
}

function samePath(a, b) {
  const ra = resolve(a);
  const rb = resolve(b);
  return isWin ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function trySelfUpdate(executable, expectedVersion) {
  // Respect pinned BSK_VERSION overrides via the bundled installer instead of `bsk update`.
  if (process.env.BSK_VERSION?.trim()) {
    return null;
  }
  const res = spawnSync(executable, ["update", "-y"], {
    stdio: "inherit",
    windowsHide: true,
  });
  if (res.error || res.status !== 0) {
    return null;
  }
  const verified = probeBinary(executable);
  if (!verified || isVersionOutdated(verified.semver, expectedVersion)) {
    return null;
  }
  return verified;
}

function runPlatformInstaller() {
  if (isWin) {
    const script = join(pkgRoot, "install.ps1");
    if (!existsSync(script)) {
      console.error(`error: bundled installer missing at ${script}`);
      process.exit(1);
    }
    // Prefer PowerShell 7 when installed; Windows PowerShell 5.1 remains the fallback.
    for (const shell of ["pwsh", "powershell.exe"]) {
      const res = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script], {
        stdio: "inherit",
      });
      if (res.error && "code" in res.error && res.error.code === "ENOENT") {
        continue;
      }
      if (res.status !== 0) {
        process.exit(res.status ?? 1);
      }
      return;
    }
    console.error("error: neither pwsh nor powershell.exe was found on PATH");
    process.exit(1);
  }

  const script = join(pkgRoot, "install.sh");
  if (!existsSync(script)) {
    console.error(`error: bundled installer missing at ${script}`);
    process.exit(1);
  }
  const res = spawnSync("sh", [script], { stdio: "inherit" });
  if (res.error) {
    console.error(`error: failed to launch sh: ${res.error.message}`);
    process.exit(1);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

const { checkOnly, forceInstall, minVersionOverride } = parseCliArgs(argv);
const expectedVersion = readExpectedVersion(minVersionOverride);
const existing = findInstalledBsk();
const existingOutdated = existing !== null && isVersionOutdated(existing.semver, expectedVersion);

if (checkOnly) {
  if (!existing) {
    console.error("bsk CLI is not installed");
    process.exit(1);
  }
  if (existingOutdated) {
    console.error(
      `bsk CLI is outdated: ${existing.path} (${existing.version}; plugin expects >= ${expectedVersion})`,
    );
    process.exit(1);
  }
  console.log(`${existing.path} (${existing.version})`);
  process.exit(0);
}

const agentGuidePath = join(pkgRoot, "AGENT_INSTALL.md");

if (existing && !forceInstall && !existingOutdated) {
  console.log(`==> bsk is already installed at ${existing.path} (${existing.version})`);
  console.log(
    `==> Next: run 'bsk doctor' and follow ${agentGuidePath} (Steps 3-5) to verify browser connection.`,
  );
  process.exit(0);
}

if (existing && !forceInstall && existingOutdated) {
  console.log(
    `==> bsk at ${existing.path} is outdated (${existing.semver} < ${expectedVersion}); upgrading...`,
  );
  // Prefer `bsk update -y` in place first: it updates custom install paths
  // without PATH shadowing and uses NTFS rename-aside replacement on Windows
  // even while DSH Desktop's foreground daemon holds bsk.exe open.
  const selfUpdated = trySelfUpdate(existing.path, expectedVersion);
  if (selfUpdated) {
    console.log(`==> Verified ${selfUpdated.path} (${selfUpdated.version})`);
    console.log(
      "==> Next: if a host-managed daemon is running (e.g. DSH on Windows), restart the host so the upgraded binary takes effect; " +
        `otherwise run 'bsk doctor' and follow ${agentGuidePath} (Steps 3-5) to verify browser connection.`,
    );
    process.exit(0);
  }
  if (!process.env.BSK_VERSION?.trim()) {
    console.log(
      `==> 'bsk update -y' did not upgrade ${existing.path} to >= ${expectedVersion}; falling back to bundled installer...`,
    );
  }
}

runPlatformInstaller();

const installed = findInstalledBsk();
if (!installed) {
  console.error("error: installer finished, but bsk executable could not be verified");
  process.exit(1);
}

const pinnedVersion = process.env.BSK_VERSION?.trim().replace(/^v/i, "") || null;
const satisfiesPinned =
  pinnedVersion !== null &&
  installed.semver !== null &&
  compareSemver(installed.semver, pinnedVersion) === 0;

if (!satisfiesPinned && isVersionOutdated(installed.semver, expectedVersion)) {
  const installCandidate = join(resolveInstallDir(), exeName);
  const candidateProbed =
    !samePath(installed.path, installCandidate) && existsSync(installCandidate)
      ? probeBinary(installCandidate)
      : null;
  if (candidateProbed && !isVersionOutdated(candidateProbed.semver, expectedVersion)) {
    console.error(
      `error: ${installed.path} (${installed.version}) earlier on PATH shadows the newly installed ` +
        `${candidateProbed.path} (${candidateProbed.version}). Remove or update ${installed.path}, ` +
        `or place ${resolveInstallDir()} earlier in PATH.`,
    );
  } else {
    console.error(
      `error: active bsk at ${installed.path} (${installed.version}) is still older than plugin version ${expectedVersion}.`,
    );
  }
  process.exit(1);
}

console.log(`==> Verified ${installed.path} (${installed.version})`);
console.log(
  `==> Next: run 'bsk doctor' and follow ${agentGuidePath} (Steps 3-5) to verify browser connection.`,
);
