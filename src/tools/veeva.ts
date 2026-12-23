/**
 * Built-in Veeva tools (local, no network):
 *   veeva_guide    — curated reference for Veeva Vault Platform REST APIs (auth, VQL,
 *                    objects, documents, workflows, bulk API, errors) and the clinical,
 *                    quality, regulatory and CRM product families
 *   veeva_vql_lint — deterministic static checks on a Vault VQL query
 */
import { ToolError, type ToolDef } from './types.ts';

const TOPICS: Record<string, { title: string; body: string }> = {
  overview: {
    title: 'Veeva overview — Vault Platform and product families',
    body: `Veeva Systems provides cloud applications for life sciences on the Veeva Vault Platform (a regulated content and data management platform built around documents, objects, workflows and lifecycles).
Products: Vault Quality (QMS: QualityDocs, QMS, Validation Management, Training, LIMS connections), Vault RIM (Regulatory Information Management: submissions, registrations, publishing), Vault Clinical (Clinical Data Management CDMS, Clinical Operations / CTMS, Study Start-up, eTMF), Vault Safety, Vault PromoMats and Vault MedComms (commercial content), Vault CRM (formerly CRM + Medical CRM, built on the Vault Platform), Vault Connections / Direct Data.
Vault API basics: every Vault has a base URL https://<domain>.veevavault.com/api/<version>/ (e.g. v24.1, v25.1 — use the latest version your Vault supports). Most resources are either documents (versioned files with metadata, lifecycle & workflows) or objects (custom/standard records with fields and relationships) or vobjects (object records with a view/link).
Core concepts: metadata (document types, subtypes, classifications; objects, fields, object types), lifecycles and states, workflows, users/groups/security profiles/permission sets, audit trails, sandboxes, configuration migration (Vault Package / Vault Loader / Metadata API).
Integration patterns: REST API (JSON), Bulk API (CSV for large data loads/extracts using job ids), Vault Loader CLI, Vault Java SDK / VAPIL (custom code executed inside Vault), MuleSoft / middleware connectors, webhooks/notifications where available.`,
  },
  auth: {
    title: 'Vault API authentication & sessions',
    body: `Session authentication (username/password): POST https://<vault>.veevavault.com/api/v24.1/auth with Content-Type: application/x-www-form-urlencoded body username=<user>&password=<pass>. Response includes sessionId (send as header Authorization: <sessionId> on later calls) and userId, vaultIds etc. Use the sessionId until expiry; call /api/{version}/auth/refresh or re-authenticate before expiry. Some Vaults require a 2FA/verification step or disallow password auth for API users — prefer OAuth 2.0 / OpenID Connect (Authorization Code with PKCE) with the Vault's configured identity provider for integrations and service accounts.
OAuth 2.0: obtain an access token from the configured IdP / Vault OAuth endpoints (client id/secret or public client), then call Vault APIs with Authorization: Bearer <access_token>. Scoped access is governed by the user's security profile, permission sets and the OAuth client's scopes.
Best practices: dedicated integration user with minimal security profile; never hardcode credentials in code (env vars or secret manager); rotate secrets; log out sessions (DELETE/POST /api/{version}/auth/logout? — see the current API reference) when done; respect the Vault API concurrency and rate limits (too many sessions/requests return 429 or 400 errors with "API_LIMIT" type messages — back off, pool sessions, avoid per-request logins).
Versioning: the version in the URL (v24.1, v24.2, ...) selects API behaviour. Use the newest version supported by your Vault.`,
  },
  vql: {
    title: 'VQL — Vault Query Language',
    body: `VQL is a SQL-like read-only query language for Vault objects (and documents as the "documents" object). Execute with GET /api/{version}/query?q=<URL-encoded VQL> (returns data, metadata, responseDetails incl. size/offset, etc.).
Syntax essentials: SELECT <fields> FROM <object> [WHERE <conditions>] [ORDER BY <field> ASC|DESC] [LIMIT <n>]. Fields are API names (e.g. id, name__v, status__v, created_date, modified_date, owner__v). Use backticks for unusual names if needed.
Operators: =, !=, <>, <, >, <=, >=, LIKE (with % and _), IN (list), CONTAINS (picklist/token matching), AND, OR, NOT, parentheses. Dates use ISO format (YYYY-MM-DD or YYYY-MM-DDTHH:MM:SSZ). Null checks: = null / != null.
Relationships: traverse parent/lookup fields with dot notation (e.g. product__v.name__v) or use relationship subqueries such as WHERE id IN (SELECT ... FROM ...). VQL does NOT support arbitrary joins, GROUP BY, HAVING, aggregates like COUNT(*) in the SELECT list, or UNION — run multiple queries and aggregate client-side instead.
Limits & pagination: always add LIMIT (small pages, e.g. LIMIT 100–1000) and page through results using the returned pagination info / offset-style parameters supported by the endpoint; sort by a stable field such as id to keep paging consistent. Prefer selecting only the fields you need. If a query times out, narrow filters (indexed fields: id, name__v, object type, dates), avoid leading-wildcard LIKE, and split by time ranges.
Examples: SELECT id, name__v, status__v FROM product__v WHERE status__v = 'active__v' ORDER BY name__v LIMIT 100; SELECT id, name__v FROM documents WHERE document_number__v LIKE 'Q-%' AND created_date >= '2025-01-01T00:00:00Z' LIMIT 200.`,
  },
  documents: {
    title: 'Documents API — create, versions, files, renditions',
    body: `Documents are managed through /api/{version}/documents and /api/{version}/objects/documents:
- Create a document from a local file: POST /api/{version}/objects/documents with multipart/form-data (file part, plus fields such as name__v, type__v, subtype__v, classification__v, lifecycle__v, and any required fields). The response returns the new document id and version.
- Create a document from an existing file in Vault: POST /api/{version}/objects/documents with JSON body and file reference fields (see the API reference for "Create Document from Existing File").
- Create a new version of an existing document: POST /api/{version}/objects/documents/{document_id} with the file (multipart) and optional fields like major_version_number__v/minor_version_number__v.
- Update document metadata: PUT /api/{version}/objects/documents/{document_id} with JSON field values (respect lifecycle/state and field editability).
- Retrieve: GET /api/{version}/objects/documents/{document_id} returns metadata; GET /api/{version}/objects/documents/{document_id}/versions[/{version_id}] lists versions; download a file via the file URL in the response (e.g. /api/{version}/objects/documents/{id}/versions/{v}/file for the latest/original).
- Renditions (e.g. PDF/Viewer): request via rendition endpoints or the document's renditions link; check status until available.
- Import documents in bulk: Vault Loader with a CSV mapping file, or the Bulk API.
Common fields: name__v, number__v (auto-number), title__v, type__v, subtype__v, classification__v, lifecycle__v, status__v, major_version_number__v, minor_version_number__v, owner__v, created_by__v. Field API names vary by Vault — read /api/{version}/metadata/vobjects/documents (and /metadata/vobjects) first.`,
  },
  objects: {
    title: 'Objects API — CRUD, metadata, object types, relationships',
    body: `Standard and custom objects live under /api/{version}/vobjects/{object_name} for record operations (and /metadata/vobjects/{object_name} for metadata):
- Describe: GET /api/{version}/metadata/vobjects/{object} (fields, types, required, picklists), GET /metadata/vobjects/{object}/objecttypes, GET /metadata/vobjects/{object}/fields/{field} (picklist values, relationships).
- Query: GET /api/{version}/query?q=SELECT ... FROM {object} WHERE ... LIMIT ...
- Read one: GET /api/{version}/vobjects/{object}/{id} (full record, relationships, actions).
- Create: POST /api/{version}/vobjects/{object} with JSON body containing field API names (e.g. {"name__v": "...", "status__v": "active__v"}). Required fields and editability depend on the object and record state.
- Update: PUT /api/{version}/vobjects/{object}/{id} with only the changed fields.
- Delete: DELETE /api/{version}/vobjects/{object}/{id} (usually only allowed in certain states/permissions; prefer lifecycle actions).
- Object record actions/workflows: POST /api/{version}/objects/{object}/{id}/actions/{action} or workflow initiation endpoints (e.g. POST /api/{version}/objects/{object}/{id}/workflows or .../actions/{workflow_action__v} depending on Vault configuration) — use the record's "actions" metadata to discover valid actions.
- Batch/bulk: Bulk API (/api/{version}/objects/{object}/batch or jobs — create CSV job, upload file, start job, poll status) or Vault Loader for large imports.
Relationships: lookup fields reference parent objects (e.g. product__v points to product__v record); VQL dot-notation reads parent fields. Object types (record types) constrain fields/picklists and must be set on create. Deep copies and lifecycle states control locking and editability; handle 400 "FIELD_NOT_EDITABLE" / state errors by inspecting the record's actions and state.`,
  },
  workflows: {
    title: 'Workflows, lifecycle actions and approvals',
    body: `Vault workflows automate review/approval of documents and object records. Through the API:
- Discover: document/record metadata and "actions" links list the available lifecycle/workflow actions for that record in its current state (e.g. /api/{version}/objects/documents/{id} → actions or "available_actions" in metadata). Action API names often end in __c or __v (e.g. start_review__c, approve__c).
- Start a workflow: POST to the record's action URL for the workflow-start action with JSON parameters (participants, due dates, comments when the action prompts for them). The API reference documents "Initiate Workflow" / "Execute Document Action" style endpoints per Vault version.
- Document states: lifecycle states (e.g. Draft, In Review, Approved, Effective, Obsolete) change via lifecycle actions; state changes can trigger workflows and set field editability.
- Object workflows: custom object workflows run on object records and are initiated through the record's workflow action endpoints; participant fields (users, groups) are passed in the request body.
- Checking status: retrieve the record/workflow (workflow tasks are visible via the record's workflow endpoints or the workflow metadata) and VQL on workflow task objects where exposed. Notifications go to task assignees in Vault (and email if configured).
- Typical integrations: create document → start review → poll state → on approval publish to another system; or create quality event (QMS) → start workflow → capture CAPA records. Respect Vault configuration — workflows are highly Vault-specific, so inspect metadata and use the API reference for the exact endpoint in your version.`,
  },
  bulk: {
    title: 'Bulk API, Vault Loader and migration tools',
    body: `For large data volumes prefer Bulk API / Vault Loader over thousands of REST calls.
Bulk API pattern: create a job (POST /api/{version}/objects/{object}/batch or /api/{version}/vobjects/{object} batch endpoints per the API reference, passing operation type and CSV metadata) → upload the CSV payload → start the job → poll job status → download results/success and error files. For extracts: create an extract job with the VQL query, poll until complete, download the CSV. Limits: one active bulk job per object (or per Vault) — check the API reference; CSV sizes may be capped (e.g. 10 MB / 1,000,000 rows); concurrent bulk job limits apply.
Vault Loader (CLI): vload load / vload extract — CSV + mapping, supports objects, documents, users, etc. Useful for migrations and QA.
Configuration migration: Vault Package (VPK) for metadata packages, or configuration migration via Vault Compare/Migrate; Metadata API (GET /api/{version}/metadata/...) for auditing object/field definitions.
Performance & reliability: chunk CSVs, validate required fields/picklists before upload (download picklist metadata), map record ids (save Vault id after creation for relationships), handle partial failures from the error file, and use sandbox Vaults for testing. API rate limits and session limits still apply during bulk work.`,
  },
  errors: {
    title: 'Errors, limits and troubleshooting',
    body: `Vault API errors return JSON with "responseStatus": "FAILURE", "errors": [{ "type": "...", "message": "..." }] (HTTP 4xx/5xx). Common types: INVALID_SESSION_ID / AUTHENTICATION_FAILED (re-authenticate; sessions expire after inactivity), API_LIMIT_EXCEEDED / REQUEST_LIMIT (rate/concurrency limit — back off with jitter, pool sessions, avoid logging in per request), VALIDATION_ERRORS / INVALID_FIELD_VALUE / FIELD_NOT_EDITABLE / REQUIRED_FIELD_MISSING (check field metadata, picklists, state editability, object type), PERMISSION_DENIED / INSUFFICIENT_PRIVILEGES (security profile / permission set / record sharing), DOCUMENT_NOT_FOUND / RECORD_NOT_FOUND (id or wrong object), QUERY_TIMEOUT (narrow filters, add LIMIT, use indexed fields, split by date), NOT_FOUND for wrong API version/endpoint (check /api/{version}/... and the latest API reference on developer.veeva.com), DUPLICATE_RECORD (unique fields/duplicate rules), LOCKED_RECORD / INVALID_STATE_FOR_ACTION (refresh record state and available actions).
Debugging tips: log the full responseStatus details (but never credentials or session ids in logs); use a sandbox first; verify API version compatibility; check sandbox vs production Vault URL; confirm the user has the right security profile, permission sets and document/object sharing.`,
  },
  clinical: {
    title: 'Veeva Clinical (Vault CDMS / Clinical Operations)',
    body: `Vault CDMS (Clinical Data Management): EDC (electronic data capture) for clinical trials — study build (visit schedules, forms, edit checks), data entry, queries & SDV, coding (MedDRA/WHO Drug), data extracts and exports to SDTM/ADaM, integrations to statistical environments. APIs/CLI tools include Vault CDMS API endpoints for study data, extracts and jobs (study-specific configuration, base URL per Vault).
Vault Clinical Operations (CTMS / Study Start-up / eTMF): study milestones, country/site startup tasks, site contacts and documents, monitoring visits, issues, eTMF filing and completeness. Vault eTMF API: documents under /api/{version}/objects/documents and eTMF-specific objects (study, study country, study site, TMF documents, expected documents), workflows for QC/review, and reporting via VQL. Vault Study Start-Up objects track site activation requirements and tasks.
Integration patterns: master study/site data loaded from CTMS into eTMF/CDMS, documents synced via Vault-to-Vault connections or API, TMF completeness reporting via VQL on document/expected-document objects, GCP/21 CFR Part 11 considerations (audit trails, e-signatures, validation/CSA of integrations).`,
  },
  quality: {
    title: 'Veeva Vault Quality (QMS, QualityDocs, validation)',
    body: `Vault QMS manages quality events: deviations, investigations, CAPAs, change controls, complaints, audits/inspections, supplier quality, training (curricula, training records), validation management (CSV documentation: URS, IQ/OQ/PQ, validation packages), LIMS connections and batch release where configured.
Core objects (names vary by Vault configuration): quality event objects per type, investigation/CAPA records, change control objects, audit records, training transcripts; documents (SOPs, protocols, reports) with lifecycles and workflows. Typical API usage: create a quality event record from an external system (LIMS, MES, monitoring), start its workflow, attach source documents (create document + relationship), query open events/CAPAs by status/owner/due date via VQL, upload training completion records, extract validation documents.
Regulatory context: GxP validation of the Vault configuration and integrations (computer software assurance, audit trails on records/documents, e-signatures with meaning, data integrity ALCOA+), health authority inspections (audit trail exports and reporting), record retention (Vault archive/retention policies). Use the Quality Guide: gxp_guide for validation and data-integrity expectations.`,
  },
  regulatory: {
    title: 'Veeva Vault RIM (Regulatory Information Management)',
    body: `Vault RIM manages product registrations and submissions: product family/product → country/registration → submission → submission documents and published output. Modules: Vault Registrations (licenses, registrations, variations, renewals, health authority correspondence), Vault Submissions (submission content planning, authoring, publishing), Vault Submissions Publishing (eCTD compiling/validating/publishing; eCTD 4.0 support), Vault Submissions Archive (view published submissions).
Common objects: product__v, country__v, registration__v, submission__v, submission_document__v, health_authority__v, etc. (API names depend on configuration). Key flows: create/update registration records, link submission documents (documents API) to submission records, trigger publishing workflows, track submission status/milestones, query upcoming submissions by agency/region/date via VQL, generate reports for regulatory operations.
Regulatory context: eCTD/mectd regional requirements (FDA ESG, EMA eSubmission Gateway/CESP, regional gateways), validation criteria for published packages, controlled terminology/picklists. API integrations usually sync submissions and registration metadata with planning tools (e.g. RIM ↔ project planning) and document management.`,
  },
  crm: {
    title: 'Veeva Vault CRM & Vault Platform data APIs',
    body: `Veeva CRM (now Veeva Vault CRM, built on the Vault Platform) is used for field-force and medical/commercial engagement: accounts (HCPs, HCOs), contacts, territory alignment, calls/activities, content (CLM), approved email, medical inquiries.
Vault CRM exposes Vault Platform APIs: REST API on the CRM Vault (objects, query via VQL), Vault Java SDK/VAPIL for custom logic, and data loaders for initial/ongoing sync. Common integration patterns: master data sync from MDM/ERP to accounts/territories, engagement and consent data flowing out to data warehouses via Bulk API/extracts, content from PromoMats linked to approved email/CLM.
For legacy Veeva CRM (Salesforce-based), integration used the Veeva CRM APIs and Salesforce REST/Bulk APIs; Vault CRM moves to Vault REST API + VQL conventions. Check the Vault CRM API documentation for object names (e.g. account, contact, call) and use VQL for reads. Respect consent and privacy rules (GDPR, local HCBI rules) when syncing HCP data.`,
  },
  sandbox: {
    title: 'Sandboxes, testing and release management',
    body: `Vault sandboxes are copies of configuration (and optionally data) used for testing before production changes: sandbox Vaults have their own URLs (e.g. <vault>-sb1.veevavault.com? — check the actual sandbox URL in Vault Admin), separate credentials and API limits. Typical flow: build/test configuration and integrations in sandbox, run validation/user acceptance testing, then migrate configuration via Vault Package/configuration migration tools to production; data migrations are tested separately with Vault Loader/Bulk API.
API considerations for testing: parameterise the Vault URL, credentials and API version per environment (config/env vars); never point automated tests at production without explicit approval; respect non-production data-privacy rules (use anonymised/test data); for integrations, test error paths (401/403/429/validation errors), retries and idempotency.
Release management: track Vault releases (Veeva seasonal releases three times a year) and API version support; re-test integrations against the release notes and sandbox; monitor API concurrency limits; maintain a change log of configuration and metadata dependencies (field API names, picklists, lifecycles, workflows).`,
  },
};

const ALIASES: Record<string, string> = {
  authentication: 'auth', login: 'auth', oauth: 'auth', session: 'auth', token: 'auth',
  query: 'vql', querylanguage: 'vql',
  document: 'documents', docs: 'documents', files: 'documents', renditions: 'documents',
  object: 'objects', vobjects: 'objects', metadata: 'objects', crud: 'objects', records: 'objects',
  workflow: 'workflows', lifecycle: 'workflows', approval: 'workflows', actions: 'workflows',
  bulkapi: 'bulk', loader: 'bulk', vload: 'bulk', migration: 'bulk', import: 'bulk',
  error: 'errors', limits: 'errors', troubleshooting: 'errors', ratelimit: 'errors',
  cdms: 'clinical', ctms: 'clinical', etmf: 'clinical', clinicaloperations: 'clinical', study: 'clinical',
  qms: 'quality', qualitydocs: 'quality', validation: 'quality', training: 'quality',
  rim: 'regulatory', submissions: 'regulatory', ectd: 'regulatory', registration: 'regulatory',
  vaultcrm: 'crm', commercial: 'crm', promo: 'crm', promomats: 'crm', medical: 'crm',
  sandbox: 'sandbox', testing: 'sandbox', release: 'sandbox', environments: 'sandbox',
  platform: 'overview', vault: 'overview', products: 'overview',
};

interface VeevaGuideArgs {
  topic?: string;
  query?: string;
}

export const veevaGuideTool: ToolDef<VeevaGuideArgs> = {
  name: 'veeva_guide',
  description:
    'Local curated reference for Veeva Vault development and integration. Pass "topic" (overview, auth, vql, documents, objects, workflows, bulk, errors, clinical, quality, regulatory, crm, sandbox) to read guidance (endpoints, authentication, VQL, document/object CRUD, bulk jobs, error handling, product families), or "query" to search all topics. No network. General technical guidance — confirm exact endpoints and field names against the current Veeva API reference for your Vault version.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Topic to read (e.g. auth, vql, documents, objects, workflows, bulk, errors).' },
      query: { type: 'string', description: 'Keywords to search across all Veeva topics.' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.topic ?? a.query ?? 'overview').slice(0, 50),
  async execute(args) {
    const note = '\n\n— General technical guidance; confirm exact endpoints, parameters and field API names against the current Veeva Vault API reference for your Vault version.';
    if (typeof args.topic === 'string' && args.topic.trim()) {
      const n = args.topic.trim().toLowerCase().replace(/[\s_-]+/g, '');
      const keys = Object.keys(TOPICS);
      let key = keys.find((k) => k.toLowerCase() === n);
      if (!key) key = keys.find((k) => k.toLowerCase().includes(n) || TOPICS[k].title.toLowerCase().includes(n));
      if (!key) key = ALIASES[n];
      if (key && TOPICS[key]) return { content: `${TOPICS[key].title} [topic: ${key}]\n\n${TOPICS[key].body}${note}`, display: `veeva_guide · ${key}`, ok: true };
      if (!(typeof args.query === 'string' && args.query.trim())) {
        return { content: `Unknown topic "${args.topic}". Available topics: ${keys.join(', ')}.`, display: 'veeva_guide · unknown topic', ok: false };
      }
    }
    if (typeof args.query === 'string' && args.query.trim()) {
      const words = args.query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const hits: Array<{ key: string; title: string; lines: string[]; score: number }> = [];
      for (const [key, topic] of Object.entries(TOPICS)) {
        const scored = topic.body
          .split('\n')
          .map((line) => ({ line, s: words.reduce((acc, w) => acc + (line.toLowerCase().includes(w) ? 1 : 0), 0) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s);
        if (scored.length) hits.push({ key, title: topic.title, lines: scored.slice(0, 10).map((x) => x.line), score: scored.reduce((a, b) => a + b.s, 0) });
      }
      hits.sort((a, b) => b.score - a.score);
      if (!hits.length) return { content: `No Veeva topics match "${args.query}". Topics: ${Object.keys(TOPICS).join(', ')}.`, display: 'veeva_guide · 0 matches', ok: false };
      const body = hits.slice(0, 4).map((h) => `## ${h.title} [topic: ${h.key}]\n${h.lines.map((l) => `  ${l}`).join('\n')}`).join('\n\n');
      return { content: `Veeva matches for "${args.query}":\n\n${body}${note}`, display: `veeva_guide · "${args.query.slice(0, 40)}"`, ok: true };
    }
    return { content: `${TOPICS.overview.title}\n\n${TOPICS.overview.body}\n\nAvailable topics: ${Object.keys(TOPICS).join(', ')}.${note}`, display: 'veeva_guide · overview', ok: true };
  },
};

// ===========================================================================
// veeva_vql_lint
// ===========================================================================

export interface VqlLintResult {
  ok: boolean;
  object: string | null;
  fields: string[];
  issues: Array<{ level: 'error' | 'warn' | 'info'; message: string }>;
  normalized: string;
}

/** Static checks for a Vault VQL query. Does not execute anything. */
export function lintVql(input: string): VqlLintResult {
  const issues: Array<{ level: 'error' | 'warn' | 'info'; message: string }> = [];
  const q = input.replace(/\s+/g, ' ').trim();
  const normalized = q.replace(/;\s*$/, '');
  if (!q) return { ok: false, object: null, fields: [], issues: [{ level: 'error', message: 'Query is empty.' }], normalized: '' };

  if (q.endsWith(';')) issues.push({ level: 'info', message: 'Trailing semicolon is not needed in VQL and may be rejected.' });
  if (!/^select\b/i.test(normalized)) issues.push({ level: 'error', message: 'VQL queries must start with SELECT.' });
  const fromMatch = /\bfrom\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(normalized);
  const object = fromMatch ? fromMatch[1] : null;
  if (!fromMatch) issues.push({ level: 'error', message: 'Missing FROM <object> clause.' });

  let fields: string[] = [];
  const selMatch = /^select\s+(.*?)\s+from\s+/i.exec(normalized);
  if (selMatch) {
    const rawFields = selMatch[1].trim();
    if (rawFields === '*') issues.push({ level: 'error', message: 'SELECT * is not supported in VQL; list the fields you need explicitly.' });
    else {
      fields = rawFields.split(',').map((f) => f.trim()).filter(Boolean);
      if (fields.some((f) => /\b(as)\b/i.test(f))) issues.push({ level: 'warn', message: 'Column aliases (AS) may not be supported; select the API field names directly.' });
      if (fields.some((f) => /\(/.test(f))) issues.push({ level: 'error', message: 'Aggregate/function calls in the SELECT list (COUNT, SUM, etc.) are not supported by VQL; aggregate after fetching or use reports.' });
    }
  }

  for (const [re, msg] of [
    [/\bjoin\b/i, 'JOIN is not supported in VQL. Traverse lookups with dot notation (field__v.name__v) or split the query.'],
    [/\bgroup\s+by\b/i, 'GROUP BY is not supported in VQL.'],
    [/\bhaving\b/i, 'HAVING is not supported in VQL.'],
    [/\bunion\b/i, 'UNION is not supported in VQL.'],
  ] as Array<[RegExp, string]>) {
    if (re.test(normalized)) issues.push({ level: 'error', message: msg });
  }

  const limitMatch = /\blimit\s+(\d+)\b/i.exec(normalized);
  if (!limitMatch) issues.push({ level: 'warn', message: 'No LIMIT clause. Add a small LIMIT (e.g. 100–1000) and paginate; large unbounded queries can time out.' });
  else if (Number(limitMatch[1]) > 1000) issues.push({ level: 'warn', message: `LIMIT ${limitMatch[1]} is large; Vault may cap query result size — page through results with smaller limits.` });

  if (/like\s+['"]%/i.test(normalized)) issues.push({ level: 'info', message: "Leading-wildcard LIKE '%x' cannot use indexes and is slow on large objects; prefer prefix matches or narrower filters." });

  // Quote balance and parenthesis balance.
  const sq = (normalized.match(/'/g) ?? []).length;
  if (sq % 2 !== 0) issues.push({ level: 'error', message: 'Unbalanced single quotes.' });
  let depth = 0;
  let inStr = false;
  for (const ch of normalized) {
    if (ch === "'") inStr = !inStr;
    else if (!inStr && ch === '(') depth++;
    else if (!inStr && ch === ')') depth--;
    if (depth < 0) break;
  }
  if (depth !== 0) issues.push({ level: 'error', message: 'Unbalanced parentheses.' });

  // ORDER BY sanity
  const ob = /\border\s+by\s+(.*?)(?:\s+limit\b|$)/i.exec(normalized);
  if (ob) {
    const parts = ob[1].split(',').map((p) => p.trim());
    for (const p of parts) {
      if (!/^[A-Za-z_][A-Za-z0-9_.]*(\s+(asc|desc))?$/i.test(p)) issues.push({ level: 'warn', message: `ORDER BY term "${p}" does not look like a field name [ASC|DESC].` });
    }
  }

  const ok = !issues.some((i) => i.level === 'error');
  return { ok, object, fields, issues, normalized };
}

interface VqlArgs {
  vql: string;
}

export const veevaVqlLintTool: ToolDef<VqlArgs> = {
  name: 'veeva_vql_lint',
  description:
    'Statically lint a Vault VQL query (no network, nothing executed): checks SELECT/FROM syntax, unsupported SQL constructs (SELECT *, JOIN, GROUP BY, HAVING, UNION, aggregates in SELECT), missing or oversized LIMIT, leading-wildcard LIKE, quote/parenthesis balance and ORDER BY terms, and returns the normalised query. Use veeva_guide topic "vql" for the language reference.',
  parameters: {
    type: 'object',
    properties: {
      vql: { type: 'string', description: 'The VQL query to check, e.g. "SELECT id, name__v FROM product__v WHERE status__v = \'active__v\' LIMIT 100".' },
    },
    required: ['vql'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.vql ?? '').replace(/\s+/g, ' ').slice(0, 70),
  async execute(args) {
    if (typeof args.vql !== 'string' || !args.vql.trim()) throw new ToolError('vql must be a non-empty string.');
    const r = lintVql(args.vql);
    const errors = r.issues.filter((i) => i.level === 'error').length;
    const warns = r.issues.filter((i) => i.level === 'warn').length;
    const lines = [
      `VQL lint: ${r.ok ? 'valid basic structure' : 'errors found'} (${errors} error${errors === 1 ? '' : 's'}, ${warns} warning${warns === 1 ? '' : 's'})`,
      `Object: ${r.object ?? '—'} · fields: ${r.fields.length ? r.fields.join(', ') : '—'}`,
      `Normalised: ${r.normalized}`,
      '',
      ...(r.issues.length ? r.issues.map((i) => `  [${i.level.toUpperCase()}] ${i.message}`) : ['  No issues found.']),
    ];
    return { content: lines.join('\n'), display: `veeva_vql_lint · ${errors} errors · ${warns} warnings`, ok: true };
  },
};
