import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { runSearch } from "../src/tools/search.mjs";
import { runInspect } from "../src/tools/inspect.mjs";
import { runOutput } from "../src/tools/run.mjs";
import { trackedCall } from "../src/lib/usage-context.mjs";
import { tokenCount } from "../src/lib/token-budget.mjs";

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "adaptive-"));
  const home = join(cwd, ".local");
  const old = process.env.TOKENSAVER_HOME;
  process.env.TOKENSAVER_HOME = home;
  t.after(() => {
    if (old == null) delete process.env.TOKENSAVER_HOME;
    else process.env.TOKENSAVER_HOME = old;
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  });
  const write = (file, body) => writeFileSync(join(cwd, file), body);
  async function call(name, fn, args, contextId = "a") {
    const out = await trackedCall(name, fn, args, { cwd, contextId });
    assert.ok(!out.isError, out.content[0].text);
    return out.content[0].text;
  }
  return { cwd, home, write, search: (args, id) => call("Search", runSearch, args, id),
    stats: async () => JSON.parse(await call("Inspect", runInspect, {stats:true})),
    run: (args, id) => call("Run", runOutput, args, id) };
}
const file = path => ({ file_glob_patterns: [path] });
const lines = n => Array.from({length:n}, (_,i) => "export const entry" + i + " = " + i + ";").join("\n");

test("compact counts preserve escaping, hit counts, errors and timestamps", async t => {
  const { write, search, stats } = setup(t);
  for (const name of ["a&b.js","b.js","c.js"]) write(name,"count count\ncount");
  write("binary.js","\0");
  const opts = {...file("*.js"), content_regex:"count", output_mode:"file_paths_with_match_count"};
  const result = await search(opts);
  assert.match(result,/path\tmatches\na&amp;b.js\t3/);
  assert.match(result,/binary.js"[^>]+status="error"/);
  assert.equal(result.match(/\t3$/gm).length,3);
  assert.match(result,/if_modified_since=/);
  assert.ok((await stats()).last.reduced > 0);
  assert.equal((await search({...opts,compact:false})).match(/total-matches="3"/g).length,3);
});

test("in-batch references are same-file, exact and confined to complete source queries",async t => {
  const {write,search,stats} = setup(t);
  write("x.js",lines(90));
  write("copy.js",lines(90));
  const queries = [file("x.js#1-55"),file("x.js#30-80"),file("copy.js#30-80"),file("x.js#1-80")];
  const out = await search({queries});
  assert.match(out,/see query 1 #30-55\]\n56:export const entry55/);
  assert.match(out,/copy.js">\n30:export const entry29/);
  assert.match(out,/\[query 4\][\s\S]*see query 1 #1-55\]\n\[see query 2 #56-80/);
  assert.equal((await stats()).foldedLines,106);
  for (const options of [{snapshot:"new"},{compact:false},{max_tokens:420}]) {
    const full = await search({queries,...options});
    assert.doesNotMatch(full,/see query/);
    if (options.max_tokens) assert.ok(await tokenCount(full) <= options.max_tokens);
  }
  const clipped = await search({queries:[{...file("x.js"),max_tokens:90},file("x.js#40-50")]});
  assert.match(clipped,/Token limit reached[\s\S]*40:export const entry39/);
  assert.doesNotMatch(clipped,/see query/);
});

test("sparse numbering round-trips ambiguous text and preserves precision modes",async t=>{
  const {write,search} = setup(t);
  const rows = lines(180).split("\n");
  rows[2] = "123:ambiguous";
  rows[3] = "</file>";
  rows[4] = "";
  rows[5] = "[see query 1 #1-4]";
  rows[6] = "  text";
  write("demo.txt",rows.join("\n"));
  const opts = {...file("demo.txt"), sparse_lines:true};
  const text = await search(opts);
  assert.match(text,/line-step="10"/);
  assert.doesNotMatch(text,/<snapshot id=|^2:export/m);
  const body = text.split('line-step="10">\n')[1].split("\n</file>")[0];
  const restored = body.split("\n").map((row,i)=>{
    const anchor = (i+1)+":";
    if (i%10===0) assert.ok(row.startsWith(anchor));
    return row.startsWith(anchor) ? row.slice(anchor.length) : row;
  });
  assert.deepEqual(restored,rows);
  for (const extra of [{sparse_lines:false},{snapshot:"new"},{page_lines:60},file("demo.txt#1-70"),
    {content_regex:"export"},{compact:false}]) {
    assert.match(await search({...opts,...extra}),/^2:export/m);
  }
  assert.match(await search({sparse_lines:true,queries:[file("demo.txt"),file("demo.txt#10-40")]}),/see query 1 #10-40/);
});

test("compact batch shares metadata and recycles spare budget in either order", async t => {
  const { write, search } = setup(t);
  write("long.js", lines(62));
  write("tiny.js", "const tiny = 1;");
  const queries = [file("long.js"), file("tiny.js")];
  for (const order of [queries, [...queries].reverse()]) {
    const out = await search({ queries:order, max_tokens:850 });
    assert.match(out,/entry61/);
    assert.match(out,/const tiny/);
    assert.equal(out.match(/<cwd /g).length,1);
    assert.equal(out.match(/<search_result /g).length,1);
    assert.ok(await tokenCount(out) <= 850);
    const small = await search({ queries:order, max_tokens:260 });
    assert.match(small,/const tiny/);
    assert.match(small,/Token limit reached/);
    assert.ok(await tokenCount(small) <= 260);
  }
  const sublimit = await search({ queries:[{...queries[0],max_tokens:110},queries[1]] });
  assert.match(sublimit,/Token limit reached[\s\S]*const tiny/);
  const expanded = await search({ queries, compact:false });
  assert.equal(expanded.match(/<cwd /g).length,2);
  assert.equal(expanded.match(/<search_result /g).length,2);
});

test("batch reuse requires visible complete reads, preserves changes and measures text", async t => {
  const { write, search, stats } = setup(t);
  write("a.js", lines(50));
  write("b.js", lines(20));
  const queries = [file("a.js"),file("b.js")];
  await search({ queries, max_tokens:200 });
  assert.equal((await stats()).last.limited,true);
  assert.equal((await stats()).tokens.Search.reduced,0);
  const first = await search({ queries, reuse:true });
  assert.doesNotMatch(first,/see Search/);
  const next = await search({ queries, reuse:true });
  assert.equal(next.match(/see Search/g).length,2);
  const stat = await stats();
  assert.equal(stat.foldedLines,70);
  assert.equal(stat.last.output,await tokenCount(next));
  assert.equal(stat.last.reduced,stat.last.before - stat.last.output);
  assert.ok(stat.last.reduced > 600);
  assert.doesNotMatch(await search({ queries, reuse:true }, "other"),/see Search/);
  write("a.js",lines(50).replace("entry25","changed"));
  assert.match(await search({ queries, reuse:true }),/changed/);
  assert.match(await search({ queries, reuse:true, snapshot:"new" }),/entry12/);
  assert.match(await search({ queries, reuse:true, snapshot:"auto" }),/unchanged="1"/);
  assert.doesNotMatch(await search({ queries }),/see Search/);
});

test("partial batches and oversized deltas never provide hidden baselines", async t => {
  const { cwd, write, search } = setup(t);
  write("a.js",lines(80));
  const queries = [file("a.js"), {content_regex:"["}];
  const failed = await trackedCall("Search",runSearch,{ queries },{ cwd,contextId:"a" });
  assert.ok(failed.isError);
  assert.doesNotMatch(await search({ ...file("a.js"),reuse:true }),/see Search/);
  queries.pop();
  await search({queries,snapshot:"new"});
  write("a.js",lines(80).replace("entry4","renamed"));
  const small = await search({queries,snapshot:"auto",max_tokens:80});
  assert.doesNotMatch(small,/<changes |<snapshot /);
  assert.match(await search({queries,snapshot:"auto"}),/renamed/);
});

test("Adaptive marks only shortened outlines", async t => {
  const {write,search} = setup(t);
  write(".tokensaver.json",'{"profile":"Adaptive"}');
  write("small.txt","plain text");
  write("simple.js","export const count = 1;\n");
  assert.doesNotMatch(await search(file("*.txt")),/Adaptive outline/);
  const simple = await search(file("*.js"));
  assert.match(simple,/export const count/);
  assert.doesNotMatch(simple,/Adaptive outline/);
});

test("Adaptive outlines broad reads, expands targeted reads and honors overrides", async t => {
  const { write, search } = setup(t);
  write(".tokensaver.json",'{"profile":"Adaptive"}');
  write("mod.js","export function total() {\n  const detail = 123;\n  return detail;\n}");
  const overview = await search(file("*.js"));
  assert.match(overview,/Adaptive outline[\s\S]*total/);
  assert.doesNotMatch(overview,/const detail/);
  for (const options of [file("mod.js"), {...file("*.js"), summary:false},
      {...file("*.js"), max_tokens:400}, {symbol:"total"}])
    assert.match(await search(options),/const detail/);
  write("many.js",lines(510));
  const expanded = await search({...file("many.js"),lines_per_file:0});
  assert.match(expanded,/entry509/);
  assert.ok(await tokenCount(expanded) > 4500);
  assert.ok(await tokenCount(await search({...file("many.js"),max_tokens:250})) <= 250);
});

test("Adaptive reserves more log space for diagnostics and keeps explicit limits", async t => {
  const { write, run, stats } = setup(t);
  write(".tokensaver.json",'{"profile":"Adaptive"}');
  const output = lines(130);
  assert.match(await run({output}),/Token limit reached/);
  const failed = { output:"Error: regression\n" + output };
  assert.match(await run(failed),/entry129/);
  assert.match(await run({...failed,max_tokens:120}),/Token limit reached/);
  assert.equal((await stats()).tokens.Run.limited,2);
  assert.equal((await stats()).tokens.Run.reduced,0);
});

test("named logs retain status, report regressions, isolate context and never persist raw logs", async t => {
  const { run, home, stats } = setup(t);
  const args = { compare:"unit", output:"not ok 1 - secret_fail\nError: private_message\n# fail 1", exit_code:1 };
  assert.match(await run(args),/private_message/);
  const again = await run(args);
  assert.match(again,/exit 1[\s\S]*2 still present[\s\S]*# fail 1/);
  assert.doesNotMatch(again,/private_message/);
  assert.match(await run(args,"b"),/private_message/);
  assert.match(await run({...args,compare:"other"}),/private_message/);
  const changed = await run({...args,output:args.output.replace("private_message","regression")});
  assert.match(changed,/1 new\/changed, 1 still present[\s\S]*Error: regression/);
  const ok = await run({...args,output:"ok 1 - good\n# fail 0",exit_code:0});
  assert.match(ok,/exit 0[\s\S]*2 no longer reported[\s\S]*# fail 0/);
  assert.equal((await stats()).last.output,await tokenCount(ok));
  const dir = join(home,"test-deltas");
  for (const f of readdirSync(dir))
    assert.doesNotMatch(readFileSync(join(dir,f),"utf8"),/private_message|secret_fail|regression/);
});

test("clipped logs are not cached and CLI comparisons survive process restart", async t => {
  const { cwd, run } = setup(t);
  const args = {compare:"unit",output:"Error: critical\n" + lines(30)};
  await run({...args,max_tokens:64});
  assert.match(await run(args),/Error: critical/);
  function invoke() {
    const res = spawnSync(process.execPath,[resolve("scripts/tokensaver.mjs"),"run","--compare","unit","--stats"],
      { cwd, input:args.output, encoding:"utf8", windowsHide:true });
    assert.equal(res.status,0,res.stderr);
    assert.equal(JSON.parse(res.stderr).encoding,"o200k_base");
    return res.stdout;
  }
  assert.match(invoke(),/Error: critical/);
  assert.match(invoke(),/1 still present/);
});
