import { stripVTControlCharacters } from "node:util";
import { loadSettings, projectBudget } from "../lib/config.mjs";
import { apiPreview } from "../lib/structured-summary.mjs";
import { mcpError, mcpText } from "../lib/errors.mjs";
import { budgetText } from "../lib/token-budget.mjs";
import { gitPreview } from "../lib/git-preview.mjs";

const problem = /\b(?:errors?|exceptions?|fatal|panic|fail(?:ed|ure|ures)?|warnings?|warn|traceback|assertionerror)\b|^\s*(?:not ok |✖|×)|\w+(?:Error|Exception):/i;
const frame = /^\s+(?:at |File "|\.\.\. \d+ more)/;
const noise = /^(?:ok \d+ - |# Subtest: |✔ |✓ |PASS |npm (?:http|timing|silly) |[ \t]*(?:---|\.\.\.|duration_ms: [\d.]+|type: 'test')\s*$)/;
const summary = /^(?:# |ℹ )?(?:tests|pass|fail|skipped|cancelled|duration_ms|suites|Test Suites:|Tests:)\b/i;

// Only the host terminal executes commands. Run consumes captured text.
export async function runOutput({ output, exit_code, kind = "auto", cwd, max_tokens = projectBudget(cwd).run }) {
  if (loadSettings().enabled === false) return mcpError("tokenSaver disabled.", "TOKENSAVER_DISABLED");
  if (typeof output !== "string" || !Number.isInteger(max_tokens) || max_tokens < 64 || max_tokens > 150000)
    return mcpError("Provide output and max_tokens between 64 and 150000.", "RUN_BAD_ARGS");
  if (kind === "auto" || kind === "api") {
    const api = apiPreview(output, kind === "api");
    if (api) return mcpText(await budgetText((exit_code == null ? "" : "exit " + exit_code + "\n") + api, max_tokens));
  }
  const rows = stripVTControlCharacters(output).split(/\r?\n/).map((line) => line.split("\r").at(-1));
  const git = gitPreview(rows, kind);
  if (git) {
    if (exit_code != null) git.unshift("exit " + exit_code);
    return mcpText(await budgetText(git.join("\n"), max_tokens));
  }
  const groups = new Map(), important = [], regular = [], totals = [];
  let hidden = 0;
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i].trimEnd();
    if (!line) continue;
    if (summary.test(line) && !problem.test(line.replace(/^# (fail|failed) \d+$/, ""))) {
      totals.push(line);
      continue;
    }
    if (noise.test(line) && !problem.test(line)) { hidden++; continue; }
    const error = problem.test(line);
    const start = i;
    const block = [line];
    if (error) {
      let count = 0;
      while (i + 1 < rows.length && frame.test(rows[i + 1])) {
        i++;
        if (count++ < 4) block.push(rows[i]);
      }
      if (count > 4) block.push("… +" + (count - 4) + " frames");
    }
    const key = block.join("\n");
    const identity = i > start ? rows.slice(start, i + 1).join("\n") : key;
    const old = groups.get(identity);
    if (old && (error || old.index === i - 1)) { old.n++; old.index = i; continue; }
    const item = { key, n: 1, index: i };
    groups.set(identity, item);
    (error ? important : regular).push(item);
  }
  const header = [];
  if (exit_code != null) header.push("exit " + exit_code);
  if (hidden) header.push(hidden + " routine lines omitted");
  const show = (x) => x.key + (x.n > 1 ? " [×" + x.n + "]" : "");
  const report = [...header, ...important.map(show), ...totals, ...regular.map(show)].join("\n");
  return mcpText(await budgetText(report || "(no output)", max_tokens));
}

export async function filterStdin() {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 16 * 1024 * 1024) throw Error("Input exceeds the 16 MiB log limit");
  }
  const out = await runOutput({ output: text });
  console.log(out.content[0].text);
  if (out.isError) process.exitCode = 1;
}
