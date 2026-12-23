/**
 * Built-in ontology tools (EMBL-EBI Ontology Lookup Service, no API key):
 *   ontology_search — search terms across biomedical ontologies (GO, DOID, HP, MONDO, ChEBI, UBERON, EFO, SO, ECO, MeSH, ...)
 *   ontology_fetch  — one term by OBO id or IRI, with definition, synonyms, parents and children
 */
import { fetchJson, trimSnippet } from './net.ts';
import { ToolError, type ToolDef } from './types.ts';

const OLS = 'https://www.ebi.ac.uk/ols4/api';

const PREFIX_FROM_IRI: Record<string, string> = {
  GO: 'go', DOID: 'doid', HP: 'hp', MONDO: 'mondo', CHEBI: 'chebi', UBERON: 'uberon', EFO: 'efo',
  SO: 'so', ECO: 'eco', PR: 'pr', CL: 'cl', BFO: 'bfo', PATO: 'pato', ENVO: 'envo', OBI: 'obi',
  MP: 'mp', MPATH: 'mpath', NCBITAXON: 'ncbitaxon', ORDO: 'ordo', RO: 'ro', CARO: 'caro', PO: 'po',
};

function inferOntologyFromIri(iri: string): string | null {
  const m = /\/([A-Za-z]+)_\d+$/.exec(iri);
  if (m && PREFIX_FROM_IRI[m[1].toUpperCase()]) return PREFIX_FROM_IRI[m[1].toUpperCase()];
  if (iri.includes('msh')) return 'mesh';
  return null;
}

interface OlsDoc {
  iri?: string;
  label?: string;
  ontology_name?: string;
  ontology_prefix?: string;
  obo_id?: string;
  short_form?: string;
  description?: string | string[];
  type?: string;
  is_obsolete?: boolean;
}

function docDescription(d: OlsDoc): string {
  const desc = Array.isArray(d.description) ? d.description.join(' ') : (d.description ?? '');
  return trimSnippet(desc.replace(/<[^>]+>/g, ' '), 300);
}

function termLink(ontologyName: string | undefined, oboId: string | undefined, iri: string | undefined): string {
  if (ontologyName && oboId) return `https://www.ebi.ac.uk/ols4/ontologies/${ontologyName}/terms?obo_id=${encodeURIComponent(oboId)}`;
  return iri ?? '';
}

async function olsSearch(query: string, ontology: string | undefined, rows: number, signal?: AbortSignal): Promise<OlsDoc[]> {
  let url = `${OLS}/search?q=${encodeURIComponent(query)}&rows=${rows}&exact=false`;
  if (ontology) url += `&ontology=${encodeURIComponent(ontology.toLowerCase())}`;
  const data = await fetchJson<{ response?: { docs?: OlsDoc[] } }>(url, { signal });
  return data.response?.docs ?? [];
}

interface OntologySearchArgs {
  query: string;
  ontology?: string;
  max_results?: number;
}

export const ontologySearchTool: ToolDef<OntologySearchArgs> = {
  name: 'ontology_search',
  description:
    'Search biomedical ontologies through the EMBL-EBI Ontology Lookup Service (no API key): Gene Ontology (go), Disease Ontology (doid), Human Phenotype (hp), MONDO (mondo), ChEBI (chebi), UBERON (uberon), EFO (efo), Sequence Ontology (so), ECO (eco), MeSH (mesh) and many more. Returns OBO ids, labels, ontology, definitions and links. Read-only and automatic. Use ontology_fetch for definition, synonyms, parents and children.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Term or phrase to search for.' },
      ontology: { type: 'string', description: 'Optional ontology id to restrict to, e.g. go, doid, hp, mondo, chebi, uberon, efo, mesh.' },
      max_results: { type: 'integer', description: 'Maximum terms to return (1–15, default 6).' },
    },
    required: ['query'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${String(a.query ?? '').slice(0, 60)}${a.ontology ? ` [${a.ontology}]` : ''}`,
  async execute(args, rt) {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new ToolError('query must be a non-empty string.');
    const rows = Math.max(1, Math.min(15, Math.floor(Number(args.max_results) || 6)));
    const ont = typeof args.ontology === 'string' && args.ontology.trim() ? args.ontology.trim() : undefined;
    const docs = await olsSearch(args.query.trim(), ont, rows, rt.signal);
    if (!docs.length) {
      return { content: `No ontology terms found for "${args.query}"${ont ? ` in ${ont}` : ''}.`, display: `ontology_search "${args.query.slice(0, 50)}" · 0 terms`, ok: false };
    }
    const lines = docs.map((d, i) => {
      const desc = docDescription(d);
      return [
        `${i + 1}. ${d.label ?? '(no label)'} · ${d.obo_id ?? d.short_form ?? d.iri ?? '?'} · [${(d.ontology_prefix ?? d.ontology_name ?? '').toLowerCase()}]${d.is_obsolete ? ' (obsolete)' : ''}`,
        desc ? `   ${desc}` : '',
        `   ${d.iri ?? ''}`,
        `   ${termLink(d.ontology_name, d.obo_id, d.iri)}`,
      ]
        .filter(Boolean)
        .join('\n');
    });
    return {
      content: `OLS ontology terms for "${args.query}"${ont ? ` (ontology ${ont})` : ''}:\n\n${lines.join('\n\n')}`,
      display: `ontology_search "${args.query.slice(0, 50)}" · ${docs.length} term${docs.length === 1 ? '' : 's'}`,
      ok: true,
    };
  },
};

interface OlsTerm {
  iri?: string;
  label?: string;
  obo_id?: string;
  ontology_name?: string;
  ontology_prefix?: string;
  description?: string[];
  synonyms?: string[];
  is_obsolete?: boolean;
  has_children?: boolean;
  _links?: { parents?: { href?: string }; children?: { href?: string }; self?: { href?: string } };
}

async function fetchTermDetails(iri: string, ontology: string, signal?: AbortSignal): Promise<OlsTerm | null> {
  try {
    return await fetchJson<OlsTerm>(`${OLS}/ontologies/${encodeURIComponent(ontology)}/terms/${encodeURIComponent(encodeURIComponent(iri))}`, { signal });
  } catch {
    return null;
  }
}

async function relatedLabels(href: string | undefined, signal?: AbortSignal, limit = 25): Promise<string[]> {
  if (!href) return [];
  try {
    const data = await fetchJson<{ _embedded?: { terms?: OlsTerm[] } }>(`${href}&size=${limit}`, { signal, timeoutMs: 12_000 });
    return (data._embedded?.terms ?? []).map((t) => t.label ?? t.obo_id ?? '').filter(Boolean);
  } catch {
    return [];
  }
}

interface OntologyFetchArgs {
  id: string;
  ontology?: string;
}

export const ontologyFetchTool: ToolDef<OntologyFetchArgs> = {
  name: 'ontology_fetch',
  description:
    'Fetch one ontology term by OBO id (e.g. GO:0006915, DOID:10652, HP:0000118, MONDO:0005148, CHEBI:15365) or IRI. Returns label, definition, synonyms, obsolete flag, parents and direct children, with the OLS link. Read-only and automatic.',
  parameters: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'OBO id (PREFIX:LOCAL) or full ontology term IRI.' },
      ontology: { type: 'string', description: 'Optional ontology id (go, doid, hp, mondo, chebi, ...). Inferred when omitted.' },
    },
    required: ['id'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.id ?? '').slice(0, 60),
  async execute(args, rt) {
    if (typeof args.id !== 'string' || !args.id.trim()) throw new ToolError('id must be a non-empty string.');
    const id = args.id.trim();
    let ontology = typeof args.ontology === 'string' && args.ontology.trim() ? args.ontology.trim().toLowerCase() : '';
    let term: OlsTerm | null = null;

    if (/^https?:\/\//i.test(id)) {
      ontology = ontology || inferOntologyFromIri(id) || '';
      if (!ontology) {
        const docs = await olsSearch(id, undefined, 1, rt.signal);
        ontology = docs[0]?.ontology_name ?? '';
      }
      if (!ontology) throw new ToolError(`Could not tell which ontology "${id}" belongs to; pass ontology explicitly (e.g. go).`);
      term = await fetchTermDetails(id, ontology, rt.signal);
    } else {
      const m = /^([A-Za-z][A-Za-z0-9]*)[:_](\S+)$/.exec(id);
      if (!m) throw new ToolError('id must be an OBO id such as GO:0006915, or a full IRI.');
      const prefix = m[1].toUpperCase();
      ontology = ontology || PREFIX_FROM_IRI[prefix] || m[1].toLowerCase();
      const oboId = `${prefix}:${m[2]}`;
      const data = await fetchJson<{ _embedded?: { terms?: OlsTerm[] } }>(`${OLS}/ontologies/${encodeURIComponent(ontology)}/terms?obo_id=${encodeURIComponent(oboId)}`, { signal: rt.signal });
      term = data._embedded?.terms?.[0] ?? null;
      if (!term) {
        // Fall back to global search in case the ontology id differs from the prefix.
        const docs = await olsSearch(oboId, undefined, 1, rt.signal);
        const d = docs[0];
        if (d?.iri && d.ontology_name) term = await fetchTermDetails(d.iri, d.ontology_name, rt.signal);
        if (term?.ontology_name) ontology = term.ontology_name;
      }
    }
    if (!term) throw new ToolError(`Ontology term "${id}" was not found. Check the prefix and id (e.g. GO:0006915).`);

    const desc = (term.description ?? []).map((d) => d.replace(/<[^>]+>/g, ' ').trim()).filter(Boolean);
    let parents = await relatedLabels(term._links?.parents?.href, rt.signal);
    const children = await relatedLabels(term._links?.children?.href, rt.signal);
    if (!parents.length && Array.isArray((term as { parents?: string[] }).parents)) parents = (term as { parents?: string[] }).parents ?? [];
    const lines = [
      `${term.label ?? '(no label)'} · ${term.obo_id ?? ''} · [${(term.ontology_prefix ?? term.ontology_name ?? ontology).toLowerCase()}]${term.is_obsolete ? ' · OBSOLETE' : ''}`,
      `IRI: ${term.iri ?? ''}`,
      desc.length ? `\nDefinition: ${trimSnippet(desc.join(' '), 1500)}` : '',
      term.synonyms?.length ? `\nSynonyms: ${term.synonyms.slice(0, 12).join('; ')}${term.synonyms.length > 12 ? `; … (+${term.synonyms.length - 12})` : ''}` : '',
      parents.length ? `\nParents (${parents.length}): ${parents.join(', ')}` : '',
      children.length ? `\nDirect children (${children.length}${term.has_children ? '+' : ''}): ${children.join(', ')}` : term.has_children ? '\nDirect children: (present; list not returned)' : '',
      `\n${termLink(term.ontology_name ?? ontology, term.obo_id, term.iri)}`,
    ].filter(Boolean);
    const content = lines.join('\n');
    return { content, display: `ontology_fetch ${term.obo_id ?? id} · ${term.label ?? ''}`.slice(0, 110), ok: true };
  },
};
