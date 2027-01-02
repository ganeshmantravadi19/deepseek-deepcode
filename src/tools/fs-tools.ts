/**
 * File tools: read_file, list_dir, search_files, edit_file, write_file.
 * All paths are confined to the working directory.
 */
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';
import { isInside } from '../proc.ts';
import { summarizeDiff, type DiffSummary } from '../diff.ts';
import { isSecretFile } from '../secrets.ts';
import { ToolError, type ToolDef, type ToolPreview, type ToolResult, type ToolRuntime } from './types.ts';
import { decode1252 } from '../cp1252.ts';

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.cache', '__pycache__', '.venv', 'venv', '.idea',
  '.vscode', '.deepcode', 'target', '.tox', '.mypy_cache', '.pytest_cache',
]);

const MAX_PREVIEW_ROWS = 160;

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

export function resolveInside(cwd: string, input: string): string {
  if (typeof input !== 'string' || input.trim() === '') throw new ToolError('path must be a non-empty string.');
  const abs = path.resolve(cwd, input);
  if (!isInside(cwd, abs)) {
    throw new ToolError(`Path "${input}" is outside the working directory (${cwd}). deepcode only works on files inside it.`);
  }
  // A link inside the folder must not lead out of it. For a new file, its nearest existing folder counts.
  let probe = abs;
  while (probe !== path.resolve(cwd)) {
    try {
      fs.lstatSync(probe);
      break;
    } catch {
      probe = path.dirname(probe);
    }
  }
  let real: string;
  try {
    real = fs.realpathSync(probe);
  } catch {
    throw new ToolError(`Path "${input}" goes through a link whose target does not exist.`);
  }
  if (!isInside(fs.realpathSync(cwd), real)) {
    throw new ToolError(`Path "${input}" is a link to ${real}, outside the working directory (${cwd}). deepcode only works on files inside it.`);
  }
  return abs;
}

function relPath(cwd: string, abs: string): string {
  const rel = path.relative(cwd, abs);
  return (rel || '.').split(path.sep).join('/');
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

function isBinaryBuffer(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

type Encoding = 'UTF-8' | 'UTF-16' | 'Windows-1252';

/** A text file in the encoding it is written in; null for a binary file. */
function decodeFile(buf: Buffer): { text: string; encoding: Encoding } | null {
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder('utf-16le').decode(buf), encoding: 'UTF-16' };
  if (buf[0] === 0xfe && buf[1] === 0xff) return { text: new TextDecoder('utf-16be').decode(buf), encoding: 'UTF-16' };
  if (isBinaryBuffer(buf)) return null;
  try {
    return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf), encoding: 'UTF-8' };
  } catch {
    return { text: decode1252(buf), encoding: 'Windows-1252' };
  }
}

/** Atomically replace one workspace file after checking its current contents and canonical target. */
export function atomicWriteInside(cwd: string, input: string, content: string, expectedBefore: string | null): string {
  const abs = resolveInside(cwd, input);
  const root = fs.realpathSync(cwd);
  const targetFor = (): { target: string; mode: number; exists: boolean } => {
    try {
      const target = fs.realpathSync(abs);
      if (!isInside(root, target)) throw new ToolError(`Path "${input}" moved outside the working directory before it could be written.`);
      // Open once and check the same handle, so the bytes compared are the file we are about to replace.
      const fd = fs.openSync(target, 'r');
      let stat: fs.Stats, buf: Buffer;
      try {
        stat = fs.fstatSync(fd);
        if (!stat.isFile()) throw new ToolError(`Path "${input}" is not a regular file.`);
        buf = fs.readFileSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const decoded = decodeFile(buf);
      if (!decoded || decoded.text !== expectedBefore) throw new ToolError(`File "${input}" changed after it was read; nothing was written. Read it again and retry.`);
      return { target, mode: stat.mode & 0o777, exists: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (expectedBefore !== null) throw new ToolError(`File "${input}" disappeared after it was read; nothing was written.`);
      const parent = fs.realpathSync(path.dirname(abs));
      if (!isInside(root, parent)) throw new ToolError(`Path "${input}" moved outside the working directory before it could be written.`);
      const target = path.join(parent, path.basename(abs));
      if (fs.existsSync(target)) throw new ToolError(`File "${input}" appeared after approval; nothing was written. Read it again and retry.`);
      return { target, mode: 0o666, exists: false };
    }
  };

  const first = targetFor();
  const temp = path.join(path.dirname(first.target), `.deepcode-${process.pid}-${randomBytes(8).toString('hex')}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temp, 'wx', first.mode);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    const latest = targetFor();
    if (latest.target !== first.target || latest.exists !== first.exists) throw new ToolError(`Path "${input}" changed while it was being written; nothing was committed.`);
    fs.renameSync(temp, first.target);
    return first.target;
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

function normalizeLf(s: string): string {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function usesCrlf(s: string): boolean {
  const crlf = (s.match(/\r\n/g) ?? []).length;
  const lf = (s.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > 0 && crlf >= lf;
}

function textLines(s: string): string[] {
  if (s === '') return [];
  const lines = s.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp('^' + re + '$');
}

function matchGlob(glob: string, relPosix: string): boolean {
  const g = glob.replace(/\\/g, '/').replace(/^\.\//, '');
  const re = globToRegExp(g);
  if (g.includes('/')) return re.test(relPosix);
  return re.test(relPosix.split('/').pop() ?? relPosix);
}

interface WalkEntry {
  abs: string;
  rel: string;
  isDir: boolean;
  size: number;
}

function walkFiles(cwd: string, startAbs: string, onEntry: (e: WalkEntry) => boolean | void, skipped: Set<string> = new Set(), maxEntries = 20000, sizes = true): boolean {
  let seen = 0;
  const visit = (dirAbs: string): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return true;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (++seen > maxEntries) return false;
      const abs = path.join(dirAbs, ent.name);
      if (ent.isDirectory()) {
        if (IGNORED_DIRS.has(ent.name)) {
          skipped.add(ent.name);
          continue;
        }
        if (onEntry({ abs, rel: relPath(cwd, abs), isDir: true, size: 0 }) === false) return false;
        if (!visit(abs)) return false;
      } else if (ent.isFile()) {
        let size = 0;
        try {
          if (sizes) size = fs.statSync(abs).size;
        } catch {
          // ignore
        }
        if (onEntry({ abs, rel: relPath(cwd, abs), isDir: false, size }) === false) return false;
      }
    }
    return true;
  };
  visit(startAbs);
  return seen <= maxEntries;
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// read_file
// ---------------------------------------------------------------------------

interface ReadArgs {
  path: string;
  start_line?: number;
  end_line?: number;
  start_char?: number;
}

export const readFileTool: ToolDef<ReadArgs> = {
  name: 'read_file',
  description:
    'Read a text file inside the working directory. Returns the content with 1-based line numbers (numbers are for reference only; never copy them into edit_file strings). Use start_line / end_line to read a slice of a large file.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path, relative to the working directory.' },
      start_line: { type: 'integer', description: 'First line to return (1-based, inclusive).' },
      end_line: { type: 'integer', description: 'Last line to return (1-based, inclusive).' },
      start_char: { type: 'integer', description: 'Only for one very long line: continue it from this character.' },
    },
    required: ['path'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => {
    const range = a.start_line || a.end_line ? `:${a.start_line ?? 1}–${a.end_line ?? 'end'}` : '';
    return `${a.path}${range}`;
  },
  async execute(args, rt) {
    const abs = resolveInside(rt.cwd, args.path);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      throw new ToolError(`File not found: ${args.path}`);
    }
    if (stat.isDirectory()) throw new ToolError(`"${args.path}" is a directory. Use list_dir to list it.`);
    const buf = fs.readFileSync(abs);
    if (/\.(docx?|xlsx?|pdf)$/i.test(args.path)) throw new ToolError(`"${args.path}" is a Word, Excel or PDF file. Use document_read (toolset "documents"; load it with load_tools if needed).`);
    const decoded = decodeFile(buf);
    if (!decoded) throw new ToolError(`"${args.path}" looks like a binary file and cannot be shown as text.`);
    const text = decoded.text.replace(/^\uFEFF/, '');
    const lines = text === '' ? [] : text.split(/\r?\n/);
    if (lines.length > 1 && lines[lines.length - 1] === '' && /\r?\n$/.test(text)) lines.pop();
    const total = lines.length;
    if (total === 0) {
      return { content: `[${args.path} · empty file]`, display: `read_file ${args.path} · empty` };
    }
    let start = Math.floor(args.start_line ?? 1);
    let end = Math.floor(args.end_line ?? total);
    if (!Number.isFinite(start)) start = 1;
    if (!Number.isFinite(end)) end = total;
    start = Math.max(1, Math.min(start, total));
    end = Math.max(1, Math.min(end, total));
    if (end < start) throw new ToolError(`end_line (${end}) is before start_line (${start}).`);
    const MAX_LINES = 2000;
    let note = '';
    if (end - start + 1 > MAX_LINES) {
      end = start + MAX_LINES - 1;
      note = `\n… [truncated: reading at most ${MAX_LINES} lines per call; call again with start_line=${end + 1}]`;
    }
    const w = String(end).length;
    const encoding = decoded.encoding === 'UTF-8' ? '' : ` · not UTF-8, read as ${decoded.encoding}${decoded.encoding === 'Windows-1252' ? ', so some letters may be wrong' : ''}; edit_file cannot change it`;
    const out: string[] = [`[${args.path} · ${total} lines${encoding}${start > 1 || end < total ? ` · showing ${start}–${end}` : ''}]`];
    let chars = 0;
    const MAX_CHARS = 120_000;
    let cut = false;
    const from = Math.max(0, Math.floor(Number(args.start_char) || 0));
    for (let n = start; n <= end; n++) {
      const row = `${String(n).padStart(w)}│ ${n === start && from ? '… ' + lines[n - 1].slice(from) : lines[n - 1]}`;
      if (chars + row.length > MAX_CHARS) {
        if (n === start) {
          // One line longer than a whole answer, as in minified files.
          out.push(row.slice(0, MAX_CHARS), `… [line ${n} has ${lines[n - 1].length} characters; continue with start_line=${n}, start_char=${from + MAX_CHARS - w - 2 - (from ? 2 : 0)}]`);
          break;
        }
        end = n - 1;
        cut = true;
        break;
      }
      out.push(row);
      chars += row.length + 1;
    }
    if (cut) out.push(`… [truncated: output reached ${MAX_CHARS} characters; continue with start_line=${end + 1}]`);
    out.push('');
    return {
      content: out.join('\n') + (cut ? '' : note),
      display: `read_file ${args.path}${start > 1 || end < total ? `:${start}–${end}` : ''} · ${end - start + 1} lines`,
    };
  },
};

// ---------------------------------------------------------------------------
// list_dir
// ---------------------------------------------------------------------------

interface ListArgs {
  path?: string;
  depth?: number;
}

export const listDirTool: ToolDef<ListArgs> = {
  name: 'list_dir',
  description:
    'List a directory tree (directories first). Common noise folders such as node_modules, .git, dist and __pycache__ are skipped. depth defaults to 2 and is capped at 4.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Directory relative to the working directory (default: ".").' },
      depth: { type: 'integer', description: 'How many levels deep to list (1–4, default 2).' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.path ?? '.'}${a.depth ? ` (depth ${a.depth})` : ''}`,
  async execute(args, rt) {
    const abs = resolveInside(rt.cwd, args.path ?? '.');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(abs);
    } catch {
      throw new ToolError(`Directory not found: ${args.path ?? '.'}`);
    }
    if (!stat.isDirectory()) throw new ToolError(`"${args.path}" is a file. Use read_file to read it.`);
    const depth = Math.max(1, Math.min(4, Math.floor(args.depth ?? 2)));
    const out: string[] = [relPath(rt.cwd, abs) + '/'];
    let count = 0;
    let truncated = false;
    const MAX = 400;

    const visit = (dirAbs: string, level: number, prefix: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dirAbs, { withFileTypes: true });
      } catch (e) {
        out.push(`${prefix}└─ (unreadable: ${(e as Error).message})`);
        return;
      }
      const dirs = entries.filter((e) => e.isDirectory() && !IGNORED_DIRS.has(e.name)).sort((a, b) => a.name.localeCompare(b.name));
      const files = entries.filter((e) => e.isFile()).sort((a, b) => a.name.localeCompare(b.name));
      const items: Array<{ name: string; dir: boolean; size?: number }> = [
        ...dirs.map((d) => ({ name: d.name + '/', dir: true })),
        ...files.map((f) => {
          let size = 0;
          try {
            size = fs.statSync(path.join(dirAbs, f.name)).size;
          } catch {
            // ignore
          }
          return { name: f.name, size, dir: false };
        }),
      ];
      items.forEach((item, i) => {
        if (count >= MAX) {
          truncated = true;
          return;
        }
        count++;
        const branch = i === items.length - 1 ? '└─ ' : '├─ ';
        const label = item.dir ? item.name : `${item.name}  ${fmtSize(item.size ?? 0)}`;
        out.push(`${prefix}${branch}${label}`);
        if (item.dir && level < depth) {
          const nextPrefix = prefix + (i === items.length - 1 ? '   ' : '│  ');
          visit(path.join(dirAbs, item.name.slice(0, -1)), level + 1, nextPrefix);
        }
      });
    };
    visit(abs, 1, '');
    if (truncated) out.push(`… [truncated at ${MAX} entries]`);
    return {
      content: out.join('\n'),
      display: `list_dir ${relPath(rt.cwd, abs)} · ${count} entries`,
    };
  },
};

// ---------------------------------------------------------------------------
// search_files
// ---------------------------------------------------------------------------

const MAX_NAMES = 200_000;

interface SearchArgs {
  pattern: string;
  path?: string;
  glob?: string;
  max_results?: number;
  names?: boolean;
}

export const searchFilesTool: ToolDef<SearchArgs> = {
  name: 'search_files',
  description:
    'Search file contents with a regular expression inside the working directory. Optionally restrict to a subdirectory (path) and a filename glob such as "*.ts" or "src/**/*.tsx". Returns "path:line: text" matches. With "names": true it finds files and folders by their name instead; use that, not dir or find, to locate a file.',
  parameters: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'JavaScript regular expression to search for.' },
      path: { type: 'string', description: 'Directory or single file to search in (default: the working directory).' },
      glob: { type: 'string', description: 'Optional filename glob filter, e.g. "*.ts" or "src/**/*.ts".' },
      max_results: { type: 'integer', description: 'Maximum matches to return (default 60, max 200).' },
      names: { type: 'boolean', description: 'Match the names of files and folders, ignoring case, instead of file contents.' },
    },
    required: ['pattern'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.names ? 'names ' : ''}/${a.pattern}/${a.glob ? ` in ${a.glob}` : ''}${a.path ? ` under ${a.path}` : ''}`,
  async execute(args, rt) {
    if (typeof args.pattern !== 'string' || args.pattern === '') throw new ToolError('pattern must be a non-empty regular expression.');
    let re: RegExp;
    try {
      re = new RegExp(args.pattern, args.names ? 'i' : '');
    } catch (e) {
      throw new ToolError(`Invalid regular expression: ${(e as Error).message}`);
    }
    const startAbs = resolveInside(rt.cwd, args.path ?? '.');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(startAbs);
    } catch {
      throw new ToolError(`Path not found: ${args.path ?? '.'}`);
    }
    const single = stat.isFile();
    if (!single && !stat.isDirectory()) throw new ToolError(`"${args.path}" is not a file or folder.`);
    const maxResults = Math.max(1, Math.min(200, Math.floor(args.max_results ?? 60)));
    const MAX_BYTES = 2 * 1024 * 1024;
    const hits: string[] = [];
    let filesScanned = 0;
    let filesMatched = 0;
    let truncated = false;
    let large = 0;
    let binary = 0;
    let secret = 0;
    let slow = '';
    // Some expressions take forever on some lines, so matching runs with a time limit.
    let budget = 10_000;
    const box = vm.createContext({ re, lines: [] as string[], hits: [] as number[] }) as { re: RegExp; lines: string[]; hits: number[] };
    // Local variables: reading the sandbox's own ones for every line is many times slower.
    const matcher = new vm.Script('((re, lines, hits) => { for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) hits.push(i); })(re, lines, hits)');

    const visitFile = (e: WalkEntry): boolean => {
      if (e.isDir) return true;
      if (args.glob && !matchGlob(args.glob, e.rel)) return true;
      if (!single && isSecretFile(e.abs)) {
        secret++;
        return true;
      }
      if (e.size > MAX_BYTES && !single) {
        large++;
        return true;
      }
      let buf: Buffer;
      try {
        buf = fs.readFileSync(e.abs);
      } catch {
        return true;
      }
      const decoded = decodeFile(buf);
      if (!decoded) {
        binary++;
        return true;
      }
      filesScanned++;
      const lines = decoded.text.replace(/^\uFEFF/, '').split(/\r?\n/);
      let fileHit = false;
      box.lines = lines;
      box.hits = [];
      const began = performance.now();
      try {
        matcher.runInContext(box, { timeout: Math.max(1, Math.ceil(budget)) });
      } catch {
        slow = e.rel;
        return false;
      }
      budget -= performance.now() - began;
      for (const ln of box.hits) {
        fileHit = true;
        const trimmed = lines[ln].trim();
        const shown = trimmed.length > 240 ? trimmed.slice(0, 240) + '…' : trimmed;
        hits.push(`${e.rel}:${ln + 1}: ${shown}`);
        if (hits.length >= maxResults) {
          filesMatched++;
          truncated = true;
          return false;
        }
      }
      if (fileHit) filesMatched++;
      return true;
    };
    const skipped = new Set<string>();
    let complete = true;
    if (args.names) {
      const found: string[] = [];
      const collect = (e: WalkEntry): void => {
        if (!args.glob || matchGlob(args.glob, e.rel)) found.push(e.isDir ? `${e.rel}/` : e.rel);
      };
      if (single) collect({ abs: startAbs, rel: relPath(rt.cwd, startAbs), isDir: false, size: 0 });
      else complete = walkFiles(rt.cwd, startAbs, collect, skipped, MAX_NAMES, false);
      box.lines = found.map((f) => path.posix.basename(f));
      try {
        matcher.runInContext(box, { timeout: budget });
      } catch {
        throw new ToolError(`The expression /${args.pattern}/ took more than 10 seconds. Use a simpler one.`);
      }
      const names = box.hits.map((i) => found[i]);
      const notes = [skipped.size ? `folders ${[...skipped].sort().join(', ')}` : '', complete ? '' : `everything after the first ${MAX_NAMES} entries; search a subfolder`].filter(Boolean);
      return {
        content: (names.length ? names.slice(0, maxResults).join('\n') : `No file or folder name matches /${args.pattern}/.`) + (names.length > maxResults ? `\n… [${names.length - maxResults} more]` : '') + (notes.length ? `\n[Not searched: ${notes.join('; ')}]` : ''),
        display: `search_files names /${args.pattern}/ · ${names.length} found`,
      };
    }
    if (single) visitFile({ abs: startAbs, rel: relPath(rt.cwd, startAbs), isDir: false, size: stat.size });
    else complete = walkFiles(rt.cwd, startAbs, visitFile, skipped);
    if (slow) throw new ToolError(`The expression /${args.pattern}/ took more than 10 seconds (stopped in ${slow}). Use a simpler one, without nested repeats such as (a+)+.`);
    const left = [
      large ? `${large} file(s) over 2 MB (search one by giving it as "path")` : '',
      binary ? `${binary} binary file(s)` : '',
      secret ? `${secret} file(s) that may hold passwords or keys (giving one as "path" asks the user)` : '',
      skipped.size ? `folders ${[...skipped].sort().join(', ')}` : '',
      complete ? '' : 'everything after the first 20,000 entries; search a subfolder',
    ].filter(Boolean);
    const notSearched = left.length ? `\n[Not searched: ${left.join('; ')}]` : '';

    const summary = `${hits.length}${truncated ? '+' : ''} match${hits.length === 1 ? '' : 'es'} in ${filesMatched} file${filesMatched === 1 ? '' : 's'} (scanned ${filesScanned})`;
    const content =
      (hits.length === 0
        ? `No matches for /${args.pattern}/${args.glob ? ` in ${args.glob}` : ''}. ${summary}.`
        : hits.join('\n') + (truncated ? `\n… [stopped at ${maxResults} matches]` : '') + `\n\n[${summary}]`) + notSearched;
    return { content, display: `search_files /${args.pattern}/ · ${summary}` };
  },
};

// ---------------------------------------------------------------------------
// edit_file
// ---------------------------------------------------------------------------

interface EditArgs {
  path: string;
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

function computeEdit(cwd: string, args: EditArgs): { abs: string; beforeRaw: string; beforeLf: string; afterLf: string; finalContent: string; count: number; crlf: boolean } {
  const abs = resolveInside(cwd, args.path);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(abs);
  } catch {
    throw new ToolError(`File not found: ${args.path}. Use write_file to create a new file.`);
  }
  if (stat.isDirectory()) throw new ToolError(`"${args.path}" is a directory, not a file.`);
  if (typeof args.old_string !== 'string' || typeof args.new_string !== 'string') {
    throw new ToolError('old_string and new_string must both be strings.');
  }
  const decoded = decodeFile(fs.readFileSync(abs));
  if (!decoded) throw new ToolError(`"${args.path}" is a binary file; edit_file would damage it.`);
  if (decoded.encoding !== 'UTF-8') throw new ToolError(`"${args.path}" is not UTF-8 text (it looks like ${decoded.encoding}); edit_file would damage its other characters. Ask the user whether to convert it to UTF-8 first.`);
  const beforeRaw = decoded.text;
  const crlf = usesCrlf(beforeRaw);
  const beforeLf = normalizeLf(beforeRaw);
  const oldLf = normalizeLf(args.old_string);
  const newLf = normalizeLf(args.new_string);
  if (oldLf.trim() === '') {
    throw new ToolError('old_string must not be empty (or only whitespace). Read the file and copy the exact text to replace, or use write_file.');
  }
  const count = countOccurrences(beforeLf, oldLf);
  if (count === 0) {
    throw new ToolError(
      `old_string was not found in ${args.path}. Re-read the file and copy the exact text; indentation, quoting and line breaks must match.`,
    );
  }
  if (count > 1 && !args.replace_all) {
    throw new ToolError(
      `old_string occurs ${count} times in ${args.path}. Include more surrounding lines so it matches exactly once, or set replace_all: true.`,
    );
  }
  const afterLf = args.replace_all ? beforeLf.split(oldLf).join(newLf) : beforeLf.replace(oldLf, () => newLf);
  if (afterLf === beforeLf) throw new ToolError('No change: new_string is identical to old_string.');
  // Replace in the original text, so line endings elsewhere stay as they are, also in files that mix them.
  const starts: number[] = [];
  for (let at = beforeLf.indexOf(oldLf); at !== -1 && (args.replace_all || !starts.length); at = beforeLf.indexOf(oldLf, at + oldLf.length)) starts.push(at);
  let finalContent = '';
  let raw = 0; // position in beforeRaw
  let lf = 0; // the same position in beforeLf
  const advance = (to: number): void => {
    while (lf < to) {
      raw += beforeRaw[raw] === '\r' && beforeRaw[raw + 1] === '\n' ? 2 : 1;
      lf++;
    }
  };
  let kept = 0;
  for (const at of starts) {
    advance(at);
    finalContent += beforeRaw.slice(kept, raw);
    const from = raw;
    advance(at + oldLf.length);
    kept = raw;
    const old = beforeRaw.slice(from, raw);
    const eol = /\r\n|\n|\r/.exec(old)?.[0] ?? (crlf ? '\r\n' : '\n');
    finalContent += eol === '\n' ? newLf : newLf.replace(/\n/g, eol);
  }
  finalContent += beforeRaw.slice(kept);
  return { abs, beforeRaw, beforeLf, afterLf, finalContent, count, crlf };
}

export const editFileTool: ToolDef<EditArgs> = {
  name: 'edit_file',
  description:
    'Replace an exact string in an existing file. old_string must match the file exactly (including whitespace) and must be unique unless replace_all is true. Read the file first. The user sees a coloured diff and must approve the change.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the working directory.' },
      old_string: { type: 'string', description: 'Exact text to replace (copy from read_file, without the line-number prefix).' },
      new_string: { type: 'string', description: 'Replacement text.' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a unique match.' },
    },
    required: ['path', 'old_string', 'new_string'],
  },
  kind: 'write',
  confirm: true,
  summarize: (a) => `${a.path}${a.replace_all ? ' (replace all)' : ''}`,
  async preview(args, rt) {
    const c = computeEdit(rt.cwd, args);
    const summary = summarizeDiff(c.beforeLf, c.afterLf, 3);
    const fullRows = summary.rows.length;
    const preview: ToolPreview = {
      kind: 'diff',
      title: `edit_file · ${args.path}`,
      path: args.path,
      summary,
      truncated: 0,
    };
    if (fullRows > MAX_PREVIEW_ROWS) {
      preview.summary = { ...summary, rows: summary.rows.slice(0, MAX_PREVIEW_ROWS) };
      preview.truncated = fullRows - MAX_PREVIEW_ROWS;
    }
    return preview;
  },
  async execute(args, rt) {
    const c = computeEdit(rt.cwd, args);
    const abs = atomicWriteInside(rt.cwd, args.path, c.finalContent, c.beforeRaw);
    const stats = summarizeDiff(c.beforeLf, c.afterLf, 3);
    rt.onFileEdited?.(abs, c.beforeRaw, c.finalContent);
    const msg = `Edited ${args.path}: +${stats.add} -${stats.del} line${stats.add + stats.del === 1 ? '' : 's'} (${c.count} match${c.count === 1 ? '' : 'es'} replaced).`;
    return { content: msg, display: `edited ${args.path} · +${stats.add} −${stats.del}`, ok: true };
  },
};

// ---------------------------------------------------------------------------
// write_file
// ---------------------------------------------------------------------------

interface WriteArgs {
  path: string;
  content: string;
}

function computeWrite(cwd: string, args: WriteArgs): { abs: string; beforeRaw: string | null; beforeLf: string; content: string; isNew: boolean; converted: string } {
  const abs = resolveInside(cwd, args.path);
  if (typeof args.content !== 'string') throw new ToolError('content must be a string.');
  let beforeRaw: string | null = null;
  let isNew = true;
  let converted = '';
  try {
    const st = fs.statSync(abs);
    if (st.isDirectory()) throw new ToolError(`"${args.path}" is a directory, not a file.`);
    const decoded = decodeFile(fs.readFileSync(abs));
    if (!decoded) throw new ToolError(`"${args.path}" is a binary file; write_file does not replace those. Choose another name.`);
    beforeRaw = decoded.text;
    isNew = false;
    if (decoded.encoding !== 'UTF-8') converted = decoded.encoding;
  } catch (e) {
    if (e instanceof ToolError) throw e;
    // new file
  }
  if (beforeRaw !== null) {
    const crlf = usesCrlf(beforeRaw);
    const text = crlf ? args.content.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n') : args.content;
    const content = beforeRaw.startsWith('\uFEFF') && !converted && !text.startsWith('\uFEFF') ? '\uFEFF' + text : text;
    return { abs, beforeRaw, beforeLf: normalizeLf(beforeRaw), content, isNew, converted };
  }
  return { abs, beforeRaw: null, beforeLf: '', content: args.content, isNew, converted };
}

export const writeFileTool: ToolDef<WriteArgs> = {
  name: 'write_file',
  description:
    'Create a new file, or replace the whole content of an existing file. Parent directories are created. The user sees a coloured diff and must approve the write. For small changes to existing files prefer edit_file.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to the working directory.' },
      content: { type: 'string', description: 'The complete new file content.' },
    },
    required: ['path', 'content'],
  },
  kind: 'write',
  confirm: true,
  summarize: (a) => a.path ?? '',
  async preview(args, rt) {
    const c = computeWrite(rt.cwd, args);
    if (c.beforeRaw !== null && c.beforeRaw === c.content && !c.converted) {
      return { kind: 'note', title: `write_file · ${args.path}`, noop: `${args.path} already has exactly this content; nothing to write.` };
    }
    const afterLf = normalizeLf(c.content);
    const summary = summarizeDiff(c.beforeLf, afterLf, 3);
    const preview: ToolPreview = {
      kind: 'diff',
      title: `write_file · ${args.path}${c.converted ? ` · changes the encoding from ${c.converted} to UTF-8` : ''}`,
      path: args.path,
      summary,
      truncated: 0,
      isNewFile: c.isNew,
    };
    if (summary.rows.length > MAX_PREVIEW_ROWS) {
      preview.summary = { ...summary, rows: summary.rows.slice(0, MAX_PREVIEW_ROWS) };
      preview.truncated = summary.rows.length - MAX_PREVIEW_ROWS;
    }
    return preview;
  },
  async execute(args, rt) {
    const c = computeWrite(rt.cwd, args);
    if (c.beforeRaw !== null && c.beforeRaw === c.content && !c.converted) {
      return { content: `${args.path} already has exactly this content; nothing written.`, display: `write_file ${args.path} · unchanged` };
    }
    fs.mkdirSync(path.dirname(c.abs), { recursive: true });
    const abs = atomicWriteInside(rt.cwd, args.path, c.content, c.beforeRaw);
    rt.onFileEdited?.(abs, c.beforeRaw, c.content);
    const stats = summarizeDiff(c.beforeLf, normalizeLf(c.content), 3);
    const label = c.isNew ? 'Created' : 'Wrote';
    const msg = `${label} ${args.path}: ${stats.add} line${stats.add === 1 ? '' : 's'} added, ${stats.del} removed.${c.converted ? ` The file was ${c.converted} and is now UTF-8.` : ''}`;
    return { content: msg, display: `${label.toLowerCase()} ${args.path} · +${stats.add} −${stats.del}`, ok: true };
  },
};

export type { DiffSummary, ToolResult, ToolRuntime };
