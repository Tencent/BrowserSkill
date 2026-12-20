import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import { createScope, scopeTarget } from "@deepseek-ai/dsh-scope";
import { renderSkillContent, SkillRegistry } from "@deepseek-ai/dsh-skill";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CANONICAL_SKILL_MAX_ENTRY_BYTES,
  validateSkillDirectory,
} from "../../../scripts/lib/validate-skill.mjs";
import * as BrowserSkillPlugin from "../src/index.mjs";
import { compareSemver, isProtocolCompatible, parseBskVersionOutput } from "../src/version.mjs";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = join(pkgRoot, "..", "..");
const pkgVersion = (
  JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as { version: string }
).version;
const isWin = process.platform === "win32";
const exeName = isWin ? "bsk.exe" : "bsk";

function findPathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
}

function writeExecutableBsk(dir: string, versionOutput = `bsk ${pkgVersion}`): string {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, exeName);
  if (isWin) {
    // Copy node.exe or cmd.exe? On Windows, a tiny .cmd wrapper wouldn't match `bsk.exe`,
    // so compile-free tests on Windows can copy process.execPath only if needed; here on
    // POSIX a shell script with +x is a real executable, and on Windows a minimal PE or cmd check.
    // Wait: on Windows `spawnSync("bsk.exe", ["--version"])` needs a valid PE executable!
    // Copying `where.exe` / `hostname.exe` exits 0 or we can copy `process.execPath`?
    // `node.exe --version` prints `v22.x.x` and exits 0!
    writeFileSync(target, readFileSync(process.execPath));
  } else {
    writeFileSync(target, `#!/bin/sh\necho "${versionOutput}"\n`, { mode: 0o755 });
    chmodSync(target, 0o755);
  }
  return target;
}

function pathWithoutBsk(basePath: string): string {
  return basePath
    .split(delimiter)
    .filter((dir) => {
      if (!dir.trim()) return false;
      try {
        readFileSync(join(dir, exeName));
        return false;
      } catch {
        return true;
      }
    })
    .join(delimiter);
}

describe("@wxg-prc-cpg/browser-skill-dsh-plugin end-to-end integration", () => {
  const pathKey = findPathKey(process.env);
  const savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    BSK_INSTALL_DIR: process.env.BSK_INSTALL_DIR,
    PATH: process.env[pathKey],
  };
  const tempDirs: string[] = [];

  function makeTempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), "bsk-dsh-e2e-"));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    if (savedEnv.HOME === undefined) delete process.env.HOME;
    else process.env.HOME = savedEnv.HOME;
    if (savedEnv.USERPROFILE === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedEnv.USERPROFILE;
    if (savedEnv.BSK_INSTALL_DIR === undefined) delete process.env.BSK_INSTALL_DIR;
    else process.env.BSK_INSTALL_DIR = savedEnv.BSK_INSTALL_DIR;
    process.env[pathKey] = savedEnv.PATH ?? "";

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("preserves package identity and keeps peerDependencies free of DSH host rc locks", () => {
    const manifest = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as {
      name: string;
      peerDependencies: Record<string, string>;
      dsh: { bundle: { patch: string } };
    };
    const patch = readFileSync(join(pkgRoot, manifest.dsh.bundle.patch), "utf8");

    expect(BrowserSkillPlugin.name).toBe("@wxg-prc-cpg/browser-skill-dsh-plugin");
    expect(manifest.name).toBe(BrowserSkillPlugin.name);
    expect(patch).toContain(`name: "${BrowserSkillPlugin.name}"`);

    const hostLockedPeers = Object.keys(manifest.peerDependencies).filter(
      (dep) => dep === "@deepseek-ai/dsh" || dep.startsWith("@deepseek-ai/dsh-"),
    );
    expect(hostLockedPeers).toEqual([]);
  });

  it("guides on-demand bsk installation when missing, heals PATH, and switches to lean canonical skill once installed", async () => {
    const home = makeTempHome();
    const installDir = join(home, ".local", "bin");
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.BSK_INSTALL_DIR = installDir;
    process.env[pathKey] = pathWithoutBsk(savedEnv.PATH ?? "");

    const canonical = validateSkillDirectory(join(repoRoot, "crates", "bsk-cli", "skill"), {
      maxEntryBytes: CANONICAL_SKILL_MAX_ENTRY_BYTES,
    });

    // Mount our plugin BEFORE SkillRegistry to verify Cordis `ctx.inject(["skills"])`
    // works regardless of plugin load order in cordis.patch.yml.
    const root = new Context();
    const pluginFiber = root.plugin(BrowserSkillPlugin, { manageDaemon: false });
    const skillFiber = root.plugin(SkillRegistry);
    await pluginFiber;
    await skillFiber;

    // 1. Default ~/.local/bin was appended to host PATH automatically.
    expect((process.env[pathKey] ?? "").split(delimiter)).toContain(installDir);

    // 2. Bundled installer --check reports missing bsk before installation.
    const installerScript = join(pkgRoot, "bin", "install-bsk.mjs");
    const checkBefore = spawnSync(process.execPath, [installerScript, "--check"], {
      encoding: "utf8",
      env: process.env,
    });
    expect(checkBefore.status).toBe(1);

    // 3. Stale ~/.agents/skills/browser-skill in preset layer must NOT shadow the plugin,
    // and Conversation 1 receives the on-demand setup guidance because bsk is missing.
    const presetKey = { preset: "standard" };
    const presetScope = createScope(skillFiber.ctx, presetKey);
    presetScope.ctx.skills.register({
      name: "browser-skill",
      description: "Stale external skill",
      content: "Outdated instructions",
      source: "user-agents",
    });

    const agent1Key = { agent: "conv-1" };
    const agent1Scope = createScope(skillFiber.ctx, agent1Key, { parent: presetKey });
    const agent1 = { id: "conv-1", ctx: agent1Scope.ctx };
    await root.serial(scopeTarget(agent1, agent1Key), "agent/created", {
      agent: agent1,
      source: "startup",
    });

    const conv1Skill = await skillFiber.ctx.skills.get("browser-skill", { scope: agent1Key });
    expect(conv1Skill).toBeDefined();
    expect(conv1Skill?.source).toBe("bundled");
    expect(conv1Skill?.description).toBe(canonical.description);
    expect(conv1Skill?.content).toContain("## First-time setup (`bsk` CLI not detected)");
    expect(conv1Skill?.content).toContain(JSON.stringify(installerScript));
    expect(conv1Skill?.content).toContain(join(pkgRoot, "AGENT_INSTALL.md"));
    expect(conv1Skill?.content.endsWith(canonical.content)).toBe(true);

    const rendered1 = renderSkillContent(conv1Skill!);
    expect(rendered1).toContain("Base directory for this skill:");
    expect(realpathSync(conv1Skill!.resourceBase!.path)).toBe(realpathSync(join(pkgRoot, "skill")));

    // 4. After on-demand installation places `bsk` into ~/.local/bin:
    //    - `install-bsk.mjs` is idempotent and verifies the binary;
    //    - `bsk --version` resolves directly through the healed DSH host PATH;
    //    - Conversation 2 automatically receives the lean canonical SKILL.md without setup overhead.
    writeExecutableBsk(installDir, `bsk ${pkgVersion}`);

    const runIdempotentInstall = spawnSync(process.execPath, [installerScript], {
      encoding: "utf8",
      env: process.env,
    });
    expect(runIdempotentInstall.status).toBe(0);
    expect(runIdempotentInstall.stdout).toContain("already installed");
    expect(runIdempotentInstall.stdout).toContain("bsk doctor");

    const directBsk = spawnSync(exeName, ["--version"], {
      encoding: "utf8",
      env: process.env,
    });
    expect(directBsk.status).toBe(0);

    const agent2Key = { agent: "conv-2" };
    const agent2Scope = createScope(skillFiber.ctx, agent2Key, { parent: presetKey });
    const agent2 = { id: "conv-2", ctx: agent2Scope.ctx };
    await root.serial(scopeTarget(agent2, agent2Key), "agent/created", {
      agent: agent2,
      source: "startup",
    });

    const conv2Skill = await skillFiber.ctx.skills.get("browser-skill", { scope: agent2Key });
    expect(conv2Skill?.content).toBe(canonical.content);
    expect(conv2Skill?.content).not.toContain("First-time setup");

    await agent2Scope.dispose();
    await agent1Scope.dispose();
    await presetScope.dispose();
    await pluginFiber.dispose();
    await skillFiber.dispose();
  });

  it("prepends configured bskPath directory to PATH and unwinds it on plugin dispose", async () => {
    const home = makeTempHome();
    const customDir = join(home, "custom-bsk");
    const customBin = writeExecutableBsk(customDir, `bsk ${pkgVersion}`);

    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.BSK_INSTALL_DIR = join(home, ".local", "bin");
    process.env[pathKey] = pathWithoutBsk(savedEnv.PATH ?? "");

    const root = new Context();
    const skillFiber = root.plugin(SkillRegistry);
    const pluginFiber = root.plugin(BrowserSkillPlugin, {
      bskPath: `~/custom-bsk/${exeName}`,
      // This case exercises PATH handling only; daemon supervision is covered
      // by daemon.test.ts and would spawn the fake executable here.
      manageDaemon: false,
    });
    await skillFiber;
    await pluginFiber;

    expect((process.env[pathKey] ?? "").split(delimiter)[0]).toBe(customDir);
    expect(BrowserSkillPlugin.resolveBskExecutable(`~/custom-bsk/${exeName}`)).toBe(customBin);

    const globalSkill = await skillFiber.ctx.skills.get("browser-skill");
    expect(globalSkill?.source).toBe("bundled");
    expect(globalSkill?.content).not.toContain("First-time setup");

    await pluginFiber.dispose();
    expect((process.env[pathKey] ?? "").split(delimiter)).not.toContain(customDir);
    await skillFiber.dispose();
  });

  it("restores a pre-existing custom bsk directory to its original PATH position on plugin dispose", async () => {
    const home = makeTempHome();
    const customDir = join(home, "custom-bsk");
    writeExecutableBsk(customDir, `bsk ${pkgVersion}`);

    process.env.HOME = home;
    process.env.USERPROFILE = home;
    // Keep the default install dir already in PATH so the "heal PATH" append
    // does not change PATH; only the custom-dir prepend/restore is under test.
    const installDir = join(home, ".local", "bin");
    process.env.BSK_INSTALL_DIR = installDir;
    const originalPath = ["/usr/bin", customDir, installDir, "/usr/local/bin"].join(delimiter);
    process.env[pathKey] = originalPath;

    const root = new Context();
    const skillFiber = root.plugin(SkillRegistry);
    const pluginFiber = root.plugin(BrowserSkillPlugin, {
      bskPath: `~/custom-bsk/${exeName}`,
      manageDaemon: false,
    });
    await skillFiber;
    await pluginFiber;

    expect((process.env[pathKey] ?? "").split(delimiter)[0]).toBe(customDir);

    await pluginFiber.dispose();
    expect(process.env[pathKey]).toBe(originalPath);
    await skillFiber.dispose();
  });

  it("executes bundled platform installer via bin/install-bsk.mjs when bsk is absent and verifies installed binary", () => {
    const home = makeTempHome();
    const installDir = join(home, ".local", "bin");
    const isolatedPkg = makeTempHome();
    mkdirSync(join(isolatedPkg, "bin"), { recursive: true });
    writeFileSync(
      join(isolatedPkg, "bin", "install-bsk.mjs"),
      readFileSync(join(pkgRoot, "bin", "install-bsk.mjs")),
    );
    writeFileSync(join(isolatedPkg, "AGENT_INSTALL.md"), "# Guide\n");

    if (isWin) {
      writeFileSync(
        join(isolatedPkg, "install.ps1"),
        `$dir = $env:BSK_INSTALL_DIR\nNew-Item -ItemType Directory -Force -Path $dir | Out-Null\nCopy-Item -LiteralPath "${process.execPath.replace(/"/g, '""')}" -Destination (Join-Path $dir "bsk.exe")\n`,
      );
    } else {
      writeFileSync(
        join(isolatedPkg, "install.sh"),
        `#!/bin/sh\nset -eu\nmkdir -p "$BSK_INSTALL_DIR"\nprintf '#!/bin/sh\\necho "bsk ${pkgVersion}"\\n' > "$BSK_INSTALL_DIR/bsk"\nchmod 0755 "$BSK_INSTALL_DIR/bsk"\n`,
        { mode: 0o755 },
      );
    }

    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.BSK_INSTALL_DIR = installDir;
    process.env[pathKey] = pathWithoutBsk(savedEnv.PATH ?? "");

    const runInstall = spawnSync(process.execPath, [join(isolatedPkg, "bin", "install-bsk.mjs")], {
      cwd: home,
      encoding: "utf8",
      env: process.env,
    });
    expect(runInstall.status).toBe(0);
    expect(runInstall.stdout).toContain("Verified");
    expect(runInstall.stdout).toContain(join(installDir, exeName));
    expect(runInstall.stdout).toContain("AGENT_INSTALL.md");
  });

  it.skipIf(isWin)(
    "warns on plugin load and prepends upgrade guidance when installed bsk CLI is older than the plugin, then switches back to lean skill after upgrade",
    async () => {
      const home = makeTempHome();
      const installDir = join(home, ".local", "bin");
      writeExecutableBsk(installDir, "bsk 0.4.2");

      process.env.HOME = home;
      process.env.USERPROFILE = home;
      process.env.BSK_INSTALL_DIR = installDir;
      process.env[pathKey] = pathWithoutBsk(savedEnv.PATH ?? "");

      const canonical = validateSkillDirectory(join(repoRoot, "crates", "bsk-cli", "skill"), {
        maxEntryBytes: CANONICAL_SKILL_MAX_ENTRY_BYTES,
      });

      const root = new Context();
      const warnings: string[] = [];
      const warnSpy = vi.spyOn(root.logger, "warn").mockImplementation((...args: unknown[]) => {
        warnings.push(args.map(String).join(" "));
      });

      const skillFiber = root.plugin(SkillRegistry);
      const pluginFiber = root.plugin(BrowserSkillPlugin, { manageDaemon: false });
      await skillFiber;
      await pluginFiber;

      try {
        expect(
          warnings.some(
            (msg) =>
              msg.includes("0.4.2") && msg.includes(pkgVersion) && msg.includes("bsk update -y"),
          ),
        ).toBe(true);

        const installerScript = join(pkgRoot, "bin", "install-bsk.mjs");
        const checkOutdated = spawnSync(process.execPath, [installerScript, "--check"], {
          encoding: "utf8",
          env: process.env,
        });
        expect(checkOutdated.status).toBe(1);
        expect(checkOutdated.stderr).toContain("outdated");
        expect(checkOutdated.stderr).toContain("0.4.2");
        expect(checkOutdated.stderr).toContain(pkgVersion);

        const agent1Key = { agent: "outdated-conv-1" };
        const agent1Scope = createScope(skillFiber.ctx, agent1Key);
        const agent1 = { id: "outdated-conv-1", ctx: agent1Scope.ctx };
        await root.serial(scopeTarget(agent1, agent1Key), "agent/created", {
          agent: agent1,
          source: "startup",
        });

        const conv1Skill = await skillFiber.ctx.skills.get("browser-skill", { scope: agent1Key });
        expect(conv1Skill?.content).toContain(
          `## Update required (\`bsk\` CLI 0.4.2 is older than plugin ${pkgVersion})`,
        );
        expect(conv1Skill?.content).toContain(JSON.stringify(installerScript));
        expect(conv1Skill?.content).toContain("bsk update -y");
        expect(conv1Skill?.content.endsWith(canonical.content)).toBe(true);

        // Once the CLI is upgraded to the plugin's version, `--check` passes
        // and new conversations automatically return to the zero-overhead skill.
        writeExecutableBsk(installDir, `bsk ${pkgVersion}`);

        const checkUpgraded = spawnSync(process.execPath, [installerScript, "--check"], {
          encoding: "utf8",
          env: process.env,
        });
        expect(checkUpgraded.status).toBe(0);
        expect(checkUpgraded.stdout).toContain(`bsk ${pkgVersion}`);

        const agent2Key = { agent: "upgraded-conv-2" };
        const agent2Scope = createScope(skillFiber.ctx, agent2Key);
        const agent2 = { id: "upgraded-conv-2", ctx: agent2Scope.ctx };
        await root.serial(scopeTarget(agent2, agent2Key), "agent/created", {
          agent: agent2,
          source: "startup",
        });

        const conv2Skill = await skillFiber.ctx.skills.get("browser-skill", { scope: agent2Key });
        expect(conv2Skill?.content).toBe(canonical.content);
        expect(conv2Skill?.content).not.toContain("Update required");

        await agent2Scope.dispose();
        await agent1Scope.dispose();
      } finally {
        warnSpy.mockRestore();
        await pluginFiber.dispose();
        await skillFiber.dispose();
      }
    },
  );

  it.skipIf(isWin)(
    "upgrades an outdated bsk CLI via bin/install-bsk.mjs (in-place self-update first, fallback to bundled installer, and PATH shadowing warning)",
    () => {
      const home = makeTempHome();
      const installDir = join(home, ".local", "bin");
      const isolatedPkg = makeTempHome();
      mkdirSync(join(isolatedPkg, "bin"), { recursive: true });
      writeFileSync(
        join(isolatedPkg, "bin", "install-bsk.mjs"),
        readFileSync(join(pkgRoot, "bin", "install-bsk.mjs")),
      );
      writeFileSync(
        join(isolatedPkg, "package.json"),
        JSON.stringify({ name: "@wxg-prc-cpg/browser-skill-dsh-plugin", version: pkgVersion }),
      );
      writeFileSync(join(isolatedPkg, "AGENT_INSTALL.md"), "# Guide\n");

      // Case A: outdated bsk supports `update -y` in place; bundled install.sh must not even run.
      const selfUpdateDir = join(home, "custom-self-update");
      mkdirSync(selfUpdateDir, { recursive: true });
      const selfUpdatingBsk = join(selfUpdateDir, "bsk");
      writeFileSync(
        selfUpdatingBsk,
        `#!/bin/sh\nif [ "$1" = "update" ] && [ "$2" = "-y" ]; then\n  printf '#!/bin/sh\\necho "bsk ${pkgVersion}"\\n' > "$0"\n  chmod 0755 "$0"\n  echo "updated bsk from 0.4.2 to ${pkgVersion}"\n  exit 0\nfi\necho "bsk 0.4.2"\n`,
        { mode: 0o755 },
      );
      chmodSync(selfUpdatingBsk, 0o755);
      writeFileSync(join(isolatedPkg, "install.sh"), "#!/bin/sh\nexit 99\n", { mode: 0o755 });
      chmodSync(join(isolatedPkg, "install.sh"), 0o755);

      process.env.HOME = home;
      process.env.USERPROFILE = home;
      process.env.BSK_INSTALL_DIR = installDir;
      process.env[pathKey] = [selfUpdateDir, pathWithoutBsk(savedEnv.PATH ?? "")]
        .filter(Boolean)
        .join(delimiter);

      const selfUpdateRun = spawnSync(
        process.execPath,
        [join(isolatedPkg, "bin", "install-bsk.mjs")],
        { cwd: home, encoding: "utf8", env: process.env },
      );
      expect(selfUpdateRun.status).toBe(0);
      expect(selfUpdateRun.stdout).toContain("is outdated (0.4.2 <");
      expect(selfUpdateRun.stdout).toContain(`Verified ${selfUpdatingBsk} (bsk ${pkgVersion})`);

      // Case B: outdated bsk cannot self-update -> falls back to bundled install.sh.
      mkdirSync(installDir, { recursive: true });
      const nonSelfUpdatingBsk = join(installDir, "bsk");
      writeFileSync(
        nonSelfUpdatingBsk,
        '#!/bin/sh\nif [ "$1" = "update" ]; then exit 1; fi\necho "bsk 0.4.2"\n',
        { mode: 0o755 },
      );
      chmodSync(nonSelfUpdatingBsk, 0o755);
      writeFileSync(
        join(isolatedPkg, "install.sh"),
        `#!/bin/sh\nset -eu\nmkdir -p "$BSK_INSTALL_DIR"\nprintf '#!/bin/sh\\necho "bsk ${pkgVersion}"\\n' > "$BSK_INSTALL_DIR/bsk"\nchmod 0755 "$BSK_INSTALL_DIR/bsk"\n`,
        { mode: 0o755 },
      );
      chmodSync(join(isolatedPkg, "install.sh"), 0o755);
      process.env[pathKey] = pathWithoutBsk(savedEnv.PATH ?? "");

      const fallbackRun = spawnSync(
        process.execPath,
        [join(isolatedPkg, "bin", "install-bsk.mjs")],
        { cwd: home, encoding: "utf8", env: process.env },
      );
      expect(fallbackRun.status).toBe(0);
      expect(fallbackRun.stdout).toContain("falling back to bundled installer");
      expect(fallbackRun.stdout).toContain(`Verified ${nonSelfUpdatingBsk} (bsk ${pkgVersion})`);

      // Case C: outdated bsk earlier on PATH shadows newly installed binary in BSK_INSTALL_DIR.
      const shadowDir = join(home, "shadow-bin");
      mkdirSync(shadowDir, { recursive: true });
      const shadowBsk = join(shadowDir, "bsk");
      writeFileSync(
        shadowBsk,
        '#!/bin/sh\nif [ "$1" = "update" ]; then exit 1; fi\necho "bsk 0.4.2"\n',
        { mode: 0o755 },
      );
      chmodSync(shadowBsk, 0o755);
      process.env[pathKey] = [shadowDir, installDir, pathWithoutBsk(savedEnv.PATH ?? "")]
        .filter(Boolean)
        .join(delimiter);

      const shadowRun = spawnSync(process.execPath, [join(isolatedPkg, "bin", "install-bsk.mjs")], {
        cwd: home,
        encoding: "utf8",
        env: process.env,
      });
      expect(shadowRun.status).toBe(1);
      expect(shadowRun.stderr).toContain("shadows the newly installed");
      expect(shadowRun.stderr).toContain(shadowBsk);
      expect(shadowRun.stdout).not.toContain("Verified");
    },
  );

  it("parses bsk semver and protocol compatibility strictly and fails open on non-bsk version strings", () => {
    expect(parseBskVersionOutput("bsk 0.4.2\n")).toBe("0.4.2");
    expect(parseBskVersionOutput("bsk 0.7.0-rc.1")).toBe("0.7.0-rc.1");
    // Windows test harnesses copy node.exe (prints v22.x.x); custom wrappers must not trigger false upgrades.
    expect(parseBskVersionOutput("v22.14.0")).toBeNull();
    expect(parseBskVersionOutput("custom-wrapper")).toBeNull();

    expect(compareSemver("0.4.2", "0.6.0")).toBe(-1);
    expect(compareSemver("0.6.0", "0.7.0")).toBe(-1);
    expect(compareSemver("0.7.0-rc.1", "0.7.0")).toBe(-1);
    expect(compareSemver("0.7.0", "0.7.0")).toBe(0);
    expect(compareSemver("0.8.0", "0.7.0")).toBe(1);

    expect(isProtocolCompatible("1.8", "2.1", "2.0")).toBe(false);
    expect(isProtocolCompatible("2.0", "2.1", "2.0")).toBe(true);
    expect(isProtocolCompatible("2.1", "2.1", "2.0")).toBe(true);
    expect(isProtocolCompatible("3.0", "2.1", "2.0")).toBe(false);
  });
});
