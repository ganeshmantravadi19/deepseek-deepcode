/** Markdown -> PDF, with the standard fonts every PDF reader has. */
import { deflateSync } from 'node:zlib';
import { parseMarkdown, type Run } from './blocks.ts';
import { COURIER, encodeWinAnsi, HELVETICA, HELVETICA_BOLD } from './pdf-fonts.ts';

interface Word {
  text: string; // Windows-1252 bytes
  font: number;
  width: number;
  space: number; // width of the space before it
  link?: string;
}
type Line = Word[];

const FONTS = ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique', 'Courier'];
const WIDTHS = [HELVETICA, HELVETICA_BOLD, HELVETICA, HELVETICA_BOLD, COURIER];
const INK = '0.13 0.13 0.15';
const HEAD = '0.12 0.20 0.31';

function widthOf(s: string, font: number, size: number): number {
  let w = 0;
  for (let i = 0; i < s.length; i++) w += WIDTHS[font][s.charCodeAt(i)];
  return (w * size) / 1000;
}

const num = (n: number): string => String(Math.round(n * 100) / 100);
const lit = (s: string): string => `(${s.replace(/[\\()]/g, '\\$&')})`;

export function writePdf(markdown: string, opts: { title?: string; letter?: boolean } = {}): Buffer {
  const [W, H] = opts.letter ? [612, 792] : [595.28, 841.89];
  const M = 64;
  const missing = new Set<string>();
  const enc = (s: string): string => encodeWinAnsi(s, missing);
  const pages: Array<{ ops: string[]; links: string[] }> = [];
  let page = { ops: [] as string[], links: [] as string[] };
  let y = 0;
  const newPage = (): void => {
    page = { ops: [], links: [] };
    pages.push(page);
    y = H - M;
  };
  newPage();
  const need = (h: number): void => {
    if (y - h < M && y < H - M) newPage();
  };

  const wrap = (runs: Run[], size: number, width: number, bold = false): Line[] => {
    const lines: Line[] = [[]];
    let x = 0;
    let gap = 0;
    let glue = false; // the next piece continues the same word in another style
    const put = (text: string, font: number, link?: string): void => {
      const w = widthOf(text, font, size);
      if (!glue && lines[lines.length - 1].length && x + gap + w > width) {
        lines.push([]);
        x = 0;
        gap = 0;
      }
      if (w > width) {
        // A word longer than the line is broken.
        let part = '';
        for (const c of text) {
          if (part && x + gap + widthOf(part + c, font, size) > width) {
            lines[lines.length - 1].push({ text: part, font, width: widthOf(part, font, size), space: gap, link });
            lines.push([]);
            x = 0;
            gap = 0;
            part = '';
          }
          part += c;
        }
        text = part;
      }
      const w2 = widthOf(text, font, size);
      lines[lines.length - 1].push({ text, font, width: w2, space: lines[lines.length - 1].length ? gap : 0, link });
      x += gap + w2;
      gap = 0;
    };
    for (const r of runs) {
      const font = r.code ? 4 : (r.bold || bold ? 1 : 0) + (r.italic ? 2 : 0);
      r.text.split('\n').forEach((part, i) => {
        if (i) {
          lines.push([]);
          x = gap = 0;
          glue = false;
        }
        for (const tok of enc(part).split(/( +)/)) {
          if (!tok) continue;
          if (tok[0] === ' ') {
            if (x) gap = widthOf(' ', font, size);
            glue = false;
          } else {
            put(tok, font, r.link);
            glue = true;
          }
        }
      });
    }
    return lines;
  };

  /** Draw one line with its baseline at `base`. */
  const draw = (line: Line, x: number, base: number, size: number, color = INK): void => {
    for (let i = 0; i < line.length; i++) {
      const w = line[i];
      x += w.space;
      const url = w.link && /^(https?:|mailto:)/i.test(w.link) ? w.link : undefined;
      // The space is part of the string, so copying text out of the PDF keeps it.
      const next = line[i + 1];
      const text = w.text + (next?.space ? ' ' : '');
      page.ops.push(`BT /F${w.font} ${num(size)} Tf ${url ? '0.02 0.39 0.76' : color} rg ${num(x)} ${num(base)} Td ${lit(text)} Tj ET`);
      if (url) page.links.push(`<< /Type /Annot /Subtype /Link /Rect [${num(x)} ${num(base - 2)} ${num(x + w.width)} ${num(base + size)}] /Border [0 0 0] /A << /S /URI /URI ${lit(encodeURI(url).replace(/%25/g, '%'))} >> >>`);
      x += w.width;
    }
  };
  const lines = (ls: Line[], x: number, size: number, lead: number, color = INK): void => {
    for (const l of ls) {
      need(lead);
      draw(l, x, y - size, size, color);
      y -= lead;
    }
  };
  const rect = (x: number, top: number, w: number, h: number, fill: string): void => void page.ops.push(`${fill} rg ${num(x)} ${num(top - h)} ${num(w)} ${num(h)} re f`);

  const width = W - 2 * M;
  if (opts.title) {
    lines(wrap([{ text: opts.title }], 22, width, true), M, 22, 27, HEAD);
    y -= 10;
  }
  let last = '';
  for (const b of parseMarkdown(markdown)) {
    if (last === 'item' && b.type !== 'item') y -= 5;
    last = b.type;
    if (b.type === 'pagebreak') newPage();
    else if (b.type === 'heading') {
      const size = [18, 15, 13, 11.5, 11, 11][b.level - 1];
      const ls = wrap(b.runs, size, width, true);
      if (y < H - M) y -= size * 0.7;
      need(ls.length * size * 1.25 + 40); // keep a heading with the text after it
      lines(ls, M, size, size * 1.25, HEAD);
      y -= 5;
    } else if (b.type === 'para') {
      lines(wrap(b.runs, 10.5, width), M, 10.5, 15);
      y -= 7;
    } else if (b.type === 'quote') {
      for (const l of wrap(b.runs, 10.5, width - 16)) {
        need(15);
        rect(M, y + 1, 2.5, 15, '0.62 0.70 0.80');
        draw(l, M + 14, y - 10.5, 10.5, '0.27 0.33 0.42');
        y -= 15;
      }
      y -= 7;
    } else if (b.type === 'item') {
      const x = M + 16 + 18 * b.level;
      const mark = enc(b.ordered ? `${b.number}.` : b.level % 2 ? '–' : '•');
      need(15);
      const w = widthOf(mark, 0, 10.5);
      draw([{ text: mark, font: 0, width: w, space: 0 }], x - 5 - w, y - 10.5, 10.5);
      lines(wrap(b.runs, 10.5, W - M - x), x, 10.5, 15);
      y -= 3;
    } else if (b.type === 'rule') {
      need(14);
      rect(M, y - 5, width, 0.7, '0.75 0.75 0.75');
      y -= 14;
    } else if (b.type === 'code') {
      const max = Math.floor((width - 16) / 5.4);
      const rows = b.lines.flatMap((l) => {
        const t = enc(l);
        return t.length <= max ? [t] : (t.match(new RegExp(`[^]{1,${max}}`, 'g')) ?? ['']);
      });
      for (const t of rows) {
        need(12);
        rect(M, y + 1, width, 12.2, '0.95 0.96 0.97');
        if (t) page.ops.push(`BT /F4 9 Tf ${INK} rg ${num(M + 8)} ${num(y - 8.5)} Td ${lit(t)} Tj ET`);
        y -= 12;
      }
      y -= 8;
    } else if (b.type === 'table') {
      const size = b.align.length > 6 ? 8 : 9.5;
      const lead = size * 1.3;
      const pad = 5;
      const natural = b.align.map((_, c) => Math.max(...b.rows.map((r) => Math.max(...wrap(r[c], size, 1e6, true).map((l) => l.reduce((s, w) => s + w.space + w.width, 0))))) + 2 * pad + 1);
      const longest = b.align.map((_, c) => Math.min(width / 3, Math.max(...b.rows.map((r) => Math.max(0, ...wrap(r[c], size, 1e6, true).flat().map((w) => w.width)))) + 2 * pad + 1));
      let cols = natural;
      const total = natural.reduce((s, w) => s + w, 0);
      if (total > width) {
        // Every column keeps room for its longest word; the rest is shared by need.
        const floor = longest.reduce((s, w) => s + w, 0);
        const extra = natural.map((w, i) => Math.max(0, w - longest[i]));
        const sum = extra.reduce((s, w) => s + w, 0) || 1;
        cols = floor >= width ? longest.map((w) => (w * width) / floor) : longest.map((w, i) => w + ((width - floor) * extra[i]) / sum);
      }
      const row = (i: number): void => {
        const cells = b.rows[i].map((r, c) => wrap(r, size, cols[c] - 2 * pad, i === 0));
        const count = Math.max(...cells.map((c) => c.length));
        const fits = Math.max(1, Math.floor((H - 2 * M - 40) / lead));
        for (let from = 0; from < count; from += fits) {
          const n = Math.min(fits, count - from);
          const h = n * lead + 2 * pad - 2;
          if (y - h < M && y < H - M) {
            newPage();
            if (i > 0) row(0);
          }
          let x = M;
          if (i === 0) rect(M, y, cols.reduce((s, w) => s + w, 0), h, '0.91 0.93 0.95');
          cells.forEach((ls, c) => {
            ls.slice(from, from + n).forEach((l, k) => {
              const w = l.reduce((s, z) => s + z.space + z.width, 0);
              const free = cols[c] - 2 * pad - w;
              draw(l, x + pad + (b.align[c] === 'right' ? free : b.align[c] === 'center' ? free / 2 : 0), y - pad - size + 1.5 - k * lead, size);
            });
            page.ops.push(`0.75 G 0.5 w ${num(x)} ${num(y - h)} ${num(cols[c])} ${num(h)} re S`);
            x += cols[c];
          });
          y -= h;
        }
      };
      need(3 * lead + 3 * pad);
      b.rows.forEach((_, i) => row(i));
      y -= 12;
    }
  }
  if (missing.size) {
    const list = [...missing];
    throw new Error(`the standard PDF fonts cannot draw ${list.length} of the characters used: ${list.slice(0, 20).join(' ')}. Write a .docx instead (it handles every script), or use plain characters`);
  }

  // Objects: 1 catalog, 2 page tree, 3-7 fonts, 8 info, then content + page (+ links) for each page.
  const objs: Buffer[] = [];
  const add = (s: string | Buffer): number => objs.push(typeof s === 'string' ? Buffer.from(s, 'latin1') : s);
  const kids = pages.map((_, i) => 10 + 2 * i);
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Count ${pages.length} /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] >>`);
  for (const f of FONTS) add(`<< /Type /Font /Subtype /Type1 /BaseFont /${f} /Encoding /WinAnsiEncoding >>`);
  add(`<< /Producer (deepcode) /Title <FEFF${Buffer.from(opts.title ?? '', 'utf16le').swap16().toString('hex')}> >>`);
  pages.forEach((p, i) => {
    if (pages.length > 1) {
      const t = `${i + 1} / ${pages.length}`;
      p.ops.push(`BT /F0 8.5 Tf 0.45 g ${num((W - widthOf(t, 0, 8.5)) / 2)} 34 Td ${lit(t)} Tj ET`);
    }
    const z = deflateSync(Buffer.from(p.ops.join('\n'), 'latin1'));
    add(Buffer.concat([Buffer.from(`<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`), z, Buffer.from('\nendstream')]));
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Contents ${9 + 2 * i} 0 R /Resources << /Font << ${FONTS.map((_, f) => `/F${f} ${3 + f} 0 R`).join(' ')} >> >>${p.links.length ? ` /Annots [${p.links.join(' ')}]` : ''} >>`);
  });
  const chunks = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let pos = chunks[0].length;
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    const c = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')]);
    offsets.push(pos);
    chunks.push(c);
    pos += c.length;
  });
  chunks.push(Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R /Info 8 0 R >>\nstartxref\n${pos}\n%%EOF\n`));
  return Buffer.concat(chunks);
}
