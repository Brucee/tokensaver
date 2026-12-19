// Approximate the I/O cost of a full plugin scan. No Codex permissions or state are read.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

function scan(dir) {
  const hash = createHash("sha256");
  let files = 0, bytes = 0;
  function walk(path) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) {
        if (!/^(?:__pycache__|\.venv)$|\.(?:pyc|egg-info)$/.test(name)) walk(join(path, name));
      }
    } else if (stat.isFile()) {
      hash.update(readFileSync(path));
      files++;
      bytes += stat.size;
    } else throw Error("Unexpected entry " + path);
  }
  walk(dir);
  hash.digest();
  return { files, bytes };
}

for (const path of process.argv.slice(2)) {
  const dir = resolve(path);
  const stats = scan(dir);
  const runs = Array.from({ length: 5 }, () => {
    const start = performance.now();
    scan(dir);
    return Math.round((performance.now() - start) * 10) / 10;
  });
  console.log({ dir, ...stats, medianMs: runs.sort((a, b) => a - b)[2], runs });
}
