import { lstatSync, mkdirSync, readdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";

// A contender can remove only the expired owner it actually observed.
// A replacement has a different owner directory, so rmdir(path) cannot evict it.
function reclaimGuard(path) {
  if (!lstatSync(path).isDirectory()) return false;
  const entries = readdirSync(path);
  if (entries.some(name => !/^owner-[0-9a-f-]{36}$/.test(name))) return false;
  const owners = entries.map(name => join(path, name));
  const recent = item => Date.now() - lstatSync(item).mtimeMs < 60_000;
  if (owners.length ? owners.some(recent) : recent(path)) return false;
  for (const owner of owners) rmdirSync(owner);
  rmdirSync(path); // also handles empty locks from earlier versions
  mkdirSync(path);
  return true;
}

// The release callback belongs to one acquisition, even after a timeout.
export function acquireGuard(path) {
  try {
    mkdirSync(path);
  } catch (error) {
    if (error.code !== "EEXIST") return;
    try { if (!reclaimGuard(path)) return; } catch { return; }
  }
  const token = "owner-" + process.getBuiltinModule("node:crypto").randomUUID();
  const owner = join(path, token);
  const release = () => {
    try {
      rmdirSync(owner);
      rmdirSync(path);
    } catch { /* Already reclaimed or another contender is present. */ }
  };
  try {
    mkdirSync(owner);
    // A delayed rmdir of an empty legacy lock may race our first mkdir.
    // Enter only when our token is the sole occupant of the directory.
    const entries = readdirSync(path);
    if (entries.length === 1 && entries[0] === token) return release;
  } catch { /* Optional guard. */ }
  release();
}

const lastSweep = new Map();
// Only derived caches with SHA-256 base64url filenames. Leave unrelated files alone.
export function sweepCache(dir, ttl, maxFiles = 256) {
  const now = Date.now();
  if (now - (lastSweep.get(dir) ?? 0) < 60_000) return;
  lastSweep.set(dir, now);
  try {
    const files = [];
    for (const name of readdirSync(dir)) {
      if (!/^[\w-]{43}\.json$/.test(name)) continue;
      const path = join(dir, name);
      try { files.push({path, time:statSync(path).mtimeMs}); } catch {}
    }
    files.sort((a,b) => b.time - a.time);
    for (const [i, file] of files.entries()) {
      if (i < maxFiles && now - file.time < ttl) continue;
      try { unlinkSync(file.path); } catch {}
    }
  } catch { /* Missing or read-only cache. */ }
}
