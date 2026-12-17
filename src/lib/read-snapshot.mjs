// A snapshot is an explicit reference to a complete read still in the caller's
// context. Keep only hashes, scoped to this MCP process. Never infer that a
// client still has earlier output from its path or timestamp alone.
import { createHash, randomBytes } from "node:crypto";
import { diffArrays } from "diff";

const history = new Map();
const ttl = 15 * 60_000;
const maxEntries = 32;
const maxLines = 4096;
const hash = (value) => createHash("sha256").update(value).digest("base64url");

function delta(path, lines, next, prev) {
  const script = diffArrays(prev, next, { maxEditLength: 512, timeout: 60 });
  // Stop pathological comparisons. The caller uses the full view instead.
  if (!script) return false;
  const patches = [];
  let row = 1, cursor = 0, pending;
  for (const part of script) {
    if (!part.added && !part.removed) {
      pending = undefined;
      row += part.count;
      cursor += part.count;
      continue;
    }
    if (!pending) {
      pending = { row, remove: 0, insert: [] };
      patches.push(pending);
    }
    if (part.removed) {
      pending.remove += part.count;
      row += part.count;
    } else {
      pending.insert.push(...lines.slice(cursor, cursor + part.count));
      cursor += part.count;
    }
  }
  // Descending coordinates allow edits to be applied in the order shown.
  return patches.reverse().map((p) => [
    `<delta path="${path}" row="${p.row}" remove="${p.remove}" insert="${p.insert.length}">`,
    ...p.insert, "</delta>",
  ].join("\n")).join("\n");
}

export function snapshotRead({ token, scope, files, full, header, footer, numbered = true }) {
  if (token === "off" || (!token && full.length < 4096)) return full;
  const now = Date.now();
  for (const [id, entry] of history) if (now - entry.time >= ttl) history.delete(id);
  const views = files.map((f) => f.content === "" ? [] : f.content.split("\n"));
  if (views.reduce((n, lines) => n + lines.length, 0) > maxLines || files.length > 128) return full;
  const key = hash(JSON.stringify([scope, files.map((f) => f.path)]));
  // "auto" is a caller assertion that the latest complete view for this
  // request is still in context. Never use a baseline just because a path matches.
  if (token === "auto") token = [...history].reverse().find(([, v]) => v.key === key)?.[0];
  // Reuse is limited to complete, context-scoped views.
  const previous = history.get(token);
  // Match a shifted suffix after insertions in contiguous reads. For
  // disjoint ranges retain the source numbers to detect changes across gaps.
  const hashes = views.map((lines) => {
    const start = parseInt(lines[0], 10);
    if (!numbered || !lines.every((line, i) => line.startsWith((start + i) + ":"))) return lines.map(hash);
    return lines.map((line) => hash(start + "|" + line.slice(line.indexOf(":") + 1)));
  });
  let output = full;
  if (previous?.key === key) {
    const parts = views.map((lines, i) => delta(files[i].path, lines, hashes[i], previous.hashes[i]));
    if (parts.includes(false)) return full;
    const changes = parts.filter(Boolean);
    const shorter = [header, `<changes since="${token}" unchanged="${files.length - changes.length}">`,
      ...changes, "</changes>", footer].join("\n");
    if (shorter.length < full.length || !changes.length) output = shorter;
    if (!changes.length) {
      previous.time = now;
      history.delete(token);
      history.set(token, previous);
      return output + `\n<snapshot id="${token}" />`;
    }
  }
  const id = randomBytes(12).toString("base64url");
  if (history.size >= maxEntries) history.delete(history.keys().next().value);
  history.set(id, { key, hashes, time: now });
  return output + `\n<snapshot id="${id}" />`;
}

export function forgetSnapshot(text) {
  const id = text.match(/\n<snapshot id="([\w-]+)" \/>$/)?.[1];
  if (id) history.delete(id);
}
