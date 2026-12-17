// Content-addressed metadata. Only source coordinates and digest keys persist.
// A stale or corrupted bucket is a cache miss, never a reason to skip a file.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tokensaverHome } from "./config.mjs";

const maxBytes = 256 * 1024;
const hash = (s) => createHash("sha256").update(s).digest("hex");
function valid(rows) {
  return Array.isArray(rows) && rows.every((a) => Array.isArray(a) &&
    a.every((v) => Number.isSafeInteger(v) && v >= 0) && a[0] < a[1] && a[2] > 0 &&
    ((a.length === 4 && a[3] <= 1) ||
      (a.length === 8 && a[2] <= a[3] && a[3] <= a[4] && a[4] <= 4200000)));
}

export async function indexedSymbols(grammar, content, build) {
  const key = hash("sym1:" + grammar + "\0" + content);
  const dir = join(tokensaverHome(), "symbol-index");
  const file = join(dir, key.slice(0, 2) + ".json");
  let bucket = [];
  try {
    if (statSync(file).size <= maxBytes) {
      const loaded = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(loaded)) bucket = loaded.filter((x) => typeof x?.key === "string" && valid(x.rows));
      const hit = bucket.find((v) => v.key === key);
      if (hit && hash(JSON.stringify(hit.rows)) === hit.check) return hit.rows;
    }
  } catch {}
  const rows = await build();
  if (!valid(rows) || rows.length > 3000) return rows;
  const temp = file + "." + randomBytes(8).toString("hex");
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const first = { key, rows, check: hash(JSON.stringify(rows)) };
    const next = [first, ...bucket.filter((v) => v.key !== key).slice(0, 15)];
    let json = JSON.stringify(next);
    while (json.length > maxBytes && next.length > 1) {
      next.pop();
      json = JSON.stringify(next);
    }
    if (json.length <= maxBytes) {
      writeFileSync(temp, json, { flag: "wx", mode: 0o600 });
      renameSync(temp, file);
    }
  } catch {
    try { unlinkSync(temp); } catch {}
  }
  return rows;
}
