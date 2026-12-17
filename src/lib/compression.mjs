// Output compression is independent of transcript-based round-trip estimates.
// Persist counters only. A shared MCP server may have no host session ID.
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { acquireGuard } from "./local-cache.mjs";
import { getHost } from "../host/index.mjs";
import { tokensaverHome, writeJsonAtomic } from "./config.mjs";

export function hostSessionId(explicit) {
  const id = explicit ?? (getHost().name === "codex" ? process.env.CODEX_THREAD_ID : process.env.CLAUDE_CODE_SESSION_ID);
  return typeof id === "string" && id.length > 0 && id.length <= 256 ? id : undefined;
}

const directory = () => join(tokensaverHome(), "compression", getHost().name);
const key = id => id ? process.getBuiltinModule("node:crypto").createHash("sha256").update(id).digest("hex") : "unassigned";
const counts = () => ({ operations: 0, output: 0, compared: 0, before: 0, after: 0, limited: 0, skipped: 0, repeated: 0 });
let writer;
const tools = new Set(["Search", "Inspect", "Run", "Edit", "Sql", "CLI"]);
function merge(dst, src) {
  for (const field of Object.keys(counts())) {
    const n = src?.[field];
    if (Number.isSafeInteger(n) && n >= 0) dst[field] += n;
  }
}
function read(path) {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    const out = {};
    for (const tool of tools) if (data?.[tool]) {
      merge(out[tool] = counts(), data[tool]);
    }
    return out;
  } catch (e) {
    if (e.code === "ENOENT") return {};
    throw e;
  }
}

export function addMeasurement(counter = counts(), last) {
  counter.operations++;
  counter.output += last.output ?? 0;
  if (last.repeated) counter.repeated++;
  if (last.limited) counter.limited++;
  else if (last.skipped) counter.skipped++;
  else if (last.before != null && last.output != null) {
    counter.compared++;
    counter.before += last.before;
    counter.after += last.output;
  }
  return summarize(counter);
}

export function recordMeasurement(last, sessionId) {
  if (!tools.has(last.tool)) return;
  let release;
  try {
    const folder = join(directory(), key(sessionId));
    mkdirSync(folder, {recursive:true});
    // Contending processes use independent shards instead of overwriting
    // each other's totals or delaying a tool call on a stale lock.
    let path = join(folder, "totals.json");
    const guard = join(folder, "writing");
    release = acquireGuard(guard);
    if (!release) {
      writer ??= process.getBuiltinModule("node:crypto").randomUUID();
      path = join(folder, writer + ".json");
    }
    const data = read(path);
    data[last.tool] = addMeasurement(data[last.tool], last);
    writeJsonAtomic(path, data);
  } catch { /* Optional local statistics must never block a tool. */ }
  finally { release?.(); }
}

function entries(path) {
  try { return readdirSync(path); } catch { return []; }
}
function summarize(total) {
  const reduced = Math.max(0, total.before - total.after);
  return { ...total, reduced, percent: total.before ? Math.round(100 * reduced / total.before) : 0 };
}

// An empty list means no known session. Only an omitted list requests lifetime.
export function compressionStats(sessionIds) {
  const root = directory(), byTool = {}, total = counts();
  // Avoid loading crypto and hashing every agent ID before the first measurement.
  if (sessionIds !== undefined && !existsSync(root)) return { ...summarize(total), byTool };
  const folders = sessionIds === undefined ? entries(root).filter(id => /^(?:[a-f0-9]{64}|unassigned)$/.test(id))
    : new Set(sessionIds.filter(Boolean).map(key));
  for (const folder of folders) {
    const dir = join(root, folder);
    for (const file of entries(dir)) {
      if (!/^(?:totals|[a-f0-9-]{36})\.json$/.test(file)) continue;
      try {
        for (const [tool, count] of Object.entries(read(join(dir,file)))) {
          merge(byTool[tool] ??= counts(), count);
          merge(total, count);
        }
      } catch { /* Ignore damaged shards. */ }
    }
  }
  for (const tool of Object.keys(byTool)) byTool[tool] = summarize(byTool[tool]);
  return { ...summarize(total), byTool };
}
