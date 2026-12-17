// Compare the same local fixture over the same MCP stdio transport.
// Report a separate PreToolUse timing with an empty fixture transcript.
// No model, network or terminal rendering.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import assert from "node:assert/strict";

const self = fileURLToPath(import.meta.url);
if (process.argv[2] === "--plain-server") {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const { z } = await import("zod");
  const server = new McpServer({ name:"fixture-reader", version:"1" });
  server.registerTool("Read", {inputSchema:{file:z.enum(["a.js","b.js"])}}, ({file}) =>
    ({ content:[{ type:"text", text:readFileSync(file,"utf8") }] }));
  await server.connect(new StdioServerTransport());
} else {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const source = process.argv[2] === "--root" ? resolve(process.argv[3]) : resolve(dirname(self),"..");
  const parent = resolve(tmpdir());
  const cwd = mkdtempSync(join(parent,"ts-latency-"));
  const env = {...process.env, TOKENSAVER_HOME:join(cwd,".local"), TOKENSAVER_PROFILE:"adaptive"};
  const clients = [], startup = {};
  const files = ["a.js","b.js"];
  const samples = 31, lines = 200;
  async function connect(label,args) {
    const client = new Client({name:"local-benchmark",version:"1"});
    clients.push(client);
    const start = performance.now();
    await client.connect(new StdioClientTransport({command:process.execPath, args, cwd, env}));
    await client.listTools();
    const ready = performance.now();
    const call = async (name, args) => {
      const out = await client.callTool({name, arguments:args});
      assert.ok(!out.isError,out.content[0].text);
      return out.content[0].text;
    };
    const read = file => label === "plain" ? call("Read",{file}) : call("Search",{file_glob_patterns:[file]});
    const result = await read(files[0]);
    const end = performance.now();
    assert.ok(result.includes("a199 = 199"));
    startup[label] = {connectAndList:Math.round(ready-start),firstRead:Math.round(end-ready)};
    return {read,call};
  }
  try {
    for (const file of files) writeFileSync(join(cwd,file),Array.from({length:lines},(_,i) =>
      "export const " + file[0] + i + " = " + i + ";").join("\n"));
    const plain = await connect("plain",[self,"--plain-server"]);
    const plugin = await connect("plugin",[join(source,"servers/code-server.mjs")]);
    const cases = {
      plainRead:()=>plain.read("a.js"),
      pluginRead:()=>plugin.read("a.js"),
      pluginReuse:()=>plugin.call("Search",{file_glob_patterns:["a.js"],reuse:true}),
      plainTwo:async()=>await plain.read("a.js")+await plain.read("b.js"),
      pluginTwo:()=>plugin.call("Search",{file_glob_patterns:files}),
    };
    const keys = Object.keys(cases), times = Object.fromEntries(keys.map(k=>[k,[]]));
    for (let i=0;i<samples+3;i++) {
      keys.push(keys.shift());
      for (const k of keys) {
        const start = performance.now();
        const text = await cases[k]();
        const elapsed = performance.now()-start;
        if (i>=3) times[k].push(elapsed);
        assert.ok(text.includes(k==="pluginReuse" ? "see Search" : "a199 = 199"), k);
        if(k.endsWith("Two")) assert.ok(text.includes("b199 = 199"));
      }
    }
    function summarize(values) {
      values.sort((a,b)=>a-b);
      const percentile = p => +values[Math.ceil(p*values.length)-1].toFixed(2);
      return {median:percentile(0.5),p95:percentile(0.95)};
    }
    const warm = Object.fromEntries(Object.keys(cases).map(k=>[k,summarize(times[k])]));
    const transcript = join(cwd,"empty.jsonl");
    writeFileSync(transcript,"");
    const host = env.TOKENSAVER_HOST === "claude" ? "claude" : "codex";
    const tool = host === "claude" ? "mcp__plugin_tokensaver_code__Search" : "mcp__code__Search";
    const hook = join(source,"scripts/session-hook.cjs");
    const input = JSON.stringify({session_id:"bench", transcript_path:transcript, hook_event_name:"PreToolUse",
      cwd, tool_name:tool, tool_input:{file_glob_patterns:files}});
    const timings = [];
    for (let i=0;i<samples;i++) {
      const start = performance.now();
      const out = execFileSync(process.execPath,["--no-warnings=ExperimentalWarning",hook],
        {cwd,env:{...env,TOKENSAVER_HOST:host},input,encoding:"utf8",windowsHide:true});
      timings.push(performance.now()-start);
      assert.equal(JSON.parse(out).hookSpecificOutput.updatedInput.cwd,cwd);
    }
    console.log(JSON.stringify({unit:"ms",host,samples,lines,startup,warm,preToolUse:summarize(timings)}));
  } finally {
    await Promise.allSettled(clients.map(c=>c.close()));
    if (dirname(cwd)===parent && /^ts-latency-[\w-]+$/.test(basename(cwd)))
      rmSync(cwd,{recursive:true,force:true,maxRetries:3});
  }
}
