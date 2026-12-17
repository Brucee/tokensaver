import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, statSync, utimesSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { stripVTControlCharacters } from "node:util";
import { compressionStats, recordMeasurement } from "../src/lib/compression.mjs";
import { equivalentCallsFor, lifetimeStats, sessionStatsSummary, loadSessionState, saveSessionState, savingsFor } from "../src/lib/savings.mjs";
import { trackedCall } from "../src/lib/usage-context.mjs";
import { runSearch } from "../src/tools/search.mjs";
import { runInspect } from "../src/tools/inspect.mjs";
import { runOutput } from "../src/tools/run.mjs";
import { scanProject } from "../src/lib/project.mjs";
import { tokenCount } from "../src/lib/token-budget.mjs";

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(),"ts-count-"));
  const home = join(cwd,".state");
  const env = {...process.env};
  process.env.TOKENSAVER_HOME = home;
  process.env.TOKENSAVER_HOST = "claude";
  delete process.env.TOKENSAVER_PROFILE;
  t.after(() => {
    for (const k of ["TOKENSAVER_HOME","TOKENSAVER_HOST","TOKENSAVER_PROFILE"]) {
      if (env[k] == null) delete process.env[k];
      else process.env[k] = env[k];
    }
    rmSync(cwd,{recursive:true,force:true,maxRetries:3});
  });
  const write = (p, text) => writeFileSync(join(cwd,p),text);
  async function call(name, args, sessionId="alpha") {
    const run = {Search:runSearch, Inspect:runInspect, Run:runOutput}[name];
    const out = await trackedCall(name,run,args,{cwd,sessionId});
    assert.ok(!out.isError,out.content[0].text);
    return out.content[0].text;
  }
  return {cwd,home,write,call};
}

test("eight distinct reads count independently, inherited settings apply once per unique operation", () => {
  for (const prefix of ["mcp__code__", "mcp__plugin_tokensaver_code__"]) {
    const queries = Array.from({length:8},(_,i) => ({file_glob_patterns:[i+".js"]}));
    const weight = args => equivalentCallsFor(prefix+"Search",args);
    assert.equal(weight({queries}),16);
    assert.equal(weight({queries,summary:true}),24);
    assert.equal(weight({queries:[{symbol:"x",summary:true},{summary:true,symbol:"x"}]}),3);
    assert.equal(weight({queries:[{summary:false},{content_regex:"a"}],summary:true}),6);
  }
});

test("lifetime preserves old estimates, distinguishes cache and never adds compression to estimates", t => {
  setup(t);
  const state = loadSessionState("alpha");
  state.parent.savings = {callsSaved:1, tokensSaved:901, costSavedInUsd:0.01};
  state.subagents.child = { ...state.parent, savings:savingsFor(2,10,40,20,5,"claude-sonnet-4-6") };
  saveSessionState("alpha",state);
  recordMeasurement({tool:"Run",before:200,output:50},"alpha");
  recordMeasurement({tool:"Search",before:100,output:40},"child");
  recordMeasurement({tool:"Run",before:1000,output:1,limited:true},"alpha");
  recordMeasurement({tool:"Run",before:500,output:200});
  const session = sessionStatsSummary(loadSessionState("alpha"),"alpha");
  assert.equal(session.compression.reduced,210);
  assert.equal(session.compression.percent,70);
  assert.equal(session.compression.limited,1);
  assert.equal(session.unclassifiedTokensSaved,901);
  assert.equal(session.uncachedTokensSaved,15);
  assert.equal(session.cacheReadTokensSaved,40);
  assert.equal(session.cacheWriteTokensSaved,20);
  assert.equal(session.tokensSaved,976);
  const lifetime = lifetimeStats();
  assert.equal(lifetime.tokensSaved,976);
  assert.equal(lifetime.unclassifiedTokensSaved,901);
  assert.equal(lifetime.compression.reduced,510);
  assert.deepEqual(lifetimeStats(),lifetime);
  const env = {...process.env,TOKENSAVER_STATUS_NOW_MS:"60000"};
  const line = execFileSync(process.execPath,[resolve("scripts/status-line.cjs")],
    {input:'{"session_id":"alpha"}',env,encoding:"utf8",windowsHide:true});
  assert.match(stripVTControlCharacters(line),/15 uncached tokens.*60 cache.*901 legacy.*210 fewer output tokens \(70%\)/);
  const status = JSON.parse(execFileSync(process.execPath,[resolve("scripts/tokensaver.mjs"),"status"],{env,encoding:"utf8",windowsHide:true}));
  assert.equal(status.lifetime.compression.reduced,510);
  process.env.TOKENSAVER_HOST = "codex";
  assert.equal(compressionStats().operations,0);
});

test("parallel process updates survive contention and expose only counters", async t => {
  const {home} = setup(t);
  const source = "import {recordMeasurement} from './src/lib/compression.mjs'; for(let i=0;i<15;i++) recordMeasurement({tool:'Run',before:52,output:2},'private-session')";
  await Promise.all(Array.from({length:4},()=>promisify(execFile)(process.execPath,["--input-type=module","-e",source],{windowsHide:true})));
  const total = compressionStats(["private-session"]);
  assert.equal(total.operations,60);
  assert.equal(total.reduced,3000);
  const root = join(home,"compression","claude");
  for (const name of readdirSync(root,{recursive:true})) {
    assert.doesNotMatch(name,/private-session/);
    if (name.endsWith(".json")) assert.doesNotMatch(readFileSync(join(root,name),"utf8"),/private-session/);
  }
});

test("rereads are scoped and folded before clipping, statistics remain JSON under a tight limit",async t => {
  const {call,write} = setup(t);
  write("demo.js","const substantial = 'something that takes tokens';\n".repeat(75));
  const args = {file_glob_patterns:["demo.js"],lines_per_file:0};
  await call("Search",args);
  await call("Search",{lines_per_file:0,file_glob_patterns:["demo.js"]});
  let stats = JSON.parse(await call("Inspect",{stats:true}));
  assert.ok(stats.repeatedReadTokens > 300);
  assert.ok(stats.hint.includes("reuse"));
  assert.match(await call("Search",{...args,reuse:true,max_tokens:110}),/see Search #1-75/);
  assert.doesNotMatch(await call("Search",{...args,reuse:true},"beta"),/see Search/);
  stats = JSON.parse(await call("Inspect",{stats:true}));
  assert.equal(stats.globalCompression.operations,4);
  assert.equal(stats.sessionCompression.operations,3);
  assert.ok(stats.sessionCompression.reduced > 300);
  const tiny = await call("Inspect",{stats:true,max_tokens:64});
  assert.ok(await tokenCount(tiny) <= 64 && JSON.parse(tiny).truncated);
});

test("Adaptive remembers clipped requests without increasing explicit budgets or leaking between sessions",async t => {
  const {call,write} = setup(t);
  write(".tokensaver.json",'{"profile":"Adaptive"}');
  write("long.txt","a b c d e f g h i j k l m n o p q r s t u v w x y z\n".repeat(370));
  const args = {file_glob_patterns:["long.txt"]};
  assert.match(await call("Search",args),/Token limit reached/);
  assert.match(await call("Search",args),/370:a b/);
  assert.match(await call("Search",args),/370:a b/);
  assert.match(await call("Search",args,"beta"),/Token limit reached/);
  for (let i=0;i<2;i++) assert.ok(await tokenCount(await call("Search",{...args,max_tokens:150})) <= 150);
});

test("project cache skips unchanged bytes and detects replacements with restored modification times",async t => {
  const {cwd,write} = setup(t);
  write("a.js","export function one() {}");
  write("b.js","export function two() {}");
  const path = join(cwd,"a.js");
  const date = new Date("2024-01-02T03:04:05Z");
  utimesSync(path,date,date);
  assert.equal((await scanProject(cwd)).rehashed,2);
  assert.equal((await scanProject(cwd)).reused,2);
  const old = statSync(path);
  write("a.js","export function six() {}");
  utimesSync(path,old.atime,old.mtime);
  const next = await scanProject(cwd);
  assert.deepEqual(next.files.get("a.js").names,["six"]);
  assert.equal(next.refreshed,1);
  assert.equal(next.reused,1);
  assert.equal((await scanProject(cwd,["b.js"])).rehashed,1);
});

test("Git compression keeps changed spans, binary notices, renames and last-file diagnostics",async t => {
  const {call} = setup(t);
  const prefix = "key ".repeat(100), suffix = " tail".repeat(100);
  const diff = "diff --git a/file b/file\n@@ -1 +1 @@\n-" + prefix+"old"+suffix+"\n+"+prefix+"new"+suffix+
    "\ndiff --git a/pic b/pic\nGIT binary patch\nliteral 5\nHIDDEN_DATA\ndiff --git a/a b/b\nrename from a\nrename to b";
  const view = await call("Run",{output:diff});
  assert.match(view,/old.*\n.*new[\s\S]*binary patch omitted[\s\S]*rename to b/);
  assert.doesNotMatch(view,/HIDDEN_DATA/);
  assert.ok(view.length < diff.length/2);
  const output = "diff --git a/a b/a\n@@ -1 +1 @@\n"+Array.from({length:200},(_,i)=>"+item "+i).join("\n")+
    "\ndiff --git a/z b/z\n@@ -1 +1 @@\n+critical_change";
  const short = await call("Run",{output,max_tokens:170});
  assert.match(short,/item 0[\s\S]*Token limit reached[\s\S]*critical_change/);
  assert.ok(await tokenCount(short) <= 170);
  assert.equal(compressionStats(["alpha"]).limited,1);
});
