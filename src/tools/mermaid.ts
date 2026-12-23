/**
 * Mermaid diagram tools (local, no network):
 *   mermaid_check  — static lint for Mermaid source (diagram type, balance, common pitfalls)
 *   mermaid_create — lint, then write a .mmd file (or a fenced block inside .md) with approval
 */
import fs from 'node:fs';
import path from 'node:path';
import { summarizeDiff } from '../diff.ts';
import { ToolError, type ToolDef, type ToolPreview } from './types.ts';

export interface MermaidIssue {
  line: number;
  level: 'error' | 'warn' | 'info';
  message: string;
}

export interface MermaidLint {
  ok: boolean;
  type: string;
  issues: MermaidIssue[];
}

const FLOW_START = /^(flowchart|graph)\s+(TB|TD|BT|RL|LR)\b/;
const KNOWN_START: Array<[RegExp, string]> = [
  [FLOW_START, 'flowchart'],
  [/^sequenceDiagram\b/, 'sequenceDiagram'],
  [/^classDiagram(-v2)?\b/, 'classDiagram'],
  [/^stateDiagram(-v2)?\b/, 'stateDiagram'],
  [/^erDiagram\b/, 'erDiagram'],
  [/^gantt\b/, 'gantt'],
  [/^pie\b/, 'pie'],
  [/^journey\b/, 'journey'],
  [/^mindmap\b/, 'mindmap'],
  [/^timeline\b/, 'timeline'],
  [/^quadrantChart\b/, 'quadrantChart'],
  [/^gitGraph\b/, 'gitGraph'],
  [/^xychart-beta\b/, 'xychart-beta'],
  [/^sankey-beta\b/, 'sankey-beta'],
  [/^requirementDiagram\b/, 'requirementDiagram'],
  [/^C4(Context|Container|Component|Dynamic|Deployment)\b/, 'C4'],
  [/^block-beta\b/, 'block-beta'],
  [/^packet-beta\b/, 'packet-beta'],
  [/^architecture-beta\b/, 'architecture-beta'],
];

const SEQ_LINE = /^(participant|actor|create|destroy|note\s+(left of|right of|over)|loop|alt|else|opt|par|and|critical|option|break|rect|end|activate|deactivate|autonumber|box|link|links|properties|details|title|accTitle|accDescr|%%|--)/i;
const SEQ_ARROW = /^[^\s:]+(?:->>|-->>|->|-->|-x|--x|-\)|--\)|<<->>|<<-->>)[^\s:]*\s*:?/;

function stripQuotes(s: string): string {
  return s.replace(/"[^"]*"/g, '""').replace(/`[^`]*`/g, '``');
}

export function lintMermaid(source: string): MermaidLint {
  const issues: MermaidIssue[] = [];
  const raw = source.replace(/\r\n?/g, '\n');
  const lines = raw.split('\n');
  const firstIdx = lines.findIndex((l) => l.trim() !== '' && !l.trim().startsWith('%%'));
  if (firstIdx === -1) return { ok: false, type: 'unknown', issues: [{ line: 1, level: 'error', message: 'Diagram is empty.' }] };
  const first = lines[firstIdx].trim();
  if (first.startsWith('---')) {
    // YAML frontmatter (config): skip to closing ---
    let end = -1;
    for (let i = firstIdx + 1; i < lines.length; i++) if (lines[i].trim() === '---') { end = i; break; }
    if (end === -1) return { ok: false, type: 'unknown', issues: [{ line: firstIdx + 1, level: 'error', message: 'Unterminated YAML frontmatter (add a closing ---).' }] };
    return lintMermaid(lines.slice(end + 1).join('\n'));
  }
  const hit = KNOWN_START.find(([re]) => re.test(first));
  if (!hit) {
    return {
      ok: false,
      type: 'unknown',
      issues: [{ line: firstIdx + 1, level: 'error', message: `Unrecognised diagram header "${first.slice(0, 40)}". Start with e.g. "flowchart TD", "sequenceDiagram", "classDiagram", "stateDiagram-v2", "erDiagram", "gantt", "pie", "mindmap".` }],
    };
  }
  const type = hit[1];
  if (lines.length > 600) issues.push({ line: 1, level: 'warn', message: `Diagram has ${lines.length} lines; very large Mermaid diagrams become unreadable — split or simplify.` });
  if (raw.includes('\t')) issues.push({ line: 1, level: 'warn', message: 'Tabs found; use spaces for indentation.' });

  let subgraphs = 0;
  let ends = 0;
  let braces = 0;
  let brackets = 0;
  let parens = 0;
  let flowSubOpen = 0; // flowcharts may use "subgraph x" ... "end" or "subgraph x[...]" ... "end"

  for (let i = firstIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (!t || t.startsWith('%%')) continue;
    const ln = i + 1;
    const clean = stripQuotes(t);

    if (type === 'flowchart') {
      if (/^subgraph\b/.test(t)) {
        subgraphs++;
        flowSubOpen++;
      }
      if (t === 'end') {
        ends++;
        if (flowSubOpen > 0) flowSubOpen--;
        else issues.push({ line: ln, level: 'warn', message: '"end" without a matching "subgraph" (or "end" used as a node id, which is reserved — rename the node).' });
      }
      // Unquoted parentheses inside [] or {} labels confuse the parser in some versions.
      const labelRe = /(?:\[|\{|\()([^\]\})"]*\([^\]\})"]*)(?:\]|\}|\))/g;
      let m: RegExpExecArray | null;
      while ((m = labelRe.exec(clean)) !== null) {
        if (/[()]/.test(m[1]) && !/\["|\[`/.test(m[0]) && !/^\(\(/.test(m[0])) {
          issues.push({ line: ln, level: 'warn', message: 'Label contains parentheses/brackets without quotes; wrap it in double quotes, e.g. A["Text (detail)"].' });
          break;
        }
      }
      if (/-->|==>|-\.->|---/.test(t) && /(^|\s)end(\s|$|-)/.test(clean) && !/^end\b/.test(t)) {
        issues.push({ line: ln, level: 'warn', message: '"end" is a reserved word and cannot be a plain node id — use e.g. endNode or wrap the id in quotes.' });
      }
      if (/--\s+[^-|>]+?\s+-->/.test(t)) issues.push({ line: ln, level: 'warn', message: 'Edge label syntax `-- text -->` is error-prone; prefer `-->|text|`.' });
    } else if (type === 'sequenceDiagram') {
      if (!SEQ_LINE.test(t) && !SEQ_ARROW.test(t)) {
        issues.push({ line: ln, level: 'warn', message: `Unrecognised sequence-diagram line: "${t.slice(0, 50)}". Expected participant/note/loop/alt/opt/par/rect/activate or a message like A->>B: text.` });
      }
    } else if (type === 'erDiagram') {
      if (!/^(\w+\s*(\|\||\|o|o\||o\{|\}\||\}\o|\}o|\|\{|\o\{)\s*(--|\.\.)\s*(\|\||\|o|o\||o\{|\}\||\}\o|\}o|\|\{|\o\{)\s*\w+(\s*:\s*.+)?|^\w+\s*\{|^\}\s*$|^[A-Z_][A-Z0-9_]*\s+\w+)/.test(t)) {
        issues.push({ line: ln, level: 'warn', message: `Unrecognised ER line: "${t.slice(0, 50)}". Relationships look like CUSTOMER ||--o{ ORDER : places.` });
      }
    } else if (type === 'gantt') {
      if (/:\s*$/.test(t) || /;\s*$/.test(t)) issues.push({ line: ln, level: 'warn', message: 'Gantt task line looks incomplete (missing task name after the colon).' });
    }

    if (!/^%%/.test(t)) {
      // Generic bracket balance outside quotes (ignore HTML entities and parentheses in titles for non-flowchart diagrams).
      let inQ = false;
      for (let k = 0; k < clean.length; k++) {
        const ch = clean[k];
        if (ch === '"') inQ = !inQ;
        if (inQ) continue;
        if (ch === '{') braces++;
        else if (ch === '}') braces--;
        else if (ch === '[') brackets++;
        else if (ch === ']') brackets--;
        else if (ch === '(') parens++;
        else if (ch === ')') parens--;
      }
      if (braces < 0 || brackets < 0 || parens < 0) {
        issues.push({ line: ln, level: 'error', message: 'Unbalanced closing bracket on this line.' });
        braces = Math.max(0, braces);
        brackets = Math.max(0, brackets);
        parens = Math.max(0, parens);
      }
    }
  }
  if (flowSubOpen > 0) issues.push({ line: lines.length, level: 'error', message: `${flowSubOpen} subgraph block(s) not closed with "end".` });
  if (type === 'flowchart' && subgraphs !== ends && flowSubOpen === 0) {
    // already covered by the per-line warning; skip generic check
  }
  if (braces > 0 || brackets > 0 || parens > 0) issues.push({ line: lines.length, level: 'error', message: 'Unbalanced brackets at end of diagram (check [], {}, () pairs and quotes).' });

  const ok = !issues.some((x) => x.level === 'error');
  return { ok, type, issues };
}

function formatLint(r: MermaidLint, source: string): string {
  const errors = r.issues.filter((i) => i.level === 'error').length;
  const warns = r.issues.filter((i) => i.level === 'warn').length;
  const lines = [`Mermaid ${r.type} — ${errors} error${errors === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'} (${source.split(/\r?\n/).length} lines)`];
  for (const i of r.issues) lines.push(`  line ${i.line} [${i.level.toUpperCase()}] ${i.message}`);
  if (!r.issues.length) lines.push('  No issues found.');
  return lines.join('\n');
}

interface CheckArgs {
  source: string;
}

export const mermaidCheckTool: ToolDef<CheckArgs> = {
  name: 'mermaid_check',
  description:
    'Statically lint Mermaid diagram source (no rendering, no network): verifies the diagram header (flowchart/graph, sequenceDiagram, classDiagram, stateDiagram, erDiagram, gantt, pie, mindmap, ...), bracket/quote balance, unclosed subgraphs, unquoted parentheses in flowchart labels, reserved "end" node ids, edge-label syntax and basic per-type line shapes. Returns line-numbered errors and warnings.',
  parameters: {
    type: 'object',
    properties: {
      source: { type: 'string', description: 'Mermaid source text, starting with the diagram header line.' },
    },
    required: ['source'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.source ?? '').split('\n')[0].slice(0, 50),
  async execute(args) {
    if (typeof args.source !== 'string' || !args.source.trim()) throw new ToolError('source must be a non-empty string.');
    const r = lintMermaid(args.source);
    const errors = r.issues.filter((i) => i.level === 'error').length;
    const warns = r.issues.filter((i) => i.level === 'warn').length;
    return { content: formatLint(r, args.source), display: `mermaid_check · ${r.type} · ${errors} errors · ${warns} warnings`, ok: true };
  },
};

interface CreateArgs {
  path: string;
  diagram: string;
  title?: string;
  embed?: boolean;
}

export const mermaidCreateTool: ToolDef<CreateArgs> = {
  name: 'mermaid_create',
  description:
    'Lint and write a Mermaid diagram to a file inside the working directory (asks for approval with a preview). Writes raw Mermaid source to a .mmd file, or — when "embed" is true (default when the path ends in .md) — a Markdown file with an optional "# title" heading and a ```mermaid fenced block. Returns a fenced mermaid snippet for chat messages. Use mermaid_check first for large diagrams.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Output file (.mmd for raw source, .md for an embedded fenced block).' },
      diagram: { type: 'string', description: 'Mermaid source starting with the diagram header (e.g. "flowchart TD").' },
      title: { type: 'string', description: 'Optional title (Markdown heading for .md files; comment for .mmd).' },
      embed: { type: 'boolean', description: 'Embed as a ```mermaid fence in Markdown (default true for .md paths, false otherwise).' },
    },
    required: ['path', 'diagram'],
  },
  kind: 'write',
  confirm: true,
  summarize: (a) => `${a.path} · ${String(a.diagram ?? '').split('\n')[0].slice(0, 40)}`,
  async preview(args, rt) {
    if (typeof args.path !== 'string' || !args.path.trim()) throw new ToolError('path must be a non-empty string.');
    const abs = path.resolve(rt.cwd, args.path);
    const rel = path.relative(rt.cwd, abs);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new ToolError(`Path "${args.path}" is outside the working directory.`);
    const content = buildMermaidFile(args);
    let before = '';
    let isNew = true;
    if (fs.existsSync(abs)) {
      isNew = false;
      before = fs.readFileSync(abs, 'utf8');
      if (before === content) return { kind: 'note', title: `mermaid_create · ${args.path}`, noop: `${args.path} already contains exactly this diagram; nothing to write.` };
    }
    const summary = summarizeDiff(before, content, 3);
    const preview: ToolPreview = { kind: 'diff', title: `mermaid_create · ${args.path}`, path: args.path, summary, truncated: Math.max(0, summary.rows.length - 150) };
    if (summary.rows.length > 150) preview.summary = { ...summary, rows: summary.rows.slice(0, 150) };
    preview.isNewFile = isNew;
    return preview;
  },
  async execute(args, rt) {
    if (typeof args.path !== 'string' || !args.path.trim()) throw new ToolError('path must be a non-empty string.');
    const abs = path.resolve(rt.cwd, args.path);
    const rel = path.relative(rt.cwd, abs);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new ToolError(`Path "${args.path}" is outside the working directory.`);
    const content = buildMermaidFile(args);
    let before: string | null = null;
    if (fs.existsSync(abs)) before = fs.readFileSync(abs, 'utf8');
    if (before !== content) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
      rt.onFileEdited?.(abs, before, content);
    }
    return {
      content: `Wrote ${args.path} (${content.length.toLocaleString('en-US')} chars).\n\n\`\`\`mermaid\n${args.diagram.trim()}\n\`\`\``,
      display: `mermaid_create ${args.path} · ${content.length.toLocaleString('en-US')} chars`,
      ok: true,
    };
  },
};

function buildMermaidFile(args: CreateArgs): string {
  if (typeof args.diagram !== 'string' || !args.diagram.trim()) throw new ToolError('diagram must be non-empty Mermaid source.');
  const lint = lintMermaid(args.diagram);
  if (!lint.ok) {
    const errs = lint.issues.filter((i) => i.level === 'error').map((i) => `line ${i.line}: ${i.message}`);
    throw new ToolError(`Mermaid source has errors — fix them before writing:\n${errs.join('\n')}`);
  }
  const src = args.diagram.replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  const isMd = typeof args.path === 'string' && /\.(md|markdown)$/i.test(args.path);
  const embed = args.embed ?? isMd;
  if (embed) {
    const title = args.title?.trim();
    return `${title ? `# ${title}\n\n` : ''}\`\`\`mermaid\n${src}\n\`\`\`\n`;
  }
  const title = args.title?.trim();
  return `${title ? `%% ${title}\n` : ''}${src}\n`;
}
