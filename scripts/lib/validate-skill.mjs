// Shared source/package validation. No dependencies, so it also runs in release CI.
import assert from "node:assert/strict";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const CANONICAL_SKILL_MAX_ENTRY_BYTES = 2_000;

export function validateSkillDirectory(directory, { maxEntryBytes } = {}) {
  const root = resolve(directory);
  const files = new Map();
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      assert(!entry.name.startsWith("."), `Hidden skill resource: ${path}`);
      if (entry.isDirectory()) walk(path);
      else {
        assert(entry.isFile(), `Skill resources must be regular files: ${path}`);
        files.set(relative(root, path).split(sep).join("/"), readFileSync(path, "utf8"));
      }
    }
  }
  walk(root);
  const source = files.get("SKILL.md");
  assert(source, `Missing SKILL.md in ${root}`);
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source);
  assert(frontmatter, `Missing frontmatter in ${root}`);
  // Normalize metadata for parsing only; keep resource bytes and body offsets intact.
  const metadata = frontmatter[1].replaceAll("\r\n", "\n");
  const name = /^name: (.+)$/m.exec(metadata)?.[1].trim();
  const description = /^description: (.+(?:\n[ \t]+[^\n]+)*)/m
    .exec(metadata)?.[1]
    .replace(/^[|>]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  assert(name === "browser-skill" && description, `Invalid skill metadata in ${root}`);
  if (maxEntryBytes) {
    assert(
      Buffer.byteLength(source) <= maxEntryBytes,
      `SKILL.md exceeds ${maxEntryBytes} byte budget: ${root}`,
    );
  }
  const linked = new Set();
  for (const [file, content] of files) {
    if (!file.endsWith(".md")) continue;
    for (const [, href] of content.matchAll(/\[[^\]]*\]\(([^\s)]+)\)/g)) {
      if (/^(?:https?:|#)/.test(href)) continue;
      const path = resolve(dirname(join(root, file)), href.split("#")[0]);
      const local = relative(root, path);
      assert(
        !isAbsolute(local) && !local.split(sep).includes(".."),
        `Link escapes skill: ${file}: ${href}`,
      );
      assert(lstatSync(path).isFile(), `Broken skill link: ${file}: ${href}`);
      if (file === "SKILL.md") linked.add(local.split(sep).join("/"));
    }
  }
  for (const file of files.keys()) {
    if (file.startsWith("references/"))
      assert(linked.has(file), `Reference not routed from SKILL.md: ${file}`);
  }
  return { name, description, content: `${source.slice(frontmatter[0].length).trim()}\n`, files };
}
