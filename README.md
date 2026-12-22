# BrowserSkill

<p align="center">
  <img src="docs/assets/browserskill-readme-banner.png" alt="BrowserSkill — connect your AI agent to your browser" />
</p>

<p align="center">
  <strong>Your agent. Your browser. One connection.</strong><br />
  Turn the browser you already use into a workspace for your AI agent.
</p>

<p align="center">
  <a href="https://browserskill.weixin.qq.com/"><img src="docs/assets/readme-website-en.svg" alt="Visit the BrowserSkill website" /></a>
  <a href="#quick-start"><img src="docs/assets/readme-start-en.svg" alt="Get started with BrowserSkill" /></a>
</p>

<p align="center">
  <a href="https://trend.ondo.sh/github/r/Tencent--BrowserSkill/en.html"><img src="docs/assets/github-trending.svg" alt="BrowserSkill: best recorded GitHub Trending daily rank #4, all languages, September 2026" width="360" /></a>
</p>

<p align="center">
  English · <a href="README.zh-CN.md">中文</a><br />
  <a href="https://browserskill.weixin.qq.com/">Website</a> ·
  <a href="#see-it-in-action">Demo</a> ·
  <a href="#what-you-can-do">Features</a> ·
  <a href="#website-debugging">Website debugging</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

**BrowserSkill connects your AI agent to Chrome, Microsoft Edge, or Firefox, using your existing logins.** Give it a task to read, click, fill, or investigate. Work stays visible in a separate **Agent Window**, and you can take over when needed. Existing tabs can be explicitly borrowed and returned when the task ends.

## See it in action

<details>
<summary><strong>▶ Watch the demo · 81 seconds · English</strong><br /><picture><img src="docs/assets/demo/browserskill-demo-en.png" alt="BrowserSkill demo preview — Your agent. Your browser. One connection." width="960" /></picture></summary>

https://github.com/user-attachments/assets/6111d978-baa6-4a76-92c4-4f51d47ae617

</details>

<p align="center">
  Click the cover to expand the video · <a href="docs/assets/demo/browserskill-demo-en.mp4">Download MP4</a><br />
  Real browser actions on a local demo workspace, recorded from main.
</p>

## Bring the agent you already use

<table align="center">
  <tr>
    <td align="center" width="180"><img src="docs/assets/harnesses/codex.svg" alt="Codex" width="42" height="42" /><br /><strong>Codex</strong></td>
    <td align="center" width="180"><img src="docs/assets/harnesses/claude.svg" alt="Claude Code" width="42" height="42" /><br /><strong>Claude Code</strong></td>
    <td align="center" width="180"><img src="docs/assets/harnesses/cursor.svg" alt="Cursor" width="42" height="42" /><br /><strong>Cursor</strong></td>
    <td align="center" width="180"><img src="docs/assets/harnesses/openclaw.svg" alt="OpenClaw" width="42" height="42" /><br /><strong>OpenClaw</strong></td>
  </tr>
  <tr>
    <td align="center" width="180"><img src="docs/assets/harnesses/codebuddy.svg" alt="CodeBuddy" width="42" height="42" /><br /><strong>CodeBuddy</strong></td>
    <td align="center" width="180"><img src="docs/assets/harnesses/workbuddy.svg" alt="WorkBuddy" width="42" height="42" /><br /><strong>WorkBuddy</strong></td>
    <td align="center" width="180"><img src="docs/assets/harnesses/pi.svg" alt="Pi" width="42" height="42" /><br /><strong>Pi</strong></td>
    <td align="center" width="180"><img src="docs/assets/harnesses/hermes.png" alt="Hermes Agent" width="42" height="42" /><br /><strong>Hermes Agent</strong></td>
  </tr>
</table>

Qoder, Qoder CN, and DeepSeek Harness are also supported as skill targets (`bsk install-skill --harness qoder`, `--harness qoder-cn`, and `--harness dsh`), and **[DeepSeek Harness](#deepseek-harness-plugin)** also provides a lightweight plugin (`@wxg-prc-cpg/browser-skill-dsh-plugin`) with bundled skill registration and on-demand `bsk` CLI setup.

These and other agents that can run shell commands use the same **`bsk` CLI**, and MCP clients can also connect through **`bsk mcp`** ([MCP setup](docs/mcp.md)). You choose the agent and model; BrowserSkill connects it to your browser.

## What you can do

| Your goal | What BrowserSkill provides |
| --- | --- |
| **Work where you are already signed in** | Read documents, search internal sites, and complete web workflows with the browser's existing login state. |
| **Turn instructions into browser actions** | Read page text and controls, click, type, fill forms, drag items, select ranges, and manage tabs. Capture viewport or full-page screenshots; upload and download files in local mode. |
| **Stay in control of the task** | Work alongside the agent with shared control, pause it while you edit, and let it reconcile your changes before continuing. Tasks remain visible in their own window; existing tabs can be explicitly borrowed. |
| **Take web data with you** | Export loaded tables and lists as JSON/CSV, with column names, page/frame sources, merged-cell metadata, and explicit coverage. [Structured extraction](docs/structured-extraction.md) |
| **Find the evidence behind a failure** | Connect actions to requests, response bodies, console messages, and page changes. Inspect performance, slow APIs, and suspected duplicate requests; test a hypothesis with explicit HTTP rules or request replay. [Website debugging](docs/website-debugging.md) |
| **Keep a replay of the work** | Record one authorized task tab as a silent MP4, then preview, save, or delete it from the extension. [Task video recording](docs/video-recording.md) |
| **Continue when the page is ready** | Wait for a requested element condition with an explicit timeout before the next step. [Element waits](docs/wait-for-element.md) |
| **Reuse what you already observed** | Execute one chosen action and synchronize with `step`; explicitly save the full observation, then search or read it with `view` without another browser capture. [Steps and saved observations](crates/bsk-cli/skill/references/step-and-cache.md) |
| **Use the right browser for the job** | Name browser instances, bind a task to a specific profile, or pair a server-side agent with the browser on your computer. [Browser profiles](docs/browser-profiles.md) |
| **Review what happened** | Reopen browser-local debugging history, export evidence as JSON, or enable a separate operation audit to review task activity. [Operation audit](docs/operation-audit.md) |

## Quick Start

For local automation, you need **an AI agent + the `bsk` CLI + the browser extension**. The CLI includes the background daemon. The skill teaches your agent how to use it.

| Component | Supported environments |
| --- | --- |
| CLI / daemon | macOS: Apple Silicon and Intel · Linux: x64 and ARM64 · Windows: x64 |
| Extension | Chrome and Microsoft Edge (Chromium 125+), and Firefox 153+ ([Firefox guide](docs/firefox.md)). Other Chromium browsers may work; compatibility is not guaranteed. |
| Agent integration | A shell-capable or MCP-capable agent with the BrowserSkill skill ([MCP setup](docs/mcp.md)). |

### Let your agent set it up

Send this to your agent:

```text
Set up browser-skill on this machine by following https://raw.githubusercontent.com/Tencent/BrowserSkill/main/AGENT_INSTALL.md
```

The guide covers CLI installation, skill setup, connection checks, and a first browser task. You will still need to install the extension in the browser you want to use:

**[Install for Chrome](https://chromewebstore.google.com/detail/hhcmgoofomhgciiibhipgmgkgnoenaoi)** · **[Install for Edge](https://microsoftedge.microsoft.com/addons/detail/browserskill/emacgiaaaiojkkpkddmmdfhmokgmnikg)** · **[Firefox guide & builds](docs/firefox.md)**

<details>
<summary><b>Manual setup</b></summary>

#### 1. Install the CLI

macOS / Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/Tencent/BrowserSkill/main/install.sh | sh
export PATH="${BSK_INSTALL_DIR:-$HOME/.local/bin}:$PATH"
```

Windows PowerShell:

```powershell
irm https://raw.githubusercontent.com/Tencent/BrowserSkill/main/install.ps1 | iex
```

By default, the binary is installed under `~/.local/bin`. Check it in the terminal or agent environment that will use it:

```sh
bsk --version
```

If an already-running agent cannot find `bsk`, restart it to pick up the new PATH, or configure the installed binary's absolute path.

#### 2. Connect the extension

Install it from the [Chrome Web Store](https://chromewebstore.google.com/detail/hhcmgoofomhgciiibhipgmgkgnoenaoi), [Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/browserskill/emacgiaaaiojkkpkddmmdfhmokgmnikg), or the Firefox MV3 package on [GitHub Releases](https://github.com/Tencent/BrowserSkill/releases) (see [Firefox guide](docs/firefox.md)), enable the connection and start using it. Local pairing is optional: an unpaired connection stays usable and shows an identity warning. To verify the connection, run `bsk daemon pair` and paste its link into **Connection settings → Pairing link**. Pairing is remembered across restarts and upgrades; a paired connection never automatically skips verification after a failure. See [local pairing](docs/local-pairing.md).

#### 3. Install the skill for your agent

```sh
bsk install-skill
```

Select your harness with **Space**, then press **Enter**. For non-interactive setup, choose it explicitly:

```sh
bsk install-skill --harness cursor --json
```

Use `bsk install-skill --list` to see supported targets and paths. Existing installations are skipped unless you explicitly replace them with `--force`. For another harness, copy the entire [`crates/bsk-cli/skill/`](crates/bsk-cli/skill/) directory into its skills directory as `browser-skill/`, including `references/`.

For MCP clients, `bsk install-skill --harness codex --mcp` also configures the
local stdio server (`claude-code` and `cursor` are supported too). See the
[MCP setup and workflow](docs/mcp.md).

#### 4. Check the connection

```sh
bsk doctor
```

Resolve any failed checks and confirm that the extension shows **Connected**. Start a new agent session and check that it can discover `browser-skill`; a successful doctor check alone does not confirm skill discovery.

If the connection fails, capture the CLI and daemon state before attempting repairs with `bsk diagnostics export --output diagnostics.zip`. See [BrowserSkill diagnostics](docs/diagnostics.md).

</details>

### Try your first task

Once connected, ask your agent:

```text
Use browser-skill to open https://example.com, summarize the page, and end the browser session when finished.
```

The agent opens its own window in the background, reads the page, returns the summary, and stops its task. Harnesses that support skill slash commands can also use `/browser-skill`.

Links opened by external apps may briefly appear in the task window before moving to your most recently used normal window. If none remains, BrowserSkill creates one. New tabs you open with **+**, **Ctrl+T** or **Cmd+T** stay in the task window as you navigate. Tabs opened by pages or added while you hold control, help or record also stay there. Keeping a tab in the window does not grant the agent control of it.

Moving any controlled tab out of its original Agent Window ends the entire browser session, preserves every page in place, and removes its control indicators. Borrowed tabs also stay where they are. Moving a tab back does not resume the task; starting again requires a user decision. Reordering tabs within the same window is unaffected. Normal session stop still returns borrowed tabs and cleans up task pages.

Chrome can still activate a window when a page opens a native popup. For observed task popups, the extension restores the previous Chrome window or minimized state if you have not switched windows. Chrome's public extension APIs cannot guarantee zero transient activation or restore focus to another application.

<details>
<summary><b>Try the CLI directly</b></summary>

Start a session and keep the returned `session_id`:

```sh
bsk session start --json
```

Replace `<id>` with that value in each command below. With multiple connected browsers, select one using `--browser <instance-id-or-name>` when starting the session. Background creation is the default; `--no-focus` remains supported, and `--focus` explicitly brings the new window forward. Requests for human help and interactive recording still bring the relevant window forward.

```sh
bsk navigate https://example.com --session <id>
bsk observe --session <id>
bsk screenshot --session <id> --out example.png
bsk session stop <id>
```

Use `bsk --help` or `bsk <command> --help` for command options. Always stop your session when finished, including after a failed task; borrowed tabs are returned to their original window.

</details>

In WorkBuddy/CodeBuddy, or hosts that reap command children, the agent should reuse an existing daemon or run `bsk daemon start --foreground` in a managed background task, then verify it from a separate tool call. Follow the [host setup guide](docs/sandboxed-agents.md) for shared `BSK_HOME`, `BSK_AUTO_START=0`, and the independent-terminal fallback when the host cannot keep a task alive.

On Windows, `bsk` never registers a logon task implicitly. To start the local daemon once at sign-in without a visible terminal window, opt in with `bsk daemon supervisor install`: it registers a hidden per-user Scheduled Task (`BrowserSkill Daemon`) that launches `bsk` through `wscript.exe` and keeps the daemon running in detached background mode. Use `bsk daemon supervisor status` to inspect it and `bsk daemon supervisor uninstall` to remove the task, its launcher and the daemon it started. `bsk daemon stop` records an explicit stop that the supervisor respects until the next sign-in or `bsk daemon start`, so updating or debugging the daemon does not bring it back within the poll interval; the installer ends the supervisor before replacing `bsk.exe` and restarts it afterwards. `bsk doctor` also reports the supervisor state and flags legacy tasks that launch `powershell.exe` or `--foreground` and can open a visible console window. For your own supervisor, use `bsk daemon start --foreground --daemon-idle never`; the supervisor owns startup and restart.

### Close an unused Agent Window

Ask your agent to end its browser session when the task finishes. If a task was interrupted and its Agent Window is still open, list sessions from the same daemon:

```sh
bsk session list
bsk session stop SESSION_ID
```

Use the `BROWSER`, `AGENT WINDOW`, and `CONTROLLER / PROJECT` columns to identify the unused task, then replace `SESSION_ID` with the value in the `SESSION` column. When cleanup succeeds, BrowserSkill returns borrowed tabs and closes the task window if no user tabs remain. For a recording you want to save, finish it with `bsk record stop`.

If the window is absent from the list, confirm you're using the `BSK_HOME` from that task. If the window is no longer associated with a session, save any work in it and close it in the browser.

## DeepSeek Harness plugin

The lightweight [DSH plugin](packages/dsh-plugin-browserskill/README.md) (`@wxg-prc-cpg/browser-skill-dsh-plugin`) packages the canonical `browser-skill` CLI skill for DeepSeek Harness profiles, automatically adds `~/.local/bin` (or a configured `bskPath`) to the host `PATH`, and bundles an on-demand `bsk` CLI + extension setup flow when `bsk` is not yet installed. Under the hood, it shares the exact same `bsk` CLI, daemon (`DSH_SESSION_ID` implicit scoping), and Agent Window runtime as every other agent.

```sh
dsh plugin --profile web add @wxg-prc-cpg/browser-skill-dsh-plugin
dsh --profile web
```

Replace `web` with your profile name. Invoke `/browser-skill` in a conversation — if `bsk` is missing, the agent runs the bundled installer and guides browser extension connection automatically. No separate `bsk install-skill` step is needed.

[Plugin usage and configuration](packages/dsh-plugin-browserskill/README.md) · [npm package](https://www.npmjs.com/package/@wxg-prc-cpg/browser-skill-dsh-plugin)

## Website debugging

**Give your agent the browser evidence behind a bug.** Start capture before reproducing an issue on a website you are authorized to debug, then inspect the result in the extension or through the agent.

- **Follow an operation:** see its requests, console output, form-field values, and immediate or delayed page changes. Capture includes supported manual actions as well as agent actions.
- **Inspect a request:** read retained headers, submitted data, response bodies, timing, and errors. Filter traffic or inspect a specific JSON field.
- **Investigate performance:** inspect page-load metrics, API timing summaries, and suspected duplicate requests. Missing or partial evidence is identified explicitly.
- **Test and keep evidence:** configure task-local request modification, blocking, mock responses, or same-origin replay; save a JSON record to review or share later.

Try a task such as:

```text
Use browser-skill to investigate why saving the form on http://localhost:3000 fails. Start website debugging before reproducing it, inspect the request, response and console, then export the evidence and end the session.
```

From the extension, open **Quick Actions → Website debugging** for an existing task. The evidence page connects the operation timeline, requests, Console, page context, Performance, and API analysis. Its history remains accessible after the task ends, even without a daemon connection. A new agent task needs a user-provided export to inspect an ended task's history.

Request replay sends a new request using the page's current session and can change server data. Capture and redaction have limits; retained evidence may still contain sensitive information. See [website debugging](docs/website-debugging.md) for the workflow, CLI examples, and limits.

## More workflows

### Capture a full page

Use **Quick Actions → Full-page screenshot** for automatic scrolling, a long image you scroll yourself, or the visible area. This extension feature also works without an agent or daemon connection.

For a page in an agent session:

```sh
bsk screenshot --session <id> --full-page --out page.png
```

Agent capture supports background tabs without focusing the window and restores the original scroll position when the document remains available. Full-page capture follows the document's scroll area; nested scrolling panels and virtualized lists have limitations. [Screenshot guide](docs/long-screenshot.md)

### Choose a browser profile

Open the extension in the intended profile and choose **Copy profile instructions**, then send those instructions with your task. You can also assign a unique **Browser name** and select it explicitly:

```sh
bsk browsers
bsk session start --browser "Work profile" --no-focus --json
```

The name is set in BrowserSkill; it is not automatically taken from Chrome's profile name. Each session stays bound to the selected instance. [Profile selection guide](docs/browser-profiles.md)

Add `--incognito` to isolate a task from the profile's ordinary website login state.
Enable the extension's **Allow in incognito** setting first. Incognito tasks cannot
borrow tabs, and all incognito windows in a profile share login state with each other.
[Incognito guide](docs/browser-profiles.md#incognito-agent-windows)

### Run the agent on a server

Keep the browser and its logins on your computer while the agent, CLI, and daemon run on a server. Pair the extension with that server over authenticated WSS; the browser initiates the connection, so your computer needs no inbound port.

The built-in server supports device pairing, renewal, and revocation. The `bsk upload` and `bsk download` file-transfer commands remain local-only. Authorized video exports can write to the CLI machine, including a remote server; Save MP4 as in the extension writes to the browser computer. [Remote connection guide](docs/remote-extension-connection.md)

## Browser control and privacy

By default, an Agent Window shares the selected profile's login state; **it is not a separate account or security sandbox**. Agents can act with the permissions of the signed-in websites, so choose the tasks and agent you trust.

New tasks enable shared control automatically. BrowserSkill observes page changes and supported manual activity in controlled tabs so the agent can yield while you edit and synchronize before acting again. This coordination works even when debugging, audit and video recording are off. Use the task's manual hold and resume controls to keep control while you work. [Shared-control guide](crates/bsk-cli/skill/references/cooperation.md)

The extension has two independent **Automation settings**, both enabled by default:

| Setting | What it controls |
| --- | --- |
| **Confirm before borrowing tabs** | Ask before an agent takes control of one of your existing tabs. Turning it off permits borrowing without that prompt. |
| **Allow requests for human help** | Let the agent ask you to handle login, verification, or another step that needs your participation. |

These browser settings apply to existing and new sessions. Legacy `--unattended`, `tab borrow --no-confirm`, and `BSK_REQUEST_HELP=off` inputs cannot override them. Disabling human help does not mean the requested step was completed. Close the Agent Window to stop its tasks.

BrowserSkill does not operate a mandatory cloud service or collect product telemetry. Automation results go to your selected daemon or gateway and the agent using it; that agent or service may process or retain them under its own policies. The extension does not independently call an AI provider.

| Optional history and recordings | Where it is saved | What to know |
| --- | --- | --- |
| **Website debugging** | The current browser profile, including in remote mode | Retains captured evidence, including available bodies and field values. Stopped records expire after 30 days, with a 50-record / 50 MiB retention budget and earlier eviction when necessary. Stop capture before deleting a record. |
| **Operation audit** | The daemon's host, under `BSK_HOME/audit` | Off by default. Records task and operation metadata, excluding input values, page bodies, screenshots, and file contents. Ended tasks expire after 30 days. |
| **Task video** | The current browser profile; exported copies at the chosen destination | Opt-in, silent capture of one authorized tab, limited to 10 minutes / 256 MiB per video. Recordings expire 24 hours after creation; the temporary video budget is 1 GiB. The library supports preview, export and deletion. |
| **Saved observations and step results** | An explicitly chosen JSON path on the CLI machine, including a remote server | `--save-full` saves the complete reply before display filtering. Files have no automatic expiry; delete them on that machine. `view` reads historical evidence without refreshing the browser state. |

These features offer export and deletion. Stopping a task or disconnecting does not delete retained history or videos; expiration is applied during access or cleanup. Exported copies and copies already received by an agent or gateway must be managed separately. Known secrets are filtered from debugging evidence, but redaction cannot guarantee that all sensitive data is removed. Video frames are not automatically redacted; review visible content before sharing.

[Privacy policy](apps/extension/PRIVACY.md) · [Operation audit](docs/operation-audit.md) · [Debugging retention and limits](docs/website-debugging.md#history-and-export)

## Updating

**Keep the CLI, running daemon, and browser extension on matching protocol 2.x releases (current `2.1`, compatible with `2.0`).** Updating only the binary leaves a foreground or externally managed daemon on its previous version until its host restarts it.

Scripts and agents should follow the [shared-control workflow](crates/bsk-cli/skill/references/cooperation.md): after initial navigation, synchronize with `bsk cooperate sync` and pass its `context_id` as `--context`. Target-policy DOM actions can reuse that context across actions and supplementary reads; use `--expect` to protect decision facts. Scripts, untargeted keys and visual actions also require the sync's `observation_id` as `--observation`. Synchronize again after human intervention or navigation. Select `--policy strict` on the first sync to retain one action per context. Reload the updated skill before continuing.

Finish active browser tasks, then update the CLI:

```sh
bsk update --yes
```

Manual and daemon updates fetch the manifest and archives from the official website's domestic download source first, then fall back to GitHub on download, manifest, checksum or archive errors. The GitHub archive fallback is pinned to the selected release and uses the same SHA256 checksum. If both sources fail, the error lists their URLs and individual causes. Setting `BSK_UPDATE_MANIFEST_URL` explicitly uses only that manifest and its asset URLs, without the built-in public-source fallback.

For the default local setup, this installs the new executable and checks that it runs while the daemon keeps serving, then restarts the daemon from it on the same port. If the restarted daemon does not become ready, the previous executable is put back and the daemon is restarted from it. A daemon started with `--foreground` is left running on the previous version; restart it in its terminal or supervisor. So is a background daemon when `bsk update` runs where it could not start one again, such as inside a sandbox whose Windows Job forbids breakaway; restart it with `bsk daemon restart` outside the sandbox. If you use the installer to replace the binary, restart the daemon afterwards with `bsk daemon restart`.

A daemon that `bsk` started in the background also checks for a new release every 30 minutes and, while no agent session is active, installs it the same way. It then starts a daemon from the new executable and exits only once a daemon of the new version serves the same port. If the new daemon exits or is not ready within 20 seconds, it is stopped, and the running daemon puts the previous executable back, serves again on the same port, and retries that release after 6 hours. Browser connections drop for a moment during a handover and reconnect. A daemon that stops for another reason during an update, such as going idle, puts the previous executable back first. A daemon started with `--foreground` belongs to its terminal or supervisor, so it only reports new releases: run `bsk update`, then restart the daemon there. If bsk cannot write next to its executable, it only reports new releases; update it with the installer or package manager you used. Set `BSK_AUTO_UPDATE=off` to disable daemon-side auto-update while keeping manual `bsk update` available.

`bsk doctor` shows the last update attempt; `update-state.json` in the bsk home keeps its stage, result and error. Updates of one executable run one at a time, even from different bsk homes, through `.bsk.update.lock` (`.bsk.exe.update.lock` on Windows), which stays next to it. Until an update is confirmed, the previous executable stays next to the new one as `.bsk.old-*` (`.bsk.exe.old-*` on Windows); one that is still running remains until its process exits, and a later daemon start removes it. On Windows, self-update renames the running executable, which NTFS supports; where the file system refuses, the update fails and leaves the installation unchanged. bsk supports Windows 10 and Windows Server 2016 or later.

Update the extension through its browser store. If you use the DeepSeek Harness plugin, update it in your profile (`dsh plugin --profile web update @wxg-prc-cpg/browser-skill-dsh-plugin --latest`) and restart that profile. Check `bsk --version`, `bsk status`, and `bsk doctor`. Keep the CLI, running daemon, extension, and optional DSH plugin on matching releases for new features. This README describes the current repository; store builds can lag during review. Check the [changelog](CHANGELOG.md) and [releases](https://github.com/Tencent/BrowserSkill/releases) for availability.

Managed CLI skills update on daemon startup, `session start`, or `doctor` while their files remain unchanged. Local edits and custom skills are preserved. Start a new agent session to load updated instructions; doctor reports any paused skill updates.

<details>
<summary><b>Custom ports, sandbox hosts, and remote servers</b></summary>

Stop the daemon in its owning host or supervisor, update with `bsk update --yes --no-restart-daemon`, then start it there with its original flags and `BSK_HOME`. Use `BSK_AUTO_START=0` in agent commands during this process. Follow the [sandbox](docs/sandboxed-agents.md) or [remote](docs/remote-extension-connection.md) guide for your deployment.

</details>

## Documentation

| Goal | Guide |
| --- | --- |
| Install and verify with an agent | [Agent setup](AGENT_INSTALL.md) |
| Investigate a website or API | [Website debugging](docs/website-debugging.md) |
| Capture long pages | [Full-page screenshots](docs/long-screenshot.md) |
| Record and save a task video | [Task video recording](docs/video-recording.md) |
| Export tables or lists | [Structured extraction](docs/structured-extraction.md) |
| Read live DOM fields during animation | [Dynamic reading](docs/dynamic-reading.md) |
| Wait for an element condition | [Element waits](docs/wait-for-element.md) |
| Run several decided actions together | [Plans](docs/plan.md) |
| Save and replay a reviewed flow | [Recipes](docs/recipes.md) |
| Use a specific account or profile | [Browser profiles](docs/browser-profiles.md) |
| Run on Firefox (Standard & Enhanced Mode) | [Firefox guide](docs/firefox.md) |
| Connect a server-side agent | [Remote browser connections](docs/remote-extension-connection.md) |
| Run in a sandbox | [Sandboxed agents](docs/sandboxed-agents.md) |
| Review recorded task metadata | [Operation audit](docs/operation-audit.md) |
| Integrate with DeepSeek Harness | [DSH plugin](packages/dsh-plugin-browserskill/README.md) |
| Connect over MCP | [MCP server](docs/mcp.md) |
| Understand the implementation | [Architecture](docs/architecture.md) · [Protocol](crates/bsk-protocol/README.md) |

## For Developers

The repository is a Rust + pnpm workspace. For a source build, use Rust stable, Node.js 22, and the pnpm version declared in `package.json`:

```sh
pnpm install --frozen-lockfile
cargo build --release --locked
pnpm ext:build
```

The CLI is built under `target/release/`; load `apps/extension/dist/chrome-mv3/` as an unpacked Chrome/Edge extension (or build Firefox with `pnpm ext:build:firefox` to `apps/extension/dist/firefox-mv3/`). For extension development, use `pnpm ext:dev` or `pnpm ext:dev:firefox`.

| Directory | Component |
| --- | --- |
| `crates/bsk-cli` | CLI, daemon, and bundled agent skill |
| `crates/bsk-protocol` | Wire types and JSON schemas |
| `apps/extension` | Browser automation, debugging workspace, and extension UI |
| `packages/dsh-plugin-browserskill` | Lightweight DeepSeek Harness skill and on-demand setup plugin |
| `packages/ui`, `packages/i18n`, `packages/vom` | Shared UI, localization, and page observation |
| `evals/browser` | Local test pages and browser capability evaluations |

Run `cargo test --workspace --locked`, `pnpm ext:test`, and `pnpm lint` for the relevant checks. See the [browser evaluation guide](evals/browser/README.md) for reproducible browser cases. Bug reports and focused contributions are welcome through [GitHub Issues](https://github.com/Tencent/BrowserSkill/issues) and pull requests; remove sensitive data before attaching browser evidence.

For substantial changes to browser interactions, observations, control policy, or CLI/extension communication, we recommend the optional [Agent-driven PR self-check](evals/browser/README.md#optional-agent-driven-pr-self-check) before opening a PR. It tests your current branch through Bsk and records end-to-end evidence. This is not a requirement for opening or merging a PR and does not replace the checks above.

The extension interface supports English, Simplified and Traditional Chinese, Korean, Japanese, French, Italian, Spanish, German, and Brazilian Portuguese. See [localization](packages/i18n/README.md) to contribute translations.

## Contributors

Thank you to everyone who contributes code, documentation, translations, and feedback.

<!-- CONTRIBUTORS:START -->
<!-- Generated by node scripts/update-readme-contributors.mjs -->
<p align="center">
  <a href="https://github.com/TencentXiaowei"><img src="https://avatars.githubusercontent.com/u/87162611?s=96&amp;v=4" width="48" height="48" alt="TencentXiaowei" title="TencentXiaowei" /></a>
  <a href="https://github.com/iuyo5678"><img src="https://avatars.githubusercontent.com/u/5351707?s=96&amp;v=4" width="48" height="48" alt="iuyo5678" title="iuyo5678" /></a>
  <a href="https://github.com/Ljy-0827"><img src="https://avatars.githubusercontent.com/u/84192562?s=96&amp;v=4" width="48" height="48" alt="Ljy-0827" title="Ljy-0827" /></a>
  <a href="https://github.com/BB-fat"><img src="https://avatars.githubusercontent.com/u/45072480?s=96&amp;v=4" width="48" height="48" alt="BB-fat" title="BB-fat" /></a>
  <a href="https://github.com/NianJiuZst"><img src="https://avatars.githubusercontent.com/u/180004567?s=96&amp;v=4" width="48" height="48" alt="NianJiuZst" title="NianJiuZst" /></a>
  <a href="https://github.com/shnpd"><img src="https://avatars.githubusercontent.com/u/61319465?s=96&amp;v=4" width="48" height="48" alt="shnpd" title="shnpd" /></a>
  <a href="https://github.com/lyingbug"><img src="https://avatars.githubusercontent.com/u/11257935?s=96&amp;v=4" width="48" height="48" alt="lyingbug" title="lyingbug" /></a>
  <a href="https://github.com/ch-z-hc"><img src="https://avatars.githubusercontent.com/u/45302000?s=96&amp;v=4" width="48" height="48" alt="ch-z-hc" title="ch-z-hc" /></a>
  <a href="https://github.com/kevin9327"><img src="https://avatars.githubusercontent.com/u/5299031?s=96&amp;v=4" width="48" height="48" alt="kevin9327" title="kevin9327" /></a>
  <a href="https://github.com/ArcueidMP"><img src="https://avatars.githubusercontent.com/u/263883869?s=96&amp;v=4" width="48" height="48" alt="ArcueidMP" title="ArcueidMP" /></a>
  <br />
  <a href="https://github.com/MaxFreedomPollard"><img src="https://avatars.githubusercontent.com/u/272618364?s=96&amp;v=4" width="48" height="48" alt="MaxFreedomPollard" title="MaxFreedomPollard" /></a>
  <a href="https://github.com/legend91019"><img src="https://avatars.githubusercontent.com/u/221850659?s=96&amp;v=4" width="48" height="48" alt="legend91019" title="legend91019" /></a>
  <a href="https://github.com/wcy12378"><img src="https://avatars.githubusercontent.com/u/192684309?s=96&amp;v=4" width="48" height="48" alt="wcy12378" title="wcy12378" /></a>
  <a href="https://github.com/iAstro"><img src="https://avatars.githubusercontent.com/u/17198256?s=96&amp;v=4" width="48" height="48" alt="iAstro" title="iAstro" /></a>
  <a href="https://github.com/lymerin"><img src="https://avatars.githubusercontent.com/u/183121539?s=96&amp;v=4" width="48" height="48" alt="lymerin" title="lymerin" /></a>
  <a href="https://github.com/hobostay"><img src="https://avatars.githubusercontent.com/u/110803307?s=96&amp;v=4" width="48" height="48" alt="hobostay" title="hobostay" /></a>
  <a href="https://github.com/martinm86867-ops"><img src="https://avatars.githubusercontent.com/u/265926788?s=96&amp;v=4" width="48" height="48" alt="martinm86867-ops" title="martinm86867-ops" /></a>
  <a href="https://github.com/starsstreaming"><img src="https://avatars.githubusercontent.com/u/232207448?s=96&amp;v=4" width="48" height="48" alt="starsstreaming" title="starsstreaming" /></a>
  <a href="https://github.com/xiyanjun"><img src="https://avatars.githubusercontent.com/u/19499978?s=96&amp;v=4" width="48" height="48" alt="xiyanjun" title="xiyanjun" /></a>
  <a href="https://github.com/klren0312"><img src="https://avatars.githubusercontent.com/u/10903843?s=96&amp;v=4" width="48" height="48" alt="klren0312" title="klren0312" /></a>
  <br />
  <a href="https://github.com/hZsFN"><img src="https://avatars.githubusercontent.com/u/66200546?s=96&amp;v=4" width="48" height="48" alt="hZsFN" title="hZsFN" /></a>
  <a href="https://github.com/cyberspace-cs"><img src="https://avatars.githubusercontent.com/u/53992553?s=96&amp;v=4" width="48" height="48" alt="cyberspace-cs" title="cyberspace-cs" /></a>
  <a href="https://github.com/basil-k-aji-dev"><img src="https://avatars.githubusercontent.com/u/70605804?s=96&amp;v=4" width="48" height="48" alt="basil-k-aji-dev" title="basil-k-aji-dev" /></a>
  <a href="https://github.com/PerryLink"><img src="https://avatars.githubusercontent.com/u/255665900?s=96&amp;v=4" width="48" height="48" alt="PerryLink" title="PerryLink" /></a>
  <a href="https://github.com/Li-john1021"><img src="https://avatars.githubusercontent.com/u/215793081?s=96&amp;v=4" width="48" height="48" alt="Li-john1021" title="Li-john1021" /></a>
  <a href="https://github.com/dayi"><img src="https://avatars.githubusercontent.com/u/1650262?s=96&amp;v=4" width="48" height="48" alt="dayi" title="dayi" /></a>
  <a href="https://github.com/zhuhaoran291"><img src="https://avatars.githubusercontent.com/u/269347582?s=96&amp;v=4" width="48" height="48" alt="zhuhaoran291" title="zhuhaoran291" /></a>
  <a href="https://github.com/u7-u7"><img src="https://avatars.githubusercontent.com/u/116776533?s=96&amp;v=4" width="48" height="48" alt="u7-u7" title="u7-u7" /></a>
  <a href="https://github.com/huong8373tt-beep"><img src="https://avatars.githubusercontent.com/u/294879785?s=96&amp;v=4" width="48" height="48" alt="huong8373tt-beep" title="huong8373tt-beep" /></a>
  <a href="https://github.com/hjxccc"><img src="https://avatars.githubusercontent.com/u/96366907?s=96&amp;v=4" width="48" height="48" alt="hjxccc" title="hjxccc" /></a>
  <br />
  <a href="https://github.com/zjxzjw"><img src="https://avatars.githubusercontent.com/u/180378968?s=96&amp;v=4" width="48" height="48" alt="zjxzjw" title="zjxzjw" /></a>
  <a href="https://github.com/dvd233"><img src="https://avatars.githubusercontent.com/u/111864431?s=96&amp;v=4" width="48" height="48" alt="dvd233" title="dvd233" /></a>
  <a href="https://github.com/drakeo338"><img src="https://avatars.githubusercontent.com/u/328244157?s=96&amp;v=4" width="48" height="48" alt="drakeo338" title="drakeo338" /></a>
  <a href="https://github.com/dr-coton"><img src="https://avatars.githubusercontent.com/u/54978448?s=96&amp;v=4" width="48" height="48" alt="dr-coton" title="dr-coton" /></a>
  <a href="https://github.com/djtzemx"><img src="https://avatars.githubusercontent.com/u/246582102?s=96&amp;v=4" width="48" height="48" alt="djtzemx" title="djtzemx" /></a>
  <a href="https://github.com/WhyBusyy"><img src="https://avatars.githubusercontent.com/u/148039117?s=96&amp;v=4" width="48" height="48" alt="WhyBusyy" title="WhyBusyy" /></a>
  <a href="https://github.com/Sthreal"><img src="https://avatars.githubusercontent.com/u/297435533?s=96&amp;v=4" width="48" height="48" alt="Sthreal" title="Sthreal" /></a>
  <a href="https://github.com/KennyMcSimpson"><img src="https://avatars.githubusercontent.com/u/70093673?s=96&amp;v=4" width="48" height="48" alt="KennyMcSimpson" title="KennyMcSimpson" /></a>
  <a href="https://github.com/MakerFlyFly"><img src="https://avatars.githubusercontent.com/u/223868679?s=96&amp;v=4" width="48" height="48" alt="MakerFlyFly" title="MakerFlyFly" /></a>
  <a href="https://github.com/claude"><img src="https://avatars.githubusercontent.com/u/81847?s=96&amp;v=4" width="48" height="48" alt="claude" title="claude" /></a>
  <br />
  <a href="https://github.com/gadzan"><img src="https://avatars.githubusercontent.com/u/1629308?s=96&amp;v=4" width="48" height="48" alt="gadzan" title="gadzan" /></a>
  <a href="https://github.com/guuguo"><img src="https://avatars.githubusercontent.com/u/12984352?s=96&amp;v=4" width="48" height="48" alt="guuguo" title="guuguo" /></a>
  <a href="https://github.com/yaou-li"><img src="https://avatars.githubusercontent.com/u/15572298?s=96&amp;v=4" width="48" height="48" alt="yaou-li" title="yaou-li" /></a>
  <a href="https://github.com/anhtahaylove"><img src="https://avatars.githubusercontent.com/u/37265396?s=96&amp;v=4" width="48" height="48" alt="anhtahaylove" title="anhtahaylove" /></a>
  <a href="https://github.com/LilMGenius"><img src="https://avatars.githubusercontent.com/u/97161055?s=96&amp;v=4" width="48" height="48" alt="LilMGenius" title="LilMGenius" /></a>
  <a href="https://github.com/shengzhaowei"><img src="https://avatars.githubusercontent.com/u/104672881?s=96&amp;v=4" width="48" height="48" alt="shengzhaowei" title="shengzhaowei" /></a>
  <a href="https://github.com/kesmeey"><img src="https://avatars.githubusercontent.com/u/107767849?s=96&amp;v=4" width="48" height="48" alt="kesmeey" title="kesmeey" /></a>
  <a href="https://github.com/Kidz0419"><img src="https://avatars.githubusercontent.com/u/112308498?s=96&amp;v=4" width="48" height="48" alt="Kidz0419" title="Kidz0419" /></a>
  <a href="https://github.com/TheeCoderAhmed"><img src="https://avatars.githubusercontent.com/u/151373555?s=96&amp;v=4" width="48" height="48" alt="TheeCoderAhmed" title="TheeCoderAhmed" /></a>
  <a href="https://github.com/Winoren"><img src="https://avatars.githubusercontent.com/u/158550716?s=96&amp;v=4" width="48" height="48" alt="Winoren" title="Winoren" /></a>
  <br />
  <a href="https://github.com/tlysanhuo"><img src="https://avatars.githubusercontent.com/u/166924864?s=96&amp;v=4" width="48" height="48" alt="tlysanhuo" title="tlysanhuo" /></a>
  <a href="https://github.com/REI-330"><img src="https://avatars.githubusercontent.com/u/173389910?s=96&amp;v=4" width="48" height="48" alt="REI-330" title="REI-330" /></a>
  <a href="https://github.com/CuSO41108"><img src="https://avatars.githubusercontent.com/u/177388097?s=96&amp;v=4" width="48" height="48" alt="CuSO41108" title="CuSO41108" /></a>
  <a href="https://github.com/wzxsdf"><img src="https://avatars.githubusercontent.com/u/178989639?s=96&amp;v=4" width="48" height="48" alt="wzxsdf" title="wzxsdf" /></a>
  <a href="https://github.com/wannT-1"><img src="https://avatars.githubusercontent.com/u/200890097?s=96&amp;v=4" width="48" height="48" alt="wannT-1" title="wannT-1" /></a>
  <a href="https://github.com/AriaLEntropy"><img src="https://avatars.githubusercontent.com/u/222311930?s=96&amp;v=4" width="48" height="48" alt="AriaLEntropy" title="AriaLEntropy" /></a>
  <a href="https://github.com/shunxinyi-ljs"><img src="https://avatars.githubusercontent.com/u/225855512?s=96&amp;v=4" width="48" height="48" alt="shunxinyi-ljs" title="shunxinyi-ljs" /></a>
  <a href="https://github.com/ZombossHarry"><img src="https://avatars.githubusercontent.com/u/228429270?s=96&amp;v=4" width="48" height="48" alt="ZombossHarry" title="ZombossHarry" /></a>
  <a href="https://github.com/Zhl0906"><img src="https://avatars.githubusercontent.com/u/247363795?s=96&amp;v=4" width="48" height="48" alt="Zhl0906" title="Zhl0906" /></a>
  <a href="https://github.com/columbia11"><img src="https://avatars.githubusercontent.com/u/247627690?s=96&amp;v=4" width="48" height="48" alt="columbia11" title="columbia11" /></a>
  <br />
  <a href="https://github.com/yuanfengxixi"><img src="https://avatars.githubusercontent.com/u/273913168?s=96&amp;v=4" width="48" height="48" alt="yuanfengxixi" title="yuanfengxixi" /></a>
  <a href="https://github.com/Yzzz88"><img src="https://avatars.githubusercontent.com/u/312846427?s=96&amp;v=4" width="48" height="48" alt="Yzzz88" title="Yzzz88" /></a>
  <a href="https://github.com/cv9970"><img src="https://avatars.githubusercontent.com/u/350187221?s=96&amp;v=4" width="48" height="48" alt="cv9970" title="cv9970" /></a>
  <a href="https://github.com/openviking-superagent"><img src="https://avatars.githubusercontent.com/u/353249164?s=96&amp;v=4" width="48" height="48" alt="openviking-superagent" title="openviking-superagent" /></a>
  <a href="https://github.com/luo6667"><img src="https://avatars.githubusercontent.com/u/269608594?s=96&amp;v=4" width="48" height="48" alt="luo6667" title="luo6667" /></a>
  <a href="https://github.com/yan-debuger"><img src="https://avatars.githubusercontent.com/u/365588777?s=96&amp;v=4" width="48" height="48" alt="yan-debuger" title="yan-debuger" /></a>
</p>
<!-- CONTRIBUTORS:END -->

<p align="center">
  <a href="https://github.com/Tencent/BrowserSkill/graphs/contributors">See contributions on GitHub</a> ·
  <a href="https://github.com/Tencent/BrowserSkill/issues">Share an issue or idea</a>
</p>

## License

[MIT](LICENSE)
