import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { readHookEnvelope } from "../src/lib/hookio.mjs";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { randomUUID } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = join(HERE, "..", "scripts", "session-hook.cjs");

function runHook(payload, host) {
  const r = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", HOOK], {
    env: host ? { ...process.env, TOKENSAVER_HOST: host } : process.env,
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  assert.equal(r.status, 0, `hook exit ${r.status} stderr: ${r.stderr}`);
  const out = r.stdout.trim();
  return out === "" ? undefined : JSON.parse(out);
}

// Each event built from base is a new session, because reminders appear once per session.
const base = { get session_id() { return randomUUID(); }, transcript_path: "t.jsonl", cwd: "C:\\proj" };

test("reads fragmented UTF-8 once and replies before the host closes stdin", async () => {
  const input = new PassThrough();
  const result = readHookEnvelope({ input, idleAfterDataInMs: 10, overallTimeoutInMs: 5000 });
  const raw = JSON.stringify({ nested: { n: 1 }, text: "caffè ☕" });
  const bytes = Buffer.from(raw);
  const boundary = bytes.indexOf("}") + 1;
  const split = bytes.indexOf("☕") + 1;
  input.write(bytes.subarray(0, boundary));
  await delay(30);
  input.write(bytes.subarray(boundary, split));
  input.write(bytes.subarray(split));
  // A complete envelope must settle independently of EOF and idle timers.
  const pending = Symbol();
  const response = await Promise.race([result, delay(100, pending, { ref: false })]);
  input.end();
  assert.deepEqual(response, { raw, value: JSON.parse(raw) });
  assert.equal(input.listenerCount("data"), 0);
});

test("hook falls back to import when synchronous ESM is disabled", () => {
  const payload = { ...base, hook_event_name: "UserPromptSubmit", prompt: "Improve startup", transcript_path: "" };
  const expected = runHook(payload, "claude");
  assert.ok(expected?.hookSpecificOutput?.sessionTitle);
  const r = spawnSync(process.execPath, ["--no-experimental-require-module", HOOK], {
    env: { ...process.env, TOKENSAVER_HOST: "claude" },
    input: JSON.stringify(payload), encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), expected);
});

test("hook flushes large rewritten inputs without truncation", () => {
  const content = "test ☕ ".repeat(20000);
  const out = runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "mcp__plugin_tokensaver_code__Search",
    tool_input: { content_regex: content } }, "claude");
  assert.equal(out.hookSpecificOutput.updatedInput.content_regex, content);
});

test("PreToolUse: cat → Search nudge, never blocks", () => {
  const out = runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "cat src/app.ts" } });
  const h = out.hookSpecificOutput;
  assert.equal(h.permissionDecision, undefined); // advisory only — never approve on the user's behalf
  assert.match(h.additionalContext, /Search/);
});

test("PreToolUse: Bash from Code Mode REPL (tool_use_id repl_) → silent", () => {
  for (const command of ["cat src/app.ts", "sed -i 's/a/b/' f.txt", "sqlite3 db.sqlite 'select 1'"]) {
    assert.equal(runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "repl_abc123", tool_input: { command } }), undefined, command);
  }
});

test("PreToolUse: Code Mode shell calls stay quiet without silencing direct calls", () => {
  for (const [tool_name, command] of [["Bash", "cat app.ts"], ["PowerShell", "Get-Content app.ts"]]) {
    const event = { ...base, hook_event_name: "PreToolUse", tool_name, tool_input: { command } };
    for (const tool_use_id of ["repl_abc", "toolu_cc_abc"]) {
      assert.equal(runHook({ ...event, tool_use_id }), undefined);
    }
    const direct = runHook({ ...event, tool_use_id: "toolu_abc" });
    assert.match(direct.hookSpecificOutput.additionalContext, /Search/);
  }
});

test("PreToolUse: Code Mode Edit keeps cwd injection and skips batching reminders", () => {
  const event = {
    ...base, session_id: "code-mode", hook_event_name: "PreToolUse",
    tool_name: "mcp__plugin_tokensaver_code__Edit", tool_input: { edits: [{ file_path: "a" }] },
  };
  for (const tool_use_id of ["repl_a", "toolu_cc_b"]) {
    assert.deepEqual(runHook({ ...event, tool_use_id }).hookSpecificOutput, {
      hookEventName: "PreToolUse", updatedInput: { ...event.tool_input, cwd: base.cwd },
    });
  }
  assert.equal(runHook({ ...event, tool_use_id: "toolu_cc_c", permission_mode: "auto" }), undefined);
});

test("PreToolUse: sed -i → Edit nudge", () => {
  const out = runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "sed -i 's/a/b/' f.txt" } });
  assert.match(out.hookSpecificOutput.additionalContext, /Edit/);
});

test("PreToolUse: sqlite3 → Sql nudge", () => {
  const out = runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "sqlite3 db.sqlite 'select 1'" } });
  assert.match(out.hookSpecificOutput.additionalContext, /Sql/);
});

test("PreToolUse: one reminder per suggested tool, session and subagent, again after compaction", () => {
  const session = { ...base };
  const shell = (command, extra) => runHook({ ...session, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, ...extra })
    ?.hookSpecificOutput.additionalContext;
  assert.match(shell("cat a.ts"), /Search/);
  assert.equal(shell("grep x b.ts"), undefined);
  assert.equal(runHook({ ...session, hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "a.ts" } }), undefined);
  assert.match(shell("sed -i 's/a/b/' f.txt"), /Edit/);
  assert.match(shell("sqlite3 db.sqlite 'select 1'"), /Sql/);
  assert.match(shell("cat a.ts", { agent_id: "child" }), /Search/);
  assert.equal(shell("cat a.ts", { agent_id: "child" }), undefined);
  assert.match(shell("cat a.ts", { session_id: randomUUID() }), /Search/);
  runHook({ ...session, hook_event_name: "SessionStart", source: "resume" });
  assert.equal(shell("cat a.ts"), undefined);
  runHook({ ...session, hook_event_name: "SessionStart", source: "compact" });
  assert.match(shell("cat a.ts"), /Search/);
  assert.equal(shell("cat a.ts"), undefined);
});

test("PreToolUse: git/npm/build → silent", () => {
  for (const command of ["git status", "npm run build", "npm test", "node server.js"]) {
    assert.equal(runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }), undefined, command);
  }
});

test("PreToolUse: Read/Grep/Edit builtins → nudge to our tools", () => {
  const read = runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: "a.ts" } });
  assert.match(read.hookSpecificOutput.additionalContext, /Search/);
  const write = runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "a.ts" } });
  assert.match(write.hookSpecificOutput.additionalContext, /Edit/);
});

test("PreToolUse: own MCP tool without cwd → cwd injected", () => {
  const out = runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "mcp__plugin_tokensaver_code__Search", tool_input: { file_glob_patterns: ["**/*.ts"] } });
  assert.deepEqual(out.hookSpecificOutput, {
    hookEventName: "PreToolUse",
    updatedInput: { file_glob_patterns: ["**/*.ts"], cwd: "C:\\proj" },
  });
});

test("PreToolUse: Inspect and Run follow the host cwd policy", () => {
  const { hooks } = JSON.parse(readFileSync(join(HERE, "..", "hooks", "hooks.json"), "utf8"));
  const matcher = new RegExp(hooks.PreToolUse[0].matcher);
  for (const [host, prefix] of [["codex", "mcp__code__"], ["claude", "mcp__plugin_tokensaver_code__"]]) {
    for (const [name, tool_input] of [["Inspect", { stats: true }], ["Run", { output: "ok" }]]) {
      const tool_name = prefix + name;
      assert.ok(matcher.test(tool_name));
      const event = { ...base, hook_event_name: "PreToolUse", tool_name, tool_input };
      const result = runHook(event, host);
      if (host === "codex") assert.equal(result, undefined);
      else {
        assert.deepEqual(result.hookSpecificOutput.updatedInput, { ...tool_input, cwd: base.cwd });
        assert.equal(result.hookSpecificOutput.permissionDecision, undefined);
      }
      assert.equal(runHook({ ...event, permission_mode: "auto" }, host), undefined);
      assert.equal(runHook({ ...event, tool_input: { ...tool_input, cwd: "/other" } }, host), undefined);
    }
  }
});

test("PreToolUse: own MCP tool with cwd → untouched", () => {
  const out = runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "mcp__plugin_tokensaver_code__Edit", tool_input: { cwd: "D:\\other", edits: [] } });
  assert.equal(out, undefined);
});

test("PreToolUse: Task Explore → rewritten to tokensaver:explore", () => {
  const out = runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "Task", tool_input: { subagent_type: "Explore", prompt: "find X" } });
  assert.equal(out.hookSpecificOutput.updatedInput.subagent_type, "tokensaver:explore");
  assert.equal(out.hookSpecificOutput.permissionDecision, undefined);
});

test("PreToolUse: Task general-purpose → untouched", () => {
  const out = runHook({ ...base, hook_event_name: "PreToolUse", tool_name: "Task", tool_input: { subagent_type: "general-purpose" } });
  assert.equal(out, undefined);
});

// ---- codex envelopes (verified live on codex 0.162.1) ----

test("PreToolUse (codex): Search leaves cwd and permissions untouched", () => {
  const event = { ...base, hook_event_name: "PreToolUse", tool_name: "mcp__code__Search", tool_input: { content_regex: "foo" } };
  assert.equal(runHook(event, "codex"), undefined);
  assert.equal(runHook({ ...event, tool_input: { ...event.tool_input, cwd: "D:\\other" } }, "codex"), undefined);
  assert.equal(runHook({ ...event, permission_mode: "auto" }, "codex"), undefined);
});

test("PreToolUse (codex): apply_patch → Edit nudge", () => {
  const previousHost = process.env.TOKENSAVER_HOST;
  process.env.TOKENSAVER_HOST = "codex";
  try {
    const out = runHook({
      ...base,
      hook_event_name: "PreToolUse",
      tool_name: "apply_patch",
      tool_input: { command: "*** Begin Patch\n*** Update File: a.txt\n@@\n-x=1\n+x=2\n*** End Patch" },
    });
    assert.match(out.hookSpecificOutput.additionalContext, /mcp__code__Edit/);
  } finally {
    if (previousHost === undefined) delete process.env.TOKENSAVER_HOST;
    else process.env.TOKENSAVER_HOST = previousHost;
  }
});

test("PreToolUse (codex): PowerShell read reported as Bash → Search nudge", { skip: process.platform !== "win32" }, () => {
  // On Windows codex reports its exec shell as tool_name "Bash" even though
  // the command is PowerShell — the PS pattern set must still match.
  const previousHost = process.env.TOKENSAVER_HOST;
  process.env.TOKENSAVER_HOST = "codex";
  try {
    const out = runHook({
      ...base,
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "Get-Content -LiteralPath conf.txt" },
    });
    assert.match(out.hookSpecificOutput.additionalContext, /mcp__code__Search/);
  } finally {
    if (previousHost === undefined) delete process.env.TOKENSAVER_HOST;
    else process.env.TOKENSAVER_HOST = previousHost;
  }
});

const TP = join(HERE, ".tmp-transcript.jsonl");
function withTranscript() {
  writeFileSync(
    TP,
    [
      JSON.stringify({ type: "user", message: { content: "please fix the login bug in the auth module" } }),
      JSON.stringify({ type: "assistant", requestId: "r1", message: { model: "m", stop_reason: "end_turn", content: [], usage: {} } }),
    ].join("\n") + "\n"
  );
  return TP;
}

test("UserPromptSubmit: derives short session title", () => {
  const out = runHook({ ...base, hook_event_name: "UserPromptSubmit", transcript_path: withTranscript(), prompt: "please fix the login bug in the auth module" });
  assert.equal(out.hookSpecificOutput.sessionTitle, "Fix the login bug");
  rmSync(TP, { force: true });
});

test("UserPromptSubmit: scrubs secrets and paths from title", () => {
  const tp = withTranscript();
  const out = runHook({ ...base, hook_event_name: "UserPromptSubmit", transcript_path: tp, prompt: "check C:\\very\\long\\path\\to\\the\\config\\file\\settings.json api_key=ghp_abcdefghijklmnop1234 now" });
  const title = out.hookSpecificOutput.sessionTitle;
  assert.ok(!title.includes("ghp_"), title);
  assert.ok(title.length <= 41, title);
  rmSync(TP, { force: true });
});

test("UserPromptSubmit: slash/bang/stopword prompts → silent", () => {
  for (const prompt of ["/help", "!ls", "ok"]) {
    assert.equal(runHook({ ...base, hook_event_name: "UserPromptSubmit", prompt }), undefined, prompt);
  }
});

test("UserPromptSubmit: existing session_title → silent", () => {
  const out = runHook({ ...base, hook_event_name: "UserPromptSubmit", prompt: "fix the bug", session_title: "My session" });
  assert.equal(out, undefined);
});

test("SessionStart/StopFailure → exit 0 silent", () => {
  assert.equal(runHook({ ...base, hook_event_name: "SessionStart", source: "startup" }), undefined);
  assert.equal(runHook({ ...base, hook_event_name: "StopFailure", error: { message: "x" } }), undefined);
});

test("malformed stdin → exit 0 silent", () => {
  const r = spawnSync(process.execPath, [HOOK], { input: "not json{", encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), "");
});
