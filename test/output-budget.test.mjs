import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSearch } from "../src/tools/search.mjs";
import { runEdit } from "../src/tools/edit.mjs";
import { runSql, closeSqlConnections } from "../src/tools/sql.mjs";

const cwd = mkdtempSync(join(tmpdir(), "tokensaver-output-"));
after(async () => {
  await closeSqlConnections();
  rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
});
const put = (name, body) => writeFileSync(join(cwd, name), body);
const rows = Array.from({ length: 120 }, (_, i) => "row " + i + " " + "x".repeat(40));
const read = async (path, opts = {}) => {
  const r = await runSearch({ cwd, file_glob_patterns: [path], ...opts });
  assert.ok(!r.isError, r.content[0].text);
  return r.content[0].text;
};
const id = (out) => out.match(/<snapshot id="([^"]+)"/)?.[1];

test("snapshot chain handles edits, insertions and deletions without echoing unchanged lines", async () => {
  const lines = [...rows];
  const get = async (snapshot) => {
    put("history.txt", lines.join("\n"));
    return read("history.txt", { snapshot });
  };
  const full = await get();
  assert.ok(id(full));
  const unchanged = await get(id(full));
  assert.equal(id(unchanged), id(full));
  assert.match(unchanged, /unchanged="1"/);
  assert.doesNotMatch(unchanged, /row 80/);
  lines[10] = "changed";
  const changed = await get(id(full));
  assert.match(changed, /row="11" remove="1" insert="1">\n11:changed/);
  assert.notEqual(id(full), id(changed));
  lines.splice(10, 0, "added");
  const added = await get(id(changed));
  assert.match(added, /row="11" remove="0" insert="1">\n11:added/);
  assert.doesNotMatch(added, /row 90/);
  lines.splice(10, 2);
  assert.match(await get(id(added)), /row="11" remove="2" insert="0"/);
});

test("snapshots isolate scopes, range gaps and changed file inventories", async () => {
  put("block1.txt", rows.join("\n"));
  const args = { snapshot: "new" };
  const full = await read("block*.txt", args);
  put("block2.txt", "new file");
  assert.match(await read("block*.txt", { snapshot: id(full) }), /new file/);
  const ranged = await read("block1.txt#5-55", args);
  assert.ok(id(ranged));
  assert.match(await read("block1.txt#6-55", { snapshot: id(ranged) }), /6:row 5/);
  assert.match(await read("block1.txt", { snapshot: "missing" }), /1:row 0/);
  assert.doesNotMatch(await read("block1.txt", { snapshot: "off" }), /<snapshot/);
  const mixed = await runSearch({ cwd, file_glob_patterns: ["block*.txt"], snapshot: id(full), content_regex: "row" });
  assert.match(mixed.content[0].text, /1:row 0/);
  assert.doesNotMatch(mixed.content[0].text, /<changes/);
});

test("partial reads do not create or consume snapshots", async () => {
  put("partial.txt", rows.join("\n"));
  const snapshot = id(await read("partial.txt"));
  assert.ok(snapshot);
  const limited = await read("partial.txt", { lines_per_file: 2, snapshot });
  assert.match(limited, /118 lines from L3/);
  assert.doesNotMatch(limited, /<snapshot|<changes/);
  assert.doesNotMatch(await read("partial.txt", { max_line_length: 12, snapshot }), /<snapshot|<changes/);
  put("partial.txt", "a".repeat(40000));
  assert.doesNotMatch(await read("partial.txt", { max_line_length: 0, snapshot }), /<snapshot|<changes/);
});

test("expired and evicted snapshot references fall back to complete reads", async (t) => {
  put("age.txt", "reference text");
  const first = id(await read("age.txt", { snapshot: "new" }));
  for (let i = 0; i < 32; i++) await read("age.txt", { snapshot: "new" });
  const result = await read("age.txt", { snapshot: first });
  assert.match(result, /reference text/);
  const later = Date.now() + 16 * 60_000;
  t.mock.method(Date, "now", () => later);
  assert.match(await read("age.txt", { snapshot: id(result) }), /reference text/);
});

test("a single matching file gets the normal limit even in a broad glob", async () => {
  for (let i=0; i<15; i++) put("sparse-"+i+".txt", i === 14 ? rows.join("\n") : "empty");
  const out = await read("sparse-*.txt",{content_regex:"row"});
  assert.match(out,/120:row 119/);
  assert.ok(id(out));
});

test("adaptive search retains later files and honors explicit budgets", async () => {
  for (let i = 0; i < 20; i++) put("wide-" + i + ".txt", rows.join("\n"));
  const broad = await read("wide-*.txt", { content_regex: "row" });
  assert.equal(broad.match(/total-matches="120"/g)?.length, 20);
  assert.match(broad, /\[\+\d+ from L\d+\]/);
  const explicit = await read("wide-*.txt", { content_regex: "row", lines_per_file: 50 });
  assert.match(explicit, /50:row 49/);
  const narrow = await read("wide-*.txt", { content_regex: "row", file_limit: 1 });
  assert.match(narrow, /120:row 119/);
});

test("compact Edit coalesces advice, retaining file results and errors", async () => {
  const source = rows.join("\n");
  const edit = async (compact) => {
    const edits = ["first.txt", "last.txt"].map((file_path) => {
      put(file_path, source);
      return { file_path, old_string: source, new_string: "changed" };
    });
    edits.push({ file_path: "last.txt", old_string: "absent", new_string: "oops" });
    const result = await runEdit({ cwd, edits, compact });
    assert.ok(result.isError);
    return result.content[0].text;
  };
  const short = await edit(true);
  const detailed = await edit(false);
  assert.equal(short.match(/Large old_string/g)?.length, 1);
  assert.equal(detailed.match(/Large .old_string/g)?.length, 2);
  assert.match(short, /first\.txt[\s\S]*last\.txt/);
  assert.ok(short.length < detailed.length);
});

put("fixture.sqlite", "");
const sql = async (query, opts = {}) => {
  const result = await runSql({ cwd, connection_string: "sqlite:fixture.sqlite", sql: query, ...opts });
  assert.ok(!result.isError, result.content[0].text);
  return result.content[0].text;
};
test("compact SQL preserves run order, quoted cells and null versus empty", async () => {
  const result = await sql("SELECT 'a,b' AS v UNION ALL SELECT 'a,b' UNION ALL SELECT NULL UNION ALL SELECT '' UNION ALL SELECT 'a,b'", { format: "compact" });
  const data = JSON.parse(result.split("\n")[0]);
  assert.deepEqual(data.runs, [[2, ["a,b"]], [1, [null]], [1, [""]], [1, ["a,b"]]]);
  assert.match(result, /\(5 rows\)/);
});

test("SQL budgets retain parseable results and accurate counts, including tiny previews", async () => {
  const query = "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<500) SELECT i, printf('%060d',i) AS value FROM n";
  for (const format of ["csv", "table", "json-csv", "compact"]) {
    const preview = await sql(query, { format, auto_limit: false, max_output_chars: 340 });
    assert.ok(preview.length <= 340);
    assert.match(preview, /showing [1-9]\d* of 500 rows/);
    if (format === "compact" || format === "json-csv") JSON.parse(preview.split("\n")[0]);
  }
  assert.match(await sql(query, { format: "table", max_output_chars: 1 }), /showing 0 of 500 rows/);
  assert.match(await sql(query), /showing .* of 500 rows/);
  assert.match(await sql(query, { max_output_chars: 0 }), /\(500 rows\)/);
  assert.equal((await runSql({ sql: query, max_output_chars: -1 }))._meta.errorCode, "SQL_BAD_ARGS");
  const batch = await sql("", { action: "queries", queries: [{ sql: query }, { sql: query }], max_output_chars: 680 });
  assert.equal(batch.match(/of 500 rows/g)?.length, 2);
});
