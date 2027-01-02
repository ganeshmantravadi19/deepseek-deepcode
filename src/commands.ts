/** Helpers of the interactive session that need no screen: own slash commands, @file completion and the context estimate. */
import fs from 'node:fs';
import path from 'node:path';

export interface OwnCommand {
  name: string;
  description: string;
  text: string;
  /** From this project, not from the user's own folder. */
  project: boolean;
}

/** commands/<name>.md in the user's deepcode folder and in the project; the project's wins. */
export function ownCommands(home: string, cwd: string): OwnCommand[] {
  const found = new Map<string, OwnCommand>();
  for (const [dir, project] of [[path.join(home, 'commands'), false], [path.join(cwd, '.deepcode', 'commands'), true]] as const) {
    let files: string[];
    try {
      files = fs.readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const f of files) {
      const name = /^([a-z][a-z0-9_-]{0,40})\.md$/i.exec(f)?.[1].toLowerCase();
      if (!name) continue;
      try {
        const raw = fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n').slice(0, 24_000);
        const head = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
        const text = raw.slice(head?.[0].length ?? 0).trim();
        if (text) found.set(name, { name, project, text, description: (/^description:\s*(.+)$/m.exec(head?.[1] ?? '')?.[1] ?? text.split('\n')[0]).trim().slice(0, 80) });
      } catch {
        // unreadable: not offered
      }
    }
  }
  return [...found.values()];
}

/** $ARGUMENTS stands for what follows the command; without it, that is added at the end. */
export function fillCommand(text: string, args: string): string {
  return text.includes('$ARGUMENTS') ? text.split('$ARGUMENTS').join(args) : args ? `${text}\n\n${args}` : text;
}

const AT = /(^|\s)@([^\s@]*)$/;

/** The text with its last @word completed to files and folders of the project. */
export function completeFile(text: string, cwd: string): string[] {
  const m = AT.exec(text);
  if (!m || /(^|[\\/])\.\.([\\/]|$)|^[\\/~]|:/.test(m[2])) return [];
  const at = m[2].replace(/\\/g, '/');
  const dir = at.slice(0, at.lastIndexOf('/') + 1);
  const start = at.slice(dir.length).toLowerCase();
  try {
    return fs
      .readdirSync(path.join(cwd, dir), { withFileTypes: true })
      .filter((e) => e.name.toLowerCase().startsWith(start) && !/\s/.test(e.name) && e.name !== '.git' && e.name !== 'node_modules' && (start || !e.name.startsWith('.')))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 50)
      .map((e) => text.slice(0, text.length - m[2].length) + dir + e.name + (e.isDirectory() ? '/' : ''))
      .filter((c) => c !== text);
  } catch {
    return [];
  }
}

/** Files of the project named with @ in a request. */
export function namedFiles(text: string, cwd: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/(?:^|\s)@([^\s@]+)/g)) {
    const rel = m[1].replace(/[.,;:!?)]+$/, '');
    const abs = path.resolve(cwd, rel);
    if (rel && abs.startsWith(path.resolve(cwd) + path.sep) && fs.existsSync(abs)) out.add(rel);
  }
  return [...out];
}

/** "128k", "96000" -> tokens; null when it is no usable number. */
export function parseTokens(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)\s*([km])?$/i.exec(text.trim());
  const n = m ? Math.round(Number(m[1]) * (m[2]?.toLowerCase() === 'm' ? 1e6 : m[2] ? 1000 : 1)) : 0;
  return n >= 4000 && n <= 10_000_000 ? n : null;
}
