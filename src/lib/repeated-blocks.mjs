// Refer only to earlier, fully displayed source lines. Coordinates always
// refer to the uncompressed original and matches are byte-for-byte identical.
export function blockFolder() {
  const anchors = new Map(), width = 4;
  return (path, text) => {
    const rows = text.split(/\r?\n/).map((line) => /^(\d+):(.*)$/.exec(line));
    if (rows.length < width || rows.some((r) => !r || r[2].includes("[⋯"))) return text;
    const keys = rows.map((r) => r[2]);
    const output = [], retained = [];
    let changed = false;
    for (let i = 0; i < rows.length;) {
      const key = keys.slice(i, i + width).join("\n");
      const prev = anchors.get(key);
      let count = 0, chars = 0;
      if (prev) {
        while (i + count < keys.length && prev.offset + count < prev.end &&
          keys[i + count] === prev.keys[prev.offset + count] &&
          Number(rows[i + count][1]) === Number(rows[i][1]) + count) {
          chars += keys[i + count].length;
          count++;
        }
      }
      const note = prev && "[" + rows[i][1] + "-" + rows[i + count - 1]?.[1] + " identical to " +
        JSON.stringify(prev.path + "#" + prev.line + "-" + (prev.line + count - 1)) + "]";
      if (count >= width && chars > note.length + 60) {
        output.push(note);
        changed = true;
        i += count;
      } else {
        output.push(rows[i][0]);
        retained.push(i++);
      }
    }
    // Never let a reference point at another folded block.
    let end = 0;
    for (let j = retained.length - 1; j >= 0 && anchors.size < 12000; j--) {
      const i = retained[j];
      if (retained[j + 1] !== i + 1 || Number(rows[i + 1]?.[1]) !== Number(rows[i][1]) + 1) end = i + 1;
      if (end - i < width) continue;
      const key = keys.slice(i, i + width).join("\n");
      if (!anchors.has(key)) anchors.set(key, { keys, path, line: Number(rows[i][1]), offset: i, end });
    }
    return changed ? output.join("\n") : text;
  };
}
