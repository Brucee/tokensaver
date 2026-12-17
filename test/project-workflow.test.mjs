import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, unlinkSync } from "node:fs";
import { join, resolve, relative, isAbsolute, dirname } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { scanProject, affected, projectReport } from "../src/lib/project.mjs";
import { structuredSummary } from "../src/lib/structured-summary.mjs";
import { runOutput } from "../src/tools/run.mjs";
import { runSearch } from "../src/tools/search.mjs";
import { projectBudget } from "../src/lib/config.mjs";

function fixture(t) {
  const parent = resolve(tmpdir());
  const cwd = mkdtempSync(join(parent,"ts-project-"));
  const home = join(cwd,".cache");
  const save = process.env.TOKENSAVER_HOME;
  process.env.TOKENSAVER_HOME = home;
  const write = (p,body) => {
    mkdirSync(dirname(join(cwd,p)),{recursive:true});
    writeFileSync(join(cwd,p),body);
  };
  write(".gitignore",".cache/\nhidden/\n");
  t.after(() => {
    if (save == null) delete process.env.TOKENSAVER_HOME;
    else process.env.TOKENSAVER_HOME = save;
    const rel = relative(parent,cwd);
    assert.ok(!isAbsolute(rel) && /^ts-project-[\w-]+$/.test(rel));
    rmSync(cwd,{recursive:true,force:true,maxRetries:3});
  });
  return { cwd, home, write };
}
const code = "export function billing(price, count) {\n  const amount = price * count;\n  return Math.round(amount * 100) / 100;\n}\n";

test("incremental project memory respects ignore files, rehashes source, resolves cycles and removed modules", async t => {
  const {cwd,home,write} = fixture(t);
  write("package.json",JSON.stringify({dependencies:{react:"18"},scripts:{test:"echo DO_NOT_STORE",build:"x"}}));
  write("hidden/private.js","export function hiddenSecret() {}");
  write("a.mjs","import './b.mjs';\n"+code+"// DO_NOT_STORE");
  write("b.mjs","export {billing} from './a.mjs';");
  write("test/cart.test.mjs","import '../b.mjs';");
  write("test/other.test.mjs","export const x = 1;");
  const first = await scanProject(cwd);
  assert.equal(first.refreshed,4);
  const plan = affected(first,["a.mjs"]);
  assert.deepEqual(plan.tests,["test/cart.test.mjs"]);
  assert.equal(plan.full,false);
  const impact = await projectReport(cwd,["a.mjs"]);
  assert.match(impact,/Affected tests \(1\) test\/cart\.test\.mjs/);
  assert.equal(impact.split("test/cart.test.mjs").length,2);
  assert.match(impact,/Other affected files \(2\) a.mjs, b.mjs/);
  assert.equal(affected(first,["package.json"]).full,true);
  assert.equal(affected(first,["a.mjs","missing.ts"]).full,true);
  const map = await projectReport(cwd);
  assert.match(map,/react[\s\S]+npm run build[\s\S]+billing/);
  assert.doesNotMatch(map,/hiddenSecret|DO_NOT_STORE/);
  const cache = join(home,"project");
  assert.doesNotMatch(readFileSync(join(cache,readdirSync(cache)[0]),"utf8"),/price|DO_NOT_STORE|hiddenSecret/);
  assert.equal((await scanProject(cwd)).refreshed,0);
  write("a.mjs","import './b.mjs';\n"+code.replace("billing","payment")+"// DO_NOT_STORE");
  assert.equal((await scanProject(cwd)).refreshed,1);
  assert.match(await projectReport(cwd),/payment/);
  unlinkSync(join(cwd,"b.mjs"));
  assert.match(await projectReport(cwd,["a.mjs"]),/Full suite advised.*unresolved/);
});
test("dynamic imports, orphan changes and unsupported languages fall back to the full suite", async t => {
  const {cwd,write} = fixture(t);
  write("one.js","export const load = name => import(name);");
  write("one.test.js","require('./one.js')");
  write("other.js","export const y = 2;");
  write("app.py","def build():\n    pass\n");
  let p = await scanProject(cwd);
  assert.equal(affected(p,["one.js"]).full,true);
  write("one.js","export const load = 0;");
  p = await scanProject(cwd);
  assert.equal(affected(p,["one.js"]).full,false);
  for(const paths of [[],["app.py"],["one.js","other.js"]]) assert.equal(affected(p, paths).full,true);
});
test("an unrelated dynamic loader keeps its own tests in the selection without forcing all tests", async t => {
  const {cwd,write} = fixture(t);
  write("load.js","export const load = name => import(name);");
  write("load.test.js","require('./load.js')");
  write("math.js","export const pi = 3;");
  write("math.test.js","require('./math.js')");
  write("extra.test.js","export const extra = 1;");
  const plan = affected(await scanProject(cwd),["math.js"]);
  assert.equal(plan.full,false);
  assert.deepEqual(plan.tests,["load.test.js","math.test.js"]);
});

test("Run auto preserves late Jest, ESLint and npm audit diagnostics", async t => {
  const {cwd} = fixture(t);
  async function report(data, opts={}) {
    const out = await runOutput({cwd, output:JSON.stringify(data),exit_code:1,...opts});
    return out.content[0].text;
  }
  const ok = {status:"passed"};
  const jest = {testResults:[ok,ok,ok,{name:"late.test.js",status:"failed",assertionResults:[
    ok,ok,ok,{status:"failed",fullName:"late assertion",failureMessages:["Expected 42"]}]}]};
  assert.match(await report(jest),/exit 1[\s\S]*late.test.js.*late assertion.*Expected 42/);
  assert.match(await report(jest,{kind:"api"}),/\[API\]/);
  const clean = {filePath:"x",messages:[]};
  const lint = [...Array(40).fill(clean), {filePath:"last.js",messages:[
    {severity:2,line:7,column:8,ruleId:"no-undef",message:"undefined symbol",source:"private source"}]}];
  const result = await report(lint);
  assert.match(result,/last.js:7:8.*no-undef.*undefined symbol/);
  assert.doesNotMatch(result,/private source/);
  const vulnerabilities = Object.fromEntries(Array.from({length:40},(_,i) => ["dep"+i,{severity:"low"}]));
  vulnerabilities.late = {severity:"critical",via:[{title:"unsafe package"}]};
  assert.match(await report({auditReportVersion:2,vulnerabilities},{max_tokens:100}),/critical.*late.*unsafe package/);
});

test("static CSS and SVG previews retain selectors, responsive groups, IDs and shape counts", async () => {
  const css = await structuredSummary(".css",":root{--accent:red} @media (min-width:40em){.box{background:url(data:private)}}");
  assert.match(css,/--accent[\s\S]+@media[\s\S]+\.box/);
  assert.doesNotMatch(css,/private/);
  const svg = await structuredSummary(".svg",'<svg viewBox="0 0 10 10"><script>private</script><g id="logo"><path d="private"/><path/></g></svg>');
  assert.match(svg,/viewBox=0 0 10 10[\s\S]+path ×2[\s\S]+#logo/);
  assert.doesNotMatch(svg,/private/);
  assert.match(await structuredSummary(".css",".broken{"),/Invalid/);
});
test("API preview prioritizes errors, suppresses headers, limits arrays, masks sensitive fields",async () => {
  const body = JSON.stringify({data:{users:Array.from({length:300},(_,id)=>({id,token:"PRIVATE"}))},errors:[{message:"Missing item",extensions:{code:"NOT_FOUND"}}]});
  const result = await runOutput({output:"HTTP/2 403 Forbidden\r\nSet-Cookie: PRIVATE\r\n\r\n"+body});
  const text = result.content[0].text;
  assert.match(text,/HTTP 403[\s\S]+Missing item[\s\S]+NOT_FOUND[\s\S]+297 items/);
  assert.doesNotMatch(text,/PRIVATE/);
  assert.ok(text.length < body.length/5);
  assert.doesNotMatch((await runOutput({kind:"api", output:'{"token":"PRIVATE"'})).content[0].text,/PRIVATE/);
  assert.match((await runOutput({output:'[{"id":1},{"id":2}]'})).content[0].text,/2 items/);
});
test("profile budgets respect explicit limits and project isolation", async t => {
  const {cwd,write} = fixture(t);
  const opts = {cwd,file_glob_patterns:["lines.txt"]};
  write("lines.txt","alpha beta gamma delta epsilon\n".repeat(280));
  for (const [profile,run] of [["invalid",1800],["Balanced",1800],["Aggressive",900],["Ultra",450]]) {
    write(".tokensaver.json",JSON.stringify({profile}));
    assert.equal(projectBudget(cwd).run,run);
  }
  assert.match((await runSearch(opts)).content[0].text,/Token limit reached/);
  assert.doesNotMatch((await runSearch({...opts,max_tokens:6000})).content[0].text,/Token limit reached/);
});
test("MCP cross-tool reuse is explicit, scoped, verifies changes and counts repeat requests",async t => {
  const {cwd,home,write} = fixture(t);
  write("cart.mjs",code);
  write("cart.test.mjs","import './cart.mjs';");
  const client = new Client({name:"usage-test",version:"1"});
  const transport = new StdioClientTransport({command:process.execPath,args:[resolve("servers/code-server.mjs")],cwd,
    env:{...process.env,TOKENSAVER_HOME:home},stderr:"pipe"});
  await client.connect(transport);
  try {
    async function call(name,args,scope="a") {
      const r = await client.callTool({name, arguments:args, _meta:{"tokensaver/context":scope}});
      assert.ok(!r.isError,r.content[0].text);
      return r.content[0].text;
    }
    const read = {file_glob_patterns:["cart.mjs"]};
    assert.match(await call("Search",read),/function billing/);
    assert.match(await call("Search",read),/function billing/);
    const inspect = {symbol:"billing",reuse:true};
    assert.match(await call("Inspect",inspect),/see Search #1-4/);
    assert.match(await call("Inspect",inspect,"b"),/function billing/);
    assert.match(await call("Inspect",{symbol:"billing"}),/function billing/);
    const stats = JSON.parse(await call("Inspect",{stats:true}));
    assert.equal(stats.repeats.Search,1);
    assert.ok(stats.foldedLines >= 4);
    const edit = await call("Edit",{impact:true,verify:true,edits:[{file_path:"cart.mjs",old_string:code,new_string:code.replace("price * count","price * count * 2")}]});
    assert.match(edit,/Verified[\s\S]+cart.test.mjs/);
    assert.match(await call("Search",{...read,reuse:true}),/see Edit/);
    write("cart.mjs",code.replace("price * count","price + count"));
    assert.match(await call("Search",{...read,reuse:true}),/price \+ count/);
    assert.match(await call("Inspect",{project:true}),/billing/);
    const bad = await client.callTool({name:"Inspect",arguments:{symbol:"x",stats:true}});
    assert.ok(bad.isError);
  } finally { await client.close(); }
});
