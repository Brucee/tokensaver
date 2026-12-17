// Render a bounded preview, never a document intended for round-trip editing.
function previewData(value, api = false) {
  let remaining = 100;
  const secret = /password|passwd|secret|token|cookie|session[_-]?id|bearer|api[_-]?key|authorization|private[_-]?key/i;
  function preview(v, depth) {
    remaining--;
    if (typeof v === "string") return (v.length <= 96 ? v : v.slice(0, 93) + "…").replace(/Bearer\s+\S+/gi, "Bearer [redacted]");
    if (typeof v === "bigint") return String(v);
    if (v == null || typeof v !== "object" || v instanceof Date) return v;
    const array = Array.isArray(v);
    const size = array ? v.length : Object.keys(v).length;
    if (depth >= (api ? 8 : 5) || remaining <= 0) return "… " + size + (array ? " items" : " keys");
    const out = array ? [] : Object.create(null);
    let used = 0;
    const keys = array ? v.keys() : Object.keys(v);
    if (api && !array) {
      const priority = new Set(["errors","error","message","code","status","total","count","pageInfo","meta","extensions","path"]);
      keys.sort((a,b) => Number(priority.has(b)) - Number(priority.has(a)));
    }
    for (const k of keys) {
      if (used >= (array ? 3 : 24) || remaining <= 0) break;
      const key = k.length > 96 ? k.slice(0, 90) + "…" + used : k;
      const count = typeof v[k] === "number" && /^(?:total_|input_|output_|completion_|prompt_)?tokens$/i.test(k);
      out[key] = !count && secret.test(k) ? "[redacted]" : preview(v[k], depth + 1);
      used++;
    }
    if (used < size) {
      if (array) out.push("… +" + (size - used) + " items");
      else out["…"] = "+" + (size - used) + " keys";
    }
    return out;
  }
  return preview(value, 0);
}

// HTTP headers can contain credentials. Retain the status code only.
export function apiPreview(output, explicit = false) {
  const clean = output.trim();
  const status = /^HTTP\/[\d.]+\s+(\d{3})\b/i.exec(clean)?.[1];
  const body = status ? clean.split(/\r?\n\r?\n/).slice(1).join("\n\n").trim() : clean;
  if (!explicit && !status && !/^(?:\{|\[)/.test(body)) return null;
  let value;
  const header = status ? "HTTP " + status + " " : "";
  try { value = JSON.parse(body); } catch {
    return status || explicit ? header + "[Invalid API JSON. Body omitted.]" : null;
  }
  const graph = value && typeof value === "object" && !Array.isArray(value) &&
    ("errors" in value || ("data" in value && "extensions" in value));
  const size = Array.isArray(value) ? " " + value.length + " items" : "";
  const errors = Array.isArray(value?.errors) ? " " + value.errors.length + " errors" : "";
  return header + (graph ? "[GraphQL/API" : "[API") + size + errors + "]\n" + JSON.stringify(previewData(value, true));
}

export async function structuredSummary(ext, text) {
  if (ext === ".css" || ext === ".svg") {
    const { assetSummary } = await import("./asset-summary.mjs");
    return assetSummary(ext, text);
  }
  if ([".html", ".htm", ".xhtml"].includes(ext) && /<(?:!doctype|html|form|input|a|button|select|nav|main|h[1-6]|section|article)\b/i.test(text)) {
    const { domSummary } = await import("./dom-summary.mjs");
    return domSummary(text);
  }
  if (![".json", ".jsonl", ".ndjson", ".yaml", ".yml", ".toml"].includes(ext)) return null;
  try {
    let value;
    if (ext === ".json") value = JSON.parse(text.replace(/^\uFEFF/, ""));
    else if (ext === ".yaml" || ext === ".yml") {
      const { parse } = await import("yaml");
      value = parse(text, { maxAliasCount: 20, logLevel: "silent" });
    } else if (ext === ".toml") {
      const { parse } = await import("smol-toml");
      value = parse(text);
    } else {
      const lines = text.split(/\r?\n/).filter((line) => line.trim());
      value = { records: lines.length, sample: lines.slice(0, 3).map((line) => JSON.parse(line)) };
    }
    return "[structure preview]\n" + JSON.stringify(previewData(value));
  } catch {
    // Invalid or unsupported syntax goes through the existing head preview.
    return null;
  }
}
