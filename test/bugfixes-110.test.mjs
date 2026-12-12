// Regression tests for REPORT-FAILED-CODEMODE.md (December 2026 findings).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { runSearch } from "../src/tools/search.mjs";
import { runSql, closeSqlConnections, localMysqlCredentials } from "../src/tools/sql.mjs";
import { writeFileRetry } from "../src/tools/edit.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = join(HERE, "..", "scripts", "session-hook.cjs");
const ROOT = mkdtempSync(join(tmpdir(), "ts-bugfix110-"));
const savedHome = process.env.TOKENSAVER_HOME;
after(async () => {
  await closeSqlConnections();
  if (savedHome == null) delete process.env.TOKENSAVER_HOME; else process.env.TOKENSAVER_HOME = savedHome;
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 });
});

function runHook(payload) {
  const r = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", HOOK], {
    input: JSON.stringify(payload), encoding: "utf8",
    env: { ...process.env, TOKENSAVER_HOME: join(ROOT, "hook-home") },
  });
  assert.equal(r.status, 0, `hook exit ${r.status} stderr: ${r.stderr}`);
  const out = r.stdout.trim();
  return out === "" ? undefined : JSON.parse(out);
}
const base = { session_id: "s110", transcript_path: "t.jsonl", cwd: "C:\\proj", hook_event_name: "PreToolUse" };

test("PreToolUse auto mode: own tool without cwd is not rewritten", () => {
  const out = runHook({ ...base, permission_mode: "auto", tool_name: "mcp__plugin_tokensaver_code__Search", tool_input: { file_glob_patterns: ["*.ts"] } });
  assert.equal(out?.hookSpecificOutput?.updatedInput, undefined);
});

test("PreToolUse other modes: cwd still injected", () => {
  const out = runHook({ ...base, permission_mode: "bypassPermissions", tool_name: "mcp__plugin_tokensaver_code__Search", tool_input: { file_glob_patterns: ["*.ts"] } });
  assert.equal(out.hookSpecificOutput.updatedInput.cwd, "C:\\proj");
});

test("PreToolUse auto mode: Explore is nudged, not rewritten", () => {
  const out = runHook({ ...base, permission_mode: "auto", tool_name: "Agent", tool_input: { subagent_type: "Explore", prompt: "find X" } });
  assert.equal(out.hookSpecificOutput.updatedInput, undefined);
  assert.match(out.hookSpecificOutput.additionalContext, /tokensaver:explore/);
});

test("Search: leading (?i) becomes the i flag", async () => {
  const dir = join(ROOT, "search");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.txt"), "Hello World\nbye\n");
  const r = await runSearch({ file_glob_patterns: ["a.txt"], content_regex: "(?i)hello" }, { cwd: dir });
  assert.notEqual(r.isError, true, r.content[0].text);
  assert.match(r.content[0].text, /Hello World/);
});

test("Sql: local MySQL without password takes credentials from sqlLocalEnvFile", async (t) => {
  const home = join(ROOT, "sql-home");
  mkdirSync(home, { recursive: true });
  const envFile = join(ROOT, "local.env");
  writeFileSync(envFile, "# local\nMYSQL_PASSWORD='s3cr:et'\n");
  writeFileSync(join(home, "settings.json"), JSON.stringify({ sqlLocalEnvFile: envFile }));
  process.env.TOKENSAVER_HOME = home;

  assert.deepEqual(localMysqlCredentials("mysql://root@localhost/db"), { user: "root", password: "s3cr:et" });
  assert.deepEqual(localMysqlCredentials("mysql://127.0.0.1/db"), { user: "root", password: "s3cr:et" });
  assert.deepEqual(localMysqlCredentials("mysql://root:given@localhost/db"), {});
  assert.deepEqual(localMysqlCredentials("mysql://app@localhost/db"), {});
  assert.deepEqual(localMysqlCredentials("mysql://root@db.example.com/db"), {});

  const { default: mysql } = await import("mysql2");
  let options;
  const raw = new EventEmitter();
  raw.connect = (cb) => cb();
  raw.destroy = () => {};
  raw.promise = () => ({ async query() { return [[{ ok: 1 }], [{ name: "ok" }]]; }, async end() {}, destroy() {} });
  t.mock.method(mysql, "createConnection", (o) => { options = o; return raw; });
  const r = await runSql({ action: "query", sql: "SELECT 1 AS ok", connection_string: "mysql://root@localhost/db" });
  assert.notEqual(r.isError, true, r.content[0].text);
  assert.equal(options.password, "s3cr:et");
  assert.equal(options.uri, "mysql://root@localhost/db");
  assert.doesNotMatch(r.content[0].text, /s3cr/);
});

function flakyWriter(failures, code = "EBUSY") {
  const calls = [];
  const write = (...args) => {
    calls.push(args);
    if (calls.length <= failures) throw Object.assign(new Error(code), { code });
  };
  return { write, calls };
}

test("Edit write retry: transient EBUSY is retried until it succeeds", () => {
  const w = flakyWriter(2);
  writeFileRetry("f.txt", "data", w.write);
  assert.equal(w.calls.length, 3);
  assert.deepEqual(w.calls[2], ["f.txt", "data", "utf8"]);
});

test("Edit write retry: gives up after 3 retries", () => {
  const w = flakyWriter(Infinity, "EPERM");
  assert.throws(() => writeFileRetry("f.txt", "data", w.write), { code: "EPERM" });
  assert.equal(w.calls.length, 4);
});

test("Edit write retry: non-transient error is thrown at once", () => {
  const w = flakyWriter(Infinity, "ENOENT");
  assert.throws(() => writeFileRetry("f.txt", "data", w.write), { code: "ENOENT" });
  assert.equal(w.calls.length, 1);
});

test("hooks.json: PreToolUse has a matcher, PostToolUse is not registered", () => {
  const hooks = JSON.parse(readFileSync(join(HERE, "..", "hooks", "hooks.json"), "utf8")).hooks;
  const re = new RegExp(hooks.PreToolUse[0].matcher);
  for (const t of ["Read", "Bash", "PowerShell", "Agent", "mcp__plugin_tokensaver_code__Search", "mcp__code__Edit", "mcp__plugin_tokensaver_code__Sql"]) assert.ok(re.test(t), t);
  for (const t of ["REPL", "WebFetch", "TaskList", "ToolSearch", "mcp__other__Edit", "mcp__other__Search", "mcp__plugin_claude-mem_mcp-search__search"]) assert.ok(!re.test(t), t);
  assert.equal(hooks.PostToolUse, undefined);
});
