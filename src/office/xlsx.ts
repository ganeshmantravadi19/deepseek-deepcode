/** Excel: .xlsx -> tables, and rows -> .xlsx. */
import { pipeTable } from './blocks.ts';
import { all, child, children, esc, parseXml, relations, textOf, XML_HEAD, type XNode } from './xml.ts';
import { writeZip, ZipFile } from './zip.ts';

export type Cell = string | number | boolean | null;
export interface SheetInput {
  name: string;
  rows: Cell[][];
}

export function colName(n: number): string {
  let s = '';
  for (n++; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

function colIndex(ref: string): number {
  let n = 0;
  for (const c of /^[A-Z]+/i.exec(ref)?.[0].toUpperCase() ?? '') n = n * 26 + c.charCodeAt(0) - 64;
  return n - 1;
}

/** Excel serial day -> ISO date, date-time or time. */
export function serialToIso(serial: number, base1904 = false): string {
  let v = serial;
  if (base1904) v += 1462;
  else if (v > 0 && v < 60) v += 1; // Excel counts a 29 February 1900 that never existed
  const d = new Date(Math.round((v - 25569) * 86400) * 1000);
  if (Number.isNaN(d.getTime())) return String(serial);
  const iso = d.toISOString();
  if (serial >= 0 && serial < 1) return iso.slice(11, 19);
  return serial % 1 === 0 ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}

/** Excel duration (days) as hours:minutes:seconds, as [h]:mm:ss shows it. */
export function serialToDuration(serial: number): string {
  const s = Math.round(Math.abs(serial) * 86400);
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${serial < 0 ? '-' : ''}${two(Math.floor(s / 3600))}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

/** Formats that count hours, minutes or seconds past a day, such as [h]:mm. */
export const isDurationFormat = (id: number, code: string | undefined): boolean => id === 46 || /\[(h+|m+|s+)\]/i.test(code?.split(';')[0] ?? '');

export function isDateFormat(id: number, code: string | undefined): boolean {
  if ((id >= 14 && id <= 22) || (id >= 27 && id <= 36) || (id >= 45 && id <= 47) || (id >= 50 && id <= 58)) return true;
  if (!code) return false;
  return /[dyhs]|m/i.test(code.split(';')[0].replace(/"[^"]*"|\\.|_.|\*.|\[(?!h+\]|m+\]|s+\])[^\]]*\]|General|E[+-]/gi, ''));
}

export interface ReadXlsxOptions {
  sheet?: string;
  startRow?: number;
  maxRows?: number;
  /** true: "value (=formula)"; 'only': "=formula". */
  formulas?: boolean | 'only';
}

/** One sheet: its filled rows with their Excel row numbers. */
export interface SheetData {
  name: string;
  hidden: boolean;
  /** How many merged ranges it has. */
  merged: number;
  /** False for chart and macro sheets. */
  cells: boolean;
  /** `open`: columns whose formula has no saved result. */
  rows: Array<{ n: number; cells: string[]; open?: number[] }>;
}

export function loadXlsx(buf: Buffer, formulas: boolean | 'only' = false): { sheets: SheetData[]; notes: string[] } {
  const zip = new ZipFile(buf);
  const main = Object.values(relations(zip.text('_rels/.rels'), '')).find((r) => /workbook\d*\.xml$/.test(r.target))?.target ?? 'xl/workbook.xml';
  const xml = zip.text(main);
  if (xml === null) throw new Error('no Excel workbook inside this file (binary .xlsb is not supported)');
  const folder = main.slice(0, main.lastIndexOf('/'));
  const rels = relations(zip.text(`${folder}/_rels/${main.slice(folder.length + 1)}.rels`), folder);
  const book = parseXml(xml);
  const base1904 = /^(1|true)$/.test(all(book, 'workbookPr')[0]?.attrs.date1904 ?? '');
  const plain = (n: XNode): string => children(n).map((k) => (k.name === 't' ? textOf(k) : k.name === 'r' ? plain(k) : '')).join('');
  const find = (re: RegExp): string | null => zip.text(Object.values(rels).find((r) => re.test(r.target))?.target ?? '');
  const shared = children(child(parseXml(find(/sharedStrings\.xml$/i) ?? ''), 'sst'), 'si').map(plain);
  const styles = parseXml(find(/styles\.xml$/i) ?? '');
  const codes = Object.fromEntries(all(styles, 'numFmt').map((f) => [f.attrs.numFmtId, f.attrs.formatCode]));
  const dateStyle = children(all(styles, 'cellXfs')[0], 'xf').map((x) => isDateFormat(Number(x.attrs.numFmtId ?? 0), codes[x.attrs.numFmtId]));

  const durationStyle = children(all(styles, 'cellXfs')[0], 'xf').map((x) => isDurationFormat(Number(x.attrs.numFmtId ?? 0), codes[x.attrs.numFmtId]));

  const parts = all(book, 'sheet').map((s) => ({ name: s.attrs.name, hidden: !!s.attrs.state && s.attrs.state !== 'visible', part: rels[s.attrs['r:id'] ?? s.attrs.id]?.target ?? '' }));
  const notes: string[] = [];
  let uncached = false;
  let chars = 0;
  const sheets = parts.map((s): SheetData => {
    if (!/worksheets\//i.test(s.part)) return { name: s.name, hidden: s.hidden, rows: [], merged: 0, cells: false };
    const sheet = parseXml(zip.text(s.part) ?? '');
    const rows: SheetData['rows'] = [];
    let n = 0;
    for (const row of children(all(sheet, 'sheetData')[0], 'row')) {
      n = Number(row.attrs.r ?? n + 1);
      const cells: string[] = [];
      const open: number[] = [];
      let col = -1;
      for (const c of children(row, 'c')) {
        col = c.attrs.r ? colIndex(c.attrs.r) : col + 1;
        if (col < 0 || col > 16383) continue;
        const raw = textOf(child(c, 'v'));
        const f = child(c, 'f');
        const formula = textOf(f) || (f ? '(shared formula)' : '');
        const type = c.attrs.t ?? 'n';
        let v = raw;
        if (type === 's') v = shared[Number(raw)] ?? '';
        else if (type === 'inlineStr') v = plain(child(c, 'is') ?? { name: '', attrs: {}, kids: [] });
        else if (type === 'b') v = raw === '1' ? 'TRUE' : 'FALSE';
        else if (type === 'n' && raw !== '') v = durationStyle[Number(c.attrs.s ?? 0)] ? serialToDuration(Number(raw)) : dateStyle[Number(c.attrs.s ?? 0)] ? serialToIso(Number(raw), base1904) : String(Number(raw));
        // <v></v> with t="str" is a saved result too: the formula gives empty text.
        if (formula && v === '' && type === 'str' && child(c, 'v')) continue;
        if (formula && v === '') {
          uncached = true;
          open.push(col);
        }
        if (formula && (v === '' || formulas)) v = v === '' || formulas === 'only' ? `=${formula}` : `${v} (=${formula})`;
        chars += v.length;
        if (chars > 200_000_000) throw new Error('the cells hold more than 200 million characters, too many to open safely');
        if (v !== '') cells[col] = v;
      }
      if (cells.length) rows.push(open.length ? { n, cells, open } : { n, cells });
    }
    return { name: s.name, hidden: s.hidden, rows, merged: all(sheet, 'mergeCell').length, cells: true };
  });
  if (uncached) notes.push('cells shown as "=..." are formulas with no saved result; open and save the file in Excel to calculate them');
  if (zip.names().some((x) => /\/charts\/chart/.test(x))) notes.push('charts not shown');
  return { sheets, notes };
}

export function readXlsx(buf: Buffer, opts: ReadXlsxOptions = {}): { text: string; notes: string[] } {
  const { sheets, notes } = loadXlsx(buf, opts.formulas);
  return renderSheets(sheets, notes, opts);
}

export function renderSheets(sheets: SheetData[], notes: string[], opts: ReadXlsxOptions): { text: string; notes: string[] } {
  const picked = opts.sheet === undefined ? sheets : sheets.filter((s) => s.name.toLowerCase() === opts.sheet!.toLowerCase());
  if (!picked.length) throw new Error(`no sheet named "${opts.sheet}". Sheets: ${sheets.map((s) => s.name).join(', ')}`);
  const start = Math.max(1, opts.startRow ?? 1);
  const max = Math.max(1, opts.maxRows ?? 200);
  const out: string[] = [];
  for (const s of picked) {
    const label = `## Sheet: ${s.name}${s.hidden ? ' (hidden)' : ''}`;
    if (!s.cells) {
      out.push(`${label}\n(a chart or macro sheet, no cells)`);
      continue;
    }
    const { rows } = s;
    const shown = rows.filter((r) => r.n >= start).slice(0, max);
    if (!shown.length) {
      out.push(`${label}\n(${rows.length ? `no cells from row ${start} on; the last row is ${rows[rows.length - 1].n}` : 'empty'})`);
      continue;
    }
    // Columns that are empty in every shown row are left out; the letters say which ones are shown.
    const cols = [...new Set(shown.flatMap((r) => Object.keys(r.cells).map(Number)))].sort((a, b) => a - b);
    const table = pipeTable([['row', ...cols.map(colName)], ...shown.map((r) => [String(r.n), ...cols.map((c) => r.cells[c] ?? '')])]);
    const last = shown[shown.length - 1];
    const more = rows.filter((r) => r.n > last.n).length;
    out.push(`${label}\n${table}${more ? `\n(${more} more row(s): read again with sheet "${s.name}" and start_row ${last.n + 1})` : ''}`);
    if (s.merged) notes.push(`${s.name}: ${s.merged} merged range(s); the value sits in the top-left cell`);
  }
  return { text: out.join('\n\n'), notes };
}

const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

/** ISO date -> Excel serial day, or null when it is not a real date from 1 March 1900 on. */
export function isoToSerial(s: string): number | null {
  if (!/^\d{4}-\d\d-\d\d$/.test(s)) return null;
  const ms = Date.parse(`${s}T00:00:00Z`);
  if (Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== s) return null;
  const serial = ms / 86400000 + 25569;
  return serial >= 61 ? serial : null;
}

export function writeXlsx(sheets: SheetInput[], opts: { header?: boolean } = {}): Buffer {
  if (!Array.isArray(sheets) || !sheets.length) throw new Error('sheets must be a non-empty array of { name, rows }.');
  const header = opts.header !== false;
  const seen = new Set<string>();
  const parts = sheets.map((s, i) => {
    const name = typeof s?.name === 'string' && s.name.trim() ? s.name.trim() : `Sheet${i + 1}`;
    if (name.length > 31 || /[[\]:*?/\\]/.test(name) || /^'|'$/.test(name) || /^history$/i.test(name)) throw new Error(`Excel does not allow the sheet name "${name}" (at most 31 characters, none of [ ] : * ? / \\).`);
    if (seen.has(name.toLowerCase())) throw new Error(`two sheets are named "${name}".`);
    seen.add(name.toLowerCase());
    if (!Array.isArray(s.rows) || !s.rows.every(Array.isArray)) throw new Error(`rows of sheet "${name}" must be an array of arrays.`);
    if (s.rows.length > 1048576) throw new Error(`sheet "${name}" has more rows than Excel allows (1,048,576).`);
    const widths: number[] = [];
    const rows = s.rows.map((row, r) => {
      if (row.length > 16384) throw new Error(`sheet "${name}" has more columns than Excel allows (16,384).`);
      const cells = row.map((v, c) => {
        const ref = `${colName(c)}${r + 1}`;
        if (v === null || v === undefined || v === '') return '';
        const top = header && r === 0;
        const st = top ? ' s="1"' : '';
        widths[c] = Math.max(widths[c] ?? 0, Math.min(60, Math.max(...String(v).split('\n').map((x) => x.length))));
        if (typeof v === 'number') {
          if (!Number.isFinite(v)) throw new Error(`cell ${ref} of "${name}" is not a finite number.`);
          return `<c r="${ref}"${st}><v>${v}</v></c>`;
        }
        if (typeof v === 'boolean') return `<c r="${ref}"${st} t="b"><v>${v ? 1 : 0}</v></c>`;
        if (typeof v !== 'string') throw new Error(`cell ${ref} of "${name}" must be text, a number, true/false or null.`);
        if (v.length > 32767) throw new Error(`cell ${ref} of "${name}" is longer than Excel allows (32,767 characters).`);
        if (/^=./.test(v) && !top) return `<c r="${ref}"${st}><f>${esc(v.slice(1))}</f></c>`;
        const day = top ? null : isoToSerial(v);
        if (day !== null) return `<c r="${ref}" s="2"><v>${day}</v></c>`;
        const text = v.includes('\n') && !top ? ' s="3"' : st;
        return `<c r="${ref}"${text} t="inlineStr"><is><t xml:space="preserve">${esc(v)}</t></is></c>`;
      });
      return `<row r="${r + 1}">${cells.join('')}</row>`;
    });
    const cols = Array.from(widths, (w, c) => `<col min="${c + 1}" max="${c + 1}" width="${Math.max(9, (w ?? 0) + 3)}" customWidth="1"/>`).join('');
    const freeze = header && s.rows.length > 1 ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft"/>' : '';
    const xml = `${XML_HEAD}<worksheet xmlns="${MAIN}"><sheetViews><sheetView workbookViewId="0"${i === 0 ? ' tabSelected="1"' : ''}>${freeze}</sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/>${cols ? `<cols>${cols}</cols>` : ''}<sheetData>${rows.join('')}</sheetData></worksheet>`;
    return { name, xml };
  });
  const CT = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  return writeZip([
    ['[Content_Types].xml', `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${CT}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${CT}.styles+xml"/>${parts.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="${CT}.worksheet+xml"/>`).join('')}</Types>`],
    ['_rels/.rels', `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${XML_HEAD}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><bookViews><workbookView/></bookViews><sheets>${parts.map((p, i) => `<sheet name="${esc(p.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets><calcPr calcId="0" fullCalcOnLoad="1"/></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${parts.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${parts.length + 1}" Type="${REL}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `${XML_HEAD}<styleSheet xmlns="${MAIN}"><numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/></numFmts><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8EDF3"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`],
    ...parts.map((p, i): [string, string] => [`xl/worksheets/sheet${i + 1}.xml`, p.xml]),
  ]);
}
