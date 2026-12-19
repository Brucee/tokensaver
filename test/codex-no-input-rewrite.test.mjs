import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "session-hook.cjs");

function runHook(payload, host) {
  const home = mkdtempSync(join(tmpdir(), "ts-codex-rewrite-"));
  try {
    const env = { ...process.env, TOKENSAVER_HOME: home, TOKENSAVER_HOST: host };
    delete env.CLAUDE_PLUGIN_ROOT;
    const r = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", HOOK], {
      input: JSON.stringify(payload), encoding: "utf8", env,
    });
    assert.equal(r.status, 0, `hook exit ${r.status} stderr: ${r.stderr}`);
    const out = r.stdout.trim();
    return out === "" ? undefined : JSON.parse(out);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const base = { session_id: "codex-rewrite", transcript_path: "t.jsonl", cwd: "/proj", hook_event_name: "PreToolUse" };

// codex-cli 0.177 fails a PreToolUse hook whose output has updatedInput without permissionDecision "allow".
test("Codex: own tool without cwd is not rewritten and nothing is approved", () => {
  const out = runHook({ ...base, permission_mode: "bypassPermissions", tool_name: "mcp__code__Search",
    tool_input: { file_glob_patterns: ["*.ts"] } }, "codex");
  assert.equal(out?.hookSpecificOutput?.updatedInput, undefined);
  assert.equal(out?.hookSpecificOutput?.permissionDecision, undefined);
});

test("Codex: an unbatched Edit still gets its nudge, without a rewrite", () => {
  const event = { ...base, session_id: "edit-" + process.pid, permission_mode: "bypassPermissions", tool_name: "mcp__code__Edit",
    tool_input: { edits: [{ file_path: "a.ts", old_string: "a", new_string: "b" }] } };
  runHook(event, "codex");
  const out = runHook(event, "codex");
  assert.match(out.hookSpecificOutput.additionalContext, /batching/);
  assert.equal(out?.hookSpecificOutput?.updatedInput, undefined);
  assert.equal(out?.hookSpecificOutput?.permissionDecision, undefined);
});

test("Claude: own tool without cwd still gets the session cwd", () => {
  const out = runHook({ ...base, permission_mode: "bypassPermissions", tool_name: "mcp__plugin_tokensaver_code__Search",
    tool_input: { file_glob_patterns: ["*.ts"] } }, "claude");
  assert.equal(out.hookSpecificOutput.updatedInput.cwd, "/proj");
});
