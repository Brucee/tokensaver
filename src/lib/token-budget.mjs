// Load the BPE only when the byte length cannot prove a response fits.
const options = { disallowedSpecial: new Set() };
export async function budgetText(text, maxTokens) {
  if (Buffer.byteLength(text) <= maxTokens) return text;
  const { encode, decode } = await import("gpt-tokenizer/encoding/o200k_base");
  const ids = encode(text, options);
  if (ids.length <= maxTokens) return text;
  const note = "\n[Token limit reached. Narrow the request.]";
  // A partial edit script must never be treated as an applicable delta.
  if (/^<cwd [^\n]*\n<changes since="/.test(text)) return "[Delta over token limit. Request a narrower read.]";
  let n = Math.max(0, maxTokens - encode(note, options).length - 1);
  while (n > 0) {
    let prefix = decode(ids.slice(0, n)).replace(/\uFFFD+$/, "");
    const last = prefix.lastIndexOf("\n");
    if (last > prefix.length / 2) prefix = prefix.slice(0, last);
    const out = prefix + note;
    if (encode(out, options).length <= maxTokens) return out;
    n -= 8;
  }
  return note.trim();
}
