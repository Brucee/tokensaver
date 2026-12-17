// Static previews only. No stylesheets, links or scripts are loaded.
const short = value => String(value).replace(/\s+/g," ").trim().slice(0,100);
export async function assetSummary(ext, text) {
  if (text.length > 2000000) return "[Asset exceeds preview limit. Read a range.]";
  try {
    if (ext === ".css") {
      const { parse } = await import("postcss");
      const css = parse(text);
      let rules = 0, declarations = 0;
      const selectors = new Set(), variables = new Set(), groups = new Set();
      css.walk(node => {
        if (node.type === "rule") {
          rules++;
          if (selectors.size < 30) selectors.add("#" + node.source.start.line + " " + short(node.selector));
        } else if (node.type === "decl") {
          declarations++;
          if (node.prop.startsWith("--") && variables.size < 20) variables.add(short(node.prop));
        } else if (node.type === "atrule" && groups.size < 12 && /^(media|supports|layer|container|keyframes)$/i.test(node.name))
          groups.add(short("@" + node.name + " " + node.params));
      });
      return ["[CSS preview] " + rules + " rules, " + declarations + " declarations",
        [...variables].join(" "), ...groups, ...selectors, rules > selectors.size ? "…" : ""].filter(Boolean).join("\n");
    }
    const { parseFragment } = await import("parse5");
    const svg = parseFragment(text).childNodes.find(node => node.tagName === "svg");
    if (!svg) return "[Invalid SVG]";
    const attrs = svg.attrs.filter(a => /^(?:viewbox|width|height)$/i.test(a.name)).map(a => a.name + "=" + short(a.value));
    const queue = [svg], ids = new Set(), counts = new Map();
    let n = 0;
    while (queue.length && n++ < 50000) {
      const node = queue.pop(), tag = node.tagName;
      if (!tag || /^(script|style|foreignObject)$/i.test(tag)) continue;
      if (tag !== "svg" && (counts.size < 40 || counts.has(tag))) counts.set(tag, (counts.get(tag) ?? 0) + 1);
      const id = node.attrs.find(a => a.name === "id");
      if (id && ids.size < 20) ids.add("#" + short(id.value));
      for (const child of node.childNodes ?? []) queue.push(child);
    }
    return ["[SVG preview] " + attrs.join(" "), [...counts].map(([tag,n]) => tag + " ×" + n).join(", "),
      [...ids].join(" "), queue.length ? "[partial]" : ""].filter(Boolean).join("\n");
  } catch { return "[Invalid asset. Read a range.]"; }
}
