// Deterministic fixtures, local tokenizer, no external projects or services.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import { trackedCall } from "../src/lib/usage-context.mjs";
import { runSearch } from "../src/tools/search.mjs";
import { runOutput } from "../src/tools/run.mjs";

export async function benchmark() {
  const cwd = mkdtempSync(join(tmpdir(), "tokensaver-bench-"));
  const old = process.env.TOKENSAVER_HOME;
  process.env.TOKENSAVER_HOME = join(cwd, "home");
  const save = (f, body) => writeFileSync(join(cwd, f), body);
  const read = async (glob, extra = {}) => {
    const res = await runSearch({ cwd, file_glob_patterns: [glob], ...extra });
    if (res.isError) throw Error(res.content[0].text);
    return res.content[0].text;
  };
  const filter = async (output) => (await runOutput({ output })).content[0].text;
  const count = (s) => encode(s, { disallowedSpecial: new Set() }).length;
  const scores = [];
  function measure(name, source, short, required, maxRatio) {
    const before = count(source), after = count(short);
    const valid = required.every((s) => short.includes(s));
    scores.push({ name, before, after, savedPercent: Math.round(100 * (1 - after / before)),
      preserved: valid, pass: valid && after <= Math.ceil(before * maxRatio) });
  }
  try {
    const rows = Array.from({ length: 240 }, (_, i) => "export const entry" + i + " = " + i + ";");
    save("a.js", rows.join("\n"));
    save("b.js", rows.join("\n") + "\nexport const unique = 42;");
    measure("shared blocks", await read("*.js"), await read("*.js", { deduplicate: true }),
      ["entry122", "identical to", "unique = 42"], 0.65);
    const base = await read("a.js", { snapshot: "new" });
    const resume = await read("a.js", { snapshot: "auto" });
    measure("repeat", base, resume, ['unchanged="1"'], 0.15);
    rows[5] = "export const firstChange = 1;";
    rows[221] = "export const lastChange = 2;";
    save("a.js", rows.join("\n"));
    measure("two distant edits", await read("a.js", { snapshot: "off" }), await read("a.js", { snapshot: "auto" }),
      ["firstChange", "lastChange", 'row="222"', 'row="6"'], 0.2);
    const html = "<html><title>Payment</title><main>" + "<!-- padding ignored -->".repeat(150) +
      '<button aria-label="Buy now">Checkout</button></main></html>';
    save("page.html", html);
    measure("HTML controls", html, await read("page.html", { summary: true }), ["Buy now", "Checkout"], 0.35);
    const log = "ok 1 - worked\n".repeat(180) + "Error: unresolved identifier\n".repeat(20) + "# fail 20";
    measure("test errors", log, await filter(log), ["unresolved identifier", "×20", "# fail 20"], 0.15);
    const diff = "diff --git a/app.js b/app.js\n@@ -5 +5 @@\n" + " unchanged source\n".repeat(100) + "-old\n+new";
    measure("git diff", diff, await filter(diff), ["app.js", "-old", "+new"], 0.35);
    const batch = async (queries, opts = {}) => {
      const result = await trackedCall("Search", runSearch, { queries, ...opts }, { cwd });
      if (result.isError) throw Error(result.content[0].text);
      return result.content[0].text;
    };
    const queries = Array.from({length:8}, (_, i) => ({ file_glob_patterns: ["a.js#" + (i + 1) + "-" + (i + 1)] }));
    const singles = await Promise.all(queries.map(q => read(q.file_glob_patterns[0])));
    const repeated = singles.map((s, i) => "[query " + (i + 1) + "]\n" + s).join("\n");
    measure("batch metadata", repeated, await batch(queries), ["firstChange", "entry7", "[query 8]"], 0.8);
    const pair = ["a.js#1-80", "b.js#1-80"].map(path => ({file_glob_patterns:[path]}));
    measure("batch reuse", await batch(pair), await batch(pair, {reuse:true}),
      ["a.js","b.js","see Search #1-80"], 0.2);
    const diagnostics = Array.from({length:40}, (_,i) => "Error: cannot load component " + i).join("\n");
    const run = async output => (await runOutput({ cwd, output, exit_code:1, compare:"unit" })).content[0].text;
    await run(diagnostics);
    const regression = diagnostics + "\nError: new regression\n# fail 41";
    measure("test changes", await filter(regression), await run(regression),
      ["exit 1","40 still present","new regression","# fail 41"], 0.25);
    const prefix = "attribute ".repeat(120), suffix = " tail".repeat(120);
    const longDiff = "diff --git a/config b/config\n@@ -1 +1 @@\n-" + prefix + "oldValue" + suffix +
      "\n+" + prefix + "newValue" + suffix;
    measure("long replacement", longDiff, await filter(longDiff), ["config","oldValue","newValue"], 0.3);
    const numbered = await read("a.js",{snapshot:"off"});
    measure("sparse lines",numbered,await read("a.js",{sparse_lines:true,snapshot:"off"}),
      ['line-step="10"',"11:export","firstChange","lastChange"],0.91);
    const overlap = ["a.js#1-140","a.js#40-160"].map(path => ({file_glob_patterns:[path]}));
    const separate = await Promise.all(overlap.map(q=>read(q.file_glob_patterns[0],{snapshot:"off"})));
    measure("overlapping queries",separate.join("\n"),await batch(overlap,{snapshot:"off"}),
      ["see query 1 #40-140","entry139","entry159"],0.75);
    for(let i=0;i<20;i++) save("match"+i+".txt","needle needle\n");
    const counts = await read("match*.txt",{content_regex:"needle",output_mode:"file_paths_with_match_count"});
    const tags = counts.replace("path\tmatches\n","").replace(/^(match\d+\.txt)\t(\d+)$/gm,'<file path="$1" total-matches="$2" />');
    measure("match counts",tags,counts,["path\tmatches","match0.txt\t2","match19.txt\t2"],0.75);
    return scores;
  } finally {
    if (old === undefined) delete process.env.TOKENSAVER_HOME;
    else process.env.TOKENSAVER_HOME = old;
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rows = await benchmark();
  if (process.argv.includes("--json")) console.log(JSON.stringify(rows));
  else console.table(rows);
  if (rows.some((r) => !r.pass)) process.exitCode = 1;
}
