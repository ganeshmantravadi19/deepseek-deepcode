/**
 * Built-in privacy / financial compliance reference tools (local, no network):
 *   gdpr_guide  — EU/UK GDPR: lawful bases, data subject rights, DPIAs, transfers, breaches
 *   hipaa_guide — HIPAA Privacy, Security and Breach Notification Rules
 *   sox_guide   — Sarbanes-Oxley: ICFR, ITGC, key controls, evidence, deficiency evaluation
 *
 * General guidance only — not legal advice; verify against the current regulation
 * and your own policies.
 */
import { ToolError, type ToolDef } from './types.ts';

interface Topic {
  title: string;
  body: string;
}

type Corpus = Record<string, Topic>;

function searchCorpus(corpus: Corpus, query: string, maxTopics = 4): string {
  const words = query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
  const hits: Array<{ key: string; title: string; lines: string[]; score: number }> = [];
  for (const [key, topic] of Object.entries(corpus)) {
    const scored: Array<{ line: string; score: number }> = [];
    for (const line of topic.body.split('\n')) {
      const lower = line.toLowerCase();
      const s = words.reduce((acc, w) => acc + (lower.includes(w) ? 1 : 0), 0);
      if (s > 0) scored.push({ line, score: s });
    }
    scored.sort((a, b) => b.score - a.score);
    if (scored.length) {
      const titleHit = words.some((w) => topic.title.toLowerCase().includes(w) || key.toLowerCase().includes(w)) ? 2 : 0;
      hits.push({ key, title: topic.title, lines: scored.slice(0, 12).map((x) => x.line), score: scored.reduce((a, b) => a + b.score, 0) + titleHit });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  return hits
    .slice(0, maxTopics)
    .map((h) => `## ${h.title} [topic: ${h.key}]\n${h.lines.map((l) => `  ${l}`).join('\n')}`)
    .join('\n\n');
}

function makeGuideTool(name: string, label: string, corpus: Corpus, aliases: Record<string, string>, description: string): ToolDef<{ topic?: string; query?: string }> {
  const keys = Object.keys(corpus);
  return {
    name,
    description: `${description} Pass "topic" (${keys.join(', ')}; common aliases accepted) to read a topic, "query" to search all topics and return matching lines, or neither for the overview. Local, no network. General guidance, not legal advice.`,
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: `Topic to read. One of: ${keys.join(', ')}.` },
        query: { type: 'string', description: 'Keywords to search across all topics.' },
      },
    },
    kind: 'read',
    confirm: false,
    summarize: (a) => String(a.topic ?? a.query ?? 'overview').slice(0, 50),
    async execute(args) {
      const note = `\n\n— ${label}: general guidance, not legal advice. Verify against the current regulation, guidance and your policies.`;
      if (typeof args.topic === 'string' && args.topic.trim()) {
        const n = args.topic.trim().toLowerCase().replace(/[\s_-]+/g, '');
        let key = keys.find((k) => k.toLowerCase() === n);
        if (!key) key = keys.find((k) => k.toLowerCase().includes(n) || corpus[k].title.toLowerCase().includes(n));
        if (!key && aliases[n]) key = aliases[n];
        if (key && corpus[key]) {
          return { content: `${corpus[key].title} [topic: ${key}]\n\n${corpus[key].body}${note}`, display: `${name} · ${key}`, ok: true };
        }
        if (typeof args.query !== 'string') {
          return { content: `Unknown topic "${args.topic}". Available topics: ${keys.join(', ')}.`, display: `${name} · unknown topic`, ok: false };
        }
      }
      if (typeof args.query === 'string' && args.query.trim()) {
        const out = searchCorpus(corpus, args.query.trim());
        if (!out) return { content: `No ${name} topic lines match "${args.query}". Topics: ${keys.join(', ')}.`, display: `${name} · 0 matches`, ok: false };
        return { content: `${label} matches for "${args.query}":\n\n${out}${note}`, display: `${name} · "${args.query.slice(0, 40)}"`, ok: true };
      }
      const ov = corpus.overview ?? corpus[keys[0]];
      return { content: `${ov.title}\n\n${ov.body}\n\nAvailable topics: ${keys.join(', ')}.${note}`, display: `${name} · overview`, ok: true };
    },
  };
}

// ===========================================================================
// GDPR
// ===========================================================================

const GDPR: Corpus = {
  overview: {
    title: 'GDPR overview — scope, roles and core principles',
    body: `EU General Data Protection Regulation (Regulation (EU) 2016/679), applicable from 25 May 2018; UK GDPR alongside the Data Protection Act 2018 and PECR for e-marketing/cookies.
Personal data = any information relating to an identified or identifiable natural person (name, ID, location, online identifier, IP address, pseudonymised data if re-identifiable). Processing = any operation on personal data. Special category data (Art. 9): racial/ethnic origin, political opinions, religious/philosophical beliefs, trade union membership, genetic, biometric (for identification), health, sex life/orientation. Criminal offence data (Art. 10).
Roles: controller decides purposes and means; processor acts on controller's documented instructions; joint controllers (Art. 26); representative in the EU (Art. 27) for non-EU controllers/processors in scope.
Principles (Art. 5): lawfulness, fairness, transparency; purpose limitation; data minimisation; accuracy; storage limitation; integrity and confidentiality; accountability (demonstrate compliance).
Territorial scope (Art. 3): establishment in the EU processing data in the context of its activities; or targeting/monitoring individuals in the EU (Art. 3(2)).
Accountability toolkit: records of processing (Art. 30), privacy notices, DPIAs, data protection by design and by default (Art. 25), DPO where required, breach procedures, transfer safeguards, training, and contracts with processors and vendors.`,
  },
  lawfulBases: {
    title: 'Lawful bases for processing (Art. 6) and special categories (Art. 9)',
    body: `Every processing activity needs a lawful basis under Art. 6: (a) consent; (b) contract necessity; (c) legal obligation; (d) vital interests; (e) public task; (f) legitimate interests (not available to public authorities for their public tasks).
Choose and document the basis before processing; do not retro-fit or swap bases when challenged. Consent (Art. 4(11), Art. 7): freely given, specific, informed, unambiguous indication (opt-in, no pre-ticked boxes); separate from other terms; easy withdrawal at any time; demonstrable (records); children's consent (Art. 8: parental consent for information society services under 16, member states may lower to 13).
Special category data (Art. 9) needs an Art. 9(2) condition in addition to an Art. 6 basis: explicit consent, employment/social security law, vital interests, legitimate activities of a foundation/association, manifestly public data, legal claims, substantial public interest (with member-state law), health/medical care, public health, research/statistics with safeguards. Most health or research processing also requires a suitable Art. 9(2) condition and often national implementing law.
Special rules: e-marketing and cookies/e-privacy (PECR / ePrivacy Directive) need separate consent; automated decision-making (Art. 22) needs safeguards; legitimate interest needs a balancing test (LIA) document.`,
  },
  rights: {
    title: 'Data subject rights (Art. 12–22)',
    body: `- Right to be informed (Art. 12–14): concise, transparent, intelligible privacy notice; purposes, lawful basis, recipients, retention, rights, transfers, automated decisions, source of data.
- Right of access (Art. 15): confirm whether data is processed and provide a copy plus categories, purposes, recipients, retention, rights, source and logic of automated decisions where relevant. One month to respond (extendable by two months for complex requests with notice). Verify identity; do not demand excessive ID.
- Right to rectification (Art. 16): correct inaccurate/incomplete data, propagate to recipients.
- Right to erasure (Art. 17): when no longer necessary, consent withdrawn, unlawful processing, objection sustained, children's data; exemptions (legal obligation, public interest, legal claims, freedom of expression).
- Right to restriction (Art. 18), right to data portability (Art. 20: structured, commonly used, machine-readable format where processing is based on consent/contract and automated), right to object (Art. 21: to processing based on public interest or legitimate interests; absolute objection to direct marketing), rights related to automated decision-making (Art. 22: human intervention, express viewpoint, contest).
- Handle requests through a documented process: intake log, identity verification, deadline tracking, response templates, secure delivery channel, refusal with reasons and complaint route (supervisory authority). Processors must assist (Art. 28(3)(e)). Fees only when manifestly unfounded/excessive (Art. 12(5)).`,
  },
  security: {
    title: 'Security of processing (Art. 32) and processor obligations (Art. 28)',
    body: `Art. 32: implement appropriate technical and organisational measures taking into account the state of the art, costs, nature/scope/context of processing and risks to rights and freedoms. Examples: encryption and pseudonymisation; confidentiality, integrity, availability and resilience (CIA); ability to restore availability and access after an incident; regular testing and evaluation of effectiveness; risk-based approach.
Organisational measures: access control and least privilege, role-based access, logging and monitoring, secure development, vendor risk management, security awareness training, incident response, business continuity and disaster recovery, data minimisation in systems, retention/deletion automation.
Processor obligations (Art. 28): written contract (DPA) with subject-matter, duration, nature/purpose, data types and categories, controller instructions, confidentiality, security, sub-processor authorisation (general/specific written), assistance with data subject rights, breach assistance, deletion/return at end, audit/information rights. Art. 30 records of processing for controllers and processors. Art. 33/34 breach notification. Art. 35 DPIA for high-risk processing (large-scale special categories, systematic monitoring of public areas, innovative technology with high risk). Art. 37–39 DPO where core activities involve large-scale regular and systematic monitoring or large-scale special category data.
International transfers (Chapters V): adequacy decision (e.g. EU–US Data Privacy Framework as applicable), standard contractual clauses (SCCs 2021/914) plus transfer impact assessment (TIA), binding corporate rules, or derogations.`,
  },
  breach: {
    title: 'Personal data breach handling (Art. 33–34)',
    body: `Breach = a security incident leading to accidental or unlawful destruction, loss, alteration, unauthorised disclosure of, or access to, personal data (confidentiality, integrity or availability breach).
Controller notification to supervisory authority (Art. 33): without undue delay and, where feasible, not later than 72 hours after becoming aware, unless unlikely to result in a risk to rights and freedoms. Content: nature of breach, categories and approximate numbers of data subjects and records, DPO/contact, likely consequences, measures taken/proposed. Phased notification allowed; document all breaches regardless (Art. 33(5)).
Notify affected data subjects (Art. 34) without undue delay where high risk, unless mitigation (e.g. encryption) or disproportionate effort (public communication instead).
Processors notify the controller without undue delay (Art. 33(2)).
Runbook: detect → contain → assess risk (severity, likelihood, data types, volume) → notify/decide → remediate → root-cause and lessons learned → update register and DPIA/risk log. Record decisions and rationale; involve DPO, legal, communications and law enforcement as appropriate.`,
  },
  dpia: {
    title: 'Data Protection Impact Assessment (Art. 35–36) and accountability',
    body: `DPIA required where processing is likely to result in a high risk: systematic and extensive automated evaluation/profiling with legal or significant effects; large-scale processing of special category or criminal data; systematic monitoring of publicly accessible areas on a large scale; plus EDPB criteria (evaluation/scoring, automated decisions, systematic monitoring, sensitive data, large scale, matching/combining datasets, vulnerable subjects, innovative technology, preventing access to a service). Where a DPIA shows high residual risk, consult the supervisory authority (Art. 36).
DPIA content: description of processing and purpose (data flow, systems, recipients, retention, transfers); necessity and proportionality assessment; risk assessment to rights/freedoms (likelihood × severity); measures to address risks (including guarantees, security, safeguards); DPO advice; views of data subjects or representatives where appropriate; sign-off and review triggers.
Accountability documents: records of processing activities (RoPA), data flow maps, LIA for legitimate interests, TIA for transfers, processor DPAs, privacy notice versions, consent records, DSAR logs, breach register, DPO appointment and reporting line, training records, audit plans and DPIA reviews.`,
  },
  transfers: {
    title: 'International transfers (Chapter V)',
    body: `Any transfer of personal data to a third country or international organisation needs a Chapter V mechanism: adequacy decision (e.g. European Commission adequacy decisions, EU–US Data Privacy Framework for certified organisations), appropriate safeguards (standard contractual clauses — 2021/914 modules; binding corporate rules; approved codes/certifications) with a transfer impact assessment (TIA: laws/access by authorities, supplementary measures), or a narrow derogation (explicit informed consent, contract necessity, important public interest, legal claims, vital interests).
Also applies to remote access from a third country by support staff or a processor's sub-processor. Document legal basis, mechanism, TIA, and any supplementary measures; keep records up to date; re-assess after legal changes (e.g. Schrems II). Onward transfers by importers need authorisation.`,
  },
};

const GDPR_ALIASES: Record<string, string> = {
  lawfulbasis: 'lawfulBases', lawfulbases: 'lawfulBases', article6: 'lawfulBases', article9: 'lawfulBases', consent: 'lawfulBases', lawfulness: 'lawfulBases',
  dsar: 'rights', subjectrights: 'rights', datarights: 'rights', access: 'rights', portability: 'rights', erasure: 'rights',
  article32: 'security', art32: 'security', art28: 'security', processor: 'security', dpa: 'security', securitymeasures: 'security',
  notif: 'breach', databreach: 'breach', article33: 'breach', article34: 'breach', incident: 'breach', infosec: 'breach',
  impact: 'dpia', dpia: 'dpia', article35: 'dpia', privacybydesign: 'dpia', accountability: 'dpia', ropa: 'dpia', article25: 'dpia',
  scc: 'transfers', chapter5: 'transfers', international: 'transfers', tia: 'transfers', adequacy: 'transfers',
  principles: 'overview', article5: 'overview', scope: 'overview', roles: 'overview',
};

export const gdprGuideTool = makeGuideTool(
  'gdpr_guide',
  'GDPR',
  GDPR,
  GDPR_ALIASES,
  'Curated reference on the EU/UK GDPR: principles and roles, lawful bases (Art. 6) and special categories (Art. 9), data subject rights (Art. 12–22), security and processor duties (Art. 28/32), breach handling (Art. 33/34), DPIAs and accountability (Art. 35), and international transfers (Chapter V).',
);

// ===========================================================================
// HIPAA
// ===========================================================================

const HIPAA: Corpus = {
  overview: {
    title: 'HIPAA overview — Privacy, Security and Breach Notification Rules',
    body: `HIPAA (1996) with later amendments (HIPAA Omnibus 2013, HITECH) governs protected health information (PHI) held by covered entities and their business associates.
PHI = individually identifiable health information held or transmitted by a covered entity or business associate in any form (electronic, paper, oral). Electronic PHI (ePHI) triggers the Security Rule.
Covered entities: health care providers transmitting claims electronically, health plans, health care clearinghouses. Business associates: persons/entities performing functions or services for a covered entity involving PHI (billing, IT, cloud, analytics, legal, data processing); business associate agreements (BAAs) required (45 CFR 164.504(e)). Subcontractors are business associates too.
Three rules: Privacy Rule (45 CFR Part 160/164 Subparts A and E) — who may use/disclose PHI; Security Rule (Subpart C) — safeguards for ePHI; Breach Notification Rule (Subpart D) — notification duties. Enforcement (OCR) and state laws may be stricter.
Core principles: minimum necessary; permitted uses/disclosures for treatment, payment, health care operations (TPO) and other specified purposes; patient rights; administrative, physical and technical safeguards; risk-based approach under the Security Rule (risk analysis required at 164.308(a)(1)(ii)(A)).`,
  },
  privacy: {
    title: 'HIPAA Privacy Rule — uses, disclosures, minimum necessary, authorisation',
    body: `Permitted uses/disclosures without authorisation include: treatment, payment, health care operations (TPO); to the individual; required by law; public health activities; abuse/neglect reporting; health oversight; judicial/administrative proceedings; law enforcement limited purposes; coroners/funeral directors; organ donation; research with IRB/privacy board approval or de-identification; to avert serious threat; specialised government functions; workers' compensation; incident to a permitted use.
Authorisation (164.508): written, specific, core elements, plain language, right to revoke, no conditioning of treatment/payment (with limited exceptions), re-disclosure statement.
Minimum necessary (164.502(b)): use, disclose and request only the minimum PHI needed for the purpose; applies to routine disclosures, requests, and internal use by workforce as needed for their role; exceptions: treatment, disclosures to the individual, authorisation, required by law, etc.
Marketing: requires authorisation (164.508(a)(3)) except limited face-to-face / promotional gifts of nominal value and refill reminders under conditions. Sale of PHI requires authorisation. Psychotherapy notes: special authorisation required. Fundraising, research, de-identification (Safe Harbor: removal of 18 specified identifiers; or Expert Determination; Limited Data Set with data use agreement).
Notice of Privacy Practices: content (164.520) with individual rights, uses/disclosures, statement of duties; post prominently and provide on request; material changes notice.
Policies and documentation (164.530): privacy officer, workforce training, complaint process, sanctions, mitigation, accounting of disclosures (164.528), business associate agreements.`,
  },
  security: {
    title: 'HIPAA Security Rule — ePHI safeguards and risk analysis',
    body: `Security Rule (45 CFR 164.302–318) covers electronic PHI: confidentiality, integrity and availability of ePHI; protection against reasonably anticipated threats, hazards and impermissible uses/disclosures; ensure workforce compliance.
Administrative safeguards (§164.308): security management process (risk analysis, risk management, sanction policy, information system activity review); assigned security responsibility (security official); workforce clearance and access establishment/modification/termination; security awareness and training (security reminders, protection from malicious software, log-in monitoring, password management); security incident procedures (response and reporting); contingency plan (data backup plan, disaster recovery plan, emergency mode operations, testing and revisions, criticality analysis); evaluation (periodic technical and non-technical evaluation); business associate contracts.
Physical safeguards (§164.310): facility access controls (contingency operations, facility security plan, access control and validation, maintenance records); workstation use and workstation security; device and media controls (disposal, media re-use, accountability, data backup and storage).
Technical safeguards (§164.312): access control (unique user identification, emergency access procedure, automatic logoff, encryption and decryption — addressable); audit controls (record and examine activity in systems containing ePHI); integrity controls; person or entity authentication; transmission security (integrity controls, encryption — addressable).
Organizational requirements: BAAs; policies and procedures; documentation retention (6 years).
Key artefacts: risk analysis and risk management plan, asset inventory and data flow map, policies, training records, access reviews, incident logs, contingency test results, BAAs, encryption inventory and rationale for any addressable item not implemented (must document why "not reasonable and appropriate").`,
  },
  breach: {
    title: 'HIPAA Breach Notification Rule (45 CFR 164.400–414)',
    body: `Breach = acquisition, access, use or disclosure of PHI in a manner not permitted that compromises security or privacy. Presumption of breach unless the entity demonstrates low probability of compromise through a documented 4-factor risk assessment: (1) nature and extent of PHI involved (identifiers, likelihood of re-identification); (2) unauthorised person who accessed or could have accessed; (3) whether PHI was actually acquired or viewed; (4) extent to which risk has been mitigated.
Notification timelines: individuals — without unreasonable delay and no later than 60 days after discovery, written first-class mail or email if agreed; content: what happened, dates, PHI involved, steps individuals should take, what the entity is doing, contact. If 10+ individuals have insufficient/out-of-date contact information → conspicuous notice on the website/home page or major print/broadcast media.
HHS — annually for breaches affecting fewer than 500 individuals; within 60 days for breaches of 500 or more (via OCR portal); media notice for breaches affecting more than 500 residents of a state/jurisdiction.
Business associates must notify the covered entity without unreasonable delay and no later than 60 days after discovery (contract may set shorter).
Discovery is when the breach is known or would have been known by exercising reasonable diligence.
Document the investigation, risk assessment, notifications and remediation; maintain a breach log.`,
  },
  rights: {
    title: 'Individual rights and administrative requirements',
    body: `Individual rights: notice of privacy practices (164.520); right to access copies of PHI (164.524: form and format requested if readily producible, electronic form, fee limited to reasonable cost-based, 30 days with one 30-day extension), right to amend (164.526), right to an accounting of disclosures (164.528: 6-year lookback), right to request restrictions (164.522: must honour restrictions on disclosures to health plans for items paid out of pocket), right to request confidential communications, right to be notified of a breach (164.404–414), right to complain to the entity or HHS OCR (no retaliation).
Administrative: designated privacy official and security official; workforce training (privacy and security); sanctions for violations; complaint process; mitigation of known harmful effects; no retaliation/waiver of rights; documentation and retention of policies, notices, requests, responses, training and BAAs for 6 years from last effective date (164.530(j)).
Marketing, sale of PHI, fundraising, research, de-identification (Safe Harbor 18 identifiers or Expert Determination) have specific rules.
State laws often add stricter protections (mental health, HIV, minors, substance use records under 42 CFR Part 2).`,
  },
  risk: {
    title: 'HIPAA risk analysis and risk management (164.308(a)(1)(ii)(A)–(B))',
    body: `Risk analysis is required, not addressable: conduct an accurate and thorough assessment of potential risks and vulnerabilities to confidentiality, integrity and availability of ePHI held by the entity.
Steps: scope and inventory (systems, locations, ePHI flows, vendors); identify threats and vulnerabilities (technical and non-technical); assess likelihood and impact; determine risk levels; prioritise and document risk management plan with measures, owners and timelines; implement and monitor; re-assess periodically and after changes/incidents.
Typical risk register: asset/system, ePHI involved, threat, vulnerability, existing controls, likelihood, impact, risk score, remediation, owner, due date, status.
Addressable implementation specifications: if not reasonable and appropriate, document the rationale and implement an equivalent alternative measure if reasonable and appropriate; otherwise document why not.
Evidence to retain: risk analysis report, risk management plan and updates, security evaluation reports, penetration test/vulnerability scan results with remediation evidence, access review evidence, incident response records.`,
  },
};

const HIPAA_ALIASES: Record<string, string> = {
  privacyrule: 'privacy', minimumnecessary: 'privacy', authorisation: 'privacy', authorization: 'privacy', marketing: 'privacy', deidentification: 'privacy', tpo: 'privacy',
  securityrule: 'security', ephi: 'security', safeguards: 'security', technical: 'security', administrative: 'security', physical: 'security', encryption: 'security',
  breachrule: 'breach', breachnotification: 'breach', notification: 'breach', incident: 'breach',
  individualrights: 'rights', access: 'rights', accounting: 'rights', training: 'rights',
  riskanalysis: 'risk', risky: 'risk', riskmanagement: 'risk', assessment: 'risk',
  baa: 'overview', businessassociate: 'overview', coveredentity: 'overview', phi: 'overview',
};

export const hipaaGuideTool = makeGuideTool(
  'hipaa_guide',
  'HIPAA',
  HIPAA,
  HIPAA_ALIASES,
  'Curated reference on US HIPAA: Privacy Rule (TPO, minimum necessary, authorisation, individual rights), Security Rule (administrative, physical and technical safeguards; risk analysis), Breach Notification Rule (4-factor risk assessment, 60-day notices), business associates and BAAs.',
);

// ===========================================================================
// SOX
// ===========================================================================

const SOX: Corpus = {
  overview: {
    title: 'SOX overview — scope, certifications and the ICFR framework',
    body: `Sarbanes-Oxley Act (2002) applies to US public companies and their subsidiaries (foreign and domestic) and SEC-registered foreign private issuers; independent auditors also follow PCAOB AS 2201 on integrated audits.
Key provisions: §302 — CEO/CFO quarterly and annual certifications that reports fairly present financial condition and that disclosure controls and procedures (DC&P) are effective and disclosed; officers must disclose significant deficiencies, material weaknesses, fraud and control changes. §404(a) — management assessment of effectiveness of internal control over financial reporting (ICFR), stating the framework used (COSO 2013); §404(b) — auditor attestation on ICFR for accelerated/large filers (exempt for non-accelerated filers and emerging growth companies under JOBS Act). §906 — criminal certification of periodic reports. §301 — audit committee independence and complaint handling (whistleblower channel). §802/§1102 — record destruction / obstruction; document retention policies. §409 real-time issuer disclosure.
COSO 2013: control environment; risk assessment; control activities; information and communication; monitoring activities — with 17 principles.
Top-down, risk-based scoping: start from financial statement line items and disclosures; identify significant accounts and disclosures, relevant assertions, and significant processes (location/account/assertion); identify IT systems and IT general controls (ITGC) supporting significant processes; evaluate design and test operating effectiveness of key controls; assess deficiencies; conclude on ICFR effectiveness. PCAOB AS 2201 describes management/auditor evaluation and testing (multi-location, roll-forward, benchmarking of automated controls, IPE).
Common frameworks: COSO 2013 (ICFR), COBIT 2019 (IT governance), NIST CSF / ISO 27001 for security dependencies.`,
  },
  itgc: {
    title: 'IT General Controls (ITGC) — access, change, operations',
    body: `ITGC are the controls over the IT environment that support reliability of automated application controls and data integrity. Typical domains:
1. Program development and change management: changes authorised, tested, approved, migrated to production by independent person; separation of duties between developers and production; emergency change process; system implementation (SDLC) controls; configuration and baseline management; key reports/parameter changes controlled.
2. Logical access: user provisioning, modification and de-provisioning (joiner-mover-leaver); role-based access and least privilege; periodic user access reviews (including privileged, service and generic accounts); authentication (MFA, password policy); privileged access management; logging/monitoring; security administration.
3. IT operations: job scheduling and monitoring; batch job failures; backup and restoration (backup jobs, periodic restore tests); incident management; monitoring of data interfaces; capacity/performance; system availability.
4. Program scope areas often included: database administration (direct data changes), operating system, network, master data change controls, interface controls (reconciliation of data transferred between applications), key spreadsheet/end-user computing controls.
Testing: design effectiveness (walkthrough, inquiry, observation, inspection) and operating effectiveness (sample of instances for manual controls; test of one of an automated control if the ITGC environment is effective — benchmarked automated controls), roll-forward, and evaluation of complementary user entity controls for third-party systems (SOC 1 Type 2 reports).
Evidence: change tickets with approvals and test evidence, UAT sign-off, migration logs, access review sign-offs, termination tickets, backup logs and restore test evidence, incident tickets, SOC reports with CUEC mapping and bridge letters.`,
  },
  controls: {
    title: 'Key control design and evidence for SOX 404',
    body: `Key controls are those that address a risk of material misstatement for significant accounts/processes. For each key control document: ID, description, owner, frequency (manual/automated; daily/monthly/quarterly/annual), type (preventative/detective), risk addressed, assertion and financial statement line item/process, system used, evidence produced, performer and reviewer, and whether precision is sufficient.
Examples: three-way match before payment; dual approval of journal entries; bank reconciliations reviewed with evidence; segregation of duties in ERP (create vendor / approve vendor / pay vendor); change approval and UAT testing; access provisioning and periodic access review; configuration defaults and master data changes; management review of reconciliations/analytics (precision: thresholds, follow-up evidence); automated controls configured in the system (e.g. tolerance checks, mandatory fields) with parameter review; interface reconciliations across systems; FFIEC-style spreadsheets/end-user computing controls or IPE completeness and accuracy testing.
Design effectiveness: does the control, if operating as designed, prevent/detect errors that could be material? Walkthrough and documentation; consider segregation of duties (who prepares vs reviews vs posts vs approves); manual vs automated; data used (IPE / system-generated reports) must be complete and accurate.
Operating effectiveness: test the control over the period with appropriate sampling (e.g. 25 for daily, 2–5 for quarterly depending on methodology), inspect evidence of performance and review, test the reviewer's follow-up, and for automated controls verify configuration (often one instance + ITGC). Testing by management must be documented and evaluated; external auditors perform their own testing (not a substitute) — management can rely on work of internal audit or others only with care and direct oversight.`,
  },
  deficiency: {
    title: 'Deficiencies, significant deficiencies and material weaknesses; remediation',
    body: `Deficiency = design or operation of a control does not allow management or employees to prevent or detect misstatements on a timely basis (design deficiency or operating deficiency).
Significant deficiency = less severe than a material weakness but important enough to merit attention of those charged with governance.
Material weakness = a deficiency (or combination) such that there is a reasonable possibility that a material misstatement of the annual or interim financial statements will not be prevented or detected on a timely basis.
Evaluate: likelihood and magnitude of potential misstatement; account/process significance; compensating controls (only if precise and timely); volume of activity; interaction of multiple deficiencies; control environment tone; prior history and whether control operated.
PCAOB AS 2201 / SEC guidance indicators of material weakness: restatement, identification of material misstatement in current period, ineffective control environment/entity-level controls, ineffective oversight, ineffective internal audit or risk assessment function, fraud, ineffective ITGC affecting automated controls, significant deficiencies that could not be remediated within a reasonable period.
Remediation: root cause, action plan with owners and dates, interim compensating controls, testing that remediation operated long enough to demonstrate effectiveness; management and audit committee reporting; 302 certifications must disclose material weaknesses and significant changes in ICFR.
Document the assessment: deficiency tracker with severity, conclusion, rationale, owner, remediation status, and evidence of testing.`,
  },
  certification: {
    title: 'SOX 302/906 certifications, disclosure controls and governance',
    body: `§302 certifications (quarterly/annual, signed by principal executive and financial officers): report reviewed; no untrue statements or material omissions; financial statements and other financial information fairly present in all material respects; signing officers are responsible for designing, maintaining and evaluating DC&P and ICFR; they have disclosed to auditors and audit committee all significant deficiencies, material weaknesses, fraud involving management or control personnel; and they have indicated whether there were significant changes in ICFR during the period.
Disclosure controls and procedures (DC&P) = controls ensuring information required to be disclosed is recorded, processed, summarised and reported on time; ICFR is a subset focused on financial reporting Reliability, including the prevention/detection of fraud.
Supporting governance: audit committee oversight (independent, receives control deficiency reporting, complaint and whistleblower handling per §301, confidential/anonymous submission); code of ethics and conflict of interest; whistleblower hotline and anti-retaliation; document retention and legal hold (§802, §1102); sub-certification process across management/control owners; quarterly controls testing calendar and CEO/CFO certification packets with evidence.
Note: management can use its own assessment framework (COSO 2013) and should maintain a mapping from risks → controls → tests → evidence → deficiency conclusions; keep versioned evidence and sign-offs.`,
  },
  evidence: {
    title: 'SOX evidence, sampling and testing tips',
    body: `Evidence expectations: every control instance tested should have contemporaneous, attributable and complete evidence (performers and reviewers, dates, system reports and parameters), and evidence must be retained for audit and inspection (typically 7 years or per policy).
Sampling approach (management testing): frequency daily → 25–40; weekly → 5–10; monthly → 2–3; quarterly → 1–2; annual → 1; with higher frequency judgmental or statistical sampling where risk is higher. Automated controls: test configuration once per period if ITGC are effective (benchmarking), plus verify no change in the period; recalculate a sample from the system report for precision.
IPE (information produced by the entity) / key reports: test completeness and accuracy (source data, query/parameters, reconciliation to source) — evidence of report logic review, version and access.
Evaluation of results: any exception requires assessment of severity, root cause, whether deficiency (design/operation), and impact on the assessment; document conclusions.
Gap-closing: remediate, retest after the change, and document the period remediation has operated; track in a deficiency/remediation tracker.
Efficiency tips: rationalise controls (eliminate redundant controls, replace manual with automated, use system-enforced workflow and audit trails), leverage data analytics over full populations for evidence, align ITGC testing with SOC 1 Type 2 (with CUEC, complementary subservice organisation controls, carve-out assumptions), and use a controls calendar.`,
  },
};

const SOX_ALIASES: Record<string, string> = {
  icfr: 'overview', coso: 'overview', '404': 'overview', '302': 'certification', certification: 'certification', '906': 'certification', disclosurecontrols: 'certification', whistleblower: 'certification', governance: 'certification',
  itgc: 'itgc', access: 'itgc', change: 'itgc', changecontrol: 'itgc', backup: 'itgc', security: 'itgc', itcontrols: 'itgc',
  keycontrols: 'controls', design: 'controls', operatingeffectiveness: 'controls', sampling: 'controls', testing: 'controls',
  deficiencies: 'deficiency', deficiency: 'deficiency', materialweakness: 'deficiency', significantdeficiency: 'deficiency', remediation: 'deficiency',
  evidence: 'evidence', ipe: 'evidence', socreport: 'evidence', soc1: 'evidence',
};

export const soxGuideTool = makeGuideTool(
  'sox_guide',
  'SOX',
  SOX,
  SOX_ALIASES,
  'Curated reference on Sarbanes-Oxley IT and financial-reporting compliance: ICFR/COSO scope, 302/906 certifications, IT general controls (access, change, operations), key control design and evidence, sampling, deficiencies/material weaknesses and remediation.',
);

export const COMPLIANCE_GUIDE_NAMES = [gdprGuideTool.name, hipaaGuideTool.name, soxGuideTool.name];
export { ToolError };
