# AGENTS.md

Repository guide for coding agents working on **BrowserSkill** (`bsk`).

## 1. Repository Map

| Path | Responsibility |
| --- | --- |
| `crates/bsk-protocol` | Wire SSOT: RPC `MethodSpec`, strong-typed params/results, `EventFrame`, `RpcErrorReason`, protocol constants (`2.0`) |
| `crates/bsk-cli` | `bsk` CLI, background daemon (`src/daemon/`), stdio MCP server (`src/cli/mcp/`), Recipe runner, and canonical skill (`skill/`) |
| `apps/extension` | Chrome MV3 extension: `browser-driver/` (CDP), `cooperation/` (shared control), `session-manager/`, `tools/` |
| `packages/vom` | CDP-free VOM text renderer and occlusion/layer model (`@vom 1`) |
| `packages/dsh-plugin-browserskill` | Lightweight DeepSeek Harness plugin bundling `crates/bsk-cli/skill` |
| `evals/browser` | Local benchmark fixtures and end-to-end browser evaluations |

## 2. Core Engineering Priority

- **99% mainstream web pages come first.** Keep the primary user path fast, predictable, and free of false positives.
- **Do not over-defend against contrived adversarial pages** at the expense of real sites (e.g., never add brittle text blacklists, aggressive occlusion pruning, or label stripping that drops visible controls or ordinary form labels).
- **Prefer real top-level integration and browser tests** over heavily mocked unit tests that test internal helper signatures in isolation.

## 3. Protocol, Codegen & Cross-Layer Sync

- `crates/bsk-protocol` is the wire contract SSOT (`PROTOCOL_VERSION = "2.0"`, `MIN_COMPATIBLE_PROTOCOL = "2.0"`).
- After any change in `crates/bsk-protocol`, **always run**:
  ```sh
  pnpm protocol:generate   # runs: node scripts/protocol.mjs
  pnpm protocol:check      # verifies generated TS types/validators + JSON schemas match
  ```
- Codegen covers `apps/extension/src/transport/generated/*` and `crates/bsk-protocol/schema/*`, **not** upper-layer adapters. When adding or changing a tool, parameter, event, or `RpcErrorReason`, audit all peers:
  1. CLI commands & orchestration: `crates/bsk-cli/src/cli/*`
  2. MCP tool definitions & dispatch: `crates/bsk-cli/src/cli/mcp/tools.rs`
  3. CLI + MCP error hints: `crates/bsk-cli/src/cli/render_error.rs` & `crates/bsk-cli/src/cli/error.rs`
  4. Daemon pipeline / scopes / WAL / run log: `crates/bsk-cli/src/daemon/`
  5. Extension handlers & cooperation controller: `apps/extension/src/tools/` & `apps/extension/src/cooperation/`
- **Build scripts:** `pnpm cli:build` builds the `bsk` Rust binary (`cargo build -p bsk --locked`); `pnpm workspace:build` regenerates protocol artifacts and builds all JS/TS packages (`node scripts/protocol.mjs && pnpm -r build`).
- **Local WS auth order:** local pairing sends an authenticated `system.ping` frame *before* `system.handshake` (see `crates/bsk-protocol/README.md` and `apps/extension/src/transport/local-auth.ts`).
- **VOM contract:** `packages/vom` renders `@vom 1` text (e.g. `@e1 textbox "Email" [filled] ="a@b.c"`). Never invent fake VOM formats like `value="..."` or `[ref=@e1]` in tests. Keep `crates/bsk-cli/tests/fixtures/vom_contract.json` in sync whenever rendered syntax changes.

## 4. Mandatory CI & Packaging Gates

- **Bilingual changelogs:** Every PR that touches `CHANGELOG.md` or `CHANGELOG.zh-CN.md` MUST update **both** with identical release headings, categories, and bullet counts (`python3 scripts/check-changelog-sync.py`). `scripts/release.mjs` updates both files and runs this sync check before committing.
- **Canonical skill budget:** Maintain skill files **only** in `crates/bsk-cli/skill/`. `SKILL.md` MUST stay `<= 2,000` bytes (`CANONICAL_SKILL_MAX_ENTRY_BYTES` in `scripts/lib/validate-skill.mjs`) and link every reference file (`node scripts/check-skill-bundles.mjs`, `node scripts/check-crate-skill.mjs`, and `node scripts/check-dsh-package.mjs`).
- **Rust MSRV & lint:** Workspace requires Rust `1.89.0` (`--locked`) and must pass `cargo fmt --all -- --check` and `cargo clippy --workspace --all-targets --locked -- -D warnings`.
- **Frontend lint & typecheck:** Run `pnpm lint` (`biome check . && stylelint "**/*.css"`), `pnpm --filter @browser-skill/extension exec wxt prepare`, and `pnpm --filter @browser-skill/extension compile`.

## 5. Verification & Real-Browser Testing

> **Watch out for unit-test false greens:** `pnpm ext:test` runs under `happy-dom` with stubbed CDP and **excludes all `*.browser.test.ts` files**. Passing `pnpm ext:test` does not validate Blink layout, paint order, iframes, native input timing, or MV3 service-worker behavior.

### Baseline checks
```sh
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
pnpm protocol:check
pnpm --filter @browser-skill/extension exec wxt prepare
pnpm --filter @browser-skill/extension compile
pnpm lint
pnpm vom:test
pnpm ext:test
pnpm eval:browser:check
node scripts/check-skill-bundles.mjs
node scripts/check-crate-skill.mjs
node --test scripts/*.test.mjs
python3 scripts/check-changelog-sync.py
```

### Targeted real-Chrome regression suites
Run via `pnpm ext:test:browser -- <path...>` (requires `BSK_TEST_CHROME` pointing to Chrome/Chromium; suites exercising `bsk` also expect `pnpm ext:build` and `cargo build --locked` with `BSK_TEST_CLI`):

| Area touched | Suites to run (`apps/extension/src/...`) |
| --- | --- |
| VOM capture, layers, stealth, delta | `tools/__tests__/observation-layers.browser.test.ts`, `cooperation/live-text.browser.test.ts`, `tools/__tests__/stealth-stripper.browser.test.ts`, `tools/__tests__/snapshot-coordinates.browser.test.ts`, `tools/__tests__/visual-geometry.browser.test.ts` |
| DOM interaction, selectors, row anchors | `tools/__tests__/click.browser.test.ts`, `tools/__tests__/fill.browser.test.ts`, `tools/__tests__/select.browser.test.ts`, `tools/__tests__/target-hit.browser.test.ts`, `tools/__tests__/drag.browser.test.ts`, `tools/__tests__/wheel.browser.test.ts`, `tools/__tests__/scroll.browser.test.ts` |
| File upload / download | `tools/__tests__/upload-iframe.browser.test.ts`, `tools/__tests__/download-deadline.browser.test.ts`, `tools/__tests__/download-effect-state.browser.test.ts` |
| Shared control, tabs, CDP lifecycle | `cooperation/settlement.browser.test.ts`, `content/__tests__/cooperation-capture.browser.test.ts`, `session-manager/__tests__/tab-detachment.browser.test.ts`, `session-manager/__tests__/window-routing.browser.test.ts`, `tools/__tests__/soft-detach-click.browser.test.ts` |
| Navigation, waits, evaluate | `tools/__tests__/navigation-wait.browser.test.ts`, `tools/__tests__/navigation-history.browser.test.ts`, `tools/__tests__/navigation-same-document.browser.test.ts`, `tools/__tests__/waits.browser.test.ts`, `tools/__tests__/evaluate-abort.browser.test.ts` |

- Any newly added `*.browser.test.ts` file MUST also be registered in `.github/workflows/ci.yml` (`node --test scripts/run-browser-tests.test.mjs` enforces this). Choose the matching CI job for its prerequisites:
  - `browser-input`: runs `wxt prepare` only (no CLI or extension build; direct CDP/DOM suites).
  - `browser-download`: builds the extension only (no CLI binary).
  - `browser-extension-and-geometry` / `browser-video`: install Chrome for Testing and build both `bsk` CLI and the extension (`browser-extension-and-geometry` also has an `xvfb` + `openbox` headed section).
