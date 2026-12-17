import { createHash } from "node:crypto";
import { resolve, relative } from "node:path";
import { projectBudget } from "./config.mjs";
import { normalizePath } from "./paths.mjs";

const sessions = new Map();
const hash = (s) => createHash("sha256").update(s).digest("base64url");
function put(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}
function ledger(root, id) {
  const key = hash(JSON.stringify([root, id]));
  const now = Date.now();
  for (const [k,v] of sessions) if (now - v.time > 900000) sessions.delete(k);
  const state = sessions.get(key) ?? { calls: new Map(), lines: new Map(), stats: { calls: {}, repeats: {}, foldedLines: 0 } };
  state.time = now;
  put(sessions, key, state, 12);
  return state;
}
const lineKey = (file, line) => hash(file + "\0" + line);

// Only complete numbered lines, scoped to the same file and position.
// Never shorten deltas, errors, diffs, or an edit acknowledgement.
function compareLines(state, name, text, reuse) {
  if (text.includes("<changes since=")) return text;
  const rows = text.split("\n"), out = [], seen = [];
  let file, block = [], source, last;
  function flush() {
    if (!block.length) return;
    const ref = "[see " + source + " #" + parseInt(block[0],10) + "-" + last + "]";
    if (reuse && source && block.length >= 2 && block.join("\n").length > ref.length + 36) {
      out.push(ref);
      state.stats.foldedLines += block.length;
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
  for (const k of seen) put(state.lines, k, name, 4000);
  return out.join("\n");
}

export async function trackedCall(name, run, args, context) {
  const root = resolve(args.cwd ?? context.cwd);
  const state = ledger(root, context.contextId);
  const { stats } = state;
  if (name === "Inspect" && args.stats) return run(args, { ...context, stats });
  const increment = (field) => { field[name] = (field[name] ?? 0) + 1; };
  increment(stats.calls);
  if (name === "Sql") args = { cwd: root, max_output_chars: projectBudget(root).sql, ...args };
  if (name === "Run") args = { max_tokens: projectBudget(root).run, ...args };
  const lookup = name === "Search" || name === "Inspect" || name === "Run";
  const request = name === "Run" ? hash(JSON.stringify([name,args.kind,args.exit_code,args.max_tokens,hash(args.output)]))
    : lookup && hash(JSON.stringify([name, { ...args, reuse: undefined }]));
  if (name === "Search" && args.reuse && !args.snapshot && !args.queries) args = { ...args, snapshot: "off" };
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
  const result = await run(args, { ...context, onVerified });
  if (result.isError) return result;
  for (const key of verified) put(state.lines, key, "Edit", 4000);
  if (!lookup || result.content.length !== 1 || result.content[0].type !== "text") return result;
  const item = result.content[0];
  const signature = hash(item.text.replace(/^<(?:snapshot id|search_result if_modified_since)="[^"]+" \/>$/gm, ""));
  if (state.calls.get(request) === signature) increment(stats.repeats);
  put(state.calls, request, signature, 100);
  if (name !== "Run" && !args.queries && !args.project && !args.changed_files && !args.semantic && !args.summary) {
    item.text = compareLines(state, name, item.text, args.reuse && (!args.snapshot || args.snapshot === "off"));
  }
  return result;
}
