/**
 * Built-in physics tools (public sources, no keys):
 *   physics_search    — arXiv (default), INSPIRE-HEP or OpenAlex literature search
 *   physics_constants — search the NIST CODATA table of fundamental constants
 */
import { fetchJson, fetchText, trimSnippet } from './net.ts';
import { decodeEntities, htmlToInline } from './web.ts';
import { ToolError, type ToolDef } from './types.ts';

const SOURCES = ['arxiv', 'inspire', 'openalex'] as const;
type PaperSource = (typeof SOURCES)[number];

// ---------------------------------------------------------------------------
// Literature search
// ---------------------------------------------------------------------------

export interface PaperHit {
  id: string;
  title: string;
  authors: string[];
  year: string;
  venue: string;
  url: string;
  summary: string;
}

function clean(s: string): string {
  return decodeEntities(s).replace(/\s+/g, ' ').trim();
}

export function parseArxivAtom(xml: string, max: number): PaperHit[] {
  const out: PaperHit[] = [];
  const entries = xml.split(/<entry>/i).slice(1);
  for (const raw of entries) {
    if (out.length >= max) break;
    const e = raw.split(/<\/entry>/i)[0];
    const idRaw = clean(/<id>([\s\S]*?)<\/id>/i.exec(e)?.[1] ?? '');
    const id = idRaw.replace(/^https?:\/\/arxiv\.org\/abs\//i, '');
    const title = clean(/<title>([\s\S]*?)<\/title>/i.exec(e)?.[1] ?? '');
    const summary = clean(/<summary>([\s\S]*?)<\/summary>/i.exec(e)?.[1] ?? '');
    const published = /<published>([^<]+)<\/published>/i.exec(e)?.[1] ?? '';
    const authors: string[] = [];
    const aRe = /<author>\s*<name>([^<]+)<\/name>/gi;
    let am: RegExpExecArray | null;
    while ((am = aRe.exec(e)) !== null) authors.push(clean(am[1]));
    const cat = /<arxiv:primary_category[^>]*term="([^"]+)"/i.exec(e)?.[1] ?? '';
    const doi = /<arxiv:doi[^>]*>([^<]+)<\/arxiv:doi>/i.exec(e)?.[1] ?? '';
    if (!title && !id) continue;
    out.push({
      id,
      title,
      authors,
      year: published.slice(0, 10),
      venue: cat,
      url: `https://arxiv.org/abs/${id.replace(/v\d+$/, '')}`,
      summary: summary + (doi ? `\n  doi:${doi}` : ''),
    });
  }
  return out;
}

async function arxivSearch(query: string, n: number, signal?: AbortSignal): Promise<PaperHit[]> {
  const q = /[a-z]+:/i.test(query) && !/^https?:/i.test(query) ? query : `all:${query}`;
  const { text } = await fetchText(
    `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(q)}&start=0&max_results=${n}&sortBy=relevance`,
    { signal, timeoutMs: 25_000, headers: { Accept: 'application/atom+xml' } },
  );
  return parseArxivAtom(text, n);
}

interface InspireHit {
  id?: string;
  metadata?: {
    titles?: Array<{ title?: string }>;
    authors?: Array<{ full_name?: string }>;
    arxiv_eprints?: Array<{ value?: string }>;
    earliest_date?: string;
    abstracts?: Array<{ value?: string }>;
    dois?: Array<{ value?: string }>;
    publication_info?: Array<{ journal_title?: string; year?: number }>;
  };
}

async function inspireSearch(query: string, n: number, signal?: AbortSignal): Promise<PaperHit[]> {
  const fields = 'titles,authors.full_name,arxiv_eprints,publication_info,abstracts,earliest_date,dois';
  const data = await fetchJson<{ hits?: { hits?: InspireHit[] } }>(
    `https://inspirehep.net/api/literature?q=${encodeURIComponent(query)}&size=${n}&sort=mostrecent&fields=${fields}`,
    { signal },
  );
  return (data.hits?.hits ?? []).map((h) => {
    const m = h.metadata ?? {};
    const eprint = m.arxiv_eprints?.[0]?.value;
    const doi = m.dois?.[0]?.value;
    const pub = m.publication_info?.[0];
    return {
      id: h.id ?? '',
      title: clean(m.titles?.[0]?.title ?? ''),
      authors: (m.authors ?? []).map((a) => a.full_name ?? '').filter(Boolean),
      year: (m.earliest_date ?? String(pub?.year ?? '')).slice(0, 10),
      venue: [pub?.journal_title ?? '', eprint ? `arXiv:${eprint}` : ''].filter(Boolean).join(' · '),
      url: eprint ? `https://arxiv.org/abs/${eprint}` : `https://inspirehep.net/literature/${h.id ?? ''}`,
      summary: clean(m.abstracts?.[0]?.value ?? '') + (doi ? `\n  doi:${doi}` : ''),
    };
  });
}

interface OpenAlexWork {
  id?: string;
  display_name?: string;
  publication_year?: number;
  doi?: string | null;
  cited_by_count?: number;
  authorships?: Array<{ author?: { display_name?: string } }>;
  primary_location?: { source?: { display_name?: string } | null };
}

async function openalexSearch(query: string, n: number, signal?: AbortSignal): Promise<PaperHit[]> {
  const data = await fetchJson<{ results?: OpenAlexWork[] }>(
    `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per-page=${n}&select=id,display_name,publication_year,doi,cited_by_count,authorships,primary_location`,
    { signal },
  );
  return (data.results ?? []).map((w) => ({
    id: (w.id ?? '').split('/').pop() ?? '',
    title: clean(w.display_name ?? ''),
    authors: (w.authorships ?? []).map((a) => a.author?.display_name ?? '').filter(Boolean),
    year: String(w.publication_year ?? ''),
    venue: [w.primary_location?.source?.display_name ?? '', `cited by ${w.cited_by_count ?? 0}`].filter(Boolean).join(' · '),
    url: w.doi ? w.doi : (w.id ?? ''),
    summary: '',
  }));
}

export function formatPaperHits(hits: PaperHit[]): string {
  return hits
    .map((h, i) => {
      const authors = h.authors.slice(0, 4).join(', ') + (h.authors.length > 4 ? ', et al.' : '');
      const bits = [
        `${i + 1}. ${h.title || '(untitled)'}`,
        `   ${[h.id, h.year, h.venue].filter(Boolean).join(' · ')}`,
        authors ? `   ${authors}` : '',
        `   ${h.url}`,
        h.summary ? `   ${trimSnippet(h.summary, 600)}` : '',
      ];
      return bits.filter(Boolean).join('\n');
    })
    .join('\n\n');
}

interface PhysicsSearchArgs {
  query: string;
  source?: PaperSource;
  max_results?: number;
}

export const physicsSearchTool: ToolDef<PhysicsSearchArgs> = {
  name: 'physics_search',
  description:
    'Search physics literature (no API key): source "arxiv" (default, full-text search across arXiv; field syntax like title:..., cat:hep-th is allowed), "inspire" (INSPIRE-HEP high-energy physics) or "openalex" (all scholarly works). Returns titles, authors, links and abstracts. Read-only and automatic.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search terms, or an arXiv query such as cat:quant-ph AND all:teleportation.' },
      source: { type: 'string', enum: [...SOURCES], description: 'Literature source (default arxiv).' },
      max_results: { type: 'integer', description: 'Maximum papers to return (1–10, default 5).' },
    },
    required: ['query'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.source ?? 'arxiv'} · ${String(a.query ?? '').slice(0, 70)}`,
  async execute(args, rt) {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new ToolError('query must be a non-empty string.');
    const source = (args.source ?? 'arxiv') as PaperSource;
    if (!(SOURCES as readonly string[]).includes(source)) throw new ToolError(`source must be one of: ${SOURCES.join(', ')}.`);
    const n = Math.max(1, Math.min(10, Math.floor(Number(args.max_results) || 5)));
    const q = args.query.trim();
    const hits = source === 'arxiv' ? await arxivSearch(q, n, rt.signal) : source === 'inspire' ? await inspireSearch(q, n, rt.signal) : await openalexSearch(q, n, rt.signal);
    if (!hits.length) return { content: `No papers found on ${source} for "${q}".`, display: `physics_search ${source} "${q.slice(0, 50)}" · 0 results`, ok: false };
    return {
      content: `${source} results for "${q}":\n\n${formatPaperHits(hits)}`,
      display: `physics_search ${source} "${q.slice(0, 50)}" · ${hits.length} result${hits.length === 1 ? '' : 's'}`,
      ok: true,
    };
  },
};

// ---------------------------------------------------------------------------
// NIST CODATA constants
// ---------------------------------------------------------------------------

export interface ConstantRow {
  name: string;
  value: string;
  uncertainty: string;
  unit: string;
}

/** Parse the fixed "allascii.txt" table (columns separated by runs of spaces). */
export function parseNistConstants(text: string): ConstantRow[] {
  const rows: ConstantRow[] = [];
  let started = false;
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trimEnd();
    if (!started) {
      if (/^-{20,}/.test(line.trim())) started = true;
      continue;
    }
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s{2,}/);
    if (parts.length < 2) continue;
    rows.push({ name: parts[0].trim(), value: parts[1].trim(), uncertainty: (parts[2] ?? '').trim(), unit: (parts[3] ?? '').trim() });
  }
  return rows;
}

let nistCache: { at: number; rows: ConstantRow[]; header: string } | null = null;
const NIST_URL = 'https://physics.nist.gov/cuu/Constants/Table/allascii.txt';
const NIST_TTL_MS = 24 * 60 * 60 * 1000;

async function loadNist(signal?: AbortSignal): Promise<{ rows: ConstantRow[]; header: string }> {
  if (nistCache && Date.now() - nistCache.at < NIST_TTL_MS) return nistCache;
  const { text } = await fetchText(NIST_URL, { signal, timeoutMs: 25_000, headers: { Accept: 'text/plain' } });
  const headerLines = text.split(/\r?\n/).slice(0, 3).map((l) => l.trim()).filter(Boolean);
  const rows = parseNistConstants(text);
  const header = headerLines.join(' · ') || 'CODATA (NIST)';
  nistCache = { at: Date.now(), rows, header };
  return nistCache;
}

interface ConstantsArgs {
  query: string;
  max_results?: number;
}

export const physicsConstantsTool: ToolDef<ConstantsArgs> = {
  name: 'physics_constants',
  description:
    'Look up fundamental physical constants in the NIST CODATA table (exact values, standard uncertainties and units). Query with words from the constant\'s name, e.g. "planck", "speed of light", "electron mass", "fine structure", "gravitational". Use "*" to list the first entries. Read-only and automatic.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Words to match against constant names (case-insensitive).' },
      max_results: { type: 'integer', description: 'Maximum constants to return (1–25, default 8).' },
    },
    required: ['query'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `"${String(a.query ?? '').slice(0, 60)}"`,
  async execute(args, rt) {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new ToolError('query must be a non-empty string.');
    const max = Math.max(1, Math.min(25, Math.floor(Number(args.max_results) || 8)));
    const { rows, header } = await loadNist(rt.signal);
    const q = args.query.trim().toLowerCase();
    let matches: ConstantRow[];
    if (q === '*' || q === 'all') {
      matches = rows.slice(0, max);
    } else {
      const words = q.split(/\s+/).filter(Boolean);
      const scored = rows
        .map((r) => {
          const name = r.name.toLowerCase();
          const all = words.every((w) => name.includes(w));
          const any = words.some((w) => name.includes(w));
          const exact = name === q || name.startsWith(q + ' ') ? 2 : 0;
          return { r, score: exact + (all ? 10 : any ? 1 : 0) };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.r.name.localeCompare(b.r.name));
      matches = scored.slice(0, max).map((x) => x.r);
    }
    if (!matches.length) {
      return { content: `No CODATA constants match "${args.query}". Try fewer or different words (e.g. "planck", "electron mass", "gravity").`, display: `physics_constants "${args.query.slice(0, 40)}" · 0 matches`, ok: false };
    }
    const lines = matches.map((r) => {
      const unc = r.uncertainty && r.uncertainty !== '(exact)' ? ` ± ${r.uncertainty}` : r.uncertainty ? ` ${r.uncertainty}` : '';
      return `${r.name} = ${r.value}${unc}${r.unit ? ` ${r.unit}` : ''}`;
    });
    return {
      content: `NIST CODATA fundamental constants matching "${args.query}" (${header}):\n\n${lines.join('\n')}\n\nSource: https://physics.nist.gov/cuu/Constants/`,
      display: `physics_constants "${args.query.slice(0, 40)}" · ${matches.length} match${matches.length === 1 ? '' : 'es'}`,
      ok: true,
    };
  },
};

export { htmlToInline };
