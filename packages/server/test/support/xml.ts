/**
 * A small XML well-formedness check for tests: balanced tags, quoted
 * attributes, no duplicate attributes, only predefined or numeric entities,
 * and no raw `<` or `&` in text. Throws with the position of the first
 * problem.
 */
export function assertWellFormedXml(xml: string): void {
  const stack: string[] = [];
  const token =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<\/([A-Za-z][\w:.-]*)\s*>|<([A-Za-z][\w:.-]*)((?:\s+[A-Za-z_:][\w:.-]*\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>|([^<]+)|(<)/g;
  const attrRe = /([A-Za-z_:][\w:.-]*)\s*=/g;
  for (let m = token.exec(xml); m; m = token.exec(xml)) {
    const [, close, open, attrs, selfClose, text, stray] = m;
    const at = `at offset ${m.index}: ${xml.slice(m.index, m.index + 60)}`;
    if (stray) throw new Error(`Unescaped "<" ${at}`);
    if (text !== undefined) {
      const bad = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.exec(text);
      if (bad) throw new Error(`Bare "&" ${at}`);
      continue;
    }
    if (open) {
      const names = [...(attrs ?? "").matchAll(attrRe)].map((a) => a[1]);
      if (new Set(names).size !== names.length) throw new Error(`Duplicate attribute ${at}`);
      if (!selfClose) stack.push(open);
      continue;
    }
    if (close) {
      const top = stack.pop();
      if (top !== close) throw new Error(`</${close}> closes <${top ?? "nothing"}> ${at}`);
    }
  }
  if (stack.length) throw new Error(`Unclosed elements: ${stack.join(", ")}`);
}
