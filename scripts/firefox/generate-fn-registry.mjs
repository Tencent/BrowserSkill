#!/usr/bin/env node
/**
 * Build-time precompiled page-code registry generator & CI checker (S-02).
 *
 * Scans production source files under `apps/extension/src` for all static
 * `Runtime.evaluate` / `Runtime.callFunctionOn` / helper script strings and
 * emits `apps/extension/src/browser-driver/firefox-cdp-shim/function-registry.generated.ts`
 * containing ordinary bundled TypeScript functions (zero `eval` / `new Function`,
 * AMO Policy 4.2 compliant).
 *
 * Usage:
 *   node scripts/firefox/generate-fn-registry.mjs          # generate/update file
 *   node scripts/firefox/generate-fn-registry.mjs --check  # CI gate: fail if stale or unregistered
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "../../apps/extension/node_modules/typescript/lib/typescript.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const EXT_SRC = join(ROOT, "apps/extension/src");
const OUT_FILE = join(EXT_SRC, "browser-driver/firefox-cdp-shim/function-registry.generated.ts");
const CHECK = process.argv.includes("--check");

const SKIP_DIRS = new Set(["__tests__", "generated", "firefox-cdp-shim"]);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !/\.(test|bench)\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

const sfCache = new Map();
function loadSourceFile(filePath) {
  if (sfCache.has(filePath)) return sfCache.get(filePath);
  const text = readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  sfCache.set(filePath, sf);
  return sf;
}

function resolveImportPath(fromFile, specifier) {
  const base = specifier.startsWith("@/")
    ? join(EXT_SRC, specifier.slice(2))
    : specifier.startsWith(".")
      ? resolve(dirname(fromFile), specifier)
      : null;
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
    try {
      readFileSync(candidate, "utf8");
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

const envCache = new Map();
/**
 * Evaluate a constant string expression across TS module imports.
 */
function buildFileConstEnv(filePath) {
  if (envCache.has(filePath)) return envCache.get(filePath);
  const sf = loadSourceFile(filePath);
  const constNodes = new Map();
  const fnNodes = new Map();
  const imports = new Map(); // localName -> { file, importedName }

  function collect(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const target = resolveImportPath(filePath, node.moduleSpecifier.text);
      if (
        target &&
        node.importClause?.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        for (const el of node.importClause.namedBindings.elements) {
          imports.set(el.name.text, {
            file: target,
            importedName: (el.propertyName ?? el.name).text,
          });
        }
      }
    } else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          constNodes.set(decl.name.text, decl.initializer);
        }
      }
    } else if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      fnNodes.set(node.name.text, node);
    }
    ts.forEachChild(node, collect);
  }
  collect(sf);

  const env = {
    evalNode(node, locals = new Map(), depth = 0) {
      if (!node || depth > 16) return undefined;
      if (ts.isParenthesizedExpression(node))
        return env.evalNode(node.expression, locals, depth + 1);
      if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
        return env.evalNode(node.expression, locals, depth + 1);
      }
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        return node.text;
      }
      if (ts.isNumericLiteral(node)) {
        return Number(node.text);
      }
      if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
      if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
      if (ts.isArrayLiteralExpression(node)) {
        const items = [];
        for (const el of node.elements) {
          if (ts.isSpreadElement(el)) {
            const v = env.evalNode(el.expression, locals, depth + 1);
            if (!Array.isArray(v)) return undefined;
            items.push(...v);
          } else {
            const v = env.evalNode(el, locals, depth + 1);
            if (v === undefined) return undefined;
            items.push(v);
          }
        }
        return items;
      }
      if (
        ts.isNewExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "Set" &&
        node.arguments?.length === 1
      ) {
        const v = env.evalNode(node.arguments[0], locals, depth + 1);
        if (Array.isArray(v)) return [...new Set(v)];
      }
      if (ts.isRegularExpressionLiteral(node)) {
        const raw = node.text;
        const lastSlash = raw.lastIndexOf("/");
        return new RegExp(raw.slice(1, lastSlash), raw.slice(lastSlash + 1));
      }
      if (ts.isPropertyAccessExpression(node)) {
        const target = env.evalNode(node.expression, locals, depth + 1);
        if (
          target instanceof RegExp &&
          (node.name.text === "source" || node.name.text === "flags")
        ) {
          return target[node.name.text];
        }
      }
      if (ts.isIdentifier(node)) {
        if (locals.has(node.text)) return locals.get(node.text);
        const init = constNodes.get(node.text);
        if (init) return env.evalNode(init, new Map(), depth + 1);
        const imp = imports.get(node.text);
        if (imp) {
          const targetEnv = buildFileConstEnv(imp.file);
          return targetEnv.evalIdentifier(imp.importedName, depth + 1);
        }
        return undefined;
      }
      if (ts.isTemplateExpression(node)) {
        let out = node.head.text;
        for (const span of node.templateSpans) {
          const val = env.evalNode(span.expression, locals, depth + 1);
          if (val === undefined) return undefined;
          out += String(val) + span.literal.text;
        }
        return out;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const left = env.evalNode(node.left, locals, depth + 1);
        const right = env.evalNode(node.right, locals, depth + 1);
        if (left === undefined || right === undefined) return undefined;
        return typeof left === "number" && typeof right === "number"
          ? left + right
          : String(left) + String(right);
      }
      if (ts.isCallExpression(node)) {
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "JSON" &&
          node.expression.name.text === "stringify" &&
          node.arguments.length === 1
        ) {
          const arg = env.evalNode(node.arguments[0], locals, depth + 1);
          if (arg !== undefined) return JSON.stringify(arg);
        }
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "join" &&
          node.arguments.length === 1
        ) {
          const target = env.evalNode(node.expression.expression, locals, depth + 1);
          const sep = env.evalNode(node.arguments[0], locals, depth + 1);
          if (Array.isArray(target) && typeof sep === "string") return target.join(sep);
        }
        if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "map" &&
          node.arguments.length === 1 &&
          ts.isArrowFunction(node.arguments[0])
        ) {
          const target = env.evalNode(node.expression.expression, locals, depth + 1);
          const arrow = node.arguments[0];
          if (
            Array.isArray(target) &&
            arrow.parameters.length >= 1 &&
            ts.isIdentifier(arrow.parameters[0].name)
          ) {
            const pName = arrow.parameters[0].name.text;
            const mapped = [];
            for (const item of target) {
              const childLocals = new Map(locals);
              childLocals.set(pName, item);
              const val = env.evalNode(arrow.body, childLocals, depth + 1);
              if (val === undefined) return undefined;
              mapped.push(val);
            }
            return mapped;
          }
        }
        if (ts.isIdentifier(node.expression)) {
          const evaluatedArgs = node.arguments.map((a) => env.evalNode(a, locals, depth + 1));
          const localFn = fnNodes.get(node.expression.text);
          if (localFn) return env.invokeFn(localFn, evaluatedArgs, depth + 1);
          const imp = imports.get(node.expression.text);
          if (imp) {
            const targetEnv = buildFileConstEnv(imp.file);
            return targetEnv.invokeExportedFn(imp.importedName, evaluatedArgs, depth + 1);
          }
        }
      }
      return undefined;
    },
    evalIdentifier(name, depth = 0) {
      const init = constNodes.get(name);
      if (init) return env.evalNode(init, new Map(), depth + 1);
      const imp = imports.get(name);
      if (imp) return buildFileConstEnv(imp.file).evalIdentifier(imp.importedName, depth + 1);
      return undefined;
    },
    invokeExportedFn(name, evaluatedArgs, depth = 0) {
      const fn = fnNodes.get(name);
      if (fn) return env.invokeFn(fn, evaluatedArgs, depth + 1);
      const imp = imports.get(name);
      if (imp)
        return buildFileConstEnv(imp.file).invokeExportedFn(
          imp.importedName,
          evaluatedArgs,
          depth + 1,
        );
      return undefined;
    },
    invokeFn(fn, evaluatedArgs, depth = 0) {
      if (!fn.body) return undefined;
      const nextLocals = new Map();
      for (let i = 0; i < fn.parameters.length; i++) {
        const param = fn.parameters[i];
        if (!ts.isIdentifier(param.name)) return undefined;
        const val =
          i < evaluatedArgs.length && evaluatedArgs[i] !== undefined
            ? evaluatedArgs[i]
            : param.initializer
              ? env.evalNode(param.initializer, nextLocals, depth + 1)
              : undefined;
        if (val === undefined) return undefined;
        nextLocals.set(param.name.text, val);
      }
      for (const stmt of fn.body.statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.initializer) {
              const v = env.evalNode(decl.initializer, nextLocals, depth + 1);
              if (v !== undefined) nextLocals.set(decl.name.text, v);
            }
          }
        } else if (ts.isReturnStatement(stmt) && stmt.expression) {
          return env.evalNode(stmt.expression, nextLocals, depth + 1);
        }
      }
      return undefined;
    },
  };
  envCache.set(filePath, env);
  return env;
}

/**
 * Known non-static call sites that are intentionally handled either by BiDi
 * (`tool.evaluate`) or by dedicated zero-eval runtime adapters / direct imports
 * in `function-registry.ts`. Any OTHER non-static call site causes `--check` to fail.
 */
const ALLOWED_DYNAMIC_SITES = new Set([
  "browser-driver/chromium-cdp.ts",
  "browser-driver/native-input-probe.ts",
  "debug/network-control.ts",
  "debug/observer.ts",
  "lib/recording/document-settle.ts",
  "tools/click-overlay.ts",
  "tools/evaluate.ts",
  "tools/extract.ts",
  "tools/file-input-transaction.ts",
  "tools/geometry/snapshot-owner-sizes.ts",
  "tools/human-loop.ts",
  "tools/interaction.ts",
  "tools/read.ts",
  "tools/selector-resolution.ts",
  "video/browser-fixture.ts",
]);

const entries = new Map(); // key ("expression:..." | "function:...") -> { kind, source, site }
const unregistered = [];

function recordEntry(kind, source, site) {
  const key = `${kind}:${source}`;
  if (!entries.has(key)) {
    entries.set(key, { kind, source, site });
  }
}

for (const file of walk(EXT_SRC)) {
  const rel = relative(EXT_SRC, file).replaceAll("\\", "/");
  const sf = loadSourceFile(file);
  const { evalNode } = buildFileConstEnv(file);

  // Also capture helper calls that forward `functionDeclaration` to Runtime.callFunctionOn.
  const helperFns = new Set(["runScript", "callOnTrigger"]);

  function visit(node) {
    if (ts.isCallExpression(node)) {
      const args = node.arguments;
      for (let i = 0; i < args.length; i++) {
        if (
          ts.isStringLiteral(args[i]) &&
          (args[i].text === "Runtime.evaluate" || args[i].text === "Runtime.callFunctionOn")
        ) {
          const method = args[i].text;
          const kind = method === "Runtime.evaluate" ? "expression" : "function";
          const propName = kind === "expression" ? "expression" : "functionDeclaration";
          const params = args[i + 1];
          const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          const site = `${rel}:${line}`;
          if (params && ts.isObjectLiteralExpression(params)) {
            for (const prop of params.properties) {
              if (
                ts.isPropertyAssignment(prop) &&
                ts.isIdentifier(prop.name) &&
                prop.name.text === propName
              ) {
                const value = evalNode(prop.initializer);
                if (typeof value === "string") {
                  recordEntry(kind, value, site);
                } else if (!ALLOWED_DYNAMIC_SITES.has(rel)) {
                  unregistered.push(`${site} (${method} ${propName})`);
                }
              } else if (
                ts.isShorthandPropertyAssignment(prop) &&
                prop.name.text === propName &&
                !ALLOWED_DYNAMIC_SITES.has(rel)
              ) {
                unregistered.push(`${site} (${method} shorthand ${propName})`);
              }
            }
          }
        }
      }

      if (ts.isIdentifier(node.expression) && helperFns.has(node.expression.text)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const site = `${rel}:${line}`;
        for (const arg of args) {
          const value = evalNode(arg);
          if (typeof value === "string" && /^\s*(async\s+)?function\b/.test(value)) {
            recordEntry("function", value, site);
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
}

// Always include core utility expressions used across tools.
for (const expr of [
  "document.documentElement",
  "document.readyState",
  "document.visibilityState",
  "document.querySelector(':hover') === null",
  "({ width: window.innerWidth, height: window.innerHeight })",
  "0",
]) {
  recordEntry("expression", expr, "builtin");
}

if (unregistered.length > 0) {
  console.error("Unregistered dynamic CDP script call sites found:");
  for (const item of unregistered) console.error(`  - ${item}`);
  process.exit(1);
}

const sorted = [...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

const lines = [
  "// @ts-nocheck",
  "// Generated by scripts/firefox/generate-fn-registry.mjs. Do not edit.",
  "// Precompiled static page functions/expressions for Firefox MV3 (zero eval, AMO 4.2 compliant).",
  "/* eslint-disable */",
  "// biome-ignore-all lint: generated precompiled page function registry",
  "",
  'import type { PageCodeRegistry } from "./content-script";',
  "",
  "type AnyPageFn = (this: any, ...args: any[]) => unknown;",
  "",
  "export const GENERATED_PAGE_CODE_REGISTRY: PageCodeRegistry = new Map<string, AnyPageFn>([",
];

for (const [key, { kind, source, site }] of sorted) {
  const fnCode =
    kind === "function" ? `(${source}) as AnyPageFn` : `function () { return (${source}); }`;
  lines.push(`  // ${site}`);
  lines.push(`  [${JSON.stringify(key)}, ${fnCode}],`);
}

lines.push("]);", "");

const output = lines.join("\n");

if (CHECK) {
  let existing = "";
  try {
    existing = readFileSync(OUT_FILE, "utf8");
  } catch {
    console.error(`Missing generated file: ${relative(ROOT, OUT_FILE)}`);
    process.exit(1);
  }
  if (existing !== output) {
    console.error(
      `Stale Firefox function registry (${relative(ROOT, OUT_FILE)}). Run: node scripts/firefox/generate-fn-registry.mjs`,
    );
    process.exit(1);
  }
  console.log(`Checked ${sorted.length} precompiled Firefox page functions (0 unregistered).`);
} else {
  writeFileSync(OUT_FILE, output);
  console.log(
    `Generated ${sorted.length} precompiled Firefox page functions -> ${relative(ROOT, OUT_FILE)}`,
  );
}
