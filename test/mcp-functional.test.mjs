import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, mkdirSync, readdirSync, symlinkSync, unlinkSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, relative, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { ListRootsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tokenCount } from "../src/lib/token-budget.mjs";

test("MCP stdio: discovery, Search, Edit, SQLite and live settings", { timeout: 20_000 }, async () => {
  const parent = resolve(tmpdir());
  const cwd = mkdtempSync(join(parent, "ts-mcp-"));
  mkdirSync(join(cwd, "home")); mkdirSync(join(cwd, "claude"));
  writeFileSync(join(cwd, "example.txt"), "first\nneedle\n");
  writeFileSync(join(cwd, "db.sqlite"), "");
  const client = new Client({ name: "tokensaver-functional-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("servers/code-server.mjs")], cwd,
    env: { ...process.env, TOKENSAVER_HOME: join(cwd, "home"), CLAUDE_CONFIG_DIR: join(cwd, "claude") },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (data) => { stderr += data.toString(); });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["Edit", "Inspect", "Run", "Search", "Sql"]);
    const call = async (name, args) => {
      const result = await client.callTool({ name, arguments: { cwd, ...args } });
      assert.notEqual(result.isError, true, JSON.stringify(result));
      return result.content[0].text;
    };
    assert.match(await call("Search", { file_glob_patterns: ["*.txt"], content_regex: "needle" }), /2:needle/);
    writeFileSync(join(cwd, ".gitignore"), "hidden.txt\n");
    writeFileSync(join(cwd, "hidden.txt"), "ignored payload\n");
    assert.doesNotMatch(await call("Search", { file_glob_patterns: ["*.txt"] }), /ignored payload/);
    assert.match(await call("Search", { file_glob_patterns: ["*.txt"], include_ignored: true }), /ignored payload/);
    await call("Edit", { edits: [{ file_path: "example.txt", old_string: "needle", new_string: "updated" }] });
    assert.equal(readFileSync(join(cwd, "example.txt"), "utf8"), "first\nupdated\n");
    const result = await call("Sql", { action: "query", connection_string: "sqlite:db.sqlite", sql: "SELECT 42 AS answer", format: "json-csv" });
    assert.deepEqual(JSON.parse(result.split("\n")[0]), { columns: ["answer"], rows: [["42"]] });
    const batch = await client.callTool({ name: "Sql", arguments: { action: "queries", queries: [{ sql: "SELECT 1" }, { sql: "SELECT * FROM missing" }] } });
    assert.equal(batch.isError, true);
    const timeout = await client.callTool({ name: "Sql", arguments: {
      action: "query",
      sql: "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000000) SELECT sum(x) FROM n",
      timeout_ms: 150, auto_limit: false,
    } });
    assert.equal(timeout.isError, true); assert.match(timeout.content[0].text, /timeout/i);
    assert.match(await call("Sql", { action: "query", connection_string: "sqlite:db.sqlite", sql: "SELECT 17 AS recovered" }), /recovered\n17/);
    writeFileSync(join(cwd, "home/settings.json"), '{"enabled":false}');
    const disabled = await client.callTool({ name: "Search", arguments: { cwd, file_glob_patterns: ["*.txt"] } });
    assert.equal(disabled.isError, true);
    assert.match(disabled.content[0].text, /disabled/);
    assert.equal(stderr, "");
  } finally {
    await client.close();
    const rel = relative(parent, cwd);
    assert.ok(rel && !rel.startsWith("..") && !isAbsolute(rel));
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test("MCP stdio: short instructions, and a server installed under .codex is Codex without markers", { timeout: 20_000 }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ts-codex-server-"));
  const plugin = join(cwd, ".codex", "plugins", "tokensaver");
  const client = new Client({ name: "codex-location-test", version: "1.0.0" });
  try {
    for (const dir of ["servers", "src"]) cpSync(resolve(dir), join(plugin, dir), { recursive: true });
    cpSync(resolve("package.json"), join(plugin, "package.json"));
    symlinkSync(resolve("node_modules"), join(plugin, "node_modules"), "junction");
    writeFileSync(join(cwd, "example.txt"), "needle\n");
    const env = { ...process.env, TOKENSAVER_HOME: join(cwd, "home") };
    for (const key of ["TOKENSAVER_HOST", "CODEX_HOME", "CODEX_CLI", "CODEX_CI", "CLAUDE_PLUGIN_ROOT"]) delete env[key];
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(plugin, "servers", "code-server.mjs")], cwd, env,
    }));
    const text = client.getInstructions();
    for (const name of ["Search", "Edit", "Sql", "Run"]) assert.match(text, new RegExp("\\b" + name + "\\b"));
    assert.ok(await tokenCount(text) <= 120, "instructions are paid for in every session");
    const result = await client.callTool({ name: "Search", arguments: { cwd, file_glob_patterns: ["example.txt"] } });
    assert.ok(!result.isError);
    assert.deepEqual(readdirSync(join(cwd, "home", "compression")), ["codex"]);
  } finally {
    await client.close();
    unlinkSync(join(plugin, "node_modules")); // Remove the junction itself before the tree.
    rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

test("MCP stdio: Codex footer shows the displayed thread, Claude gets no footer", { timeout: 20_000 }, async () => {
  const uri = "ui://tokensaver/footer";
  for (const host of ["codex", "claude"]) {
    const cwd = mkdtempSync(join(tmpdir(), "ts-footer-"));
    const home = join(cwd, "home");
    const client = new Client({ name: "footer-test", version: "1.0.0" });
    try {
      const env = { ...process.env, TOKENSAVER_HOST: host, TOKENSAVER_HOME: home };
      delete env.CODEX_THREAD_ID;
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [resolve("servers/code-server.mjs")], cwd, env,
      }));
      const { tools } = await client.listTools();
      const providers = tools.filter((tool) => tool._meta?.["openai/ui"]);
      if (host === "claude") {
        assert.deepEqual(providers, []);
        assert.equal(client.getServerCapabilities().resources, undefined);
        continue;
      }
      assert.deepEqual(providers.map((tool) => [tool.title, tool._meta["openai/ui"].entrypoints]),
        [["tokenSaver", [{ type: "statusline", resourceUri: uri }]]]);
      const footer = async (id) => {
        const { contents } = await client.readResource({ uri,
          _meta: { "com.openai/codex-statusline-state": { thread: { id } } } });
        assert.equal(contents.length, 1);
        assert.equal(contents[0].mimeType, "application/json");
        return JSON.parse(contents[0].text);
      };
      // No configured Codex items in these snapshots: tokenSaver is the only line.
      const text = (tree) => tree.children[0].children[1].children[0];
      mkdirSync(join(home, "sessions"), { recursive: true });
      writeFileSync(join(home, "sessions", "thread-a.json"), JSON.stringify({ version: 1, parent: {
        saverCalls: 3, codeModeCalls: 3, saverCallsByKind: { Search: 2, Sql: 1 },
      } }));
      // Codex names the calling thread in each request.
      const log = "same line\n".repeat(400);
      const run = await client.callTool({ name: "Run", arguments: { cwd, output: log }, _meta: { threadId: "thread-a" } });
      assert.ok(!run.isError);
      assert.match(text(await footer("thread-a")), /^3 calls · Search 2 · Sql 1 · \S+ fewer output tokens \(\d+%\)$/);
      assert.equal(text(await footer("thread-b")), "0 calls");
      assert.equal(text(await footer(undefined)), "0 calls");
      writeFileSync(join(home, "settings.json"), '{"statusLine":false}');
      assert.equal(await footer("thread-a"), null);
    } finally {
      await client.close();
      rmSync(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
});

for (const host of ["claude", "codex"]) {
  test("MCP stdio: compact Search on " + host, { timeout: 15_000 }, async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ts-search-host-"));
    const client = new Client({ name: "search-test", version: "1.0.0" });
    try {
      writeFileSync(join(cwd, "example.js"), "function run() {\n  hit();\n}\nfunction other() {}\n");
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [resolve("servers/code-server.mjs")], cwd,
        env: { ...process.env, TOKENSAVER_HOST: host, TOKENSAVER_HOME: join(cwd, "home"),
          [host === "codex" ? "CODEX_THREAD_ID" : "CLAUDE_CODE_SESSION_ID"]: "integration" },
      }));
      const { tools } = await client.listTools();
      const schema = tools.find((tool) => tool.name === "Search").inputSchema;
      assert.equal(schema.properties.compact.type, "boolean");
      assert.equal(schema.properties.sparse_lines.type, "boolean");
      writeFileSync(join(cwd,"large.txt"),"alpha beta gamma delta\n".repeat(90));
      const numbered = await client.callTool({name:"Search",arguments:{cwd,sparse_lines:true,
        file_glob_patterns:["large.txt"]}});
      assert.match(numbered.content[0].text,/line-step="10"[\s\S]*11:alpha/);
      assert.equal(schema.properties.symbol.type, "string");
      const search = async (args) => {
        const result = await client.callTool({ name: "Search", arguments: {
          cwd, file_glob_patterns: ["example.js"], content_regex: "hit", ...args,
        } });
        assert.ok(!result.isError, JSON.stringify(result));
        return result.content[0].text;
      };
      assert.match(await search({ output_mode: "file_paths_with_match_count" }), /total-matches="1" \/>/);
      const short = await search({ summary: true });
      assert.match(short, /1:function run\(\) \{\n2:  hit/);
      assert.doesNotMatch(short, /other/);
      assert.match(await search({ summary: true, compact: false }), /other/);
      const def = await search({ symbol: "run", content_regex: undefined });
      assert.match(def, /1:function run\(\) \{\n2:  hit\(\);\n3:\}/);
      assert.doesNotMatch(def, /other/);
      const baseline = await search({ snapshot: "new", content_regex: undefined });
      const id = baseline.match(/<snapshot id="([^"]+)"/)?.[1];
      assert.ok(id);
      assert.match(await search({ snapshot: id, content_regex: undefined }), /<changes .*unchanged="1"/);
      const sql = tools.find((t) => t.name === "Sql").inputSchema.properties;
      assert.ok(sql.format.enum.includes("compact"));
      assert.ok(sql.max_output_chars);
      assert.ok(tools.find((t) => t.name === "Edit").inputSchema.properties.compact);
      const inspected = await client.callTool({ name: "Inspect", arguments: { cwd, symbol: "run" } });
      assert.match(inspected.content[0].text, /function run/);
      const multi = await client.callTool({ name: "Search", arguments: { cwd, queries: [
        { symbol: "run", smart_context: true }, { content_regex: "other" },
      ] } });
      assert.match(multi.content[0].text, /query 1[\s\S]*Callers[\s\S]*query 2[\s\S]*other/);
      const edit = await client.callTool({ name: "Edit", arguments: { cwd, verify: true,
        edits: [{ file_path: "example.js", old_string: "hit();", new_string: "changed();" }] } });
      assert.match(edit.content[0].text, /Verified .*bytes \+ syntax/);
      const logs = await client.callTool({ name: "Run", arguments: { output: "Error: bad\nError: bad", exit_code: 1 } });
      assert.match(logs.content[0].text, /exit 1\nError: bad \[×2\]/);
      assert.ok(schema.properties.semantic && schema.properties.max_tokens);
      const batch = { cwd, queries:[{file_glob_patterns:["example.js"]},{symbol:"run"}] };
      const call = (name, args) => client.callTool({ name, arguments:args }).then(result => {
        assert.ok(!result.isError, result.content[0].text);
        return result.content[0].text;
      });
      await call("Search",batch);
      assert.match(await call("Search",{...batch,reuse:true}),/see Search/);
      const report = {cwd, output:"Error: unit failed\n# fail 1", exit_code:1, compare:"suite"};
      assert.match(await call("Run",report),/unit failed/);
      assert.match(await call("Run",report),/1 still present/);
      const stats = JSON.parse(await call("Inspect",{cwd,stats:true}));
      assert.ok(stats.tokens.Search.reduced > 0 && stats.tokens.Run.output > 0);
      assert.equal(stats.estimate.scope,"session");
      assert.ok(stats.sessionCompression.compared > 0);
      assert.equal(stats.sessionCompression.operations,stats.globalCompression.operations);
    } finally {
      await client.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}

test("Codex MCP resolves omitted cwd from roots, falling back to the server directory", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ts-roots-"));
  const client = new Client({ name: "roots-test", version: "1" }, { capabilities: { roots: {} } });
  try {
    const roots = ["first", "second"].map(name => {
      const dir = join(cwd, name);
      mkdirSync(dir);
      writeFileSync(join(dir, "marker.txt"), name);
      return { uri: pathToFileURL(dir).href };
    });
    writeFileSync(join(cwd, "marker.txt"), "fallback");
    client.setRequestHandler(ListRootsRequestSchema, () => ({ roots }));
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [resolve("servers/code-server.mjs")], cwd,
      env: { ...process.env, TOKENSAVER_HOST: "codex", TOKENSAVER_HOME: join(cwd, "home") },
    }));
    const search = async args => {
      const result = await client.callTool({ name: "Search", arguments: { file_glob_patterns: ["marker.txt"], ...args } });
      assert.ok(!result.isError, JSON.stringify(result));
      return result.content[0].text;
    };
    assert.match(await search({}), /1:first/);
    assert.match(await search({ cwd: join(cwd, "second") }), /1:second/);
    roots.length = 0;
    assert.match(await search({}), /1:fallback/);
  } finally {
    await client.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});
