// Search tool: fused glob + content-regex + read in one bounded response.
// Output is an XML-ish envelope:
//   <cwd path="abs" />
//   <file path="rel" size="1.2KB" modified="YYYY-MM-DD HH:MM" [status=…]>…</file>
//   <not-found path="…" hint="…">…</not-found>
//   <search_result if_modified_since="YYYY-MM-DD HH:MM:SS" />
//   <hint line>
// Statuses: error, unchanged, malformed-range, truncated, omitted.
// Content cap (claude/mcp-tool): env TOKENSAVER_MAX_MCP_OUTPUT_TOKENS
// (default 25000, max 150000) * 0.5 * 4 chars; 72% for file content,
// 16% for wrapper/diagnostics.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve, isAbsolute } from "node:path";
import { globBase, globToRegex, isGlobPattern } from "../lib/glob.mjs";
import { normalizePath, resolveSessionPath } from "../lib/paths.mjs";
import { truncateLine, matchWindows } from "../lib/lineio.mjs";
import { mcpText, mcpError } from "../lib/errors.mjs";
import { skeletonize, matchHeaders, symbolMatches, canSkeletonize } from "../lib/skeleton.mjs";
import { formatBatch, sparseLines } from "../lib/search-output.mjs";
import { snapshotRead, forgetSnapshot } from "../lib/read-snapshot.mjs";
import { blockFolder } from "../lib/repeated-blocks.mjs";
import { semanticRank } from "../lib/semantic.mjs";
import { structuredSummary } from "../lib/structured-summary.mjs";
import { budgetText, shareBudget, tokenCount } from "../lib/token-budget.mjs";
import { Script } from "node:vm";
import { loadSettings, projectBudget } from "../lib/config.mjs";
import { createGitIgnoreFilter } from "../lib/git-ignore.mjs";
import { buildImportGraph, TSJS_EXT } from "../lib/import-graph.mjs";

const IMAGE_TYPES = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const DOC_TYPES = { ".pdf": "application/pdf" };
const SKIP_DIRS = new Set([".git", ".svn", ".hg", "node_modules", ".venv", "__pycache__"]);
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_LINE = 1000;
const DEFAULT_LINES_PER_FILE = 500;
const BROAD_MATCH_THRESHOLD = 12;
const TRUNC_NOTE_LINE_LIMIT = 50;

const CAP_ENV = "TOKENSAVER_MAX_MCP_OUTPUT_TOKENS";
const CAP_TOKENS_DEFAULT = 25000;
const CAP_TOKENS_MAX = 150000;
const CONTENT_BUDGET_FRACTION = 0.72;
const WRAPPER_BUDGET_FRACTION = 0.16;
const CHARS_PER_TOKEN = 4;
const TOKEN_TO_CHARS = 0.5;

const NARROW_CONTENT_HINT =
  "Narrow the query (tighten content_regex, lower lines_per_file, add file_limit) or target specific files with #line-range suffixes.";
const NARROW_GLOB_HINT =
  "Narrow the query (tighten file_glob_patterns or content_regex, add file_limit) or list a subdirectory at a time.";
const MALFORMED_RANGE_TEXT =
  "line-range suffix not recognized — expected \"#N\" or \"#N-M\"; range not applied.";
const RESULT_LINE_HINT =
  "Reuse if_modified_since only for content already received. Omit it when retrieving truncated sections or changing the query.";

function envCap() {
  const raw = process.env[CAP_ENV];
  let v = CAP_TOKENS_DEFAULT;
  if (raw != null && raw !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) v = Math.min(parsed, CAP_TOKENS_MAX);
  }
  return Math.floor(v * TOKEN_TO_CHARS * CHARS_PER_TOKEN);
}

function xmlEscape(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtSize(bytes) {
  if (bytes < 1024) return bytes + "B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + "KB";
  if (bytes < 1073741824) return (bytes / 1048576).toFixed(1) + "MB";
  if (bytes < 1099511627776) return (bytes / 1073741824).toFixed(1) + "GB";
  return (bytes / 1099511627776).toFixed(1) + "TB";
}

function fmtModified(d) {
  return d.toISOString().slice(0, 16) + "Z";
}

function fmtStamp(d) {
  return d.toISOString().slice(0, 19) + "Z";
}

function displayPath(cwd, abs) {
  const rel = relative(cwd, abs);
  return rel.startsWith("..") ? resolve(abs) : normalizePath(rel);
}

// ---------- file walking ----------

export function* walk(dir, { includeDirs = false, ignored = () => false, onError } = {}) {
  if (ignored(dir, true)) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    onError?.(error);
    return;
  }
  for (const e of entries) {
    if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
    const p = join(dir, e.name);
    if (ignored(p, e.isDirectory())) continue;
    if (e.isDirectory()) {
      if (includeDirs) yield p;
      yield* walk(p, { includeDirs, ignored, onError });
    } else if (e.isFile()) {
      // Literal paths use forward slashes too. Use one key for mixed searches.
      yield normalizePath(p);
    }
  }
}

function expandPattern(pattern, cwd, ignored) {
  const clean = normalizePath(pattern);
  if (!isGlobPattern(clean)) {
    const abs = resolveSessionPath(clean, cwd);
    try {
      const st = statSync(abs);
      return { files: st.isFile() ? [abs] : [], dir: st.isDirectory() ? abs : undefined };
    } catch {
      return { notFound: { pattern: clean, resolvedPathAbs: abs } };
    }
  }
  const base = globBase(clean);
  const baseAbs = isAbsolute(clean) ? resolve(base) : join(cwd, base);
  const regex = globToRegex(clean);
  const patternSuffix = clean.startsWith(base + "/") ? clean.slice(base.length + 1) : clean;
  const suffixRe = globToRegex(patternSuffix);
  const files = [];
  const matchedDirs = [];
  const matches = (abs) => {
    const rel = normalizePath(relative(cwd, abs));
    if (regex.test(rel)) return true;
    const insideBase = normalizePath(relative(baseAbs, abs));
    return suffixRe.test(insideBase) || suffixRe.test(normalizePath(abs));
  };
  for (const f of walk(baseAbs, { includeDirs: true, ignored })) {
    if (!matches(f)) continue;
    try {
      if (statSync(f).isDirectory()) matchedDirs.push(f);
      else files.push(f);
    } catch {}
  }
  return { files, matchedDirs };
}

// ---------- matching ----------

function buildContentRegex(pattern, { ignoreCase, multiline }) {
  // Leading PCRE inline flags such as (?i) are not JavaScript syntax: map them
  // to the equivalent flags instead of failing the whole search.
  const inline = /^\(\?([ims]+)\)/.exec(pattern);
  if (inline) {
    pattern = pattern.slice(inline[0].length);
    if (inline[1].includes("i")) ignoreCase = true;
    if (inline[1].includes("s")) multiline = true;
  }
  // `m` is always on: in a line-oriented search tool ^/$ are expected to
  // anchor at line boundaries, not at file start/end. `s` stays opt-in.
  const flags = (ignoreCase ? "i" : "") + "m" + (multiline ? "s" : "") + "g";
  return new RegExp(pattern, flags);
}

function findMatches(text, regex) {
  const lines = text.split("\n");
  const offsets = [0];
  for (let i = 0; i < lines.length; i++) offsets.push(offsets[i] + lines[i].length + 1);
  const matches = [];
  let m;
  regex.lastIndex = 0;
  while ((m = regex.exec(text)) !== null) {
    const end = m.index + m[0].length;
    let startLine = 1;
    let lo = 0, hi = offsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] <= m.index) {
        startLine = mid + 1;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    let endLine = startLine;
    lo = startLine - 1; hi = offsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (offsets[mid] <= Math.max(end - 1, m.index)) {
        endLine = mid + 1;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    matches.push({ start: m.index, end, lineStart: startLine, lineEnd: endLine,
      startColumn: m.index - offsets[startLine - 1], endColumn: end - offsets[endLine - 1] });
    if (m.index === regex.lastIndex) regex.lastIndex++;
  }
  return matches;
}

// Compile and execute the regexp inside the timed context. Passing a regexp
// created in the host context would leave its native execution unbounded.
const MATCH_SCRIPT = new Script(`(${findMatches.toString()})(text, new RegExp(pattern, flags))`);

// Merge overlapping match windows + context into display blocks.
// Input is in source order. Merge overlaps before numbering or truncating.
function mergeBlocks(ranges) {
  const blocks = [];
  for (const { start, end } of ranges) {
    if (end < start) continue;
    const last = blocks[blocks.length - 1];
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else blocks.push({ start, end });
  }
  return blocks;
}

function renderBlocks(lines, blocks, { maxLineLength, matches = [] }) {
  const focuses = new Map();
  function focus(n, start, end) {
    if (!lines[n - 1] || lines[n - 1].length + String(n).length + 1 <= maxLineLength) return;
    if (!focuses.has(n)) focuses.set(n, []);
    focuses.get(n).push({ start, end });
  }
  for (const m of matches) {
    if (m.focusLine || m.lineStart === m.lineEnd) {
      focus(m.focusLine ?? m.lineStart, m.startColumn, m.endColumn);
    } else {
      focus(m.lineStart, m.startColumn, lines[m.lineStart - 1].length);
      focus(m.lineEnd, 0, m.endColumn);
    }
  }
  const out = [];
  for (const b of blocks) {
    for (let i = b.start; i <= b.end; i++) {
      let line = lines[i - 1];
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const prefix = i + ":";
      const spans = focuses.get(i);
      out.push(spans ? prefix + matchWindows(line, Math.max(1, maxLineLength - prefix.length), spans)
        : truncateLine(prefix + line, maxLineLength));
    }
  }
  return out.join("\n");
}

const SUMMARY_HEAD_LINES = 60;

// ---------- TS/JS summary ----------

const SIGNATURE_RE = /^\s*(?:export\s+default\s+|export\s+)?(?:async\s+)?(?:abstract\s+)?(?:function\*?\s+\w+|class\s+\w+|interface\s+\w+|type\s+\w+|enum\s+\w+|const\s+\w+\s*[:=]|let\s+\w+\s*[:=]|var\s+\w+\s*[:=]|(?:public|private|protected|static|readonly|override|async|get|set|abstract)\s+)+[\w$]+\s*[(<]?/;
const MEMBER_RE = /^\s*(?:public|private|protected|static|readonly|override|async|abstract|declare\s+)?(?:get|set)\s+[\w$]+\s*\(|^\s*[\w$]+\s*[?]?\s*[:=:(]/;

function summarizeTsFile(text, maxLineLength) {
  const lines = text.split("\n");
  const out = [];
  let depth = 0;
  let skipping = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (skipping > 0) {
      const opens = (line.match(/[{([]/g) ?? []).length;
      const closes = (line.match(/[})\]]/g) ?? []).length;
      skipping += opens - closes;
      if (skipping <= 0) skipping = 0;
      continue;
    }
    const isComment = /^\/\//.test(trimmed) || /^\/\*/.test(trimmed) || /^\*/.test(trimmed);
    const isDecl = SIGNATURE_RE.test(line) || (depth > 0 && MEMBER_RE.test(line)) ||
      isComment || /^\s*(import|export\s*\*|export\s*\{)/.test(line) || trimmed === "";
    if (isDecl) {
      out.push(truncateLine(line, maxLineLength));
    } else if (trimmed !== "") {
      out.push(line.replace(/[^ \t].*$/, "").trimEnd() + "…");
    }
    depth += (line.match(/{/g) ?? []).length - (line.match(/}/g) ?? []).length;
    if (depth < 0) depth = 0;
    if (isDecl && /[{([]\s*$/.test(line) && !line.includes("=>") === false) {
      skipping = 1;
    }
  }
  return out.join("\n");
}

// ---------- <file> tag render ----------

function renderFileTag(entry, cwd) {
  const path = xmlEscape(displayPath(cwd, entry.absPath));
  if (entry.compact && !entry.capState) {
    if (entry.readOutcome?.type === "unchanged") return `<file path="${path}" status="unchanged" />`;
    if (entry.countOnly && entry.matchCount != null) {
      if (entry.shortCount) return path.replace(/[\t\r\n]/g, c => "&#" + c.charCodeAt(0) + ";") + "\t" + entry.matchCount;
      return `<file path="${path}" total-matches="${entry.matchCount}" />`;
    }
  }
  const meta = entry.meta && (!entry.compact || entry.readOutcome)
    ? ` size="${fmtSize(entry.meta.sizeInBytes)}" modified="${fmtModified(entry.meta.modifiedAt)}"`
    : "";
  const open = `<file path="${path}"${meta}`;
  const outcome = entry.readOutcome;
  if (outcome?.type === "error") return `${open} status="error">\n${outcome.message}\n</file>`;
  if (outcome?.type === "unchanged") return `${open} status="unchanged" />`;
  if (outcome?.type === "malformed-range") return `${open} status="malformed-range">\n${MALFORMED_RANGE_TEXT}\n</file>`;
  const matches = entry.matchCount != null ? ` total-matches="${entry.matchCount}"` : "";
  if (entry.capState === "omitted") {
    return `${open} status="omitted"${matches} chars-omitted="${entry.charsOmitted ?? 0}" />`;
  }
  const body = entry.suffix ? entry.content + "\n" + entry.suffix : entry.content;
  if (entry.capState === "truncated") {
    return `${open} status="truncated"${matches} chars-omitted="${entry.charsOmitted ?? 0}">\n${body}\n</file>`;
  }
  return `${open}${matches}>\n${body}\n</file>`;
}

// Global content cap: first file over the remaining budget is truncated at
// a line boundary, later files become metadata-only stubs, and if even the
// wrapper doesn't fit the tail is dropped entirely.
function enforceCap(entries, cwd, diagnostics, stoppedAtBudget) {
  const contentBudget = Math.floor(envCap() * CONTENT_BUDGET_FRACTION);
  const wrapperBudget = Math.floor(envCap() * WRAPPER_BUDGET_FRACTION);
  let used = 0;
  let wrapperUsed = 0;
  let truncating = false;
  let truncated = 0, dropped = 0, removed = 0, omittedUnits = 0;
  const measure = (s) => s.length;
  const stubSize = (e) => measure(renderFileTag({ ...e, content: "", suffix: undefined, capState: "omitted" }, cwd));

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    e.content ??= "";
    if (truncating) {
      omittedUnits += measure(e.content ?? "");
      const tag = stubSize(e);
      if (wrapperUsed + tag > wrapperBudget) {
        for (let j = i; j < entries.length; j++) omittedUnits += measure(entries[j].content ?? "");
        removed = entries.length - i;
        entries.splice(i);
        break;
      }
      wrapperUsed += tag;
      if (e.content?.length) {
        e.capState = "omitted";
        e.charsOmitted = e.content.length;
        e.content = "";
        e.suffix = undefined;
        dropped++;
      }
      continue;
    }
    const remaining = contentBudget - used;
    const rendered = renderFileTag(e, cwd);
    if (measure(rendered) <= remaining) {
      used += measure(rendered);
      continue;
    }
    if (e.readOutcome) {
      e.content = e.readOutcome.message ?? "";
      e.readOutcome = undefined;
    }
    const overhead = measure(renderFileTag({ ...e, content: "", capState: "truncated", charsOmitted: e.content.length }, cwd));
    const budget = Math.max(0, remaining - overhead);
    const cut = cutAtLineBoundary(e.content, budget);
    omittedUnits += e.content.length - cut.length;
    e.charsOmitted = e.content.length - cut.length;
    e.content = cut;
    e.capState = "truncated";
    used += measure(renderFileTag(e, cwd));
    truncated++;
    truncating = true;
  }
  if (truncated || dropped || removed) {
    const parts = [];
    if (truncated) parts.push(`truncated ${truncated} file(s)`);
    if (dropped) parts.push(`dropped ${dropped} trailing file(s)`);
    if (removed) parts.push(`omitted ${removed} more file(s) entirely`);
    if (stoppedAtBudget) parts.push("remaining files not read");
    diagnostics.push(
      `Output exceeded total-content cap of ${contentBudget.toLocaleString("en-US")} chars: ` +
      `${parts.join(", ")} (${omittedUnits.toLocaleString("en-US")} chars of content omitted). ` +
      NARROW_CONTENT_HINT,
    );
    return true;
  }
  return false;
}

function cutAtLineBoundary(content, budget) {
  if (content.length <= budget) return content;
  let end = content.lastIndexOf("\n", budget);
  if (end <= 0) end = budget;
  return content.slice(0, end);
}

// ---------- main ----------

async function searchBatch(args, context, max) {
  const { queries, ...shared } = args;
  if (!Array.isArray(queries) || !queries.length || queries.length > 8 ||
      queries.some((q) => !q || typeof q !== "object" || Array.isArray(q) || "queries" in q || "cwd" in q)) {
    return mcpError("Supply 1–8 Search objects with one shared cwd.", "SEARCH_BAD_ARGS");
  }
  if (max < 80 * queries.length) return mcpError("Allow 80 tokens or more per query.", "SEARCH_BAD_ARGS");
  const parts = [];
  let header, footer, failed = false;
  for (const [i, query] of queries.entries()) {
    const options = adaptiveOptions({ ...shared, ...query }, context.adaptive);
    const child = { ...context, original: undefined, batchIndex: i };
    let output;
    try {
      // Direct callers can supply a tighter per-query ceiling.
      const limit = query.max_tokens;
      output = limit != null && (!Number.isInteger(limit) || limit < 64 || limit > CAP_TOKENS_MAX)
        ? mcpError("Invalid query max_tokens.", "SEARCH_BAD_ARGS")
        : await search(options, child);
    } catch (e) {
      output = mcpError(e.message, "SEARCH_FAILED");
    }
    const error = output.isError || output.content.length !== 1;
    if (error) failed = true;
    const label = "[query " + (i + 1) + (error ? " error" : "") + "]\n";
    const raw = output.content.length === 1 ? output.content[0].text : "Read image attachments in a separate Search.";
    const view = !error && context.prepareLines?.(options, raw);
    let body = view?.text ?? raw;
    if (!error && shared.compact !== false) {
      // The first timestamp predates every subsequent read. Never move a
      // diagnostic or a snapshot ID out of its associated query.
      body = body.replace(/^<cwd path="[^"\n]*" \/>\n/, row => { header ??= row.trimEnd(); return ""; });
      body = body.replace(/\n<search_result if_modified_since="[^"\n]+" \/>(?=\n|$)/, row => {
        footer ??= row.trimStart();
        return "";
      });
    }
    const part = { label, body, raw, original: child.original ?? raw, view, options, error };
    if (!error && query.max_tokens != null) {
      part.body = await budgetText(body, query.max_tokens);
      if (part.body !== body) part.clipped = context.clipped = true;
    }
    parts.push(part);
  }
  const join = () => [header, ...parts.map(p => p.label + p.visible), footer].filter(Boolean).join("\n");
  formatBatch(parts);
  context.original = parts.map(p => p.label + p.original).join("\n");
  const full = join();
  const ceiling = expandedLimit(max, context);
  const overflow = Buffer.byteLength(full) > ceiling && await tokenCount(full) > ceiling;
  if (overflow) {
    const overhead = await tokenCount([header, ...parts.map(p => p.label), footer].filter(Boolean).join("\n"));
    const sizes = await Promise.all(parts.map(p => tokenCount(p.body)));
    const shares = shareBudget(sizes, Math.max(0, max - overhead - 2 * parts.length));
    for (const [i, p] of parts.entries()) {
      if (sizes[i] <= shares[i]) continue;
      p.body = await budgetText(p.body, shares[i]);
      p.clipped = context.clipped = true;
    }
  }
  // Rebuild references after redistribution. A shortened source cannot
  // support a later reference even if it was complete on the first pass.
  if (overflow) formatBatch(parts);
  const combined = overflow ? join() : full;
  const response = overflow ? await budgetText(combined, max) : full;
  if (combined !== response) context.clipped = true;
  for (const p of parts) {
    const delivered = !failed && !p.clipped && combined === response;
    if (!delivered || p.visible !== p.body) forgetSnapshot(p.raw);
    if (delivered) {
      p.view?.commit();
      if (p.folded) context.onBatchFold?.(p.folded);
    }
  }
  return failed ? mcpError(response, "SEARCH_BATCH_PARTIAL") : mcpText(response);
}

function adaptiveOptions(args, adaptive) {
  if (!adaptive || args.summary != null || args.content_regex || args.symbol || args.semantic ||
      args.page_lines || args.lines_per_file != null || args.deduplicate || args.compact === false ||
      args.output_mode || args.file_limit != null || args.list_importers) return args;
  const patterns = args.file_glob_patterns ?? [];
  if (patterns.length ? patterns.every(isGlobPattern) : args.type)
    return { ...args, summary: true, autoOutline: true };
  return args;
}

// Expand only if this can deliver a complete result for at most twice
// the target. An explicit limit and the environment ceiling always win.
function expandedLimit(target, context) {
  return context.adaptive ? Math.min(target * 2, context.cap) : target;
}

export async function runSearch(args, context = {}) {
  const profile = projectBudget(args.cwd ?? context.cwd ?? process.cwd());
  const cap = envCap() / (TOKEN_TO_CHARS * CHARS_PER_TOKEN);
  const adaptive = profile.adaptive && args.max_tokens == null;
  const targeted = args.symbol || args.summary === false || args.file_glob_patterns?.some(p => !isGlobPattern(p));
  const target = args.queries ? Math.min(6000, 1500 * (args.queries?.length || 1)) : targeted ? 4500 : profile.search;
  // Learn from recent truncations of this exact request in this context.
  const learned = Math.min(12000, target * (2 ** (context.previousLimits ?? 0)));
  const max = args.max_tokens ?? (adaptive ? learned : profile.search);
  if (!Number.isInteger(max) || max < 64 || max > CAP_TOKENS_MAX)
    return mcpError("max_tokens must be between 64 and 150000.", "SEARCH_BAD_ARGS");
  const local = { ...context, cap, adaptive };
  let result;
  if (args.queries !== undefined) result = await searchBatch(args, local, Math.min(max, cap));
  else {
    const options = adaptiveOptions(args, adaptive);
    result = await search(options, local);
    if (!result.isError && result.content[0]?.type === "text") {
      const original = result.content[0].text;
      const view = result.content.length === 1 && context.prepareLines?.(options, original);
      const numbered = view?.text ?? original;
      const visible = result.content.length === 1 ? sparseLines(numbered,options) : numbered;
      if (visible !== numbered) forgetSnapshot(original);
      const limit = Math.min(max, cap);
      const clipped = await budgetText(visible, limit, expandedLimit(limit, local));
      if (clipped !== visible) {
        local.clipped = true;
        forgetSnapshot(original);
        result = mcpText(clipped);
      } else if (view || visible !== original) {
        local.original ??= original;
        result.content[0].text = visible;
        view?.commit();
      }
    }
  }
  context.measure?.(local.original, local.clipped);
  return result;
}

async function search(args, context = {}) {
  const { cwd: sessionCwd, contextId, batchIndex } = context;
  if (loadSettings().enabled === false) return mcpError("tokenSaver is disabled in settings.", "TOKENSAVER_DISABLED");
  const cwd = resolve(args.cwd ?? sessionCwd ?? process.cwd());
  const ignored = args.include_ignored ? () => false : createGitIgnoreFilter(cwd);
  const startedAt = new Date();
  const diagnostics = [];
  const symbol = args.symbol;
  if (symbol != null && (typeof symbol !== "string" || !symbol.trim() || args.content_regex)) {
    return mcpError("Provide a non-empty symbol name without content_regex.", "SEARCH_BAD_ARGS");
  }
  if (args.semantic != null && (typeof args.semantic !== "string" || !args.semantic.trim() ||
      args.semantic.length > 500 || symbol || args.content_regex || args.output_mode && args.output_mode !== "file_paths_with_content")) {
    return mcpError("Use semantic alone with a short question in content mode.", "SEARCH_BAD_ARGS");
  }
  const rank = args.semantic ? semanticRank(args.semantic) : null;
  const filtering = !!(args.content_regex || symbol || rank);
  if (!filtering && !args.file_glob_patterns && !args.type) {
    return mcpError("Error: Provide symbol, content_regex, file_glob_patterns, or type parameter.", "SEARCH_BAD_ARGS");
  }

  const compact = args.compact !== false;
  const page = args.page_lines;
  if (page != null && (!Number.isInteger(page) || page <= 0 || page > 500 || filtering || args.summary || args.lines_per_file != null)) {
    return mcpError("page_lines requires a plain read and a page size from 1 to 500.", "SEARCH_BAD_ARGS");
  }
  if (args.smart_context && !symbol) return mcpError("smart_context requires symbol.", "SEARCH_BAD_ARGS");
  if (args.snapshot && args.snapshot !== "off" && (rank || args.if_modified_since ||
      args.deduplicate || args.smart_context || page || args.list_importers || args.file_limit != null ||
      (args.output_mode && args.output_mode !== "file_paths_with_content"))) {
    return mcpError("Snapshots require a complete read, symbol, regex or summary view.", "SEARCH_BAD_ARGS");
  }
  const outputMode = args.output_mode ?? "file_paths_with_content";
  const maxLineLength = args.max_line_length === 0 ? Infinity : (args.max_line_length ?? DEFAULT_MAX_LINE);
  const linesPerFile = args.lines_per_file === 0 ? Infinity : (args.lines_per_file ?? DEFAULT_LINES_PER_FILE);
  const before = args.lines_before ?? 0;
  const after = args.lines_after ?? 0;
  const modifiedSince = args.if_modified_since ? new Date(args.if_modified_since) : undefined;
  const isTextMode = outputMode === "file_paths_with_content";

  let regex;
  if (args.content_regex) {
    try {
      regex = buildContentRegex(args.content_regex, { ignoreCase: args.ignore_case, multiline: args.multiline });
    } catch (e) {
      return mcpError(`Error: invalid content_regex — ${e.message}`, "SEARCH_BAD_ARGS");
    }
  }

  // Build effective glob list.
  const patterns = [...(args.file_glob_patterns ?? [])];
  const typeExtension = args.type ? "." + args.type.replace(/^\./, "").toLowerCase() : undefined;
  if (patterns.length === 0) patterns.push("**/*");

  // Resolve patterns → files, tracking per-pattern line ranges.
  const fileEntries = new Map(); // absPath -> { absPath, ranges[] }
  const notFounds = [];
  const dirListings = [];
  const matchedDirs = [];
  const globRangeWarns = [];
  for (const raw of patterns) {
    let pattern = raw;
    let range;
    const hashIdx = raw.lastIndexOf("#");
    if (hashIdx > 0) {
      const suffix = raw.slice(hashIdx);
      const m = /^#(\d+)(?:-(\d+))?$/.exec(suffix);
      if (m) {
        pattern = raw.slice(0, hashIdx);
        range = { startLine: parseInt(m[1], 10), endLine: m[2] ? parseInt(m[2], 10) : undefined };
        if (isGlobPattern(pattern)) {
          globRangeWarns.push(raw);
          range = undefined;
        }
      } else if (raw.toLowerCase().endsWith(".ipynb") === false && /^#/.test(suffix)) {
        diagnostics.push(`line-range suffix "${suffix}" not recognized — expected "#N" or "#N-M"; range not applied.`);
        pattern = raw.slice(0, hashIdx);
      }
    }
    const ex = expandPattern(pattern, cwd, ignored);
    if (ex.notFound) {
      notFounds.push(ex.notFound);
      continue;
    }
    if (ex.dir) {
      if (filtering || isTextMode) {
        for (const f of walk(ex.dir, { ignored })) {
          if (typeExtension && extname(f).toLowerCase() !== typeExtension) continue;
          if (!fileEntries.has(f)) fileEntries.set(f, { absPath: f, ranges: [] });
        }
      } else if (!ignored(ex.dir, true)) dirListings.push(ex.dir);
      continue;
    }
    for (const d of ex.matchedDirs ?? []) matchedDirs.push(d);
    for (const f of ex.files ?? []) {
      if (typeExtension && extname(f).toLowerCase() !== typeExtension) continue;
      if (!fileEntries.has(f)) fileEntries.set(f, { absPath: f, ranges: [] });
      if (range) fileEntries.get(f).ranges.push(range);
    }
  }

  let files = [...fileEntries.values()];
  files.sort((a, b) => a.absPath.localeCompare(b.absPath));
  // Leave space for later files in broad searches. Explicit limits take priority.
  const adapt = compact && regex && isTextMode && files.length >= BROAD_MATCH_THRESHOLD &&
    args.lines_per_file == null && args.file_limit == null;
  // Until twelve files actually match, keep both renderings. Count only the
  // compact one against the scan budget so early hits cannot starve later ones.
  const shortLimit = Math.max(8, Math.min(60, Math.floor(envCap() * CONTENT_BUDGET_FRACTION / (2 * BROAD_MATCH_THRESHOLD) / 80)));
  const expanded = new Map();
  let hitFiles = 0;
  let completeRead = true;
  const fold = args.deduplicate && compact && !filtering && !args.summary ? blockFolder() : null;

  // The import graph scans the whole project, not just the matched files.
  const importers = args.list_importers && isTextMode
    ? buildImportGraph(cwd, [...walk(cwd, { ignored })])
    : undefined;
  const imageBlocks = [];
  let imageBytes = 0;
  const entries = [];
  let renderedChars = 0;
  let countedEntries = 0;
  let matchedFiles = 0;
  let stoppedAtBudget = false;
  let unchangedCount = 0, firstUnchanged;
  let unsupported = 0;
  const ranked = [];
  const top = Math.max(1, Math.min(50, args.file_limit ?? 8));

  for (const f of files) {
    while (countedEntries < entries.length) {
      const counted = entries[countedEntries++];
      renderedChars += renderFileTag(counted, cwd).length;
      if (!filtering || counted.matchCount > 0) matchedFiles++;
    }
    if (isTextMode && renderedChars >= envCap() * CONTENT_BUDGET_FRACTION) {
      stoppedAtBudget = true;
      break;
    }
    if (!rank && args.file_limit != null && matchedFiles >= args.file_limit) break;
    const abs = f.absPath;
    const ext = extname(abs).toLowerCase();
    if ((symbol || rank) && !canSkeletonize(abs)) {
      unsupported++;
      continue;
    }
    const entry = { absPath: abs, compact, countOnly: outputMode === "file_paths_with_match_count" };
    try {
      const st = statSync(abs);
      entry.meta = { sizeInBytes: st.size, modifiedAt: st.mtime };
    } catch {}
    if (!isTextMode && !filtering) {
      entries.push({ ...entry, content: "" });
      continue;
    }
    if (modifiedSince && entry.meta && entry.meta.modifiedAt <= modifiedSince) {
      entry.readOutcome = { type: "unchanged" };
      if (compact && outputMode !== "file_paths_only") {
        firstUnchanged ??= entry;
        unchangedCount++;
        if (!filtering) matchedFiles++;
      } else entries.push(entry);
      continue;
    }
    if (entry.meta?.sizeInBytes > MAX_FILE_BYTES) {
      entry.readOutcome = { type: "error", message: "File exceeds the 4 MiB read limit; use a tool that supports streaming large files." };
      entries.push(entry);
      continue;
    }
    const imgType = IMAGE_TYPES[ext];
    if (imgType && !filtering) {
      try {
        const data = readFileSync(abs);
        if (imageBlocks.length >= 4 || imageBytes + data.length > MAX_IMAGE_BYTES) throw new Error("Image attachment budget exceeded (4 images / 8 MiB per call).");
        imageBytes += data.length;
        imageBlocks.push({ absPath: abs, block: { type: "image", data: data.toString("base64"), mimeType: imgType } });
        entry.content = `[image ${basename(abs)} — attached as image content]`;
      } catch (e) {
        entry.readOutcome = { type: "error", message: String(e.message ?? e) };
      }
      entries.push(entry);
      continue;
    }
    if (DOC_TYPES[ext]) {
      entry.readOutcome = { type: "error", message: "PDF text extraction not yet supported" };
      entries.push(entry);
      continue;
    }
    let text;
    try {
      const buf = readFileSync(abs);
      if (buf.subarray(0, 8192).includes(0)) {
        entry.readOutcome = { type: "error", message: "binary file" };
        entries.push(entry);
        continue;
      }
      text = buf.toString("utf8");
    } catch (e) {
      entry.readOutcome = { type: "error", message: String(e.message ?? e) };
      entries.push(entry);
      continue;
    }
    const lines = text.split("\n");
    const lastDocLine = lines.length && lines[lines.length - 1] === "" ? lines.length - 1 : lines.length;

    if (!filtering) {
      // Read mode: whole file or #line-range slices.
      if (!args.summary && lines.some((line, i) => line.length + String(i + 1).length + 1 > maxLineLength)) completeRead = false;
      let content, outlined = false;
      if (page != null) {
        if (f.ranges.length > 1) return mcpError("Use one range per paged file.", "SEARCH_BAD_ARGS");
        const start = Math.max(1, f.ranges[0]?.startLine ?? 1);
        const last = Math.min(f.ranges[0]?.endLine ?? lastDocLine, lastDocLine);
        const end = Math.min(last, start + page - 1);
        content = renderBlocks(lines, [{ start, end }], { maxLineLength });
        if (end < last) {
          const next = displayPath(cwd, abs) + "#" + (end + 1) + "-" + last;
          content += "\n[next " + JSON.stringify(next) + "]";
        }
      } else if (f.ranges.length > 0) {
        const ranges = f.ranges.map((r) => ({
          start: Math.max(1, r.startLine),
          end: Math.min(r.endLine ?? lastDocLine, lastDocLine),
        })).sort((a, b) => a.start - b.start);
        content = renderBlocks(lines, mergeBlocks(ranges), { maxLineLength });
      } else if (args.summary === true) {
        content = (await structuredSummary(ext, text)) ??
          (await skeletonize(abs, text)) ?? (TSJS_EXT.has(ext) && !(args.autoOutline && lastDocLine === 1) ? summarizeTsFile(text, maxLineLength) : undefined);
        outlined = content != null && content !== text;
        if (content == null) {
          // A parsed file with nothing to fold is its own skeleton; without a
          // grammar there is no outline, and a summary must not cost a full read.
          const head = canSkeletonize(abs) ? Math.min(lastDocLine, linesPerFile) : Math.min(lastDocLine, linesPerFile, SUMMARY_HEAD_LINES);
          content = lines.slice(0, head).map((l, i) => truncateLine(i + 1 + ":" + l, maxLineLength)).join("\n");
          if (head < lastDocLine) { completeRead = false; outlined = true; }
          if (head < lastDocLine && !canSkeletonize(abs)) {
            content += `\n[no outline for ${ext || "this file type"}: first ${head} of ${lastDocLine} lines — read a #start-end range for more]`;
          }
        }
      } else {
        const capped = lines.slice(0, Math.min(lastDocLine, linesPerFile));
        content = capped.map((l, i) => truncateLine(i + 1 + ":" + l, maxLineLength)).join("\n");
        if (capped.length < lastDocLine) {
          completeRead = false;
          content += `\n[+${lastDocLine - capped.length} lines from L${capped.length + 1}]`;
        }
      }
      if (args.autoOutline && outlined) content = "[Adaptive outline, summary:false for full text]\n" + content;
      entry.content = fold ? fold(displayPath(cwd, abs), content) : content;
      if (importers) {
        const by = importers.get(normalizePath(abs));
        if (by?.size) {
          entry.suffix = "--- Imported by ---\n" + [...by].map((p) => displayPath(cwd, p)).join("\n");
        }
      }
      entries.push(entry);
      continue;
    }

    // Text and symbol searches share range, count, context and output limits.
    let matches;
    if (symbol || rank) {
      matches = await symbolMatches(abs, text, symbol, {
        ignoreCase: args.ignore_case, summary: args.summary ?? !!rank, rank, lines,
      });
      if (matches == null) {
        entry.readOutcome = { type: "error", message: "Could not parse file for symbol search." };
        entries.push(entry);
        continue;
      }
    } else {
      try {
        matches = MATCH_SCRIPT.runInNewContext({ text, pattern: regex.source, flags: regex.flags }, { timeout: 1000 });
      } catch (e) {
        return mcpError(`Search interrupted in ${displayPath(cwd, abs)}: ${e.message}. Simplify content_regex.`, "SEARCH_REGEX_FAILED");
      }
    }
    const ranged = f.ranges.length
      ? matches.filter((m) => f.ranges.some((r) => m.lineStart <= (r.endLine ?? Infinity) && m.lineEnd >= r.startLine))
      : matches;
    if (outputMode === "file_paths_with_match_count") {
      if (ranged.length > 0) {
        entry.matchCount = ranged.length;
        entry.content = "";
        entries.push(entry);
      }
      continue;
    }
    if (!isTextMode) {
      if (ranged.length > 0) {
        entry.matchCount = ranged.length;
        entries.push(entry);
      }
      continue;
    }
    if (ranged.length === 0) continue;
    entry.matchCount = ranged.length;
    if (rank) {
      ranged.sort((a, b) => b.score - a.score || a.lineStart - b.lineStart);
      entry.score = ranged[0].score;
    }
    hitFiles++;
    if (hitFiles === BROAD_MATCH_THRESHOLD) expanded.clear();
    const renderHits = async shown => {
      const ranges = shown.map((m) => ({
        start: Math.max(1, m.lineStart - before),
        end: Math.min(lines.length, m.lineEnd + after),
      }));
      if (!symbol && !rank && compact && args.summary === true) {
        const headers = await matchHeaders(abs, text, shown);
        for (const h of headers) ranges.push({ start: h.lineStart, end: h.lineEnd });
        if (headers.length) ranges.sort((a, b) => a.start - b.start);
      }
      return renderBlocks(lines, mergeBlocks(ranges), { maxLineLength, matches: shown });
    };
    const limit = adapt ? shortLimit : rank && args.lines_per_file == null ? 3 : linesPerFile;
    const shown = ranged.slice(0, limit);
    if (rank) shown.sort((a, b) => a.lineStart - b.lineStart);
    let content = await renderHits(shown);
    if (adapt && hitFiles < BROAD_MATCH_THRESHOLD && ranged.length > limit) {
      const full = await renderHits(ranged.slice(0, linesPerFile));
      const extra = ranged.length > linesPerFile ? "\n[+" + (ranged.length - linesPerFile) + " from L" + ranged[linesPerFile].lineStart + "]" : "";
      expanded.set(entry, { content: full + extra, complete: !extra && !full.includes("[⋯") });
    } else if (ranged.length > shown.length || content.includes("[⋯")) completeRead = false;
    if (rank && ranged.length > shown.length) {
      content += `\n[+${ranged.length - shown.length} lower-ranked declarations]`;
    } else if (ranged.length > shown.length && compact) {
      content += `\n[+${ranged.length - shown.length} from L${ranged[shown.length].lineStart}]`;
    } else if (ranged.length > shown.length) {
      const rest = ranged.slice(shown.length);
      const startLines = [...new Set(rest.map((m) => m.lineStart))];
      const first = startLines.slice(0, TRUNC_NOTE_LINE_LIMIT).join(", ");
      const more = startLines.length > TRUNC_NOTE_LINE_LIMIT ? `, +${startLines.length - TRUNC_NOTE_LINE_LIMIT} more` : "";
      content += `\n[${rest.length} more matches truncated by lines_per_file limit; match lines: ${first}${more}]`;
    }
    if (!symbol && !rank && !compact && args.summary === true) {
      const skel = (await skeletonize(abs, text)) ?? (TSJS_EXT.has(ext) ? summarizeTsFile(text, maxLineLength) : null);
      if (skel != null) content = skel + "\n--- Matches ---\n" + content;
    }
    entry.content = content;
    if (importers) {
      const by = importers.get(normalizePath(abs));
      if (by?.size) {
        entry.suffix = "--- Imported by ---\n" + [...by].map((p) => displayPath(cwd, p)).join("\n");
      }
    }
    if (rank) {
      ranked.push(entry);
      ranked.sort((a, b) => b.score - a.score || a.absPath.localeCompare(b.absPath));
      if (ranked.length > top) ranked.pop();
    } else entries.push(entry);
  }

  if (adapt && hitFiles >= BROAD_MATCH_THRESHOLD && entries.some(e => e.matchCount > shortLimit)) completeRead = false;
  if (rank) entries.unshift(...ranked);
  // Expand only while the full renderings still fit the content budget, so a
  // file with many hits cannot push later files out of the output.
  if (expanded.size) {
    const size = e => renderFileTag(e, cwd).length;
    let used = entries.reduce((n, e) => n + size(e), 0);
    for (const e of entries) {
      const wide = expanded.get(e);
      if (!wide) continue;
      const delta = size({ ...e, content: wide.content }) - size(e);
      if (used + delta > envCap() * CONTENT_BUDGET_FRACTION) { completeRead = false; continue; }
      e.content = wide.content;
      used += delta;
      if (!wide.complete) completeRead = false;
    }
  }
  // Assemble envelope.
  const parts = [`<cwd path="${xmlEscape(cwd)}" />`];
  if (unsupported) diagnostics.push(`${unsupported} file(s) skipped without symbol grammar.`);
  if (unchangedCount === 1) parts.push(renderFileTag(firstUnchanged, cwd));
  if (unchangedCount > 1) parts.push(`<unchanged count="${unchangedCount}" />`);
  let contentCapped = false;
  let countRows;
  if (outputMode === "file_paths_only") {
    const paths = entries.filter((e) => !filtering || e.matchCount > 0).map((e) => displayPath(cwd, e.absPath));
    if (filtering) {
      const skipped = entries.filter((e) => e.readOutcome);
      if (skipped.length) diagnostics.push(`${skipped.length} file(s) not searched (unreadable or unchanged); no match result is available for them.`);
    }
    if (!filtering && !typeExtension) for (const d of matchedDirs) paths.push(displayPath(cwd, d) + "/");
    for (const d of dirListings) {
      try {
        for (const name of readdirSync(d)) {
          const child = join(d, name);
          const directory = statSync(child).isDirectory();
          if ((directory && SKIP_DIRS.has(name)) || ignored(child, directory)) continue;
          if (typeExtension && extname(child).toLowerCase() !== typeExtension) continue;
          paths.push(displayPath(cwd, child) + (directory ? "/" : ""));
        }
      } catch {}
    }
    const shown = [];
    let used = 0;
    for (const p of [...new Set(paths)].sort()) {
      const escaped = xmlEscape(p);
      if ((args.file_limit != null && shown.length >= args.file_limit) || used + escaped.length + 1 > envCap() * CONTENT_BUDGET_FRACTION) break;
      shown.push(escaped);
      used += escaped.length + 1;
    }
    if (shown.length < paths.length) diagnostics.push(`File list truncated; narrow the glob or search a subdirectory. ${NARROW_GLOB_HINT}`);
    if (shown.length === 0) parts.push("<file-list />");
    else parts.push("<file-list>\n" + shown.join("\n") + "\n</file-list>");
  } else {
    if (compact && outputMode === "file_paths_with_match_count" &&
        entries.filter(e => e.matchCount != null).length >= 3) {
      countRows = new Map();
      for (const e of entries) if (e.matchCount != null) e.shortCount = true;
    }
    contentCapped = enforceCap(entries, cwd, diagnostics, stoppedAtBudget);
    for (const e of entries) {
      if (e.shortCount && !e.capState) {
        if (!countRows.size) {
          countRows.set(parts.length, null);
          parts.push("path\tmatches");
        }
        countRows.set(parts.length, e);
      }
      parts.push(renderFileTag(e, cwd));
    }
    if (args.smart_context && entries.some((e) => e.matchCount)) {
      const { runInspect } = await import("./inspect.mjs");
      const related = await runInspect({ symbol, cwd, summary: true, max_tokens: 950 }, {
        relatedOnly: true, definitions: new Set(entries.filter((e) => e.matchCount).map((e) => e.absPath)),
      });
      parts.push(related.content[0].text);
    }
  }
  // One truncation notice: the cap message already covers unread files.
  if (stoppedAtBudget && !contentCapped) diagnostics.push("Search stopped at the output budget; narrow the query to retrieve remaining files.");
  for (const nf of notFounds) {
    const hint = `**/${basename(nf.pattern)}`;
    parts.push(
      `<not-found path="${xmlEscape(nf.pattern)}" hint="${xmlEscape(hint)}">\n` +
      `Does not exist at "${xmlEscape(nf.resolvedPathAbs)}". If it lives elsewhere in the project, ` +
      `search the hint glob; if it's outside the project, use an absolute path.\n</not-found>`,
    );
  }
  for (const w of globRangeWarns) {
    diagnostics.push(`line-range on wildcard pattern "${w}" ignored — ranges apply only to literal file paths; the whole matched files were searched.`);
  }
  parts.push(`<search_result if_modified_since="${fmtStamp(startedAt)}" />`);
  // The hint only matters when content was cut short; skip it otherwise.
  if (contentCapped || stoppedAtBudget) parts.push(RESULT_LINE_HINT);
  for (const d of diagnostics) parts.push(d);

  const boundedParts = [];
  let remaining = Math.max(0, envCap() - 120);
  for (const part of parts) {
    if (part.length + 1 > remaining) {
      boundedParts.push("Output truncated by total response limit; narrow the query.");
      break;
    }
    boundedParts.push(part);
    remaining -= part.length + 1;
  }
  const text = boundedParts.join("\n");
  if (countRows?.size && context.measure && !contentCapped && boundedParts.at(-1) === parts.at(-1)) {
    // Compare the same visible rows against the former per-file tags.
    context.original = parts.flatMap((part, i) => {
      if (!countRows.has(i)) return [part];
      const entry = countRows.get(i);
      return entry ? [renderFileTag({ ...entry, shortCount:false }, cwd)] : [];
    }).join("\n");
  }
  if (imageBlocks.length > 0) {
    const visible = new Set(entries.filter((e) => !e.capState && text.includes(renderFileTag(e, cwd))).map((e) => e.absPath));
    return { content: [{ type: "text", text }, ...imageBlocks.filter((i) => visible.has(i.absPath)).map((i) => i.block)] };
  }
  if (isTextMode && !rank && !modifiedSince && !importers && !args.smart_context && !page && !fold &&
      args.file_limit == null && completeRead && !contentCapped && !stoppedAtBudget &&
      !diagnostics.length && !notFounds.length && boundedParts.length === parts.length &&
      boundedParts.at(-1) === parts.at(-1) && entries.length && entries.every((e) => !e.readOutcome) &&
      (args.snapshot || compact)) {
    const result = snapshotRead({
      token: args.snapshot, full: text, header: parts[0], footer: parts.at(-1),
      numbered: !filtering && !args.summary,
      scope: [contextId, batchIndex, cwd, patterns, typeExtension, args.include_ignored, compact, linesPerFile, maxLineLength,
        args.content_regex, symbol, args.summary, args.multiline, args.ignore_case, before, after,
        entries.map((e) => e.matchCount)],
      files: entries.map((e) => ({ path: xmlEscape(displayPath(cwd, e.absPath)), content: e.content })),
    });
    if (result.length <= envCap()) {
      if (result.includes("<changes since=")) context.original = text;
      return mcpText(result);
    }
    forgetSnapshot(result);
  }
  return mcpText(text);
}

export const searchSchema = {
  name: "Search",
  description:
    "Fused file discovery + content search + read in one bounded call. Prefer this over shell grep/find/cat.",
  inputSchema: {
    type: "object",
    properties: {
      queries: { type: "array", minItems: 1, maxItems: 8, items: { type: "object" } },
      smart_context: { type: "boolean" },
      reuse: { type: "boolean" },
      deduplicate: { type: "boolean" },
      sparse_lines: { type: "boolean", description: "Number every tenth line on long plain reads." },
      page_lines: { type: "integer", minimum: 1, maximum: 500 },
      semantic: { type: "string", minLength: 1, maxLength: 500 },
      max_tokens: { type: "integer", minimum: 64, maximum: 150000 },
      symbol: { type: "string", minLength: 1, description: "Exact function, method or class name. Use instead of content_regex. Add summary for headers." },
      content_regex: { type: "string", description: "Regular expression to search file contents." },
      include_ignored: { type: "boolean", description: "Include paths excluded by project .gitignore files. Literal file paths always bypass ignore rules. Default false." },
      file_glob_patterns: {
        type: "array",
        items: { type: "string" },
        description: "Exact paths and/or glob patterns relative to cwd (or absolute). #N / #N-M line-range suffix on literal paths.",
      },
      output_mode: {
        type: "string",
        enum: ["file_paths_with_content", "file_paths_only", "file_paths_with_match_count"],
        description: "Result shape; default file_paths_with_content.",
      },
      lines_before: { type: "integer", minimum: 0 },
      lines_after: { type: "integer", minimum: 0 },
      ignore_case: { type: "boolean", description: "Case insensitive search" },
      type: { type: "string", description: 'File type to search, e.g. "ts", "js", "sql", "txt".' },
      file_limit: { type: "integer", exclusiveMinimum: 0 },
      lines_per_file: { type: "integer", description: "Adaptive for compact regex searches with 12+ matching files, otherwise 500. 0 removes the per-file cap." },
      if_modified_since: { type: "string" },
      snapshot: { type: "string", description: "Reads, summaries or searches: auto, new, off or a prior snapshot ID for deltas." },
      max_line_length: { type: "integer", description: "Omitted = 1000, 0 = unlimited." },
      multiline: { type: "boolean" },
      cwd: { type: "string" },
      compact: { type: "boolean", description: "Default true. Set false for full metadata and whole-file outlines with regex." },
      summary: {
        type: "boolean",
        description: "Show file structure or, with content_regex, enclosing declarations for visible matches.",
      },
      list_importers: { type: "boolean" },
    },
  },
};
