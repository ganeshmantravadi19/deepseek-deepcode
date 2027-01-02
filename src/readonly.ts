/**
 * Which shell commands may run without asking: those that only show something of this project. Everything here is a
 * list of what is allowed. Whatever is not recognised with certainty is asked for, so a mistake costs a question.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { childEnv, findProgram } from './proc.ts';
import { isSecretFile } from './secrets.ts';
import { resolveInside } from './tools/fs-tools.ts';

interface Word {
  text: string;
  quoted: boolean;
}

/** Splits into commands of words, joined by && or |; null when anything else has a meaning for the shell. */
function parse(command: string, windows: boolean): { words: Word[]; piped: boolean }[] | null {
  // Expansion works inside quotes too, so these are out everywhere.
  if (/[\r\n%!^`$'\0]/.test(command) || (windows ? /\\"/.test(command) : command.includes('\\'))) return null;
  const text = command.replace(windows ? /(^|\s)2>(nul|&1)(?=\s|$)/gi : /(^|\s)2>(\/dev\/null|&1)(?=\s|$)/g, ' ');
  const out = [{ words: [] as Word[], piped: false }];
  const token = /\s+|&&|\||((?:[^\s"&|<>(){};,=#]|"[^"]*")+)/y;
  while (token.lastIndex < text.length) {
    const m = token.exec(text);
    if (!m) return null;
    if (m[0] === '&&' || m[0] === '|') out.push({ words: [], piped: m[0] === '|' });
    else if (m[1]) out.at(-1)!.words.push({ text: m[1].replace(/"/g, ''), quoted: m[1].includes('"') });
  }
  return out.every((c) => c.words.length) ? out : null;
}

/** Flags that each program may get; null: any plain text, since the program only prints it. */
const WINDOWS: Record<string, RegExp | null> = {
  dir: /^\/(b|s|w|q|x|a(:?-?[dhsrail]{1,4})?|o(:?-?[nsedg]{1,4})?|t:?[caw]|-c)$/i,
  type: /^$/,
  tree: /^\/[fa]$/i,
  findstr: /^\/([inrvmblex]|c:.*)$/i,
  find: /^\/[cvin]$/i,
  where: /^$/,
  ver: /^$/,
  echo: null,
};
const POSIX: Record<string, RegExp | null> = {
  ls: /^(-[aAlhrtRS1dF]+|--color=never)$/,
  cat: /^-[nbs]+$/,
  head: /^-(n?\d*|c\d*)$/,
  tail: /^-(n?\d*|c\d*)$/,
  wc: /^-[lwcm]+$/,
  grep: /^-[invlcrEFowhHs]+$/,
  pwd: /^$/,
  echo: null,
};
const GIT_FLAGS = /^(--|-\d{1,4}|-n|-s|-sb|-b|-p|-w|-uno|-uall|--(oneline|stat|shortstat|numstat|name-only|name-status|short|branch|porcelain|decorate|graph|all|cached|staged|no-color|show-toplevel|show-current|abbrev-ref))$/;
const GIT_LISTS: Record<string, RegExp> = { branch: /^(-a|-r|-v|-vv|--show-current|--all)$/, tag: /^(-l|--list)$/, remote: /^-v$/ };

/** A repository's own settings can name programs that git starts even when it only reports. */
function plainRepository(dir: string, cwd: string): boolean {
  const git = findProgram('git', cwd);
  if (!git) return false;
  const run = (...args: string[]): string => execFileSync(git, ['-C', dir, ...args], { encoding: 'utf8', timeout: 4000, windowsHide: true, env: childEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    if (fs.existsSync(path.join(run('rev-parse', '--show-toplevel').trim(), '.gitmodules'))) return false;
    const parts = run('config', '--show-scope', '--name-only', '-z', '--list').split('\0');
    for (let i = 0; i + 1 < parts.length; i += 2) {
      if (parts[i] !== 'system' && parts[i] !== 'global' && /^(core\.(fsmonitor|sshcommand|pager|editor|hookspath|gitproxy|alternaterefscommand|worktree)|diff\.|filter\.|include|gpg\.|alias\.|pager\.|log\.showsignature|extensions\.partialclone|remote\..*\.(promisor|uploadpack|vcs))/i.test(parts[i + 1])) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function onlyLooks(command: string, cwd: string, platform: NodeJS.Platform = process.platform): boolean {
  const windows = platform === 'win32';
  const shell = process.env.DEEPCODE_SHELL?.trim() || (windows ? process.env.ComSpec || 'cmd.exe' : '/bin/sh');
  if (!(windows ? /^cmd(\.exe)?$/i : /^(ba|da|z)?sh$/).test((windows ? path.win32 : path.posix).basename(shell))) return false;
  const commands = parse(command.trim(), windows);
  if (!commands) return false;
  const piped = commands.some((c) => c.piped);
  let dir = cwd;

  /** The argument names something in the project, also through links. */
  const inside = (w: Word, list: boolean): boolean => {
    if (/^~|^-/.test(w.text) || (windows && /:/.test(w.text.replace(/^[a-z]:[\\/]/i, ''))) || (!list && /[*?[\]]/.test(w.text)) || (list && /[*?[]/.test(path.dirname(w.text)))) return false;
    try {
      const at = path.resolve(dir, /[*?[]/.test(w.text) ? path.dirname(w.text) : w.text || '.');
      resolveInside(cwd, at);
      return !isSecretFile(at);
    } catch {
      return false;
    }
  };
  /** Windows takes a program from the current folder before the real one. */
  const shadowed = (name: string): boolean => {
    try {
      return windows && fs.readdirSync(dir).some((f) => f.toLowerCase() === name || f.toLowerCase().startsWith(`${name}.`));
    } catch {
      return true;
    }
  };

  for (const { words } of commands) {
    if (words[0].quoted) return false;
    const name = windows ? words[0].text.toLowerCase() : words[0].text;
    const args = words.slice(1);
    if (name === 'cd') {
      const to = windows && /^\/d$/i.test(args[0]?.text ?? '') ? args.slice(1) : args;
      if (piped || to.length > 1 || (to.length ? !inside(to[0], false) : !windows)) return false;
      if (to.length) dir = path.resolve(dir, to[0].text);
      continue;
    }
    if (/^(git|node|npm|python|py)$/.test(name) && args.length === 1 && args[0].text === '--version') {
      if (shadowed(name)) return false;
      continue;
    }
    if (name === 'git') {
      const sub = args[0]?.text ?? '';
      const rest = args.slice(1);
      const ok = Object.hasOwn(GIT_LISTS, sub)
        ? rest.every((w) => GIT_LISTS[sub].test(w.text))
        : /^(status|log|diff|show|ls-files|rev-parse)$/.test(sub) && rest.every((w) => GIT_FLAGS.test(w.text) || inside(w, false));
      if (!ok || shadowed('git') || !plainRepository(dir, cwd)) return false;
      continue;
    }
    const known = windows ? WINDOWS : POSIX;
    if (!Object.hasOwn(known, name)) return false;
    const flags = known[name];
    if (!flags) continue;
    if (/^(tree|findstr|find|where)$/.test(name) && shadowed(name)) return false;
    const list = name === 'dir' || name === 'ls';
    if (!args.every((w) => (windows ? w.text.startsWith('/') : w.text.startsWith('-')) ? flags.test(w.text) : inside(w, list))) return false;
  }
  return true;
}
