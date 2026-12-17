import { indexedSymbols } from "./symbol-index.mjs";
import { withSyntaxTree, declarationRows } from "./skeleton.mjs";
import { extname } from "node:path";

// Index identifier positions only. Resolve names against the current source
// at query time so comments, string literals and old file contents stay out.
const identifier = /^(?:(?:field|property|type|simple|namespace)_)?identifier$|^name$/;
export async function relations(path, text) {
  const declarations = await declarationRows(path, text);
  if (!declarations) return null;
  const rows = await indexedSymbols("refs:" + extname(path), text, () => withSyntaxTree(path, text, (root) => {
    const stack = [root], hits = [];
    const defs = new Set(declarations.map(([a]) => a));
    while (stack.length) {
      const node = stack.pop();
      if (identifier.test(node.type)) {
        const a = node.startIndex, b = node.endIndex;
        if (!defs.has(a)) {
          const call = /^\s*(?:\?\.\s*)?\(/.test(text.slice(b, b + 64));
          hits.push([a, b, node.startPosition.row + 1, Number(call)]);
        }
        continue;
      }
      const children = node.namedChildren;
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
    return hits;
  }));
  return rows ? { declarations, rows } : null;
}
