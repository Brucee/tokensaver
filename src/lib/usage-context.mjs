import { createHash } from "node:crypto";
import { resolve, relative } from "node:path";
import { projectBudget } from "./config.mjs";
import { getHost } from "../host/index.mjs";
import { addMeasurement, hostSessionId, recordMeasurement } from "./compression.mjs";
import { normalizePath } from "./paths.mjs";

import { tokenCount } from "./token-budget.mjs";

const sessions = new Map();
const hash = (s) => createHash("sha256").update(s).digest("base64url");
function put(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}
function requestKey(value) {
  // Parameter order is immaterial, but preserve list order and ranges.
  return hash(JSON.stringify(value, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
}
function ledger(root, id) {
  const key = hash(JSON.stringify([root, id]));
  const now = Date.now();
  for (const [k,v] of sessions) if (now - v.time > 900000) sessions.delete(k);
  const state = sessions.get(key) ?? { calls: new Map(), lines: new Map(), stats: { calls: {}, repeats: {}, foldedLines: 0, tokens: {} } };
  state.time = now;
  put(sessions, key, state, 12);
  return state;
}
const lineKey = (file, line) => hash(file + "\0" + line);

// Only complete numbered lines, scoped to the same file and position.
// Never shorten deltas, errors, diffs, or an edit acknowledgement.
function compareLines(state, name, text, reuse) {
  if (text.includes("<changes since=")) return;
  let folded = 0;
  const rows = text.split("\n"), out = [], seen = [];
  let file, block = [], source, last;
  function flush() {
    if (!block.length) return;
    const ref = "[see " + source + " #" + parseInt(block[0],10) + "-" + last + "]";
    if (reuse && source && block.length >= 2 && block.join("\n").length > ref.length + 36) {
      out.push(ref);
      folded += block.length;
    } else out.push(...block);
    block = [];
  }
  for (const row of rows) {
    const n = file && /^(\d+):/.exec(row);
    if (!n) {
      flush();
      file = name === "Search" ? /^<file path="([^"]+)"[^>]*>$/.exec(row)?.[1]
        : /^(.+)#\d+-\d+$/.exec(row)?.[1];
      out.push(row);
      continue;
    }
    const key = lineKey(file, row);
    const prev = state.lines.get(key);
    if (prev !== source || +n[1] !== last + 1) flush();
    last = +n[1];
    source = prev;
    block.push(row);
    if (!prev || !reuse) seen.push(key);
  }
  flush();
  return {
    text: out.join("\n"),
    commit() {
      state.stats.foldedLines += folded;
      for (const k of seen) put(state.lines, k, name, 4000);
    },
  };
}

export async function trackedCall(name, run, args, context) {
  const root = resolve(args.cwd ?? context.cwd);
  const sessionId = hostSessionId(context.sessionId);
  const contextId = JSON.stringify([getHost().name, sessionId, context.contextId]);
  const state = ledger(root, contextId);
  const { stats } = state;
  if (name === "Inspect" && args.stats) {
    const { lifetimeStats, sessionStatsSummary, loadSessionState } = await import("./savings.mjs");
    const global = lifetimeStats();
    const { byTool: ignored, ...globalCompression } = global.compression;
    const source = sessionId ? sessionStatsSummary(loadSessionState(sessionId), sessionId) : global;
    const estimate = {
      scope: sessionId ? "session" : "lifetime",
      callsSaved: +source.callsSaved.toFixed(2), costSavedInUsd: +source.costSavedInUsd.toFixed(4),
      agentSeconds: Math.round(source.timeSavedInMs / 1000), uncached: source.uncachedTokensSaved,
      cacheRead: source.cacheReadTokensSaved, cacheWrite: source.cacheWriteTokensSaved,
      legacy: source.unclassifiedTokensSaved,
    };
    const report = { ...stats, estimate, globalCompression };
    if (sessionId) {
      const { byTool, ...session } = source.compression;
      report.sessionCompression = session;
    }
    return run(args, { ...context, stats: report });
  }
  const increment = (field) => { field[name] = (field[name] ?? 0) + 1; };
  increment(stats.calls);
  if (name === "Sql") args = { cwd: root, max_output_chars: projectBudget(root).sql, ...args };
  if (name === "Run") args = { ...args, cwd: root };
  const lookup = name === "Search" || name === "Inspect" || name === "Run";
  const request = name === "Run" ? hash(JSON.stringify([name,args.kind,args.compare,args.exit_code,args.max_tokens,hash(args.output)]))
    : lookup && requestKey([name, { ...args, cwd: root, reuse: undefined }]);
  const prior = state.calls.get(request);
  if (name === "Search" && args.reuse && !args.snapshot) args = { ...args, snapshot: "off" };
  const verified = [];
  const onVerified = (abs, text) => {
    // Only the replacement itself is known to the caller, never surrounding code.
    const file = normalizePath(relative(root, abs));
    if (text.length > 500000 || abs.endsWith(".ipynb")) return;
    const source = "\n" + text.replace(/\r\n/g, "\n") + "\n";
    for (const edit of args.edits.slice(0,100)) {
      if (typeof edit.file_path !== "string" || resolve(root, edit.file_path.split("#")[0]) !== resolve(abs)) continue;
      const body = edit.new_string.replace(/\r\n/g, "\n").replace(/\n$/, "");
      if (!body || !body.includes("\n")) continue;
      const pattern = "\n" + body + "\n";
      const index = source.indexOf(pattern);
      if (index < 0 || source.indexOf(pattern, index + 1) >= 0) continue;
      let n = source.slice(0,index).split("\n").length;
      for (const line of body.split("\n")) {
        if (verified.length >= 4000) return;
        verified.push(lineKey(file, n++ + ":" + line));
      }
    }
  };
  // Stage hashes until the final budget is known. A hidden or failed
  // subquery must never become the source of a later reference.
  const prepareLines = (options, text) => {
    if (options.project || options.changed_files || options.semantic || options.summary ||
        options.autoOutline || options.output_mode === "file_paths_only") return;
    return compareLines(state, name, text, options.reuse && (!options.snapshot || options.snapshot === "off"));
  };
  let before, clipped;
  const measure = (raw, limited) => { before = raw; clipped = limited; };
  const result = await run(args, { ...context, sessionId, contextId, anonymous: !sessionId && !context.contextId, onVerified, prepareLines, measure,
    onBatchFold: n => { stats.foldedLines += n; },
    previousLimits: prior?.limits ?? 0 });
  if (result.isError) return result;
  for (const key of verified) put(state.lines, key, "Edit", 4000);
  if (result.content.length !== 1 || result.content[0].type !== "text") return result;
  const item = result.content[0];
  if (name === "Inspect" && !clipped) {
    const view = prepareLines(args, item.text);
    if (view) {
      before ??= item.text;
      item.text = view.text;
      view.commit();
    }
  }
  let repeated = false, redundant = false;
  if (lookup) {
    const stable = text => hash(text.replace(/^<(?:snapshot id|search_result if_modified_since)="[^"]+" \/>$/gm, ""));
    const visible = stable(item.text);
    const signature = name === "Run" || before == null || before === item.text ? visible : stable(before);
    repeated = !clipped && prior?.signature === signature;
    redundant = repeated && prior.visible === visible;
    if (repeated) increment(stats.repeats);
    const limits = Math.min(2, (prior?.limits ?? 0) + Number(!!clipped));
    put(state.calls, request, { signature: clipped ? undefined : signature, visible, limits }, 100);
  }
  // Text only. No credit for truncation, unseen bytes, prompts or round trips.
  // Avoid tokenizing large raw logs on the MCP hot path.
  const last = { tool: name };
  if (item.text.length <= 262144) {
    last.output = await tokenCount(item.text);
    if (clipped) last.limited = true;
    else if (before != null && before.length <= 262144) {
      last.before = before === item.text ? last.output : await tokenCount(before);
      last.reduced = Math.max(0, last.before - last.output);
    } else if (before != null) last.skipped = true;
  } else last.skipped = true;
  if (repeated) last.repeated = true;
  stats.tokens[name] = addMeasurement(stats.tokens[name], last);
  if (redundant && name === "Search" && !args.reuse && (!args.snapshot || args.snapshot === "off") &&
      !args.if_modified_since && last.output) {
    stats.repeatedReadTokens = (stats.repeatedReadTokens ?? 0) + last.output;
    stats.hint = "Repeated reads. Use reuse:true only with the earlier view visible.";
  }
  recordMeasurement(last, sessionId);
  stats.last = last;
  return result;
}
