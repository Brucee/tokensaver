// Advisory syntax checking via tree-sitter WASM grammars.
//
// For languages without a native `node --check` path, we parse the edited
// content with real grammars and surface ERROR/MISSING nodes as
// {line, column, message} problems — the same advisory shape the Edit tool
// already renders ("Syntax errors:" appended to the result).
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GRAMMARS_DIR = join(PLUGIN_ROOT, "grammars");

// Extension → vendored grammar wasm (without the "tree-sitter-" prefix).
const EXT_LANGUAGE = {
  ".py": "python",
  ".java": "java",
  ".rs": "rust",
  ".php": "php",
  ".ts": "typescript",
  ".cts": "typescript",
  ".mts": "typescript",
  ".tsx": "tsx",
  ".jsx": "tsx",
  ".go": "go",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
};

let parserPromise;
const languageCache = new Map();

export { EXT_LANGUAGE };

export async function getParser() {
  parserPromise ??= import("web-tree-sitter").then(async ({ Parser }) => {
    await Parser.init();
    return new Parser();
  });
  return parserPromise;
}

export async function getLanguage(grammar) {
  if (!languageCache.has(grammar)) {
    const file = join(GRAMMARS_DIR, `tree-sitter-${grammar}.wasm`);
    if (!existsSync(file)) return undefined;
    languageCache.set(
      grammar,
      import("web-tree-sitter").then(({ Language }) => Language.load(file)),
    );
  }
  return languageCache.get(grammar);
}

function collectProblems(root, out, max = 5) {
  const stack = [root];
  while (stack.length && out.length < max) {
    const node = stack.pop();
    if (node.type === "ERROR" || node.isMissing) {
      const snippet = node.text.replace(/\s+/g, " ").trim().slice(0, 40);
      out.push({
        line: node.startPosition.row + 1,
        column: node.startPosition.column + 1,
        message: node.isMissing
          ? `missing ${node.type}`
          : `unexpected ${snippet ? `"${snippet}"` : "input"}`,
      });
      continue;
    }
    for (let i = node.childCount - 1; i >= 0; i--) stack.push(node.child(i));
  }
  return out;
}

// JS-family files keep `node --check` — its diagnostics are better than a
// generic ERROR node. Everything else in EXT_LANGUAGE goes through the parser.
const NODE_CHECK_EXTS = new Set([".js", ".mjs", ".cjs"]);

// .js resolves like Node itself: "module" only when the nearest package.json
// says so — otherwise commonjs (top-level return/require are valid there).
const pkgTypeCache = new Map();
function moduleKindFor(absPath) {
  if (absPath.endsWith(".mjs")) return "module";
  if (absPath.endsWith(".cjs")) return "commonjs";
  const dir = dirname(absPath);
  const hit = pkgTypeCache.get(dir);
  if (hit) return hit;
  let kind = "commonjs";
  for (let d = dir; ; d = dirname(d)) {
    try {
      if (JSON.parse(readFileSync(join(d, "package.json"), "utf8")).type === "module") kind = "module";
      break;
    } catch {
      const parent = dirname(d);
      if (parent === d) break;
    }
  }
  pkgTypeCache.set(dir, kind);
  return kind;
}

function nodeCheck(absPath, content) {
  const kind = moduleKindFor(absPath);
  try {
    execFileSync(process.execPath, ["--check", `--input-type=${kind}`, "-"], {
      input: content,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 5000,
    });
    return [];
  } catch (e) {
    const stderr = String(e.stderr || e.message);
    const rows = stderr.split(/\r?\n/);
    const location = /^\[stdin\]:(\d+)/m.exec(stderr);
    const message = rows.find(row => /^SyntaxError:/.test(row)) ??
      rows.find(row => /^\w*Error:/.test(row)) ?? "Node syntax check failed";
    return [{ line: Number(location?.[1] ?? 1), column: undefined, message }];
  }
}

// Only ignore diagnostics on lines that survived the edit unchanged.
// Compare lazily so clean writes still require just one parser invocation.
export async function newProblems(file, original, current, problems) {
  if (original == null || !problems.length) return problems;
  const before = await checkSyntax(file, original, { strict:true });
  if (!before.length) return problems;
  const { diffArrays } = await import("diff");
  const parts = diffArrays(original.split(/\r?\n/), current.split(/\r?\n/), { maxEditLength: 1000 });
  if (!parts) return problems;
  const fresh = unmatchedProblems(parts, before, problems);
  if (fresh.length || !NODE_CHECK_EXTS.has(file.slice(file.lastIndexOf(".")).toLowerCase())) return fresh;

  // Node stopped at the same old error. Compare both recovering parses
  // so an independent error further down can still fail verification.
  const baseline = await grammarProblems("javascript", original, true, 256);
  const updated = await grammarProblems("javascript", current, true, 256);
  return unmatchedProblems(parts, baseline, updated);
}

function unmatchedProblems(parts, before, problems) {
  const mapped = new Map();
  let oldLine = 1, newLine = 1;
  for (const part of parts) {
    if (!part.added && !part.removed) {
      for (const p of before) {
        if (p.line >= oldLine && p.line < oldLine + part.count)
          mapped.set(p, newLine + p.line - oldLine);
      }
    }
    if (!part.added) oldLine += part.count;
    if (!part.removed) newLine += part.count;
  }
  return problems.filter(p => {
    const old = before.find(b => mapped.get(b) === p.line && b.column === p.column && b.message === p.message);
    if (!old || p.message === "Node syntax check failed") return true;
    mapped.delete(old);
    return false;
  });
}

export function isCheckable(absPath) {
  const ext = absPath.slice(absPath.lastIndexOf(".")).toLowerCase();
  return NODE_CHECK_EXTS.has(ext) || EXT_LANGUAGE[ext] != null;
}

// Returns [{line, column, message}] — empty array when clean or unchecked.
export async function checkSyntax(absPath, content, { strict = false } = {}) {
  const ext = absPath.slice(absPath.lastIndexOf(".")).toLowerCase();
  if (NODE_CHECK_EXTS.has(ext)) return nodeCheck(absPath, content);
  const grammar = EXT_LANGUAGE[ext];
  if (grammar == null) return [];
  return grammarProblems(grammar, content, strict);
}

async function grammarProblems(grammar, content, strict, limit = 5) {
  try {
    const parser = await getParser(); // Parser.init must land before Language.load
    const language = await getLanguage(grammar);
    if (!language && strict) throw Error("syntax grammar unavailable");
    if (language == null) return [];
    parser.setLanguage(language);
    const tree = parser.parse(content);
    try {
      return tree.rootNode.hasError ? collectProblems(tree.rootNode, [], limit) : [];
    } finally {
      tree.delete(); // WASM memory is not GC'd — release the tree
    }
  } catch (e) {
    if (strict) throw e;
    if (process.env.TOKENSAVER_DEBUG_SYNTAX) console.error("syntax check failed:", e);
    return []; // advisory — a broken parser must never fail an edit
  }
}
