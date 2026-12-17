import { readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import { loadSettings, projectBudget, featureEnabled } from "../lib/config.mjs";
import { createGitIgnoreFilter } from "../lib/git-ignore.mjs";
import { normalizePath } from "../lib/paths.mjs";
import { canSkeletonize, declarationRows } from "../lib/skeleton.mjs";
import { relations } from "../lib/relations.mjs";
import { checkSyntax } from "../lib/syntax.mjs";
import { budgetText } from "../lib/token-budget.mjs";
import { mcpError, mcpText } from "../lib/errors.mjs";
import { walk } from "./search.mjs";

const testFile = /(?:^|\/)(?:__tests__|tests?|specs?)\/|(?:^|\/)(?:test_|spec_)|[._-](?:spec|test)\./i;
const limit = 24 * 1024 * 1024;
const label = (file, n) => file.path + "#" + n;
const clip = (s) => s.trim().slice(0, 170);
function section(title, values, n = 8) {
  const items = [...values];
  if (!items.length) return title + " (none found)";
  return [title, ...items.slice(0, n), ...(items.length > n ? ["[+" + (items.length - n) + "]"] : [])].join("\n");
}

// These links are syntax-based candidates, not a type check. Calls through
// dynamic dispatch and aliases may have different names at the call site.
export async function runInspect({ symbol, project, changed_files, stats, cwd, summary = false, max_tokens }, context = {}) {
  if (loadSettings().enabled === false) return mcpError("tokenSaver disabled.", "TOKENSAVER_DISABLED");
  const root = resolve(cwd ?? context.cwd ?? process.cwd());
  max_tokens ??= projectBudget(root).inspect;
  if ([symbol != null, project, changed_files != null, stats].filter(Boolean).length !== 1 ||
      !Number.isInteger(max_tokens) || max_tokens < 64 || max_tokens > 150000 ||
      (changed_files != null && (!Array.isArray(changed_files) || !changed_files.length ||
        changed_files.some(f => typeof f !== "string" || !f.trim()))))
    return mcpError("Choose one Inspect mode and a valid budget.", "INSPECT_BAD_ARGS");
  if (stats) return mcpText(await budgetText(JSON.stringify(context.stats ?? {}), max_tokens));
  if (project || changed_files) {
    const { projectReport } = await import("../lib/project.mjs");
    return mcpText(await projectReport(root, changed_files, max_tokens));
  }
  if (typeof symbol !== "string" || !symbol.trim() || symbol.length > 200)
    return mcpError("Provide a symbol and a valid token budget.", "INSPECT_BAD_ARGS");
  const ignored = createGitIgnoreFilter(root);
  const files = [], defs = [], syntax = [], dependencies = new Set();
  const callers = new Set(), references = new Set(), tests = new Set(), related = new Set();
  let bytes = 0, skipped = 0, stopped = false;
  for (const abs of walk(root, { ignored })) {
    if (!canSkeletonize(abs)) continue;
    if (files.length >= 2500 || bytes >= limit) { stopped = true; break; }
    let text;
    try {
      const size = statSync(abs).size;
      if (size > 4 * 1024 * 1024 || bytes + size > limit) { skipped++; continue; }
      text = readFileSync(abs, "utf8");
      bytes += size;
      if (text.includes("\0")) { skipped++; continue; }
    } catch { skipped++; continue; }
    const file = { abs, path: normalizePath(relative(root, abs)), text };
    files.push(file);
    if (!text.includes(symbol)) continue;
    const graph = await relations(abs, text);
    if (!graph) { skipped++; continue; }
    const { declarations, rows } = graph;
    file.declarations = declarations;
    const lines = text.split(/\r?\n/);
    const targets = declarations.filter(([a,b]) => text.slice(a,b) === symbol);
    if (targets.length && context.definitions?.has(abs) !== false) {
      for (const [, , start, head, end] of targets) {
        if (defs.length >= 6) { skipped++; break; }
        const shown = Math.min(end, summary ? head : start + 35);
        const body = lines.slice(start - 1, shown).map((l, i) => (start + i) + ":" + l.slice(0, 200));
        defs.push([label(file, start) + "-" + end, ...body, ...(shown < end ? ["[…]"] : [])].join("\n"));
        for (const [a,b,n,call] of rows) {
          if (call && n >= start && n <= end && dependencies.size < 80) {
            const receiver = /([\w$]+)(?:\?\.|\.|->|::)\s*$/.exec(text.slice(Math.max(0, a - 96), a));
            const name = text.slice(a,b);
            if (name !== symbol) dependencies.add(receiver ? receiver[1] + "." + name : name);
          }
        }
      }
      if (!context.relatedOnly && syntax.length < 6 && featureEnabled("syntaxValidation", root)) {
        const errors = await checkSyntax(abs, text);
        syntax.push(file.path + (errors.length
          ? " " + errors.slice(0, 3).map((e) => "#" + e.line + " " + clip(e.message)).join(", ")
          : " (no issues reported)"));
      }
    }
    for (const [a,b,n,call] of rows) {
      if (text.slice(a,b) !== symbol) continue;
      if (testFile.test(file.path)) { tests.add(label(file,n)); continue; }
      if (targets.some(([, , s,,e]) => n >= s && n <= e)) continue;
      if (call) {
        const outer = declarations.findLast(([, ,s,,e]) => n >= s && n <= e);
        const owner = outer ? text.slice(outer[0], outer[1]) : "(module)";
        callers.add(label(file, n) + " " + owner + " → " + clip(lines[n - 1]));
      } else references.add(label(file,n));
    }
  }

  const pending = new Set(dependencies);
  for (const file of files) {
    if (!pending.size || related.size >= 12) break;
    if (testFile.test(file.path) || ![...pending].some((s) =>
      (!s.includes(".") || /^(this|self)\./.test(s)) && file.text.includes(s.split(".").at(-1)))) continue;
    const defsInFile = file.declarations ?? await declarationRows(file.abs, file.text);
    for (const [a,b,start] of defsInFile ?? []) {
      const name = file.text.slice(a,b);
      if (pending.delete(name) || pending.delete("this." + name) || pending.delete("self." + name)) {
        related.add(label(file,start) + " " + clip(file.text.split(/\r?\n/)[start - 1]));
      }
    }
  }
  const out = ["Related code (name-based candidates)"];
  if (skipped || stopped) out.push("[Partial scan: " + skipped + " skipped" + (stopped ? ", project limit reached" : "") + "]");
  if (!context.relatedOnly) out.push(section("Syntax", syntax), section("Definitions", defs));
  out.push(section("Callers", callers), section("Tests", tests), section("Dependencies", [...related, ...pending], 12));
  if (!context.relatedOnly) out.push(section("References", references));
  return mcpText(await budgetText(out.join("\n"), max_tokens));
}
