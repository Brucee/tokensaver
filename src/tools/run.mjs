import { stripVTControlCharacters } from "node:util";
import { loadSettings, projectBudget } from "../lib/config.mjs";
import { apiPreview } from "../lib/structured-summary.mjs";
import { mcpError, mcpText } from "../lib/errors.mjs";
import { budgetText, tokenCount } from "../lib/token-budget.mjs";
import { hostSessionId, recordMeasurement } from "../lib/compression.mjs";
import { balanceDiff, gitPreview } from "../lib/git-preview.mjs";

const problem = /\b(?:errors?|exceptions?|fatal|panic|fail(?:ed|ure|ures)?|warnings?|warn|traceback|assertionerror)\b|^\s*(?:not ok |✖|×)|\b\w+(?:Error|Exception):/i;
const frame = /^\s+(?:at |File "|\.\.\. \d+ more)/;
const noise = /^(?:ok \d+ - |# Subtest: |✔ |✓ |PASS |npm (?:http|timing|silly) |[ \t]*(?:---|\.\.\.|duration_ms: [\d.]+|type: 'test')\s*$)/;
const summary = /^(?:# |ℹ )?(?:tests|pass|fail|skipped|cancelled|duration_ms|suites|Test Suites:|Tests:)\b/i;

// Only the host terminal executes commands. Run consumes captured text.
export async function runOutput({ output, exit_code, kind = "auto", cwd, max_tokens, compare }, context = {}) {
  cwd ??= context.cwd;
  const profile = max_tokens == null ? projectBudget(cwd) : undefined;
  max_tokens ??= profile.adaptive && exit_code ? 1800 : profile.run;
  if (compare !== undefined && (typeof compare !== "string" || !compare.trim() || compare.length > 128 ||
      !["log", "auto"].includes(kind))) return mcpError("Use a named test log (1-128 characters).", "RUN_BAD_ARGS");
  async function finish(text, save, limited = false) {
    const result = await budgetText(text, max_tokens);
    context.measure?.(output, limited || result !== text);
    if (result === text) save?.();
    return mcpText(result);
  }
  if (loadSettings().enabled === false) return mcpError("tokenSaver disabled.", "TOKENSAVER_DISABLED");
  if (typeof output !== "string" || !Number.isInteger(max_tokens) || max_tokens < 64 || max_tokens > 150000)
    return mcpError("Provide output and max_tokens between 64 and 150000.", "RUN_BAD_ARGS");
  const header = [];
  if (exit_code != null) header.push("exit " + exit_code);
  if (compare && context.anonymous) header.push("comparison unavailable: no session");
  const json = kind === "auto" || kind === "api" ? apiPreview(output, kind === "api", kind === "auto") : null;
  if (typeof json === "string") return finish([...header, json].join("\n"));
  const rows = json ? json.map(stripVTControlCharacters) : stripVTControlCharacters(output).split(/\r?\n/).map((line) => line.split("\r").at(-1));
  const git = compare ? null : gitPreview(rows, kind);
  if (git) {
    const diff = git[0] === "[diff preview, context omitted]";
    git.unshift(...header);
    const full = git.join("\n");
    const text = diff ? await balanceDiff(git, max_tokens) : full;
    return finish(text, undefined, text !== full);
  }
  const groups = new Map(), important = [], regular = [], totals = [];
  let hidden = 0;
  for (let i = 0; i < rows.length; i++) {
    const line = rows[i].trimEnd();
    if (!line) continue;
    if ((json && /^(?:Tests|ESLint|npm audit):/.test(line)) ||
        (summary.test(line) && !problem.test(line.replace(/^(?:# |ℹ )?(?:fail|failed) \d+$/, "")))) {
      totals.push(line);
      continue;
    }
    const error = problem.test(line);
    if (!error && noise.test(line)) { hidden++; continue; }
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
    const item = { key, identity, n: 1, index: i };
    groups.set(identity, item);
    (error ? important : regular).push(item);
  }
  if (profile?.adaptive && important.length) max_tokens = 1800;
  if (hidden) header.push(hidden + " routine lines omitted");
  const show = (x) => x.key + (x.n > 1 ? " [×" + x.n + "]" : "");
  let delta;
  if (compare && !context.anonymous) {
    const { testDelta } = await import("../lib/test-delta.mjs");
    const session = hostSessionId(context.sessionId);
    const scope = context.cli ? ["cli", session ?? process.ppid] : ["mcp", session, context.contextId];
    delta = testDelta({ cwd, compare, scope,
      important, regular, show });
    if (delta?.summary) header.push(delta.summary);
  }
  const report = [...header, ...(delta?.errors ?? important.map(show)), ...totals,
    ...(delta?.details ?? regular.map(show))].join("\n");
  return finish(report || "(no output)", delta?.save);
}

export async function filterStdin({ compare, stats } = {}) {
  let text = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    text += chunk;
    if (text.length > 16 * 1024 * 1024) throw Error("Input exceeds the 16 MiB log limit");
  }
  let limited;
  const out = await runOutput({ output: text, compare }, { cli: true, measure: (_, cut) => { limited = cut; } });
  if (!out.isError) {
    const after = await tokenCount(out.content[0].text);
    const before = stats || text.length <= 262144 ? await tokenCount(text) : undefined;
    recordMeasurement({ tool: "CLI", before, output: after, limited, skipped: before == null }, hostSessionId());
    if (stats) console.error(JSON.stringify({ encoding: "o200k_base", before, after, limited }));
  }
  console.log(out.content[0].text);
  if (out.isError) process.exitCode = 1;
}
