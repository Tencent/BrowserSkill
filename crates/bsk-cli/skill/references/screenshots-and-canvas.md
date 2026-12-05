# Screenshots and Canvas

```sh
bsk screenshot --session <id> --out viewport.png
bsk screenshot --session <id> --ref @e3 --out element.png --json
bsk screenshot --session <id> --full-page --out page.png
bsk screenshot --session <id> --full-page --scope current --out loaded.png
bsk pdf --session <id> --out page.pdf --paper A4 --landscape --background
bsk snapshot --session <id> --mhtml --out page.mhtml
```

Screenshots return a local PNG path; view the image to interpret it. `--out`
replaces an existing file; omitting it uses a temporary path. `--json` includes
dimensions and byte size. `--ref` and `--full-page` cannot be combined.

For a searchable or self-contained archive of a logged-in page, use read-only
`bsk pdf` (`--paper A4|Letter`, `--landscape`, `--background`, `--out`; MCP:
`bsk_inspect` with `action: "pdf"`) or `bsk snapshot --mhtml --out page.mhtml`
(MCP: `bsk_inspect` with `action: "snapshot", mhtml: true, out: "..."`). Both
write atomically and return `{ tab_id, format, path, byte_size }` in JSON mode.

Full-page mode scrolls an ordinary webpage and restores its position/styles.
The default `--scope follow` follows appended content. Use `--scope current` when
capturing the currently loaded range is requested: it stops at the initial document
height, even if a loading indicator remains. Later content below that boundary is
excluded; report this range rather than claiming all feed entries were loaded.
Use a session-controlled tab and stable viewport; `--tab-id` targets a tab without
selecting it or focusing the window. Switching to another tab does not cancel
capture; navigation, loss of control or a debugger reconnection does.
Internal browser pages, the Web Store, nested scrolling
panels and virtualized lists are unsupported. Capture/encoding defaults to 2m;
`--timeout 5m` extends it only in full-page mode. Allow the shell enough time for
capture plus transfer. Respect cancellation; do not blindly retry endless pages
or substitute a viewport image when an older extension rejects full-page capture.
Use matching CLI/extension builds. Ctrl-C cancels; failed full-page captures save
no partial image. A `loading_stalled` error means the bottom kept a loading
indicator without height growth for 30s; do not simply increase the deadline.
Choose `current` only when that range satisfies the request. A `user_cancelled`
error means user input stopped capture. For other failures follow the returned
reason and hint; do not work around them by editing the page or stitching screenshots.

For `@eN canvas [visual:screenshot]`, observe returns text, not pixels. Screenshot
that ref when its contents matter; never infer Canvas controls or names from
nearby labels. If images cannot be received/understood, explain the limitation,
ask for an image-capable model when needed, and continue with available semantics.

For a target-policy Canvas click, retain `context_id` and `observation_id` from sync,
then observe and screenshot the visual ref. Retain that screenshot's `capture_id`:

```sh
bsk click @e3 --capture <capture-id> --image-x <x> --image-y <y> --session <id> \
  --context <context-id> --observation <sync-observation-id>
```

Use ORIGINAL PNG coordinates and dimensions, not resized display/viewport pixels.
The strict baseline is the sync's observation, not the newer observe response's token.
Supplementary observe/screenshot calls do not replace that baseline. Captures are single-use,
expire after 2m, and are invalidated by another observe/snapshot/continuation or a newer
screenshot of that ref, even when DOM refs are stable. With
`capture_unavailable`, the image is view-only: observe and screenshot again before
clicking. Counts 1/2, buttons and modifiers work; Canvas fill, IME, drag, hover
and HTML extraction do not. Repainting is allowed; changed identity/geometry/hit
targets are rejected. Verify the result, using DOM refs for revealed controls;
inspect `effect_state=unknown` before retrying with a new capture.
