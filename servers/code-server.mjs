#!/usr/bin/env node
// tokenSaver MCP server — stdio transport.
// Search, Inspect, Edit, Sql and terminal output filtering.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import { consumeClaudeCall } from "../src/lib/claude-call.mjs";
import { getHost } from "../src/host/index.mjs";
import { trackedCall } from "../src/lib/usage-context.mjs";
import { STATUS_LINE_META, STATUS_LINE_URI, codexStatusLine } from "../src/lib/codex-status-line.mjs";
import { runSearch } from "../src/tools/search.mjs";
import { runEdit } from "../src/tools/edit.mjs";
import { runSql } from "../src/tools/sql.mjs";
import { runOutput } from "../src/tools/run.mjs";
import { runInspect } from "../src/tools/inspect.mjs";

const server = new McpServer({
  name: "tokensaver-code",
  version: process.env.TOKENSAVER_BUNDLE_VERSION ?? "1.0.22",
}, {
  // Code Mode lists servers by name only: without this text the model does not
  // know what they offer. It costs context in every session, so keep it short.
  instructions: "Compact file, database and log tools, also for use inside scripts. " +
    "Search instead of cat/grep: symbol or path#N-M for known code, summary:true to outline large files, queries to batch lookups. " +
    "Edit: batch changes across files. Sql: schemas and queries. " +
    "Run: in a script, pass long command output and return only its result. Return only what the next step needs.",
});

// Base directory when the call carries no cwd (the PreToolUse hook does not
// inject it in auto mode): the client's first file:// root, else our own cwd.
async function sessionCwd() {
  if (!server.server.getClientCapabilities()?.roots) return process.cwd();
  try {
    const { roots } = await server.server.listRoots(undefined, { timeout: 2000 });
    const root = roots?.find((r) => typeof r.uri === "string" && r.uri.startsWith("file:"));
    return root ? fileURLToPath(root.uri) : process.cwd();
  } catch {
    return process.cwd();
  }
}
const handle = (name, run) => async (args, extra) => {
  const cwd = args.cwd ? process.cwd() : await sessionCwd();
  const contextId = extra._meta?.["tokensaver/context"] ?? extra.sessionId;
  // Claude's session comes from the hook, Codex sends its thread with each call.
  const fromHost = getHost().name === "claude" ? consumeClaudeCall(extra._meta?.["claudecode/toolUseId"]) : extra._meta?.threadId;
  const sessionId = extra._meta?.["tokensaver/session"] ?? fromHost;
  return trackedCall(name, run, args, { cwd, contextId, sessionId });
};
const onCodex = getHost().name === "codex";
const reuse = z.boolean().optional().describe("Requires visible prior view.");

// --- Schemas (per MCP SDK zod shape) ---------------------------------------

server.registerTool(
  "Search",
  {
    description: "Read files/images or search. Queries inherit options. sparse_lines numbers every tenth line. smart_context adds callers/dependencies/tests.",
    inputSchema: {
      reuse,
      queries: z.array(z.object({
        file_glob_patterns: z.array(z.string()).optional(), content_regex: z.string().optional(),
        symbol: z.string().optional(), semantic: z.string().optional(), type: z.string().optional(),
        lines_per_file: z.number().int().nonnegative().optional(), lines_before: z.number().int().nonnegative().optional(),
        lines_after: z.number().int().nonnegative().optional(), file_limit: z.number().int().positive().optional(),
        ignore_case: z.boolean().optional(), summary: z.boolean().optional(), smart_context: z.boolean().optional(),
        output_mode: z.enum(["file_paths_only", "file_paths_with_match_count", "file_paths_with_content"]).optional(),
      }).strict()).min(1).max(8).optional(),
      page_lines: z.number().int().min(1).max(500).optional(),
      deduplicate: z.boolean().optional(),
      sparse_lines: z.boolean().optional(),
      smart_context: z.boolean().optional(),
      file_glob_patterns: z
        .array(z.string())
        .optional().describe("Globs or paths[#N-M]."),
      semantic: z.string().min(1).max(500).optional(),
      max_tokens: z.number().int().min(64).max(150000).optional(),
      symbol: z.string().min(1).optional(),
      content_regex: z
        .string()
        .optional(),
      output_mode: z
        .enum(["file_paths_only", "file_paths_with_match_count", "file_paths_with_content"])
        .optional(),
      lines_before: z.number().int().nonnegative().optional(),
      lines_after: z.number().int().nonnegative().optional(),
      ignore_case: z.boolean().optional(),
      include_ignored: z.boolean().optional(),
      type: z
        .string()
        .optional(),
      file_limit: z
        .number()
        .optional(),
      lines_per_file: z
        .number()
        .optional(),
      snapshot: z.string().optional().describe("auto/ID requires visible baseline. Reset: new."),
      if_modified_since: z.string().optional().describe("Complete repeats only."),
      max_line_length: z.number().optional(),
      multiline: z.boolean().optional(),
      cwd: z.string().optional(),
      compact: z.boolean().optional(),
      summary: z.boolean().optional(),
      list_importers: z.boolean().optional(),
    },
  },
  handle("Search", runSearch),
);

server.registerTool(
  "Inspect",
  {
    description: "One of symbol, project, changed_files (impact/tests), stats. Heuristic links.",
    // Codex lists footers by tool. Use an existing one: a separate tool would cost context.
    ...(onCodex ? { title: "tokenSaver", _meta: STATUS_LINE_META } : {}),
    inputSchema: {
      cwd: z.string().optional(), symbol: z.string().min(1).max(200).optional(),
      project: z.boolean().optional(), stats: z.boolean().optional(), reuse,
      changed_files: z.array(z.string().min(1)).min(1).max(500).optional(),
      summary: z.boolean().optional(),
      max_tokens: z.number().int().min(64).max(150000).optional(),
    },
  },
  handle("Inspect", runInspect),
);

server.registerTool(
  "Edit",
  {
    description: "Omit old_string to create. impact lists tests.",
    inputSchema: {
      impact: z.boolean().optional(),
      verify: z.boolean().optional().describe("Bytes + syntax. No rollback."),
      compact: z.boolean().optional(),
      cwd: z.string().optional(),
      edits: z
        .array(
          z.object({
            file_path: z.string().describe("Path[#line or #cell]."),
            old_string: z.string().optional().describe("Unique or /* ... */."),
            new_string: z.string(),
            overwrite: z.boolean().optional(),
            replace_all: z.boolean().optional(),
            cell_action: z.enum(["insert_after", "insert_before", "delete", "move_after", "move_before"]).optional(),
            cell_move_target: z.union([z.string(), z.number().int().nonnegative()]).optional(),
            cell_type: z.string().optional(),
          }),
        ),
    },
  },
  handle("Edit", runEdit),
);

server.registerTool(
  "Sql",
  {
    description: "Use supplied connections only. Never seek credentials.",
    inputSchema: {
      cwd: z.string().optional(),
      action: z
        .enum(["tables", "table", "functions", "function", "enums", "types", "relationships", "search", "lint", "query", "queries", "connect"]),
      name: z
        .union([z.string(), z.array(z.string())])
        .optional(),
      prefix: z.string().optional(),
      sql: z.string().optional(),
      queries: z
        .array(z.object({ name: z.string().optional(), sql: z.string() }))
        .optional(),
      schema: z.string().optional(),
      connection_string: z
        .string()
        .optional(),
      dialect: z.enum(["postgres", "mysql", "sqlite", "duckdb"]).optional(),
      max_rows: z.number().optional(),
      timeout_ms: z.number().int().min(1).max(2147483647).optional().describe("Check before retrying writes."),
      auto_limit: z.boolean().optional(),
      format: z.enum(["csv", "json-csv", "table", "compact"]).optional(),
      max_output_chars: z.number().int().nonnegative().optional().describe("Shared, 0 unlimited."),
      max_col_width: z.number().optional(),
      max_line_length: z.number().optional(),
    },
  },
  handle("Sql", runSql),
);

server.registerTool(
  "Run",
  {
    description: "Filter text only. compare names a test suite.",
    inputSchema: {
      cwd: z.string().optional(),
      kind: z.enum(["auto","api","log","git-status","git-log","git-diff"]).optional(),
      compare: z.string().min(1).max(128).optional(),
      output: z.string().max(16 * 1024 * 1024),
      exit_code: z.number().int().optional(),
      max_tokens: z.number().int().min(64).max(150000).optional(),
    },
  },
  handle("Run", runOutput),
);

if (onCodex) {
  server.registerResource("statusline", STATUS_LINE_URI, { mimeType: "application/json" }, (uri, extra) => ({
    contents: [{ uri: STATUS_LINE_URI, mimeType: "application/json", text: JSON.stringify(codexStatusLine(extra._meta)) }],
  }));
}

await server.connect(new StdioServerTransport());
