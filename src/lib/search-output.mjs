// Presentation only. Keep full numbered text in the reuse ledger. Never use
// a missing, clipped or summarized query as the source of a batch reference.
function eligible(args) {
  return args.compact !== false && !args.summary && !args.semantic && !args.smart_context &&
    !args.deduplicate && !args.list_importers && (!args.snapshot || args.snapshot === "off") &&
    (!args.output_mode || args.output_mode === "file_paths_with_content");
}

const snapshotTag = /\n<snapshot id="[\w-]+" \/>$/;
const fileHeader = /^<file path="([^"]+)"(?: total-matches="\d+")?>$/;

export function sparseLines(text, args) {
  if (!args.sparse_lines || !eligible(args) || args.symbol || args.content_regex || args.page_lines ||
      args.file_glob_patterns?.some(path => /#\d+(?:-\d+)?$/.test(path))) return text;
  const rows = text.split("\n");
  let changed = false;
  for (let i=0; i<rows.length; i++) {
    if (!fileHeader.test(rows[i])) continue;
    let end = i+1;
    while (end < rows.length && /^\d+:/.test(rows[end])) end++;
    if (end-i-1 < 40) continue;
    rows[i] = rows[i].slice(0,-1) + ' line-step="10">';
    changed = true;
    let last = -1;
    for (let j=i+1; j<end; j++) {
      const row = rows[j], n = parseInt(row,10);
      const content = row.slice(row.indexOf(":")+1);
      // Keep ambiguous source text visibly distinct from control records.
      if (n === last+1 && (n-1)%10 !== 0 && !/^(?:\d+:|<|\[)/.test(content)) rows[j] = content;
      last = n;
    }
    i = end-1;
  }
  return changed ? rows.join("\n").replace(snapshotTag,"") : text;
}

function foldQuery(body, seen, index) {
  const rows = body.split("\n"), out = [];
  let file, folded = 0;
  for (let i=0; i<rows.length; i++) {
    const row = rows[i];
    const head = fileHeader.exec(row);
    if (head) {
      file = seen.get(head[1]);
      if (!file) seen.set(head[1], file = new Map());
    } else if (row === "</file>") file = undefined;
    if (!file || !/^\d+:/.test(row)) { out.push(row); continue; }
    const source = file.get(row);
    if (source == null) file.set(row,index);
    if (source == null || source === index) { out.push(row); continue; }
    const start = parseInt(row,10);
    let end = i+1;
    while (end < rows.length && file.get(rows[end]) === source &&
        parseInt(rows[end],10) === start + end-i) end++;
    const ref = "[see query " + source + " #" + start + "-" + (start + end-i-1) + "]";
    const block = rows.slice(i,end);
    if (block.length >= 2 && block.join("\n").length > ref.length + 36) {
      out.push(ref);
      folded += block.length;
    } else out.push(...block);
    i = end-1;
  }
  return { text: folded ? out.join("\n").replace(snapshotTag,"") : body, folded };
}

export function formatBatch(parts) {
  const seen = new Map();
  for (const [i,p] of parts.entries()) {
    p.visible = p.body;
    p.folded = 0;
    if (p.error || p.clipped || !eligible(p.options)) continue;
    if (parts.length > 1) {
      const view = foldQuery(p.body, seen, i+1);
      p.visible = view.text;
      p.folded = view.folded;
    }
    p.visible = sparseLines(p.visible, p.options);
  }
}
