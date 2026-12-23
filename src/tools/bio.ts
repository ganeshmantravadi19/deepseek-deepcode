/**
 * Built-in bio tools (public APIs, no keys):
 *   bio_search  — PubMed, UniProt, RCSB PDB, PubChem, ClinicalTrials.gov
 *   bio_fetch   — one record by id from the same sources
 */
import { fetchJson, fetchText, trimSnippet } from './net.ts';
import { ToolError, type ToolDef } from './types.ts';

const SOURCES = ['pubmed', 'uniprot', 'pdb', 'pubchem', 'clinicaltrials'] as const;
type BioSource = (typeof SOURCES)[number];

function asSource(v: unknown): BioSource {
  if (typeof v === 'string' && (SOURCES as readonly string[]).includes(v.toLowerCase())) return v.toLowerCase() as BioSource;
  throw new ToolError(`source must be one of: ${SOURCES.join(', ')}.`);
}

// --- PubMed ---------------------------------------------------------------

async function pubmedSearch(query: string, n: number, signal?: AbortSignal): Promise<string> {
  const es = await fetchJson<{ esearchresult?: { idlist?: string[]; count?: string } }>(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=${n}&sort=relevance&term=${encodeURIComponent(query)}`,
    { signal },
  );
  const ids = es.esearchresult?.idlist ?? [];
  if (!ids.length) return `No PubMed records for "${query}".`;
  const sum = await fetchJson<{ result?: Record<string, Record<string, unknown>> }>(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${ids.join(',')}`,
    { signal },
  );
  const res = sum.result ?? {};
  const items = ids.map((id) => {
    const r = res[id];
    if (!r) return `PMID ${id}`;
    const authors = ((r.authors as Array<{ name?: string }>) ?? []).map((a) => a.name).filter(Boolean);
    const authorStr = authors.slice(0, 3).join(', ') + (authors.length > 3 ? ', et al.' : '');
    const ids2 = (r.articleids as Array<{ idtype?: string; value?: string }>) ?? [];
    const doi = ids2.find((a) => a.idtype === 'doi')?.value;
    return [
      `PMID ${id} · ${String(r.pubdate ?? '')} · ${String(r.source ?? '')}`,
      `  ${trimSnippet(String(r.title ?? ''), 300)}`,
      `  ${authorStr}${doi ? ` · doi:${doi}` : ''}`,
      `  https://pubmed.ncbi.nlm.nih.gov/${id}/`,
    ].join('\n');
  });
  return `PubMed results for "${query}" (${es.esearchresult?.count ?? ids.length} total):\n\n${items.join('\n\n')}`;
}

async function pubmedFetch(id: string, signal?: AbortSignal): Promise<string> {
  const pmid = id.replace(/^pmid[:\s]*/i, '').trim();
  if (!/^\d+$/.test(pmid)) throw new ToolError('PubMed id must be a numeric PMID (e.g. 31452104).');
  const { text } = await fetchText(
    `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&id=${pmid}&rettype=abstract&retmode=text`,
    { signal, headers: { Accept: 'text/plain' }, timeoutMs: 25_000 },
  );
  const body = text.replace(/\r/g, '').trim();
  if (!body) throw new ToolError(`No PubMed record for PMID ${pmid}.`);
  return body.slice(0, 24_000) + (body.length > 24_000 ? '\n… [truncated]' : '');
}

// --- UniProt --------------------------------------------------------------

interface UniProtEntry {
  primaryAccession?: string;
  uniProtkbId?: string;
  entryType?: string;
  organism?: { scientificName?: string };
  proteinDescription?: {
    recommendedName?: { fullName?: { value?: string } };
    submissionNames?: Array<{ fullName?: { value?: string } }>;
  };
  sequence?: { length?: number };
}

function uniprotName(e: UniProtEntry): string {
  return (
    e.proteinDescription?.recommendedName?.fullName?.value ??
    e.proteinDescription?.submissionNames?.[0]?.fullName?.value ??
    '(unnamed)'
  );
}

async function uniprotSearch(query: string, n: number, signal?: AbortSignal): Promise<string> {
  const data = await fetchJson<{ results?: UniProtEntry[] }>(
    `https://rest.uniprot.org/uniprotkb/search?query=${encodeURIComponent(query)}&format=json&size=${n}&fields=accession,id,protein_name,organism_name,length`,
    { signal },
  );
  const rs = data.results ?? [];
  if (!rs.length) return `No UniProt entries for "${query}".`;
  const items = rs.map((e) => {
    const reviewed = (e.entryType ?? '').includes('Swiss-Prot') ? 'reviewed' : 'unreviewed';
    return [
      `${e.primaryAccession ?? '?'} · ${e.uniProtkbId ?? ''} · ${uniprotName(e)} · ${e.organism?.scientificName ?? '?'} · ${e.sequence?.length ?? '?'} aa · ${reviewed}`,
      `  https://www.uniprot.org/uniprotkb/${e.primaryAccession ?? ''}/entry`,
    ].join('\n');
  });
  return `UniProt results for "${query}":\n\n${items.join('\n')}`;
}

async function uniprotFetch(id: string, signal?: AbortSignal): Promise<string> {
  const acc = id.trim().toUpperCase();
  if (!/^[A-Z0-9]{6,10}(-\d+)?$/.test(acc)) throw new ToolError('UniProt id must be an accession such as P01308.');
  const e = await fetchJson<UniProtEntry & Record<string, unknown>>(
    `https://rest.uniprot.org/uniprotkb/${encodeURIComponent(acc)}.json`,
    { signal },
  );
  const genes = ((e.genes as Array<{ geneName?: { value?: string } }>) ?? []).map((g) => g.geneName?.value).filter(Boolean);
  const comments = (e.comments as Array<{ commentType?: string; texts?: Array<{ value?: string }> }>) ?? [];
  const fn = comments
    .filter((c) => c.commentType === 'FUNCTION')
    .flatMap((c) => (c.texts ?? []).map((t) => t.value ?? ''))
    .join(' ');
  const seq = String((e.sequence as { value?: string } | undefined)?.value ?? '');
  const lines = [
    `${e.primaryAccession} · ${e.uniProtkbId ?? ''} · ${uniprotName(e)}`,
    `Organism: ${e.organism?.scientificName ?? '?'}${genes.length ? ` · Gene: ${genes.join(', ')}` : ''} · Length: ${e.sequence?.length ?? '?'} aa · ${e.entryType ?? ''}`,
  ];
  if (fn) lines.push(`\nFunction: ${trimSnippet(fn, 1400)}`);
  if (seq) lines.push(`\nSequence (first 120 aa): ${seq.slice(0, 120)}${seq.length > 120 ? '…' : ''}`);
  lines.push(`\nhttps://www.uniprot.org/uniprotkb/${e.primaryAccession}/entry`);
  return lines.join('\n');
}

// --- RCSB PDB -------------------------------------------------------------

interface PdbEntry {
  struct?: { title?: string };
  exptl?: Array<{ method?: string }>;
  rcsb_entry_info?: {
    structure_determination_methodology?: string;
    resolution_combined?: number[];
    deposited_atom_count?: number;
    polymer_entity_count?: number;
    nonpolymer_entity_count?: number;
    experimental_method?: string;
  };
  rcsb_accession_info?: { initial_release_date?: string };
  rcsb_primary_citation?: { title?: string; journal_abbrev?: string; year?: number };
}

async function pdbEntry(id: string, signal?: AbortSignal): Promise<PdbEntry> {
  return fetchJson<PdbEntry>(`https://data.rcsb.org/rest/v1/core/entry/${encodeURIComponent(id)}`, { signal, timeoutMs: 15_000 });
}

function pdbLine(id: string, e: PdbEntry | null): string {
  if (!e) return `PDB ${id}`;
  const method = e.exptl?.[0]?.method ?? e.rcsb_entry_info?.experimental_method ?? e.rcsb_entry_info?.structure_determination_methodology ?? '?';
  const res = e.rcsb_entry_info?.resolution_combined?.[0];
  const date = (e.rcsb_accession_info?.initial_release_date ?? '').slice(0, 10);
  return `PDB ${id} · ${method}${res ? ` · ${res} Å` : ''}${date ? ` · released ${date}` : ''}\n  ${trimSnippet(e.struct?.title, 240)}`;
}

async function pdbSearch(query: string, n: number, signal?: AbortSignal): Promise<string> {
  const body = JSON.stringify({
    query: { type: 'terminal', service: 'full_text', parameters: { value: query } },
    return_type: 'entry',
    request_options: { paginate: { start: 0, rows: n } },
  });
  const data = await fetchJson<{ total_count?: number; result_set?: Array<{ identifier: string }> }>('https://search.rcsb.org/rcsbsearch/v2/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal,
  });
  const ids = (data.result_set ?? []).map((r) => r.identifier);
  if (!ids.length) return `No PDB entries for "${query}".`;
  const entries = await Promise.allSettled(ids.map((id) => pdbEntry(id, signal)));
  const items = ids.map((id, i) => {
    const r = entries[i];
    return pdbLine(id, r.status === 'fulfilled' ? r.value : null);
  });
  return `RCSB PDB results for "${query}" (${data.total_count ?? ids.length} total):\n\n${items.join('\n')}`;
}

async function pdbFetch(id: string, signal?: AbortSignal): Promise<string> {
  const pdbId = id.trim().toUpperCase();
  if (!/^[0-9][A-Z0-9]{3}$/.test(pdbId)) throw new ToolError('PDB id must be a 4-character entry id such as 1BZV.');
  const e = await pdbEntry(pdbId, signal);
  const ci = e.rcsb_entry_info ?? {};
  const cit = e.rcsb_primary_citation;
  const lines = [
    pdbLine(pdbId, e),
    `Atoms: ${ci.deposited_atom_count ?? '?'} · polymer entities: ${ci.polymer_entity_count ?? '?'} · non-polymer entities: ${ci.nonpolymer_entity_count ?? '?'}`,
  ];
  if (cit?.title) lines.push(`Primary citation: ${trimSnippet(cit.title, 240)} (${cit.journal_abbrev ?? ''} ${cit.year ?? ''})`.replace(/\s+\)/, ')'));
  lines.push(`https://www.rcsb.org/structure/${pdbId}`);
  return lines.join('\n');
}

// --- PubChem --------------------------------------------------------------

interface PcProp {
  CID?: number;
  Title?: string;
  MolecularFormula?: string;
  MolecularWeight?: string;
  IUPACName?: string;
  ConnectivitySMILES?: string;
  CanonicalSMILES?: string;
}

async function pubchemProps(cids: number[], signal?: AbortSignal): Promise<PcProp[]> {
  const data = await fetchJson<{ PropertyTable?: { Properties?: PcProp[] } }>(
    `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/cid/${cids.join(',')}/property/Title,MolecularFormula,MolecularWeight,IUPACName,CanonicalSMILES/JSON`,
    { signal },
  );
  return data.PropertyTable?.Properties ?? [];
}

async function pubchemCids(query: string, limit: number, signal?: AbortSignal): Promise<number[]> {
  if (/^\d+$/.test(query.trim())) return [Number(query.trim())];
  const data = await fetchJson<{ IdentifierList?: { CID?: number[] } }>(
    `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/${encodeURIComponent(query.trim())}/cids/JSON`,
    { signal },
  );
  return (data.IdentifierList?.CID ?? []).slice(0, limit);
}

function pubchemLine(p: PcProp): string {
  const smiles = p.CanonicalSMILES ?? p.ConnectivitySMILES ?? '';
  return [
    `CID ${p.CID ?? '?'} · ${p.Title ?? '(no title)'} · ${p.MolecularFormula ?? '?'} · MW ${p.MolecularWeight ?? '?'}`,
    p.IUPACName ? `  IUPAC: ${trimSnippet(p.IUPACName, 200)}` : '',
    smiles ? `  SMILES: ${smiles}` : '',
    `  https://pubchem.ncbi.nlm.nih.gov/compound/${p.CID ?? ''}`,
  ]
    .filter(Boolean)
    .join('\n');
}

async function pubchemSearch(query: string, n: number, signal?: AbortSignal): Promise<string> {
  let cids: number[];
  try {
    cids = await pubchemCids(query, n, signal);
  } catch (e) {
    if (e instanceof ToolError && /HTTP 404/.test(e.message)) return `No PubChem compound found for "${query}".`;
    throw e;
  }
  if (!cids.length) return `No PubChem compound found for "${query}".`;
  const props = await pubchemProps(cids, signal);
  return `PubChem results for "${query}":\n\n${props.map(pubchemLine).join('\n\n')}`;
}

async function pubchemFetch(id: string, signal?: AbortSignal): Promise<string> {
  const raw = id.replace(/^cid[:\s]*/i, '').trim();
  const cids = /^\d+$/.test(raw) ? [Number(raw)] : await pubchemCids(raw, 1, signal);
  if (!cids.length) throw new ToolError(`No PubChem compound found for "${id}".`);
  const props = await pubchemProps(cids.slice(0, 1), signal);
  if (!props.length) throw new ToolError(`No PubChem properties for CID ${cids[0]}.`);
  return pubchemLine(props[0]);
}

// --- ClinicalTrials.gov ---------------------------------------------------

interface CtStudy {
  protocolSection?: Record<string, Record<string, unknown>>;
}

function ctField(ps: Record<string, Record<string, unknown>> | undefined, mod: string, key: string): unknown {
  return ps?.[mod]?.[key];
}

async function ctSearch(query: string, n: number, signal?: AbortSignal): Promise<string> {
  const fields = 'NCTId,BriefTitle,OverallStatus,Phase,Condition,InterventionName,StartDate,LeadSponsorName';
  const data = await fetchJson<{ studies?: CtStudy[]; totalCount?: number }>(
    `https://clinicaltrials.gov/api/v2/studies?query.term=${encodeURIComponent(query)}&pageSize=${n}&fields=${fields}`,
    { signal },
  );
  const studies = data.studies ?? [];
  if (!studies.length) return `No ClinicalTrials.gov studies for "${query}".`;
  const items = studies.map((s) => {
    const p = s.protocolSection;
    const id = String(ctField(p, 'identificationModule', 'nctId') ?? '?');
    const title = trimSnippet(String(ctField(p, 'identificationModule', 'briefTitle') ?? ''), 240);
    const status = String(ctField(p, 'statusModule', 'overallStatus') ?? '?');
    const phases = (ctField(p, 'designModule', 'phases') as string[] | undefined) ?? [];
    const conds = (ctField(p, 'conditionsModule', 'conditions') as string[] | undefined) ?? [];
    const ints = ((ctField(p, 'armsInterventionsModule', 'interventions') as Array<{ name?: string }> | undefined) ?? []).map((i) => i.name).filter(Boolean);
    const sponsor = String((ctField(p, 'sponsorCollaboratorsModule', 'leadSponsor') as { name?: string } | undefined)?.name ?? '');
    const start = String((ctField(p, 'statusModule', 'startDateStruct') as { date?: string } | undefined)?.date ?? '');
    return [
      `${id} · ${status}${phases.length ? ` · ${phases.join('/')}` : ''}${start ? ` · start ${start}` : ''}`,
      `  ${title}`,
      `  ${[conds.length ? `Conditions: ${conds.join(', ')}` : '', ints.length ? `Interventions: ${ints.join(', ')}` : '', sponsor ? `Sponsor: ${sponsor}` : ''].filter(Boolean).join(' · ')}`,
      `  https://clinicaltrials.gov/study/${id}`,
    ].join('\n');
  });
  return `ClinicalTrials.gov results for "${query}"${data.totalCount ? ` (${data.totalCount} total)` : ''}:\n\n${items.join('\n\n')}`;
}

async function ctFetch(id: string, signal?: AbortSignal): Promise<string> {
  const nct = id.trim().toUpperCase();
  if (!/^NCT\d{8}$/.test(nct)) throw new ToolError('ClinicalTrials.gov id must look like NCT01234567.');
  const s = await fetchJson<CtStudy>(`https://clinicaltrials.gov/api/v2/studies/${nct}`, { signal });
  const p = s.protocolSection ?? {};
  const idMod = p.identificationModule ?? {};
  const statusMod = p.statusModule ?? {};
  const design = p.designModule ?? {};
  const conds = (p.conditionsModule?.conditions as string[] | undefined) ?? [];
  const ints = ((p.armsInterventionsModule?.interventions as Array<{ type?: string; name?: string }> | undefined) ?? []).map((i) => `${i.name ?? ''}${i.type ? ` (${i.type})` : ''}`).filter((x) => x.trim());
  const sponsor = String((p.sponsorCollaboratorsModule?.leadSponsor as { name?: string } | undefined)?.name ?? '');
  const enroll = (design.enrollmentInfo as { count?: number; type?: string } | undefined)?.count;
  const summary = String(p.descriptionModule?.briefSummary ?? '');
  const outcomes = ((p.outcomesModule?.primaryOutcomes as Array<{ measure?: string; timeframe?: string }> | undefined) ?? []).slice(0, 6).map((o) => `  - ${o.measure ?? ''}${o.timeframe ? ` (${o.timeframe})` : ''}`);
  const lines = [
    `${nct} · ${String(statusMod.overallStatus ?? '?')} · ${String(idMod.briefTitle ?? '')}`,
    `Phases: ${((design.phases as string[] | undefined) ?? []).join('/') || '—'} · Enrollment: ${enroll ?? '—'} · Start: ${(statusMod.startDateStruct as { date?: string } | undefined)?.date ?? '—'} · Completion: ${(statusMod.completionDateStruct as { date?: string } | undefined)?.date ?? '—'}`,
    conds.length ? `Conditions: ${conds.join(', ')}` : '',
    ints.length ? `Interventions: ${ints.join(', ')}` : '',
    sponsor ? `Sponsor: ${sponsor}` : '',
    summary ? `\nBrief summary:\n${trimSnippet(summary, 2500)}` : '',
    outcomes.length ? `\nPrimary outcomes:\n${outcomes.join('\n')}` : '',
    `\nhttps://clinicaltrials.gov/study/${nct}`,
  ].filter((l) => l !== '');
  return lines.join('\n').slice(0, 12_000);
}

// --- Tools ----------------------------------------------------------------

interface BioSearchArgs {
  source: BioSource;
  query: string;
  max_results?: number;
}

export const bioSearchTool: ToolDef<BioSearchArgs> = {
  name: 'bio_search',
  description:
    'Search public biology databases (no API key): source "pubmed" (biomedical literature), "uniprot" (protein sequences/function), "pdb" (experimental 3D structures), "pubchem" (chemical compounds) or "clinicaltrials" (ClinicalTrials.gov studies). Returns structured summaries with ids and links. Read-only and automatic. Use bio_fetch for a full record.',
  parameters: {
    type: 'object',
    properties: {
      source: { type: 'string', enum: [...SOURCES], description: 'Which database to search.' },
      query: { type: 'string', description: 'Search terms (gene, protein, compound, disease, topic...).' },
      max_results: { type: 'integer', description: 'Maximum records to return (1–15, default 5).' },
    },
    required: ['source', 'query'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.source} · ${String(a.query ?? '').slice(0, 70)}`,
  async execute(args, rt) {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new ToolError('query must be a non-empty string.');
    const source = asSource(args.source);
    const n = Math.max(1, Math.min(15, Math.floor(Number(args.max_results) || 5)));
    const q = args.query.trim();
    const content =
      source === 'pubmed'
        ? await pubmedSearch(q, n, rt.signal)
        : source === 'uniprot'
          ? await uniprotSearch(q, n, rt.signal)
          : source === 'pdb'
            ? await pdbSearch(q, n, rt.signal)
            : source === 'pubchem'
              ? await pubchemSearch(q, n, rt.signal)
              : await ctSearch(q, n, rt.signal);
    const count = (content.match(/^(?:PMID |[A-Z0-9]{6,10} · |PDB |CID |NCT\d)/gm) ?? []).length;
    return { content, display: `bio_search ${source} "${q.slice(0, 50)}" · ${count || 'no'} record${count === 1 ? '' : 's'}`, ok: true };
  },
};

interface BioFetchArgs {
  source: BioSource;
  id: string;
}

export const bioFetchTool: ToolDef<BioFetchArgs> = {
  name: 'bio_fetch',
  description:
    'Fetch one full record from a public biology database: source "pubmed" with a PMID (abstract), "uniprot" with an accession (function + sequence), "pdb" with a 4-character id (structure summary), "pubchem" with a CID or compound name (properties), "clinicaltrials" with an NCT id (study summary and outcomes). Read-only and automatic.',
  parameters: {
    type: 'object',
    properties: {
      source: { type: 'string', enum: [...SOURCES], description: 'Which database to query.' },
      id: { type: 'string', description: 'Record id: PMID, UniProt accession, PDB id, PubChem CID/name, or NCT id.' },
    },
    required: ['source', 'id'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.source} · ${String(a.id ?? '').slice(0, 40)}`,
  async execute(args, rt) {
    if (typeof args.id !== 'string' || !args.id.trim()) throw new ToolError('id must be a non-empty string.');
    const source = asSource(args.source);
    const id = args.id.trim();
    const content =
      source === 'pubmed'
        ? await pubmedFetch(id, rt.signal)
        : source === 'uniprot'
          ? await uniprotFetch(id, rt.signal)
          : source === 'pdb'
            ? await pdbFetch(id, rt.signal)
            : source === 'pubchem'
              ? await pubchemFetch(id, rt.signal)
              : await ctFetch(id, rt.signal);
    return { content, display: `bio_fetch ${source} ${id.slice(0, 40)} · ${content.length.toLocaleString('en-US')} chars`, ok: true };
  },
};
