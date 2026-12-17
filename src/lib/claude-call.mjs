import { readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { tokensaverHome, writeJsonAtomic } from "./config.mjs";
import { sweepCache } from "./local-cache.mjs";

// A stdio server can survive /clear. Correlate only the exact PreToolUse
// event, never the latest session in a directory or a guess from argv.
const ttl = 15 * 60_000;
const directory = () => join(tokensaverHome(), "claude-calls");
const valid = id => typeof id === "string" && id.length > 0 && id.length <= 256;
function pathFor(id) {
  return join(directory(), process.getBuiltinModule("node:crypto").createHash("sha256").update(id).digest("base64url") + ".json");
}

export function rememberClaudeCall(id, session) {
  if (!valid(id) || !valid(session)) return;
  try {
    writeJsonAtomic(pathFor(id), {session, time:Date.now()});
  } catch { /* Let the server fall back to its environment. */ }
}

export function consumeClaudeCall(id) {
  if (!valid(id)) return;
  try {
    const path = pathFor(id);
    const raw = readFileSync(path, "utf8");
    unlinkSync(path);
    const {session, time} = JSON.parse(raw);
    const age = Date.now() - time;
    if (valid(session) && age >= 0 && age < ttl) return session;
  } catch { /* No matching hook. */ }
}

export function sweepClaudeCalls() {
  sweepCache(directory(), ttl, Infinity);
}
