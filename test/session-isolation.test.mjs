import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runEdit } from "../src/tools/edit.mjs";

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "ts-session-"));
  const env = { ...process.env, TOKENSAVER_HOME: join(cwd, "home"), TOKENSAVER_HOST: "claude" };
  delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CODEX_THREAD_ID;
  t.after(() => rmSync(cwd, { recursive:true, force:true, maxRetries:3 }));
  return { cwd, env };
}

const log = { output: "Error: first\nError: second\n" + "ok 1 - fine\n".repeat(100), compare:"unit" };

async function start(t) {
  const client = new Client({ name:"session-test", version:"1" });
  t.after(() => client.close());
  const {cwd,env} = setup(t);
  await client.connect(new StdioClientTransport({command:process.execPath, args:[resolve("servers/code-server.mjs")],cwd,env}));
  let n = 0;
  function prepare(session_id, name = "Run", args = log) {
    const tool_use_id = "toolu_cc_test_" + ++n;
    if (session_id) {
      const input = JSON.stringify({hook_event_name:"PreToolUse", tool_name:"mcp__plugin_tokensaver_code__" + name,
        permission_mode:"auto", tool_input:args, cwd, session_id, tool_use_id});
      const result = spawnSync(process.execPath,[resolve("scripts/session-hook.cjs")], {cwd,env,input,encoding:"utf8"});
      assert.equal(result.status,0,result.stderr);
      assert.equal(result.stdout,"");
    }
    return async () => {
      const out = await client.callTool({name, arguments:args, _meta:{"claudecode/toolUseId":tool_use_id}});
      assert.ok(!out.isError,out.content[0].text);
      return out.content[0].text;
    };
  }
  return {prepare,cwd,env};
}

test("Claude hook associates MCP compression by call ID without a server session variable", async t => {
  const {prepare,env,cwd} = await start(t);
  const a = prepare("first"), b = prepare("second");
  await b();
  await a();
  const stats = JSON.parse(await prepare("first","Inspect",{stats:true})());
  assert.equal(stats.estimate.scope,"session");
  assert.equal(stats.sessionCompression.operations,1);
  assert.ok(stats.sessionCompression.reduced > 0);
  assert.equal(stats.globalCompression.operations,2);
  const bar = spawnSync(process.execPath,[resolve("scripts/status-line.cjs")], {
    cwd,env:{...env,TOKENSAVER_STATUS_NOW_MS:"1"}, input:'{"session_id":"first"}',encoding:"utf8"});
  assert.match(bar.stdout,/fewer output tokens/i);
});

test("MCP compare keeps interleaved Claude sessions separate and shows anonymous failures", async t => {
  const {prepare} = await start(t);
  assert.match(await prepare("one")(),/Error: first/);
  assert.match(await prepare("two")(),/Error: first/);
  assert.match(await prepare("one")(),/2 still present/);
  for (let i=0; i<2; i++) {
    const report = await prepare()();
    assert.match(report,/comparison unavailable: no session/);
    assert.match(report,/Error: first\nError: second/);
  }
  assert.doesNotMatch(await prepare(undefined,"Run",{output:log.output})(),/comparison unavailable/);
});

test("CLI compares within each host session and savings uses the Codex thread", t => {
  const {cwd,env} = setup(t);
  function invoke(thread,...args) {
    const child = spawnSync(process.execPath,[resolve("scripts/tokensaver.mjs"),...args],
      {cwd,env:{...env,TOKENSAVER_HOST:"codex",CODEX_THREAD_ID:thread},input:log.output,encoding:"utf8"});
    assert.equal(child.status,0,child.stderr);
    return child.stdout;
  }
  for (const id of ["one","two"]) {
    assert.match(invoke(id,"run","--compare","unit"),/Error: first/);
    assert.match(invoke(id,"run","--compare","unit"),/2 still present/);
  }
  assert.equal(JSON.parse(invoke("two","savings")).sessionId,"two");
});

test("Edit reports the actual Node diagnostic, including the line", async t => {
  const {cwd} = setup(t);
  const result = await runEdit({cwd,verify:true,edits:[{file_path:"x.mjs",new_string:"// first\nconst x = ;"}]});
  assert.equal(result.isError,true);
  assert.match(result.content[0].text,/syntax: #2 SyntaxError: Unexpected token/);
  assert.doesNotMatch(result.content[0].text,/Node\.js v|\r/);
});

test("Edit detects a new JS error below the first unchanged Node diagnostic", async t => {
  const {cwd} = setup(t);
  for (const ext of ["js","mjs","cjs"]) {
    const file_path = "broken." + ext;
    writeFileSync(join(cwd,file_path),"const old = ;\nconst second = ;\nconst x = 1;\n");
    const edit = (old_string,new_string) => runEdit({cwd,verify:true,edits:[{file_path,old_string,new_string}]});
    const unchanged = await edit("const x = 1;","// extra line\nconst x = 2;");
    assert.ok(!unchanged.isError,unchanged.content[0].text);
    const broken = await edit("const x = 2;","const x = ;");
    assert.equal(broken.isError,true,broken.content[0].text);
    assert.match(broken.content[0].text,/syntax: #4 /);
    assert.doesNotMatch(broken.content[0].text,/syntax: #1 |syntax: #2 /);
  }
});

test("Edit distinguishes a shifted pre-existing problem from a new identical diagnostic", async t => {
  const {cwd} = setup(t);
  writeFileSync(join(cwd,"x.mjs"),"const x = 1;\nconst broken = ;\n");
  const edit = new_string => runEdit({cwd,verify:true,edits:[{file_path:"x.mjs",old_string:"const x = 1;",new_string}]});
  const old = await edit("// note\nconst x = 1;");
  assert.ok(!old.isError,old.content[0].text);
  assert.match(old.content[0].text,/pre-existing.*#3/i);
  const fresh = await edit("const x = ;");
  assert.equal(fresh.isError,true);
  assert.match(fresh.content[0].text,/#2 SyntaxError/);
});
