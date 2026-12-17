#!/usr/bin/env node
// tokenSaver MCP server — stdio transport.
// Search, Inspect, Edit, Sql and terminal output filtering.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { fileURLToPath } from "node:url";
import { trackedCall } from "../src/lib/usage-context.mjs";
import { runSearch } from "../src/tools/search.mjs";
import { runEdit } from "../src/tools/edit.mjs";
import { runSql } from "../src/tools/sql.mjs";
import { runOutput } from "../src/tools/run.mjs";
import { runInspect } from "../src/tools/inspect.mjs";

const server = new McpServer({
  name: "tokensaver-code",
  version: process.env.TOKENSAVER_BUNDLE_VERSION ?? "1.0.14",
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
  return trackedCall(name, run, args, { cwd, contextId });
};
const reuse = z.boolean().optional().describe("Fold identical lines only while earlier views remain visible.");

// --- Schemas (per MCP SDK zod shape) ---------------------------------------

server.registerTool(
  "Search",
  {
    description: "Search, read or view images. Combine scope with one of regex, symbol or semantic.",
    inputSchema: {
      reuse,
      queries: z.array(z.object({
        file_glob_patterns: z.array(z.string()).optional(), content_regex: z.string().optional(),
        symbol: z.string().optional(), semantic: z.string().optional(), type: z.string().optional(),
        lines_per_file: z.number().int().nonnegative().optional(), lines_before: z.number().int().nonnegative().optional(),
        lines_after: z.number().int().nonnegative().optional(), file_limit: z.number().int().positive().optional(),
        ignore_case: z.boolean().optional(), summary: z.boolean().optional(), smart_context: z.boolean().optional(),
        output_mode: z.enum(["file_paths_only", "file_paths_with_match_count", "file_paths_with_content"]).optional(),
      }).strict()).min(1).max(8).optional().describe("Shared options outside queries."),
      page_lines: z.number().int().min(1).max(500).optional(),
      deduplicate: z.boolean().optional(),
      smart_context: z.boolean().optional().describe("Symbol callers, dependencies, tests."),
      file_glob_patterns: z
        .array(z.string())
        .optional().describe("Paths or globs. Literal paths accept #N-M."),
      semantic: z.string().min(1).max(500).optional().describe("Rank definitions by question."),
      max_tokens: z.number().int().min(64).max(150000).optional(),
      symbol: z.string().min(1).optional().describe("Exact declaration name."),
      content_regex: z
        .string()
        .optional().describe("JS regex."),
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
        .optional().describe("0 unlimited."),
      snapshot: z.string().optional().describe("auto or ID only with previous complete view visible. After compaction use new."),
      if_modified_since: z.string().optional().describe("Complete repeat only, without snapshot."),
      max_line_length: z.number().optional().describe("0 unlimited."),
      multiline: z.boolean().optional(),
      cwd: z.string().optional().describe("Absolute project root."),
      compact: z.boolean().optional(),
      summary: z.boolean().optional().describe("Outline, enclosing declarations or data preview."),
      list_importers: z.boolean().optional().describe("JS/TS."),
    },
  },
  handle("Search", runSearch),
);

server.registerTool(
  "Inspect",
  {
    description: "Choose symbol (definition and references), project (map), changed_files (impact and tests) or stats (repeats). Links are heuristic.",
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
    description: "Batch replacements. Omit old_string to create, overwrite to replace whole files.",
    inputSchema: {
      impact: z.boolean().optional().describe("Include affected files and tests."),
      verify: z.boolean().optional().describe("Read back and check syntax. Failures leave writes on disk."),
      compact: z.boolean().optional(),
      cwd: z.string().optional(),
      edits: z
        .array(
          z.object({
            file_path: z.string().describe("Path with optional #line or notebook #cell."),
            old_string: z.string().optional().describe("Unique text. Supports /* ... */ elision."),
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
    description: "Inspect or query databases. Use supplied connections only. Never search for credentials.",
    inputSchema: {
      cwd: z.string().optional(),
      action: z
        .enum(["tables", "table", "functions", "function", "enums", "types", "relationships", "search", "lint", "query", "queries", "connect"]),
      name: z
        .union([z.string(), z.array(z.string())])
        .optional().describe("Object name or search keywords."),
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
      auto_limit: z.boolean().optional().describe("Default true."),
      format: z.enum(["csv", "json-csv", "table", "compact"]).optional().describe("compact groups identical consecutive rows."),
      max_output_chars: z.number().int().nonnegative().optional().describe("Shared row budget, 0 unlimited."),
      max_col_width: z.number().optional(),
      max_line_length: z.number().optional(),
    },
  },
  handle("Sql", runSql),
);

server.registerTool(
  "Run",
  {
    description: "Filter captured logs, Git or API JSON. Executes nothing.",
    inputSchema: {
      cwd: z.string().optional(),
      kind: z.enum(["auto","api","log","git-status","git-log","git-diff"]).optional(),
      output: z.string().max(16 * 1024 * 1024),
      exit_code: z.number().int().optional(),
      max_tokens: z.number().int().min(64).max(150000).optional(),
    },
  },
  handle("Run", runOutput),
);

await server.connect(new StdioServerTransport());
