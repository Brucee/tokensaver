// Deterministic fixtures, local tokenizer, no external projects or services.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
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
