/**
 * Built-in taxonomy tools (no API key):
 *   taxonomy_search — find taxa via NCBI Taxonomy or GBIF
 *   taxonomy_fetch  — full taxonomy record and lineage for a taxid / name / GBIF key
 */
import { fetchJson, fetchText, trimSnippet } from './net.ts';
import { decodeEntities } from './web.ts';
import { ToolError, type ToolDef } from './types.ts';

const SOURCES = ['ncbi', 'gbif'] as const;
type TaxSource = (typeof SOURCES)[number];

function asSource(v: unknown): TaxSource {
  const s = (v ?? 'ncbi') as string;
  if (s === 'ncbi' || s === 'gbif') return s;
  throw new ToolError('source must be "ncbi" or "gbif".');
}

function tag(xml: string, name: string): string {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? decodeEntities(m[1]).trim() : '';
}

interface NcbiSummary {
  uid?: string;
  taxid?: number;
  scientificname?: string;
  commonname?: string;
  rank?: string;
  division?: string;
  status?: string;
  parenttaxid?: string;
}

async function ncbiSearch(query: string, n: number, signal?: AbortSignal): Promise<Array<{ taxid: string; name: string; common: string; rank: string }>> {
  const es = await fetchJson<{ esearchresult?: { idlist?: string[] } }>(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=taxonomy&retmode=json&retmax=${n}&term=${encodeURIComponent(query)}`,
    { signal },
  );
  const ids = es.esearchresult?.idlist ?? [];
  if (!ids.length) return [];
  const sum = await fetchJson<{ result?: Record<string, NcbiSummary> }>(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=taxonomy&retmode=json&id=${ids.join(',')}`,
    { signal },
  );
  return ids.map((id) => {
    const r = sum.result?.[id] ?? {};
    return { taxid: String(r.taxid ?? id), name: r.scientificname ?? '', common: r.commonname ?? '', rank: r.rank ?? '' };
  });
}

async function ncbiFetch(id: string, signal?: AbortSignal): Promise<string> {
  let taxid = /^\d+$/.test(id) ? id : '';
  if (!taxid) {
    const hits = await ncbiSearch(id, 1, signal);
    if (!hits.length) throw new ToolError(`NCBI Taxonomy has no taxon named "${id}".`);
    taxid = hits[0].taxid;
  }
  const { text } = await fetchText(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=taxonomy&id=${taxid}&retmode=xml`, {
    signal,
    timeoutMs: 20_000,
    headers: { Accept: 'application/xml' },
  });
  const taxon = /<Taxon>([\s\S]*?)<\/Taxon>/.exec(text)?.[1] ?? text;
  if (!/<TaxId>/.test(taxon)) throw new ToolError(`NCBI Taxonomy has no record for taxid ${taxid}.`);
  const name = tag(taxon, 'ScientificName');
  const rank = tag(taxon, 'Rank');
  const lineage = tag(taxon, 'Lineage');
  const common = tag(taxon, 'CommonName');
  const genetic = tag(taxon, 'GenbankCommonName');
  const division = tag(taxon, 'Division');
  const lineageEx: string[] = [];
  const exRe = /<Taxon>\s*<TaxId>(\d+)<\/TaxId>\s*<ScientificName>([^<]+)<\/ScientificName>[\s\S]*?<Rank>([^<]*)<\/Rank>/g;
  let em: RegExpExecArray | null;
  while ((em = exRe.exec(taxon)) !== null) lineageEx.push(`${em[2].trim()} (${em[3].trim()}, taxid ${em[1]})`);
  return [
    `${name} · taxid ${taxid} · rank ${rank || '?'}${common || genetic ? ` · common name: ${common || genetic}` : ''}${division ? ` · division: ${division}` : ''}`,
    lineage ? `\nLineage: ${lineage.split(';').map((s) => s.trim()).join(' → ')}` : '',
    lineageEx.length ? `\nTaxa from root (${lineageEx.length}):\n${lineageEx.map((l) => `  ${l}`).join('\n')}` : '',
    `\nhttps://www.ncbi.nlm.nih.gov/Taxonomy/Browser/wwwtax.cgi?id=${taxid}`,
  ]
    .filter(Boolean)
    .join('\n');
}

interface GbifResult {
  key?: number;
  nubKey?: number;
  scientificName?: string;
  canonicalName?: string;
  rank?: string;
  taxonomicStatus?: string;
  kingdom?: string;
  phylum?: string;
  class?: string;
  order?: string;
  family?: string;
  genus?: string;
  species?: string;
  confidence?: number;
  matchType?: string;
  usageKey?: number;
  status?: string;
}

function gbifLine(r: GbifResult): string {
  const lineage = [r.kingdom, r.phylum, r.class, r.order, r.family, r.genus, r.species].filter(Boolean).join(' → ');
  return [
    `${r.scientificName ?? r.canonicalName ?? '?'} · ${r.rank ?? '?'}${r.taxonomicStatus || r.status ? ` · ${r.taxonomicStatus ?? r.status}` : ''} · key ${r.usageKey ?? r.key ?? '?'}${r.confidence !== undefined ? ` · match ${r.matchType ?? ''} (${r.confidence}%)` : ''}`,
    lineage ? `  ${lineage}` : '',
    `  https://www.gbif.org/species/${r.usageKey ?? r.key ?? ''}`,
  ]
    .filter(Boolean)
    .join('\n');
}

async function gbifSearch(query: string, n: number, signal?: AbortSignal): Promise<GbifResult[]> {
  const data = await fetchJson<{ results?: GbifResult[] }>(`https://api.gbif.org/v1/species/search?q=${encodeURIComponent(query)}&limit=${n}&rank=KINGDOM&rank=PHYLUM&rank=CLASS&rank=ORDER&rank=FAMILY&rank=GENUS&rank=SPECIES`, { signal });
  return data.results ?? [];
}

async function gbifFetch(id: string, signal?: AbortSignal): Promise<string> {
  if (/^\d+$/.test(id)) {
    const r = await fetchJson<GbifResult>(`https://api.gbif.org/v1/species/${id}`, { signal });
    if (!r || !r.scientificName) throw new ToolError(`GBIF has no species record with key ${id}.`);
    return gbifLine({ ...r, confidence: undefined });
  }
  const r = await fetchJson<GbifResult>(`https://api.gbif.org/v1/species/match?name=${encodeURIComponent(id)}`, { signal });
  if (!r || !r.usageKey) throw new ToolError(`GBIF could not match the name "${id}". Try taxonomy_search first.`);
  return gbifLine(r);
}

interface TaxSearchArgs {
  query: string;
  source?: TaxSource;
  max_results?: number;
}

export const taxonomySearchTool: ToolDef<TaxSearchArgs> = {
  name: 'taxonomy_search',
  description:
    'Search biological taxonomy (no API key): source "ncbi" (NCBI Taxonomy) or "gbif" (GBIF backbone). Returns scientific names, ranks, common names and ids. Read-only and automatic. Use taxonomy_fetch for the full lineage.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Scientific or common name, or a taxid / GBIF key.' },
      source: { type: 'string', enum: [...SOURCES], description: 'ncbi (default) or gbif.' },
      max_results: { type: 'integer', description: 'Maximum taxa to return (1–10, default 5).' },
    },
    required: ['query'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.source ?? 'ncbi'} · ${String(a.query ?? '').slice(0, 60)}`,
  async execute(args, rt) {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new ToolError('query must be a non-empty string.');
    const source = asSource(args.source);
    const n = Math.max(1, Math.min(10, Math.floor(Number(args.max_results) || 5)));
    const q = args.query.trim();
    if (source === 'ncbi') {
      const hits = await ncbiSearch(q, n, rt.signal);
      if (!hits.length) return { content: `NCBI Taxonomy has no match for "${q}".`, display: `taxonomy_search ncbi "${q.slice(0, 40)}" · 0 taxa`, ok: false };
      const lines = hits.map((h, i) => `${i + 1}. ${h.name} · taxid ${h.taxid} · ${h.rank || 'rank ?'}${h.common ? ` · common name: ${h.common}` : ''}\n   https://www.ncbi.nlm.nih.gov/Taxonomy/Browser/wwwtax.cgi?id=${h.taxid}`);
      return { content: `NCBI Taxonomy results for "${q}":\n\n${lines.join('\n')}`, display: `taxonomy_search ncbi "${q.slice(0, 40)}" · ${hits.length} taxon${hits.length === 1 ? '' : 'a'}`, ok: true };
    }
    const hits = await gbifSearch(q, n, rt.signal);
    if (!hits.length) return { content: `GBIF has no match for "${q}".`, display: `taxonomy_search gbif "${q.slice(0, 40)}" · 0 taxa`, ok: false };
    return { content: `GBIF results for "${q}":\n\n${hits.map((h, i) => `${i + 1}. ${gbifLine(h)}`).join('\n\n')}`, display: `taxonomy_search gbif "${q.slice(0, 40)}" · ${hits.length} taxa`, ok: true };
  },
};

interface TaxFetchArgs {
  id: string;
  source?: TaxSource;
}

export const taxonomyFetchTool: ToolDef<TaxFetchArgs> = {
  name: 'taxonomy_fetch',
  description:
    'Fetch a taxon\'s full record and lineage: source "ncbi" with a numeric taxid or a name (e.g. 9606, "Homo sapiens"), or source "gbif" with a GBIF key or a name. Returns scientific name, rank, common name and the complete lineage from root. Read-only and automatic.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'NCBI taxid or taxon name; or GBIF species key or name.' },
      source: { type: 'string', enum: [...SOURCES], description: 'ncbi (default) or gbif.' },
    },
    required: ['id'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.source ?? 'ncbi'} · ${String(a.id ?? '').slice(0, 50)}`,
  async execute(args, rt) {
    if (typeof args.id !== 'string' || !args.id.trim()) throw new ToolError('id must be a non-empty string.');
    const source = asSource(args.source);
    const id = args.id.trim();
    const content = source === 'ncbi' ? await ncbiFetch(id, rt.signal) : await gbifFetch(id, rt.signal);
    const name = content.split('\n')[0];
    return { content, display: `taxonomy_fetch ${source} · ${trimSnippet(name, 80)}`, ok: true };
  },
};
