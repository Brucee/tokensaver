import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import { runSearch } from "../src/tools/search.mjs";
import { runOutput } from "../src/tools/run.mjs";
import { indexedSymbols } from "../src/lib/symbol-index.mjs";
import { snapshotRead } from "../src/lib/read-snapshot.mjs";

const cwd = mkdtempSync(join(tmpdir(), "tokensaver-local-"));
const previousHome = process.env.TOKENSAVER_HOME;
process.env.TOKENSAVER_HOME = join(cwd, "home");
after(() => {
  if (previousHome == null) delete process.env.TOKENSAVER_HOME;
  else process.env.TOKENSAVER_HOME = previousHome;
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
});
const put = (file, data) => writeFileSync(join(cwd, file), data);
const search = async (pattern, options = {}) => {
  const r = await runSearch({ cwd, file_glob_patterns: [pattern], ...options });
  assert.ok(!r.isError, r.content[0].text);
  return r.content[0].text;
};
const id = (out) => out.match(/<snapshot id="([^"]+)"/)?.[1];
const filter = async (output, opts) => (await runOutput({ output, ...opts })).content[0].text;

test("distant changes produce independent patches in descending original order", async () => {
  const lines = Array.from({length: 1000}, (_, i) => "Line " + i);
  put("distant.txt", lines.join("\n"));
  const opts = { lines_per_file: 0 };
  const full = await search("distant.txt", opts);
  lines[9] = "first edit";
  lines[899] = "last edit";
  put("distant.txt", lines.join("\n"));
  const delta = await search("distant.txt", { ...opts, snapshot: id(full) });
  assert.equal(delta.match(/<delta /g)?.length, 2);
  assert.match(delta, /row="900"[\s\S]*900:last edit[\s\S]*row="10"[\s\S]*10:first edit/);
  assert.doesNotMatch(delta, /Line 500/);
});

test("replaying multi-hunk patches reproduces insertions, deletions and replacements", () => {
  const a = Array.from({ length: 60 }, (_, i) => "line " + i);
  const view = (lines, token) => snapshotRead({ token, scope: "scope", numbered: false,
    full: lines.join("\n") + " ".repeat(1200), header: "", footer: "",
    files: [{ path: "f", content: lines.join("\n") }] });
  const base = id(view(a, "new"));
  for (let i = 0; i < 20; i++) {
    const b = [...a];
    b.splice(i, 2, "edited");
    b.splice(35 + i, 0, "added", "again");
    b.pop();
    const out = view(b, base);
    const copy = [...a];
    for (const [, pos, remove, count, text] of out.matchAll(/<delta path="f" row="(\d+)" remove="(\d+)" insert="(\d+)">\n([\s\S]*?)<\/delta>/g)) {
      const insert = text ? text.trimEnd().split("\n") : [];
      assert.equal(insert.length, Number(count));
      copy.splice(pos - 1, Number(remove), ...insert);
    }
    assert.deepEqual(copy, b);
  }
});

test("snapshots for summaries and regex results are scoped to the view", async () => {
  const rows = Array.from({length: 70}, (_,i) => "function part" + i + "() {\n  const a = 1;\n  return a;\n}");
  put("scope.js", rows.join("\n"));
  const run = (snapshot, args) => search("scope.js", { snapshot, ...args });
  const first = await run("new", { summary: true });
  assert.match(await run(id(first), { summary: true }), /unchanged="1"/);
  const regex = { content_regex: "function part" };
  const second = await run(id(first), regex);
  assert.doesNotMatch(second, /<changes/);
  assert.match(await run(id(second), regex), /unchanged="1"/);
  rows[2] = rows[2].replace("part2", "partNew");
  put("scope.js", rows.join("\n"));
  const change = await run(id(second), regex);
  assert.match(change, /<delta[\s\S]*function partNew/);
  assert.doesNotMatch(change, /part62/);
  assert.doesNotMatch(await run("new", { ...regex, lines_per_file: 1 }), /<snapshot/);
});

test("structured previews cap repetitive collections, depth and sensitive fields", async () => {
  put("config.json", JSON.stringify({ items: Array.from({ length: 1000 }, (_, i) => ({ id: i })), password: "unsafe" }));
  const limited = await search("config.json", { summary: true });
  assert.match(limited, /997 items/);
  assert.doesNotMatch(limited, /unsafe/);
  assert.match(await search("config.json", { max_line_length: 0 }), /unsafe/);
  put("conf.yaml", "service:\n  port: 4000\n  api_key: unsafe");
  put("conf.toml", "[service]\nport=4000\napi_key='unsafe'");
  for (const ext of ["yaml", "toml"]) {
    const s = await search("conf." + ext, { summary: true });
    assert.match(s, /"port":4000/);
    assert.doesNotMatch(s, /unsafe/);
  }
  put("data.jsonl", '{"a":1}\n'.repeat(20));
  assert.match(await search("data.jsonl", { summary: true }), /"records":20/);
  put("bad.json", "bad syntax");
  assert.match(await search("bad.json", { summary: true }), /1:bad syntax/);
});

test("symbol index is persistent, source-free, invalidated by content and repairable", async () => {
  let builds = 0;
  const build = () => { builds++; return [[1, 3, 1, 1, 3, 1, 1, 3]]; };
  const get = (s) => indexedSymbols("javascript", s, build);
  await get("unique source text");
  await get("unique source text");
  assert.equal(builds, 1);
  await get("second source text");
  assert.equal(builds, 2);
  const dir = join(process.env.TOKENSAVER_HOME, "symbol-index");
  for (const file of readdirSync(dir)) {
    assert.doesNotMatch(readFileSync(join(dir, file), "utf8"), /source text/);
    writeFileSync(join(dir, file), "{broken");
  }
  await get("unique source text");
  assert.equal(builds, 3);
});

test("semantic search ranks across files, respects ignores and reindexes renames", async () => {
  put(".gitignore", "hidden.js\n");
  put("hidden.js", "function calculateUserSavings() { return 100; }");
  put("z.js", "function calculateSavings() {\n  return 42;\n}\n");
  put("a.js", "function unrelated() { return 42; }");
  const opts = { semantic: "come si calcola il risparmio?", file_limit: 1 };
  const result = await search("*.js", opts);
  assert.match(result, /calculateSavings/);
  assert.doesNotMatch(result, /hidden\.js|unrelated|return 42/);
  assert.match(await search("*.js", { semantic: "compute savings", summary: false }), /return 42/);
  put("z.js", "function calculatePrice() {\n  return 42;\n}\n");
  assert.doesNotMatch(await search("*.js", { symbol: "calculateSavings" }), /z.js/);
  assert.match(await search("*.js", { semantic: "prezzo" }), /calculatePrice/);
  const bad = await runSearch({ cwd, semantic: "cost", symbol: "price" });
  assert.equal(bad._meta.errorCode, "SEARCH_BAD_ARGS");
});

test("BPE caps multilingual text and special tokens without a reusable partial snapshot", async () => {
  put("tokens.txt", "漢字 áàè 🐱 <|endoftext|>\n".repeat(220));
  const result = await search("tokens.txt", { snapshot: "new", max_tokens: 80 });
  assert.ok(encode(result, { disallowedSpecial: new Set() }).length <= 80);
  assert.match(result, /Token limit/);
  assert.doesNotMatch(result, /<snapshot|�/);
  assert.equal((await runSearch({ cwd, type: "txt", max_tokens: 1 })).isError, true);
});

test("log filter keeps failures, distinct errors, counts, totals and ordered diffs", async () => {
  const stack = "Error: bad\n" + Array.from({ length: 7 }, (_, i) => "    at call" + i).join("\n");
  const out = await filter(["ok 1 - works", stack, stack, "not ok 2 - broken", "# pass 1", "Warning: check"].join("\n"), { exit_code: 3 });
  assert.match(out, /exit 3/);
  assert.match(out, /\+3 frames \[×2\]/);
  assert.match(out, /not ok 2 - broken/);
  assert.match(out, /# pass 1/);
  assert.match(out, /Warning: check/);
  assert.doesNotMatch(out, /ok 1 - works/);
  const diff = await filter("diff --git a/a b/a\n context\n-old\n+new\n+Error\n+new");
  assert.match(diff, /-old\n\+new\n\+Error\n\+new/);
  assert.doesNotMatch(diff, /\n context/);
  const tiny = await filter("line\n".repeat(200) + "Error: crash\n" + "log ".repeat(300), { max_tokens: 64 });
  assert.ok(encode(tiny).length <= 64);
  assert.match(tiny, /Error: crash/);
});

test("CLI processes piped output and refuses command arguments", () => {
  const cli = (...args) => spawnSync(process.execPath, ["scripts/tokensaver.mjs", "run", ...args],
    { input: "Error: invalid\nError: invalid\n", encoding: "utf8", windowsHide: true });
  assert.match(cli().stdout, /invalid \[×2\]/);
  assert.notEqual(cli("anything").status, 0);
});
