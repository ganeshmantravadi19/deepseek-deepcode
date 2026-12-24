/** Small XML reader for Office parts. Names lose their prefix ("w:p" becomes "p"). No DTDs or external entities are processed. */
export interface XNode {
  name: string;
  attrs: Record<string, string>;
  kids: Array<XNode | string>;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s: string): string {
  if (!s.includes('&')) return s;
  return s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (all, e: string) => {
    if (e[0] !== '#') return ENTITIES[e] ?? all;
    const code = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

const local = (n: string): string => n.slice(n.indexOf(':') + 1);

/** Most elements accepted in one part; each takes memory, so a small packed file could otherwise use it all. */
const MAX_NODES = 6_000_000;

/** Throw unless the text is well-formed XML. Run on every changed part, so a damaged file is never saved. */
export function checkXml(text: string, part: string): void {
  const bad = (what: string): never => {
    throw new Error(`the change would damage the file (${part}: ${what}), so nothing was written`);
  };
  const open: string[] = [];
  const re = /<!--[^]*?-->|<!\[CDATA\[[^]*?\]\]>|<\?[^]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([\w:.\u00b7-\uffff-]+)((?:\s+[\w:.\u00b7-\uffff-]+\s*=\s*(?:"[^"<]*"|'[^'<]*'))*)\s*(\/?)>/gy;
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    const between = text.slice(i, lt < 0 ? undefined : lt);
    if (/&(?!(?:#\d+|#x[0-9a-f]+|[a-z]\w*);)/i.test(between)) bad('a stray "&"');
    if (!open.length && between.replace(/^\uFEFF/, '').trim()) bad('text outside the document');
    if (lt < 0) break;
    re.lastIndex = lt;
    const m = re.exec(text);
    if (!m) return bad(`a broken tag "${text.slice(lt, lt + 40)}"`);
    if (m[2]) {
      if (m[1]) {
        if (open.pop() !== m[2]) bad(`"${m[0]}" closes the wrong element`);
      } else if (!m[4]) open.push(m[2]);
    }
    i = re.lastIndex;
  }
  if (open.length) bad(`<${open[open.length - 1]}> is not closed`);
}

export function parseXml(text: string): XNode {
  let nodes = 0;
  const root: XNode = { name: '#root', attrs: {}, kids: [] };
  const stack = [root];
  let i = 0;
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    const top = stack[stack.length - 1];
    if (lt !== i) top.kids.push(decode(text.slice(i, lt < 0 ? undefined : lt)));
    if (lt < 0) break;
    const skip = (open: string, close: string): number => {
      const e = text.indexOf(close, lt + open.length);
      return e < 0 ? text.length : e + close.length;
    };
    if (text.startsWith('<!--', lt)) i = skip('<!--', '-->');
    else if (text.startsWith('<![CDATA[', lt)) {
      i = skip('<![CDATA[', ']]>');
      top.kids.push(text.slice(lt + 9, i - 3));
    } else if (text.startsWith('<?', lt)) i = skip('<?', '?>');
    else if (text.startsWith('<!', lt)) i = skip('<!', '>');
    else {
      // The tag ends at the first ">" outside quotes.
      let gt = lt + 1;
      let quote = '';
      for (; gt < text.length; gt++) {
        const c = text[gt];
        if (quote) {
          if (c === quote) quote = '';
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '>') break;
      }
      const tag = text.slice(lt + 1, gt);
      i = gt + 1;
      if (tag[0] === '/') {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const closed = tag.endsWith('/');
      const name = /^[^\s/]+/.exec(tag)?.[0] ?? '';
      const node: XNode = { name: local(name), attrs: {}, kids: [] };
      for (const m of tag.slice(name.length).matchAll(/([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const value = decode(m[2] ?? m[3] ?? '');
        node.attrs[m[1]] = value;
        if (m[1].includes(':')) node.attrs[local(m[1])] ??= value;
      }
      if (++nodes > MAX_NODES) throw new Error(`the document has more than ${MAX_NODES.toLocaleString('en-US')} elements in one part, too many to open safely`);
      top.kids.push(node);
      if (!closed) {
        if (stack.length > 2000) throw new Error('XML is nested too deeply');
        stack.push(node);
      }
    }
  }
  return root;
}

export const isNode = (k: XNode | string): k is XNode => typeof k !== 'string';
export const children = (n: XNode | undefined, name?: string): XNode[] => (n ? n.kids.filter(isNode).filter((k) => !name || k.name === name) : []);
export const child = (n: XNode | undefined, name: string): XNode | undefined => children(n, name)[0];

/** Every descendant with this name, in document order. */
export function all(n: XNode | undefined, name: string, out: XNode[] = []): XNode[] {
  for (const k of children(n)) {
    if (k.name === name) out.push(k);
    all(k, name, out);
  }
  return out;
}

export const textOf = (n: XNode | undefined): string => (n ? n.kids.map((k) => (isNode(k) ? textOf(k) : k)).join('') : '');

/** Escape for XML text and attributes; characters XML cannot hold are dropped. */
export function esc(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

/** Relationship id -> target, resolved against the folder of the part. */
export function relations(xml: string | null, folder: string): Record<string, { target: string; external: boolean }> {
  const out: Record<string, { target: string; external: boolean }> = {};
  if (!xml) return out;
  for (const r of all(parseXml(xml), 'Relationship')) {
    const external = r.attrs.TargetMode === 'External';
    let target = r.attrs.Target ?? '';
    if (!external) {
      const parts: string[] = [];
      for (const s of (target.startsWith('/') ? target.slice(1) : `${folder}/${target}`).split('/')) {
        if (s === '..') parts.pop();
        else if (s && s !== '.') parts.push(s);
      }
      target = parts.join('/');
    }
    out[r.attrs.Id] = { target, external };
  }
  return out;
}
