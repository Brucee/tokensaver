// Line/byte utilities: newline-preserving split, inline truncation markers,
// and markdown fence selection for emitted file content.

const OMIT = "⋯";

export function splitKeepNewline(text) {
  if (text && !text.endsWith("\n")) text += "\n";
  const out = [];
  let i = 0;
  const re = /\r?\n/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    out.push(text.slice(i, m.index) + m[0]);
    i = m.index + m[0].length;
  }
  if (i < text.length) out.push(text.slice(i));
  return out;
}

// Truncate a line to `max` chars; the omitted middle is marked inline as
// "[⋯<firstCol>-<lastCol>]" so callers know exactly which columns were cut.
export function truncateLine(line, max) {
  if (max === 0 || line.length <= max) return line;
  const head = Math.floor(max / 2);
  const tail = max - head;
  const cutStart = head + 1;
  const cutEnd = line.length - tail;
  return line.slice(0, head) + `[${OMIT}${cutStart}-${cutEnd}]` + line.slice(line.length - tail);
}

// On a long matching line, keep windows around hits instead of its two ends.
// Bare ellipses are display hints, not Edit wildcards spanning other lines.
export function matchWindows(line, max, spans) {
  if (!max || line.length <= max) return line;
  const windows = [];
  let left = max;
  for (const { start, end } of spans) {
    if (left <= 0) break;
    const last = windows.at(-1);
    const from = Math.max(last?.end ?? 0, start);
    const to = Math.min(line.length, Math.max(start + 1, end));
    if (to <= from) continue;
    const stop = Math.min(to, from + left);
    left -= stop - from;
    if (last && last.end === from) last.end = stop;
    else windows.push({ start: from, end: stop });
  }
  if (!windows.length) return truncateLine(line, max);
  const pad = Math.floor(left / (2 * windows.length));
  let cursor = 0, out = "";
  for (const w of windows) {
    let start = Math.max(cursor, w.start - pad);
    let end = Math.min(line.length, w.end + pad);
    // Expand a boundary landing inside a UTF-16 surrogate pair.
    if (start > 0 && /[\uDC00-\uDFFF]/.test(line[start])) start--;
    if (end < line.length && /[\uDC00-\uDFFF]/.test(line[end])) end++;
    if (start > cursor) out += "…";
    out += line.slice(start, end);
    cursor = end;
  }
  return out + (cursor < line.length ? "…" : "");
}

// Pick a markdown fence that cannot collide with the content.
export function pickFence(content) {
  if (content.includes("````")) return "`````";
  if (content.includes("```")) return "````";
  return "```";
}

export function fenceBlock(content, lang = "") {
  const fence = pickFence(content);
  const trailingNl = content.startsWith("`") && !content.endsWith("\n") ? "\n" : "";
  return `${fence}${lang}\n${content}${trailingNl}${fence}`;
}
