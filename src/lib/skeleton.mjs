// AST skeleton view: keep every line except the interior of declaration
// bodies — signatures, imports, comments and top-level code stay, bodies
// collapse to a `⋮ N lines` marker. Enough for "what does this file expose"
// without a full read.
//
// Language-agnostic by design: grammars name body nodes differently
// (block / class_body / statement_block / compound_statement / …) but the
// rule is uniform — a multi-line body node drops its interior lines.
import { getParser, getLanguage, EXT_LANGUAGE } from "./syntax.mjs";
import { indexedSymbols } from "./symbol-index.mjs";

// Extension → grammar, extending the syntax-check map with the JS family
// (syntax checks keep `node --check`, skeletons use the javascript grammar).
const SKELETON_LANGUAGE = {
  ...EXT_LANGUAGE,
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
};

// Field lists (struct fields, enum variants) are NOT body types — they're
// the signature, not the body.
const BODY_TYPES = new Set([
  "block", "class_body", "statement_block", "compound_statement",
  "declaration_list", "initializer_list", "literal_value", "object",
]);

// Bodies owned by these nodes hold declarations (methods, nested types) and
// recurse so their signatures stay visible. Every other body — function,
// method, callback, top-level if/for, object literal — folds whole, even
// when it nests further blocks: folding only leaf bodies kept React
// components and script-style modules at ~85% of their size.
const CONTAINER_PARENT_RE = /class|interface|impl_item|trait|namespace|module|mod_item/;

const MIN_ELIDED_LINES = 2; // a marker shorter than the body isn't a saving

// A body node drops either all its lines (it starts on a fresh line —
// python `block` after `def f():`) or its interior (it shares its first
// line with the parent signature — `{` after `class A`). The closing line
// is kept only when it's pure closers — python blocks end on a real
// statement, which belongs to the elided interior.
function bodyRanges(root, lines) {
  const ranges = [];
  const visit = (node) => {
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (!BODY_TYPES.has(child.type) || CONTAINER_PARENT_RE.test(node.type)) {
        visit(child);
        continue;
      }
      const { row: s, column: c } = child.startPosition;
      const { row: e } = child.endPosition;
      if (e <= s) continue;
      const freshLine = (lines[s] ?? "").slice(0, c).trim() === "";
      const dropStart = freshLine ? s : s + 1;
      const endIsCloser = /^[}\)\];,]*$/.test((lines[e] ?? "").trim());
      const dropEnd = endIsCloser ? e - 1 : e;
      if (dropEnd - dropStart + 1 >= MIN_ELIDED_LINES) ranges.push([dropStart, dropEnd]);
    }
  };
  visit(root);
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [s, e] of ranges) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  return merged;
}

const extOf = (absPath) => absPath.slice(absPath.lastIndexOf(".")).toLowerCase();

export function canSkeletonize(absPath) {
  return SKELETON_LANGUAGE[extOf(absPath)] != null;
}

// The parser is shared. Keep tree access synchronous and free WASM memory
// even when a visitor fails or returns early.
export async function withSyntaxTree(absPath, content, visit) {
  const grammar = SKELETON_LANGUAGE[extOf(absPath)];
  if (grammar == null) return null;
  let tree;
  try {
    const parser = await getParser();
    const language = await getLanguage(grammar);
    if (language == null) return null;
    parser.setLanguage(language);
    tree = parser.parse(content);
    return visit(tree.rootNode);
  } catch {
    return null;
  } finally {
    tree?.delete();
  }
}

const DECLARATIONS = new Set([
  "function_declaration", "function_definition", "function_expression", "function_item",
  "generator_function", "generator_function_declaration", "arrow_function",
  "method_definition", "method_declaration", "constructor_declaration",
  "class_declaration", "class_definition", "class_specifier", "impl_item", "trait_item",
]);

function headerEnd(node) {
  const start = node.startPosition.row + 1;
  const body = node.childForFieldName("body");
  // Include an opening brace, but not a Python block or arrow expression.
  const last = body ? body.startPosition.row + Number(body.firstChild?.type === "{") : start;
  return Math.max(start, Math.min(last, start + 2));
}

function declarationName(node) {
  const name = node.childForFieldName("name");
  if (name) return name;
  if (node.type === "arrow_function" || node.type === "function_expression") {
    const parent = node.parent;
    return parent?.childForFieldName("name") ?? parent?.childForFieldName("key");
  }
  // C and C++ nest names inside function/pointer declarators.
  let id = node.childForFieldName("declarator");
  while (id) {
    const inner = id.childForFieldName("declarator") ?? id.childForFieldName("name");
    if (!inner) break;
    id = inner;
  }
  return id;
}
export async function declarationRows(absPath, content) {
  const grammar = SKELETON_LANGUAGE[extOf(absPath)];
  if (!grammar) return null;
  return indexedSymbols(grammar, content, () => withSyntaxTree(absPath, content, (root) => {
    const matches = [];
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      const children = node.namedChildren;
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
      if (!DECLARATIONS.has(node.type)) continue;
      const name = declarationName(node);
      if (!name) continue;
      let outer = node;
      if (["variable_declarator", "pair", "public_field_definition"].includes(node.parent?.type)) outer = node.parent;
      if (["decorated_definition", "export_statement"].includes(outer.parent?.type)) outer = outer.parent;
      matches.push([name.startIndex, name.endIndex, outer.startPosition.row + 1,
        Math.max(headerEnd(node), name.endPosition.row + 1), outer.endPosition.row + 1,
        name.startPosition.row + 1, name.startPosition.column, name.endPosition.column]);
    }
    return matches;
  }));
}


// Return source ranges, not AST objects, so the tree can be freed immediately.
export async function symbolMatches(absPath, content, symbol, { ignoreCase, summary, rank, lines }) {
  const normalize = (s) => ignoreCase ? s.toLowerCase() : s;
  const target = rank ? null : normalize(symbol);
  if (!rank && !normalize(content).includes(target)) return [];
  const rows = await declarationRows(absPath, content);
  if (!rows) return null;
  const results = [];
  for (const [a, b, lineStart, head, end, focusLine, startColumn, endColumn] of rows) {
    const name = content.slice(a, b);
    if (!rank && normalize(name) !== target) continue;
    const score = rank ? rank(name,
      lines.slice(lineStart - 1, Math.min(head, lineStart + 3)).join(" ").slice(0, 512),
      lines.slice(lineStart - 1, Math.min(end, lineStart + 60)).join(" ").slice(0, 3000)) : 1;
    if (score) results.push({ lineStart, lineEnd: summary ? head : end, focusLine, startColumn, endColumn, score });
  }
  return results;
}

// Add only enclosing declarations for visible hits. Match offsets and
// web-tree-sitter string indices both use UTF-16 code units.
export async function matchHeaders(absPath, content, matches) {
  return (await withSyntaxTree(absPath, content, (root) => {
    const seen = new Set();
    const headers = [];
    for (const match of matches) {
      let node = root.descendantForIndex(match.start);
      while (node && !seen.has(node.id)) {
        seen.add(node.id);
        if (DECLARATIONS.has(node.type)) {
          headers.push({ lineStart: node.startPosition.row + 1, lineEnd: headerEnd(node) });
        }
        node = node.parent;
      }
    }
    return headers;
  })) ?? [];
}

// Returns null for unsupported files, failed parses or nothing to fold.
export async function skeletonize(absPath, content) {
  return withSyntaxTree(absPath, content, (root) => {
    const lines = content.split("\n");
    const elided = bodyRanges(root, lines);
    if (elided.length === 0) return null; // nothing to fold — full file is already a skeleton
    const out = [];
    let cursor = 0;
    for (const [s, e] of elided) {
      for (let i = cursor; i < s; i++) out.push(lines[i]);
      const indent = (lines[s - 1]?.match(/^\s*/) ?? [""])[0];
      out.push(`${indent}  ⋮ ${e - s + 1} lines`);
      cursor = e + 1;
    }
    for (let i = cursor; i < lines.length; i++) out.push(lines[i]);
    return out.join("\n");
  });
}
