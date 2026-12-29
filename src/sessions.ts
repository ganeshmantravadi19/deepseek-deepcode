/**
 * Saved conversations, for --continue, --resume and /resume. One file each in ~/.deepcode/sessions/<folder>/:
 * the first line says what it is, the second holds the conversation. Written after every step, so that a closed window
 * costs nothing.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Job } from './jobs.ts';
import type { ChatMessage } from './llm.ts';
import { withoutKeys } from './tasks.ts';
import type { Usage } from './usage.ts';

const KEEP = 50;
const ID = /^[\w-]{1,64}$/;

/** What an agent needs to go on with a conversation. */
export interface Conversation {
  messages: ChatMessage[];
  usage: Usage;
  handoverUsage: Usage;
  turns: number;
  compacted: number;
  promptTokens: number;
  toolsets: string[];
  jobs: Job[];
}

export interface SessionInfo {
  version: 1;
  id: string;
  cwd: string;
  model: string;
  title: string;
  turns: number;
  createdAt: string;
  updatedAt: string;
}

const same = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

function firstLine(file: string): SessionInfo | null {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
      const info = JSON.parse(text.slice(0, text.indexOf('\n'))) as SessionInfo;
      return info?.version === 1 && typeof info.id === 'string' && typeof info.cwd === 'string' && typeof info.title === 'string' && Number.isFinite(Date.parse(info.updatedAt)) ? info : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** A tool call without a result, because deepcode was closed in between, would make the service refuse the conversation. */
export function repaired(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m.role === 'tool') continue; // taken along with its call below
    out.push(m);
    if (!m.tool_calls?.length) continue;
    const results = new Map<string | undefined, ChatMessage>();
    for (let k = i + 1; messages[k]?.role === 'tool'; k++) results.set(messages[k].tool_call_id, messages[k]);
    for (const c of m.tool_calls) {
      out.push(results.get(c.id) ?? { role: 'tool', tool_call_id: c.id, content: 'deepcode was closed at this point, so it is not known whether this ran. Check before you do it again.' });
    }
  }
  return out;
}

export class Sessions {
  readonly dir: string;
  private readonly root: string;
  private readonly cwd: string;
  /** The conversation being saved, and the version of its file that is ours. */
  current: SessionInfo | null = null;
  private stamp = '';
  warning = '';

  constructor(home: string, cwd: string) {
    this.root = path.join(home, 'sessions');
    this.cwd = path.resolve(cwd);
    this.dir = path.join(this.root, createHash('sha256').update(same(cwd)).digest('hex').slice(0, 16));
  }

  private file(id: string, dir = this.dir): string {
    return path.join(dir, `${id}.json`);
  }

  private stampOf(file: string): string {
    try {
      const s = fs.statSync(file, { bigint: true });
      return `${s.mtimeNs}:${s.size}`;
    } catch {
      return '';
    }
  }

  /** Conversations of this folder, newest first. */
  list(): SessionInfo[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    return names
      .map((n) => firstLine(path.join(this.dir, n)))
      .filter((s): s is SessionInfo => !!s && ID.test(s.id))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  }

  /** By id, the start of an id, or words of the title. An exact id gives one. */
  find(query: string): SessionInfo[] {
    const all = this.list();
    const q = query.trim().toLowerCase();
    const exact = all.filter((s) => s.id.toLowerCase() === q);
    if (exact.length || !q) return exact.length ? exact : all;
    const byId = all.filter((s) => s.id.toLowerCase().startsWith(q));
    return byId.length ? byId : all.filter((s) => s.title.toLowerCase().includes(q));
  }

  /** The folder of a conversation that was held elsewhere. */
  elsewhere(id: string): string | null {
    if (!ID.test(id)) return null;
    try {
      for (const d of fs.readdirSync(this.root)) {
        const info = firstLine(this.file(id, path.join(this.root, d)));
        if (info && same(info.cwd) !== same(this.cwd)) return info.cwd;
      }
    } catch {
      // nothing saved yet
    }
    return null;
  }

  /** Read a conversation and go on saving to it. */
  open(id: string): Conversation {
    if (!ID.test(id)) throw new Error(`no conversation "${id}"`);
    const file = this.file(id);
    const stamp = this.stampOf(file);
    const info = firstLine(file);
    let c: Partial<Conversation> | null = null;
    try {
      const text = fs.readFileSync(file, 'utf8');
      c = JSON.parse(text.slice(text.indexOf('\n') + 1)) as Partial<Conversation>;
    } catch {
      // reported below
    }
    if (!info || !c || !Array.isArray(c.messages)) throw new Error(`conversation ${id} cannot be read (${file})`);
    const usage = (u: Partial<Usage> | undefined): Usage => ({ prompt: 0, completion: 0, reasoning: 0, cacheHit: 0, cacheMiss: 0, ...u });
    this.current = info;
    this.stamp = stamp;
    return {
      messages: repaired(c.messages.filter((m) => m && ['user', 'assistant', 'tool'].includes(m.role))),
      usage: usage(c.usage),
      handoverUsage: usage(c.handoverUsage),
      turns: c.turns ?? 0,
      compacted: c.compacted ?? 0,
      promptTokens: c.promptTokens ?? 0,
      toolsets: Array.isArray(c.toolsets) ? c.toolsets : [],
      jobs: Array.isArray(c.jobs) ? c.jobs : [],
    };
  }

  /** The next save starts a new conversation. */
  startNew(): void {
    this.current = null;
    this.stamp = '';
  }

  /** Never throws: a full disk must not end the work. */
  save(c: Conversation, model: string): void {
    const now = new Date().toISOString();
    // Another deepcode went on with the same conversation: keep both.
    if (this.current && this.stamp && this.stampOf(this.file(this.current.id)) !== this.stamp) this.current = { ...this.current, id: '', createdAt: now };
    const first = c.messages.find((m) => m.role === 'user')?.content ?? '';
    const title = this.current?.title || withoutKeys(first).replace(/\s+/g, ' ').trim().slice(0, 200) || '(no title)';
    const info: SessionInfo = {
      version: 1,
      id: this.current?.id || `${now.slice(0, 10)}-${randomBytes(4).toString('hex')}`,
      cwd: this.cwd,
      model,
      title,
      turns: c.turns,
      createdAt: this.current?.createdAt ?? now,
      updatedAt: now,
    };
    const file = this.file(info.id);
    const temp = `${file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const isNew = !fs.existsSync(file);
      fs.writeFileSync(temp, `${JSON.stringify(info)}\n${withoutKeys(JSON.stringify(c))}\n`, { mode: 0o600 });
      fs.renameSync(temp, file);
      this.current = info;
      this.stamp = this.stampOf(file);
      this.warning = '';
      if (isNew) for (const old of this.list().slice(KEEP)) fs.rmSync(this.file(old.id), { force: true });
    } catch (e) {
      fs.rmSync(temp, { force: true });
      this.warning = `This conversation could not be saved, so it cannot be resumed later (${(e as Error).message}).`;
    }
  }
}

export function ago(iso: string, now = Date.now()): string {
  const min = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 48 * 60) return `${Math.floor(min / 60)} h ago`;
  return `${Math.floor(min / 1440)} days ago`;
}
