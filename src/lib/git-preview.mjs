// Input is captured text only. Never invoke git or interpret repository config.
export function gitPreview(lines, kind) {
  const first = lines.find((line) => line.trim()) ?? "";
  if (kind === "auto") {
    if (lines.some((line) => line.startsWith("diff --git "))) kind = "git-diff";
    else if (/^commit [a-f0-9]{40,64}\b/.test(first)) kind = "git-log";
    else if (/^(On branch |HEAD detached|## )/.test(first)) kind = "git-status";
    else return null;
  }
  if (kind === "git-diff") {
    return ["[diff preview, context omitted]", ...lines.filter((line) =>
      line && !/^(?:index [0-9a-f]+\.\.|--- a\/|\+\+\+ b\/| )/.test(line))];
  }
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
