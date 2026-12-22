# One action, several decided actions, and a reusable observation

On unshared Agent Window tabs under `target` policy, start with `bsk open "<url>"`;
subsequent navigations (`open`, `navigate`, `back`, `forward`, `reload`) authorize
with the active control context without requiring `--observation oN`. On borrowed or
human-intervened tabs (or for `eval`, visual clicks, and untargeted `press`/`wheel`),
pass `--observation oN` using the current unused `obs` from the state header (or
`post.obs` / `post.observation_id` after `step`/`plan`). Inspect returned state
before deciding again and avoid extra syncs just to fetch an ID.

Use `step` when one action is already decided from current evidence. It invokes
that action exactly once, optionally waits for a known CSS selector to
be visible, then synchronizes. It uses the session's negotiated guard policy under
protocol 2.0 (`target` by default, or `strict` when the session selected
`--policy strict` on its initial sync); a post-sync failure does not undo a completed action.

```sh
bsk step --session SID --context CURRENT --action click \
  --params '{"ref":"e3"}' --until-visible '#details-panel' \
  --wait-timeout-ms 5000 --save-full /absolute/new-step.json
```

Replace every example ref/selector with actual observed evidence. `--params` uses
existing protocol fields: `ref` or `selector`; `key` for press; `value` for fill;
`values` for select; `source`, `target`/`delta`, `mode` for drag; `url` for navigate.
Supported actions are click, press, fill, hover, select, drag, scroll-to, wheel and
navigate. No shell or script is executed. Session, tab, context, `--observation` and
`--expect` are CLI flags; `--depends-on` is for strict policy only. Unknown fields and conflicting targets fail before the action.
Each command authorizes one action, never a sequence of decisions.

Read `action`, `readiness`, and `post` separately. `post.context_id` is the current
control context; it remains reusable for target-policy DOM actions. `post.observation_id`
identifies the strict baseline and `post.observation` is the resulting VOM. `ok` means the
requested stages completed, not that a reservation/order succeeded. Verify the
actual form/values before declaring completion. With no `--until-visible`, the
returned state can still be intermediate; no readiness is claimed.

Use a positive signal that was not already visible, such as a known newly opened
panel. The selector's visibility is not a transition detector, and the existing
wait API checks its first match. Do not use a broad selector that can match an
unrelated visible node. A missing target consumes only the bounded wait budget
(1–25000 ms), then returns the latest state with `ok:false` and a nonzero exit;
inspect it for an unexpected login/error dialog. Do not repeat the action because
the wait timed out. Action errors, including unknown effects, stop the step and
are preserved without retry or follow-up input. Cancellation/user stop during
waiting ends the step. Sync alone can recover up to three times using the existing
readonly `--settle` rules. A human hold returns no context and is not success.

The wait and sync stay on the action's actual tab. Popup/new-tab workflows require
explicit inspection and selection; `step` does not follow an arbitrary active tab.
A saved step contains its action result even if a later wait/sync fails. Output
paths are checked before action; a publish failure is reported alongside the
action result, never as evidence that the action did not occur.

## Several decided actions

Under target policy, send supported actions already decided from one sync, such as
a form's fields or a report's filters, together with `plan` when they can share one
context. `plan` runs them in order and then synchronizes, so one model turn replaces
one turn per action. Use separate calls in the cases below.

```sh
bsk plan -- fill @e3 'Ada Lovelace' select @e4 ZJ click @e6
```

After `--` (or one action per line with `bsk plan --stdin <<'EOF'`), use
`fill TARGET VALUE`, `select TARGET VALUE` (one value), `press TARGET KEY`,
`wheel TARGET DELTA_Y`, `drag SOURCE TARGET`, or
`click|hover|scroll-to|scroll|wait-for-element|wait TARGET`.
Targets are observed refs or CSS selectors. `wait-for-element` waits for
visibility. Quote values and selectors with spaces as single shell arguments.
Put plan options before `--`. Use `--steps` JSON (or `--steps -` from stdin)
for other action fields, multiple select values, or per-step conditions.
For lightweight shell chaining with 1-line receipts, you can also run
`bsk fill @e3 'Ada Lovelace' && bsk select @e4 ZJ && bsk click @e6 && bsk sync`.

```sh
bsk plan --session SID --context CURRENT --until-visible '#summary' --steps '[
  {"action":"fill","ref":"e3","value":"Ada"},
  {"action":"select","ref":"e4","values":["ZJ"]},
  {"action":"wait-for-element","selector":"#city option[value=HZ]","state":"attached"},
  {"action":"select","ref":"e5","values":["HZ"],"expect":[{"target":"@e4","field":"value","equals":"ZJ"}]},
  {"action":"click","ref":"e6"}
]'
```

A step is `action` plus the fields `step --params` takes for it, and optional `expect`.
Actions are click, fill, select, press, hover, scroll-to, wheel and drag, plus
`wait-for-element` (`ref` or `selector`, `state`, `timeout_ms`) for a condition later steps
need. A plan holds up to 20 steps; split longer sequences into batches and inspect
each batch's returned state before continuing. Every step passes the same control,
target and `expect` checks as its own command, immediately before its input.

- Include only what is already decided. A step that depends on what an earlier step
  reveals, or on a page that an earlier step replaces, belongs in the next call.
- The first step that does not complete stops the plan, nothing is retried, and completed
  steps stay done: a plan is not a transaction. Read `completed`, `stopped` (with its
  `effect_state`) and `not_run`, then replan from `post`, which is omitted after a stop
  request, a native dialog, a timeout or a lost connection. Never repeat a step whose
  `effect_state` is `unknown`, or that reported `dialog_pending`.
- Send an irreversible action such as submit or pay in its own call after reading the
  state, unless `expect` on that step protects the facts it depends on.
- Only the first step may be untargeted, and it needs `--observation`. Before another
  untargeted action, sync and inspect the page again. Navigation, scripts and actions
  not supported by `plan` (such as focus and blur) run in separate calls.
- Under strict policy, use one action followed by sync; do not batch inputs into a
  plan, because each context authorizes only one action.

## View existing evidence locally

Save the complete reply before display folding. The optional `--match-text` on
`step` or `cooperate sync` only folds plain stateless numbered fallback buttons
outside matching windows; business text, named/stateful controls and complete
forms/dialogs remain visible. Use `view --find` for general literal text search,
or read a different portion without another browser capture or a new ref map:

```sh
bsk view /absolute/new-step.json --find 'known label' --line-count 80
bsk view /absolute/new-step.json --start-line 200 --line-count 80
```

`view` performs zero browser calls. It marks output `historical:true`, reports
all literal matching line numbers (including duplicates), the shown line range,
local omissions and original truncation. It returns `source_context_id`, never
an actionable `context_id`. A no-match is not proof of absence from the live page.
A cache cannot recover content missing from the original capture. Prefer an
uncapped capture for large pages, then local views (`view` accepts saved `step`,
`cooperate sync`, or `bsk sync --full --json` files); changing `--max-tokens` on a later
sync invalidates cached VOM reuse and triggers `baseline_reason: "token_budget_changed"`.

### Avoid repeating a page you already hold

CLI `open`, `sync`, `step` and `plan` default to `--compact`. Use `--full`
(or `--no-compact`) for the previous expanded JSON format. `open` and `sync`
write any page once in `observation.text` by default. Their top-level `vom`
alias requires `--full`. Use `bsk sync --save-full new.json` to save a page for `view`.

Long pages first fold standalone plain text and oversized navigation/footer/sidebar
(`complementary`) chrome outside `main` (preserving `main`, `search`, `form`, `dialog`,
`alert`, `status` regions) past a soft 4 KiB display budget; if interactive or
structural lines still exceed 6 KiB, the preview prioritizes urgent dialogs/alerts
and `<main>` content (forms, head, and tail) before compact edge slices of global
header and footer chrome. Kept controls retain their parent context.
The cap also applies to fresh page observations after navigation (including
`bsk snapshot` and `bsk observe`). Human receipts print
`[presentation truncated=true complete=false ...]` and `step`/`plan` set
`post.presentation.filtered` and `post.observation.truncated`. Never use a
partial preview as a patch baseline. Keep using plain `bsk sync` for compact
`@vom-diff 1` updates. Use `bsk sync --find '<text>'` to locate omitted refs in
the synchronized page and `bsk read` or `extract` for targeted data lookups.
Search is case-insensitive and includes ancestors and four nearby lines by
default. Repeat `--find` for alternatives or adjust `--context-lines`.
A hit includes the 1-based `first_match_line`. Narrow broad searches instead
of repeating `--full`. Human searches stay within 8 KiB.

Human `open` and `sync` limit the entire receipt to 12 KiB. When an expanded
page exceeds 8 KiB, even `--full`, `--no-compact` and `--max-tokens 0` show a
sampled line index. Human `observe` and `snapshot` share the same expansion limit.
The index samples up to 2 KiB of landmarks. For lists, articles and ranked rows
it can also show the first named link per item, up to 8 KiB in total.
`list_links` counts detected links in this capture. It cannot establish the
number of records on a site. For complete rows use `bsk extract discover` and
`extract list` or `extract table`, then verify pagination and coverage.
The numbers before `|` are local to the current VOM capture. A subsequent
`sync` gets a live page, which may differ from a cursor or hover capture.
Use `observe --json` or `snapshot --json` for the original machine-readable result.
Only `@eN` identifies an element. To inspect an area, use
`bsk sync --start-line 420 --line-count 20` (default 100 lines, maximum 2000,
up to 8 KiB). Follow the returned `next` command. Each call syncs the live
page, so search again if the page changes. A single oversized line is marked
`line_clipped=true`.

For a stable copy, use `bsk sync --save-full new.json --find 'needle'`, then
`bsk view new.json --start-line 420 --line-count 20`. The file must be new.
It contains the synchronized observation before filters or display limits and
may contain sensitive page text. A positive `--max-tokens` still limits the
capture. Zero disables the capture budget. Scripts that need expanded output
can use `--full --json`, which also lifts the search limit. Keep that output
out of the model context.

Under `target` policy, when a same-document `baseline` reply on `bsk step`,
`bsk plan`, or human `bsk sync` changes only part of the page (for example,
checking a filter, updating a badge, or appending list items), the daemon
computes an incremental VOM diff (`@vom-diff 1`, strategy `incremental_diff`)
against the previous complete observation while keeping the full new VOM in the
tab cache. `post.obs` and `post.ctx` expose the short aliases alongside
`post.observation_id` and `post.context_id`. Save the latest baseline with
`bsk sync --save-full new.json`.

Inspect action results and `post` separately. Use `post.obs` with
`--observation` for the next untargeted action. Successful readiness waits
still use compact post-action replies. If a wait fails, inspect the preview
and the wait result. `--save-full` writes the complete receipt before the
default stdout preview. To retrieve more page evidence after an action, use
`bsk sync --find '<text>'` on the same tab or `bsk view <saved-file>`.

For `sync` and the `post` of `step` or `plan`, reuse a page only if you hold
the preceding complete, unfiltered observation for this session and tab.
Match both predecessor IDs in JSON. If `vom_omitted=true`, retain the old
text. For `kind: "delta"` with `observation_patch.lines`, verify each
1-based line against `previous` before replacing it with `text`. Keep the
new context and observation IDs. On mismatch, incomplete evidence or a
missing baseline, run `bsk sync --save-full new.json`. For MCP, compact output remains
opt-in via `bsk_session` with `action=sync` and `compact=true`.

To carry a saved baseline through an unchanged sync:

```sh
bsk cooperate sync --session SID --baseline /absolute/new-step.json \
  --save-full /absolute/new-sync.json
```

`step` accepts the same `--baseline`. Reuse requires an exact predecessor context,
the same session and tab, complete activity history, `kind:unchanged` and no field
changes. The CLI adds the existing VOM to that reply and marks its original capture
context with `observation_origin.kind:reused`. The newly issued context still comes
only from the live sync. Mismatches, field deltas, filtered files and missing history
do not reuse the cached text; inspect the returned state. A new baseline always wins.

Under target policy a sync may also answer `kind:delta` with `observation_patch.lines`
when the only page activity since the predecessor replaced visible text in place.
`changes` then lists each `kind:text` replacement with its `previous_value`, `value`
and the 1-based VOM `lines` it touched, and `previous_observation_id` names the exact
version the patch applies to. With `--baseline` pointing at that version the CLI applies
the patch, saves the merged observation through `--save-full`
(`observation_origin.kind:merged`, `cache_reuse.reason:exact_text_delta_predecessor`)
and leaves the page text out of stdout (`cache_reuse.observation:saved`); read it with
`view`. Chain the next sync from the newly saved file. Without the exact predecessor
nothing is merged. Apply the line patch or save a fresh baseline with `bsk sync --save-full new.json`.

Anything the extension cannot express as such a patch returns a fresh `baseline` with
a `baseline_reason`, for example `structure_changed`, `refs_replaced`, `frame_replaced`,
`focus_changed`, `human_activity`, `text_log_gap`, `text_outside_observation`,
`text_ambiguous`, `token_budget_changed` or `token_budget_shift`. Pass the same
`--max-tokens` on `step` and `plan` as well as `sync` across calls you want patched.
Pages with child frames, and text inside controls, headings, labels, form fields, table rows or list items, always take the baseline path.

For readonly date pickers, click to open the picker instead of filling it. If VOM
exposes only a containing control, inspect that observed ref with `get-html --ref`
and use an unambiguous selector found there. Read another part of an existing file
before capturing the page again. These are general control patterns, not site rules.

For performance comparisons, count tool invocations, underlying RPCs and full
baseline returns separately. `step.rpc_calls` includes action/wait/sync, while
`view.browser_calls` is zero. Guard-internal captures are not measured by these
counts. Include recovery and model/tool round trips in wall time; report setup,
compilation, diagnostic export and human waiting separately.
