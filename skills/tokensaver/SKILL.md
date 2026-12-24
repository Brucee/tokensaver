---
name: tokensaver
description: "What the tokenSaver plugin does, its tools, commands and configuration. Use when the user asks about tokenSaver itself, its features, or how to control it."
---

# tokenSaver

For CLI examples, resolve the installed plugin root from the skill location if `CLAUDE_PLUGIN_ROOT` is unset. Select the current host explicitly: `claude` for Claude Code, `codex` for Codex. In Bash use `TOKENSAVER_HOST=codex node "$CLAUDE_PLUGIN_ROOT/scripts/tokensaver.mjs" <command>` (substitute `claude` on Claude Code). In PowerShell use `$env:TOKENSAVER_HOST = "codex"` (or `"claude"`), then `node "$env:CLAUDE_PLUGIN_ROOT/scripts/tokensaver.mjs" <command>`. A quoted absolute script path works in either shell. Do not use Bash variable expansion in PowerShell. Use this invocation for every command below; the command arguments stay the same.

tokenSaver is a Claude Code and Codex plugin that compresses tool round-trips (Search, Edit, Sql), tracks the tool calls it saves, and shows them in the status line. It is fully local — no account, no telemetry, no subscription.

## Tools (MCP server `code`)

The tools are `Search`, `Inspect`, `Edit`, `Sql` and `Run` — on Claude Code they are exposed as `mcp__plugin_tokensaver_code__*`, on Codex as `mcp__code__*`.

- `Search` accepts up to eight `queries` with shared metadata, budget and optional `reuse`. Use `symbol` for definitions, `semantic` for ranked questions, and `summary` for structured data or static HTML. Compact batches reference earlier identical blocks. Use `sparse_lines:true` for long plain reads, exact ranges for precise line numbers, `page_lines` for a first look or `deduplicate: true` across similar files. Set `snapshot: "auto"` only while the prior complete view is still visible. Request `"new"` after compaction.
- `Inspect` combines definitions, likely callers, references, dependencies, tests and static syntax checks. For a symbol search use `smart_context: true` to append related locations.
- `Run` filters captured terminal output including Git diffs, log subjects and status. Pipe logs through `tokensaver run` or pass captured text before displaying it. The host executes commands. Compare repeated tests with `tokensaver run --compare unit` or `Run.compare`. CLI `--stats` reports token counts.
- Use `Inspect` with one of `project:true` for the local map, `changed_files` for JS/TS impact and test candidates, or `stats:true` for repeats, net compression and round-trip estimates. Keep measured output and estimated billing separate. `Edit` accepts `impact:true`. CLI equivalents are `map` and `impact <paths...>`.
- `Search` and symbol `Inspect` can set `reuse:true` only with earlier views still visible. Omit after compaction. CSS/SVG support `summary:true`. Pipe REST/GraphQL JSON to `tokensaver run` before displaying it.
- `.tokensaver.json` accepts `profile` values Balanced (default), Adaptive, Aggressive and Ultra. Adaptive outlines discovery globs and expands targeted reads. Explicit budgets take priority.
- `Edit` batches targeted edits across files. With `verify: true`, it reads back final bytes and checks supported syntax. Verification errors leave writes on disk.
- `Sql` — read queries against postgres/mysql/sqlite/duckdb with schema introspection and auto-LIMIT.

## Commands

```bash
tokensaver status            # plugin status + lifetime savings
tokensaver savings           # savings stats (--session <id> for one session)
tokensaver settings --show   # current settings
tokensaver settings --set <key> <true|false>   # toggle a setting (sql: JSON policy)
tokensaver recall '<query>'  # search past session transcripts
tokensaver doctor            # verify the install
```

## Configuration

- `<home>/settings.json` — persisted settings (booleans); home is `~/.claude/tokensaver/` on Claude, `~/.codex/tokensaver/` on Codex.
- `.tokensaver.json` in a project — feature flags (`systemPromptReorder`, `protectedFiles`, `betterErrors`, `syntaxValidation`, `toolRedirect`) and `protectedPaths`.
- `TOKENSAVER_FEATURE_<FLAG>=1|true` — env override per flag.
- `TOKENSAVER_HOME` — relocates the data dir.

## Gotchas

- The Sql `sql` policy lives in the host settings file under `tokensaver.sql` (`~/.claude/settings.json` on Claude, `~/.codex/tokensaver/host-settings.json` on Codex); clear it with `tokensaver settings --set sql none`.
- MCP tool preloading is controlled by `.mcp.json`; `alwaysLoadTools` is not a runtime setting.
- `statusLine` registration is Claude-only. On Codex CLI 0.178+ the user selects the tokenSaver footer in `/statusline`.
- `CODEX_HOME` relocates the Codex configuration root. `TOKENSAVER_HOME` overrides plugin state and the Codex SQL-policy file.
