// Time the actual hook subprocess, including Node startup and a closed stdin
// pipe. Use isolated state, no model requests, update checks or live transcripts.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";

const samples = Number(process.argv[2] ?? 21);
assert.ok(Number.isInteger(samples) && samples > 0 && samples <= 500);
const root = fileURLToPath(new URL("../", import.meta.url));
const compare = process.argv[3] === "--compare" && process.argv[4] ? resolve(process.argv[4]) : undefined;
assert.ok(process.argv[3] === undefined || compare, "Usage: benchmark-hooks.mjs [samples] [--compare <plugin-directory>]");
const cases = {
  node: ["codex", "baseline"],
  search: ["codex", "PreToolUse", "mcp__code__Search"],
  growing: ["codex", "PreToolUse", "mcp__code__Search"],
  shell: ["claude", "PreToolUse", "Bash"],
  prompt: ["claude", "UserPromptSubmit"],
  stop: ["codex", "Stop"],
  status: ["claude", "status-line"],
};
const keys = Object.keys(cases);
const parent = resolve(tmpdir());
const cwd = mkdtempSync(join(parent, "ts-hooks-bench-"));

function setup(plugin, name) {
  const home = join(cwd, name);
  mkdirSync(home);
  writeFileSync(join(home, "settings.json"), JSON.stringify({ updateCheck: false }));
  const env = {
    ...process.env, TOKENSAVER_HOME: home, CODEX_HOME: join(home, "codex"),
    CLAUDE_CONFIG_DIR: join(home, "claude"), CLAUDE_PLUGIN_ROOT: plugin, TMP: cwd, TEMP: cwd, TMPDIR: cwd,
  };
  delete env.TOKENSAVER_HOOK_DUMP;
  const times = Object.fromEntries(keys.map(k => [k, []]));
  return { plugin, home, env, times };
}

function measure({ plugin, env, times }, key, i, input) {
  const [host, , tool] = cases[key];
  const script = key === "status" ? "status-line.cjs" : "session-hook.cjs";
  const args = key === "node" ? ["-e", "process.stdin.resume()"] :
    ["--no-warnings=ExperimentalWarning", join(plugin, "scripts", script)];
  const opts = { cwd, input, env: { ...env, TOKENSAVER_HOST: host }, encoding: "utf8", windowsHide: true, timeout: 10000 };
  const start = performance.now();
  const out = execFileSync(process.execPath, args, opts);
  if (i) times[key].push(performance.now() - start);
  if (tool === "mcp__code__Search") assert.equal(JSON.parse(out).hookSpecificOutput.updatedInput.cwd, cwd);
  if (key === "shell") assert.match(out, /Search/);
  if (key === "status") assert.match(out, /TOKENSAVER/);
}

function results({ home, times }) {
  const state = JSON.parse(readFileSync(join(home, "sessions", "growing.json"), "utf8"));
  assert.equal(state.totalSaverCalls, samples + 1, "each transcript delta must be counted once");
  const metrics = {};
  for (const [k, v] of Object.entries(times)) {
    v.sort((a, b) => a - b);
    const at = p => +v[Math.ceil(p * v.length) - 1].toFixed(2);
    metrics[k] = { median: at(.5), p95: at(.95) };
  }
  return metrics;
}

try {
  const current = setup(root, "current");
  const reference = compare && setup(compare, "reference");
  const targets = reference ? [current, reference] : [current];
  for (const key of keys) writeFileSync(join(cwd, key + ".jsonl"), "");
  for (let i = 0; i <= samples; i++) {
    keys.push(keys.shift());
    targets.reverse(); // Alternate which version runs first for each pair.
    for (const key of keys) {
      const [, event, tool] = cases[key];
      const transcript = join(cwd, key + ".jsonl");
      if (key === "growing") {
        const pair = [
          { type: "function_call", name: tool, call_id: "q" + i, arguments: "{}" },
          { type: "function_call_output", call_id: "q" + i, output: "ok" },
        ];
        appendFileSync(transcript, pair.map(payload => JSON.stringify({ type: "response_item", payload }) + "\n").join(""));
      }
      const input = JSON.stringify({
        // A reminder is shown once per session: time the path that prints it.
        cwd, session_id: key === "shell" ? key + i : key, transcript_path: transcript, hook_event_name: event,
        ...(event === "UserPromptSubmit" ? { prompt: "Improve startup" } : {}),
        ...(tool ? { tool_name: tool, tool_input: tool === "Bash" ? { command: "grep item file.js" } : { file_glob_patterns: ["file.js"] } } : {}),
      });
      for (const target of targets) measure(target, key, i, input);
    }
  }
  console.log(JSON.stringify({ samples, unit: "ms", metrics: results(current), reference: reference && results(reference) }));
} finally {
  if (dirname(cwd)===parent && /^ts-hooks-bench-[\w-]+$/.test(basename(cwd)))
    rmSync(cwd,{recursive:true,force:true,maxRetries:3});
}
