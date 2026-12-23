/** Markdown -> simple blocks, shared by the Word and PDF writers. */
export interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  link?: string;
}
export type Align = 'left' | 'center' | 'right';
export type Block =
  | { type: 'heading'; level: number; runs: Run[] }
  | { type: 'para'; runs: Run[] }
  | { type: 'quote'; runs: Run[] }
  | { type: 'item'; ordered: boolean; level: number; number: number; list: number; runs: Run[] }
  | { type: 'code'; lines: string[] }
  | { type: 'table'; align: Align[]; rows: Run[][][] }
  | { type: 'rule' }
  | { type: 'pagebreak' };

export function parseInline(src: string, base: Omit<Run, 'text'> = {}): Run[] {
  const out: Run[] = [];
  let plain = '';
  const flush = (): void => {
    if (plain) out.push({ ...base, text: plain });
    plain = '';
  };
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    let m: RegExpExecArray | null;
    if ((m = /^\\([\\`*_{}[\]()#+\-.!|<>~])/.exec(rest))) plain += m[1];
    else if ((m = /^(`+)([^]*?[^`])\1(?!`)/.exec(rest))) {
      flush();
      out.push({ ...base, text: m[2].replace(/^ (.*) $/, '$1'), code: true });
    } else if ((m = /^!\[([^\]]*)\]\(([^)\s]+)[^)]*\)/.exec(rest))) plain += m[1] ? `[image: ${m[1]}]` : '[image]';
    else if ((m = /^\[((?:[^[\]]|\[[^\]]*\])+)\]\(<?([^)\s>]+)>?(?:\s+"[^"]*")?\)/.exec(rest))) {
      flush();
      out.push(...parseInline(m[1], { ...base, link: m[2] }));
    } else if ((m = /^<(https?:\/\/[^>\s]+)>/.exec(rest))) {
      flush();
      out.push({ ...base, text: m[1], link: m[1] });
    } else if ((m = /^<br\s*\/?>/i.exec(rest))) plain += '\n';
    else if ((m = /^\*\*\*(?=\S)([^]+?)(?<=\S)\*\*\*/.exec(rest))) {
      flush();
      out.push(...parseInline(m[1], { ...base, bold: true, italic: true }));
    } else if ((m = /^\*\*(?=\S)([^]+?)(?<=\S)\*\*(?!\*)/.exec(rest)) || (!/\w$/.test(src.slice(0, i)) && (m = /^__(?=\S)([^]+?)(?<=\S)__(?!\w)/.exec(rest)))) {
      flush();
      out.push(...parseInline(m[1], { ...base, bold: true }));
    } else if ((m = /^\*(?=[^\s*])([^]+?)(?<=[^\s*])\*(?!\*)/.exec(rest)) || (!/\w$/.test(src.slice(0, i)) && (m = /^_(?=[^\s_])([^]+?)(?<=[^\s_])_(?!\w)/.exec(rest)))) {
      flush();
      out.push(...parseInline(m[1], { ...base, italic: true }));
    } else {
      m = /^[^\\`*_![<]+|^[^]/.exec(rest);
      plain += m![0];
    }
    i += m![0].length;
  }
  flush();
  return out;
}

export function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let code = false;
  const s = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') {
      cell += '|';
      i++;
    } else if (s[i] === '|' && !code) {
      cells.push(cell.trim());
      cell = '';
    } else {
      if (s[i] === '`') code = !code;
      cell += s[i];
    }
  }
  cells.push(cell.trim());
  return cells;
}

const SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;

export function parseMarkdown(md: string): Block[] {
  const lines = md.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n');
  const out: Block[] = [];
  let list = 0;
  let indents: number[] = [];
  let counts: number[] = [];
  let i = 0;
  const isTable = (n: number): boolean => lines[n].includes('|') && n + 1 < lines.length && lines[n + 1].includes('-') && SEPARATOR.test(lines[n + 1]) && splitRow(lines[n]).length === splitRow(lines[n + 1]).length;
  const starts = (n: number): boolean => /^\s{0,3}(#{1,6}\s|>|```|~~~)/.test(lines[n]) || RULE.test(lines[n]) || ITEM.test(lines[n]) || isTable(n) || /^\s*(\\newpage|<!--\s*pagebreak\s*-->)\s*$/i.test(lines[n]);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const item = RULE.test(line) ? null : ITEM.exec(line);
    if (!item) indents = [];
    let m: RegExpExecArray | null;
    if (/^\s*(\\newpage|<!--\s*pagebreak\s*-->)\s*$/i.test(line)) {
      out.push({ type: 'pagebreak' });
      i++;
    } else if ((m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
      out.push({ type: 'heading', level: m[1].length, runs: parseInline(m[2]) });
      i++;
    } else if ((m = /^\s*(```+|~~~+)/.exec(line))) {
      const fence = m[1];
      const code: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) code.push(lines[i++]);
      i++;
      out.push({ type: 'code', lines: code });
    } else if (RULE.test(line)) {
      out.push({ type: 'rule' });
      i++;
    } else if (item) {
      const indent = item[1].length;
      if (!indents.length) list++;
      while (indents.length && indent < indents[indents.length - 1]) indents.pop();
      if (!indents.length || indent > indents[indents.length - 1] + 1) {
        indents.push(indent);
        counts[indents.length - 1] = 0;
      }
      const level = indents.length - 1;
      const ordered = /\d/.test(item[2]);
      counts = counts.slice(0, level + 1);
      counts[level] = counts[level] ? counts[level] + 1 : ordered ? parseInt(item[2], 10) : 1;
      let text = item[3].replace(/^\[ \]\s/, '☐ ').replace(/^\[x\]\s/i, '☑ ');
      i++;
      while (i < lines.length && lines[i].trim() && !starts(i)) text += ' ' + lines[i++].trim();
      out.push({ type: 'item', ordered, level, number: counts[level], list, runs: parseInline(text) });
      // A blank line between items does not end the list.
      let j = i;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j < lines.length && ITEM.test(lines[j]) && !RULE.test(lines[j])) i = j;
      else indents = [];
    } else if (isTable(i)) {
      const align = splitRow(lines[i + 1]).map((c): Align => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : 'left'));
      const rows = [splitRow(line)];
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) rows.push(splitRow(lines[i++]));
      out.push({ type: 'table', align, rows: rows.map((r) => align.map((_, c) => parseInline(r[c] ?? ''))) });
    } else {
      const quote = /^\s*>/.test(line);
      let text = '';
      do {
        const l = lines[i++];
        text += l.replace(quote ? /^\s*>\s?/ : /^\s+/, '').replace(/ {2,}$|\\$/, '\n').replace(/([^\n])$/, '$1 ');
      } while (i < lines.length && lines[i].trim() && (quote ? /^\s*>/.test(lines[i]) : !starts(i)));
      out.push({ type: quote ? 'quote' : 'para', runs: parseInline(text.trim()) });
    }
  }
  return out;
}

/** Rows as a Markdown pipe table. */
export function pipeTable(rows: string[][]): string {
  const width = Math.max(0, ...rows.map((r) => r.length));
  if (!width) return '';
  const cell = (s: string | undefined): string => (s ?? '').trim().replace(/\|/g, '\\|').replace(/\s*\n\s*/g, '<br>');
  const line = (r: string[]): string => `| ${Array.from({ length: width }, (_, i) => cell(r[i])).join(' | ')} |`;
  return [line(rows[0]), `|${' --- |'.repeat(width)}`, ...rows.slice(1).map(line)].join('\n');
}
