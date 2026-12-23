/**
 * Built-in GxP tools (local, no network):
 *   gxp_guide — curated reference on GxP domains (GLP, GCP, GMP, GDP, GVP, GDocP),
 *               21 CFR Part 11, EU GMP Annex 11, ALCOA+ data integrity, GAMP 5 / CSV,
 *               validation documents, deviations/CAPA, change control and audits
 *   gxp_rtm   — build a requirements traceability matrix (requirements × tests/controls) and flag gaps
 */
import { ToolError, type ToolDef } from './types.ts';

interface Topic {
  title: string;
  body: string;
}

const TOPICS: Record<string, Topic> = {
  overview: {
    title: 'GxP overview — the "Good Practice" families',
    body: `GxP is the umbrella for regulated "Good Practice" obligations. Each has its own rules and records expectations:
- GLP (Good Laboratory Practice): non-clinical safety studies — 21 CFR Part 58 (US), OECD Principles of GLP. Focus: study plans, QA unit independence, raw data, test facility organisation, archiving.
- GCP (Good Clinical Practice): clinical trials — ICH E6 (R2/R3), 21 CFR Parts 50/54/56/312, EU CTR 536/2014. Focus: IRB/IEC and ethics, informed consent, investigator oversight, source data verification, safety reporting, trial master file.
- GMP (Good Manufacturing Practice): manufacturing — 21 CFR Parts 210/211 (US), EU GMP EudraLex Volume 4 (Annexes 1, 11, 15...), ICH Q7 (APIs). Focus: quality system, premises/equipment, documentation (batch records), production and in-process controls, QC testing, deviations/CAPA, validation, release by a Qualified Person (EU).
- GDP (Good Distribution Practice): wholesale/distribution — EU 2013/C 343/01. Focus: supplier/customer qualification, temperature control, traceability, recalls, returns.
- GVP (Good Pharmacovigilance Practice): post-market safety — EU GVP modules, ICH E2. Focus: signal detection, periodic safety reports (PSUR/PBRER), risk management plans, audited pharmacovigilance system.
- GDocP (Good Documentation Practice): applies across GxP — contemporaneous, legible, attributable, original records; corrections by single line, dated, initialled, with reason; no back-dating, no pencil.
- GPvP (Good Pharmacovigilance Practice) and GCP-for-devices (ISO 14155) complete the family.

Regulators and standards: FDA (21 CFR), EMA (EudraLex), MHRA, WHO, PIC/S; ICH guidelines Q (quality), S (safety), E (efficacy), M (multidisciplinary).
Cross-cutting expectations everywhere: a documented quality system, risk management, trained personnel, validated computerised systems, data integrity (ALCOA+), change control, deviation and CAPA handling, supplier oversight, self-inspection/audit, management review and a validated state maintained over the lifecycle.`,
  },
  part11: {
    title: '21 CFR Part 11 — electronic records and electronic signatures (US FDA)',
    body: `Scope: electronic records and electronic signatures created, modified, maintained, archived, retrieved or transmitted under any predicate rule (21 CFR Part 11 applies when records are required by FDA regulation).
Key control areas in §11.10 (controls for closed systems):
(a) Validation of systems to ensure accuracy, reliability, consistent intended performance and the ability to discern invalid or altered records.
(b) Ability to generate accurate and complete copies of records in human-readable and electronic form suitable for inspection, review and copying.
(c) Protection of records to enable their accurate and ready retrieval throughout the records retention period.
(d) Limiting system access to authorised individuals.
(e) Secure, computer-generated, time-stamped audit trails to independently record the date and time of operator entries and actions that create, modify or delete electronic records; audit trail documentation retained and available for review.
(f) Operational system checks to enforce permitted sequencing of steps and events.
(g) Authority checks to ensure only authorised individuals can use the system, electronically sign a record, access the operation or computer system, alter a record or perform the operation at hand.
(h) Device checks (e.g. validity of input source) as appropriate.
(i) Training and written policies for accountability and responsibility of individuals who develop, maintain or use electronic record/signature systems.
(j) Written policies holding individuals accountable for actions initiated under their electronic signatures.
(k) Appropriate controls over systems documentation: adequate controls over distribution, access and use of documentation for system operation and maintenance; revision and change control procedures for system documentation.
§11.50–11.300: signature/record linking, unique identification codes and passwords, verified identity, revocation checks, and (for open systems §11.30) additional measures such as encryption and digital signature standards.
Practical implementation: unique named accounts (no shared logins), role-based access (RBAC), forced session timeout, account provisioning/removal on joiners/leavers, enabled and reviewed audit trails (who/what/when/old→new value, reason for change where required), time synchronisation, backup/restore and archival testing, e-signature manifestation (name, date/time, meaning) linked to the record, SOPs and training records.`,
  },
  annex11: {
    title: 'EU GMP Annex 11 — computerised systems',
    body: `Annex 11 (EudraLex Volume 4) applies to computerised systems used in GMP. Principles: risk-based, lifecycle approach, records and evidence available in a human-readable form.
Clause themes (1–17):
1 Risk management — apply throughout the lifecycle, proportionate to risk to patient safety, product quality and data integrity.
2 Personnel — close cooperation of all relevant staff; training and awareness.
3 Suppliers and service providers — documented assessment, agreements defining responsibilities, audit where appropriate.
4 Validation — documented validation in a lifecycle approach covering intended use from the requirements phase through retirement; changes subject to change control and re-validation as needed.
5 Data exchange — checks on completeness and accuracy of data transfer.
6 Documentation — controlled documents; system description, specifications, validation and operating procedures available.
7 Back-up — regular backups, stored securely, restore tested periodically; integrity checked.
8 Security — physical and logical access control, authorised users, privileges managed (including temporary access), loss of data prevented.
9 Audit trail — part of the system, available and convertible to a generally intelligible form; reviewable; changes to audit trail settings (enable/disable, changes to entries) documented, justified and approved.
10 Change and configuration management — changes controlled, authorised, tested and documented; traceability of configuration items.
11 Periodic evaluation — systems evaluated periodically to confirm they remain in a validated state and compliant.
12 Security / (12) Incident management — incidents logged, assessed and remediation documented.
13 Electronic signatures — linked to the record, dated, uniquely attributable to the signer, meaning shown.
14 Batch release — where a computerised system is used to determine batch release, documented evidence.
15 Business continuity — for disaster recovery; contingency plan; availability of the system.
16 Archiving — archived data readable and retrievable over the retention period, including metadata, audit trails and relevant hardware/software documentation.
17 (Legacy) — legacy systems: documented assessment, evidence of fitness for purpose; upgrade or retirement plan.
Common controls: qualified infrastructure, validated application (CSV or CSA), role-based access, audit trail review SOP, backup/restore tests, periodic review report, disaster recovery test.`,
  },
  alcoa: {
    title: 'ALCOA+ data integrity',
    body: `Data integrity means data are complete, consistent, accurate, trustworthy and reliable throughout the data lifecycle (creation → recording → processing → review → reporting → retention → retrieval/archive → destruction).
ALCOA (the original five):
- Attributable: who created or changed the record (unique user, signature, date/time); who performed the action.
- Legible: readable and permanent; durable formats; unambiguous.
- Contemporaneous: recorded at the time of the activity (not reconstructed later).
- Original: the first-capture record (or a certified true copy); raw data retained.
- Accurate: faithful, error-free, validated instruments, no data manipulation.
The "+" four (MHRA / PIC/S / WHO):
- Complete: all data including repeat/rejected analyses, deviations, metadata, audit trails — not just "good" results.
- Consistent: in the expected sequence, time-stamped, de-duplicated, checksums/versioning where appropriate.
- Enduring: on durable media for the full retention period.
- Available: retrievable for review and inspection; readable and usable (human-readable where required).
Key controls: unique user accounts, no shared passwords, secure audit trails enabled, time stamps from a synchronised source, e-signature manifestation, controlled printouts, prohibition of unofficial workbooks/notes at the bench, review of the audit trail for critical data, data backup and restore testing, archive integrity checks, training on data integrity, and governance/quality culture with escalation.
Red flags: paper records back-dated or rewritten, sticky notes replacing records, shared logins, disabled or non-reviewed audit trails, deletion of raw data, "testing into compliance" (re-running until a pass without documenting fails), non-validated spreadsheets making release decisions.`,
  },
  csv: {
    title: 'Computerised system validation (CSV) under GAMP 5 and CSA',
    body: `GAMP 5 (2nd edition, 2022) is the ISPE good-practice guide for a risk-based, lifecycle approach to computerised system validation. The US FDA "Computer Software Assurance for Production and Quality System Software" (2022) emphasises critical thinking, risk-based assurance and testing of intended use.
GAMP 5 software categories: 1 infrastructure; 2 firmware; 3 non-configured products; 4 configured products; 5 custom applications/macros; 6 spreadsheets/macros in scope (category 4/5 treatment depending on use).
Lifecycle stages:
1 Planning — validation plan; risk assessment; roles and responsibilities; supplier assessment.
2 Specification — URS (User Requirements Specification, from regulated processes and intended use), FS (Functional Spec), DS (Design Spec), configuration spec.
3 Design/configuration — traceable to URS/FS; design review.
4 Verification/qualification — review of supplier evidence; IQ (installation), OQ (operation), PQ (performance / end-user intended use), plus traceability matrix (RTM) from requirements to tests.
5 Acceptance and release — validation summary report; deviation handling; release decision; SOPs and training in place.
6 Operation — periodic review, change control, incident/deviation management, backup/restore, access control, audit trail review, performance monitoring.
Established baseline: evidence from supplier and prior use may be leveraged; still assess fit for intended use and configure/verify critical controls.
Data integrity and 21 CFR Part 11 / Annex 11 controls should be specified as requirements and verified explicitly (audit trail, access control, e-signature, retention).
Risk-based testing: critical requirements need more rigorous testing and documented evidence; low-risk items may use less formal verification. Test protocols need pre-approved scripts, expected results, pass/fail, tester/reviewer signature, defect logs and retest evidence.
Validation deliverables list: VMP; URS; FS; DS/config spec; risk assessment (FMEA/simple matrix); supplier assessment; IQ/OQ/PQ protocols and reports; RTM; test evidence; validation summary report; SOPs; training records; periodic review plan; retirement/archival plan.`,
  },
  validationDocs: {
    title: 'Validation documents and deliverables',
    body: `Typical document set for a validated GxP system or process (names vary by company):
- Validation Master Plan (VMP): strategy, scope, system inventory, roles, acceptance criteria, deliverables, timeline.
- User Requirements Specification (URS): numbered, testable requirements derived from process, GxP regulation and data integrity; each requirement has a unique ID, risk level and acceptance criterion.
- Functional Specification (FS) and Design Specification (DS) / configuration specification: translate each URS into functions and configuration; keep the bidirectional link to URS IDs.
- Risk Assessment: e.g. simple risk matrix or FMEA; identifies critical GxP functions that drive test depth.
- Supplier Assessment / audit: vendor quality, development lifecycle, security, support and release process.
- Traceability Matrix (RTM): requirements ↔ design ↔ tests ↔ evidence ↔ controls; every requirement covered; gaps documented and risk-assessed.
- Qualification protocols and reports: IQ (installed as designed, components, versions, environment), OQ (functions operate as specified across normal, boundary and error conditions), PQ (performs in intended use with real data/users/workload).
- Test scripts: pre-approved, step → expected → actual → pass/fail → evidence; deviations handled; retest documented.
- Validation Summary Report (VSR): scope, evidence, deviations, residual risk, conclusion and release recommendation.
- SOPs, training records, change control records, periodic review report, retirement/archive plan.
Good practice: version control and approval workflow for every document; URS requirement IDs used consistently; no requirement without a test and no test without a requirement or justification; electronic signatures and audit trails per Part 11 / Annex 11; QA independent review and approval.`,
  },
  deviation: {
    title: 'Deviations, CAPA and change control',
    body: `Deviation management:
- Log every deviation at the time of discovery; classify (minor/major/critical) according to impact on product quality, patient safety, data integrity and the validated state.
- Describe what happened vs what should have happened (factual, dated, attributable); immediate containment/correction; assess impact (batch/product, other batches, systems, data); root cause investigation (5-why, fishbone, Kepner-Tregoe, human-error analysis); define CAPA; effectiveness check; closure with QA approval and timeliness tracking.
- Recurrent or data-integrity-affecting deviations escalate to management review.
CAPA (corrective and preventive action):
- Corrective = eliminate the cause of a detected nonconformity; preventive = prevent occurrence elsewhere.
- Must include root cause, action plan with owners and due dates, documentation, effectiveness verification with pre-defined criteria, and revision of the risk assessment where relevant.
Change control:
- Any change to a validated system, process, document, supplier or facility must be proposed, risk-assessed (regulatory, GxP impact, data integrity, validation impact), approved, implemented, tested/verified, documented and closed.
- Decide the required level of re-validation / regression testing and whether re-qualification is needed; maintain the validated state after change.
- Emergency changes: implement only when justified, retrospective approval and full documentation promptly; periodic review to confirm no untested risk.
Records to expect: deviation log, investigation report, CAPA record, change request/approval, impact and risk assessments, training records, effectiveness checks, trend reports.`,
  },
  audit: {
    title: 'Audit readiness and self-inspection',
    body: `Audit preparation themes for GxP inspections (FDA, EMA, MHRA, notified bodies, customers):
- Current, approved versions of SOPs and master documents; evidence of training and GxP awareness.
- Data integrity: unique accounts, audit trails enabled and reviewed with documented rationale for any disabled audit trail setting (Part 11 / Annex 11), no unofficial records, backup/restore test evidence.
- Validated state of critical systems: current validation reports, periodic reviews up to date, change control and deviations closed, supplier assessments current, incident logs.
- Product quality: batch records complete and reviewed, deviations and CAPAs trending, complaints, recalls, OOS/OOT investigations, stability data, retest dates.
- Facilities/equipment: calibration and maintenance, qualification (DQ/IQ/OQ/PQ), cleaning validation, environmental monitoring (where applicable), pest control.
- Materials management: supplier qualification, incoming checks, storage conditions, GDP traceability where relevant.
- QC laboratory: method validation/transfer, reference standards, sample management, instrument qualification, electronic data review (including audit trails).
- Personnel: organogram, job descriptions, training matrices, GxP training records, access rights review.
- Quality system: management review, risk management, supplier and contractor oversight, self-inspection programme, recall procedure and mock recall, complaint handling, documentation retention and archive.
Self-inspection: planned schedule, trained independent auditors, documented findings, CAPA follow-up and effectiveness checks.
Tip: prepare an inspection pack per system/process: index of documents, RTM, validation summary, SOP list, training list, deviation/CAPA/change log, periodic review, data flow map and audit trail review evidence.`,
  },
  gcp: {
    title: 'GCP — ICH E6 and clinical trial records',
    body: `ICH E6(R2) (2016) and E6(R3) (2025) define Good Clinical Practice for trials of investigational products. Core principles: ethical conduct per Declaration of Helsinki, IRB/IEC oversight, informed consent, scientific soundness (protocol, statistics), quality by design and risk-proportionate quality management, and reliable results (ALCOA+ data integrity, computerized systems validated per GCP).
Key roles: sponsor (quality system, oversight, monitoring, data management, safety reporting, TMF), investigator (qualification, resources, delegation log, supervision of trial staff, source data, IP accountability), IRB/IEC (approval, continuing review), CRO/service providers (written agreements, oversight by sponsor).
Records: Trial Master File (TMF) and Investigator Site File; essential documents available, current, complete and filed at the right time (before/during/after trial). Source documents (original records) retain ALCOA+; corrections documented and traceable.
Informed consent: current IRB-approved version, signed and dated before any trial procedure, re-consent on new information.
Safety reporting: definitions and timelines for SUSARs/SAEs per regulation; expedited reporting to regulators and IRBs; DSMB where applicable.
Monitoring: risk-based, written plan, SDV, protocol deviation management, oversight of CROs.
Compliance documentation: training records, delegation logs, drug accountability, protocol deviations and CAPA, audit certificates, inspection readiness.`,
  },
  gmp: {
    title: 'GMP essentials (21 CFR 210/211, EU GMP Volume 4, ICH Q7/Q9/Q10)',
    body: `GMP ensures products are consistently produced and controlled to quality standards appropriate to their intended use.
Pillars: Quality Management System (ICH Q10: management responsibility, CAPA, change control, management review, supplier management, continual improvement); personnel (qualification, training, hygiene); premises and equipment (design, cleaning, qualification, calibration, maintenance, computerised systems per Annex 11); documentation (approved SOPs, batch production and control records, QC records, release records; contemporaneous, attributable, legible, original, accurate); production (validated processes, in-process controls, yield reconciliation, contamination control, cross-contamination prevention, line clearance); quality control (sampling, specifications, validated test methods, OOS/OOT investigation, stability programme, reference standards, retention samples); validation (process, cleaning, computerised systems, qualification); materials management (supplier qualification, incoming checks, quarantine/release, storage, expiry); packaging and labelling (line clearance, label control, reconciliation); distribution and recalls; complaints, deviations, CAPA, change control, self-inspection.
ICH Q7: GMP for active pharmaceutical ingredients (APIs) — quality management, personnel, buildings, process equipment, documentation, materials management, production and in-process controls, packaging, storage and distribution, laboratory controls, validation, change control, rejection/reuse of materials, complaints/recalls.
ICH Q9(R1): quality risk management — risk assessment (identify, analyse, evaluate), risk control (reduce, accept, communicate, review); tools: FMEA, risk ranking, HACCP, fault tree.
Release: EU — Qualified Person certifies each batch; US — quality unit approval before release.
Records retention: at least 1 year after expiry (or as required; US 21 CFR 211.180: 1 year after expiry date, or 3 years after distribution for certain records; EU per Annex 11 / local law; verify current rule).`,
  },
  gdp: {
    title: 'GDP — Good Distribution Practice (EU 2013/C 343/01)',
    body: `Applies to wholesale distribution of medicinal products and the supply chain around them.
Core areas: quality management (documented quality system, responsible person, management review, risk management, CAPA, change control, self-inspection); personnel (training, hygiene, GDP awareness); premises and equipment (adequate storage, temperature mapping/monitoring, alarm systems, calibrated devices, cleaning, pest control, security, qualification); documentation (SOPs, records of receipt, storage, dispatch, returns, recalls; retention, traceability); operations (supplier and customer qualification / due diligence, bona-fide checks, receipts checked against order/delivery note and batch numbers/quantities; storage segregated (quarantine, returned, recalled, falsified), stock rotation/FEFO, temperature conditions maintained, transport qualification including cold chain, spillage handling, returned products assessed by authorised person before resale, falsified medicines handling, recalls with nominated contact and effectiveness checks).
Brokerage: written arrangements, verification of counterparties, record keeping.
Common findings: incomplete supplier/customer qualification, temperature excursion management gaps, missing transport validation, training record gaps, weak deviation/CAPA and self-inspection, unauthorised access.`,
  },
  gvp: {
    title: 'GVP — Good Pharmacovigilance Practice',
    body: `EU GVP modules (I–XVI) and ICH E2 guidelines describe the pharmacovigilance system of a marketing-authorisation holder.
Core elements: Pharmacovigilance System Master File (PSMF) and description of the PV system; qualified person responsible for pharmacovigilance (QPPV); signal management (detection, validation, confirmation, analysis, prioritisation, assessment, recommendation); risk management plan (RMP) incl. pharmacovigilance activities and risk minimisation measures; periodic safety update reports (PSUR/PBRER) with periodicity per EU reference dates/ICH E2C; individual case safety report (ICSR) collection, processing and reporting (E2B R3 format, timelines); aggregate reporting; safety database and validated computerised systems (GVP Annex 1); training and product knowledge of PV staff; audits, inspections and CAPA; contracts and outsourced PV activities; communication and enquiries; adverse reaction reporting via EudraVigilance.
Data quality: ICSR completeness and accuracy, duplicate management, follow-up, medical review and coding (MedDRA), reconciliation between safety database and clinical/other sources.`,
  },
  glp: {
    title: 'GLP — Good Laboratory Practice (21 CFR Part 58, OECD Principles)',
    body: `Applies to non-clinical laboratory studies that support research or marketing applications for regulated products.
Core requirements: test facility organisation and personnel (study director, quality assurance unit independent of study conduct, test facility management); QA unit responsibilities (monitor studies, review reports, maintain records, report findings); facilities (appropriate size, design, environmental control, separation of test systems/areas, storage); test systems (quarantine, acclimation, health checks, records); equipment (design, calibration, maintenance, records); standard operating procedures; test article and reference substance handling (characterisation, receipt, storage, mixing, sampling, records); protocol (approved, amendments documented, deviations recorded); conduct of study (approved protocol, contemporaneous raw data, data corrections per GLP); reporting (final report content, QA audit statement and GLP compliance statement, signed study director); records and materials retention (archive, indexing, access, retention periods, transfer).
GLP is about process/records compliance — it does not by itself judge the scientific validity of the study.`,
  },
};

function findTopic(name: string): [string, Topic] | null {
  const n = name.trim().toLowerCase().replace(/[\s_-]+/g, '');
  for (const [key, topic] of Object.entries(TOPICS)) {
    if (key.toLowerCase() === n) return [key, topic];
  }
  for (const [key, topic] of Object.entries(TOPICS)) {
    if (key.toLowerCase().includes(n) || topic.title.toLowerCase().includes(n)) return [key, topic];
  }
  const aliases: Record<string, string> = {
    annex11: 'annex11', 'euannex11': 'annex11', '21cfr11': 'part11', 'part11': 'part11', cfr11: 'part11',
    dataintegrity: 'alcoa', alcoa: 'alcoa', 'alcoa+': 'alcoa', amplification: 'alcoa',
    csv: 'csv', gamp5: 'csv', gamp: 'csv', csa: 'csv', validation: 'csv', computer: 'csv',
    validationdocs: 'validationDocs', docs: 'validationDocs', deliverable: 'validationDocs', deliverables: 'validationDocs', urs: 'validationDocs', rtm: 'validationDocs',
    deviation: 'deviation', capa: 'deviation', change: 'deviation', changecontrol: 'deviation', deviations: 'deviation',
    audit: 'audit', inspection: 'audit', selfinspection: 'audit', auditreadiness: 'audit',
    gcp: 'gcp', clinical: 'gcp', ich: 'gcp', e6: 'gcp',
    gmp: 'gmp', '21cfr211': 'gmp', '21cfr210': 'gmp', ichq7: 'gmp', ichq9: 'gmp', q10: 'gmp',
    gdp: 'gdp', distribution: 'gdp', gvp: 'gvp', pharmacovigilance: 'gvp', pv: 'gvp',
    glp: 'glp', laboratory: 'glp', gdocp: 'overview', gpvp: 'overview',
  };
  const target = aliases[n];
  if (target && TOPICS[target]) return [target, TOPICS[target]];
  return null;
}

interface GxpArgs {
  topic?: string;
  query?: string;
}

export const gxpGuideTool: ToolDef<GxpArgs> = {
  name: 'gxp_guide',
  description:
    'Local curated GxP reference for regulated pharma/medical-device work. Pass "topic" (overview, part11, annex11, alcoa, csv, validationDocs, deviation, audit, gcp, gmp, gdp, gvp, glp; aliases such as data-integrity, capa, change-control, urs, rtm also work) to read a topic, or "query" to search all topics and return the matching lines. Covers 21 CFR Part 11, EU GMP Annex 11, ALCOA+, GAMP 5/CSV, validation deliverables, deviations/CAPA/change control, inspections. No network. General guidance, not legal advice.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Topic to read (e.g. part11, annex11, alcoa, csv, deviation, audit, gmp, gcp, gdp, gvp, glp, overview).' },
      query: { type: 'string', description: 'Keywords to search across all topics (e.g. "audit trail review", "e-signature", "IQ OQ PQ").' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.topic ?? a.query ?? 'overview').slice(0, 60),
  async execute(args) {
    const note = '\n\n— General guidance, not legal advice. Verify against the current regulation and your company quality system.';
    if (typeof args.topic === 'string' && args.topic.trim() && !(args.query && !args.topic)) {
      const hit = findTopic(args.topic);
      if (hit) {
        const [key, topic] = hit;
        return { content: `${topic.title} [topic: ${key}]\n\n${topic.body}${note}`, display: `gxp_guide · ${key}`, ok: true };
      }
      return {
        content: `Unknown topic "${args.topic}". Available topics: ${Object.keys(TOPICS).join(', ')}. Try a "query" instead.`,
        display: `gxp_guide · unknown topic`,
        ok: false,
      };
    }
    if (typeof args.query === 'string' && args.query.trim()) {
      const words = args.query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const hits: Array<{ key: string; title: string; lines: string[] }> = [];
      for (const [key, topic] of Object.entries(TOPICS)) {
        const lines = topic.body.split('\n');
        const matched = lines.filter((l) => {
          const lower = l.toLowerCase();
          return words.some((w) => lower.includes(w));
        });
        if (matched.length) hits.push({ key, title: topic.title, lines: matched.slice(0, 14) });
      }
      hits.sort((a, b) => b.lines.length - a.lines.length);
      if (!hits.length) {
        return { content: `No GxP topic lines match "${args.query}". Topics: ${Object.keys(TOPICS).join(', ')}.`, display: `gxp_guide · 0 matches`, ok: false };
      }
      const body = hits
        .slice(0, 5)
        .map((h) => `## ${h.title} [topic: ${h.key}]\n${h.lines.map((l) => `  ${l}`).join('\n')}`)
        .join('\n\n');
      return { content: `GxP matches for "${args.query}":\n\n${body}${note}`, display: `gxp_guide · "${args.query.slice(0, 40)}" · ${hits.length} topic(s)`, ok: true };
    }
    return {
      content: `${TOPICS.overview.title}\n\n${TOPICS.overview.body}\n\nAvailable topics: ${Object.keys(TOPICS).join(', ')}.${note}`,
      display: `gxp_guide · overview`,
      ok: true,
    };
  },
};

// ---------------------------------------------------------------------------
// Requirements Traceability Matrix
// ---------------------------------------------------------------------------

interface Req {
  id: string;
  text?: string;
  risk?: 'high' | 'medium' | 'low' | string;
}

interface CoverageItem {
  id: string;
  title?: string;
  covers: string[];
}

interface RtmArgs {
  requirements: Req[];
  tests?: CoverageItem[];
  controls?: CoverageItem[];
  title?: string;
}

export const gxpRtmTool: ToolDef<RtmArgs> = {
  name: 'gxp_rtm',
  description:
    'Build a validation Requirements Traceability Matrix (RTM) from requirements and tests/controls and flag gaps. requirements: [{id, text?, risk?}]; tests: [{id, title?, covers: [reqId,...]}]; controls: optional non-test controls [{id, title?, covers}]. Returns a markdown table (requirement, risk, covering tests, covering controls, status), coverage statistics, uncovered requirement ids, and any test/control references to unknown requirement ids. Deterministic, local, no network.',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'Optional system/document title for the heading.' },
      requirements: {
        type: 'array',
        items: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' }, risk: { type: 'string' } }, required: ['id'] },
      },
      tests: {
        type: 'array',
        items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, covers: { type: 'array', items: { type: 'string' } } }, required: ['id', 'covers'] },
      },
      controls: {
        type: 'array',
        items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, covers: { type: 'array', items: { type: 'string' } } }, required: ['id', 'covers'] },
      },
    },
    required: ['requirements'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${Array.isArray(a.requirements) ? a.requirements.length : 0} requirements`,
  async execute(args) {
    if (!Array.isArray(args.requirements) || args.requirements.length === 0) throw new ToolError('requirements must be a non-empty array of {id, text?, risk?}.');
    const reqIds: string[] = [];
    const reqs: Req[] = [];
    for (const r of args.requirements) {
      if (!r || typeof r.id !== 'string' || !r.id.trim()) throw new ToolError('Every requirement needs a non-empty string id.');
      const id = r.id.trim();
      if (reqIds.includes(id)) throw new ToolError(`Duplicate requirement id "${id}".`);
      reqIds.push(id);
      reqs.push({ id, text: typeof r.text === 'string' ? r.text : '', risk: typeof r.risk === 'string' ? r.risk : '' });
    }
    const tests = Array.isArray(args.tests) ? args.tests : [];
    const controls = Array.isArray(args.controls) ? args.controls : [];
    const byReq = new Map<string, string[]>();
    const unknownRefs: string[] = [];
    const collect = (items: CoverageItem[], kind: string): void => {
      for (const it of items) {
        if (!it || typeof it.id !== 'string' || !Array.isArray(it.covers)) throw new ToolError(`Every ${kind} needs an id and a covers array.`);
        for (const c of it.covers) {
          if (!reqIds.includes(c)) {
            unknownRefs.push(`${it.id} → ${c}`);
            continue;
          }
          const list = byReq.get(c) ?? [];
          if (!list.includes(it.id)) list.push(it.id);
          byReq.set(c, list);
        }
      }
    };
    const testCovers = new Map<string, string[]>();
    const ctrlCovers = new Map<string, string[]>();
    const addTo = (m: Map<string, string[]>, item: CoverageItem): void => {
      for (const c of item.covers ?? []) {
        const l = m.get(c) ?? [];
        if (!l.includes(item.id)) l.push(item.id);
        m.set(c, l);
      }
    };
    for (const t of tests) if (t && typeof t.id === 'string' && Array.isArray(t.covers)) addTo(testCovers, t);
    for (const c of controls) if (c && typeof c.id === 'string' && Array.isArray(c.covers)) addTo(ctrlCovers, c);
    collect(tests, 'test');
    collect(controls, 'control');

    const esc = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
    const rows: string[] = ['| Requirement | Risk | Description | Tests | Controls | Status |', '|---|---|---|---|---|---|'];
    const gaps: string[] = [];
    for (const r of reqs) {
      const ts = testCovers.get(r.id) ?? [];
      const cs = ctrlCovers.get(r.id) ?? [];
      const status = ts.length ? 'Covered' : cs.length ? 'Control only (no test)' : 'GAP';
      if (!ts.length) gaps.push(r.id);
      rows.push(`| ${esc(r.id)} | ${esc(r.risk || '—')} | ${esc(r.text || '')} | ${esc(ts.join(', ') || '—')} | ${esc(cs.join(', ') || '—')} | ${status} |`);
    }
    const covered = reqs.length - gaps.length;
    const testCovered = reqs.filter((r) => (testCovers.get(r.id) ?? []).length > 0).length;
    const lines = [
      `# ${args.title?.trim() || 'Requirements Traceability Matrix'}`,
      '',
      ...rows,
      '',
      `Coverage: ${covered}/${reqs.length} requirements covered by tests or controls (${((covered / reqs.length) * 100).toFixed(1)}%); ${testCovered}/${reqs.length} covered by tests (${((testCovered / reqs.length) * 100).toFixed(1)}%).`,
      gaps.length ? `Uncovered requirements (${gaps.length}): ${gaps.join(', ')}` : 'No uncovered requirements.',
      unknownRefs.length ? `Unknown requirement references in tests/controls (${unknownRefs.length}): ${unknownRefs.join('; ')}` : '',
      '',
      'Note: a pass/fail result and evidence reference belong in the test record; the RTM alone is not validation evidence.',
    ].filter((l) => l !== '');
    return {
      content: lines.join('\n'),
      display: `gxp_rtm · ${reqs.length} reqs · ${covered} covered · ${gaps.length} gap${gaps.length === 1 ? '' : 's'}`,
      ok: true,
    };
  },
};

export const GXP_TOPICS = Object.keys(TOPICS);
