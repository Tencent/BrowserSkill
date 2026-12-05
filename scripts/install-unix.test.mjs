import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const source = readFileSync(new URL("../install.sh", import.meta.url), "utf8");
const version = "9.8.7";
const baseArchive = `bsk-v${version}-x86_64-unknown-linux-musl`;
const v3Flags = "cx16 lahf_lm popcnt pni ssse3 sse4_1 sse4_2 avx avx2 bmi1 bmi2 f16c fma movbe xsave abm";

test("Linux x64 installer chooses and verifies the compatible archive", async (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "bsk-install-unix-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const installDir = join(fixture, "bin");
  mkdirSync(installDir);
  const installer = join(fixture, "install.sh");
  const cpuinfo = join(fixture, "cpuinfo");
  writeFileSync(installer, source.replace("/proc/cpuinfo", '"$FIXTURE/cpuinfo"'));
  writeFileSync(join(installDir, "uname"), '#!/bin/sh\ncase "$1" in -s) echo Linux ;; -m) echo x86_64 ;; esac\n', { mode: 0o755 });
  writeFileSync(join(installDir, "curl"), `#!/bin/sh
case "$2" in
  */version.json) cat "$FIXTURE/version.json" ;;
  */*.tar.gz) cp "$FIXTURE/$(basename "$2")" "$4" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });

  const assets = {};
  for (const [key, suffix] of [["linux-x64", ""], ["linux-x64-v3", "-v3"]]) {
    const archive = `${baseArchive}${suffix}.tar.gz`;
    writeFileSync(join(fixture, "bsk"), `#!/bin/sh\necho ${key}\n`, { mode: 0o755 });
    execFileSync("tar", ["-czf", join(fixture, archive), "-C", fixture, "bsk"]);
    const sha256 = createHash("sha256").update(readFileSync(join(fixture, archive))).digest("hex");
    assets[key] = { url: `https://example.test/${archive}`, sha256 };
  }

  function install(flags, manifestAssets) {
    writeFileSync(cpuinfo, flags);
    writeFileSync(join(fixture, "version.json"), JSON.stringify({ version, assets: manifestAssets }, null, 2));
    return execFileSync("sh", [installer], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        BSK_VERSION: version,
        BSK_INSTALL_DIR: installDir,
        FIXTURE: fixture,
        PATH: `${installDir}:${process.env.PATH}`,
      },
    }).trim();
  }

  assert.equal(install(`flags : ${v3Flags}\n`, assets), "linux-x64-v3");
  assert.equal(install(`flags : ${v3Flags.replace(" bmi2", "")}\n`, assets), "linux-x64");
  assert.equal(install(`flags : ${v3Flags}\nflags : sse2\n`, assets), "linux-x64");
  assert.equal(install("", assets), "linux-x64");
  assert.equal(install(`flags : ${v3Flags}\n`, { "linux-x64": assets["linux-x64"] }), "linux-x64");
  assert.throws(() => install(`flags : ${v3Flags}\n`, {
    ...assets, "linux-x64-v3": { ...assets["linux-x64-v3"], sha256: "0".repeat(64) },
  }), /checksum mismatch/);
  rmSync(join(fixture, `${baseArchive}-v3.tar.gz`));
  assert.equal(install(`flags : ${v3Flags}\n`, assets), "linux-x64");
});
