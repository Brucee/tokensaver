import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sweepCache } from "./local-cache.mjs";
import { getHost } from "../host/index.mjs";
import { tokensaverHome, writeJsonAtomic } from "./config.mjs";

const hash = text => createHash("sha256").update(text).digest("base64url");

// Persist only fingerprints. A named suite is explicit consent to compare
// independent runs. Missing diagnostics don't prove that a test passed.
export function testDelta({ cwd, compare, scope, important, regular, show }) {
  const name = hash(JSON.stringify([getHost().name, resolve(cwd ?? process.cwd()), scope, compare]));
  const dir = join(tokensaverHome(), "test-deltas");
  sweepCache(dir, 86400000);
  const file = join(dir, name + ".json");
  if (important.length + regular.length > 4096) return;
  const fingerprint = item => hash(JSON.stringify([item.identity, item.n]));
  const errors = important.map(fingerprint);
  const details = regular.map(fingerprint);
  const current = { time: Date.now(), errors, details };
  const save = () => {
    try { writeJsonAtomic(file, current); }
    catch { /* A read-only cache must never break the log filter. */ }
  };
  try {
    const prior = JSON.parse(readFileSync(file, "utf8"));
    if (!(prior.time <= current.time && current.time - prior.time < 86400000) ||
        !Array.isArray(prior.errors) || !Array.isArray(prior.details)) return { save };
    const previous = new Set(prior.errors);
    const added = important.filter((_, i) => !previous.has(errors[i]));
    const retained = important.length - added.length;
    const missing = previous.size - retained;
    const changed = details.length !== prior.details.length || details.some((id,i) => id !== prior.details[i]);
    return {
      save,
      summary: "Diagnostics: " + added.length + " new/changed, " + retained + " still present, " + missing + " no longer reported",
      errors: added.map(show),
      // Keep the entire supporting context when it or an error changes.
      details: changed || added.length ? regular.map(show) : [],
    };
  } catch { return { save }; }
}
