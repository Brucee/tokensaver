# tokenSaver

**Local MCP tools for Claude Code and Codex CLI.** Find code, see which tests a change may affect, verify edits across files and trim long logs before they reach the model.

[Releases](https://github.com/Brucee/tokensaver/releases) · [Install](#install) · [Update](#update) · [Configuration](#configuration) · [Contributing](CONTRIBUTING.md)

tokenSaver runs on your machine and requires no separate account or subscription. It sends no telemetry. The first dependency install and optional daily GitHub update check need a network connection. Tools that you configure to use remote databases or model providers connect to those services.

## What's new in 1.0.22

- The Codex footer keeps the items you configured (model, context, limits and others) above the tokenSaver line, and shows when the usage limits reset. In Codex CLI 0.178 or later, select **tokenSaver** in `/statusline`.
- Codex savings no longer credit calls made inside `exec` scripts as avoided roundtrips. Sessions recorded before 1.0.21 keep their inflated estimates.
- Failed Codex scripts and MCP requests no longer count as successful calls.

[Update and restart your session](#update) · [Release notes](https://github.com/Brucee/tokensaver/releases/tag/v1.0.22)

## Try it in a project

After installation, ask your agent to try these tasks in a checkout of this repository. Substitute a file or symbol from your own project as needed.

| Ask your agent | Tool and example input |
| --- | --- |
| Map the project and list the test commands. | `Inspect` with `{"project":true}` |
| Find the definition of `runSearch` and show its callers. | `Inspect` with `{"symbol":"runSearch"}` |
| Which tests might a change to the search tool affect? | `Inspect` with `{"changed_files":["src/tools/search.mjs"]}` |
| Summarize the failures in a captured test log. | `Run` with `{"output":"…","kind":"log","exit_code":1}` |

For long logs, pipe the output into [the local CLI](#terminal-output) before sending it to the model. For repeated reads, see [incremental reads](#incremental-reads) and [project profiles](#project-profiles).

## Install

### Claude Code

Inside a Claude Code session:

```
/plugin marketplace add Brucee/tokensaver
/plugin install tokensaver@tokensaver-marketplace
```

### Codex CLI

From a terminal:

```bash
codex plugin marketplace add Brucee/tokensaver
codex plugin add tokensaver@tokensaver-marketplace
```

Codex checks the installed plugin contents. After installation or an update, open `/hooks` and review changed hooks even if `hooks.json` stayed the same. In Codex CLI 0.179, pressing `t` on the events screen trusts **all pending hooks across plugins**. Use it only after reviewing the entire list.

On first load the MCP server installs its npm dependencies. On Codex, use Node 22.16+ LTS or 24+ and keep `TOKENSAVER_HOME` outside the plugin. Dependencies live under `$CODEX_HOME/tokensaver/runtime` (by default `~/.codex/tokensaver/runtime`) or `$TOKENSAVER_HOME/runtime` if set. The first install needs npm registry access or a populated npm cache. Compatible releases reuse the same files offline. This keeps npm from changing the plugin after approval. Claude Code still installs dependencies inside the plugin.

### What differs on Codex

Same tools, same savings accounting — Codex state lives under `~/.codex/tokensaver/` and transcripts are read from `~/.codex/sessions/` rollouts. Tool redirect, savings, recall, post-compaction recovery and the multi-lens review (via `spawn_agent` instead of `Task`) all work. The status line needs one manual step (see below), and the `tokensaver:*` agent files are Claude-only, so the `Task(Explore)` rewrite does not apply.

**Status line:** in Codex CLI 0.178 or later, open `/statusline`, choose **Choose a status line provider** and select **tokenSaver**. The first line keeps the items you chose for the Codex status line, in the same order, and adds the reset time to the usage limits. The second line shows the successful tokenSaver calls of the displayed thread and the measured output reduction. Codex does not send pull request, branch change or task progress data to providers, so those items are missing. Hooks update the call counts, so they can lag until the next hook runs. Set `statusLine` to `false` to hide the tokenSaver line.

The review selects up to 7 lenses. On Codex it respects the concurrency limit reported by the available collaboration tools, counting the parent agent too. It launches batches or reuses completed reviewers for the remaining lenses.

## What you get

### MCP tools (server `code`)

| Tool | What it does |
|---|---|
| `Search` | Discover files, search regexes and symbols, rank definitions, summarize structured data, inspect imports and return incremental views. |
| `Inspect` | Map a project, inspect a symbol, suggest affected tests or count repeated calls. |
| `Run` | Filter captured logs, Git output and REST or GraphQL responses. This tool cannot execute commands. |
| `Edit` | `cwd` + `edits[]` batch across files: exact → fuzzy (normalized-Unicode Levenshtein, 0.90 threshold, ±10% window, 2s budget) → `replace_all`; `#line-range`, `#cell=` ipynb addressing with `cell_action` (insert/delete/move), protected paths, syntax validation |
| `Sql` | postgres / mysql / sqlite / duckdb: schema introspection, auto-LIMIT, SQL auto-fixer, `table`/`csv`/`json-csv`/`compact` output, host-scoped connection policy |

### Agents (Claude Code only)

- `tokensaver:code` — coding agent with the tokenSaver tools.
- `tokensaver:explore` — Haiku-powered read-only lookups (Search only, ≤5 calls, compact `Defs`/`Refs`/`Callers` output).
- `tokensaver:recall` — finds past answers in your session history via the recall CLI.

### Hooks

- `SessionStart` — primes session state; on Claude Code, registers the status line.
- `UserPromptSubmit` — updates savings accounting; on Claude Code, derives the session title.
- `PreToolUse`, `Stop`, `SubagentStop` — incremental savings accounting from the transcript (subagent usage merged per agent).
- `PreCompact` / `PostCompact` track compaction count and duration. `SessionStart` delivers recovery context after compaction.
- `PreToolUse` also suggests `Search`/`Edit`/`Sql` for equivalent shell operations, once per suggested tool in each session or subagent and again after compaction. On Windows Codex, PowerShell file operations and `apply_patch` receive the corresponding MCP hints. On Claude Code outside auto mode the hook fills in a missing `cwd` for all five tokenSaver tools and redirects Claude's built-in Explore agent to `tokensaver:explore`. On Codex the hook never rewrites tool inputs or approves calls. On Codex and in Claude auto mode, the MCP server uses the first local project root reported by the client, falling back to its working directory. Pass `cwd` explicitly to select another project.
- `StopFailure` exits silently.

Hooks read one JSON event from stdin. They write JSON only when the host needs a response and otherwise exit silently. A complete event can be processed while the host keeps the input pipe open.

### Savings

Each successful tokenSaver call has an estimated equivalent number of native calls (10 edits across 3 files count as 13). The engine parses your transcript JSONL incrementally (byte-offset scanning, `requestId` dedup, failed results don't count) and rolls up session + daily + lifetime stats under `~/.claude/tokensaver/` (`~/.codex/tokensaver/` on Codex, parsed from `rollout-*.jsonl` — subagent usage is tracked per-agent and merged). On Claude Code the status line rotates the numbers; on Codex use the optional footer or `tokensaver savings`. Codex input accounting separates ordinary input, cache reads and cache writes. If a multi-call `exec` wrapper reports an error, the wrapper earns no savings credit because individual successful calls cannot be reliably identified. Previously recorded cost estimates keep their original calculation.

### Claude Code Mode

A single [Code Mode](https://code.claude.com/docs/en/code-mode#trace-calls-from-code) script can run many tools in one model turn. tokenSaver recognizes both `repl_` and `toolu_cc_` call IDs and suppresses shell and edit-batching reminders inside scripts. Synthetic transcript entries contribute tool activity without changing the model, turn count or context size.

The session segment shows successful tokenSaver calls by tool when all of them ran inside Code Mode. For mixed sessions, only direct calls contribute to estimated roundtrips, time, tokens and cost saved. The CLI field `codeModeCalls` counts the subset of `totalSaverCalls` made inside scripts. Codex `exec` scripts follow the same rule. Previously saved statistics stay unchanged, so older Codex sessions can still show inflated estimates.

### Recall

```bash
# Claude Code
TOKENSAVER_HOST=claude node "$CLAUDE_PLUGIN_ROOT/scripts/recall.cjs" '<query>' --sessions project
# Codex
TOKENSAVER_HOST=codex node "$CLAUDE_PLUGIN_ROOT/scripts/recall.cjs" '<query>' --sessions project
```

In PowerShell:

```powershell
$env:TOKENSAVER_HOST = "codex" # use "claude" for Claude Code
node "$env:CLAUDE_PLUGIN_ROOT/scripts/recall.cjs" '<query>' --sessions project
```

If `CLAUDE_PLUGIN_ROOT` is unset, use the quoted absolute path to the installed plugin's script.

Turn-level search over past Claude/Codex/Copilot transcripts: BM25F ranking, `--sessions this|project|all`, `--since/--until/--since-last-compactions`, `--show titles`, `--id <sessionId:turnId>` drill-down, scoped guidance on what to do when nothing (or something) matches. Output is JSON sized to `BASH_MAX_OUTPUT_LENGTH`.

## Multi-lens code review

Trigger the review skill with "review my changes" or "review before push". `tokensaver review-diff` prints the diff bundle for manual inspection; it does not launch reviewers. The pipeline is fully local:

1. **Metadata first** — `review-diff --meta` returns a small JSON (merge-base, files by category, `suggestedLenses`) without loading the diff itself.
2. **Proportional fan-out** — small code diffs (at most 80 changed lines across 3 files) get three lenses; larger code diffs get seven; config/agent files get two; docs/assets-only diffs stop early. Claude Code uses `tokensaver:review` agents; Codex uses available collaboration tools within their concurrency limit, or runs lenses sequentially if those tools are unavailable.
3. **Self-fetch + verify** — each reviewer runs `tokensaver review-diff` itself, so the ~60k bundle never enters the main context. It then checks its hypotheses against the real code with read-only tools (`Read`/`Search` on Claude Code, MCP `Search` on Codex); reviewers leave files unchanged and report one line per finding: `- **severity** file:line (lens) problem — fix`, or `No findings.`
4. **Mechanical verification** — `review-verify` checks file/line locations and flags potential duplicates at the same location. The synthesizer verifies each defect in code and decides whether findings describe the same issue.
5. **Synthesis on the main model** — findings ranked by severity, plus one wide pass for cross-finding interactions a single lens can't see (e.g. a fix in file A that creates the bug in file B).

The seven lenses:

| Lens | Looks for |
|---|---|
| `correctness` | edge cases, off-by-one, null/empty handling, swallowed or misreported errors, races |
| `cross-file-consistency` | changed signatures/contracts whose callers still assume the old shape, unpropagated renames, config/schema drift |
| `duplication` | logic repeated inside the diff or between diff and codebase |
| `existing-code-reuse` | reimplemented utilities/helpers/patterns that already exist |
| `type-safety` | loose types (`any`, unchecked casts, implicit `mixed`), narrowing gaps |
| `sdk-and-schema-reuse` | hand-rolled shapes where the project's SDK/ORM/schema defines them |
| `comment-hygiene` | comments contradicting the new code, stale docs, commented-out code, unexplained TODOs |

Claude Code reviewers use Haiku. Codex reviewers use a supported inexpensive model when the runtime allows model selection. Synthesis stays on the main agent.

## Post-compaction recovery

When Claude Code auto-compacts a long session, the summary can drop turns the
work still depends on. The plugin recovers them:

- `PreCompact` writes a marker file at
  `~/.claude/tokensaver/post-compaction-digest/<sessionId>.json`
  (expires after 15 minutes).
- `PostCompact` records elapsed time and exits silently.
- A confirmed compact restart (`SessionStart` with `source: compact`) reads
  the transcript even if `PreCompact` was missed. It ranks turns missing
  from the latest boundary's `preservedMessages` by BM25 against the summary.
  Hashed boundary identifiers in `delivered-digests/` prevent duplicate
  delivery. Cleanup keeps up to 256 recent identifiers for up to 30 days.
- Category boosts: unresolved errors ×1.5, decisions with reasoning ×1.3,
  TODOs/next-steps ×1.2; content already retained is discounted ×0.6.
- Up to 5 pointer bullets (≤900 chars total) are injected as `additionalContext`;
  the model can expand any of them with `recall --id <session>:<turn>`.

On Codex, recovery reads `compacted.replacement_history` from rollout transcripts and supplies turn IDs that the recall CLI can expand. State and markers live under the Codex plugin home.

The result: after a compaction the model sees *why* decisions were made and what
was left unresolved, instead of reconstructing it by re-reading files.

## How it saves tokens

The plugin doesn't compress prompts — it **reduces the number of round-trips and the size of what enters the context**. Concrete techniques:

| Technique | Where | What it does |
|---|---|---|
| Call fusion | `Search`, `Edit`, `Sql` | One MCP call replaces several native calls: glob+regex+per-file context+symbol summary+importer graph in a single `Search`; multi-file `Edit` batches; schema introspection + auto-LIMIT queries instead of `mysql`/`psql` CLI sessions |
| Dense output | all tools | Row caps, char budgets, `if_modified_since` delta mode — output is sized to fit, never a raw dump |
| AST skeletons | `Search` `summary: true` | Tree-sitter folds function bodies across 10 languages (js/ts/py/java/rs/php/go/c/cpp): signatures, imports and comments stay, bodies collapse to `⋮ N lines` — 45–70% smaller file views |
| Subagent isolation | `tokensaver:explore`, `tokensaver:recall`, reviewers | Verbose work (searches, reads, transcripts) happens in separate reviewer contexts (Haiku on Claude Code, a supported model on Codex); compact results return to the main session |
| Tool redirection | `PreToolUse` hook | Suggests `Search`/`Edit`/`Sql` when a Bash command would re-implement them (`cat`, `grep`, `find`, `sed -i`, `mysql`…) |
| Self-fetching reviewers | `tokensaver-review` | The ~60k diff bundle is fetched by each reviewer subagent itself — it never enters your main context; you only see the synthesized findings |
| Proportional lens selection | `tokensaver-review` | Code diffs of at most 80 changed lines across 3 files use 3 reviewers; larger code diffs use 7. Agent instructions and skills receive configuration review |
| Mechanical verification | `review-verify` | Validates citation locations and suggests duplicates at the same location; the synthesizer checks the actual defect before retaining or merging findings |
| Repo conventions prefetch | `review-diff` | CLAUDE.md/AGENTS.md/glob-scoped rules are bundled deterministically — context-specific findings with zero extra LLM calls |
| Post-compaction digest | `SessionStart` with `source: compact` | After a compaction, a small digest re-injects unresolved errors, decisions and TODOs — the model doesn't re-read files to reconstruct state |
| Syntax validation on Edit | `Edit` | Tree-sitter/`node --check` catches broken syntax immediately — avoids whole retry turns |
| Cache-friendly ordering | all hooks | Context is injected at the tail (`additionalContext`), preserving the prompt-cache prefix |

### Search limits and settings

- `type` filters the supplied paths/globs; `file_limit` applies after content matching.
- For three or more hits in distinct files, compact `file_paths_with_match_count` prints a tab-separated `path` and `matches` table. Paths use XML escaping, including numeric escapes for tabs and line breaks. Errors and unchanged files retain status tags. Set `compact:false` for full metadata.
- Set `sparse_lines:true` to number plain reads of at least 40 lines every ten lines (1, 11, 21, ...). Count blank lines too. Ambiguous source lines keep their prefixes. Exact ranges, matches, summaries, pages, explicit snapshots and `compact:false` keep their normal format. Request an exact range before editing by line number.
- Overlapping literal line ranges return each line once in source order. A bare `#N` reads from line N to the end.
- Use `symbol: "runSearch"` instead of `content_regex` for exact function, class or method definitions, including named arrow bindings. Scope with globs or `type`. Search skips files without a supported grammar. It returns numbered declaration lines including the body, or a short header with `summary: true`. `lines_per_file` limits the number of declarations, and the total output budget still applies.
- Regex searches keep hits visible on long lines where space permits. With `summary: true`, they also include enclosing declarations. Plain summaries show the file outline.
- Compact results omit size and modification time on successful reads. `[+3 from L42]` means three additional matches, starting at line 42. Reuse `if_modified_since` only after a complete response to the same query. Multiple unchanged files are grouped as `<unchanged count="…"/>`. Use `compact: false` for full metadata, individual unchanged paths, longer truncation notices, and whole-file outlines alongside regex matches.
- Path-only discovery does not read file bodies or attach images. Broad traversal skips `.git`, `.svn`, `.hg`, `node_modules`, `.venv` and `__pycache__`; explicit paths or globs rooted inside these directories remain available.
- Broad scans and directory listings respect project `.gitignore` files, including nested rules and negations. Use `include_ignored: true` to bypass these rules; literal file paths are always readable. When `cwd` is inside a Git repository, ancestor rules up to its root also apply. Global Git excludes and tracked-file exceptions are not consulted.
- `list_importers` caches parsed TS/JS imports and reuses unchanged graphs. Every call checks the file inventory and metadata (size, modification/change time and inode), reloads ignore rules and resolves import targets again. The cache retains at most 4 project roots, 2,000 source files and 16 MiB of source-equivalent data per root; larger projects still return complete results. Import detection covers relative imports/re-exports and literal `require`/dynamic imports; it is heuristic and does not resolve TypeScript aliases.
- Reads are limited to 4 MiB per file; images to 4 attachments and 8 MiB combined per call. A content regexp has a 1-second execution limit per file. Errors and truncated output are reported; narrow the query to retrieve omitted material.
- Text and path lists share the configured output budget. Content search stops reading more files when its output budget is exhausted.
- Reuse `if_modified_since` only when the previous response covered the requested content. Do not use it to retrieve previously truncated or unread sections.
- Compact regex searches spanning at least 12 matching files adapt the per-file match limit to leave room for later files. With fewer matching files, a file shows more hits only while the whole result fits the output budget. Set `lines_per_file` explicitly (0 for unlimited), set `file_limit`, or use `compact: false` to skip this adjustment.

#### Batched and progressive searches

Pass up to eight objects in `Search.queries` to combine independent lookups under one working directory. Shared arguments apply to each query. Results follow request order. Small responses yield their unused budget to larger ones. Compact mode shares one working directory and the earliest search timestamp. When numbered blocks in the same file overlap, a reference such as `[see query 1 #30-55]` points to the exact lines already delivered in this response. Explicit snapshots keep independent views. Set `compact:false` for individual envelopes and expanded blocks. Use `reuse:true` for repeated numbered lines across calls only while the earlier results are visible. A clipped subquery cannot seed a reference. Failed queries are marked individually, with an error on the batch. Request images separately.

```json
{"queries":[{"symbol":"runSearch","summary":true},{"content_regex":"runSearch","file_glob_patterns":["test/*.mjs"],"lines_per_file":2}]}
```

- `page_lines: 40` on a plain read returns up to 40 lines per file and the next path and range. Repeat with that range and page size. Use one range per file.
- `deduplicate: true` on compact plain reads replaces long identical blocks of at least four lines with their first visible file and range. Omit for full source.
- `summary: true` on HTML previews static landmarks, text and controls. It does not execute scripts, load URLs or render dynamic content. Treat the result as potentially sensitive.
- CSS and SVG summaries include selectors, variables, responsive groups, dimensions, IDs and shape counts where available. Asset previews skip declaration values and path coordinates.

#### Inspect and smart context

`Inspect` accepts `symbol`, `cwd`, `summary` and `max_tokens`. Its default budget is 2,300 tokens. It scans supported project files respecting ignore rules, with a limit of 2,500 files and 24 MiB. Definition and reference positions are indexed by content. Links use names and syntax, so aliases, dynamic calls and unrelated definitions with the same name can be missed or misidentified. Syntax checks report issues without executing tests.

For the shorter view, `Search` with `symbol` and `smart_context: true` adds related locations from the project. File globs constrain the definitions in the first part of the response.

#### Project map and affected tests

Use `Inspect` with exactly one mode. `{"project":true}` or `tokensaver map` shows folders, languages, common frameworks, indentation, symbols, relative JS/TS dependencies and npm script names. The index reuses entries with unchanged file identity, size and timestamps for up to five minutes. It rehashes explicitly changed paths immediately and resolves dependencies against the current directory listing. Filesystems that hide metadata changes can delay detection until revalidation. It stores a derived index under the host's tokenSaver home in `project/`. This may include private paths and identifiers. A periodic sweep keeps the 64 most recent indexes for up to 30 days. Delete that directory to clear it. Scans respect ignore rules and are limited to 2,500 sources, 1 MiB per file and 24 MiB overall.

`{"changed_files":["src/lib/lineio.mjs"]}`, `tokensaver impact src/lib/lineio.mjs` and `Edit` with `impact:true` return candidate tests and affected files. A file in both lists appears once under `Affected tests`. The remaining lists distinguish additional test candidates from other affected files. Only static relative JS/TS imports are linked. The report flags incomplete scans and recommends a full suite for unlinked changes or dynamic imports in affected modules. Tests that depend on unrelated dynamic loaders remain candidates. In this repository `npm run test:affected -- src/lib/lineio.mjs` runs selected tests, including indirect tests, with a full fallback. Provide every changed path. Aliases, runtime loading, shared fixtures and subprocesses can hide links. Run `npm test` before release.

`Inspect` with `{"stats":true}` reports calls, repeat reads or filters with identical results, and folded lines. Recent hashes and counters are held in memory by project and client context for up to 15 minutes of inactivity. `Search` and symbol `Inspect` accept `reuse:true` to replace exact repeated lines with a file-local reference to an earlier view or verified edit. Use it only with that earlier context visible. Omit it for a fresh read. Explicit snapshots take priority.

Inspect stats also report `tokens` by tool and `last` for the latest successful text operation. The local o200k_base tokenizer counts output text. For comparable responses `before` measures Search before batch compaction, snapshot deltas or line folding, Inspect before folding, or Run's raw input. `reduced` counts positive differences. Edit and SQL have output counts only. The server skips very large comparisons (over 262,144 UTF-16 code units) and gives no credit for Search or Run token clipping. These counters exclude protocol and model costs. They are separate from lifetime estimates. Passing raw logs to MCP still incurs input cost.

#### Project profiles

In the working directory set `.tokensaver.json` to `{"profile":"Aggressive"}` or merge the key into the existing flags. `TOKENSAVER_PROFILE` overrides it. Explicit tool limits win. Existing safety caps still apply.

| Profile | Search tokens | Inspect tokens | Run tokens | SQL preview characters |
| --- | ---: | ---: | ---: | ---: |
| Balanced (default) | existing cap | 2300 | 1800 | 24000 |
| Adaptive | 1800 discovery, 4500 targeted, 1500–6000 batch, up to 12000 after clipping | 1600–3000 | 900–1800 | 10000 |
| Aggressive | 3500 | 1400 | 900 | 10000 |
| Ultra | 1200 | 750 | 450 | 4000 |

Use `{"profile":"Adaptive"}` for outlines on exploratory glob and type reads. Use literal paths, line ranges, `symbol` or `summary:false` for targeted code. Search targets 1,800 tokens for discovery, 4,500 for targeted reads and 1,500 per batched query up to 6,000. It expands up to twice the target if the whole response fits. After clipping, Adaptive raises the target for the same Search or Inspect request for up to two steps within the current context. Search targets remain capped at 12,000 before expansion. An explicit `max_tokens` bypasses automatic outlines and expansion. Inspect gives more space to symbol details. Run allows longer error reports. Reuse always requires an explicit request with the earlier view in context.

#### Incremental reads

For repeated calls, `snapshot: "auto"` confirms the latest complete view for this query is still in context. The server selects a matching reference in its own process. Hosts can scope references further via the MCP metadata key `tokensaver/context`. Reset with `snapshot: "new"` after a context change. Paged, folded and smart-context views do not create references.

A complete text view of at least 4,096 characters can return a `<snapshot id="…"/>` tag. Use `snapshot: "new"` for a smaller view or `snapshot: "off"` to opt out. When the original is still in context, repeat the same request with that ID in `snapshot`. Apply delta blocks in the order shown, from the last changed row upwards. Each block specifies the 1-based row of the previous view, the number of rows to remove and the lines to insert there. Renumber subsequent lines after an insertion or deletion in a continuous file range. Keep the latest ID and omit it after context compaction.

The MCP process keeps up to 32 references, each with at most 4,096 hashed lines across 128 files. References expire after 15 minutes of inactivity. It re-reads files before comparing them. Scope changes, missing references and large changes fall back to ordinary output. Reads, regex and symbol searches and summaries support snapshots. For summaries this compares the visible view only. Import lists, timestamps, semantic ranking, path-only modes and explicit file limits cannot use snapshots.

#### Local ranking and output budgets

- Try `{"semantic":"dove si calcola il risparmio di token", "file_glob_patterns":["src/**/*.mjs"]}`. Search ranks declarations using identifiers, signatures, body terms and a small shared English/Italian vocabulary. This heuristic may miss unfamiliar synonyms. Results default to three headers per file and the eight best files. Narrow by glob or type. Set `summary: false` for bodies.
- Symbol and semantic searches share a persistent index under `<plugin home>/symbol-index/`. Content hashes invalidate changed entries even when timestamps match. The index stores coordinates and digests, with at most 256 buckets of 256 KiB. Unreadable buckets are rebuilt on demand.
- `summary: true` previews JSON, JSONL, YAML and TOML with bounded nesting and samples of repeated records. Some common sensitive keys are masked. Treat the output as potentially sensitive, especially the text fallback for invalid documents.
- `max_tokens` sets a text budget for Search and Run using a local o200k_base tokenizer. Counts are approximate for other tokenizers. Existing content and file limits still apply. The budget excludes image attachments and protocol overhead.

#### Terminal output

Pipe captured output through `node scripts/tokensaver.mjs run` or `tokensaver run` in the host terminal. For example, `npm test 2>&1 | tokensaver run` filters passing tests, groups repeated errors and shortens stack traces. Check the original command's exit status separately because a pipeline can report the filter's status. Diff previews omit context and are unsuitable as patches.

In auto mode, Run extracts diagnostics from Jest, ESLint and npm audit JSON reports before applying the output budget. Use `kind:"api"` for the generic JSON preview.

For repeated tests use `npm test 2>&1 | tokensaver run --compare unit` or set MCP `Run.compare` to a stable suite name. Keep distinct names for different test selections. The first run shows the filtered log. Runs with more than 4,096 diagnostic and detail groups skip comparison. Later runs report new or changed diagnostics, counts of persistent and missing diagnostics, totals and any supplied exit code. A missing diagnostic does not establish that a test passed. Omit the option for full filtered output. Comparisons use the previous complete report within 24 hours, scoped to project, suite, host session and client context. When MCP has neither a session ID nor a context ID, a comparison request shows `comparison unavailable: no session` followed by the filtered diagnostics. Standalone CLI comparisons without a host ID use the parent process. Only hashes and timestamps are stored in `test-deltas/` under the plugin home. Periodic cleanup removes expired entries and retains up to 256 recent reports. Delete the directory to reset. CLI `--stats` sends input and output token counts to stderr.

MCP `Run` takes `output`, an optional `exit_code`, and `max_tokens` (default 1,800). Pass the captured output directly before displaying it. The tool does not launch a shell or intercept other terminal calls.

For REST and GraphQL, use `kind: "api"` or pipe JSON through the CLI. Previews prioritize errors and sample arrays. Only the HTTP status code survives header removal. Treat previews as sensitive because masking covers common field names only. Filter locally before the model sees the raw input.

#### SQL and Edit output

SQL previews target 24,000 characters, split across batched queries. Headers, row counts, errors and notes can exceed this budget. Use `max_output_chars: 0` to disable preview sizing. Row and cell limits still apply. The optional `format: "compact"` returns JSON with `columns` and ordered `runs` of `[count, displayedRow]`, followed by the row-count footer. It combines only consecutive identical displayed rows. SQL NULL is distinct from an empty string.

After two single edits within 30 seconds the hook suggests batching at most once per 30 seconds per host session. This reminder uses timestamps in the OS temporary directory. Edit groups repeated advice across files. Pass `compact: false` for detailed per-file advice. File results, errors and syntax warnings remain visible in both modes.

Use `Edit` with `verify: true` for one read-back per written path at the end of the batch. It compares final bytes with the intended write, checks supported syntax when enabled, and checks notebook JSON. Matching diagnostics on unchanged lines are reported as pre-existing. When Node stops at an unchanged JavaScript error, Edit compares the original and updated files with the Tree-sitter JavaScript parser to catch later errors. Recovery is best effort. A severely damaged file can hide further errors. New diagnostics and failed checks return `EDIT_VERIFY_FAILED`. Writes remain on disk. This option never launches project tests.

#### Git and regression benchmarks

`Run` detects common Git diff, status and log output. Set `kind` to `git-status`, `git-log`, `git-diff` or `log` to override detection. The filter keeps short status markers, commit subjects or changed lines. Git previews collapse repeated lines, shorten identical edges of long replacements, omit binary payloads and share the budget across files when space allows. Review the original output before applying patches.

Run `npm run benchmark` for a comparison table or `node scripts/benchmark.mjs --json` for structured results. The same thirteen cases, including batch metadata, repeated reads and test changes, run in `npm test`. They fail on an excessive token ratio or a missing key fact. These fixtures measure text output only.

`npm run benchmark:e2e -- --json` compares a short lookup and a complete local read, impact check, verified change and 80-test run. It counts the MCP catalog once, serialized tool requests and results, and a modeled native command baseline. It also reports the separate cost of passing the raw test log to MCP. Estimates exclude model reasoning, provider-specific framing and prompt caching. Actual billing varies.

In the 1.0.16 Codex fixture, local filtering cut the 80-test report from about 3,500 tokens to 89. A single small file read cost 35 tokens through the modeled shell command and about 120 through MCP, plus 1,406 if the entire tool catalog is counted. The full workflow saved about 52% in this example. The mix of tasks and the client's treatment of the catalog determine whether a shorter workflow saves tokens.

#### Timing hooks and tool calls

Run `npm run benchmark:latency` for a local timing comparison or add `-- --root <plugin-directory>` to measure an installed copy. Both a minimal reader and the plugin run through MCP stdio. The benchmark reports startup, the first read, 31 warm samples on 200-line files and a separate PreToolUse process with an empty transcript. One two-file call is compared with two sequential reads. The timings exclude model inference and network delays. They cannot establish total prompt duration.

Run `npm run benchmark:hooks -- 21` to measure individual hooks in isolated temporary directories. Each sample starts a fresh Node process. Add `--compare <plugin-directory>` after the sample count to alternate between the working tree and another local copy using the same inputs and separate state. The benchmark rotates the test order, excludes a warm-up round and reports median and p95 milliseconds. Compare the Node startup baseline with Codex Search (empty and growing transcripts), Claude shell and prompt hooks, Codex Stop and the Claude status line. It checks rewritten inputs and verifies that the growing transcript is counted exactly once per call.

On Windows with Node 22.22.0, 31 paired samples per version gave the following median times. These figures include process startup. They measure individual hooks and exclude time spent waiting for the model.

| Hook | 1.0.14 | 1.0.15 |
| --- | ---: | ---: |
| Codex Search, empty transcript | 66.3 ms | 52.6 ms |
| Codex Search, growing transcript | 69.5 ms | 54.8 ms |
| Claude shell command | 67.2 ms | 53.0 ms |
| Codex Stop | 65.6 ms | 52.1 ms |

### SQL execution limits

- `timeout_ms` is a positive integer (default 30,000), applied per statement including timeout setup. Requests sharing a connection run sequentially; waiting in that queue is outside the statement budget. Connection establishment has a separate timeout.
- SQLite runs in a persistent child process, so CPU-heavy queries can be terminated without blocking the MCP server. A deadline discards the connection and rolls back open transactions; reconnect explicitly afterwards. An in-memory database is lost on disconnect.
- PostgreSQL uses `statement_timeout`; MySQL uses `MAX_EXECUTION_TIME` where supported, with MariaDB's `max_statement_time` fallback. A client deadline also closes stalled connections. Disconnecting cannot guarantee that a remote write stopped before committing: check the database before retrying. No write is retried automatically on timeout.
- DuckDB runs its CLI in [safe mode](https://duckdb.org/docs/current/clients/cli/safe_mode), with configuration locked, extension autoload/install disabled, no spill directory, a 256 MiB memory limit and 2 threads. Main-database SQL remains available; external file reads/writes, network access, external extension loading and `ATTACH` are blocked by the engine. Dot-commands are rejected. This is an engine restriction, not an OS sandbox.
- DuckDB's main database must be inside `cwd` or `tokensaver.sql.duckdb.allowedDirectories` in the active host's SQL policy (`tokensaver.sql` in Claude settings or Codex `<plugin home>/host-settings.json`). These directories do **not** enable external file access. The old `fileWrites: true` option now fails explicitly; remove it or set it to `false`. DuckDB uses a fresh CLI process per request, so use a database file for state shared across calls. Processes are killed on timeout. Unsupported CLI security settings fail closed; version 1.0.16 was tested with DuckDB CLI 1.5.6.

### Reading savings

Run `tokensaver status` for totals, `tokensaver savings --session current` for the current host session or `tokensaver savings --session <id>` for a named session. Without `--session`, `tokensaver savings` uses the current host session when available and lifetime totals otherwise. Claude Code can show both figures on the status line. In Codex request `Inspect` with `{"stats":true}` for the estimate, global compression and available session counts. The response includes `repeatedReadTokens` for potentially redundant unchanged reads. A repeated read can still be necessary after compaction.

- **Round-trip estimates** use equivalent native calls divided by 1.29, less actual calls, with session averages and 8.8 seconds per avoided turn. Each distinct Search subquery inherits shared options and contributes once. Queries that differ only by line ranges of the same files count as one lookup. Code Mode activity and statistics lookups receive no round-trip credit. `tokensSaved` includes uncached input and output, cache reads and cache writes. Older estimates with no split appear as `unclassifiedTokensSaved`. Agent time can exceed wall time for parallel sessions.
- **Output compression** compares eligible text before and after filtering. `compression.reduced` is the net reduction, floored at zero. The percentage uses the total comparable input as denominator. These figures are independent of round-trip estimates. Never add them together or use them as a billing total.

The plugin stores counters under `compression/<host>/`, using hashed session IDs. Explicit MCP metadata `tokensaver/session` takes priority. On Claude, `PreToolUse` temporarily stores the session ID under a hashed tool call ID in `claude-calls/`. The matching `claudecode/toolUseId` consumes this record once. Records expire after 15 minutes. Environment fallbacks are `CLAUDE_CODE_SESSION_ID` and `CODEX_THREAD_ID`. Without a host ID, measurements count only toward lifetime totals. Deleting `compression/<host>/` resets compression counters and preserves transcript estimates.

## Local installation (Claude Code)

From a marketplace checkout or a local path:

```bash
/plugin marketplace add <this-repo>
/plugin install tokensaver
```

Requires Node **≥ 22.16.0** — the launcher finds a compatible Node automatically (env `TOKENSAVER_NODE`, local cache, version managers) and re-execs if the ambient `node` is too old.

## Update

Inside a Claude Code session:

```
/tokensaver:update
```

or from a terminal:

```bash
claude plugin marketplace update tokensaver-marketplace && claude plugin update tokensaver@tokensaver-marketplace -y
# Codex:
codex plugin marketplace upgrade tokensaver-marketplace && codex plugin add tokensaver@tokensaver-marketplace
```

For Windows PowerShell, update Codex with:

```powershell
codex plugin marketplace upgrade tokensaver-marketplace
if ($LASTEXITCODE -eq 0) { codex plugin add tokensaver@tokensaver-marketplace }
```

The new version takes effect on the next session restart. Codex may request review in `/hooks` after any plugin update. Restart sessions that still report stale approvals. The plugin checks GitHub once a day at session start and, when a newer version exists, shows a reminder at most every 3 days. Disable that notification with `tokensaver settings --set updateCheck false`, selecting the host as described below.

## CLI

```bash
tokensaver status                  # plugin status + lifetime savings
tokensaver savings [--session id]  # savings stats
tokensaver settings --show         # current settings
tokensaver settings --set <key> <true|false>
tokensaver recall '<query>'        # session-history search
tokensaver map                     # project structure and scripts
tokensaver impact src/tools/edit.mjs  # affected files and test candidates
npm test 2>&1 | tokensaver run      # filter the log locally
npm test 2>&1 | tokensaver run --compare unit  # compare repeated runs of this suite
tokensaver doctor                  # verify the install
```

A plugin install does not put `tokensaver` on your `PATH`: run `node "$CLAUDE_PLUGIN_ROOT/scripts/tokensaver.mjs" <command>` (or the quoted absolute path to the installed plugin), or `npm link` a checkout to get the short command.

Select the CLI host explicitly: in Bash use `TOKENSAVER_HOST=codex tokensaver savings`; in PowerShell use `$env:TOKENSAVER_HOST = "codex"; tokensaver savings`. Use `claude` for Claude Code. `CODEX_HOME` relocates the Codex configuration root; `TOKENSAVER_HOME` overrides plugin state and the Codex SQL-policy file. Claude SQL policy remains in `CLAUDE_CONFIG_DIR/settings.json` (default `~/.claude/settings.json`).

Claude Code enables `defaultAgent`, `autoSessionTitle` and `spinnerVerbs` by default. The agent directs work through tokenSaver tools for token savings. Keeping titles and spinner messages enabled preserves the existing session experience across updates. Disable each independently with `tokensaver settings --set <key> false`. Settings updates preserve symbolic links to shared files.

### Router (optional)

A loopback daemon can put other providers behind Claude Code's Anthropic API:
it binds `127.0.0.1`, maps `/router-preset/<preset>` to a provider, translates
the wire protocol (Anthropic Messages ↔ OpenAI chat-completions/responses)
and streams the reply back in Anthropic shape.

```bash
node scripts/tokensaver.mjs router activate /claudecode-openai   # needs OPENAI_API_KEY
node scripts/tokensaver.mjs router status
node scripts/tokensaver.mjs router deactivate                    # restores your previous setup
```

Presets/providers/models are declared in `router-config.jsonc` (bundled) and
`~/.claude/tokensaver/router-config.jsonc` (user overrides, merged by id/path).
`activate` writes `env.ANTHROPIC_BASE_URL` in `~/.claude/settings.json`,
backing up any previous value; the loopback-only guard refuses to route when
the variable points at a public host. If a session starts while routed and
the daemon is down, the SessionStart hook respawns it. Providers needing
special auth (ChatGPT OAuth, AWS Sig4) are not implemented.

## Configuration

Set `enabled: false` to disable the MCP tools and session/status-line hooks. Syntax validation uses global settings, then project overrides, then environment overrides. Tool preloading is controlled by `.mcp.json`. The runtime `alwaysLoadTools` setting is no longer accepted.

| Where | What |
|---|---|
| `<plugin home>/settings.json` | persisted booleans; default home is `~/.claude/tokensaver/` on Claude Code and `~/.codex/tokensaver/` on Codex |
| Claude `CLAUDE_CONFIG_DIR/settings.json` or Codex `<plugin home>/host-settings.json` | SQL policy under `tokensaver.sql` |
| `TOKENSAVER_HOST=claude` or `codex` | select the CLI host explicitly |
| `CLAUDE_CONFIG_DIR` / `CODEX_HOME` | override the host configuration root |
| `.tokensaver.json` (project) | feature flags, `protectedPaths` and `profile` |
| `TOKENSAVER_PROFILE` | override the project profile with `Balanced`, `Adaptive`, `Aggressive` or `Ultra` |
| `TOKENSAVER_FEATURE_<FLAG>` | env override per flag |
| `TOKENSAVER_HOME` | relocate plugin state and the Codex SQL-policy file |
| `TOKENSAVER_NODE` | pin the Node runtime for scripts |
| `sqlLocalEnvFile` in `<plugin home>/settings.json` | path of a dotenv file (`MYSQL_USER`, default `root`; `MYSQL_PASSWORD`) whose credentials `Sql` uses for `mysql://` URLs on localhost that carry no password. Keep the file outside any web-served folder |

## Development

See the [contribution guide](CONTRIBUTING.md) for issue and pull request guidelines.

```bash
npm ci
npm test                  # isolated node --test suite, including MCP integration
node scripts/tokensaver.mjs doctor
```

DuckDB integration tests run when `TEST_DUCKDB_BIN` points to an official CLI executable; otherwise they are reported as skipped. For example, in PowerShell: `$env:TEST_DUCKDB_BIN = 'C:\tools\duckdb.exe'; npm test`. Fixtures and settings are isolated in temporary directories. PostgreSQL/MySQL deadline behavior uses test doubles; the suite does not connect to real remote databases.

Layout: `servers/` MCP server, `src/tools/` tool implementations, `src/lib/` shared libs, `src/hooks/` hook dispatchers, `src/cli/` CLI engines, `scripts/` entry stubs + node-launcher, `agents/` + `skills/` + `hooks/` Claude wiring.

## Bug reports

[Open an issue](https://github.com/Brucee/tokensaver/issues) with your host and version (`claude --version` or `codex --version`), plugin version (`tokensaver status` with the correct host), OS, what you ran, and the relevant log/transcript snippet with secrets removed. For MCP failures also attach `tokensaver doctor` output.

## Contributors

- Thanks to [Anupam Mediratta (@anu-agent)](https://github.com/anu-agent) for the dependency security update in [#1](https://github.com/Brucee/tokensaver/pull/1).
- Thanks to [Alessandro Lamberti (@alessandrolamberti)](https://github.com/alessandrolamberti) for preserving shared settings and fixing Codex installation in [#2](https://github.com/Brucee/tokensaver/pull/2), and for keeping Codex hooks advisory in [#3](https://github.com/Brucee/tokensaver/pull/3).

## License

MIT
