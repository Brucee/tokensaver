import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSearch } from "../src/tools/search.mjs";

const cwd = mkdtempSync(join(tmpdir(), "tokensaver-compact-"));
after(() => rmSync(cwd, { recursive: true, force: true }));
const put = (path, text) => writeFileSync(join(cwd, path), text);
const search = async (paths, options = {}) => {
  const result = await runSearch({ file_glob_patterns: paths, ...options }, { cwd });
  assert.ok(!result.isError, result.content[0].text);
  return result.content[0].text;
};
const numbers = (s) => [...s.matchAll(/^(\d+):/gm)].map((m) => Number(m[1]));
const counts = { content_regex: "hit", output_mode: "file_paths_with_match_count" };
put("a&b.txt", "hit hit\nmiss\n");
put("list.txt", "a\r\nb\r\nc\r\nd\r\ne\r\nf\r\n");
put("example.ts", [
  "// 🐈 non-ASCII prefix", "class App {", "  run() {", "    const x = 1;",
  "    hit(x);", "    hit(2);", "  }", "  unrelated() {", "    hit(3);",
  "    return 3;", "  }", "}", "function other() {", "  return 7;", "}",
].join("\n"));

test("compact counts keep occurrence totals, escaped paths and a reusable timestamp", async () => {
  const paths = ["a&b.txt", "list.txt"];
  const short = await search(paths, counts);
  const full = await search(paths, { ...counts, compact: false });
  assert.match(short, /<file path="a&amp;b.txt" total-matches="2" \/>/);
  assert.match(short, /<search_result if_modified_since="/);
  assert.doesNotMatch(short, /list\.txt|size=|modified=/);
  assert.match(full, /size="[^"]+" modified="[^"]+" total-matches="2">/);
  assert.ok(short.length < full.length);
});

test("unchanged files keep their status and never count as a hit", async () => {
  put("old.txt", "hit");
  utimesSync(join(cwd, "old.txt"), 100, 100);
  const options = { ...counts, if_modified_since: "2001-01-01T00:00:00Z", file_limit: 1 };
  put("recent.txt", "hit");
  const short = await search(["old.txt", "recent.txt"], options);
  assert.match(short, /<file path="old.txt" status="unchanged" \/>/);
  assert.match(short, /<file path="recent.txt" total-matches="1" \/>/);
  const full = await search(["old.txt"], { ...options, compact: false });
  assert.match(full, /size="[^"]+" modified="[^"]+" status="unchanged"/);
  assert.doesNotMatch(full, /total-matches/);
});

test("read ranges merge duplicates, reversed input order, gaps and open ends", async () => {
  const ranges = ["5", "2-3", "2-3", "1-2", "6-99", "4-3", "50"];
  const out = await search(ranges.map((r) => "list.txt#" + r));
  assert.deepEqual(numbers(out), [1, 2, 3, 5, 6]);
  assert.match(out, /1:a\n2:b\n3:c\n5:e\n6:f/);
});

test("scoped summary includes visible declarations once, preserving context and totals", async () => {
  const options = { content_regex: "hit", summary: true, lines_per_file: 2, lines_before: 1 };
  const out = await search(["example.ts"], options);
  assert.deepEqual(numbers(out), [2, 3, 4, 5, 6]);
  assert.match(out, /total-matches="3"/);
  assert.match(out, /\[\+1 from L9\]/);
  assert.doesNotMatch(out, /size="|modified="/);
  assert.doesNotMatch(out, /unrelated|other|--- Matches ---/);
  const full = await search(["example.ts"], { ...options, compact: false });
  assert.match(full, /function other/);
  assert.match(full, /--- Matches ---/);
  assert.match(full, /1 more matches truncated.*match lines: 9/);
  assert.match(full, /size="[^"]+" modified="/);
  assert.ok(out.length < full.length);
  assert.match(await search(["example.ts"], { summary: true }), /function other/);
});

test("matching signatures, nested arrows and match context never duplicate lines", async () => {
  put("arrows.js", "const hit = () => {\n  return [1].map(x => {\n    return hit(x);\n  });\n};\n");
  const out = await search(["arrows.js"], { content_regex: "hit", summary: true });
  assert.deepEqual(numbers(out), [1, 2, 3]);
});

test("Python headers skip unrelated bodies and handle multiline declarations", async () => {
  put("module.py", "def useful(\n    arg,\n):\n    unrelated = 0\n    return hit(arg)\n");
  const out = await search(["module.py"], { content_regex: "hit", summary: true });
  assert.deepEqual(numbers(out), [1, 2, 3, 5]);
});

test("without a grammar, scoped summary retains multiline matches and context", async () => {
  const options = { content_regex: "b.*d", multiline: true, lines_after: 1 };
  const out = await search(["list.txt"], { ...options, summary: true });
  assert.deepEqual(numbers(out), [2, 3, 4, 5]);
});

test("count mode does not hide errors or invent counts without a regex", async () => {
  put("binary.dat", "\0");
  assert.match(await search(["binary.dat"], counts), /status="error"[\s\S]*binary file/);
  assert.doesNotMatch(await search(["list.txt"], { output_mode: counts.output_mode }), /total-matches/);
});

test("compact repeats group unchanged files, preserving changed files and errors", async () => {
  for (const name of ["past1.txt", "past2.txt"]) {
    put(name, "hit");
    utimesSync(join(cwd, name), 100, 100);
  }
  put("present.txt", "hit");
  put("invalid.dat", "\0");
  const opts = { content_regex: "hit", if_modified_since: "2001-01-01T00:00:00Z", file_limit: 1 };
  const paths = ["past*.txt", "present.txt", "invalid.dat"];
  const mixed = await search(["past*.txt", "past1.txt"], counts);
  assert.equal(mixed.match(/total-matches="1"/g)?.length, 2);
  const short = await search(paths, opts);
  assert.match(short, /<unchanged count="2" \/>/);
  assert.match(short, /present.txt" total-matches="1"/);
  assert.match(short, /status="error"/);
  assert.doesNotMatch(short, /past[12]/);
  const full = await search(paths, { ...opts, compact: false });
  assert.equal(full.match(/status="unchanged"/g)?.length, 2);
  assert.doesNotMatch(full, /<unchanged/);
});

test("long lines preserve distinct hits, line numbers and Unicode with CRLF", async () => {
  const pad = "x".repeat(240);
  put("long.txt", "intro\r\n" + pad + "🐈alpha" + pad + "beta" + pad + "\r\nend");
  const opts = { content_regex: "🐈alpha|beta", max_line_length: 40 };
  const result = await search(["long.txt"], opts);
  assert.match(result, /2:….*🐈alpha.*….*beta.*…/);
  assert.match(result, /total-matches="2"/);
  assert.doesNotMatch(result, /x{41}/);
  const full = await search(["long.txt"], { ...opts, max_line_length: 0 });
  assert.ok(full.includes(pad + "🐈alpha" + pad + "beta" + pad));
});

test("a multiline hit keeps both edges of long lines", async () => {
  const pad = "z".repeat(200);
  put("edges.txt", pad + "start\nend" + pad);
  const t = await search(["edges.txt"], { content_regex: "start\\nend", max_line_length: 16 });
  assert.match(t, /1:….*start\n2:end.*…/);
});

test("symbol returns definitions, ignores calls, names in strings and partial matches", async () => {
  put("defs.js", "// run()\nrun();\nfunction runner() {}\nexport function run() {\n  return 7;\n}\nconst text = 'run';");
  const opts = { symbol: "run" };
  const full = await search(["defs.js"], opts);
  assert.deepEqual(numbers(full), [4, 5, 6]);
  assert.match(full, /total-matches="1"/);
  const head = await search(["defs.js"], { ...opts, summary: true });
  assert.deepEqual(numbers(head), [4]);
  const paths = await search(["defs.js", "example.ts"], { symbol: "RUN", ignore_case: true, output_mode: "file_paths_only" });
  assert.match(paths, /defs.js\nexample.ts/);
  assert.doesNotMatch(paths, /return 7/);
  assert.doesNotMatch(await search(["defs.js"], { symbol: "RUN" }), /<file path/);
});

test("symbol works for methods, classes, arrow functions, name collisions and ranges", async () => {
  assert.deepEqual(numbers(await search(["example.ts"], { symbol: "run" })), [3, 4, 5, 6, 7]);
  assert.deepEqual(numbers(await search(["example.ts"], { symbol: "App", summary: true })), [2]);
  put("defs.ts", "const work = () => {\n  return 1;\n};\nclass B {\n  work() {\n    return 2;\n  }\n}");
  const short = await search(["defs.ts"], { symbol: "work", output_mode: counts.output_mode });
  assert.match(short, /total-matches="2"/);
  assert.deepEqual(numbers(await search(["defs.ts#4-8"], { symbol: "work" })), [5, 6, 7]);
  const limited = await search(["defs.ts"], { symbol: "work", lines_per_file: 1 });
  assert.deepEqual(numbers(limited), [1, 2, 3]);
  assert.match(limited, /\[\+1 from L5\]/);
});

test("symbol rejects ambiguous queries and skips unsupported files without reading images", async () => {
  for (const args of [{symbol:" "}, {symbol:"run", content_regex:"run"}]) {
    const r = await runSearch(args, { cwd });
    assert.equal(r._meta.errorCode, "SEARCH_BAD_ARGS");
  }
  put("ignored.png", "fake image");
  const r = await runSearch({ symbol: "run", file_glob_patterns: ["list.txt", "ignored.png"] }, { cwd });
  assert.equal(r.content.length, 1);
  assert.match(r.content[0].text, /2 file\(s\) skipped without symbol grammar/);
});

test("symbol supports declarations across the shipped grammars", async () => {
  const samples = {
    py: "@decorator\ndef work():\n    return 1",
    c: "int work() {\n  return 1;\n}",
    cpp: "int A::work() {\n  return 1;\n}",
    go: "package main\nfunc work() int {\n  return 1\n}",
    java: "class A {\n  int work() {\n    return 1;\n  }\n}",
    php: "<?php\nfunction work() {\n  return 1;\n}",
    rs: "fn work() -> i32 {\n  return 1;\n}",
    tsx: "export function work() {\n  return 1;\n}",
  };
  for (const [ext, body] of Object.entries(samples)) {
    const path = "work." + ext;
    put(path, body);
    const out = await search([path], { symbol: "work" });
    assert.match(out, /total-matches="1"/, ext + ": " + out);
    assert.match(out, /return 1/, ext);
    if (ext === "py") assert.match(out, /1:@decorator/);
  }
});

test("broad searches never let one file's expanded hits push later files out", async () => {
  mkdirSync(join(cwd, "broad"), { recursive: true });
  for (let i = 0; i < 20; i++) {
    const hits = i < 3 ? Array.from({ length: 600 }, (_, k) => "const hit" + k + " = " + k + "; // padding padding padding") : [];
    put("broad/f" + String(i).padStart(2, "0") + ".js", [...hits, "const other = 1;", ""].join("\n"));
  }
  const out = await search(["broad/*.js"], { content_regex: "hit\\d+" });
  assert.doesNotMatch(out, /status="(?:omitted|truncated)"|total-content cap/);
  for (const name of ["f00", "f01", "f02"]) {
    const body = new RegExp('<file path="broad/' + name + '\\.js"[^>]*>([\\s\\S]*?)</file>').exec(out)?.[1] ?? "";
    assert.match(body, /hit0 = 0/, name + " must keep visible hits");
  }
  assert.match(out, /\[\+\d+ from L\d+\]/);
});
