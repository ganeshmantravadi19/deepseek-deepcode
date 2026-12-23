/**
 * drawio_create: generate a valid, clean .drawio (diagrams.net) XML diagram
 * from a simple node/edge spec. Auto-layout is a small layered layout
 * (longest-path columns, input order within a column); explicit col/row
 * override it. Group members are wrapped in a titled container.
 */
import fs from 'node:fs';
import path from 'node:path';
import { summarizeDiff } from '../diff.ts';
import { ToolError, type ToolDef, type ToolPreview } from './types.ts';

export type DrawioShape = 'process' | 'box' | 'start' | 'end' | 'decision' | 'data' | 'database' | 'note' | 'actor';

export interface DrawioNode {
  id: string;
  label: string;
  shape?: DrawioShape;
  group?: string;
  col?: number;
  row?: number;
  width?: number;
  height?: number;
  fill?: string;
  stroke?: string;
  font_color?: string;
}

export interface DrawioEdge {
  from: string;
  to: string;
  label?: string;
  dashed?: boolean;
  style?: 'solid' | 'dashed' | 'dotted';
  arrow?: boolean;
}

export interface DrawioSpec {
  path: string;
  title?: string;
  nodes: DrawioNode[];
  edges?: DrawioEdge[];
  layout?: 'layered' | 'manual';
}

const DEFAULT_SIZE: Record<DrawioShape, { w: number; h: number }> = {
  process: { w: 184, h: 60 },
  box: { w: 180, h: 60 },
  start: { w: 140, h: 50 },
  end: { w: 140, h: 50 },
  decision: { w: 184, h: 92 },
  data: { w: 184, h: 60 },
  database: { w: 164, h: 72 },
  note: { w: 184, h: 64 },
  actor: { w: 56, h: 92 },
};

const COL_GAP = 280;
const ROW_GAP = 130;
const MARGIN = 40;

function xmlEsc(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function labelXml(label: string): string {
  return xmlEsc(String(label ?? '').replace(/\r\n?/g, '\n').replace(/\n/g, '<br>'))
    .replace(/&amp;lt;br&amp;gt;/g, '&lt;br&gt;');
}

function nodeStyle(shape: DrawioShape, n: DrawioNode): string {
  const fill = n.fill;
  const stroke = n.stroke;
  const font = n.font_color;
  const f = fill ? `fillColor=${fill};` : '';
  const s = stroke ? `strokeColor=${stroke};` : '';
  const fc = font ? `fontColor=${font};` : '';
  switch (shape) {
    case 'start':
      return `ellipse;whiteSpace=wrap;html=1;${f || 'fillColor=#D1FAE5;'}${s || 'strokeColor=#10B981;'}${fc || 'fontColor=#065F46;'}strokeWidth=1.5;fontStyle=1;`;
    case 'end':
      return `ellipse;whiteSpace=wrap;html=1;${f || 'fillColor=#FEE2E2;'}${s || 'strokeColor=#EF4444;'}${fc || 'fontColor=#7F1D1D;'}strokeWidth=1.5;fontStyle=1;`;
    case 'decision':
      return `rhombus;whiteSpace=wrap;html=1;${f || 'fillColor=#FEF3C7;'}${s || 'strokeColor=#F59E0B;'}${fc || 'fontColor=#78350F;'}strokeWidth=1.5;`;
    case 'data':
      return `shape=parallelogram;perimeter=parallelogramPerimeter;whiteSpace=wrap;html=1;fixedSize=1;${f || 'fillColor=#E0F2FE;'}${s || 'strokeColor=#0284C7;'}${fc || 'fontColor=#0C4A6E;'}`;
    case 'database':
      return `shape=cylinder3;whiteSpace=wrap;html=1;boundedLbl=1;backgroundOutline=1;size=12;${f || 'fillColor=#EDE9FE;'}${s || 'strokeColor=#7C3AED;'}${fc || 'fontColor=#2E1065;'}`;
    case 'note':
      return `shape=note;whiteSpace=wrap;html=1;size=14;${f || 'fillColor=#FEF9C3;'}${s || 'strokeColor=#CA8A04;'}${fc || 'fontColor=#713F12;'}`;
    case 'actor':
      return `shape=umlActor;verticalLabelPosition=bottom;verticalAlign=top;html=1;outlineConnect=0;${f || 'fillColor=#F1F5F9;'}${s || 'strokeColor=#334155;'}${fc || 'fontColor=#0F172A;'}`;
    case 'box':
      return `rounded=0;whiteSpace=wrap;html=1;${f || 'fillColor=#F8FAFC;'}${s || 'strokeColor=#64748B;'}${fc || 'fontColor=#0F172A;'}strokeWidth=1.5;`;
    case 'process':
    default:
      return `rounded=1;whiteSpace=wrap;html=1;arcSize=12;${f || 'fillColor=#EEF2FF;'}${s || 'strokeColor=#6366F1;'}${fc || 'fontColor=#1E1B4B;'}strokeWidth=1.5;`;
  }
}

function groupStyle(fill?: string, stroke?: string): string {
  return `swimlane;whiteSpace=wrap;html=1;startSize=28;rounded=1;arcSize=8;fillColor=${fill ?? '#E2E8F0'};swimlaneFillColor=${fill ? fill : '#F1F5F9'};strokeColor=${stroke ?? '#94A3B8'};fontStyle=1;fontColor=#1E293B;fontSize=12;`;
}

function edgeStyle(e: DrawioEdge): string {
  const dashed = e.dashed || e.style === 'dashed' || e.style === 'dotted';
  const arrow = e.arrow !== false;
  return (
    'edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;html=1;' +
    'strokeColor=#64748B;strokeWidth=1.5;fontSize=11;fontColor=#334155;labelBackgroundColor=#FFFFFF;' +
    (dashed ? (e.style === 'dotted' ? 'dashed=1;dashPattern=1 4;' : 'dashed=1;') : '') +
    (arrow ? 'endArrow=block;endFill=1;endSize=6;' : 'endArrow=none;')
  );
}

const SHAPES: DrawioShape[] = ['process', 'box', 'start', 'end', 'decision', 'data', 'database', 'note', 'actor'];

function cell(id: string, value: string, style: string, parent: string, extra = ''): string {
  return `<mxCell id="${xmlEsc(id)}" value="${labelXml(value)}" style="${xmlEsc(style)}" vertex="1" parent="${xmlEsc(parent)}"${extra}><mxGeometry x="0" y="0" width="0" height="0" as="geometry"/></mxCell>`;
}

export function buildDrawioXml(spec: DrawioSpec): string {
  if (!Array.isArray(spec.nodes) || spec.nodes.length === 0) throw new ToolError('nodes must be a non-empty array of {id, label, shape?}.');
  if (spec.nodes.length > 150) throw new ToolError('At most 150 nodes per diagram.');
  const ids = new Set<string>();
  const nodes: Array<DrawioNode & { shape: DrawioShape }> = [];
  for (const raw of spec.nodes) {
    if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) throw new ToolError('Every node needs a non-empty string id.');
    const id = raw.id.trim();
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new ToolError(`Node id "${id}" may contain only letters, digits, _ and -.`);
    if (ids.has(id)) throw new ToolError(`Duplicate node id "${id}".`);
    ids.add(id);
    const shape = (raw.shape ?? 'process') as DrawioShape;
    if (!SHAPES.includes(shape)) throw new ToolError(`Unknown shape "${raw.shape}" for node "${id}". Use: ${SHAPES.join(', ')}.`);
    nodes.push({ ...raw, id, label: typeof raw.label === 'string' ? raw.label : String(raw.id), shape });
  }
  const edges: DrawioEdge[] = Array.isArray(spec.edges) ? spec.edges : [];
  for (const e of edges) {
    if (!e || !ids.has(e.from) || !ids.has(e.to)) throw new ToolError(`Edge ${e?.from ?? '?'} → ${e?.to ?? '?'} references an unknown node id.`);
  }

  // Layered ranks: longest path over the graph (cycles stop at n iterations).
  const rank = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  for (let iter = 0; iter < nodes.length; iter++) {
    let changed = false;
    for (const e of edges) {
      if (e.from === e.to) continue;
      const cand = (rank.get(e.from) ?? 0) + 1;
      if (cand < nodes.length && cand > (rank.get(e.to) ?? 0)) {
        rank.set(e.to, cand);
        changed = true;
      }
    }
    if (!changed) break;
  }
  const usedInCol = new Map<number, number>();
  const geo = new Map<string, { x: number; y: number; w: number; h: number }>();
  for (const n of nodes) {
    const size = DEFAULT_SIZE[n.shape];
    const w = Math.max(40, Math.min(600, Number(n.width) || size.w));
    const h = Math.max(30, Math.min(400, Number(n.height) || size.h));
    let col: number;
    let row: number;
    if (typeof n.col === 'number' || typeof n.row === 'number') {
      col = Number.isFinite(n.col) ? Number(n.col) : rank.get(n.id) ?? 0;
      row = Number.isFinite(n.row) ? Number(n.row) : 0;
    } else {
      col = rank.get(n.id) ?? 0;
      row = usedInCol.get(col) ?? 0;
      usedInCol.set(col, row + 1);
    }
    geo.set(n.id, { x: MARGIN + col * COL_GAP, y: MARGIN + row * ROW_GAP, w, h });
  }

  // Group containers.
  interface Grp { name: string; x: number; y: number; w: number; h: number }
  const groups = new Map<string, Grp>();
  for (const n of nodes) {
    if (!n.group) continue;
    const g = geo.get(n.id)!;
    const cur = groups.get(n.group);
    const x1 = g.x - 24;
    const y1 = g.y - 44;
    const x2 = g.x + g.w + 24;
    const y2 = g.y + g.h + 24;
    if (!cur) groups.set(n.group, { name: n.group, x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
    else {
      const nx1 = Math.min(cur.x, x1);
      const ny1 = Math.min(cur.y, y1);
      const nx2 = Math.max(cur.x + cur.w, x2);
      const ny2 = Math.max(cur.y + cur.h, y2);
      groups.set(n.group, { name: n.group, x: nx1, y: ny1, w: nx2 - nx1, h: ny2 - ny1 });
    }
  }

  let maxX = 0;
  let maxY = 0;
  for (const g of geo.values()) {
    maxX = Math.max(maxX, g.x + g.w);
    maxY = Math.max(maxY, g.y + g.h);
  }
  for (const gr of groups.values()) {
    maxX = Math.max(maxX, gr.x + gr.w);
    maxY = Math.max(maxY, gr.y + gr.h);
  }

  const xml: string[] = [];
  xml.push('<?xml version="1.0" encoding="UTF-8"?>');
  xml.push(`<mxfile host="deepcode" agent="deepcode" version="24.7.17" type="device" modified="${new Date().toISOString()}">`);
  xml.push(`  <diagram id="deepcode-diagram" name="${xmlEsc(spec.title?.trim() || 'Diagram')}">`);
  xml.push(`    <mxGraphModel dx="${maxX + 80}" dy="${maxY + 80}" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="${maxX + 80}" pageHeight="${maxY + 80}" math="0" shadow="0">`);
  xml.push('      <root>');
  xml.push('        <mxCell id="0" />');
  xml.push('        <mxCell id="1" parent="0" />');

  let gi = 0;
  for (const gr of groups.values()) {
    gi++;
    xml.push(
      `        <mxCell id="grp-${gi}" value="${labelXml(gr.name)}" style="${xmlEsc(groupStyle())}" vertex="1" parent="1"><mxGeometry x="${gr.x}" y="${gr.y}" width="${gr.w}" height="${gr.h}" as="geometry" /></mxCell>`,
    );
  }
  for (const n of nodes) {
    const g = geo.get(n.id)!;
    xml.push(
      `        <mxCell id="${xmlEsc(n.id)}" value="${labelXml(n.label)}" style="${xmlEsc(nodeStyle(n.shape, n))}" vertex="1" parent="1"><mxGeometry x="${g.x}" y="${g.y}" width="${g.w}" height="${g.h}" as="geometry" /></mxCell>`,
    );
  }
  edges.forEach((e, i) => {
    const id = `edge-${i + 1}`;
    xml.push(
      `        <mxCell id="${id}" value="${labelXml(e.label ?? '')}" style="${xmlEsc(edgeStyle(e))}" edge="1" parent="1" source="${xmlEsc(e.from)}" target="${xmlEsc(e.to)}"><mxGeometry relative="1" as="geometry" /></mxCell>`,
    );
  });
  xml.push('      </root>');
  xml.push('    </mxGraphModel>');
  xml.push('  </diagram>');
  xml.push('</mxfile>');
  xml.push('');
  return xml.join('\n');
}

interface DrawioArgs extends DrawioSpec {}

const MAX_ROWS = 150;

export const drawioCreateTool: ToolDef<DrawioArgs> = {
  name: 'drawio_create',
  description:
    'Generate a diagrams.net / draw.io (.drawio) file from a simple diagram spec and write it to disk (asks for approval and shows a preview). nodes: [{id, label, shape?: process|box|start|end|decision|data|database|note|actor, group?, col?, row?, width?, height?, fill?, stroke?, font_color?}]; edges: [{from, to, label?, style?: solid|dashed|dotted, arrow?}]. Nodes are auto-laid-out in columns (layered by edge direction, input order within a column) unless col/row are given; nodes sharing a "group" are wrapped in a titled container. The file opens in app.diagrams.net, draw.io Desktop or the VS Code Draw.io extension.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Output file path ending in .drawio (relative to the working directory).' },
      title: { type: 'string', description: 'Diagram/tab title.' },
      layout: { type: 'string', enum: ['layered', 'manual'], description: 'layered (default) or manual placement via col/row.' },
      nodes: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            label: { type: 'string' },
            shape: { type: 'string', enum: SHAPES },
            group: { type: 'string' },
            col: { type: 'number' },
            row: { type: 'number' },
            width: { type: 'number' },
            height: { type: 'number' },
            fill: { type: 'string' },
            stroke: { type: 'string' },
            font_color: { type: 'string' },
          },
          required: ['id', 'label'],
        },
      },
      edges: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            from: { type: 'string' },
            to: { type: 'string' },
            label: { type: 'string' },
            style: { type: 'string', enum: ['solid', 'dashed', 'dotted'] },
            dashed: { type: 'boolean' },
            arrow: { type: 'boolean' },
          },
          required: ['from', 'to'],
        },
      },
    },
    required: ['path', 'nodes'],
  },
  kind: 'write',
  confirm: true,
  summarize: (a) => `${a.path} · ${Array.isArray(a.nodes) ? a.nodes.length : 0} nodes`,
  async preview(args, rt) {
    if (typeof args.path !== 'string' || !args.path.trim()) throw new ToolError('path must be a non-empty string.');
    const abs = path.resolve(rt.cwd, args.path);
    const rel = path.relative(rt.cwd, abs);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new ToolError(`Path "${args.path}" is outside the working directory.`);
    const xml = buildDrawioXml(args);
    let before = '';
    let isNew = true;
    if (fs.existsSync(abs)) {
      isNew = false;
      before = fs.readFileSync(abs, 'utf8');
      if (before === xml) return { kind: 'note', title: `drawio_create · ${args.path}`, noop: `${args.path} is already identical to this diagram; nothing to write.` };
    }
    const summary = summarizeDiff(before, xml, 3);
    const preview: ToolPreview = { kind: 'diff', title: `drawio_create · ${args.path}`, path: args.path, summary, truncated: 0, isNewFile: isNew };
    if (summary.rows.length > MAX_ROWS) {
      preview.summary = { ...summary, rows: summary.rows.slice(0, MAX_ROWS) };
      preview.truncated = summary.rows.length - MAX_ROWS;
    }
    return preview;
  },
  async execute(args, rt) {
    if (typeof args.path !== 'string' || !args.path.trim()) throw new ToolError('path must be a non-empty string.');
    const abs = path.resolve(rt.cwd, args.path);
    const rel = path.relative(rt.cwd, abs);
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new ToolError(`Path "${args.path}" is outside the working directory.`);
    const xml = buildDrawioXml(args);
    let before: string | null = null;
    if (fs.existsSync(abs)) before = fs.readFileSync(abs, 'utf8');
    if (before !== xml) {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, xml, 'utf8');
      rt.onFileEdited?.(abs, before, xml);
    }
    const n = args.nodes.length;
    const e = args.edges?.length ?? 0;
    return {
      content: `Wrote ${args.path}: ${n} nodes, ${e} edges, ${xml.length.toLocaleString('en-US')} bytes of draw.io XML. Open it in app.diagrams.net, draw.io Desktop, or the VS Code "Draw.io Integration" extension.`,
      display: `drawio_create ${args.path} · ${n} nodes · ${e} edges · ${xml.length.toLocaleString('en-US')} bytes`,
      ok: true,
    };
  },
};
