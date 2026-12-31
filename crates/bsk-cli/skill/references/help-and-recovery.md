## Human steps and recovery

With help enabled, request help for login, CAPTCHA, OTP, payment confirmation,
consent, or after two attempts make no progress:

```sh
bsk request-help --session <id> --prompt "Please complete sign-in" --target @e3
```

Use a precise prompt and fresh targets; omit `--target` when no control fits.
Use completion criteria only for a clear, stable success signal. `all` and `any`
support at most eight conditions in total. For URL completion, `url_matches`
accepts RE2-compatible regular expressions of at most 128 characters. A compiled
pattern may contain at most 4096 instructions, and all URL-regex conditions together
at most 8192, counting repeated patterns each time. Invalid or over-budget patterns
return `invalid_params` before help starts. URL conditions do not auto-complete on URLs
longer than 8192 characters;
the user can still finish the help request manually. Empty, null, and omitted
`url_matches` values impose no URL-regex condition.

RE2 rejects JavaScript patterns such as `\u0061`, `a{1001}`, `[^]`, lookahead,
lookbehind, and backreferences. Some accepted patterns differ in meaning: `\a`
is a control character in RE2 rather than `a`, and RE2's `\s` does not include
Unicode whitespace. Rewrite patterns in RE2 syntax; use `url_contains` when a
substring is enough.

| Result | Next step |
| --- | --- |
| Help `continued` / `completed` | Observe again, then resume with fresh refs. |
| Help `cancelled` / `timed_out` | Respect rejection or the blocker; do not repeat the request. |
| Help `disabled` | No human action was confirmed. Re-observe and follow the disabled-help rules below. |
| Stale ref or target failure | Inspect the live target and choose the appropriate action. A missing, hidden or covered target is not evidence of human takeover. |
| `precondition_failed` | Compare `target`, `field`, `expected` and `actual`, then reconsider the decision. A new context does not make the expected value true. |
| Control revoked | Wait while the person is active, then sync and reconcile completed steps. |
| Unknown tab/session | List current tabs/sessions; never guess IDs or use another task's session. |
| Timeout or unknown effect | Inspect current state before retrying; the action may already have happened. |
| `fill_value_mismatch` | Read the field: formatting may still satisfy the request. Correct only a remaining difference; no blind refill or immediate handoff. |
| Unsupported operation | Use available capabilities; suggest updating only if the missing feature is needed. |
| `enhanced_mode_required` (Firefox) | The daemon initiates user confirmation (returning `enhance_id` in error data). Run `bsk browser enhance --wait` (or MCP `bsk_session` `action=browser_enhance`, `wait=true` with `enhance_id`), then run `bsk sync` (old `@eN` refs are invalidated after restart) and retry. |
| `browser_restarted` (`not_found`) | Firefox restarted (enhanced mode or restore-normal); run `bsk sync` / `observe` to acquire fresh refs before retrying. |
| `enhance_declined` / `enhance_unsupported` / `restart_blocked` | Respect user refusal or environment restriction; continue with standard-mode capabilities or report the blocker. |
| `download_path_mismatch` | The browser completed the download outside BrowserSkill's transfer directory, so `bsk download` did not produce `--out`. The browser file is left in place; find it in the Downloads list and decide whether to use or remove it before retrying. A download manager such as Chrono may have overridden the filename suggestion; when one is present, disable or pause its renaming or download takeover. The browser may also have rejected the suggested filename or used a different save location; check both before retrying. Retry only if `--out` is still needed. |

If both extensions suggest a name, updating or reinstalling BrowserSkill after
the other extension can make BrowserSkill's folder suggestion win. This changes
which extension wins the conflict; a later update to the other extension may
reverse it.

Navigation alone (including deprecated help outcome `navigated`) is not completion.
For other errors, follow the returned hint and inspect the current state.

**Help disabled:** do not request help or re-enable it. Use existing login state,
authorized inputs and viable alternatives; disabling help adds no permission and
does not remove borrow confirmation or host restrictions. Where authorized, a
vision-capable model may attempt graphical verification. Phone-only QR scans,
face verification, missing SMS codes or image-only tasks for a text-only model
may remain blocked. Report a specific blocker only when inputs/capabilities are
missing or viable approaches are exhausted; continue independent work. Do not loop
on identical failures, repeat unknown effects or switch backends to bypass limits.
On an unrecoverable failure, report the blocker and stop the owned session.

For observation_changed while gathering data on a changing page, use the fixed
read/extract path (`bsk_inspect` action=read/extract in MCP). Do not resubmit
arbitrary evaluate in a sync loop. When a script is still needed, state what it
relies on (`--expect`, or `--depends-on` under strict policy) so only that is
checked; `evaluate --unverified` is the last resort when that cannot be stated
([scripts](cooperation.md#scripts)). A refusal is known to have no effect only
when effect_state=none; unknown results still require application inspection.

In MCP, handle human/dialog/control flows via `bsk_assist` (`request_help`, `dialog_status`, `dialog_accept`, `dialog_dismiss`, `emulate`, `operation_await`, `operation_cancel`), borrow or return user tabs via `bsk_tabs` (`borrow`, `return`), and resolve uncertain WAL effects via `bsk_ledger` (`status`, `resolve`).
