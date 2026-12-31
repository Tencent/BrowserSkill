/**
 * Semver and protocol compatibility helpers shared across DSH plugin startup,
 * skill rendering, and foreground daemon supervision.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBskExecutable } from "./env.mjs";

const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));
const VERSION_PROBE_TIMEOUT_MS = 2_000;

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const BSK_VERSION_LINE_RE =
  /^\s*bsk\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?:\s|$)/i;
const PROTOCOL_RE = /^(\d+)(?:\.(\d+))?(?:\.\d+)?$/;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export interface BskCliProbe {
  raw: string;
  version: string | null;
}

export type BskInstallationStatus =
  | {
      status: "missing";
      executable: null;
      installedVersion: null;
      expectedVersion: string | null;
    }
  | {
      status: "outdated";
      executable: string;
      installedVersion: string;
      expectedVersion: string;
    }
  | {
      status: "ready";
      executable: string;
      installedVersion: string | null;
      expectedVersion: string | null;
    };

export function parseSemver(raw: string): ParsedSemver | null {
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
  const prerelease = match[4] ? match[4].split(".") : [];
  return { major, minor, patch, prerelease };
}

/** Standard SemVer 2.0.0 ordering; returns `null` if either string is unparseable. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;

  for (const [left, right] of [
    [pa.major, pb.major],
    [pa.minor, pb.minor],
    [pa.patch, pb.patch],
  ] as const) {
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
    const ai = aPre[i]!;
    const bi = bPre[i]!;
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

/**
 * Extract the semver from `bsk --version` output (e.g. `"bsk 0.6.0"`).
 * Non-`bsk` executables (such as `node.exe` in Windows test harnesses or custom
 * user wrappers) return `null` so callers degrade gracefully instead of raising
 * false version-mismatch errors.
 */
export function parseBskVersionOutput(output: string): string | null {
  const match = BSK_VERSION_LINE_RE.exec(output);
  if (!match?.[1]) return null;
  return parseSemver(match[1]) ? match[1] : null;
}

export function isVersionOutdated(
  installed: string | null | undefined,
  expected: string | null | undefined,
): boolean {
  if (!installed || !expected) return false;
  return compareSemver(installed, expected) === -1;
}

function parseProtocolParts(raw: string): { major: number; minor: number } | null {
  const match = PROTOCOL_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = match[2] !== undefined ? Number(match[2]) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return null;
  return { major, minor };
}

/**
 * Mirror the daemon's protocol compatibility gate (`evaluate_handshake_compat`):
 * major versions must match and the peer protocol must satisfy the minimum
 * compatible floor. Returns `true` when any version string is absent or
 * unparseable so custom dev builds do not emit false alarms.
 */
export function isProtocolCompatible(
  actualProtocol: string | null | undefined,
  expectedProtocol: string | null | undefined,
  minCompatibleProtocol: string | null | undefined,
): boolean {
  if (!actualProtocol || !expectedProtocol) return true;
  const actual = parseProtocolParts(actualProtocol);
  const expected = parseProtocolParts(expectedProtocol);
  if (!actual || !expected) return true;
  if (actual.major !== expected.major) return false;
  if (minCompatibleProtocol) {
    const floor = parseProtocolParts(minCompatibleProtocol);
    if (
      floor &&
      (actual.major < floor.major || (actual.major === floor.major && actual.minor < floor.minor))
    ) {
      return false;
    }
  }
  return true;
}

/** Read the expected `bsk` semver from this plugin's `package.json`. */
export function readExpectedBskVersion(pkgRoot: string = PACKAGE_ROOT): string | null {
  try {
    const manifest = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as {
      version?: unknown;
    };
    if (typeof manifest.version === "string" && parseSemver(manifest.version)) {
      return manifest.version;
    }
  } catch {
    // Degrade silently if package.json cannot be read.
  }
  return null;
}

/** Expected `bsk` CLI version coupled with this DSH plugin release. */
export const EXPECTED_BSK_VERSION: string | null = readExpectedBskVersion();

export function probeBskCliVersion(
  executable: string,
  env: NodeJS.ProcessEnv = process.env,
): BskCliProbe | null {
  const res = spawnSync(executable, ["--version"], {
    encoding: "utf8",
    timeout: VERSION_PROBE_TIMEOUT_MS,
    windowsHide: true,
    env,
  });
  if (res.error || res.status !== 0) return null;
  const raw = (res.stdout || res.stderr || "").trim();
  return {
    raw,
    version: parseBskVersionOutput(raw),
  };
}

/**
 * Locate the `bsk` CLI and classify whether it is missing, older than the
 * version expected by this plugin, or ready to use.
 */
export function inspectBskInstallation(
  bskPath?: string,
  expectedVersion: string | null = EXPECTED_BSK_VERSION,
): BskInstallationStatus {
  const executable = resolveBskExecutable(bskPath);
  if (executable === null) {
    return {
      status: "missing",
      executable: null,
      installedVersion: null,
      expectedVersion,
    };
  }
  const probe = probeBskCliVersion(executable);
  const installedVersion = probe?.version ?? null;
  if (
    installedVersion !== null &&
    expectedVersion !== null &&
    isVersionOutdated(installedVersion, expectedVersion)
  ) {
    return {
      status: "outdated",
      executable,
      installedVersion,
      expectedVersion,
    };
  }
  return {
    status: "ready",
    executable,
    installedVersion,
    expectedVersion,
  };
}
