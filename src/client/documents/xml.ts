// A scanner for the XML parts of Office files. It is not an XML parser and has none of a parser's dangers: a DOCTYPE
// is skipped without being read, so no entity is ever defined; only the five predefined entities and numeric character
// references are decoded (once); nothing is fetched or included. Element names are compared without their prefix.
// Self-contained (no imports at run time): the function's source is the worker's code, see ../documents.ts.

/** `kind` is 1 opening tag, 2 closing tag, 3 empty element, 4 text (entities not decoded yet), 5 literal text (CDATA). */
export type XmlVisitor = (kind: number, name: string, source: string) => boolean | void;
export type XmlTools = ReturnType<typeof createXmlTools>;

export function createXmlTools() {
  const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
  /** Predefined entities and character references only; anything else (`&name;`) stays as written. */
  const unescape = (text: string): string => text.indexOf("&") < 0 ? text
    : text.replace(/&(#x[0-9a-fA-F]{1,8}|#[0-9]{1,8}|amp|lt|gt|quot|apos);/g, (_all, body: string) => {
      if (body.charCodeAt(0) !== 35) return NAMED[body];
      const code = body.charCodeAt(1) === 120 ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "�";
    });

  /** UTF-8, or UTF-16 when the part starts with a byte-order mark (both are allowed in Office files). */
  const decode = (bytes: Uint8Array): string => {
    if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
      const even = bytes.subarray(2, 2 + ((bytes.length - 2) & ~1));
      const little = bytes[0] === 0xff ? even : even.slice();
      if (bytes[0] === 0xfe) for (let i = 0; i < little.length; i += 2) { const high = little[i]; little[i] = little[i + 1]; little[i + 1] = high; }
      return new TextDecoder("utf-16le").decode(little);
    }
    return new TextDecoder("utf-8").decode(bytes);
  };

  /**
   * Calls `visit` for every tag and text run, in order. `name` is the element's local name; `source` is the attribute
   * text of a tag, or the text itself. Returning true stops the scan; the result is the index reached.
   * Kinds: 1 opening tag, 2 closing tag, 3 empty element, 4 text (entities not yet decoded), 5 literal text.
   */
  const scan = (xml: string, visit: XmlVisitor): number => {
    const end = xml.length;
    let at = 0;
    while (at < end) {
      const open = xml.indexOf("<", at);
      if (open < 0) { visit(4, "", xml.slice(at)); return end; }
      if (open > at && visit(4, "", xml.slice(at, open))) return open;
      const next = xml.charCodeAt(open + 1);
      if (next === 33) { // "<!"
        if (xml.startsWith("<!--", open)) { const close = xml.indexOf("-->", open + 4); at = close < 0 ? end : close + 3; continue; }
        if (xml.startsWith("<![CDATA[", open)) {
          const close = xml.indexOf("]]>", open + 9);
          if (visit(5, "", xml.slice(open + 9, close < 0 ? end : close))) return close < 0 ? end : close + 3;
          at = close < 0 ? end : close + 3;
          continue;
        }
        // <!DOCTYPE …> with its internal subset: skipped as a whole, its declarations are never read.
        let depth = 0, quote = 0, i = open + 2;
        for (; i < end; i++) {
          const code = xml.charCodeAt(i);
          if (quote) { if (code === quote) quote = 0; }
          else if (code === 34 || code === 39) quote = code;
          else if (code === 91) depth++;
          else if (code === 93) depth--;
          else if (code === 62 && depth <= 0) break;
        }
        at = i + 1;
        continue;
      }
      if (next === 63) { const close = xml.indexOf("?>", open + 2); at = close < 0 ? end : close + 2; continue; } // "<?"
      let close = xml.indexOf(">", open + 1);
      // A quoted attribute value may contain ">": go on from the quote's end (each character is looked at once).
      for (let from = open + 1, quote = 0; ;) {
        if (close < 0) return end;
        for (let i = from; i < close; i++) {
          const code = xml.charCodeAt(i);
          if (quote) { if (code === quote) quote = 0; }
          else if (code === 34 || code === 39) quote = code;
        }
        if (!quote) break;
        const closing = xml.indexOf(quote === 34 ? '"' : "'", close + 1);
        if (closing < 0) return end;
        quote = 0;
        from = closing + 1;
        close = xml.indexOf(">", from);
      }
      const ending = next === 47; // "</"
      let start = open + (ending ? 2 : 1), stop = start;
      for (; stop < close; stop++) {
        const code = xml.charCodeAt(stop);
        if (code === 58) start = stop + 1; // the prefix ends at ":"
        else if (code === 32 || code === 47 || code === 9 || code === 10 || code === 13) break;
      }
      const kind = ending ? 2 : xml.charCodeAt(close - 1) === 47 ? 3 : 1;
      if (visit(kind, xml.slice(start, stop), ending ? "" : xml.slice(stop, close))) return close + 1;
      at = close + 1;
    }
    return end;
  };

  const patterns = new Map<string, RegExp>();
  const find = (source: string, key: string, pattern: string): string | undefined => {
    let expression = patterns.get(key);
    if (!expression) patterns.set(key, expression = new RegExp(`${pattern}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`));
    const match = expression.exec(source);
    return match ? unescape(match[1] ?? match[2]) : undefined;
  };
  /** An attribute by local name (`val` finds `w:val` and `val`). `name` is a constant of this code, never file content. */
  const attr = (source: string, name: string) => find(source, name, `(?:^|[\\s:])${name}`);
  /** An attribute that has a prefix (`r:id`, whatever the prefix is called), not the plain `id`. */
  const prefixed = (source: string, name: string) => find(source, `:${name}`, `[\\s][\\w.-]+:${name}`);

  return { unescape, decode, scan, attr, prefixed };
}
