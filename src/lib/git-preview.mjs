import { budgetText, shareBudget, tokenCount } from "./token-budget.mjs";

// A pair of adjacent, very long replacement lines often differs by one value.
// Keep the full changed span and enough stable text to locate it on each side.
function changedPair(a, b) {
  let left = 0, right = 0;
  const length = Math.min(a.length,b.length);
  while (left < length && a[left] === b[left]) left++;
  while (right < length - left && a.at(-1 - right) === b.at(-1 - right)) right++;
  let start = left > 100 ? left - 32 : 0;
  let trim = right > 100 ? right - 32 : 0;
  if (start && /[\uDC00-\uDFFF]/.test(a[start])) start--;
  if (trim && /[\uDC00-\uDFFF]/.test(a.at(-trim))) trim--;
  const view = s => (start ? "…" : "") + s.slice(start,s.length - trim) + (trim ? "…" : "");
  return ["-" + view(a), "+" + view(b)];
}

function diffPreview(lines) {
  const out = ["[diff preview, context omitted]"];
  let hunk = false, binary = false, header = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^diff --/.test(line)) { hunk = false; binary = false; header = true; }
    if (line === "GIT binary patch") { binary = true; out.push("[binary patch omitted]"); continue; }
    if (binary && !/^(?:error:|fatal:|warning:)/i.test(line)) continue;
    if (/^@@/.test(line)) hunk = true;
    if (!line || line.startsWith(" ") || /^index [0-9a-f]+\.\./.test(line)) continue;
    if (!hunk && /^(?:--- a\/|\+\+\+ b\/)/.test(line) && header) continue;
    const next = lines[i+1];
    if (hunk && line.startsWith("-") && next?.startsWith("+") &&
        Math.min(line.length, next.length) > 160 && !lines[i-1]?.startsWith("-") && !lines[i+2]?.startsWith("+")) {
      out.push(...changedPair(line.slice(1),next.slice(1)));
      i++;
    } else if (hunk && /^[+-]/.test(line) && line === next) {
      let count = 1;
      while (lines[i+count] === line) count++;
      if (count > 3 || line.length > 50) out.push(line + " [×" + count + "]");
      else for (let j = 0; j < count; j++) out.push(line);
      i += count - 1;
    } else out.push(line);
  }
  return out;
}

// Reserve space for later files when one large hunk consumes the limit.
export async function balanceDiff(rows, max) {
  const text = rows.join("\n");
  if (Buffer.byteLength(text) <= max) return text;
  const sections = text.split(/\n(?=diff --git )/);
  if (sections.length < 3 || sections.length * 40 > max || await tokenCount(text) <= max) return text;
  const sizes = await Promise.all(sections.map(tokenCount));
  const shares = shareBudget(sizes, max - 2 * sections.length);
  return (await Promise.all(sections.map((s,i) => budgetText(s, shares[i])))).join("\n");
}

// Input is captured text only. Never invoke git or interpret repository config.
export function gitPreview(lines, kind) {
  const first = lines.find((line) => line.trim()) ?? "";
  if (kind === "auto") {
    if (lines.some((line) => line.startsWith("diff --git "))) kind = "git-diff";
    else if (/^commit [a-f0-9]{40,64}\b/.test(first)) kind = "git-log";
    else if (/^(On branch |HEAD detached|## )/.test(first)) kind = "git-status";
    else return null;
  }
  if (kind === "git-diff") return diffPreview(lines);
  if (kind === "git-log") {
    const out = ["[commit subjects]"];
    let commit, subject = false;
    for (const line of lines) {
      const match = /^commit ([a-f0-9]{40,64})\b(.*)/.exec(line);
      if (match) {
        commit = match[1].slice(0, 12) + match[2];
        subject = false;
        out.push(commit);
      } else if (commit && !subject && /^    \S/.test(line)) {
        out[out.length - 1] += " " + line.trim();
        subject = true;
      } else if ((!commit || /^(?:error:|fatal:|warning:)/i.test(line)) && line.trim()) out.push(line);
    }
    return out;
  }
  if (kind !== "git-status") return null;
  const out = ["[status]"];
  const codes = { "modified": "M", "new file": "A", "deleted": "D", "renamed": "R", "both modified": "UU" };
  let section = "";
  for (const line of lines) {
    if (!line.trim() || /^\s+\(use "git /.test(line)) continue;
    if (line === "Changes to be committed:") { section = "staged"; continue; }
    if (line === "Changes not staged for commit:") { section = "unstaged"; continue; }
    if (line === "Untracked files:") { section = "untracked"; continue; }
    if (line === "Unmerged paths:") { section = "unmerged"; continue; }
    const match = /^\s+(modified|new file|deleted|renamed|both modified):\s+(.+)$/.exec(line);
    if (match) out.push((section === "unstaged" ? " " : "") + codes[match[1]] + (section === "staged" ? "  " : " ") + match[2]);
    else if (section === "untracked" && /^\s+/.test(line)) out.push("?? " + line.trimStart());
    else out.push(line);
  }
  return out;
}
