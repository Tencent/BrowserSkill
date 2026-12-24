import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "wxt";
import { DEFAULT_DAEMON_WS_URL } from "./src/transport/generated/methods";

// Resolve the extension's own version once at config-evaluation time
// so every entrypoint sees the same string. Reading package.json this
// way avoids the "JSON-import the entire manifest into the bundle"
// trap (review M3 fix to round-1) — only the `version` field reaches
// the production bundle via Vite's `define`.
const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(resolve(here, "package.json"), "utf8")) as { version: string };
const EXTENSION_VERSION = pkg.version;
const ENV_EXTENSION_BUILD = process.env.BSK_EXT_BUILD?.trim();
let EXTENSION_BUILD = ENV_EXTENSION_BUILD || "unknown";
if (!ENV_EXTENSION_BUILD) {
  try {
    EXTENSION_BUILD = execFileSync("git", ["describe", "--always", "--dirty"], {
      cwd: here,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    /* Source archives need not contain Git metadata. */
  }
}
const LOGO_PATH = resolve(here, "assets/logo.png");

const resolvePackageSource = (pkg: string) => resolve(here, `../../packages/${pkg}/src/index.ts`);

// browser-skill extension: MV3, talks to local bsk daemon over WebSocket.
export default defineConfig({
  srcDir: "src",
  outDir: "dist",
  modules: ["@wxt-dev/module-react"],
  hooks: {
    "build:manifestGenerated": (wxt, manifest) => {
      if (wxt.config.browser === "firefox") {
        // D10 (Plan B): Never inject static content scripts into user tabs on Firefox;
        // controlled tabs receive scripts on demand via scripting.executeScript.
        delete manifest.content_scripts;
      } else if (manifest.content_scripts?.length === 0) {
        delete manifest.content_scripts;
      }
      if (manifest.host_permissions?.includes("<all_urls>")) {
        manifest.host_permissions = ["<all_urls>"];
      }
    },
  },
  manifest: ({ browser }) => {
    const common = {
      name: "BrowserSkill",
      description:
        "Let AI agents use your logged-in browser in a separate Agent Window—without interrupting your work. Powered by the bsk CLI.",
      host_permissions: ["<all_urls>"],
      icons: {
        16: "icon/logo.png",
        32: "icon/logo.png",
        48: "icon/logo.png",
        64: "icon/logo.png",
        96: "icon/logo.png",
        128: "icon/logo.png",
      },
      action: {
        default_title: "BrowserSkill",
        default_icon: {
          16: "icon/logo.png",
          32: "icon/logo.png",
          48: "icon/logo.png",
          64: "icon/logo.png",
          128: "icon/logo.png",
        },
      },
    };
    if (browser === "firefox") {
      return {
        ...common,
        permissions: [
          "alarms",
          "activeTab",
          "downloads",
          "idle",
          "notifications",
          "scripting",
          "sessions",
          "tabs",
          "tabGroups",
          "storage",
          "webNavigation",
          "webRequest",
          "webRequestBlocking",
          "webRequestFilterResponse",
        ],
        // Explicit CSP without upgrade-insecure-requests so ws://127.0.0.1:52800 connects on Firefox MV3.
        content_security_policy: {
          extension_pages: "script-src 'self'",
        },
        browser_specific_settings: {
          gecko: {
            id: "wxg_prc_cpg@tencent.com",
            strict_min_version: "153.0",
            data_collection_permissions: {
              required: ["websiteContent", "websiteActivity", "browsingActivity"],
            },
          },
        } as Record<string, unknown>,
      };
    }
    return {
      ...common,
      // Flat debugger sessions are required to address out-of-process iframes.
      minimum_chrome_version: "125",
      permissions: [
        "alarms",
        "activeTab",
        "debugger",
        "downloads",
        "idle",
        "notifications",
        "offscreen",
        "scripting",
        "tabs",
        "tabGroups",
        "storage",
        "webNavigation",
        "windows",
      ],
      // Requested from the popup: it keeps the whole browser running without windows.
      optional_permissions: ["background"],
    };
  },
  vite: (env) => ({
    plugins: [
      tailwindcss(),
      {
        name: "browser-skill-intern-logo-icon",
        generateBundle() {
          this.emitFile({
            type: "asset",
            fileName: "icon/logo.png",
            source: readFileSync(LOGO_PATH),
          });
        },
      },
      ...(env.mode === "production"
        ? [
            {
              name: "browser-skill-strip-output-validators",
              enforce: "pre" as const,
              load(id: string) {
                if (
                  id.replaceAll("\\", "/").endsWith("/src/transport/generated/output-validators.js")
                ) {
                  return "export {};";
                }
                return null;
              },
            },
          ]
        : []),
    ],
    define: {
      __BSK_EXT_BUILD__: JSON.stringify(EXTENSION_BUILD),
      __BSK_EXT_VERSION__: JSON.stringify(EXTENSION_VERSION),
      __BSK_DAEMON_WS_URL__: JSON.stringify(process.env.BSK_DAEMON_WS_URL ?? DEFAULT_DAEMON_WS_URL),
      __BSK_TARGET_BROWSER__: JSON.stringify(env.browser ?? "chrome"),
    },
    resolve: {
      alias: {
        "@browser-skill/i18n/react": resolve(here, "../../packages/i18n/src/react.tsx"),
        "@browser-skill/i18n": resolvePackageSource("i18n"),
      },
    },
  }),
});
