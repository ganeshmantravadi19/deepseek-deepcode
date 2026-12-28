/** Word: .docx -> Markdown, and Markdown -> .docx. */
import { parseMarkdown, pipeTable, type Block, type Run } from './blocks.ts';
import { all, child, children, esc, isNode, parseXml, relations, textOf, XML_HEAD, type XNode } from './xml.ts';
import { writeZip, ZipFile } from './zip.ts';

/** Characters of the Wingdings and Symbol fonts that forms and lists use. */
const SYMBOLS: Record<string, string> = { 'wingdings:a8': '☐', 'wingdings:6f': '☐', 'wingdings:fe': '☑', 'wingdings:fd': '☒', 'wingdings:fc': '✔', 'wingdings:fb': '✘', 'wingdings:e0': '→', 'wingdings:df': '←', 'wingdings:a7': '▪', 'wingdings 2:52': '☑', 'wingdings 2:50': '✔', 'wingdings 2:a3': '☐', 'symbol:b7': '•', 'symbol:b0': '°', 'symbol:b1': '±', 'symbol:b3': '≥', 'symbol:a3': '≤', 'symbol:b9': '≠', 'symbol:bb': '≈', 'symbol:6d': 'μ', 'symbol:61': 'α', 'symbol:62': 'β', 'symbol:67': 'γ', 'symbol:64': 'δ', 'symbol:44': 'Δ', 'symbol:73': 'σ', 'symbol:53': 'Σ', 'symbol:70': 'π', 'symbol:57': 'Ω', 'symbol:ae': '→', 'symbol:d7': '⋅', 'symbol:b4': '×' };
function symbol(n: XNode): string {
  const code = parseInt(n.attrs.char ?? '', 16);
  if (!(code > 0)) return '';
  if (code < 0xe000 || code > 0xf8ff) return String.fromCodePoint(code);
  const low = (code & 0xff).toString(16);
  return SYMBOLS[`${(n.attrs.font ?? '').toLowerCase()}:${low}`] ?? `[symbol ${n.attrs.font ?? ''} ${low}]`;
}

/** List numbers as Word shows them: a, b … / i, ii … */
function listNumber(n: number, format: string): string {
  const letters = (x: number): string => String.fromCharCode(97 + ((x - 1) % 26)).repeat(Math.floor((x - 1) / 26) + 1);
  const roman = (x: number): string => ([[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']] as Array<[number, string]>).reduce((s, [v, r]) => {
    while (x >= v) {
      s += r;
      x -= v;
    }
    return s;
  }, '');
  if (n < 1 || n > 3999) return String(n);
  if (format === 'lowerLetter') return letters(n);
  if (format === 'upperLetter') return letters(n).toUpperCase();
  if (format === 'lowerRoman') return roman(n);
  if (format === 'upperRoman') return roman(n).toUpperCase();
  return String(n);
}

export function readDocx(buf: Buffer): { text: string; notes: string[] } {
  const zip = new ZipFile(buf);
  const main = Object.values(relations(zip.text('_rels/.rels'), '')).find((r) => /document\d*\.xml$/.test(r.target))?.target ?? 'word/document.xml';
  const xml = zip.text(main);
  if (xml === null) throw new Error('no Word document inside this file');
  const folder = main.slice(0, main.lastIndexOf('/'));
  const rels = relations(zip.text(`${folder}/_rels/${main.slice(folder.length + 1)}.rels`), folder);

  // Styles give heading levels and list membership; numbering gives bullet or number.
  interface Style { heading?: number; kind?: 'code' | 'quote'; numId?: string; level?: number; basedOn?: string }
  const styles: Record<string, Style> = {};
  for (const s of all(parseXml(zip.text(`${folder}/styles.xml`) ?? ''), 'style')) {
    const name = child(s, 'name')?.attrs.val ?? '';
    const pPr = child(s, 'pPr');
    const num = child(pPr, 'numPr');
    const outline = child(pPr, 'outlineLvl')?.attrs.val;
    const h = /^heading (\d)/i.exec(name);
    styles[s.attrs.styleId] = {
      heading: /^title$/i.test(name) ? 1 : h ? Number(h[1]) : outline !== undefined && Number(outline) < 6 ? Number(outline) + 1 : undefined,
      kind: /^(code|source code|html preformatted|plain text)$/i.test(name) ? 'code' : /quote$/i.test(name) ? 'quote' : undefined,
      numId: child(num, 'numId')?.attrs.val,
      level: Number(child(num, 'ilvl')?.attrs.val ?? 0),
      basedOn: child(s, 'basedOn')?.attrs.val,
    };
  }
  const styleOf = <K extends keyof Style>(id: string | undefined, key: K): Style[K] | undefined => {
    for (let n = 0; id && styles[id] && n < 20; n++, id = styles[id].basedOn) if (styles[id][key] !== undefined) return styles[id][key];
    return undefined;
  };
  const numbering = parseXml(zip.text(`${folder}/numbering.xml`) ?? '');
  const formats: Record<string, Record<string, string>> = {};
  for (const a of all(numbering, 'abstractNum')) formats[a.attrs.abstractNumId] = Object.fromEntries(children(a, 'lvl').map((l) => [l.attrs.ilvl, child(l, 'numFmt')?.attrs.val ?? 'decimal']));
  const starts: Record<string, Record<string, number>> = {};
  for (const a of all(numbering, 'abstractNum')) starts[a.attrs.abstractNumId] = Object.fromEntries(children(a, 'lvl').map((l) => [l.attrs.ilvl, Number(child(l, 'start')?.attrs.val ?? 1)]));
  const restart: Record<string, number> = {};
  for (const n of all(numbering, 'num')) for (const o of children(n, 'lvlOverride')) if (child(o, 'startOverride')) restart[`${n.attrs.numId}/${o.attrs.ilvl}`] = Number(child(o, 'startOverride')!.attrs.val);
  const abstractOf = Object.fromEntries(all(numbering, 'num').map((n) => [n.attrs.numId, child(n, 'abstractNumId')?.attrs.val ?? '']));

  let images = 0;
  let tracked = false;
  const used: string[] = [];
  const inline = (n: XNode): string => {
    let s = '';
    for (const k of children(n)) {
      if (k.name === 't') s += textOf(k);
      else if (k.name === 'tab') s += '\t';
      else if (k.name === 'br' || k.name === 'cr') s += k.attrs.type === 'page' ? '' : '\n';
      else if (k.name === 'noBreakHyphen') s += '-';
      else if (k.name === 'sym') s += symbol(k);
      else if (k.name === 'f' && child(k, 'num') && child(k, 'den')) s += `(${inline(child(k, 'num')!)})/(${inline(child(k, 'den')!)})`;
      else if (k.name === 'sSup' && child(k, 'sup')) s += `${inline(child(k, 'e') ?? k)}^(${inline(child(k, 'sup')!)})`;
      else if (k.name === 'sSub' && child(k, 'sub')) s += `${inline(child(k, 'e') ?? k)}_(${inline(child(k, 'sub')!)})`;
      else if (k.name === 'rad') s += `${inline(child(k, 'deg') ?? { name: '', attrs: {}, kids: [] })}√(${inline(child(k, 'e') ?? k)})`;
      else if (k.name === 'hyperlink') {
        const url = rels[k.attrs['r:id']]?.target;
        const label = inline(k);
        s += url && label && url !== label ? `[${label}](${url})` : label;
      } else if (k.name === 'footnoteReference' || k.name === 'endnoteReference') {
        const id = `${k.name === 'endnoteReference' ? 'e' : ''}${k.attrs.id}`;
        used.push(id);
        s += `[^${id}]`;
      } else if (k.name === 'drawing' || k.name === 'pict' || k.name === 'object') {
        const boxes = all(k, 'txbxContent');
        // Word stores each box twice (new and old format); the old copy is in Fallback.
        const old = all(k, 'Fallback').flatMap((f) => all(f, 'txbxContent'));
        const shown = boxes.filter((b) => !old.includes(b));
        if (boxes.length) s += '\n' + (shown.length ? shown : boxes.slice(0, 1)).map((b) => blocks(b).join('\n')).join('\n') + '\n';
        else {
          images++;
          const alt = all(k, 'docPr')[0]?.attrs.descr;
          s += alt ? `[image: ${alt}]` : '[image]';
        }
      } else if (k.name === 'del' || k.name === 'moveFrom') tracked = true;
      else if (['pPr', 'rPr', 'instrText', 'delText', 'Fallback', 'tcPr', 'sdtPr'].includes(k.name)) continue;
      else {
        if (k.name === 'ins') tracked = true;
        s += inline(k);
      }
    }
    return s;
  };

  const counters: Record<string, number[]> = {};
  const items = new Set<string>();
  const blocks = (n: XNode): string[] => {
    const out: string[] = [];
    let code = false;
    for (const k of children(n)) {
      if (k.name !== 'p') code = false;
      if (k.name === 'p') {
        const pPr = child(k, 'pPr');
        const style = child(pPr, 'pStyle')?.attrs.val;
        const kind = styleOf(style, 'kind');
        if (kind === 'code') {
          // Paragraphs in a code style that follow each other are one block.
          const line = inline(k);
          const prev = code ? out.pop()!.slice(0, -4) : '```';
          out.push(`${prev}\n${line}\n\`\`\``);
          code = true;
          continue;
        }
        code = false;
        const text = inline(k).replace(/[ \t]+$/gm, '').trim();
        if (!text) continue;
        const own = child(pPr, 'outlineLvl')?.attrs.val;
        const heading = own !== undefined && Number(own) < 6 ? Number(own) + 1 : styleOf(style, 'heading');
        const num = child(pPr, 'numPr');
        const numId = child(num, 'numId')?.attrs.val ?? styleOf(style, 'numId');
        if (heading) out.push(`${'#'.repeat(Math.min(6, heading))} ${text.replace(/\n+/g, ' ')}`);
        else if (numId && numId !== '0') {
          const level = Number(child(num, 'ilvl')?.attrs.val ?? styleOf(style, 'level') ?? 0);
          const c = (counters[numId] ??= []);
          c.length = Math.min(c.length, level + 1);
          c[level] = (c[level] ?? (restart[`${numId}/${level}`] ?? starts[abstractOf[numId]]?.[String(level)] ?? 1) - 1) + 1;
          const format = formats[abstractOf[numId]]?.[String(level)] ?? 'bullet';
          const bullet = format === 'bullet' || format === 'none';
          const item = (`${'   '.repeat(level)}${bullet ? '-' : `${listNumber(c[level], format)}.`} ${text.replace(/\n+/g, ' ')}`);
          items.add(item);
          out.push(item);
        } else out.push(kind === 'quote' ? text.replace(/^/gm, '> ') : text);
      } else if (k.name === 'tbl') {
        const rows = all(k, 'tr').filter((r) => !all(k, 'tbl').some((t) => all(t, 'tr').includes(r)));
        const cells = rows.map((r) =>
          [...children(r, 'tc'), ...children(r, 'sdt').flatMap((s) => all(s, 'tc'))].flatMap((c) => {
            const pr = child(c, 'tcPr');
            const merge = child(pr, 'vMerge');
            const text = merge && merge.attrs.val !== 'restart' ? '' : blocks(c).join('\n');
            return [text, ...Array<string>(Math.min(200, Math.max(0, Number(child(pr, 'gridSpan')?.attrs.val ?? 1) - 1))).fill('')];
          }),
        );
        out.push(pipeTable(cells));
      } else if (['sdt', 'sdtContent', 'ins', 'moveTo', 'customXml', 'smartTag', 'AlternateContent', 'Choice'].includes(k.name)) out.push(...blocks(k));
    }
    return out;
  };
  const body = blocks(child(child(parseXml(xml), 'document'), 'body') ?? { name: '', attrs: {}, kids: [] });
  // Consecutive list items stay together; everything else is separated by a blank line.
  const isItem = (s: string | undefined): boolean => !!s && /^\s*(-|(\d+|[a-z]+|[A-Z]+)\.) /.test(s) && items.has(s);
  let text = body.map((b, i) => (i === 0 ? '' : isItem(b) && isItem(body[i - 1]) ? '\n' : '\n\n') + b).join('');
  for (const [part, tag, mark] of [['footnotes', 'footnote', ''], ['endnotes', 'endnote', 'e']]) {
    for (const f of all(parseXml(zip.text(`${folder}/${part}.xml`) ?? ''), tag)) {
      if (used.includes(mark + f.attrs.id)) text += `\n\n[^${mark}${f.attrs.id}]: ${blocks(f).join(' ')}`;
    }
  }
  const notes: string[] = [];
  if (images) notes.push(`${images} image(s) not shown`);
  if (tracked) notes.push('tracked changes are shown as accepted');
  const comments = all(parseXml(zip.text(`${folder}/comments.xml`) ?? ''), 'comment').length;
  if (comments) notes.push(`${comments} comment(s) not shown`);
  const edges = new Set<string>();
  for (const n of zip.names()) {
    const m = new RegExp(`^${folder}/(header|footer)\\d*\\.xml$`).exec(n);
    const s = m ? blocks(all(parseXml(zip.text(n)!), m[1] === 'header' ? 'hdr' : 'ftr')[0] ?? parseXml('')).join(' / ') : '';
    if (s) edges.add(`[page ${m![1]}: ${s}]`);
  }
  if (edges.size) text += `\n\n${[...edges].join('\n')}`;
  return { text, notes };
}

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

export function writeDocx(markdown: string, opts: { title?: string; letter?: boolean } = {}): Buffer {
  const blocks = parseMarkdown(markdown);
  const links: string[] = [];
  const run = (r: Run, bold = false): string => {
    const pr =
      (r.link ? '<w:rStyle w:val="Hyperlink"/>' : '') +
      (r.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/>' : '') +
      (r.bold || bold ? '<w:b/>' : '') +
      (r.italic ? '<w:i/>' : '');
    const body = r.text.split('\n').map((t) => `<w:t xml:space="preserve">${esc(t)}</w:t>`).join('<w:br/>');
    const xml = `<w:r>${pr ? `<w:rPr>${pr}</w:rPr>` : ''}${body}</w:r>`;
    if (!r.link || !/^(https?:|mailto:)/i.test(r.link)) return xml;
    if (!links.includes(r.link)) links.push(r.link);
    return `<w:hyperlink r:id="rLink${links.indexOf(r.link) + 1}">${xml}</w:hyperlink>`;
  };
  const para = (pPr: string, inner: string): string => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}${inner}</w:p>`;
  const style = (s: string): string => `<w:pStyle w:val="${s}"/>`;
  const width = opts.letter ? 9360 : 9026; // text width in twentieths of a point, with 1-inch margins
  const orderedLists: string[] = [];
  const one = (b: Block): string => {
    if (b.type === 'heading') return para(style(`Heading${b.level}`), b.runs.map((r) => run(r)).join(''));
    if (b.type === 'para') return para('', b.runs.map((r) => run(r)).join(''));
    if (b.type === 'quote') return para(style('Quote'), b.runs.map((r) => run(r)).join(''));
    if (b.type === 'pagebreak') return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
    if (b.type === 'rule') return para('<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="BFBFBF"/></w:pBdr>', '');
    if (b.type === 'code') return b.lines.map((l) => para(style('Code'), run({ text: l }))).join('') + para('<w:spacing w:after="0"/>', '');
    if (b.type === 'item') {
      let id = 1;
      if (b.ordered) {
        const key = `${b.list}`;
        if (!orderedLists.includes(key)) orderedLists.push(key);
        id = orderedLists.indexOf(key) + 2;
      }
      return para(`${style('ListParagraph')}<w:numPr><w:ilvl w:val="${Math.min(8, b.level)}"/><w:numId w:val="${id}"/></w:numPr>`, b.runs.map((r) => run(r)).join(''));
    }
    // Table: column widths follow the content, within limits.
    const cols = b.align.length;
    const want = b.align.map((_, c) => Math.min(60, Math.max(6, ...b.rows.map((r) => r[c].map((x) => x.text).join('').length))));
    const sum = want.reduce((x, y) => x + y, 0);
    const grid = want.map((w) => Math.floor((w / sum) * width));
    const rows = b.rows.map((r, i) => {
      const cells = r.map((c, n) => {
        const jc = b.align[n] === 'left' ? '' : `<w:jc w:val="${b.align[n]}"/>`;
        return `<w:tc><w:tcPr><w:tcW w:w="${grid[n]}" w:type="dxa"/>${i === 0 ? '<w:shd w:val="clear" w:color="auto" w:fill="E8EDF3"/>' : ''}</w:tcPr>${para(`<w:spacing w:before="40" w:after="40"/>${jc}`, c.map((x) => run(x, i === 0)).join(''))}</w:tc>`;
      });
      return `<w:tr><w:trPr><w:cantSplit/>${i === 0 ? '<w:tblHeader/>' : ''}</w:trPr>${cells.join('')}</w:tr>`;
    });
    return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="${grid.reduce((x, y) => x + y, 0)}" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${Array.from({ length: cols }, (_, n) => `<w:gridCol w:w="${grid[n]}"/>`).join('')}</w:tblGrid>${rows.join('')}</w:tbl>${para('<w:spacing w:after="80"/>', '')}`;
  };
  const body = (opts.title ? para(style('Title'), run({ text: opts.title })) : '') + blocks.map(one).join('');
  const page = opts.letter ? '<w:pgSz w:w="12240" w:h="15840"/>' : '<w:pgSz w:w="11906" w:h="16838"/>';
  const document = `${XML_HEAD}<w:document ${W}><w:body>${body}<w:sectPr>${page}<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;

  const heading = (n: number, size: number): string =>
    `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${n < 3 ? 320 : 220}" w:after="80"/><w:outlineLvl w:val="${n - 1}"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3350"/><w:sz w:val="${size}"/></w:rPr></w:style>`;
  const border = (s: string): string => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`;
  const stylesXml = `${XML_HEAD}<w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="271" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="character" w:default="1" w:styleId="DefaultParagraphFont"><w:name w:val="Default Paragraph Font"/></w:style>
<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3350"/><w:sz w:val="48"/></w:rPr></w:style>
${[34, 28, 25, 23, 22, 22].map((s, i) => heading(i + 1, s)).join('\n')}
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="9DB2CC"/></w:pBdr><w:ind w:left="360"/></w:pPr><w:rPr><w:color w:val="44546A"/></w:rPr></w:style>
<w:style w:type="paragraph" w:customStyle="1" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F3F5F8"/><w:spacing w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:cs="Consolas"/><w:sz w:val="19"/></w:rPr></w:style>
<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:tblPr><w:tblBorders>${['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(border).join('')}</w:tblBorders></w:tblPr></w:style></w:styles>`;

  const level = (n: number, fmt: string, text: string): string => `<w:lvl w:ilvl="${n}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 + 360 * n}" w:hanging="360"/></w:pPr></w:lvl>`;
  const nine = Array.from({ length: 9 }, (_, n) => n);
  // A list can mix bullets and numbers by level, and start at any number.
  const abstracts = orderedLists.map((key, i) => {
    const items = blocks.filter((b) => b.type === 'item' && String(b.list) === key) as Array<Extract<Block, { type: 'item' }>>;
    const start = (n: number): number => items.find((b) => b.ordered && b.level === n)?.number ?? 1;
    return `<w:abstractNum w:abstractNumId="${i + 1}"><w:multiLevelType w:val="multilevel"/>${nine.map((n) => level(n, ['decimal', 'lowerLetter', 'lowerRoman'][n % 3], `%${n + 1}.`).replace('<w:start w:val="1"/>', `<w:start w:val="${start(n)}"/>`)).join('')}</w:abstractNum>`;
  });
  const numberingXml = `${XML_HEAD}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${nine.map((n) => level(n, 'bullet', ['•', '–', '▪'][n % 3])).join('')}</w:abstractNum>${abstracts.join('')}<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${orderedLists.map((_, i) => `<w:num w:numId="${i + 2}"><w:abstractNumId w:val="${i + 1}"/></w:num>`).join('')}</w:numbering>`;

  const CT = 'application/vnd.openxmlformats-officedocument.wordprocessingml';
  return writeZip([
    ['[Content_Types].xml', `${XML_HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="${CT}.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="${CT}.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="${CT}.numbering+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`],
    ['_rels/.rels', `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`],
    ['docProps/core.xml', `${XML_HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(opts.title ?? '')}</dc:title><dc:creator>deepcode</dc:creator></cp:coreProperties>`],
    ['word/document.xml', document],
    ['word/_rels/document.xml.rels', `${XML_HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${REL}/numbering" Target="numbering.xml"/>${links.map((l, i) => `<Relationship Id="rLink${i + 1}" Type="${REL}/hyperlink" Target="${esc(l)}" TargetMode="External"/>`).join('')}</Relationships>`],
    ['word/styles.xml', stylesXml],
    ['word/numbering.xml', numberingXml],
  ]);
}
