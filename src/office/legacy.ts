/** Text of old binary Office files: Word 97-2003 (.doc) and Excel 97-2003 (.xls). */
import { pipeTable } from './blocks.ts';
import { readCfb } from './cfb.ts';
import { isDateFormat, serialToIso, type SheetData } from './xlsx.ts';

export function readDoc(buf: Buffer): { text: string; notes: string[] } {
  const streams = readCfb(buf);
  const doc = streams.get('WordDocument');
  if (!doc || doc.readUInt16LE(0) !== 0xa5ec) throw new Error('no Word document inside this file');
  const flags = doc.readUInt16LE(10);
  if (flags & 0x0100) throw new Error('it is a password-protected .doc file. Save it as .docx first');
  if (doc.readUInt16LE(2) < 193) throw new Error('it comes from Word 95 or older. Save it as .docx first');
  const table = streams.get(flags & 0x0200 ? '1Table' : '0Table');
  if (!table) throw new Error('damaged Word file');
  // The piece table says where each stretch of text is and how it is encoded.
  const clx = table.subarray(doc.readUInt32LE(0x1a2), doc.readUInt32LE(0x1a2) + doc.readUInt32LE(0x1a6));
  let p = 0;
  while (clx[p] === 1) p += 3 + clx.readUInt16LE(p + 1);
  if (clx[p] !== 2) throw new Error('damaged Word file');
  const plc = clx.subarray(p + 5, p + 5 + clx.readUInt32LE(p + 1));
  const n = (plc.length - 4) / 12;
  const ansi = new TextDecoder('windows-1252');
  let raw = '';
  for (let i = 0; i < n; i++) {
    const chars = plc.readUInt32LE(4 * (i + 1)) - plc.readUInt32LE(4 * i);
    const fc = plc.readUInt32LE(4 * (n + 1) + 8 * i + 2);
    const at = fc & 0x3fffffff;
    raw += fc & 0x40000000 ? ansi.decode(doc.subarray(at >> 1, (at >> 1) + chars)) : doc.toString('utf16le', at, at + 2 * chars);
  }
  const main = doc.readUInt32LE(0x4c);
  const clean = (s: string): string => {
    // Fields are stored as \x13 code \x14 result \x15: keep the result.
    for (let prev = ''; prev !== s; ) {
      prev = s;
      s = s.replace(/\x13[^\x13\x14\x15]*\x14([^\x13\x15]*)\x15/g, '$1').replace(/\x13[^\x13\x14\x15]*\x15/g, '');
    }
    return s.replace(/\x0b/g, '\n').replace(/\x1e/g, '-').replace(/\x1f/g, '').replace(/[\0-\x06\x08\x0c\x0e-\x1f]/g, '');
  };
  const out: string[] = [];
  let rows: string[][] = [];
  const flush = (): void => {
    if (rows.length) out.push(pipeTable(rows));
    rows = [];
  };
  const body = clean(raw.slice(0, main));
  let tables = false;
  let cells: string[] = [];
  let cell = '';
  for (const part of body.split(/([\r\x07])/)) {
    if (part === '\r') {
      if (cells.length) cell += '\n';
      else if (cell.trim()) {
        flush();
        out.push(cell.trim());
        cell = '';
      } else cell = '';
    } else if (part === '\x07') {
      tables = true;
      // A row ends with one extra mark after its last cell.
      if (!cell && cells.length) {
        rows.push(cells);
        cells = [];
      } else cells.push(cell.trim());
      cell = '';
    } else cell += part;
  }
  if (cells.length) rows.push(cells);
  flush();
  if (cell.trim()) out.push(cell.trim());
  const notes = ['old .doc format: heading levels, list numbers, images and links are not shown'];
  if (tables) notes.push('tables are rebuilt from cell marks; empty cells can shift a row');
  if (raw.slice(main).replace(/[\r\x07\s\0-\x1f]/g, '')) notes.push('footnotes, headers, footers and comments not shown');
  return { text: out.join('\n\n'), notes };
}

export function loadXls(buf: Buffer): SheetData[] {
  const streams = readCfb(buf);
  const s = streams.get('Workbook');
  if (!s) throw new Error(streams.has('Book') ? 'it comes from Excel 95 or older. Save it as .xlsx first' : 'no Excel workbook inside this file');
  type Rec = { type: number; at: number; parts: Buffer[] };
  const records: Rec[] = [];
  for (let p = 0; p + 4 <= s.length; ) {
    const type = s.readUInt16LE(p);
    const data = s.subarray(p + 4, p + 4 + s.readUInt16LE(p + 2));
    if (type === 0x3c && records.length) records[records.length - 1].parts.push(data);
    else records.push({ type, at: p, parts: [data] });
    p += 4 + s.readUInt16LE(p + 2);
  }
  /** Unicode string at p: length, flags, optional rich-text and phonetic sizes. */
  const str = (b: Buffer, p: number, wide: boolean): string => {
    const n = wide ? b.readUInt16LE(p) : b[p];
    p += wide ? 2 : 1;
    const f = b[p++];
    if (f & 8) p += 2;
    if (f & 4) p += 4;
    return f & 1 ? b.toString('utf16le', p, p + 2 * n) : b.toString('latin1', p, p + n);
  };
  const shared: string[] = [];
  const formats: Record<number, string> = {};
  const dateXf: boolean[] = [];
  const xfs: number[] = [];
  const sheets: Array<SheetData & { at: number }> = [];
  let base1904 = false;
  let current: (SheetData & { at: number }) | null = null;
  let rowsByNo = new Map<number, string[]>();
  let pending: [number, number] | null = null;
  const put = (r: number, c: number, v: string): void => {
    if (!current || v === '') return;
    let cells = rowsByNo.get(r);
    if (!cells) rowsByNo.set(r, (cells = []));
    cells[c] = v;
  };
  const number = (v: number, xf: number): string => ((dateXf[xf] ??= isDateFormat(xfs[xf] ?? 0, formats[xfs[xf]])) ? serialToIso(v, base1904) : String(Number(v.toPrecision(15))));
  const rk = (v: number): number => {
    let x: number;
    if (v & 2) x = v >> 2;
    else {
      const b = Buffer.alloc(8);
      b.writeInt32LE(v & ~3, 4);
      x = b.readDoubleLE(0);
    }
    return v & 1 ? x / 100 : x;
  };
  const errors: Record<number, string> = { 0: '#NULL!', 7: '#DIV/0!', 15: '#VALUE!', 23: '#REF!', 29: '#NAME?', 36: '#NUM!', 42: '#N/A' };
  for (const { type, at, parts } of records) {
    const b = parts[0];
    if (type === 0x2f) throw new Error('it is a password-protected .xls file. Save it as .xlsx first');
    if (type === 0x809) {
      if (at === 0 && b.readUInt16LE(0) !== 0x600) throw new Error('it comes from Excel 95 or older. Save it as .xlsx first');
      const sheet = sheets.find((x) => x.at === at);
      if (sheet) {
        current = sheet;
        rowsByNo = new Map();
      }
    } else if (type === 0x0a) {
      if (current) current.rows = [...rowsByNo].sort((x, y) => x[0] - y[0]).map(([r, cells]) => ({ n: r + 1, cells }));
      current = null;
    } else if (type === 0x22) base1904 = b.readUInt16LE(0) === 1;
    else if (type === 0x41e) formats[b.readUInt16LE(0)] = str(b, 2, true);
    else if (type === 0xe0) xfs.push(b.readUInt16LE(2));
    else if (type === 0x85) sheets.push({ at: b.readUInt32LE(0), name: str(b, 6, false), hidden: (b[4] & 3) !== 0, rows: [], merged: 0, cells: b[5] === 0 });
    else if (type === 0xfc) {
      // Shared strings run across CONTINUE records; a split string repeats its width flag.
      let i = 0;
      let p = 8;
      const next = (): boolean => {
        if (p < parts[i].length) return true;
        i++;
        p = 0;
        return i < parts.length;
      };
      const count = b.readUInt32LE(4);
      for (let k = 0; k < count && next(); k++) {
        const n = parts[i].readUInt16LE(p);
        let f = parts[i][p + 2];
        p += 3;
        let skip = 0;
        if (f & 8) {
          skip += 4 * parts[i].readUInt16LE(p);
          p += 2;
        }
        if (f & 4) {
          skip += parts[i].readUInt32LE(p);
          p += 4;
        }
        let t = '';
        while (t.length < n) {
          if (p >= parts[i].length) {
            if (!next()) break;
            f = parts[i][p++];
          }
          const w = f & 1 ? 2 : 1;
          const take = Math.min(n - t.length, Math.floor((parts[i].length - p) / w));
          if (take <= 0) break;
          t += parts[i].toString(w === 2 ? 'utf16le' : 'latin1', p, p + take * w);
          p += take * w;
        }
        while (skip > 0 && next()) {
          const d = Math.min(skip, parts[i].length - p);
          p += d;
          skip -= d;
        }
        shared.push(t);
      }
    } else if (current && b.length >= 6) {
      const r = b.readUInt16LE(0);
      const c = b.readUInt16LE(2);
      const xf = b.readUInt16LE(4);
      if (type === 0xfd) put(r, c, shared[b.readUInt32LE(6)] ?? '');
      else if (type === 0x204) put(r, c, str(b, 6, true));
      else if (type === 0x203) put(r, c, number(b.readDoubleLE(6), xf));
      else if (type === 0x27e) put(r, c, number(rk(b.readInt32LE(6)), xf));
      else if (type === 0xbd) for (let i = 0; 4 + 6 * i + 6 <= b.length - 2; i++) put(r, c + i, number(rk(b.readInt32LE(6 + 6 * i)), b.readUInt16LE(4 + 6 * i)));
      else if (type === 0x205) put(r, c, b[7] ? (errors[b[6]] ?? '#ERROR') : b[6] ? 'TRUE' : 'FALSE');
      else if (type === 0x06) {
        if (b.readUInt16LE(12) !== 0xffff) put(r, c, number(b.readDoubleLE(6), xf));
        else if (b[6] === 0) pending = [r, c];
        else if (b[6] === 1) put(r, c, b[8] ? 'TRUE' : 'FALSE');
        else if (b[6] === 2) put(r, c, errors[b[8]] ?? '#ERROR');
      } else if (type === 0x207 && pending) {
        put(pending[0], pending[1], str(Buffer.concat(parts), 0, true));
        pending = null;
      } else if (type === 0xe5) current.merged += r;
    } else if (current && type === 0x207 && pending) {
      put(pending[0], pending[1], str(b, 0, true));
      pending = null;
    }
  }
  return sheets;
}
