# BrowserSkill on Firefox (v0.5.0)

BrowserSkill supports **Firefox 153+** (including Firefox ESR 153, Release, Developer Edition, and Nightly) on macOS, Windows, and Linux.

## Two Operating Modes

### 1. Standard Extension Mode (Default)

Install the BrowserSkill Firefox extension and pair with your local `bsk` daemon—**no restart or browser flags required**.

- **Zero static injection into user tabs**: BrowserSkill never declares static `content_scripts` in the Firefox manifest. Scripts and hooks are injected on demand only into BrowserSkill-controlled tabs (Agent Window tabs and actively borrowed tabs).
- **AMO Compliant**: Zero `eval` / remote code execution inside the extension; all internal page probes are precompiled at build time into a static function registry.
- **Capabilities**: Sessions, windows, tabs, navigation, waits, `observe`/`snapshot` (VOM), `read`, `extract`, `get-html`, screenshots (`tabs.captureTab`, including background tabs and full-page captures), network capture (`webRequest` + `filterResponseData`), file upload (`input.files`), recording, and `request-help`.
- **Input fidelity**: Interactions (`click`, `hover`, `press`, `drag`, `wheel`, `fill`) dispatch synthetic DOM events and return `"input_fidelity": "synthetic"` so agents know whether `--trusted` is needed.

### 2. Enhanced Mode (User-Confirmed Restart with WebDriver BiDi)

Capabilities that WebExtensions cannot perform natively require WebDriver BiDi:

| Capability | Trigger | Fallback if declined |
|---|---|---|
| Trusted browser-level input (`isTrusted=true`, CSS `:hover`, native shortcuts) | `--trusted` on `click`/`hover`/`press`/`drag`/`wheel`/`fill` | Returns `user_aborted` |
| Arbitrary JS evaluation (`bsk evaluate`) | `tool.evaluate` (runs in daemon via BiDi `script.evaluate`, per AMO Policy 4.2) | Returns `user_aborted` |
| Device / viewport / DPR / UA / locale emulation | `bsk emulate` | Returns `user_aborted` |
| Native screencast video recording | `bsk video start` (Firefox >= 154; ESR 153 uses screenshot polling directly) | Degrades to `tabs.captureTab` polling (`degraded: true`) |
| Native dialogs including `beforeunload` | Active automatically in Enhanced Mode | Pure-extension hook (cannot intercept `beforeunload` or `<head>` synchronous dialogs) |
| Browser-level console entries | `bsk console --include-browser` | Returns page-level logs (`degraded: true`) |
| Native file chooser interception | `bsk upload` when page opens native chooser | Returns `user_aborted` |

#### CLI Commands

```bash
# Request user confirmation to restart Firefox into Enhanced Mode and wait until ready
bsk browser enhance --wait

# Inspect current Firefox enhanced-mode state and BiDi port
bsk browser status

# Restart Firefox back to normal mode (navigator.webdriver=false)
bsk browser restore-normal

# Dispatch trusted input in Enhanced Mode
bsk click @e1 --trusted
```

## Privacy, Security & Risks

- **Explicit Consent Every Time**: BrowserSkill never silently restarts Firefox and does not offer an "always allow" toggle.
- **`navigator.webdriver = true`**: Websites can detect automation while Firefox runs in Enhanced Mode. BrowserSkill prompts to restore normal mode when the last active session ends.
- **Preserving Firefox Security Preferences**: BrowserSkill sets `remote.prefs.recommended = false` in a managed `user.js` marker block so RemoteAgent does not disable Safe Browsing, popup blocking, or extension updates. Any pre-existing `user.js` is backed up before appending and restored on rollback or `restore-normal`.
- **Clear-on-Shutdown Warnings**: Before restarting, `bsk` inspects `prefs.js` / `user.js`. Permanent Private Browsing (`browser.privatebrowsing.autostart = true`) is rejected with `enhance_unsupported`. Cookie/session clear-on-shutdown rules and open Private Browsing windows are surfaced prominently in the confirmation window.
- **Exclusive BiDi Session**: `bsk` daemon immediately claims Firefox's single WebDriver BiDi session over a persistent connection and sends `session.end` on every clean shutdown.

## Known Limitations

- **Early `<head>` Dialogs & Logs (Standard Mode)**: Because hooks are injected only into controlled tabs at `webNavigation.onCommitted` (~2–11 ms after commit), synchronous `alert`/`confirm`/`prompt` or console logs executed inside `<head>` before `<body>` starts can be missed. Console output includes `capture_started_at`; use Enhanced Mode when full early-page dialog/console coverage is required.
- **Touch Emulation & Background Focus Emulation**: Unsupported on Firefox in both standard and enhanced modes (`touch_unsupported`).
- **Privileged `about:` Pages**: WebDriver BiDi cannot evaluate scripts in privileged `about:` pages (other than `about:blank`).
- **Sandboxed Packages**: Snap and Flatpak Firefox builds cannot be restarted with RemoteAgent by `bsk` (`enhance_unsupported`). Use the official Mozilla tarball or `.deb`/`.rpm` package on Linux.
- **Download Filename Interception**: Firefox does not support `downloads.onDeterminingFilename`; page-initiated downloads are observed via `downloads.onCreated`.

## Building the Firefox Extension from Source

```bash
# Build production Firefox MV3 bundle (.output / apps/extension/dist/firefox-mv3)
pnpm ext:build:firefox

# Build distributable ZIP for AMO submission
pnpm ext:zip:firefox

# Verify precompiled function registry (zero eval gate)
pnpm firefox:registry:check
```
