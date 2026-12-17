// Static markup only. Never fetch resources, evaluate scripts or run a browser.
const skip = new Set(["script","style","noscript","template","svg","canvas","head"]);
const landmark = new Set(["main","nav","header","footer","section","form","article","aside","dialog","table","ul","ol"]);
const control = new Set(["a","button","input","textarea","select","option","label","summary","details"]);
const clean = (s) => s.replace(/\s+/g, " ").trim().slice(0, 115);
const safePath = (s) => /^(?:javascript|data|blob):/i.test(s.trim()) ? "[omitted]" :
  clean(s.split(/[?#]/, 1)[0].replace(/^(https?:\/\/)[^/]*@/i, "$1"));

export async function domSummary(source) {
  const { parse } = await import("parse5");
  const document = parse(source);
  const stack = [[document, 0]];
  const lines = ["[static DOM]"];
  let scanned = 0;
  while (stack.length && lines.length < 120 && scanned++ < 25000) {
    const [node, depth] = stack.pop();
    const tag = node.tagName;
    if (node.nodeName === "#text") {
      const t = clean(node.value);
      if (t) lines.push("  ".repeat(Math.min(depth, 5)) + t);
      continue;
    }
    const attrs = Object.fromEntries((node.attrs ?? []).map(({name,value}) => [name, value]));
    if (tag === "head") {
      const title = node.childNodes.find((n) => n.tagName === "title");
      if (title?.childNodes[0]?.value) lines.push("title " + clean(title.childNodes[0].value));
    }
    if (skip.has(tag) || Object.hasOwn(attrs, "hidden") || attrs["aria-hidden"] === "true" ||
        (tag === "input" && attrs.type?.toLowerCase() === "hidden")) continue;
    const visible = landmark.has(tag) || control.has(tag) || /^h[1-6]$/.test(tag) || attrs.role || attrs["aria-label"];
    if (visible) {
      const props = [];
      for (const k of ["id","role","type","name","aria-label","placeholder","for","href","action","disabled","required","checked"]) {
        if (!Object.hasOwn(attrs,k)) continue;
        const val = k === "href" || k === "action" ? safePath(attrs[k]) : clean(attrs[k]);
        props.push(val ? k + "=" + JSON.stringify(val) : k);
      }
      lines.push("  ".repeat(Math.min(depth, 5)) + [tag, ...props].join(" "));
    }
    if (tag === "textarea") continue;
    const children = node.childNodes ?? [];
    for (let i = children.length - 1; i >= 0; i--) stack.push([children[i], depth + Number(!!visible)]);
  }
  if (stack.length) lines.push("[DOM preview truncated]");
  return lines.join("\n");
}
