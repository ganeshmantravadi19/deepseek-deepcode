/**
 * Plugin system: external tools and skills loaded like plugins.
 *
 * A plugin is a file in ~/.deepcode/plugins/ (user scope) or
 * <cwd>/.deepcode/plugins/ (project scope, overrides user scope):
 *
 *   name.plugin.mjs / .js / .ts — ES module, default export:
 *     { name: "myplugin", description?: "...",
 *       tools: [{ name, description, parameters, execute(args, runtime), confirm?, kind?, preview?, summarize? }],
 *       skills?: [{ name, description?, body }] }
 *
 *   name.plugin.json — declarative command tool:
 *     { "name": "echo", "tools": [{ "name": "echo_text", "description": "...",
 *       "parameters": {...}, "command": ["node", "scripts/echo.mjs", "{{text}}"] }] }
 *     ({{arg}} placeholders substitute arguments into argv; no shell is used)
 *
 * Plugin tools default to confirm: true (the user approves every call) unless
 * the plugin sets confirm: false. Skills are guidance documents surfaced by
 * name/description in the system prompt and read on demand via plugin_skill.
 *
 * Plugins listed in <cwd>/.deepcode/plugins.json under "disabled" are never
 * imported, so their code does not run and their tools and skills are dropped
 * (not sent to the model, not counted in the prompt).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  listSkills,
  registerSkill,
  registerTools,
  unregisterOwner,
  unregisterSkills,
  type ToolSkill,
} from './tools/registry.ts';
import { ToolError, type ToolDef, type ToolPreview, type ToolRuntime } from './tools/types.ts';

export interface LoadedPlugin {
  name: string;
  description?: string;
  file: string;
  scope: 'user' | 'project' | 'bundled';
  enabled: boolean;
  tools: ToolDef[];
  skills: ToolSkill[];
}

export interface PluginLoadResult {
  plugins: LoadedPlugin[];
  errors: Array<{ file: string; message: string }>;
}

export interface PluginScopeOptions {
  cwd: string;
  home?: string;
  toolRoot?: string;
}

const NAME_RE = /^[a-z][a-z0-9_-]{1,40}$/;
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,48}$/;

export function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function homeDir(opts: { home?: string }): string {
  return opts.home ?? os.homedir();
}

export function pluginDirs(cwd: string, home = os.homedir()): Array<{ dir: string; scope: 'user' | 'project' }> {
  return [
    { dir: path.join(home, '.deepcode', 'plugins'), scope: 'user' },
    { dir: path.join(cwd, '.deepcode', 'plugins'), scope: 'project' },
  ];
}

export function stateFile(cwd: string): string {
  return path.join(cwd, '.deepcode', 'plugins.json');
}

export function readDisabled(cwd: string): string[] {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(cwd), 'utf8')) as { disabled?: unknown };
    return Array.isArray(raw.disabled) ? raw.disabled.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function writeDisabled(cwd: string, disabled: string[]): void {
  const dir = path.join(cwd, '.deepcode');
  fs.mkdirSync(dir, { recursive: true });
  const clean = [...new Set(disabled)].filter(Boolean).sort();
  fs.writeFileSync(stateFile(cwd), JSON.stringify({ disabled: clean }, null, 2) + '\n', 'utf8');
}

function isPluginFile(name: string): boolean {
  return /\.plugin\.(mjs|js|ts|json)$/i.test(name);
}

function baseName(file: string): string {
  return path.basename(file).replace(/\.plugin\.(mjs|js|ts|json)$/i, '');
}

export function normalizeTool(raw: unknown, pluginName: string, allowConfirmDefault = true): ToolDef {
  if (!raw || typeof raw !== 'object') throw new Error('tool entry is not an object');
  const t = raw as Partial<ToolDef> & Record<string, unknown>;
  if (typeof t.name !== 'string' || !TOOL_NAME_RE.test(t.name)) throw new Error(`invalid tool name "${String(t.name)}" (lowercase letters, digits, _; 2–49 chars)`);
  if (typeof t.description !== 'string' || t.description.trim().length < 10) throw new Error(`tool "${t.name}" needs a description (at least 10 characters)`);
  if (!t.parameters || typeof t.parameters !== 'object' || Array.isArray(t.parameters)) throw new Error(`tool "${t.name}" needs a JSON-schema parameters object`);
  if (typeof t.execute !== 'function') throw new Error(`tool "${t.name}" needs an execute(args, runtime) function`);
  if ('config' in t || 'kind' in t) {
    // plugin tools are not FS tools; ignore unsupported fields
  }
  const confirm = t.confirm === false ? false : allowConfirmDefault;
  const def: ToolDef = {
    name: t.name,
    description: t.description.trim(),
    parameters: t.parameters as Record<string, unknown>,
    kind: (t.kind as ToolDef['kind']) ?? (confirm ? 'exec' : 'read'),
    confirm,
    summarize: typeof t.summarize === 'function' ? (t.summarize as ToolDef['summarize']) : () => t.name as string,
    execute: t.execute.bind(t) as ToolDef['execute'],
  };
  if (typeof t.preview === 'function') def.preview = (t.preview as ToolDef['preview'])!.bind(t);
  void pluginName;
  return def;
}

function validateSkills(raw: unknown, pluginName: string): ToolSkill[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('skills must be an array of { name, description?, body }');
  const out: ToolSkill[] = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object') throw new Error('skill entry is not an object');
    const o = s as Record<string, unknown>;
    if (typeof o.name !== 'string' || !/^[a-z0-9][a-z0-9_-]{1,48}$/i.test(o.name)) throw new Error(`invalid skill name "${String(o.name)}"`);
    if (typeof o.body !== 'string' || o.body.trim().length < 20) throw new Error(`skill "${o.name}" needs a body (at least 20 characters)`);
    out.push({ name: o.name, description: typeof o.description === 'string' ? o.description : undefined, body: o.body, plugin: pluginName });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Declarative JSON command plugins
// ---------------------------------------------------------------------------

interface JsonToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  command: string[];
  confirm?: boolean;
  timeout_ms?: number;
}

function substitute(token: string, args: Record<string, unknown>): string {
  return token.replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (_m, key: string) => {
    if (!(key in args) || args[key] === undefined || args[key] === null) throw new ToolError(`missing required plugin argument "${key}"`);
    const v = args[key];
    return typeof v === 'string' ? v : JSON.stringify(v);
  });
}

function commandTool(pluginName: string, spec: JsonToolSpec): ToolDef {
  if (!spec || typeof spec !== 'object') throw new Error('command tool entry is not an object');
  if (!Array.isArray(spec.command) || spec.command.length === 0 || spec.command.some((x) => typeof x !== 'string')) {
    throw new Error(`tool "${spec.name}": command must be a non-empty array of strings`);
  }
  const base: ToolDef = {
    name: spec.name,
    description: spec.description,
    parameters: spec.parameters,
    kind: 'exec',
    confirm: spec.confirm === false ? false : true,
    summarize: (args: Record<string, unknown>) => [pluginName, ...spec.command.slice(0, 3)].join(' ') + (args && Object.keys(args).length ? ` ${JSON.stringify(args).slice(0, 60)}` : ''),
    preview: async (args: Record<string, unknown>): Promise<ToolPreview> => {
      const argv = spec.command.map((tok) => substitute(tok, args ?? {}));
      return { kind: 'note', title: `${pluginName} · ${spec.name}`, body: `Run plugin command:\n${argv.join(' ')}` };
    },
    execute: async (args: Record<string, unknown>, rt: ToolRuntime) => {
      const argv = spec.command.map((tok) => substitute(tok, args ?? {}));
      const [bin, ...rest] = argv;
      const timeout = Math.max(1000, Math.min(600_000, Number(spec.timeout_ms) || 60_000));
      return await new Promise((resolve) => {
        execFile(bin, rest, { cwd: rt.cwd, env: process.env, timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true, signal: rt.signal }, (err, stdout, stderr) => {
          const out = String(stdout ?? '');
          const errOut = String(stderr ?? '');
          if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
            resolve({ content: `Error: command "${bin}" was not found on PATH.`, display: `${pluginName} · ${spec.name} · command not found`, ok: false });
            return;
          }
          const code = err && typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : err ? 1 : 0;
          const body = [out, errOut].filter((s) => s.trim()).join(out.trim() && errOut.trim() ? '\n--- stderr ---\n' : '').replace(/\s+$/, '');
          resolve({
            content: `[exit ${code}]\n${body || '(no output)'}`,
            display: `${pluginName} · ${spec.name} · exit ${code}`,
            ok: code === 0,
          });
        });
      });
    },
  };
  return normalizeTool(base, pluginName, true);
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

async function importPlugin(file: string): Promise<{ name: string; description?: string; tools: ToolDef[]; skills: ToolSkill[] }> {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.json') {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    } catch (e) {
      throw new Error(`invalid JSON: ${(e as Error).message}`);
    }
    const name = String(json.name ?? baseName(file));
    if (!NAME_RE.test(name)) throw new Error(`invalid plugin name "${name}"`);
    const rawTools = Array.isArray(json.tools) ? json.tools : [];
    const tools = rawTools.map((t) => commandTool(name, t as JsonToolSpec));
    for (const t of tools) {
      if (!TOOL_NAME_RE.test(t.name)) throw new Error(`invalid tool name "${t.name}"`);
      if (t.description.trim().length < 10) throw new Error(`tool "${t.name}" needs a description`);
    }
    const skills = validateSkills(json.skills, name);
    return { name, description: typeof json.description === 'string' ? json.description : undefined, tools, skills };
  }
  const mod = (await import(`${pathToFileURL(file).href}?mtime=${fs.statSync(file).mtimeMs}`)) as { default?: unknown };
  const def = (mod.default ?? mod) as Record<string, unknown>;
  if (!def || typeof def !== 'object') throw new Error('plugin module must default-export { name, tools, skills? }');
  const name = String(def.name ?? baseName(file));
  if (!NAME_RE.test(name)) throw new Error(`invalid plugin name "${name}"`);
  const rawTools = Array.isArray(def.tools) ? def.tools : [];
  const tools = rawTools.map((t) => normalizeTool(t, name, true));
  const skills = validateSkills(def.skills, name);
  return { name, description: typeof def.description === 'string' ? def.description : undefined, tools, skills };
}

/**
 * Discover and (when apply is true) register plugins from the user and
 * project plugin directories. Disabled plugins are skipped without importing.
 */
export async function loadPlugins(cwd: string, opts: { apply?: boolean; home?: string; toolRoot?: string } = {}): Promise<PluginLoadResult> {
  const apply = opts.apply !== false;
  const home = homeDir(opts);
  const disabled = new Set(readDisabled(cwd));
  const plugins: LoadedPlugin[] = [];
  const errors: Array<{ file: string; message: string }> = [];
  const byName = new Map<string, LoadedPlugin>();

  for (const { dir, scope } of pluginDirs(cwd, home)) {
    if (!fs.existsSync(dir)) continue;
    let files: string[];
    try {
      files = fs.readdirSync(dir).filter(isPluginFile).sort();
    } catch (e) {
      errors.push({ file: dir, message: `cannot read plugin directory: ${(e as Error).message}` });
      continue;
    }
    for (const fname of files) {
      const file = path.join(dir, fname);
      const candidate = baseName(fname);
      const prev = byName.get(candidate);
      // Disabled by file base name: do not import (code never runs).
      if (disabled.has(candidate) && !(scope === 'project' && prev && prev.enabled && prev.scope === 'user')) {
        const rec: LoadedPlugin = { name: candidate, file, scope, enabled: false, tools: [], skills: [] };
        if (prev && prev.scope === 'user') {
          if (apply) {
            unregisterOwner(prev.name);
            unregisterSkills(prev.name);
          }
          byName.set(candidate, rec);
          plugins[plugins.indexOf(prev)] = rec;
        } else {
          byName.set(candidate, rec);
          plugins.push(rec);
        }
        continue;
      }
      try {
        if (prev && apply) {
          // Project-scope plugin overrides a user-scope plugin with the same name.
          unregisterOwner(prev.name);
          unregisterSkills(prev.name);
        }
        const loaded = await importPlugin(file);
        if (disabled.has(loaded.name)) {
          const rec: LoadedPlugin = { name: loaded.name, description: loaded.description, file, scope, enabled: false, tools: [], skills: [] };
          if (prev) plugins[plugins.indexOf(prev)] = rec;
          else plugins.push(rec);
          byName.set(loaded.name, rec);
          continue;
        }
        const rec: LoadedPlugin = { name: loaded.name, description: loaded.description, file, scope, enabled: true, tools: loaded.tools, skills: loaded.skills };
        if (apply) {
          registerTools(loaded.name, loaded.tools);
          unregisterSkills(loaded.name);
          for (const s of loaded.skills) registerSkill(s);
        }
        if (prev) plugins[plugins.indexOf(prev)] = rec;
        else plugins.push(rec);
        byName.set(loaded.name, rec);
      } catch (e) {
        const msg = (e as Error).message ?? String(e);
        errors.push({ file, message: msg });
        const rec: LoadedPlugin = { name: candidate, file, scope, enabled: false, tools: [], skills: [] };
        if (prev) plugins[plugins.indexOf(prev)] = rec;
        else plugins.push(rec);
        byName.set(candidate, rec);
      }
    }
  }
  return { plugins, errors };
}

/** Enable or disable a loaded plugin at runtime (removes/adds its tools and skills immediately). */
export function setPluginEnabled(plugin: LoadedPlugin, enabled: boolean, apply = true): string[] {
  if (enabled === plugin.enabled) return [];
  if (enabled) {
    const added = apply ? registerTools(plugin.name, plugin.tools) : plugin.tools.map((t) => t.name);
    if (apply) {
      unregisterSkills(plugin.name);
      for (const s of plugin.skills) registerSkill(s);
    }
    plugin.enabled = true;
    return added;
  }
  const removed = apply ? unregisterOwner(plugin.name) : plugin.tools.map((t) => t.name);
  if (apply) unregisterSkills(plugin.name);
  plugin.enabled = false;
  return removed;
}

// ---------------------------------------------------------------------------
// Install / remove (CLI: deepcode plugins ...)
// ---------------------------------------------------------------------------

export function bundledPluginDir(toolRoot = packageRoot()): string {
  return path.join(toolRoot, 'plugins');
}

export function installPlugin(target: string, opts: PluginScopeOptions & { project?: boolean }): { file: string; name: string } {
  const home = homeDir(opts);
  const bundled = bundledPluginDir(opts.toolRoot);
  let source: string | null = null;
  let name = target;
  if (fs.existsSync(target) && fs.statSync(target).isFile()) {
    source = path.resolve(target);
    name = baseName(source);
  } else {
    const wanted = target.replace(/\.plugin\.(mjs|js|ts|json)$/i, '');
    if (fs.existsSync(bundled)) {
      const hit = fs.readdirSync(bundled).find((f) => isPluginFile(f) && baseName(f) === wanted);
      if (hit) {
        source = path.join(bundled, hit);
        name = wanted;
      }
    }
  }
  if (!source) {
    const avail = fs.existsSync(bundled) ? fs.readdirSync(bundled).filter(isPluginFile).map((f) => baseName(f)) : [];
    throw new Error(`plugin "${target}" not found. Give a path to a .plugin.{mjs,js,ts,json} file${avail.length ? `, or a bundled plugin name: ${avail.join(', ')}` : ''}.`);
  }
  if (!isPluginFile(path.basename(source))) throw new Error('plugin file name must end in .plugin.mjs, .plugin.js, .plugin.ts or .plugin.json');
  const destDir = opts.project ? path.join(opts.cwd, '.deepcode', 'plugins') : path.join(home, '.deepcode', 'plugins');
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, path.basename(source));
  if (path.resolve(dest) !== path.resolve(source)) fs.copyFileSync(source, dest);
  return { file: dest, name };
}

export function removePlugin(name: string, opts: PluginScopeOptions & { project?: boolean }): string[] {
  const home = homeDir(opts);
  const dirs: Array<{ dir: string; scope: 'user' | 'project' }> = opts.project ? [{ dir: path.join(opts.cwd, '.deepcode', 'plugins'), scope: 'project' }] : pluginDirs(opts.cwd, home).reverse();
  const removed: string[] = [];
  for (const { dir } of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!isPluginFile(f) || baseName(f) !== name) continue;
      const file = path.join(dir, f);
      let matches = true;
      if (f.endsWith('.json')) {
        try {
          const j = JSON.parse(fs.readFileSync(file, 'utf8')) as { name?: string };
          matches = (j.name ?? baseName(f)) === name;
        } catch {
          matches = true;
        }
      }
      if (matches) {
        fs.unlinkSync(file);
        removed.push(file);
      }
    }
  }
  if (removed.length) {
    const disabled = readDisabled(opts.cwd).filter((n) => n !== name);
    if (fs.existsSync(path.join(opts.cwd, '.deepcode')) || disabled.length) writeDisabled(opts.cwd, disabled);
  }
  return removed;
}

export function describePlugin(p: LoadedPlugin): string {
  const tools = p.tools.map((t) => t.name).join(', ') || '—';
  const skills = p.skills.map((s) => s.name).join(', ');
  return `${p.enabled ? 'enabled ' : 'disabled'} · ${p.name}${p.description ? ` — ${p.description}` : ''}\n    tools: ${tools}${skills ? `\n    skills: ${skills}` : ''}\n    file: ${p.file}`;
}

export { listSkills };
