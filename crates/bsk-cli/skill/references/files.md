# Upload and download

```sh
bsk upload @e3 --file ./report.pdf --session <id>
bsk download @e3 --out ./report.pdf --session <id>
```

Upload discloses the file to the site; download accepts site-controlled bytes.
Use agent-local paths, not browser-internal staging paths.

- Default upload (`--mode input`) accepts either the observed `@eN` ref of the
  visible upload button/label (preferred — clicks the trigger and intercepts
  hidden `input[type=file]` choosers such as Layui/Upload widgets, including
  inside iframes) or a `--selector` / ref targeting `input[type=file]` directly
  (assigns files without clicking, even when `display: none`).
- If `reason=file_input_not_activated` and `effect_state=none`, re-observe. Try
  `--mode drop` once only on a clear attachment target such as a drop zone or
  composer, never whitespace or an ambiguous container. Otherwise follow
  [human-help rules](help-and-recovery.md). There is no automatic fallback between mechanisms.
- Never retry or switch upload modes for `effect_state=unknown` or `committed`.
  A successful drop proves dispatch, not site acceptance; observe the attachment.
- Uploaded files are staged only for the current session. Closing the session
  deletes the staged bytes, so a form that still shows the file name fails to
  submit with `net::ERR_FILE_NOT_FOUND`. Submit the form, or re-select the files
  from their agent-local paths, before closing the session. After a successful
  CLI upload the same note is printed to stderr unless `--quiet` is set.
- Download refuses overwrite by default; add `--overwrite` only when replacement
  is intended. Consult each command's help for other flags.
- For download directory conflicts with other extensions, see
  [human steps and recovery](help-and-recovery.md).

Remote upload/download are unsupported. In MCP, call `bsk_interact` with `action: "upload"` or `"download"` (`out`, `overwrite`).
