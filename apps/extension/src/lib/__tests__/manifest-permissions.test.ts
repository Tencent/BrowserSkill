// @vitest-environment node
import { describe, expect, it } from "vitest";
import config from "../../../wxt.config";

type Manifest = { permissions?: string[]; optional_permissions?: string[] };

function manifestFor(browser: string): Manifest {
  if (typeof config.manifest !== "function") throw new Error("expected a manifest function");
  return config.manifest({
    browser,
    manifestVersion: 3,
    mode: "production",
    command: "build",
  }) as Manifest;
}

describe("background permission", () => {
  it("is opt-in on Chromium", () => {
    const manifest = manifestFor("chrome");
    expect(manifest.optional_permissions).toEqual(["background"]);
    expect(manifest.permissions).not.toContain("background");
  });

  it("is absent on Firefox, which does not support it", () => {
    const manifest = manifestFor("firefox");
    expect(manifest.permissions).not.toContain("background");
    expect(manifest.optional_permissions).toBeUndefined();
  });
});
