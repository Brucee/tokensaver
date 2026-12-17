// Lightweight state shared by SessionStart and compaction hooks. The recall
// engine is needed only for a post-compaction digest.
import fs from "node:fs";
import path from "node:path";
import { sweepCache } from "./local-cache.mjs";
import { tokensaverHome } from "./config.mjs";

export const MARKER_TTL_MS = 900_000; // 15min — ignore a stale compact restart

// ---------- marker ----------

function markerDir() {
  return path.join(tokensaverHome(), "post-compaction-digest");
}

function markerPath(sessionId) {
  if (typeof sessionId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(sessionId)) {
    throw new Error("Invalid compaction session id");
  }
  return path.join(markerDir(), `${sessionId}.json`);
}

// SessionStart(compact) can arrive without PreCompact, or more than once.
// Claim the actual transcript boundary before returning a recovery message.
export function claimBoundary(sessionId, host, boundary) {
  markerPath(sessionId); // validate before using the ID in recall instructions
  const dir = path.join(tokensaverHome(), "delivered-digests");
  const key = process.getBuiltinModule("node:crypto").createHash("sha256")
    .update(JSON.stringify([sessionId, host, boundary])).digest("base64url");
  fs.mkdirSync(dir, {recursive:true});
  sweepCache(dir, 30 * 86400000);
  try {
    fs.writeFileSync(path.join(dir, key + ".json"), "{}", { flag:"wx" });
    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
}

export function markPendingCompaction(sessionId) {
  fs.mkdirSync(markerDir(), { recursive: true });
  fs.writeFileSync(markerPath(sessionId), JSON.stringify({ pendingSinceMs: Date.now() }), "utf8");
}

export function clearPendingCompaction(sessionId) {
  try {
    fs.unlinkSync(markerPath(sessionId));
  } catch {}
}

// Markers of sessions that ended before SessionStart(compact) are
// never consumed by their own session; SessionStart sweeps the expired ones.
export function sweepStaleCompactionMarkers(now = Date.now()) {
  let names;
  try {
    names = fs.readdirSync(markerDir());
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(markerDir(), name);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (typeof parsed?.pendingSinceMs === "number" && now - parsed.pendingSinceMs <= MARKER_TTL_MS) continue;
    } catch {}
    try {
      fs.unlinkSync(file);
    } catch {}
  }
}

export function readPendingCompaction(sessionId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath(sessionId), "utf8"));
    return typeof parsed?.pendingSinceMs === "number" ? parsed : null;
  } catch {
    return null;
  }
}
