// Compare equivalent tasks. Count serialized requests and responses with
// o200k_base, including the tool catalog once. No model or network calls.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
const parent = resolve(tmpdir());
const cwd = mkdtempSync(join(parent, "tokensaver-e2e-"));
const env = { ...process.env, TOKENSAVER_HOME: join(cwd, ".local"), TOKENSAVER_PROFILE: "balanced" };
const client = new Client({ name: "local-benchmark", version: "1" });
const cost = data => encode(JSON.stringify(data), { disallowedSpecial: new Set() }).length;
const read = file => readFileSync(join(cwd,file), "utf8");
const write = (file,s) => writeFileSync(join(cwd,file), s);
const rows = [];
function record(task, native, plugin) { rows.push({task, native, plugin}); }
async function call(name, args) {
  const request = { name, arguments: args };
  const result = await client.callTool(request);
  assert.ok(!result.isError, result.content[0].text);
  return [result.content[0].text, cost(request) + cost(result)];
}
function shell(command, text) {
  return cost({command}) + cost({output:text, exit_code:0});
}
try {
  const code = "export function total(price, quantity) {\n  return price + quantity;\n}\n";
  const suite = "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { total } from './cart.mjs';\n" +
    "for (let n=1;n<=80;n++) test('cart quantity '+n, () => assert.equal(total(5,n),5*n));\n";
  write("cart.mjs",code);
  write("cart.test.mjs",suite);
  await client.connect(new StdioClientTransport({command:process.execPath, args:[join(root,"servers/code-server.mjs")],cwd,env}));
  const { tools } = await client.listTools();
  const catalog = cost(tools);
  const [lookup, lookupCost] = await call("Search",{file_glob_patterns:["cart.mjs"]});
  assert.ok(lookup.includes("return price + quantity"));
  record("read",shell("read cart.mjs",read("cart.mjs")),lookupCost);
  const [impact, impactCost] = await call("Inspect",{changed_files:["cart.mjs"]});
  assert.ok(impact.includes("cart.test.mjs"));
  record("find tests",shell("grep cart.mjs *.test.mjs",suite.split("\n")[2]),impactCost);
  const edit = {file_path:"cart.mjs",old_string:"price + quantity",new_string:"price * quantity"};
  const expected = code.replace(edit.old_string,edit.new_string);
  const [verified, editCost] = await call("Edit",{edits:[edit],verify:true});
  assert.match(verified,/Verified/);
  assert.equal(read("cart.mjs"),expected);
  execFileSync(process.execPath,["--check","cart.mjs"],{cwd,env});
  record("change and verify",cost(edit)+cost("ok")+shell("node --check cart.mjs && read cart.mjs",expected),editCost);
  const testCommand = "node --test --test-reporter=tap cart.test.mjs";
  const raw = execFileSync(process.execPath,testCommand.split(" ").slice(1),{cwd,env,encoding:"utf8"});
  const filtered = execFileSync(process.execPath,[join(root,"scripts/tokensaver.mjs"),"run"],{cwd,env,input:raw,encoding:"utf8"});
  for (const result of [raw,filtered]) {
    assert.match(result,/# pass 80/);
    assert.match(result,/# fail 0/);
  }
  record("test report",shell(testCommand,raw),shell(testCommand+" | tokensaver run",filtered));
  // Sending the entire log via MCP would also charge its input.
  const [report, viaMcp] = await call("Run",{output:raw,exit_code:0});
  assert.match(report,/# pass 80/);
  const native = rows.reduce((a,b) => a+b.native,0);
  const plugin = rows.reduce((a,b) => a+b.plugin,catalog);
  const result = {encoding:"o200k_base",catalog,rows,shortTask:{native:rows[0].native,plugin:catalog+lookupCost},
    workflow:{native,plugin,savedPercent:Math.round(100*(1-plugin/native))},
    logViaMcpIncludingInput:viaMcp};
  console.log(JSON.stringify(result,null,process.argv.includes("--json") ? 0 : 2));
} finally {
  await client.close();
  const rel = relative(parent,cwd);
  if (!rel.startsWith("tokensaver-e2e-") || isAbsolute(rel) || rel.includes("/") || rel.includes("\\")) throw Error("Unexpected benchmark folder");
  rmSync(cwd,{recursive:true,force:true,maxRetries:3});
}
