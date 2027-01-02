/**
 * Tool registry: everything the model can call.
 *
 * Confirm tools (ask before running): edit_file, write_file, run_command,
 * drawio_create, a2a_send_message. Everything else is read-only / local
 * computation and runs automatically.
 */
import type { ToolSpec } from '../llm.ts';
import { a2aAgentCardTool, a2aGuideTool, a2aSendMessageTool } from './a2a.ts';
import { algoGraphTool, algoNumberTool, algoStringTool } from './algo.ts';
import { bioFetchTool, bioSearchTool } from './bio.ts';
import { cloudCliTool, cloudGuideTool } from './cloud.ts';
import { gdprGuideTool, hipaaGuideTool, soxGuideTool } from './compliance.ts';
import { dlArchitectTool, dlGuideTool } from './deeplearning.ts';
import { drawioCreateTool } from './drawio.ts';
import { dataikuGuideTool, kubectlCliTool, kubernetesGuideTool, palantirGuideTool, pulumiGuideTool, terraformGuideTool } from './enterprise.ts';
import { mermaidCheckTool, mermaidCreateTool } from './mermaid.ts';
import { documentEditTool, documentReadTool, documentWriteTool } from './documents.ts';
import { dataExploreTool } from './eda.ts';
import { moveCodeTool, renameCodeTool } from './refactor.ts';
import { editFileTool, listDirTool, readFileTool, searchFilesTool, writeFileTool } from './fs-tools.ts';
import { gxpGuideTool, gxpRtmTool } from './gxp.ts';
import { mathEvalTool, oeisSearchTool } from './math.ts';
import { mlGuideTool, mlMetricsTool, mlSplitTool } from './ml.ts';
import { ontologyFetchTool, ontologySearchTool } from './ontology.ts';
import { patentFetchTool, patentSearchTool } from './patent.ts';
import { physicsConstantsTool, physicsSearchTool } from './physics.ts';
import { codeReviewTool, securityScanTool } from './review.ts';
import { depVulnScanTool, headerAuditTool } from './secaudit.ts';
import { subAgentTool } from './agent-tool.ts';
import { antigravityTool, claudeCodeTool } from './helpers.ts';
import { backgroundStatusTool, powershellTool, runBackgroundTool, runCommandTool } from './shell.ts';
import { taskListTool } from './task-tool.ts';
import { taxonomyFetchTool, taxonomySearchTool } from './taxonomy.ts';
import { colorTool, fontSearchTool, iconGetTool, iconSearchTool, uiGuideTool } from './ui-tools.ts';
import { veevaGuideTool, veevaVqlLintTool } from './veeva.ts';
import { webFetchTool, webSearchTool } from './web.ts';
import { trainCheckTool, trainDataTool, trainStatusTool } from './training.ts';
import { artifactCreateTool, pageCheckTool } from './web-app.ts';
import { ToolError, type ToolDef } from './types.ts';

// ---------------------------------------------------------------------------
// Plugin skills: short guidance documents shipped by (enabled) plugins and
// read on demand, so skill text never bloats the system prompt.
// ---------------------------------------------------------------------------

export interface ToolSkill {
  name: string;
  description?: string;
  body: string;
  plugin?: string;
}

const SKILLS = new Map<string, ToolSkill>();

export function registerSkill(skill: ToolSkill): void {
  SKILLS.set(skill.name, skill);
}

export function unregisterSkills(plugin: string): string[] {
  const removed: string[] = [];
  for (const [name, s] of SKILLS) {
    if (s.plugin === plugin) {
      SKILLS.delete(name);
      removed.push(name);
    }
  }
  return removed;
}

export function listSkills(): ToolSkill[] {
  return [...SKILLS.values()];
}

export function getSkill(name: string): ToolSkill | undefined {
  return SKILLS.get(name);
}

export const pluginSkillTool: ToolDef<{ name?: string }> = {
  name: 'plugin_skill',
  description:
    'Read the guidance of a skill shipped by an enabled deepcode plugin (skills are listed in the system prompt by name/description only, to keep it short). Call without "name" to list the available skills, or with "name" to read the full skill text and follow it. Local, no network.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Skill name to read. Omit to list available skills.' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => (a.name ? `skill ${a.name}` : 'list skills'),
  async execute(args) {
    if (typeof args.name === 'string' && args.name.trim()) {
      const s = getSkill(args.name.trim());
      if (!s) {
        const names = listSkills().map((k) => k.name);
        return { content: `Unknown skill "${args.name}". Available skills: ${names.length ? names.join(', ') : '(none — no plugin skills are active)'}.`, display: `plugin_skill · not found`, ok: false };
      }
      return { content: `${s.name}${s.plugin ? ` [plugin: ${s.plugin}]` : ''}${s.description ? ` — ${s.description}` : ''}\n\n${s.body}`, display: `plugin_skill · ${s.name}`, ok: true };
    }
    const skills = listSkills();
    if (!skills.length) return { content: 'No plugin skills are active.', display: 'plugin_skill · none', ok: true };
    return {
      content: `Plugin skills (${skills.length}):\n${skills.map((s) => `  - ${s.name}${s.plugin ? ` [${s.plugin}]` : ''}${s.description ? `: ${s.description}` : ''}`).join('\n')}\n\nCall plugin_skill { name } to read one.`,
      display: `plugin_skill · ${skills.length} skill${skills.length === 1 ? '' : 's'}`,
      ok: true,
    };
  },
};

// ---------------------------------------------------------------------------
// load_tools: activate a named toolset on demand, so the schemas sent on every
// request stay small. Always available regardless of which toolsets are active.
// ---------------------------------------------------------------------------

export const loadToolsTool: ToolDef<{ toolsets?: string[] }> = {
  name: 'load_tools',
  description:
    'Make a toolset of built-in tools available (tool schemas are only sent to the model after they are loaded, to keep every request lean). Call with "toolsets": ["web", "bio"] (or "all") to activate toolsets; their tools become callable on your NEXT request. Call with no arguments to list every toolset, its description and which are active. Load a toolset as soon as a task needs one of its tools; prefer a domain tool over guessing or shelling out.',
  parameters: {
    type: 'object',
    properties: {
      toolsets: { type: 'array', items: { type: 'string' }, description: 'Toolset names to activate (e.g. ["web"], ["security","ui"], ["all"]). Omit to list all toolsets and their status.' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => (Array.isArray(a.toolsets) && a.toolsets.length ? `load ${a.toolsets.join(', ')}` : 'list toolsets'),
  async execute(args, rt) {
    const ctrl = rt.toolsetControl;
    if (!ctrl) throw new ToolError('Toolset control is not available in this session.');
    const active = new Set(ctrl.active());
    const known = toolsetNames();
    const requested = Array.isArray(args.toolsets) ? args.toolsets.map((x) => String(x).trim().toLowerCase()).filter(Boolean) : [];
    if (requested.length === 0) {
      const lines = ['Toolset catalogue (call load_tools { "toolsets": ["<name>"] } to activate; tools become callable on your next request):'];
      for (const name of known) {
        const members = toolNamesIn(name);
        const mark = active.has(name) ? 'active' : 'available';
        lines.push(`  ${name.padEnd(11)} [${mark}] ${LAZY.get(name)?.about ?? TOOLSETS[name]} — ${members.length || !LAZY.has(name) ? `${members.length} tool(s)` : 'starts when loaded'}`);
      }
      lines.push('', 'Core tools are always active. "plugins" lists tools from installed plugins. Use "all" to activate every toolset at once.');
      return { content: lines.join('\n'), display: `load_tools · ${active.size} active toolset${active.size === 1 ? '' : 's'}`, ok: true };
    }
    const unknown = requested.filter((n) => n !== 'all' && !known.includes(n));
    // "all" means what costs nothing to have; a browser or phone server starts only by its own name.
    const wanted = [...new Set(requested.includes('all') ? [...known.filter((n) => !LAZY.has(n)), ...requested.filter((n) => LAZY.has(n))] : requested.filter((n) => known.includes(n)))];
    const lines: string[] = [];
    const failed = new Set<string>();
    for (const name of wanted) {
      try {
        await startLazyGroup(name);
      } catch (e) {
        failed.add(name);
        lines.push(`${name} did not start: ${(e as Error).message}. Tell the user; do not look for a way around it.`);
      }
    }
    const toActivate = wanted.filter((n) => !failed.has(n));
    const newly = ctrl.activate(toActivate);
    if (newly.length) lines.push(`Activated ${toActivate.join(', ')} — ${newly.length} tool(s) available on your next request: ${newly.join(', ')}`);
    else if (toActivate.length) lines.push(`Toolset(s) ${toActivate.join(', ')} already active.`);
    if (unknown.length) lines.push(`Unknown toolset(s): ${unknown.join(', ')}. Available: ${known.join(', ')} (or "all").`);
    return { content: lines.join('\n'), display: `load_tools · activated ${toActivate.join(', ') || '(none)'}`, ok: failed.size === 0 };
  },
};

export const TOOLS: ToolDef[] = [
  // core coding
  readFileTool,
  listDirTool,
  searchFilesTool,
  editFileTool,
  moveCodeTool,
  renameCodeTool,
  writeFileTool,
  runCommandTool,
  powershellTool,
  subAgentTool,
  runBackgroundTool,
  artifactCreateTool,
  pageCheckTool,
  claudeCodeTool,
  antigravityTool,
  trainCheckTool,
  trainDataTool,
  trainStatusTool,
  backgroundStatusTool,
  // persistent task memory + plugin skills + toolset loading
  taskListTool,
  pluginSkillTool,
  loadToolsTool,
  // web
  webSearchTool,
  webFetchTool,
  // cloud CLIs
  cloudCliTool,
  kubectlCliTool,
  // domains
  bioSearchTool,
  bioFetchTool,
  patentSearchTool,
  patentFetchTool,
  physicsSearchTool,
  physicsConstantsTool,
  mathEvalTool,
  oeisSearchTool,
  algoGraphTool,
  algoStringTool,
  algoNumberTool,
  ontologySearchTool,
  ontologyFetchTool,
  taxonomySearchTool,
  taxonomyFetchTool,
  // compliance
  gxpGuideTool,
  gxpRtmTool,
  gdprGuideTool,
  hipaaGuideTool,
  soxGuideTool,
  // security & review
  codeReviewTool,
  securityScanTool,
  depVulnScanTool,
  headerAuditTool,
  // Documents & data
  documentReadTool,
  documentEditTool,
  documentWriteTool,
  dataExploreTool,
  // UI generation & diagrams
  uiGuideTool,
  colorTool,
  fontSearchTool,
  iconSearchTool,
  iconGetTool,
  drawioCreateTool,
  mermaidCheckTool,
  mermaidCreateTool,
  // Veeva & A2A
  veevaGuideTool,
  veevaVqlLintTool,
  a2aGuideTool,
  a2aAgentCardTool,
  a2aSendMessageTool,
  // cloud references, platforms and IaC
  cloudGuideTool,
  palantirGuideTool,
  dataikuGuideTool,
  terraformGuideTool,
  pulumiGuideTool,
  kubernetesGuideTool,
  // ML & deep learning
  mlMetricsTool,
  mlSplitTool,
  mlGuideTool,
  dlArchitectTool,
  dlGuideTool,
];

const BY_NAME = new Map<string, ToolDef>(TOOLS.map((t) => [t.name, t]));
/** Tool name → plugin owner, for tools added by plugins. */
const OWNERS = new Map<string, string>();

export function getTool(name: string): ToolDef | undefined {
  return BY_NAME.get(name);
}

/**
 * Register a plugin's tools (at runtime or at startup). All-or-nothing:
 * names must be free of collisions with built-ins and other plugins.
 */
export function registerTools(owner: string, tools: ToolDef[]): string[] {
  const seen = new Set<string>();
  for (const t of tools) {
    if (!t || typeof t.name !== 'string') throw new Error('tool without a name');
    if (BY_NAME.has(t.name) || seen.has(t.name)) throw new Error(`tool name collision: "${t.name}" is already registered`);
    seen.add(t.name);
  }
  for (const t of tools) {
    TOOLS.push(t);
    BY_NAME.set(t.name, t);
    OWNERS.set(t.name, owner);
  }
  return tools.map((t) => t.name);
}

/** Remove every tool owned by `owner` (used when a plugin is disabled). */
export function unregisterOwner(owner: string): string[] {
  const removed: string[] = [];
  for (let i = TOOLS.length - 1; i >= 0; i--) {
    const t = TOOLS[i];
    if (OWNERS.get(t.name) === owner) {
      TOOLS.splice(i, 1);
      BY_NAME.delete(t.name);
      OWNERS.delete(t.name);
      removed.push(t.name);
    }
  }
  removed.reverse();
  return removed;
}

// ---------------------------------------------------------------------------
// Toolsets: named groups of tools the agent can load on demand. Only the schemas
// of active toolsets (plus load_tools) are sent to the model, which keeps the
// prompt-token cost down on every request.
// ---------------------------------------------------------------------------

export const TOOLSETS: Record<string, string> = {
  core: 'file editing, shell, task memory and plugin skills',
  pages: 'artifact_create (a page that works on its own) and page_check (try a page or web app in the browser)',
  helpers: 'claude_code and antigravity (ask another agent of the user)',
  training: 'train_check, train_data, train_status (train or tune a language model on this computer)',
  web: 'web_search and web_fetch',
  bio: 'bio_search / bio_fetch (PubMed, UniProt, PDB, PubChem, ClinicalTrials.gov)',
  patent: 'patent_search / patent_fetch (Google Patents)',
  physics: 'physics_search (arXiv/INSPIRE/OpenAlex) and physics_constants (NIST CODATA)',
  math: 'math_eval (exact calculator) and oeis_search',
  algo: 'algo_graph, algo_string, algo_number',
  ontology: 'ontology_search / ontology_fetch (EMBL-EBI OLS)',
  taxonomy: 'taxonomy_search / taxonomy_fetch (NCBI, GBIF)',
  compliance: 'gxp_guide, gxp_rtm, gdpr_guide, hipaa_guide, sox_guide',
  security: 'code_review, security_scan, dep_vuln_scan, header_audit',
  ui: 'ui_guide, color_tool, font_search, icon_search, icon_get',
  diagrams: 'drawio_create, mermaid_check, mermaid_create',
  documents: 'document_read / document_edit / document_write (Word, Excel, PDF)',
  data: 'data_explore (exploratory data analysis of CSV, Excel, JSON tables)',
  veeva: 'veeva_guide, veeva_vql_lint',
  a2a: 'a2a_guide, a2a_agent_card, a2a_send_message',
  cloud: 'cloud_guide, cloud_cli, kubectl_cli',
  platforms: 'palantir_guide, dataiku_guide, terraform_guide, pulumi_guide, kubernetes_guide',
  ml: 'ml_metrics, ml_split, ml_guide, dl_architect, dl_guide',
  plugins: 'tools from installed plugins',
};

const GROUP_OF: Record<string, string> = {
  read_file: 'core', list_dir: 'core', search_files: 'core', edit_file: 'core', write_file: 'core', move_code: 'core', rename_code: 'core', run_command: 'core', powershell: 'core', sub_agent: 'core', run_background: 'core', background_status: 'core',
  task_list: 'core', plugin_skill: 'core',
  artifact_create: 'pages', page_check: 'pages', claude_code: 'helpers', antigravity: 'helpers',
  train_check: 'training', train_data: 'training', train_status: 'training',
  web_search: 'web', web_fetch: 'web',
  bio_search: 'bio', bio_fetch: 'bio',
  patent_search: 'patent', patent_fetch: 'patent',
  physics_search: 'physics', physics_constants: 'physics',
  math_eval: 'math', oeis_search: 'math',
  algo_graph: 'algo', algo_string: 'algo', algo_number: 'algo',
  ontology_search: 'ontology', ontology_fetch: 'ontology',
  taxonomy_search: 'taxonomy', taxonomy_fetch: 'taxonomy',
  gxp_guide: 'compliance', gxp_rtm: 'compliance', gdpr_guide: 'compliance', hipaa_guide: 'compliance', sox_guide: 'compliance',
  code_review: 'security', security_scan: 'security', dep_vuln_scan: 'security', header_audit: 'security',
  ui_guide: 'ui', color_tool: 'ui', font_search: 'ui', icon_search: 'ui', icon_get: 'ui',
  document_read: 'documents', document_edit: 'documents', document_write: 'documents', data_explore: 'data',
  drawio_create: 'diagrams', mermaid_check: 'diagrams', mermaid_create: 'diagrams',
  veeva_guide: 'veeva', veeva_vql_lint: 'veeva',
  a2a_guide: 'a2a', a2a_agent_card: 'a2a', a2a_send_message: 'a2a',
  cloud_guide: 'cloud', cloud_cli: 'cloud', kubectl_cli: 'cloud',
  palantir_guide: 'platforms', dataiku_guide: 'platforms', terraform_guide: 'platforms', pulumi_guide: 'platforms', kubernetes_guide: 'platforms',
  ml_metrics: 'ml', ml_split: 'ml', ml_guide: 'ml', dl_architect: 'ml', dl_guide: 'ml',
};

/** Groups of tools whose MCP server starts only when the group is loaded. */
const LAZY = new Map<string, { about: string; start: () => Promise<string[]>; running?: Promise<string[]> }>();

/** False when the name cannot be a group: taken, or not a plain word. */
export function addLazyGroup(name: string, about: string, start: () => Promise<string[]>): boolean {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(name) || name === 'all' || Object.hasOwn(TOOLSETS, name) || LAZY.has(name)) return false;
  LAZY.set(name, { about, start });
  return true;
}

export function removeLazyGroup(name: string): void {
  LAZY.delete(name);
}

export function lazyGroups(): Array<{ name: string; about: string }> {
  return [...LAZY].map(([name, g]) => ({ name, about: g.about }));
}

/** Start the server of a group once; after a failure it may be tried again. */
async function startLazyGroup(name: string): Promise<void> {
  const group = LAZY.get(name);
  if (!group) return;
  group.running ??= group.start();
  try {
    await group.running;
  } catch (e) {
    group.running = undefined;
    throw e;
  }
}

/** Which toolset a tool belongs to: a named group, 'plugins', or '' (load_tools, always on). */
export function toolsetOf(name: string): string {
  const owner = OWNERS.get(name);
  if (owner?.startsWith('mcp:') && LAZY.has(owner.slice(4))) return owner.slice(4);
  if (owner) return 'plugins';
  if (name === 'load_tools') return '';
  return GROUP_OF[name] ?? '';
}

export function toolsetNames(): string[] {
  return [...Object.keys(TOOLSETS), ...LAZY.keys()].sort();
}

export function toolNamesIn(toolset: string): string[] {
  return TOOLS.filter((t) => toolsetOf(t.name) === toolset).map((t) => t.name);
}

/** Tool names whose toolset is in `sets`, plus always-on tools, in registry order. */
export function activeToolNames(sets: Iterable<string>): string[] {
  const s = new Set(sets);
  return TOOLS.filter((t) => t.name === 'load_tools' || s.has(toolsetOf(t.name))).map((t) => t.name);
}

/** Tool schemas for the union of the given toolsets (plus load_tools). */
export function activeToolSpecs(sets: Iterable<string>): ToolSpec[] {
  return activeToolNames(sets).map((name) => {
    const t = BY_NAME.get(name)!;
    return { type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } };
  });
}

/** Parse the JSON arguments of a tool call, tolerating blank strings. */
export function parseToolArgs(raw: string): Record<string, unknown> {
  const text = (raw ?? '').trim();
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new ToolError(`Invalid JSON in tool arguments: ${(e as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ToolError('Tool arguments must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}
