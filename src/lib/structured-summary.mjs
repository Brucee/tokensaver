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

// Diagnostic arrays are not samples. Extract only report fields, with the
// most severe items first, then let Run apply comparison and token limits.
function diagnosticRows(value) {
  // A file name can repeat thousands of times in a report.
  const clean = s => typeof s === "string" ? s.replace(/\s+/g, " ").replace(/Bearer\s+\S+/gi, "Bearer [redacted]").trim() : "";
  const label = s => {
    const text = clean(s);
    return text.length > 256 ? "…" + text.slice(-255) : text;
  };
  const number = n => Number.isSafeInteger(n) ? n : 0;
  const rows = [];
  if (Array.isArray(value?.testResults)) {
    for (const suite of value.testResults) {
      const file = label(suite?.name);
      const start = rows.length;
      for (const item of Array.isArray(suite?.assertionResults) ? suite.assertionResults : []) {
        if (item?.status !== "failed") continue;
        const messages = Array.isArray(item.failureMessages) ? item.failureMessages.map(clean).join(" ") : "";
        rows.push("FAIL " + file + " " + clean(item.fullName || item.title) + " " + messages);
      }
      if (rows.length === start && (suite?.status === "failed" || suite?.failureMessage))
        rows.push("FAIL " + file + " " + clean(suite.message || suite.failureMessage));
    }
    rows.push("Tests: " + number(value.numFailedTests ?? rows.length) + " failed, " + value.testResults.length + " suites");
  } else if (Array.isArray(value) && value.length && value.every(f => typeof f?.filePath === "string" && Array.isArray(f.messages))) {
    const warnings = [];
    for (const file of value) {
      const path = label(file.filePath);
      for (const m of file.messages) {
        const warning = m?.severity === 1 && !m.fatal;
        (warning ? warnings : rows).push((warning ? "Warning: " : "Error: ") +
          path + ":" + number(m?.line) + ":" + number(m?.column) + " " + clean(m?.ruleId) + " " + clean(m?.message));
      }
      if (!file.messages.length && file.errorCount > 0) rows.push("Error: " + path + " (" + number(file.errorCount) + ")");
    }
    const total = "ESLint: " + rows.length + " errors, " + warnings.length + " warnings";
    return rows.concat(warnings, total);
  } else if ((value?.auditReportVersion && value.vulnerabilities) ||
             (value?.metadata?.vulnerabilities && (value.vulnerabilities || value.advisories))) {
    const groups = new Map(["critical","high","moderate","low","info","unknown"].map(k => [k,[]]));
    for (const [key,v] of Object.entries(value.vulnerabilities ?? value.advisories)) {
      const severity = groups.has(v?.severity) ? v.severity : "unknown";
      const titles = Array.isArray(v?.via) ? v.via.map(a => clean(a?.title)).filter(Boolean) : [];
      const name = clean(v?.name || v?.module_name || key);
      groups.get(severity).push("Warning: " + severity + " " + name + " " + (clean(v?.title) || titles.join(", ")));
    }
    return [...groups.values()].flat().concat("npm audit: " + Object.keys(value.vulnerabilities ?? value.advisories).length + " findings");
  } else return null;
  return rows;
}

// HTTP headers can contain credentials. Retain the status code only.
export function apiPreview(output, explicit = false, includeDiagnostics = false) {
  const clean = output.trim();
  const status = /^HTTP\/[\d.]+\s+(\d{3})\b/i.exec(clean)?.[1];
  const body = status ? clean.split(/\r?\n\r?\n/).slice(1).join("\n\n").trim() : clean;
  if (!explicit && !status && !/^(?:\{|\[)/.test(body)) return null;
  let value;
  const header = status ? "HTTP " + status + " " : "";
  try { value = JSON.parse(body); } catch {
    return status || explicit ? header + "[Invalid API JSON. Body omitted.]" : null;
  }
  if (includeDiagnostics && !explicit && !status) {
    const rows = diagnosticRows(value);
    if (rows) return rows;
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
