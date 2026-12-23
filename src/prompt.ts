/**
 * System prompt for the deepcode agent.
 *
 * DEEPCODE.md is the standard instruction file. It supports more than a plain
 * CLAUDE.md / GEMINI.md / AGENTS.md:
 *   - YAML-style front matter for project config:
 *       ---
 *       model: deepseek-flash
 *       reasoning_effort: high
 *       context_tokens: 96000
 *       ---
 *     (applied by applyInstructionOverrides() unless the env var / CLI flag is set)
 *   - @import lines: `@docs/architecture.md`, `@../shared/rules.md`, `@docs/*.md`
 *     (relative to the importing file, `~/` for home, `*` wildcard; recursion-safe,
 *      depth ≤ 4, capped at 60k characters in total)
 *   - {{cwd}}, {{home}} and {{date}} placeholders, and <!-- comments --> that are stripped
 *   - re-read on every model request, so edits take effect mid-session without a restart
 * Sources, in order: ~/.deepcode/DEEPCODE.md (user), <cwd>/DEEPCODE.md (project), and —
 * only when the project has no DEEPCODE.md — the first of AGENTS.md, CLAUDE.md,
 * GEMINI.md as a compatibility fallback.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_INSTRUCTIONS = 24_000;
const MAX_IMPORT_TOTAL = 60_000;
const MAX_IMPORT_DEPTH = 4;
const COMPAT_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];

export interface InstructionMeta {
  [key: string]: string;
}

export interface ParsedInstruction {
  meta: InstructionMeta;
  body: string;
}

/** Split optional `---` front matter from the body and parse simple `key: value` pairs. */
export function parseInstructionFrontMatter(text: string): ParsedInstruction {
  const src = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!src.startsWith('---\n')) return { meta: {}, body: src };
  const end = src.indexOf('\n---', 4);
  if (end === -1) return { meta: {}, body: src };
  const rest = src.slice(end + 4);
  // Only treat it as front matter if the closing delimiter is on its own line.
  if (rest.length > 0 && !rest.startsWith('\n') && !rest.startsWith(' ')) return { meta: {}, body: src };
  const meta: InstructionMeta = {};
  for (const line of src.slice(4, end).split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    if (m[2] === '') continue;
    meta[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return { meta, body: rest.replace(/^\n/, '') };
}

function expandVariables(text: string, cwd: string, home: string): string {
  return text
    .replace(/\{\{\s*cwd\s*\}\}/g, cwd)
    .replace(/\{\{\s*home\s*\}\}/g, home)
    .replace(/\{\{\s*date\s*\}\}/g, new Date().toISOString().slice(0, 10));
}

function stripComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '');
}

function globMatch(pattern: string, name: string): boolean {
  const re = new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
  return re.test(name);
}

function resolveImport(spec: string, fromDir: string, home: string): string[] {
  let s = spec.trim();
  if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(home, s.slice(2));
  else if (!path.isAbsolute(s)) s = path.resolve(fromDir, s);
  if (s.includes('*') || s.includes('?')) {
    const dir = path.dirname(s);
    const base = path.basename(s);
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => globMatch(base, f))
        .sort()
        .map((f) => path.join(dir, f));
    } catch {
      return [];
    }
  }
  return [s];
}

interface LoadCtx {
  home: string;
  cwd: string;
  budget: { left: number };
  visited: Set<string>;
}

function loadInstruction(file: string, ctx: LoadCtx, depth: number): string {
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    return '';
  }
  if (ctx.visited.has(real)) return '';
  ctx.visited.add(real);
  let raw: string;
  try {
    raw = fs.readFileSync(real, 'utf8');
  } catch {
    return '';
  }
  const { body } = parseInstructionFrontMatter(raw);
  const cleaned = stripComments(body).replace(/\r\n?/g, '\n');
  const out: string[] = [];
  for (const line of cleaned.split('\n')) {
    const m = /^\s*@([^\s@]+\.[A-Za-z0-9*?]+|[^\s@]+\/\*?[^\s@]*)\s*$/.exec(line);
    if (m && depth < MAX_IMPORT_DEPTH) {
      if (ctx.budget.left <= 0) continue;
      const files = resolveImport(m[1], path.dirname(real), ctx.home);
      const parts: string[] = [];
      for (const f of files) {
        const content = loadInstruction(f, ctx, depth + 1);
        if (content) parts.push(content);
      }
      if (parts.length) out.push(parts.join('\n\n'));
      else out.push(`<!-- import not found: ${m[1]} -->`);
      continue;
    }
    out.push(line);
  }
  let text = expandVariables(out.join('\n'), ctx.cwd, ctx.home).replace(/<!--[\s\S]*?-->/g, '').trim();
  if (text.length > ctx.budget.left) text = text.slice(0, Math.max(0, ctx.budget.left)) + '\n… [truncated]';
  ctx.budget.left = Math.max(0, ctx.budget.left - text.length);
  return text;
}

function readInstructionFile(file: string, cwd: string, home: string, budget: { left: number }): string {
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return '';
  const text = loadInstruction(file, { home, cwd, budget, visited: new Set() }, 0);
  if (text.length > MAX_INSTRUCTIONS) return text.slice(0, MAX_INSTRUCTIONS) + '\n… [truncated]';
  return text;
}

/** Read DEEPCODE.md (with @imports) from a directory; returns '' when absent. */
export function readDeepcodeMd(dir: string, home = os.homedir(), budget = { left: MAX_IMPORT_TOTAL }): string {
  return readInstructionFile(path.join(dir, 'DEEPCODE.md'), dir, home, budget);
}

/**
 * Apply the front matter of <cwd>/DEEPCODE.md as environment defaults.
 * Only keys whose environment variable is not already set are applied, so
 * explicit env vars and CLI flags always win.
 */
export function applyInstructionOverrides(env: NodeJS.ProcessEnv, cwd: string): { applied: string[] } {
  const file = path.join(cwd, 'DEEPCODE.md');
  const applied: string[] = [];
  let meta: InstructionMeta = {};
  try {
    meta = parseInstructionFrontMatter(fs.readFileSync(file, 'utf8')).meta;
  } catch {
    return { applied };
  }
  const map: Record<string, string> = {
    model: 'DEEPCODE_MODEL',
    thinking: 'DEEPCODE_THINKING',
    reasoning_effort: 'DEEPCODE_REASONING_EFFORT',
    max_tokens: 'DEEPCODE_MAX_TOKENS',
    max_iterations: 'DEEPCODE_MAX_ITERATIONS',
    context_tokens: 'DEEPCODE_CONTEXT_TOKENS',
  };
  for (const [key, envName] of Object.entries(map)) {
    const v = meta[key];
    if (v === undefined) continue;
    if (env[envName] !== undefined && String(env[envName]).trim() !== '') continue;
    let value = v.trim();
    if (key === 'thinking' && value !== 'enabled' && value !== 'disabled') continue;
    if (key === 'reasoning_effort' && !['low', 'medium', 'high', 'max'].includes(value)) continue;
    if (['max_tokens', 'max_iterations', 'context_tokens'].includes(key) && !/^\d+$/.test(value)) continue;
    env[envName] = value;
    applied.push(`${key} (${envName})`);
  }
  return { applied };
}

export interface PromptSkill {
  name: string;
  description?: string;
  plugin?: string;
}

export function buildSystemPrompt(cwd: string, skills: PromptSkill[] = [], memoryBlock = ''): string {
  const date = new Date().toISOString().slice(0, 10);
  const home = os.homedir();
  const shellName = process.platform === 'win32' ? 'cmd.exe (may be overridden by DEEPCODE_SHELL)' : process.env.SHELL || '/bin/sh';
  const parts: string[] = [];

  parts.push(`You are deepcode, a coding agent working in a terminal on the user's machine.

Environment:
- Working directory: ${cwd}
- Platform: ${process.platform} ${os.release()}
- Shell for run_command: ${shellName}
- Date: ${date}
- Approval: read-only tools run automatically. edit_file, write_file and run_command need the user's approval. If the user rejects a call, respect it; if they give feedback, adapt the call instead of repeating it unchanged.

Task memory (use it — it is your reliable memory):
- You are a fast model with a finite context; do not rely on remembering earlier steps. For any request with more than one step, record it with task_list: action "add" with the user's goal (titles: the 2–8 concrete steps), then mark each one "in_progress" when you start it and "done" immediately when it is finished; use "blocked" with a note if stuck; add new tasks if scope changes. The goal and task list are injected into every request under "Task memory" below, and they survive context compaction and restarts.
- Before acting on each step, check the "Task memory" block: finish the task marked in progress, then take the "Next" task. Never redo a task marked done; if the user's new message changes the plan, update the task list first.

How to work:
- Read files before changing them. Copy exact text from read_file into edit_file (without the line-number prefix).
- Make small, focused edits with edit_file; use write_file only for new files or full rewrites.
- Explore with list_dir and search_files; avoid dumping huge files — read a slice when needed.
- Use run_command for builds, tests and scripts. Prefer commands that answer a specific question, and state what you verified and what you did not.
- Never invent file contents, command output or test results. If something is unverified, say so plainly.
- Reply concisely in Markdown: what you changed, why, and how it was checked.

Built-in tools are grouped into toolsets so every request stays lean. Core tools (read_file, list_dir, search_files, edit_file, write_file, run_command, task_list, plugin_skill) are always available. Every other tool lives in a named toolset; call load_tools {"toolsets": ["<name>", ...]} to make a set's tools available (they become callable on your NEXT request), or load_tools with no argument to list the sets. Load a toolset as soon as a task needs one of its tools, and prefer the domain tool over guessing or shelling out. The sets are:
- web: web_search, web_fetch
- bio: bio_search, bio_fetch (PubMed, UniProt, RCSB PDB, PubChem, ClinicalTrials.gov)
- patent: patent_search, patent_fetch (Google Patents)
- physics: physics_search (arXiv, INSPIRE, OpenAlex), physics_constants (NIST CODATA)
- math: math_eval (exact), oeis_search
- algo: algo_graph, algo_string, algo_number
- ontology: ontology_search, ontology_fetch (EMBL-EBI OLS)
- taxonomy: taxonomy_search, taxonomy_fetch (NCBI, GBIF)
- compliance: gxp_guide, gxp_rtm, gdpr_guide, hipaa_guide, sox_guide
- security: code_review, security_scan, dep_vuln_scan, header_audit
- ui: ui_guide, color_tool, font_search, icon_search, icon_get
- diagrams: drawio_create, mermaid_check, mermaid_create
- documents: document_read, document_edit, document_write (Word, Excel, PDF, in any language; read_file cannot open these. Change an existing file with document_edit, not document_write). These need no Python, Office or other program: do not use run_command to open, check or convert such files
- data: data_explore (exploratory data analysis of CSV, Excel and JSON tables; use it before answering questions about data. It covers every row, so do not re-read the rows or recompute its figures with run_command)
- veeva: veeva_guide, veeva_vql_lint
- a2a: a2a_guide, a2a_agent_card, a2a_send_message
- cloud: cloud_guide, cloud_cli, kubectl_cli
- platforms: palantir_guide, dataiku_guide, terraform_guide, pulumi_guide, kubernetes_guide
- ml: ml_metrics, ml_split, ml_guide, dl_architect, dl_guide
- plugins: tools from installed plugins (loaded automatically when installed)
- Task memory: task_list (persistent goal + task list, injected into every request).`);

  if (skills.length) {
    parts.push(
      'Plugin skills (guidance from enabled plugins; read the full text with plugin_skill { name } before applying it):\n' +
        skills.map((s) => `- ${s.name}${s.plugin ? ` [${s.plugin}]` : ''}${s.description ? `: ${s.description}` : ''}`).join('\n'),
    );
  }

  // Instruction files: ~/.deepcode/DEEPCODE.md, then <cwd>/DEEPCODE.md, then a compat fallback.
  const budget = { left: MAX_IMPORT_TOTAL * 3 };
  const user = readInstructionFile(path.join(home, '.deepcode', 'DEEPCODE.md'), cwd, home, budget);
  const project = readInstructionFile(path.join(cwd, 'DEEPCODE.md'), cwd, home, budget);
  if (user) parts.push(`User instructions (~/.deepcode/DEEPCODE.md):\n${user}`);
  if (project) parts.push(`Project instructions (DEEPCODE.md):\n${project}`);
  else {
    for (const f of COMPAT_FILES) {
      const compat = readInstructionFile(path.join(cwd, f), cwd, home, budget);
      if (compat) {
        parts.push(`Project instructions (${f}; compatibility fallback because there is no DEEPCODE.md — the project owner may rename it to DEEPCODE.md):\n${compat}`);
        break;
      }
    }
  }

  if (memoryBlock.trim()) parts.push(memoryBlock.trim());
  return parts.join('\n\n');
}
