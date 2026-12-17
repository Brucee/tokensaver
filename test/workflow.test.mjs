import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { runSearch } from "../src/tools/search.mjs";
import { runEdit } from "../src/tools/edit.mjs";
import { runInspect } from "../src/tools/inspect.mjs";
import { runOutput } from "../src/tools/run.mjs";
import { benchmark } from "../scripts/benchmark.mjs";

const cwd = mkdtempSync(join(tmpdir(), "tokensaver-suite-"));
const home = process.env.TOKENSAVER_HOME;
process.env.TOKENSAVER_HOME = join(cwd, "home");
after(() => {
  if (home == null) delete process.env.TOKENSAVER_HOME;
  else process.env.TOKENSAVER_HOME = home;
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
});
const put = (f, text) => writeFileSync(join(cwd, f), text);
const text = (response) => response.content[0].text;
const search = async (args, context) => text(await runSearch({ cwd, ...args }, context));
put("lib.js", "function tax(n) { return n * 0.2; }\nexport function total(n) {\n  return Math.max(n + tax(n), 0);\n}\n");
put("view.js", "import { total } from './lib.js';\nfunction cart() {\n  return total(10);\n}\n// total(2)\nconst str = 'total()';");
put("cart.test.js", "check(total(8));");
put(".gitignore", "excluded.js\n");
put("excluded.js", "total(1)");

test("Inspect combines declarations, callers, references, dependencies, tests and syntax", async () => {
  const report = text(await runInspect({ cwd, symbol: "total" }));
  for (const clue of ["lib.js#2-4", "view.js#3 cart", "cart.test.js#1", "lib.js#1 function tax", "Math.max", "Syntax", "view.js#1"]) {
    assert.ok(report.includes(clue), report);
  }
  assert.doesNotMatch(report, /excluded\.js|view.js#5|view.js#6/);
  const related = await search({ symbol: "total", smart_context: true, file_glob_patterns: ["lib.js"] });
  assert.match(related, /view.js#3 cart/);
  assert.match(related, /function tax/);
  put("view.js", "function replacement() { return total(5); }");
  const refreshed = text(await runInspect({ cwd, symbol: "total" }));
  assert.match(refreshed, /view.js#1 replacement/);
  assert.doesNotMatch(refreshed, /view.js#3 cart/);
});

test("Inspect uses Python syntax and ignores comments", async () => {
  put("mod.py", "def add(a):\n    return a + 1\n\ndef main():\n    return add(2)\n# add(9)\n");
  const out = text(await runInspect({ cwd, symbol: "add" }));
  assert.match(out, /mod.py#5 main/);
  assert.doesNotMatch(out, /mod.py#6/);
});

test("batched Search isolates invalid regexes, rejects nesting and preserves successful hits", async () => {
  const q = { cwd, queries: [{ symbol: "tax" }, { content_regex: "[" }, { file_glob_patterns: ["view.js"] }] };
  const r = await runSearch(q);
  assert.equal(r.isError, true);
  assert.match(text(r), /query 1[\s\S]*function tax[\s\S]*query 2 error[\s\S]*query 3[\s\S]*view.js/);
  for (const queries of [[], [{ queries: [] }], Array(9).fill({ symbol: "tax" }), [{ cwd: ".." }]]) {
    assert.equal((await runSearch({ cwd, queries }))._meta.errorCode, "SEARCH_BAD_ARGS");
  }
});

test("automatic reuse isolates host contexts and changes of query", async () => {
  const args = { file_glob_patterns: ["lib.js"], snapshot: "auto" };
  assert.match(await search(args, { contextId: "one" }), /function total/);
  assert.match(await search(args, { contextId: "one" }), /unchanged="1"/);
  assert.match(await search(args, { contextId: "two" }), /function total/);
  assert.match(await search({ ...args, snapshot: "new" }, { contextId: "one" }), /function total/);
  assert.match(await search({ ...args, content_regex: "tax" }, { contextId: "one" }), /function tax/);
});

test("progressive reads return an exact next range and stop at the requested end", async () => {
  const page = (p) => search({ file_glob_patterns: [p], page_lines: 2 });
  const a = await page("lib.js");
  assert.match(a, /next "lib.js#3-4"/);
  assert.doesNotMatch(a, /Math\.max/);
  const b = await page("lib.js#3-4");
  assert.match(b, /3:  return/);
  assert.doesNotMatch(b, /\[next /);
  assert.match(await page("lib.js#2-3"), /2:export[\s\S]*3:  return/);
});

test("folding never hides nearby edits and detailed reads remain complete", async () => {
  const block = "shared long line with enough content to fold ".repeat(2);
  const rows = Array.from({ length: 15 }, (_, i) => block + i);
  put("one.dat", rows.join("\n"));
  rows[7] = "important local difference";
  put("two.dat", rows.join("\n"));
  const view = { file_glob_patterns: ["*.dat"], deduplicate: true };
  const out = await search(view);
  assert.equal(out.match(/identical to/g)?.length, 2);
  assert.match(out, /8:important local difference/);
  assert.doesNotMatch(await search({ ...view, compact: false }), /identical to/);
});

test("Edit verifies final contents after a batch and reports syntax errors without rolling back", async () => {
  const edit = (edits) => runEdit({ cwd, verify: true, edits });
  const ok = await edit([{ file_path: "check.js", new_string: "const x=1;" },
    { file_path: "new.txt", new_string: "hello" }, { file_path: "check.js", old_string: "x=1", new_string: "x=2" }]);
  assert.ok(!ok.isError, text(ok));
  assert.equal(text(ok).match(/Verified/g)?.length, 2);
  assert.match(text(ok), /bytes \+ syntax/);
  const bad = await edit([{ file_path: "check.js", old_string: "x=2", new_string: "x=" }]);
  assert.equal(bad._meta.errorCode, "EDIT_VERIFY_FAILED");
  assert.match(text(bad), /remain on disk/);
  assert.equal(readFileSync(join(cwd, "check.js"), "utf8"), "const x=;");
});

test("DOM summaries expose actionable controls without script or form values", async () => {
  put("site.html", '<title>Sign in</title><form><input type="hidden" value="secret-dom-value-1"><input name="user" value="secret-dom-value-2"><textarea>secret-dom-value-3</textarea>' +
    '<script>secret-dom-value-4</script><button onclick="secret-dom-value-5">Go</button><a href="/profile?token=secret-dom-value-6">Account</a><div hidden>secret-dom-value-7</div></form>');
  const out = await search({ file_glob_patterns: ["site.html"], summary: true });
  assert.match(out, /Sign in[\s\S]*user[\s\S]*Go[\s\S]*profile[\s\S]*Account/);
  assert.doesNotMatch(out, /secret-dom-value-[1-7]/);
});

test("Git previews preserve branches, staged state, subjects and exit status", async () => {
  const git = async (output) => text(await runOutput({ output, exit_code: 0 }));
  const status = await git('On branch develop\nChanges to be committed:\n  modified: a.js\nChanges not staged for commit:\n  modified: b.js\nUntracked files:\n  c.js');
  assert.match(status, /exit 0[\s\S]*develop\nM  a.js\n M b.js\n\?\? c.js/);
  const log = await git("commit " + "a".repeat(40) + "\nAuthor: somebody\n\n    First line\n    body");
  assert.match(log, /aaaaaaaaaaaa First line/);
  assert.doesNotMatch(log, /Author|body/);
});

test("token benchmark guards both output size and essential information", async () => {
  for (const row of await benchmark()) assert.ok(row.pass, JSON.stringify(row));
});
