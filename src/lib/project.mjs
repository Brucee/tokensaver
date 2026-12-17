import { readFileSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve, relative, join, extname, posix } from "node:path";
import { tokensaverHome, writeJsonAtomic } from "./config.mjs";
import { normalizePath } from "./paths.mjs";
import { createGitIgnoreFilter } from "./git-ignore.mjs";
import { canSkeletonize, declarationRows, withSyntaxTree } from "./skeleton.mjs";
import { TSJS_EXT } from "./import-graph.mjs";
import { budgetText } from "./token-budget.mjs";

const hash = text => createHash("sha256").update(text).digest("base64url");
const testFile = /(?:^|\/)(?:__tests__|tests?|specs?)\/|[._-](?:spec|test)\./i;
const testEntry = /[._-](?:spec|test)\.[cm]?[jt]sx?$/i;
const globals = /(?:^|\/)(?:[^/]*\.config\.[^/]+|setup(?:Tests)?\.\w+|scripts\/run-tests\.mjs|index\.d\.ts)$/i;
const frameworks = ["react","next","vue","nuxt","svelte","@angular/core","express","fastify","vite","vitest","jest","typescript","@modelcontextprotocol/sdk"];
const local = (root, path) => normalizePath(relative(root, resolve(root, path)));

function imports(root) {
  const specs = new Set(), stack = [root];
  let uncertain = root.hasError;
  function take(node) {
    if (node?.type !== "string") { uncertain = true; return; }
    const spec = node.text.slice(1,-1);
    if (spec.includes("\\") || spec.length > 300 || specs.size >= 300) uncertain = true;
    else if (spec.startsWith(".")) specs.add(spec);
    else if (/^(?:\/|#|~|@\/)/.test(spec)) uncertain = true;
  }
  while (stack.length) {
    const node = stack.pop();
    if (node.type === "import_statement" || node.type === "export_statement") {
      const source = node.childForFieldName("source");
      if (source || node.type === "import_statement") take(source);
    } else if (node.type === "call_expression") {
      const fn = node.childForFieldName("function");
      if (fn && fn.endIndex - fn.startIndex < 32 && /^(?:import|require|require\.resolve)$/.test(fn.text))
        take(node.childForFieldName("arguments")?.namedChild(0));
    }
    for (const child of node.namedChildren) stack.push(child);
  }
  return { specs: [...specs], uncertain };
}

async function describe(abs, text, digest) {
  const ext = extname(abs).toLowerCase();
  const links = TSJS_EXT.has(ext) ? await withSyntaxTree(abs, text, imports) : null;
  const defs = canSkeletonize(abs) ? await declarationRows(abs, text) : [];
  const names = [...new Set((defs ?? []).slice(0,20).map(([a,b]) => text.slice(a,b).slice(0,70)))].slice(0,8);
  const indent = text.match(/^(?:\t| {2,8})(?=\S)/m)?.[0];
  return { digest, names, indirectTest: testFile.test(abs) && /\b(?:spawn|execFile|exec)(?:Sync)?\s*\(/.test(text), indent: indent === "\t" ? "tabs" : indent?.length,
    ...(links ?? { specs: [], uncertain: TSJS_EXT.has(ext) }) };
}

// Only cache derived information. Always rehash and resolve edges against the
// current file set so same-size edits, new modules and deletions are visible.
export async function scanProject(cwd) {
  const root = resolve(cwd);
  const { walk } = await import("../tools/search.mjs");
  const cache = join(tokensaverHome(), "project", hash("v2:" + root) + ".json");
  let previous;
  try {
    if (statSync(cache).size < 6000000) previous = new Map(JSON.parse(readFileSync(cache, "utf8")));
  } catch {}
  const files = new Map(), reverse = new Map(), reasons = new Set();
  const ignored = createGitIgnoreFilter(root);
  let bytes = 0, refreshed = 0, framework = [], commands = [], count = 0;
  for (const abs of walk(root, { ignored, onError: () => reasons.add("unreadable directory") })) {
    const path = local(root, abs);
    if (++count > 30000 || files.size >= 2500) { reasons.add("scan limit"); break; }
    if (/^(?:tsconfig.*\.json|jsconfig\.json)$/.test(path)) reasons.add("custom module resolution possible");
    if (path !== "package.json" && !canSkeletonize(abs) && !TSJS_EXT.has(extname(abs).toLowerCase()) &&
      !/\.(?:css|svg|html|vue|svelte|rb|sh|cs|kt)$/i.test(abs)) continue;
    try {
      const size = statSync(abs).size;
      if (size > 1048576 || bytes + size > 24 * 1024 * 1024) { reasons.add("size limit"); continue; }
      const text = readFileSync(abs, "utf8");
      bytes += size;
      if (text.includes("\0")) { reasons.add("binary source"); continue; }
      if (path === "package.json") {
        const pkg = JSON.parse(text);
        const deps = { ...pkg.dependencies, ...pkg.devDependencies };
        framework = frameworks.filter(name => Object.hasOwn(deps,name));
        commands = ["build","test","test:affected","lint","typecheck","dev"].filter(key => typeof pkg.scripts?.[key] === "string")
          .map(key => "npm run " + key);
        if (pkg.workspaces || pkg.imports) reasons.add("workspace or aliases");
        continue;
      }
      const digest = hash(text);
      let record = previous?.get(path);
      if (record?.digest !== digest || !Array.isArray(record.names) || !Array.isArray(record.specs) ||
          typeof record.uncertain !== "boolean" || record.names.some(x => typeof x !== "string") ||
          record.specs.some(x => typeof x !== "string" || !x.startsWith("."))) {
        record = await describe(abs, text, digest);
        refreshed++;
      }
      // Test entry points and CLI launchers can load modules indirectly.
      // Keep those tests in the selection even when no static path exists.
      if (record.uncertain && !testFile.test(path) && !path.startsWith("scripts/"))
        reasons.add("dynamic import or parse issue");
      files.set(path, record);
    } catch { reasons.add("unreadable source"); }
  }
  if (refreshed || previous?.size !== files.size) {
    try { writeJsonAtomic(cache, [...files]); } catch { /* optional cache */ }
  }
  const edges = new Map();
  for (const [file,record] of files) {
    const deps = new Set();
    for (const spec of record.specs) {
      const base = posix.join(posix.dirname(file), spec).replace(/\/$/, "");
      const candidates = [base, ...[...TSJS_EXT].flatMap(ext => [base + ext, base + "/index" + ext])];
      if (/\.js$/.test(base)) candidates.push(base.slice(0,-3) + ".ts", base.slice(0,-3) + ".tsx");
      const targets = candidates.filter(target => files.has(target));
      if (targets.length !== 1) reasons.add("unresolved or ambiguous import");
      for (const target of targets) {
        deps.add(target);
        if (!reverse.has(target)) reverse.set(target, new Set());
        reverse.get(target).add(file);
      }
    }
    edges.set(file, [...deps]);
  }
  return { root, files, reverse, edges, commands, framework, reasons, refreshed };
}

export function affected(project, changed, isTest) {
  const { root, files, reverse } = project;
  isTest ??= file => testFile.test(file);
  const reasons = new Set(project.reasons);
  const changedPaths = new Set(changed.map(f => local(root,f)));
  if (!changedPaths.size) reasons.add("no changed files");
  const impacted = new Set(), tests = new Set();

  for (const path of changedPaths) {
    if (!files.has(path) || !TSJS_EXT.has(extname(path)) || globals.test(path)) reasons.add("global, unsupported or missing file");
    const queue = new Set([path]);
    let covered = false;
    for (const item of queue) {
      impacted.add(item);
      if (isTest(item)) { tests.add(item); covered = true; }
      for (const importer of reverse.get(item) ?? []) queue.add(importer);
    }
    if (!covered) reasons.add("no linked test for a change");
  }
  // Include all tests using an uncertain entry point, including via helpers.
  const possible = new Set();
  for (const [file, info] of files) {
    if (info.uncertain || info.indirectTest) possible.add(file);
  }
  for (const item of possible) {
    if (isTest(item)) tests.add(item);
    for (const importer of reverse.get(item) ?? []) possible.add(importer);
  }
  return { files: [...impacted].sort(), tests: [...tests].sort(), full: !!reasons.size, reasons: [...reasons] };
}

function counts(items) {
  const map = new Map();
  for (const x of items) if (x) map.set(x, (map.get(x) ?? 0) + 1);
  return [...map].sort((a,b) => b[1]-a[1]).slice(0,14).map(([x,n]) => x + " " + n).join(", ");
}
export async function projectReport(cwd, changed, max = 1800) {
  const project = await scanProject(cwd);
  if (changed) {
    const plan = affected(project, changed, project.commands.includes("npm run test:affected") &&
      project.files.has("scripts/run-tests.mjs") ? file => testEntry.test(file) : undefined);
    return budgetText([plan.full ? "Full suite advised (" + plan.reasons.join(", ") + ")" : "Targeted tests (static candidates)",
      "Tests (" + plan.tests.length + ") " + plan.tests.join(", "),
      "Affected (" + plan.files.length + ") " + plan.files.join(", ")].join("\n"), max);
  }
  const { files, edges, framework, commands, reverse, reasons } = project;
  const paths = [...files.keys()].sort((a,b) => (reverse.get(b)?.size ?? 0) - (reverse.get(a)?.size ?? 0));
  const rows = ["Project • " + files.size + " files • " + counts(paths.map(p => extname(p))),
    "Folders " + counts(paths.map(p => p.includes("/") ? p.split("/")[0] : ".")),
    "Indent (spaces or tabs) " + counts([...files.values()].map(v => v.indent)),
    framework.join(", "), commands.join(" | "), reasons.size ? "Analysis limits " + [...reasons].join(", ") : "",
    "Modules → local dependencies (JS/TS)"];
  for (const path of paths.slice(0,60)) {
    const deps = edges.get(path);
    rows.push(path + " " + files.get(path).names.join(" ") + (deps.length ? " → " + deps.slice(0,5).join(", ") + (deps.length > 5 ? " …" : "") : ""));
  }
  if (paths.length > 60) rows.push("… +" + (paths.length - 60) + " modules");
  return budgetText(rows.filter(Boolean).join("\n"), max);
}
