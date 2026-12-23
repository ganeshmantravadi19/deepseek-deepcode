/**
 * Built-in patent tools (Google Patents, no API key):
 *   patent_search — worldwide patent search via the Google Patents query endpoint
 *   patent_fetch  — one publication by number: title, metadata, abstract, claims, description
 */
import { fetchJson, fetchText, trimSnippet } from './net.ts';
import { htmlToInline, htmlToText } from './web.ts';
import { ToolError, type ToolDef } from './types.ts';

const PATENT_BASE = 'https://patents.google.com';

export interface PatentHit {
  publication_number: string;
  title: string;
  snippet: string;
  priority_date: string;
  filing_date: string;
  grant_date: string;
  publication_date: string;
  inventor: string;
  assignee: string;
}

interface XhrPatent {
  title?: string;
  snippet?: string;
  priority_date?: string;
  filing_date?: string;
  grant_date?: string;
  publication_date?: string;
  inventor?: string;
  assignee?: string;
  publication_number?: string;
}

interface XhrResponse {
  results?: {
    total_num_results?: number;
    cluster?: Array<{ result?: Array<{ patent?: XhrPatent }> }>;
  };
}

export function parseGooglePatents(json: XhrResponse): { total: number; hits: PatentHit[] } {
  const hits: PatentHit[] = [];
  for (const cluster of json.results?.cluster ?? []) {
    for (const r of cluster.result ?? []) {
      const p = r.patent;
      if (!p || !p.publication_number) continue;
      hits.push({
        publication_number: p.publication_number,
        title: htmlToInline(p.title ?? ''),
        snippet: htmlToInline(p.snippet ?? ''),
        priority_date: p.priority_date ?? '',
        filing_date: p.filing_date ?? '',
        grant_date: p.grant_date ?? '',
        publication_date: p.publication_date ?? '',
        inventor: p.inventor ?? '',
        assignee: p.assignee ?? '',
      });
    }
  }
  return { total: json.results?.total_num_results ?? hits.length, hits };
}

async function searchPatents(query: string, country: string | undefined, signal?: AbortSignal): Promise<{ total: number; hits: PatentHit[] }> {
  const inner = `q=${encodeURIComponent(query)}${country ? `&country=${encodeURIComponent(country.toUpperCase())}` : ''}`;
  const url = `${PATENT_BASE}/xhr/query?url=${encodeURIComponent(inner)}&exp=`;
  const json = await fetchJson<XhrResponse>(url, { signal, timeoutMs: 25_000, headers: { Accept: 'application/json' } });
  return parseGooglePatents(json);
}

// ---------------------------------------------------------------------------
// Page parsing
// ---------------------------------------------------------------------------

function findAllMeta(html: string, name: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<meta\\s+name="${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s+content="([^"]*)"`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) out.push(htmlToInline(m[1]));
  return out;
}

function sectionHtml(html: string, itemprop: string): string {
  const startRe = new RegExp(`<section[^>]*itemprop=["']${itemprop}["'][^>]*>`, 'i');
  const m = startRe.exec(html);
  if (!m) return '';
  const start = m.index + m[0].length;
  // Find the matching </section> accounting for nesting.
  const tagRe = /<(\/?)section\b[^>]*>/gi;
  tagRe.lastIndex = start;
  let depth = 1;
  let t: RegExpExecArray | null;
  while ((t = tagRe.exec(html)) !== null) {
    if (t[1] === '/') {
      depth--;
      if (depth === 0) return html.slice(start, t.index);
    } else depth++;
  }
  return html.slice(start, start + 400_000);
}

export interface PatentPage {
  number: string;
  title: string;
  inventors: string[];
  assignees: string[];
  dates: Record<string, string>;
  abstract: string;
  claims: string;
  description: string;
  url: string;
}

export function parsePatentPage(html: string, number: string, url: string): PatentPage {
  const titleMeta = findAllMeta(html, 'DC.title')[0];
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  let title = titleMeta || (titleTag ? htmlToInline(titleTag[1].replace(/\s*-\s*Google Patents\s*$/i, '')) : '');
  title = title.replace(/\s+/g, ' ').trim();

  const inventors = findAllMeta(html, 'DC.contributor');

  const assignees: string[] = [];
  const asgRe = /itemprop=["'](?:assigneeOriginal|assigneeCurrent)["'][^>]*>([\s\S]*?)<\//gi;
  let am: RegExpExecArray | null;
  while ((am = asgRe.exec(html)) !== null) {
    const v = htmlToInline(am[1]);
    if (v && !assignees.includes(v)) assignees.push(v);
  }

  const dates: Record<string, string> = {};
  const timeRe = /<time[^>]*itemprop=["']([A-Za-z]+Date)["'][^>]*>([^<]*)<\/time>/gi;
  let tm: RegExpExecArray | null;
  while ((tm = timeRe.exec(html)) !== null) {
    const v = tm[2].trim();
    if (v && !dates[tm[1]]) dates[tm[1]] = v;
  }
  const dcDateRe = /<meta\s+name="DC\.date"\s+scheme="([^"]+)"\s+content="([^"]*)"/gi;
  let dm: RegExpExecArray | null;
  while ((dm = dcDateRe.exec(html)) !== null) {
    const v = htmlToInline(dm[2]);
    if (v && !dates[dm[1]]) dates[dm[1]] = v;
  }

  let abstract = htmlToText(sectionHtml(html, 'abstract')).replace(/^abstract\s*/i, '').trim();
  if (!abstract) abstract = (findAllMeta(html, 'description')[0] ?? '').trim();

  let claims = htmlToText(sectionHtml(html, 'claims')).trim();
  claims = claims.replace(/^claims\s*\(\d+\)\s*/i, '').replace(/^what is claimed is:\s*/i, 'What is claimed is:\n').trim();
  // Put each numbered claim on its own line when the converter glued them together.
  claims = claims.replace(/\s+(\d{1,3})\.\s+(?=[A-Z])/g, '\n$1. ');

  const description = htmlToText(sectionHtml(html, 'description')).trim();
  return { number, title, inventors, assignees, dates, abstract, claims, description, url };
}

function normalizePatentId(input: string): { url: string; number: string } {
  const raw = input.trim();
  if (!raw) throw new ToolError('id must be a publication number (e.g. US4683202A, EP2140785A1) or a Google Patents URL.');
  if (/^https?:\/\//i.test(raw)) {
    const m = /patents\.google\.com\/patent\/([^/?#]+)/i.exec(raw);
    if (m) return { url: `${PATENT_BASE}/patent/${encodeURIComponent(m[1])}/en`, number: m[1].toUpperCase() };
    throw new ToolError('URL must be a Google Patents page like https://patents.google.com/patent/US4683202A/en.');
  }
  const number = raw.replace(/\s+/g, '').toUpperCase();
  if (!/^[A-Z]{2}[A-Z0-9]{4,20}$/.test(number)) {
    throw new ToolError('Publication number should look like US4683202A, EP2140785A1 or WO2020123456A1.');
  }
  return { url: `${PATENT_BASE}/patent/${encodeURIComponent(number)}/en`, number };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

interface PatentSearchArgs {
  query: string;
  country?: string;
  max_results?: number;
}

export const patentSearchTool: ToolDef<PatentSearchArgs> = {
  name: 'patent_search',
  description:
    'Search worldwide patents on Google Patents (no API key). Returns up to 10 hits with publication number, title, assignee, inventor, priority/filing/grant dates, a snippet and a Google Patents link. Optionally restrict with a two-letter country code (US, EP, WO, CN, JP, ...). Read-only and automatic. Use patent_fetch to read a publication\'s abstract, claims and description.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Keywords, phrases, or a publication number.' },
      country: { type: 'string', description: 'Optional two-letter country filter, e.g. US, EP, WO.' },
      max_results: { type: 'integer', description: 'Maximum hits to show (1–10, default 8).' },
    },
    required: ['query'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `"${String(a.query ?? '').slice(0, 70)}"${a.country ? ` [${a.country}]` : ''}`,
  async execute(args, rt) {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new ToolError('query must be a non-empty string.');
    const max = Math.max(1, Math.min(10, Math.floor(Number(args.max_results) || 8)));
    const country = typeof args.country === 'string' && args.country.trim() ? args.country.trim() : undefined;
    const { total, hits } = await searchPatents(args.query.trim(), country, rt.signal);
    if (!hits.length) {
      return { content: `No patents found for "${args.query}"${country ? ` in ${country.toUpperCase()}` : ''}.`, display: `patent_search "${args.query.slice(0, 50)}" · 0 hits`, ok: false };
    }
    const shown = hits.slice(0, max);
    const lines = shown.map((h) => {
      const pub = h.grant_date || h.publication_date;
      const meta = [h.assignee ? `Assignee: ${h.assignee}` : '', h.inventor ? `Inventor: ${h.inventor}` : '', h.priority_date ? `priority ${h.priority_date}` : '', h.filing_date ? `filed ${h.filing_date}` : '', pub ? `published ${pub}` : '']
        .filter(Boolean)
        .join(' · ');
      return [
        `${h.publication_number}${pub ? ` · ${pub}` : ''}`,
        `  ${trimSnippet(h.title, 240)}`,
        meta ? `  ${meta}` : '',
        h.snippet ? `  ${trimSnippet(h.snippet, 320)}` : '',
        `  ${PATENT_BASE}/patent/${h.publication_number}/en`,
      ]
        .filter(Boolean)
        .join('\n');
    });
    return {
      content: `Google Patents results for "${args.query}"${country ? ` (country ${country.toUpperCase()})` : ''} — ${total.toLocaleString('en-US')} total, showing ${shown.length}:\n\n${lines.join('\n\n')}`,
      display: `patent_search "${args.query.slice(0, 50)}" · ${shown.length} of ${total.toLocaleString('en-US')} hits`,
      ok: true,
    };
  },
};

interface PatentFetchArgs {
  id: string;
  sections?: Array<'abstract' | 'claims' | 'description'>;
}

export const patentFetchTool: ToolDef<PatentFetchArgs> = {
  name: 'patent_fetch',
  description:
    'Fetch one patent publication from Google Patents by publication number (e.g. US4683202A, EP2140785A1, WO2020123456A1) or Google Patents URL. Returns title, inventors, assignee, key dates, the abstract, the claims and (optionally) the start of the description. Read-only and automatic.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Publication number or Google Patents URL.' },
      sections: {
        type: 'array',
        items: { type: 'string', enum: ['abstract', 'claims', 'description'] },
        description: 'Which text sections to include (default: abstract and claims).',
      },
    },
    required: ['id'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.id ?? '').slice(0, 60),
  async execute(args, rt) {
    if (typeof args.id !== 'string' || !args.id.trim()) throw new ToolError('id must be a non-empty string.');
    const { url, number } = normalizePatentId(args.id);
    const { text } = await fetchText(url, {
      signal: rt.signal,
      timeoutMs: 40_000,
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    const page = parsePatentPage(text, number, url);
    if (!page.title && !page.abstract && !page.claims) {
      throw new ToolError(`Could not read patent ${number} from Google Patents (page had no title, abstract or claims). Check the publication number.`);
    }
    const want = new Set((args.sections && args.sections.length ? args.sections : ['abstract', 'claims']).map((s) => String(s).toLowerCase()));
    const lines: string[] = [`${page.number} · ${page.title || '(untitled)'}`];
    if (page.inventors.length) lines.push(`Inventors: ${page.inventors.join(', ')}`);
    if (page.assignees.length) lines.push(`Assignee: ${page.assignees.join(', ')}`);
    const order = ['priorityDate', 'filingDate', 'publicationDate', 'grantDate'];
    const dateBits = order.filter((k) => page.dates[k]).map((k) => `${k.replace(/Date$/, '').replace(/^./, (c) => c.toUpperCase())}: ${page.dates[k]}`);
    for (const [k, v] of Object.entries(page.dates)) if (!order.includes(k)) dateBits.push(`${k}: ${v}`);
    if (dateBits.length) lines.push(dateBits.join(' · '));
    lines.push(page.url);
    if (want.has('abstract')) {
      lines.push('', 'ABSTRACT', page.abstract ? trimSnippet(page.abstract, 4000) : '(no abstract on page)');
    }
    if (want.has('claims')) {
      const claims = page.claims || '(no claims on page)';
      lines.push('', `CLAIMS${page.claims.length > 9000 ? ' (truncated)' : ''}`, claims.slice(0, 9000) + (page.claims.length > 9000 ? '\n… [truncated]' : ''));
    }
    if (want.has('description')) {
      const desc = page.description || '(no description on page)';
      lines.push('', `DESCRIPTION${page.description.length > 5000 ? ' (start only)' : ''}`, desc.slice(0, 5000) + (page.description.length > 5000 ? '\n… [truncated]' : ''));
    }
    const content = lines.join('\n');
    return {
      content: content.slice(0, 24_000),
      display: `patent_fetch ${page.number}${page.title ? ` · ${page.title.slice(0, 60)}` : ''} · ${content.length.toLocaleString('en-US')} chars`,
      ok: true,
    };
  },
};
