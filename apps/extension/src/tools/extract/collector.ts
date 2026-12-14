import type { CollectorOptions, RawCapture, RawCell, RawRow, RawTarget } from "./types";

/**
 * Runs in an isolated renderer world. Keep all runtime helpers inside this
 * function: its source is sent to CDP, without caller-provided JavaScript.
 * It never dispatches input, scrolls, fetches, or changes the page DOM.
 */
export function collectExtractDom(this: Element, options: CollectorOptions): RawCapture {
  const result: RawCapture = {
    frame_url: document.URL,
    title: document.title,
    captured_at: new Date().toISOString(),
    rows: [],
    items: [],
    item_sources: [],
    targets: [],
    truncated: false,
    warnings: [],
    omitted_rows: [],
  };
  const started = performance.now();
  let work = 0;
  let textBytes = 0;
  const encoder = new TextEncoder();
  const tableSelector = 'table,[role="table"],[role="grid"],[role="treegrid"]';
  const listSelector = 'ul,ol,[role="list"]';
  const sensitiveInputSelector =
    options.sensitive ??
    'input[type="password"],input[type="hidden"],[data-bsk-record-password],[autocomplete~="current-password" i],[autocomplete~="new-password" i],[autocomplete~="one-time-code" i],[autocomplete^="cc-" i],[autocomplete*=" cc-" i]';
  const overlaySelector =
    options.overlaySelector ?? "[data-bsk-overlay],[data-bsk-overlay-host],browser-skill-overlay";
  const hiddenSubtrees = new WeakMap<Element, boolean>();
  const styles = new WeakMap<Element, CSSStyleDeclaration>();
  const styleOf = (element: Element) => {
    let style = styles.get(element);
    if (!style) {
      style = getComputedStyle(element);
      styles.set(element, style);
    }
    return style;
  };
  const fail = (reason: string, message: string): never => {
    throw new Error(`${reason}: ${message}`);
  };
  const consume = (value: string) => {
    // Bound allocation before UTF-8 encoding a page-controlled string.
    if (value.length > options.max_bytes - textBytes)
      fail("extract_limit", "Text byte budget exceeded");
    textBytes += encoder.encode(value).length;
    if (textBytes > options.max_bytes) fail("extract_limit", "Text byte budget exceeded");
  };
  // Scale traversal work with the requested table shape. A cell costs a few
  // steps; the time budget remains the backstop for pathological documents.
  const workLimit = Math.min(
    5_000_000,
    100_000 + options.max_rows * (options.max_columns * 6 + 48),
  );
  const tick = () => {
    if (++work > workLimit) fail("extract_limit", "DOM traversal budget exceeded");
    if (work % 64 === 0 && performance.now() - started > options.timeout_ms)
      fail("extract_limit", "DOM collection deadline exceeded");
  };
  const closedDetailsContent = (element: Element): boolean => {
    const parent = element.parentElement;
    return (
      parent instanceof HTMLDetailsElement &&
      !parent.open &&
      element !== parent.querySelector(":scope > summary")
    );
  };
  // `[hidden]` is only a UA-stylesheet default, so the attribute says nothing
  // about what actually renders: author CSS can restore the box, from an inline
  // declaration or from any stylesheet rule. Chromium has already resolved that
  // cascade by the time we read computed style, which makes the display check
  // below the authority. hidden="until-found" is the exception, because its
  // hiding is content-visibility rather than display.
  const isSubtreeHidden = (node: Element): boolean => {
    const cached = hiddenSubtrees.get(node);
    if (cached !== undefined) return cached;
    const chain: Element[] = [];
    let current: Element | null = node;
    let value = false;
    while (current) {
      tick();
      const known = hiddenSubtrees.get(current);
      if (known !== undefined) {
        value = known;
        break;
      }
      chain.push(current);
      const style = styleOf(current);
      // Chromium ignores content-visibility on ordinary inline, boxless and
      // non-cell table boxes. Keep their rendered contents extractable.
      if (
        current.getAttribute("hidden") === "until-found" ||
        current.hasAttribute("data-bsk-overlay") ||
        current.hasAttribute("data-bsk-overlay-host") ||
        current.tagName.toLowerCase() === "browser-skill-overlay" ||
        closedDetailsContent(current) ||
        style.display === "none" ||
        (style.contentVisibility === "hidden" &&
          !/^(inline( list-item)?|contents|(?:inline-)?table|table-(caption|row|row-group|header-group|footer-group|column|column-group)|ruby(-.*)?)$/.test(
            style.display,
          )) ||
        (style.visibility === "collapse" &&
          /^table-(row|row-group|header-group|footer-group|column|column-group)$/.test(
            style.display,
          )) ||
        style.opacity === "0"
      ) {
        value = true;
        break;
      }
      current =
        current.assignedSlot ??
        current.parentElement ??
        ((current.getRootNode() as ShadowRoot).host || null);
    }
    for (const item of chain) hiddenSubtrees.set(item, value);
    return value;
  };
  const childrenOf = (element: Element, includeClosedDetails = false): ArrayLike<Node> => {
    if (element instanceof HTMLSlotElement) return element.assignedNodes({ flatten: true });
    if (element instanceof HTMLDetailsElement && !element.open && !includeClosedDetails) {
      const summary = element.querySelector(":scope > summary");
      return summary ? [summary] : [];
    }
    return element.shadowRoot?.childNodes ?? element.childNodes;
  };
  const isVisibilityHidden = (element: Element): boolean =>
    ["hidden", "collapse"].includes(styleOf(element).visibility);
  const hiddenContent = new WeakMap<Element, boolean>();
  const isHidden = (root: Element): boolean => {
    const known = hiddenContent.get(root);
    if (known !== undefined) return known;
    // Unlike display:none, visibility can be restored by descendants. Keep a
    // container when any of its composed descendants can still render.
    const stack: { element: Element; exit?: boolean }[] = [{ element: root }];
    while (stack.length) {
      const { element, exit } = stack.pop()!;
      if (hiddenContent.has(element)) continue;
      tick();
      if (isSubtreeHidden(element)) {
        hiddenContent.set(element, true);
        continue;
      }
      if (!isVisibilityHidden(element)) {
        hiddenContent.set(element, false);
        continue;
      }
      const children = childrenOf(element);
      if (exit) {
        let hidden = true;
        for (let index = 0; index < children.length; index++)
          if (hiddenContent.get(children[index] as Element) === false) hidden = false;
        hiddenContent.set(element, hidden);
        continue;
      }
      stack.push({ element, exit: true });
      for (let index = children.length - 1; index >= 0; index--)
        if (children[index] instanceof Element) stack.push({ element: children[index] as Element });
    }
    return hiddenContent.get(root)!;
  };
  // SVG text renders only from these elements; title, desc, defs, etc. do not.
  const renderedSvg = new Set([
    "svg",
    "g",
    "a",
    "switch",
    "text",
    "tspan",
    "textPath",
    "foreignObject",
  ]);
  const caseLocales = new WeakMap<Element, string>();
  const caseLocaleOf = (element: Element): string => {
    const chain: Element[] = [];
    let current: Element | null = element;
    let locale = "";
    while (current) {
      tick();
      const known = caseLocales.get(current);
      if (known !== undefined) {
        locale = known;
        break;
      }
      chain.push(current);
      const language =
        current.getAttribute("lang") ??
        current.getAttributeNS("http://www.w3.org/XML/1998/namespace", "lang");
      if (language !== null) {
        // Use supported casing locales, with Unicode's default mapping for
        // unknown/invalid tags rather than the browser's UI locale.
        locale = /^(tr|az|lt|el)(?:-|$)/i.exec(language)?.[1].toLowerCase() ?? "";
        break;
      }
      // Follow the rendered ancestry for slotted elements.
      current =
        current.assignedSlot ??
        current.parentElement ??
        ((current.getRootNode() as ShadowRoot).host || null);
    }
    for (const item of chain) caseLocales.set(item, locale);
    return locale;
  };
  const caseText = (value: string, parent: Element): string => {
    const transform = styleOf(parent).textTransform;
    if (transform !== "uppercase" && transform !== "lowercase") return value;
    const locale = caseLocaleOf(parent);
    if (transform === "uppercase")
      return locale ? value.toLocaleUpperCase(locale) : value.toUpperCase();
    return locale ? value.toLocaleLowerCase(locale) : value.toLowerCase();
  };
  const text = (root: Element): string => {
    if (isSubtreeHidden(root)) return "";
    const pieces: string[] = [];
    // Charge only emitted text, so collapsed template whitespace is free.
    const push = (value: string) => {
      consume(value);
      pieces.push(value);
    };
    let pendingSpace = false;
    let pendingBreak = false;
    let lineStart = true;
    const emit = (value: string) => {
      if (!value) return;
      if (pendingBreak && !lineStart) push("\n");
      else if (pendingSpace && !lineStart && !value.startsWith("\n")) push(" ");
      pendingSpace = false;
      pendingBreak = false;
      push(value);
      lineStart = value.endsWith("\n");
    };
    const newline = () => {
      push("\n");
      pendingBreak = false;
      pendingSpace = false;
      lineStart = true;
    };
    const append = (value: string, whiteSpace: string) => {
      if (["pre", "pre-wrap", "break-spaces"].includes(whiteSpace)) {
        emit(value.replace(/\r\n?/g, "\n"));
        return;
      }
      const lines = whiteSpace === "pre-line" ? value.replace(/\r\n?/g, "\n").split("\n") : [value];
      for (const [index, line] of lines.entries()) {
        if (index) newline();
        const collapsed = line.replace(/[ \t\r\n\f]+/g, " ");
        if (collapsed.startsWith(" ")) pendingSpace = true;
        emit(collapsed.replace(/^ +| +$/g, ""));
        if (collapsed.endsWith(" ")) pendingSpace = true;
      }
    };
    type TextVisit = { node: Node; parent: Element; visible: boolean; exit?: boolean };
    const stack: TextVisit[] = [{ node: root, parent: root, visible: !isVisibilityHidden(root) }];
    while (stack.length) {
      const { node, parent, visible, exit } = stack.pop()!;
      if (node !== root) tick();
      if (exit) {
        pendingBreak = true;
        pendingSpace = false;
        continue;
      }
      if (node.nodeType === Node.TEXT_NODE) {
        if (visible) append(caseText(node.nodeValue ?? "", parent), styleOf(parent).whiteSpace);
        continue;
      }
      if (!(node instanceof Element)) continue;
      if (
        isSubtreeHidden(node) ||
        (node instanceof SVGElement && !renderedSvg.has(node.localName)) ||
        node.matches(`script,style,template,noscript,${sensitiveInputSelector}`) ||
        (node !== root && node.matches(tableSelector))
      )
        continue;
      const nodeVisible = !isVisibilityHidden(node);
      if (node.tagName === "BR") {
        if (nodeVisible) newline();
        continue;
      }
      const style = styleOf(node);
      const block =
        node !== root &&
        /^(block|flow-root|list-item|flex|grid|table|table-row|table-caption)( |$)/.test(
          style.display,
        );
      if (block) {
        pendingBreak = true;
        pendingSpace = false;
        stack.push({ node, parent, visible: nodeVisible, exit: true });
      }
      if (node instanceof HTMLInputElement) {
        if (nodeVisible && !["checkbox", "radio", "file", "image"].includes(node.type))
          append(caseText(node.value, node), "pre-wrap");
        continue;
      }
      if (node instanceof HTMLTextAreaElement) {
        if (nodeVisible) append(caseText(node.value, node), "pre-wrap");
        continue;
      }
      if (node instanceof HTMLSelectElement) {
        if (!nodeVisible) continue;
        for (const [index, option] of Array.from(node.selectedOptions).entries()) {
          tick();
          if (index) newline();
          // `label` is the rendered option text and already falls back to the
          // text content in a browser; read it explicitly for DOM
          // implementations that do not expose the property, and case it like
          // every other rendered leaf.
          append(caseText(option.label ?? option.textContent ?? "", option), "normal");
        }
        continue;
      }
      const children = childrenOf(node);
      for (let index = children.length - 1; index >= 0; index--)
        stack.push({ node: children[index], parent: node, visible: nodeVisible });
    }
    return pieces.join("");
  };
  const ariaSpan = (cell: Element, name: string, allowZero = false) => {
    const value = cell.getAttribute(name);
    if (value === null) return 1;
    const number = Number(value);
    if (/^\d+$/.test(value) && Number.isSafeInteger(number) && number >= (allowZero ? 0 : 1))
      return number;
    result.warnings.push(`invalid_${name}`);
    return 1;
  };
  const positions = new WeakMap<Element, number>();
  const siblings = new WeakMap<ParentNode, { last: Element | null; counts: Map<string, number> }>();
  const positionOf = (node: Element): number => {
    const known = positions.get(node);
    if (known !== undefined) return known;
    const parent = node.parentNode as ParentNode | null;
    if (!parent) return 1;
    let scan = siblings.get(parent);
    if (!scan) {
      scan = { last: null, counts: new Map() };
      siblings.set(parent, scan);
    }
    // Scan each parent's prefix once, without visiting an unneeded suffix.
    for (
      let child = scan.last ? scan.last.nextElementSibling : parent.firstElementChild;
      child;
      child = child.nextElementSibling
    ) {
      tick();
      const count = (scan.counts.get(child.tagName) ?? 0) + 1;
      scan.counts.set(child.tagName, count);
      positions.set(child, count);
      scan.last = child;
      if (child === node) return count;
    }
    return fail("extract_target_stale", "The row is no longer attached to its parent");
  };
  const select = (root: ParentNode, selector: string): NodeListOf<Element> => {
    try {
      return root.querySelectorAll(selector);
    } catch {
      return fail("extract_selector_invalid", `Invalid CSS selector: ${selector}`);
    }
  };
  const isOverlayElement = (element: Element): boolean =>
    element.hasAttribute("data-bsk-overlay") ||
    element.hasAttribute("data-bsk-overlay-host") ||
    element.tagName.toLowerCase() === "browser-skill-overlay" ||
    Boolean(element.closest(overlaySelector));
  const selectAcrossOpenShadowRoots = (root: ParentNode, selector: string): Element[] => {
    const matches: Element[] = [];
    for (const node of select(root, selector)) {
      if (!isOverlayElement(node)) matches.push(node);
    }
    const roots: ParentNode[] = [root];
    while (roots.length) {
      const currentRoot = roots.pop()!;
      const walker = document.createTreeWalker(currentRoot, NodeFilter.SHOW_ELEMENT);
      for (
        let el = walker.nextNode() as Element | null;
        el;
        el = walker.nextNode() as Element | null
      ) {
        tick();
        if (isOverlayElement(el)) continue;
        if (el.shadowRoot) {
          for (const node of select(el.shadowRoot, selector)) {
            if (!isOverlayElement(node)) matches.push(node);
          }
          roots.push(el.shadowRoot);
        }
      }
    }
    return matches;
  };
  // Invalid ARIA positions fall back to DOM order with a warning, like spans
  // and counts; only conflicting cells remain structural errors.
  const ariaIndex = (
    element: Element,
    name: string,
    fallback: number,
  ): { value: number; explicit: boolean } => {
    const raw = element.getAttribute(name);
    if (raw === null) return { value: fallback, explicit: false };
    const number = Number(raw.trim());
    if (/^\d+$/.test(raw.trim()) && Number.isSafeInteger(number) && number >= 1)
      return { value: number, explicit: true };
    result.warnings.push(`invalid_${name}`);
    return { value: fallback, explicit: false };
  };
  const ariaCount = (element: Element, name: string): number | undefined => {
    const raw = element.getAttribute(name);
    if (raw === null) return undefined;
    const number = Number(raw.trim());
    if (/^(-1|\d+)$/.test(raw.trim()) && Number.isSafeInteger(number)) return number;
    result.warnings.push(`invalid_${name}`);
    return undefined;
  };
  const locator = (element: Element): string => {
    const segments: string[] = [];
    let node: Element | null = element;
    for (let depth = 0; node && depth < 32; depth++) {
      tick();
      if (node.id) {
        if (node.id.length > 2048) fail("extract_limit", "Locator ID exceeds metadata budget");
        segments.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      const position = positionOf(node);
      segments.unshift(`${node.tagName.toLowerCase()}:nth-of-type(${position})`);
      if (!node.parentElement && (node.getRootNode() as ShadowRoot).host) {
        segments.unshift("::shadow");
        node = (node.getRootNode() as ShadowRoot).host;
      } else node = node.parentElement;
    }
    return segments.join(" > ");
  };
  const stop = (reason: string) => {
    result.truncated = true;
    result.stop_reason = reason;
  };
  const isLimit = (error: unknown): error is Error =>
    error instanceof Error && error.message.startsWith("extract_limit:");
  const limitReason = (error: Error, fallback: string) =>
    error.message.includes("deadline") ? "time_limit" : fallback;
  const omit = (element: Element, fallback: number, attribute: string) => {
    result.omitted_rows!.push(ariaIndex(element, attribute, fallback).value);
    result.warnings.push("hidden_rows_omitted");
  };
  const isPresentational = (element: Element) =>
    ["presentation", "none"].includes(element.getAttribute("role") ?? "");
  // Element Plus, Element UI and antd with a fixed header render one table as
  // two native tables: a header-only table, then a body-only table that
  // scrolls under it. Read such a pair as one table when nothing rendered
  // separates them and their columns line up. A header-only table on its own
  // stays a valid zero-row table.
  type SplitTable = { head: HTMLTableElement; body: HTMLTableElement; gutters: Set<Element> };
  const splitTables = new WeakMap<Element, SplitTable | null>();
  const after = (node: Node): Node | null => {
    for (let current: Node | null = node; current; current = current.parentNode)
      if (current.nextSibling) return current.nextSibling;
    return null;
  };
  const pairSplitBody = (head: Element): SplitTable | null => {
    if (!(head instanceof HTMLTableElement) || isPresentational(head) || !head.rows.length)
      return null;
    for (const row of head.rows) {
      tick();
      if (row.parentElement?.tagName !== "THEAD") return null;
    }
    // The body is the next table, reached through nothing but empty or
    // hidden wrappers.
    let body: Element | undefined;
    for (let node = after(head), visits = 0; node && !body; visits++) {
      tick();
      if (visits === 64) return null;
      if (node instanceof Element) {
        if (node.matches(tableSelector)) body = node;
        else if (isSubtreeHidden(node) || node.matches("script,style,template,noscript"))
          node = after(node);
        else if (
          node.matches("input,select,textarea,button,img,svg,canvas,video,iframe,object,embed")
        )
          return null;
        else node = node.firstChild ?? after(node);
        continue;
      }
      const parent = node.parentElement;
      if (
        node.nodeType === Node.TEXT_NODE &&
        /\S/.test(node.nodeValue ?? "") &&
        parent &&
        !isSubtreeHidden(parent) &&
        !isVisibilityHidden(parent)
      )
        return null;
      node = after(node);
    }
    if (
      !(body instanceof HTMLTableElement) ||
      isPresentational(body) ||
      body.tHead ||
      body.caption ||
      isHidden(head) ||
      isHidden(body)
    )
      return null;
    const first = body.rows[0];
    if (!first?.cells.length) return null;
    let width = 0;
    for (const cell of first.cells) {
      tick();
      if (cell.tagName === "TH") return null;
      width += cell.colSpan;
    }
    // Lay out the header grid. Past the body's columns it may hold one empty
    // column only, which reserves room for the body's scrollbar.
    const gutters = new Set<Element>();
    const covered: number[] = [];
    for (const row of head.rows) {
      let column = 0;
      for (const cell of row.cells) {
        while ((covered[column] ?? 0) > 0) column++;
        const end = column + cell.colSpan;
        if (end > width + 1) return null;
        if (end > width) {
          if (column < width || /\S/.test(cell.textContent ?? "")) return null;
          gutters.add(cell);
        }
        for (; column < end; column++) {
          tick();
          covered[column] = cell.rowSpan || Number.POSITIVE_INFINITY;
        }
      }
      for (let index = 0; index < covered.length; index++) covered[index]--;
    }
    return covered.length < width ? null : { head, body, gutters };
  };
  const splitBodyOf = (head: Element): SplitTable | null => {
    let split = splitTables.get(head);
    if (split === undefined) {
      splitTables.set(head, null);
      split = pairSplitBody(head);
      splitTables.set(head, split);
    }
    return split;
  };
  // Also find the pair from its body table, through the nearest table before it.
  const splitTableOf = (table: Element): SplitTable | null => {
    const split = splitBodyOf(table);
    if (split || !(table instanceof HTMLTableElement) || table.tHead) return split;
    let node: Node | null = table;
    for (let visits = 0; node && visits < 64; visits++) {
      tick();
      if (node.previousSibling) {
        node = node.previousSibling;
        while (node.lastChild && !(node instanceof Element && node.matches(tableSelector))) {
          tick();
          node = node.lastChild;
        }
      } else node = node.parentNode;
      if (node instanceof Element && node.matches(tableSelector)) {
        const pair = splitBodyOf(node);
        return pair?.body === table ? pair : null;
      }
    }
    return null;
  };
  try {
    if (options.anchored && (!this.isConnected || this.ownerDocument !== document))
      fail("extract_target_stale", "The extraction target no longer belongs to this document");
    let root = options.anchored ? this : document.documentElement;
    if (options.selector) {
      const matches = selectAcrossOpenShadowRoots(document, options.selector);
      if (matches.length === 0)
        fail("selector_not_found", "No extraction target matches the selector");
      if (matches.length !== 1)
        fail("extract_target_ambiguous", "The selector must match exactly one container");
      root = matches[0];
    }
    if (options.action === "discover") {
      const stack: Element[] = [root];
      const tables: RawTarget[] = [];
      const lists: RawTarget[] = [];
      // Body tables already listed through their split header table.
      const merged = new Set<Element>();
      let found = 0;
      try {
        while (stack.length) {
          tick();
          const element = stack.pop()!;
          if (isHidden(element)) continue;
          if (
            element.matches(`${tableSelector},${listSelector}`) &&
            !isPresentational(element) &&
            !merged.has(element)
          ) {
            found++;
            const table = element.matches(tableSelector);
            const candidates = table ? tables : lists;
            if (tables.length === 32) {
              stop("target_limit");
              break;
            }
            const split = table ? splitBodyOf(element) : null;
            if (split) merged.add(split.body);
            if (candidates.length < 32) {
              const columns: string[] = [];
              for (const header of select(element, 'th,[role="columnheader"]')) {
                if (columns.length >= 8) break;
                if (
                  header.closest(tableSelector) !== element ||
                  isHidden(header) ||
                  split?.gutters.has(header)
                )
                  continue;
                const role = header.getAttribute("role");
                const scope = header.getAttribute("scope") ?? "";
                const row = header.closest('tr,[role="row"]');
                const columnHeader =
                  role === "columnheader" ||
                  (role !== "rowheader" &&
                    !["row", "rowgroup"].includes(scope) &&
                    (header.closest("thead") !== null ||
                      ["col", "colgroup"].includes(scope) ||
                      !row?.querySelector('td,[role="cell"],[role="gridcell"]')));
                if (columnHeader) columns.push(text(header));
              }
              const caption = element instanceof HTMLTableElement ? element.caption : null;
              const label =
                element.getAttribute("aria-label") ||
                (caption ? text(caption) : "") ||
                element.id ||
                element.tagName.toLowerCase();
              candidates.push({
                kind: table ? "table" : "list",
                name: label.slice(0, 500),
                columns,
                node: element as unknown as { backendNodeId: number },
              });
            }
          }
          const children = childrenOf(element);
          for (let index = children.length - 1; index >= 0; index--)
            if (children[index] instanceof Element) stack.push(children[index] as Element);
        }
      } catch (error) {
        if (!isLimit(error)) throw error;
        stop(limitReason(error, "traversal_limit"));
      }
      result.targets = [...tables, ...lists].slice(0, 32);
      if (!result.truncated && found > 32) stop("target_limit");
      return result;
    }
    // A table named through a wrapper, such as a table component's root
    // element, resolves to the one table inside it.
    const scoped = options.anchored || options.selector !== undefined;
    if (!scoped || (options.action === "table" && !root.matches(tableSelector))) {
      if (scoped && isHidden(root))
        fail("extract_target_hidden", "The extraction container is hidden");
      const matches = selectAcrossOpenShadowRoots(
        root,
        options.action === "table" ? tableSelector : listSelector,
      );
      const merged = new Set<Element>();
      let selected: Element | undefined;
      for (const node of matches) {
        tick();
        if (merged.has(node) || isHidden(node) || isPresentational(node)) continue;
        if (selected)
          fail(
            "extract_target_ambiguous",
            scoped
              ? "The target contains multiple tables; use discover or a narrower selector"
              : "Multiple containers found; use discover or a selector",
          );
        const split = options.action === "table" ? splitBodyOf(node) : null;
        if (split) merged.add(split.body);
        selected = node;
      }
      if (!selected) {
        if (scoped) fail("extract_structure_invalid", "Target is not an HTML or ARIA table/grid");
        fail("selector_not_found", "No extractable container found");
      }
      root = selected!;
    }
    // Read a split pair from its header table, whichever of the two was named.
    const split = options.action === "table" ? splitTableOf(root) : null;
    if (split) root = split.head;
    if (isHidden(root)) fail("extract_target_hidden", "The extraction container is hidden");
    for (const [attribute, field] of [
      ["aria-rowcount", "declared_rows"],
      ["aria-colcount", "declared_columns"],
    ] as const) {
      const count = ariaCount(root, attribute);
      if (count !== undefined) result[field] = count;
    }
    if (options.action === "list") {
      const fields = options.fields ?? [
        { key: "text", name: "Text", selector: ":scope", read: "text" },
        { key: "url", name: "URL", selector: "a[href]", read: "href" },
      ];
      // Walk the rendered composition lazily: selectors and closest() cannot
      // follow assigned slots. Include closed-details content so hidden items
      // still advance source positions and are handled by isHidden()/omit().
      // Nested lists own their own items and default links.
      function* listElements(
        start: Element,
        selector: string,
        includeClosedDetails = false,
      ): Generator<Element> {
        const stack = [{ nodes: childrenOf(start, includeClosedDetails), index: 0 }];
        while (stack.length) {
          const frame = stack[stack.length - 1];
          if (frame.index === frame.nodes.length) {
            stack.pop();
            continue;
          }
          tick();
          const node = frame.nodes[frame.index++];
          if (!(node instanceof Element) || node.matches(listSelector)) continue;
          if (node.matches(selector)) yield node;
          const nodes = childrenOf(node, includeClosedDetails);
          if (nodes.length) stack.push({ nodes, index: 0 });
        }
      }
      const nodes = options.item_selector
        ? select(root, options.item_selector)
        : root.matches(listSelector)
          ? listElements(root, 'li,[role="listitem"]', true)
          : [];
      let sourceRow = 0;
      try {
        for (const item of nodes) {
          tick();
          sourceRow++;
          if (isHidden(item)) {
            omit(item, sourceRow, "aria-posinset");
            continue;
          }
          if (result.items.length === options.max_rows) {
            stop("row_limit");
            break;
          }
          const row: Record<string, string | null> = Object.create(null);
          const position = ariaIndex(item, "aria-posinset", sourceRow).value;
          const count = ariaCount(item, "aria-setsize");
          if (count !== undefined) {
            result.declared_rows =
              result.declared_rows === undefined
                ? count
                : result.declared_rows === -1 || count === -1
                  ? -1
                  : Math.max(result.declared_rows, count);
          }
          for (const field of fields) {
            const matches =
              field.selector === ":scope"
                ? [item]
                : !options.fields && field.key === "url"
                  ? listElements(item, field.selector)
                  : select(item, field.selector);
            const visible: Element[] = [];
            for (const match of matches) {
              tick();
              if (!isHidden(match)) visible.push(match);
              if (visible.length > 1) break;
            }
            if (visible.length > 1 && !options.fields && field.key === "url") {
              row[field.key] = null;
              result.warnings.push("ambiguous_default_url");
              continue;
            }
            if (visible.length > 1)
              fail("extract_field_ambiguous", `Field ${field.key} matches multiple elements`);
            const element = visible[0];
            if (!element || element.matches(sensitiveInputSelector)) {
              row[field.key] = null;
              continue;
            }
            if (field.read === "text") row[field.key] = text(element);
            else {
              const value = element.getAttribute(field.read === "href" ? "href" : field.attribute!);
              if (value !== null) {
                consume(value);
              }
              if (field.read === "href" && value !== null) {
                try {
                  row[field.key] = new URL(value, element.baseURI).href;
                } catch {
                  row[field.key] = value;
                  result.warnings.push("invalid_link_url");
                }
              } else row[field.key] = value;
            }
          }
          const source = {
            row: result.items.length,
            source_row: position,
            row_kind: "data" as const,
            locator: locator(item),
          };
          result.items.push(row);
          result.item_sources.push(source);
        }
      } catch (error) {
        if (!isLimit(error) || !result.items.length) throw error;
        stop(limitReason(error, "collection_limit"));
      }
      return result;
    }
    if (!root.matches(tableSelector))
      fail("extract_structure_invalid", "Target is not an HTML or ARIA table/grid");
    const native = root instanceof HTMLTableElement;
    result.aria_rows = !native;
    const rows = split
      ? [...split.head.rows, ...split.body.rows]
      : native
        ? (root as HTMLTableElement).rows
        : select(root, '[role="row"]');
    const groups = new Map<Element | null, number>();
    let dataRows = 0;
    const dataPositions = new Set<number>();
    let sawData = false;
    let ownedRows = 0;
    for (let index = 0; index < rows.length; index++) {
      try {
        tick();
        const element = rows[index];
        const owner = element.closest(tableSelector);
        if (owner !== root && owner !== split?.body) continue;
        ownedRows++;
        if (isHidden(element)) {
          omit(element, ownedRows, "aria-rowindex");
          continue;
        }
        const position = ariaIndex(element, "aria-rowindex", ownedRows);
        const sourceRow = position.value;
        // Recycled/virtual rows may appear in any DOM order; normalize sorts them.
        if (position.explicit) result.aria_rows = true;
        if (dataRows === options.max_rows && !dataPositions.has(sourceRow)) {
          if (native) {
            stop("row_limit");
            break;
          }
          // A later rowgroup (e.g. pinned columns) may still hold fragments of
          // accepted rows, so skip new data rows instead of stopping.
          if (!element.querySelector('[role="columnheader"]')) {
            stop("row_limit");
            continue;
          }
        }
        const rowCells =
          element instanceof HTMLTableRowElement
            ? element.cells
            : select(
                element,
                '[role="cell"],[role="gridcell"],[role="columnheader"],[role="rowheader"]',
              );
        const cells: RawCell[] = [];
        const groupElement = native ? element.parentElement : element.closest('[role="rowgroup"]');
        if (!groups.has(groupElement)) groups.set(groupElement, groups.size);
        const headerGroup = groupElement?.tagName === "THEAD";
        const footerGroup = groupElement?.tagName === "TFOOT";
        for (let cellIndex = 0; cellIndex < rowCells.length; cellIndex++) {
          tick();
          const cell = rowCells[cellIndex];
          if (cell.closest(native ? "tr" : '[role="row"]') !== element || split?.gutters.has(cell))
            continue;
          if (cells.length === options.max_columns) fail("extract_limit", "Column budget exceeded");
          const scope = cell.getAttribute("scope") ?? "";
          if (
            cell.id.length > 2048 ||
            (cell.getAttribute("headers")?.length ?? 0) > 8192 ||
            scope.length > 128
          )
            fail("extract_limit", "Cell attributes exceed metadata budget");
          const role = cell.getAttribute("role");
          const header =
            role === "columnheader" ||
            ((headerGroup || cell.tagName === "TH") &&
              !["row", "rowgroup"].includes(scope) &&
              role !== "rowheader");
          const indexSource = cell.hasAttribute("aria-colindex")
            ? cell
            : cellIndex === 0 && element.hasAttribute("aria-colindex")
              ? element
              : null;
          const columnIndex = indexSource && ariaIndex(indexSource, "aria-colindex", 0);
          cells.push({
            text: isHidden(cell) ? null : text(cell),
            id: cell.id,
            headers: (cell.getAttribute("headers") ?? "").split(/\s+/).filter(Boolean),
            scope: role === "rowheader" ? "row" : scope,
            header,
            row_span:
              cell instanceof HTMLTableCellElement
                ? cell.getAttribute("rowspan") === "0"
                  ? 0
                  : cell.rowSpan
                : ariaSpan(cell, "aria-rowspan", true),
            column_span:
              cell instanceof HTMLTableCellElement ? cell.colSpan : ariaSpan(cell, "aria-colspan"),
            ...(columnIndex?.explicit ? { column_index: columnIndex.value } : {}),
          });
        }
        const isHeader =
          headerGroup ||
          ((!native || !sawData) &&
            cells.some((cell) => cell.header) &&
            cells.every((cell) => cell.header || !cell.text));
        if (!isHeader && !dataPositions.has(sourceRow) && dataRows === options.max_rows) {
          stop("row_limit");
          if (native) break;
          continue;
        }
        if (isHeader && result.rows.filter((row) => row.kind === "header").length >= 32)
          fail("extract_limit", "Header row budget exceeded");
        const row: RawRow = {
          cells,
          source_row: sourceRow,
          group: groups.get(groupElement)!,
          kind: isHeader ? "header" : footerGroup ? "footer" : "data",
          locator: locator(element),
          indexed: position.explicit,
        };
        result.rows.push(row);
        if (!isHeader) {
          dataPositions.add(sourceRow);
          dataRows = dataPositions.size;
          sawData = true;
        }
      } catch (error) {
        if (isLimit(error) && dataRows) {
          if (result.stop_reason !== "row_limit") stop(limitReason(error, "collection_limit"));
          if (!native) {
            // Unread fragments of accepted rows (another rowgroup) would leave
            // those rows with null columns; drop them rather than return them.
            const unread = new Set<number>();
            for (let next = index; next < rows.length; next++) {
              const value = Number(rows[next].getAttribute("aria-rowindex")?.trim());
              if (dataPositions.has(value) && rows[next].closest(tableSelector) === root)
                unread.add(value);
            }
            if (unread.size) {
              result.rows = result.rows.filter(
                (row) => row.kind === "header" || !unread.has(row.source_row),
              );
              for (const value of unread) dataPositions.delete(value);
              dataRows = dataPositions.size;
              result.warnings.push("split_aria_rows_incomplete");
            }
            if (!dataRows)
              fail(
                "extract_limit",
                "Split ARIA rows could not be completed within the collection budget; lower max_rows or raise max_bytes/timeout_ms",
              );
          }
          break;
        }
        throw error;
      }
    }
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const separator = message.indexOf(": ");
    result.error = {
      reason: separator >= 0 ? message.slice(0, separator) : "extract_structure_invalid",
      message: separator >= 0 ? message.slice(separator + 2) : message,
    };
    return result;
  }
}
