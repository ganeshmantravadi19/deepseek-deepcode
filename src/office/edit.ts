/**
 * Change an existing .docx or .xlsx in place. Only the touched text or cells are rewritten in the XML;
 * every other part of the file (images, charts, styles, macros) is copied byte for byte.
 */
import { all, checkXml, child, esc, parseXml, relations } from './xml.ts';
import { colName, isoToSerial, isDateFormat, type Cell } from './xlsx.ts';
import { ZipFile } from './zip.ts';

export interface TextEdit {
  find: string;
  replace?: string;
  insert_after?: string;
  all?: boolean;
}

/** Same length as the input, so positions stay valid. */
const fold = (s: string): string => s.replace(/[\u00a0\u202f]/g, ' ').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[‐‑]/g, '-');

const unesc = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === '#' ? String.fromCodePoint(/^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)) : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[e.toLowerCase()],
  );

interface Para {
  start: number;
  end: number;
  fallback: boolean;
  nested: boolean;
  /** Text pieces: `w:t` contents that can be rewritten, and tabs/breaks that cannot. */
  bits: Array<{ text: string; from: number; to: number; fixed: boolean }>;
}

function paragraphs(xml: string): Para[] {
  const out: Para[] = [];
  const stack: Para[] = [];
  let fallback = 0;
  const re = /<(\/?)(w:p|w:t|w:tab|w:br|w:cr|w:noBreakHyphen|w:pPr|mc:Fallback)(?=[\s/>])([^>]*?)(\/?)>/g;
  let props = 0;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const [tag, close, name, , self] = m;
    const top = stack[stack.length - 1];
    if (name === 'mc:Fallback') fallback += close ? -1 : self ? 0 : 1;
    else if (name === 'w:pPr') props += close ? -1 : self ? 0 : 1;
    else if (name === 'w:p') {
      if (close) {
        const p = stack.pop();
        if (p) p.end = re.lastIndex;
      } else if (!self) {
        const p = { start: m.index, end: 0, fallback: fallback > 0, nested: stack.length > 0, bits: [] };
        out.push(p);
        stack.push(p);
      }
    } else if (!top || close || props > 0) continue;
    else if (name === 'w:t') {
      if (self) continue;
      const to = xml.indexOf('</w:t>', re.lastIndex);
      if (to < 0) throw new Error('damaged Word file');
      top.bits.push({ text: unesc(xml.slice(re.lastIndex, to)), from: m.index, to: to + 6, fixed: false });
      re.lastIndex = to + 6;
    } else top.bits.push({ text: name === 'w:tab' ? '\t' : name === 'w:noBreakHyphen' ? '-' : '\n', from: m.index, to: m.index + tag.length, fixed: true });
  }
  return out;
}

const wt = (s: string): string => s.split('\n').map((t) => (t ? `<w:t xml:space="preserve">${esc(t)}</w:t>` : '')).join('<w:br/>');

export function editDocx(buf: Buffer, edits: TextEdit[]): Buffer {
  const zip = new ZipFile(buf);
  const names = zip.names().filter((n) => /^word\/(document\d*|header\d*|footer\d*|footnotes|endnotes)\.xml$/.test(n));
  if (!names.length) throw new Error('no Word document inside this file');
  if (zip.names().some((n) => n.startsWith('_xmlsignatures/'))) throw new Error('the document is digitally signed; a change would break the signature');
  const parts = new Map(names.map((n) => [n, zip.text(n)!]));
  for (const e of edits) {
    if (typeof e?.find !== 'string' || !e.find.trim()) throw new Error('each edit needs a non-empty "find".');
    if ((e.replace === undefined) === (e.insert_after === undefined)) throw new Error(`edit "${e.find.slice(0, 40)}": give either "replace" or "insert_after".`);
    const want = fold(e.find);
    const hits: Array<{ part: string; p: Para; at: number }> = [];
    for (const [part, xml] of parts) {
      for (const p of paragraphs(xml)) {
        const text = fold(p.bits.map((b) => b.text).join(''));
        for (let i = text.indexOf(want); i >= 0; i = text.indexOf(want, i + want.length)) hits.push({ part, p, at: i });
      }
    }
    const real = hits.filter((h) => !h.p.fallback).length;
    const label = `"${e.find.slice(0, 60)}"`;
    if (!real) throw new Error(`${label} is not in the document. "find" must be plain text from one paragraph, without Markdown marks such as # or |`);
    if (real > 1 && !e.all) throw new Error(`${label} appears ${real} times. Give a longer "find", or "all": true to change every one`);
    if (real > 1 && e.insert_after !== undefined) throw new Error(`${label} appears ${real} times; "insert_after" needs a "find" that appears once`);
    const changes = new Map<string, Array<[number, number, string]>>();
    const change = (part: string, from: number, to: number, text: string): void => {
      if (!changes.has(part)) changes.set(part, []);
      changes.get(part)!.push([from, to, text]);
    };
    const groups = new Map<Para, typeof hits>();
    for (const h of hits) {
      if (!groups.has(h.p)) groups.set(h.p, []);
      groups.get(h.p)!.push(h);
    }
    for (const [p, found] of groups) {
      const h = found[0];
      const xml = parts.get(h.part)!;
      if (e.insert_after !== undefined) {
        if (h.p.fallback) continue;
        const src = xml.slice(h.p.start, h.p.end);
        const pPr = (/<w:pPr>[^]*?<\/w:pPr>/.exec(src)?.[0] ?? '').replace(/<w:sectPr\b[^]*?<\/w:sectPr>/, '').replace(/<w:pPrChange\b[^]*?<\/w:pPrChange>/, '');
        // The formatting of the first run, which may have none of its own.
        const rPr = /<w:r(?=[\s>])[^>]*>\s*(<w:rPr>[^]*?<\/w:rPr>)?/.exec(src)?.[1] ?? '';
        const added = e.insert_after.split('\n').filter((l) => l.trim()).map((l) => `<w:p>${pPr}<w:r>${rPr}${wt(l)}</w:r></w:p>`);
        if (!added.length) throw new Error('"insert_after" is empty.');
        change(h.part, p.end, p.end, added.join(''));
        continue;
      }
      // Each piece of text is rewritten once, with every match in it: a match can start and end inside different pieces.
      const placed = new Set<number>();
      let pos = 0;
      for (const b of p.bits) {
        const [s, t] = [pos, pos + b.text.length];
        pos = t;
        const mine = found.filter((x) => t > x.at && s < x.at + want.length);
        if (!mine.length) continue;
        if (b.fixed) {
          change(h.part, b.from, b.to, '');
          continue;
        }
        let text = '';
        let done = s;
        for (const x of mine) {
          text += b.text.slice(done - s, Math.max(done, x.at) - s);
          if (!placed.has(x.at)) text += e.replace!;
          placed.add(x.at);
          done = Math.min(t, x.at + want.length);
        }
        change(h.part, b.from, b.to, wt(text + b.text.slice(done - s)));
      }
      if (placed.size < found.length) throw new Error(`${label} is only a tab or line break and cannot be replaced`);
    }
    for (const [part, list] of changes) {
      // From the back, so earlier positions stay valid.
      let xml = parts.get(part)!;
      for (const [a, b, s] of list.sort((x, y) => y[0] - x[0])) xml = xml.slice(0, a) + s + xml.slice(b);
      parts.set(part, xml);
    }
  }
  for (const [n, x] of parts) if (x !== zip.text(n)) checkXml(x, n);
  return zip.with(new Map([...parts].filter(([n, x]) => x !== zip.text(n))));
}

export interface CellEdit {
  sheet?: string;
  cell: string;
  value: Cell;
}
export interface RowsEdit {
  sheet?: string;
  rows: Cell[][];
}

const ref = (s: string): [number, number] | null => {
  const m = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/i.exec(s.trim());
  if (!m) return null;
  let c = 0;
  for (const x of m[1].toUpperCase()) c = c * 26 + x.charCodeAt(0) - 64;
  return c <= 16384 && Number(m[2]) <= 1048576 ? [Number(m[2]), c - 1] : null;
};
const box = (s: string): [number, number, number, number] | null => {
  const [a, b] = s.split(':').map(ref);
  return a ? [a[0], a[1], (b ?? a)[0], (b ?? a)[1]] : null;
};
const inside = (b: [number, number, number, number] | null, r: number, c: number): boolean => !!b && r >= b[0] && r <= b[2] && c >= b[1] && c <= b[3];

export function editXlsx(buf: Buffer, cells: CellEdit[], append: RowsEdit[]): Buffer {
  const zip = new ZipFile(buf);
  const main = Object.values(relations(zip.text('_rels/.rels'), '')).find((r) => /workbook\d*\.xml$/.test(r.target))?.target ?? 'xl/workbook.xml';
  let book = zip.text(main);
  if (book === null) throw new Error('no Excel workbook inside this file');
  if (zip.names().some((n) => n.startsWith('_xmlsignatures/'))) throw new Error('the workbook is digitally signed; a change would break the signature');
  const folder = main.slice(0, main.lastIndexOf('/'));
  const relName = `${folder}/_rels/${main.slice(folder.length + 1)}.rels`;
  const rels = relations(zip.text(relName), folder);
  const sheets = all(parseXml(book), 'sheet').map((s) => ({ name: s.attrs.name, part: rels[s.attrs['r:id'] ?? s.attrs.id]?.target ?? '' }));
  const sheetOf = (name: string | undefined): { name: string; part: string } => {
    const s = name === undefined ? (sheets.length === 1 ? sheets[0] : undefined) : sheets.find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!s) throw new Error(name === undefined ? `the workbook has several sheets; name one: ${sheets.map((x) => x.name).join(', ')}` : `no sheet named "${name}". Sheets: ${sheets.map((x) => x.name).join(', ')}`);
    return s;
  };
  const changes = new Map<string, string | null>();
  const todo = new Map<string, { name: string; set: Map<number, Map<number, Cell>>; add: Cell[][] }>();
  const entry = (name?: string): { name: string; set: Map<number, Map<number, Cell>>; add: Cell[][] } => {
    const s = sheetOf(name);
    let t = todo.get(s.part);
    if (!t) todo.set(s.part, (t = { name: s.name, set: new Map(), add: [] }));
    return t;
  };
  for (const e of cells) {
    const at = ref(String(e?.cell ?? ''));
    if (!at) throw new Error(`"${e?.cell}" is not a cell address like B4.`);
    if (e.value === undefined) throw new Error(`cell ${e.cell} has no "value" (use null to empty it).`);
    const t = entry(e.sheet);
    if (!t.set.has(at[0])) t.set.set(at[0], new Map());
    t.set.get(at[0])!.set(at[1], e.value);
  }
  for (const a of append) {
    if (!Array.isArray(a?.rows) || !a.rows.every(Array.isArray)) throw new Error('"append_rows" needs rows as an array of arrays.');
    entry(a.sheet).add.push(...a.rows);
  }

  // Date cells need a date format: add one style per base style, only when needed.
  const stylesPart = Object.values(rels).find((r) => /styles\.xml$/i.test(r.target))?.target ?? '';
  let styles = zip.text(stylesPart) ?? '';
  const codes = Object.fromEntries(all(parseXml(styles), 'numFmt').map((f) => [f.attrs.numFmtId, f.attrs.formatCode]));
  const dated = new Map<number, number>();
  const dateStyle = (base: number): number => {
    const block = /<cellXfs\b[^>]*>([^]*?)<\/cellXfs>/.exec(styles);
    if (!block) return base;
    const xfs = block[1].match(/<xf\b[^>]*?\/>|<xf\b[^>]*>[^]*?<\/xf>/g) ?? [];
    const xf = xfs[base] ?? '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>';
    const id = /numFmtId="(\d+)"/.exec(xf)?.[1] ?? '0';
    if (isDateFormat(Number(id), codes[id])) return base;
    const known = dated.get(base);
    if (known !== undefined) return known;
    const open = /^<xf\b[^>]*?(?=\/?>)/.exec(xf)![0];
    const made = `${open.replace(/\s(numFmtId|applyNumberFormat)="[^"]*"/g, '')} numFmtId="14" applyNumberFormat="1"${xf.slice(open.length)}`;
    styles = styles.replace(block[0], () => block[0].replace(/^(<cellXfs\b[^>]*?)(\scount="\d+")?(\s*>)/, `$1 count="${xfs.length + 1}"$3`).replace(/<\/cellXfs>$/, () => `${made}</cellXfs>`));
    dated.set(base, xfs.length);
    return xfs.length;
  };

  for (const [part, t] of todo) {
    let xml = zip.text(part);
    if (xml === null || !/worksheets\//i.test(part)) throw new Error(`sheet "${t.name}" has no cells to edit.`);
    const data = /<sheetData\s*\/>|<sheetData\b[^>]*>([^]*?)<\/sheetData>/.exec(xml);
    if (!data) throw new Error(`sheet "${t.name}" is written in a way this editor cannot change safely.`);
    const rows = new Map<number, { open: string; body: string }>();
    for (const m of (data[1] ?? '').matchAll(/<row\b([^>]*?)(?:\/>|>([^]*?)<\/row>)/g)) {
      const n = Number(/\br="(\d+)"/.exec(m[1])?.[1]);
      if (!n) throw new Error(`sheet "${t.name}" is written in a way this editor cannot change safely.`);
      rows.set(n, { open: m[1], body: m[2] ?? '' });
    }
    const filled = [...rows].filter(([, r]) => /<(v|is|f)[\s>/]/.test(r.body)).map(([n]) => n);
    const setting = [...t.set].filter(([, s]) => [...s.values()].some((v) => v !== null && v !== '')).map(([n]) => n);
    let next = [...filled, ...setting].reduce((a, b) => Math.max(a, b), 0) + 1;
    const tree = parseXml(xml);
    const folderS = part.slice(0, part.lastIndexOf('/'));
    const tables = Object.values(relations(zip.text(`${folderS}/_rels/${part.slice(folderS.length + 1)}.rels`), folderS)).filter((r) => /tables\/table/i.test(r.target));
    const heads = tables.flatMap((r) => {
      const tb = child(parseXml(zip.text(r.target) ?? ''), 'table');
      const b = box(tb?.attrs.ref ?? '');
      return b && tb?.attrs.headerRowCount !== '0' ? [[b[0], b[1], b[0], b[3]] as [number, number, number, number]] : [];
    });
    for (const row of t.add) {
      t.set.set(next, new Map(row.map((v, c) => [c, v])));
      next++;
    }
    const merges = all(tree, 'mergeCell').map((m) => box(m.attrs.ref ?? ''));
    const arrays = all(tree, 'f').filter((f) => f.attrs.t === 'array' || (f.attrs.t === 'shared' && f.attrs.ref) || f.attrs.t === 'dataTable').map((f) => ({ type: f.attrs.t, at: box(f.attrs.ref ?? '') }));
    for (const [n, set] of t.set) {
      const row = rows.get(n) ?? { open: ` r="${n}"`, body: '' };
      const old = new Map<number, string>();
      for (const m of row.body.matchAll(/<c\b([^>]*?)(?:\/>|>[^]*?<\/c>)/g)) {
        const at = ref(/\br="([^"]+)"/.exec(m[1])?.[1] ?? '');
        if (!at) throw new Error(`sheet "${t.name}" is written in a way this editor cannot change safely.`);
        old.set(at[1], m[0]);
      }
      for (const [c, v] of set) {
        const name = `${colName(c)}${n}`;
        const where = `cell ${name} of "${t.name}"`;
        if (merges.some((m) => inside(m, n, c) && !(m![0] === n && m![1] === c))) throw new Error(`${where} is inside a merged range; write to its top-left cell.`);
        if (heads.some((h) => inside(h, n, c))) throw new Error(`${where} is a header of an Excel table; rename it in Excel.`);
        const group = arrays.find((a) => inside(a.at, n, c));
        if (group && (group.type !== 'shared' || (inside(group.at, n, c) && group.at![0] === n && group.at![1] === c))) throw new Error(`${where} belongs to a formula that fills several cells; change it in Excel.`);
        const s = Number(/^<c\b[^>]*?\ss="(\d+)"/.exec(old.get(c) ?? '')?.[1] ?? 0);
        const st = (x: number): string => (x ? ` s="${x}"` : '');
        if (v === null || v === undefined || v === '') {
          if (s) old.set(c, `<c r="${name}"${st(s)}/>`);
          else old.delete(c);
        } else if (typeof v === 'number') {
          if (!Number.isFinite(v)) throw new Error(`${where} is not a finite number.`);
          old.set(c, `<c r="${name}"${st(s)}><v>${v}</v></c>`);
        } else if (typeof v === 'boolean') old.set(c, `<c r="${name}"${st(s)} t="b"><v>${v ? 1 : 0}</v></c>`);
        else if (typeof v !== 'string' || v.length > 32767) throw new Error(`${where} must be text (at most 32,767 characters), a number, true/false or null.`);
        else if (/^=./.test(v)) old.set(c, `<c r="${name}"${st(s)}><f>${esc(v.slice(1))}</f></c>`);
        else {
          const day = isoToSerial(v);
          old.set(c, day !== null ? `<c r="${name}"${st(dateStyle(s))}><v>${/date1904="(1|true)"/.test(book) ? day - 1462 : day}</v></c>` : `<c r="${name}"${st(s)} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`);
        }
      }
      rows.set(n, { open: row.open.replace(/\sspans="[^"]*"/, ''), body: [...old].sort((a, b) => a[0] - b[0]).map((x) => x[1]).join('') });
    }
    const body = [...rows].sort((a, b) => a[0] - b[0]).map(([, r]) => `<row${r.open}>${r.body}</row>`).join('');
    const block = data[0];
    xml = xml.replace(block, () => `<sheetData>${body}</sheetData>`).replace(/<dimension\b[^>]*\/>/, '');
    changes.set(part, xml);
  }

  // Saved results of formulas may now be out of date: drop them, and let Excel calculate on opening.
  for (const s of sheets) {
    const xml = changes.get(s.part) ?? zip.text(s.part);
    if (!xml || !/worksheets\//i.test(s.part)) continue;
    const cleared = xml.replace(/<c\b([^>]*?)>((?:(?!<\/c>)[^])*?<f\b(?:(?!<\/c>)[^])*?)<\/c>/g, (_, a: string, b: string) => `<c${a.replace(/\st="[^"]*"/, '')}>${b.replace(/<v\b[^>]*>[^]*?<\/v>|<v\s*\/>/g, '')}</c>`);
    if (cleared !== xml || changes.has(s.part)) changes.set(s.part, cleared);
  }
  book = /<calcPr\b/.test(book)
    ? book.replace(/<calcPr\b[^>]*?(\/?)>/, (_, self: string) => `<calcPr calcId="0" fullCalcOnLoad="1"${self}>`)
    : book.replace(/(<\/definedNames>|<\/sheets>)(?![^]*<\/definedNames>)/, '$1<calcPr calcId="0" fullCalcOnLoad="1"/>');
  changes.set(main, book);
  if (dated.size) changes.set(stylesPart, styles);
  // The calculation chain lists formula cells; Excel rebuilds it when it is gone.
  const chain = zip.names().find((n) => /calcChain\.xml$/i.test(n));
  if (chain) {
    changes.set(chain, null);
    changes.set('[Content_Types].xml', zip.text('[Content_Types].xml')!.replace(/<Override\b[^>]*calcChain[^>]*\/>/i, ''));
    changes.set(relName, zip.text(relName)!.replace(/<Relationship\b[^>]*calcChain[^>]*\/>/i, ''));
  }
  for (const [n, x] of changes) if (x !== null) checkXml(x, n);
  return zip.with(changes);
}

