/** train_check, train_data and train_status: what goes wrong before, in and during the training of a language model. They start no training: that is a command, which the user approves. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import readline from 'node:readline';
import { capture, childEnv, findProgram } from '../proc.ts';
import { resolveInside } from './fs-tools.ts';
import { ToolError, type ToolDef } from './types.ts';

const PACKAGES = ['torch', 'transformers', 'peft', 'trl', 'accelerate', 'datasets', 'bitsandbytes', 'tokenizers', 'soup-cli', 'unsloth', 'llama-cpp-python', 'onnxruntime'];
const ASK_PYTHON = `import sys, importlib.metadata as m
print("python", sys.version.split()[0])
for n in ${JSON.stringify(PACKAGES)}:
    v = [d.version for d in m.distributions(name=n)]
    if v: print(n, *v)
try:
    import torch
    print("gpu", torch.version.cuda or "no CUDA build", torch.cuda.is_available())
except Exception as e: print("gpu", "torch does not load:", type(e).__name__)`;

const GB = 2 ** 30;
const gb = (bytes: number): string => `${(bytes / GB).toFixed(1)} GB`;

/** Rough need in bytes for a model of `n` parameters. Long texts and large batches need more. */
export function memoryNeed(n: number): Array<{ what: string; bytes: number }> {
  return [
    { what: 'Training every weight, 16 bits, AdamW', bytes: n * 12 + GB },
    { what: 'LoRA on 16-bit weights', bytes: n * 2.2 + 1.2 * GB },
    { what: 'LoRA on 4-bit weights (QLoRA)', bytes: n * 0.7 + 1.2 * GB },
    { what: 'Running it in 4 bits', bytes: n * 0.6 + 0.5 * GB },
  ];
}

interface CheckArgs { parameters_billion?: number }

export const trainCheckTool: ToolDef<CheckArgs> = {
  name: 'train_check',
  description: 'Before training or tuning a language model: the graphics card with its free memory, RAM, disk, the installed Python packages and whether PyTorch can use the card. With parameters_billion it also estimates which way of training fits. Changes nothing.',
  parameters: { type: 'object', properties: { parameters_billion: { type: 'number', description: 'Size of the model, such as 1.7.' } } },
  kind: 'exec',
  confirm: true,
  summarize: (a) => (a.parameters_billion ? `${a.parameters_billion}B` : ''),
  async preview() {
    return { kind: 'command', title: 'train_check', command: 'nvidia-smi and python -I: list the graphics card and the installed training packages' };
  },
  async execute(args, rt) {
    const size = args.parameters_billion;
    if (size !== undefined && !(Number(size) > 0 && Number(size) < 5000)) throw new ToolError('parameters_billion must be a positive number, such as 1.7.');
    const run = async (names: string[], argv: string[]): Promise<string | null> => {
      const file = names.map((n) => findProgram(n, rt.cwd)).find(Boolean);
      if (!file) return null;
      try {
        const r = await capture(() => spawn(file, argv, { cwd: os.tmpdir(), env: childEnv(), windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }), { timeoutMs: 60_000, signal: rt.signal });
        return r.code === 0 ? r.output.trim() : null;
      } catch {
        return null;
      }
    };
    const [card, python] = await Promise.all([run(['nvidia-smi'], ['--query-gpu=name,memory.total,memory.free,utilization.gpu', '--format=csv,noheader,nounits']), run(['python3', 'python'], ['-I', '-c', ASK_PYTHON])]);
    if (rt.signal?.aborted) return { content: 'Cancelled by the user.', display: 'train_check cancelled', ok: false };
    const cards = (card ?? '').split(/\r?\n/).map((l) => l.split(',').map((x) => x.trim())).filter((c) => c.length === 4 && Number(c[1]) > 0);
    const disk = fs.statfsSync(rt.cwd);
    const out = [
      ...(cards.length ? cards.map((c) => `Graphics card: ${c[0]}, ${gb(Number(c[1]) * 2 ** 20)}, ${gb(Number(c[2]) * 2 ** 20)} free, ${c[3]}% busy`) : ['Graphics card: no NVIDIA card found (other makes are not looked for)']),
      `RAM: ${gb(os.totalmem())}, ${gb(os.freemem())} free`,
      `Disk here: ${gb(disk.bavail * disk.bsize)} free`,
      '', python ? `Python:\n${python}` : 'Python: not found, or it did not answer',
    ];
    const twice = (python ?? '').split(/\r?\n/).filter((l) => !/^(python|gpu) /.test(l) && l.split(' ').length > 2);
    if (twice.length) out.push(`\nRecorded with two versions, which confuses pip: ${twice.join('; ')}`);
    if (cards.length && /^gpu (no CUDA build|.*False)/m.test(python ?? '')) out.push('\nPyTorch cannot use the card: this is a build without CUDA, or the driver is too old.');
    if (size) {
      const total = Math.max(0, ...cards.map((c) => Number(c[1]) * 2 ** 20));
      const free = Math.max(0, ...cards.map((c) => Number(c[2]) * 2 ** 20));
      out.push(`\nRough need for ${size} billion parameters (short texts, small batches; measure it with a run of a minute):`, ...memoryNeed(Number(size) * 1e9).map((m) => `- ${m.what}: about ${gb(m.bytes)}${total ? ` · ${m.bytes <= free ? 'fits now' : m.bytes <= total ? 'fits once the card is free' : 'does not fit'}` : ''}`));
    }
    return { content: out.join('\n'), display: `train_check · ${cards.length ? cards[0][0] : 'no NVIDIA card'}`, ok: true };
  },
};

/** One training example in any of the usual shapes -> [request, answer], or null. */
export function exampleOf(row: unknown): [string, string] | null {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  const list = Array.isArray(r.messages) ? r.messages : Array.isArray(r.conversations) ? r.conversations : null;
  if (list) {
    const turns = list.map((m) => ({ who: String((m as Record<string, unknown>)?.role ?? (m as Record<string, unknown>)?.from ?? ''), text: (m as Record<string, unknown>)?.content ?? (m as Record<string, unknown>)?.value }));
    const last = turns.at(-1);
    if (!last || !/^(assistant|gpt|model)$/.test(last.who) || turns.some((t) => typeof t.text !== 'string')) return null;
    return [turns.slice(0, -1).map((t) => t.text).join('\n'), last.text as string];
  }
  const first = (...names: string[]): string | undefined => names.map((n) => r[n]).find((v): v is string => typeof v === 'string');
  const ask = first('prompt', 'instruction', 'question');
  const answer = first('answer', 'completion', 'response', 'output', 'chosen');
  if (ask !== undefined && answer !== undefined) return [typeof r.input === 'string' && r.input ? `${ask}\n${r.input}` : ask, answer];
  return typeof r.text === 'string' ? ['', r.text] : null;
}

const same = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

async function examples(cwd: string, file: string, each: (row: [string, string] | null, line: number, why: string) => void): Promise<void> {
  const abs = resolveInside(cwd, file);
  if (!/\.(jsonl|ndjson)$/i.test(file)) throw new ToolError('train_data reads JSON Lines: one example as JSON on each line (.jsonl).');
  if (!fs.existsSync(abs)) throw new ToolError(`File not found: ${file}`);
  if (fs.statSync(abs).size > 2 * GB) throw new ToolError('The file is larger than 2 GB. Check a part of it.');
  let n = 0;
  for await (const raw of readline.createInterface({ input: fs.createReadStream(abs, 'utf8'), crlfDelay: Infinity })) {
    n++;
    const line = raw.replace(/^\uFEFF/, '');
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      each(null, n, 'is not JSON');
      continue;
    }
    const e = exampleOf(row);
    each(e, n, e ? '' : 'has no request and answer that can be recognised');
  }
}

interface DataArgs { path: string; test_path?: string }

export const trainDataTool: ToolDef<DataArgs> = {
  name: 'train_data',
  description: 'Check a file of training examples (.jsonl) before training: lines that cannot be read, empty answers, repeated examples, the same request with different answers, lengths. With test_path it counts test requests that also occur in the training file, which would make the score worthless; it prints no text of the test. Knows messages, prompt/answer, instruction/output and text.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Training file, relative to the working directory.' },
      test_path: { type: 'string', description: 'Test file that must share nothing with it.' },
    },
    required: ['path'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => a.path ?? '',
  async execute(args, rt) {
    const seen = new Map<string, string>();
    const sizes: number[] = [];
    const bad: string[] = [];
    let wrong = 0, empty = 0, twice = 0, differ = 0;
    await examples(rt.cwd, args.path, (e, line, why) => {
      if (!e) {
        wrong++;
        if (bad.length < 5) bad.push(`line ${line} ${why}`);
        return;
      }
      sizes.push(e[0].length + e[1].length);
      if (!e[1].trim()) empty++;
      const key = same(e[0] || e[1]);
      const before = seen.get(key);
      if (before === undefined) seen.set(key, same(e[1]));
      else if (before === same(e[1])) twice++;
      else differ++;
    });
    if (!sizes.length) throw new ToolError(`No usable example in ${args.path}${bad.length ? `: ${bad.join('; ')}` : ' (it is empty)'}.`);
    sizes.sort((a, b) => a - b);
    const at = (q: number): number => sizes[Math.min(sizes.length - 1, Math.floor(q * sizes.length))];
    const problems = [
      wrong ? `${wrong} line(s) cannot be used: ${bad.join('; ')}` : '',
      empty ? `${empty} example(s) with an empty answer` : '',
      twice ? `${twice} repeated example(s)` : '',
      differ ? `${differ} time(s) a request comes again with another answer` : '',
    ].filter(Boolean);
    let tested = '';
    if (args.test_path) {
      let n = 0, shared = 0, unread = 0;
      await examples(rt.cwd, args.test_path, (e) => {
        if (!e) { unread++; return; }
        n++;
        if (seen.has(same(e[0] || e[1]))) shared++;
      });
      if (!n) throw new ToolError(`No usable example in ${args.test_path}.`);
      if (shared) problems.push(`${shared} of ${n} test requests are also in the training file: a score on them proves nothing`);
      if (unread) problems.push(`${unread} line(s) of the test file cannot be used`);
      tested = `\nTest: ${n} examples, ${shared} shared with the training file. Only whole requests are compared, without case and punctuation; reworded copies are not found.`;
    }
    return {
      content: `${sizes.length} examples, ${seen.size} different requests\nCharacters in an example: half have up to ${at(0.5)}, 95% up to ${at(0.95)}, the longest ${sizes.at(-1)} (English has about 4 to a token)${tested}\n\n${problems.length ? `Problems:\n${problems.map((p) => `- ${p}`).join('\n')}` : 'No problems found.'}`,
      display: `train_data · ${sizes.length} examples · ${problems.length ? `${problems.length} problem${problems.length === 1 ? '' : 's'}` : 'no problems'}`,
      ok: true,
    };
  },
};

type Row = Record<string, number>;

/** Steps of a run out of its log: JSON or Python dicts on lines, or one JSON file with log_history or log. */
export function metricRows(text: string): Row[] {
  const rows: Row[] = [];
  const add = (o: unknown): void => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return;
    const row: Row = {};
    for (const [k, v] of Object.entries(o)) {
      const n = typeof v === 'number' ? v : typeof v === 'string' && /^[-+]?(\d+\.?\d*(e[-+]?\d+)?|nan|inf(inity)?)$/i.test(v) ? (/inf/i.test(v) ? Infinity : Number(v)) : undefined;
      if (n !== undefined) row[k] = n;
    }
    if (Object.keys(row).length) rows.push(row);
  };
  try {
    const all = JSON.parse(text) as { log_history?: unknown; log?: unknown } | unknown[];
    const list = Array.isArray(all) ? all : Array.isArray(all.log_history) ? all.log_history : Array.isArray(all.log) ? all.log : null;
    if (list) {
      list.forEach(add);
      return rows;
    }
  } catch {
    // a log, line by line
  }
  for (const [part] of text.matchAll(/\{[^{}\r\n]*\}/g)) {
    const plain = part.replace(/(:\s*)(['"]?)(nan|-?inf(?:inity)?)\2(?=\s*[,}])/gi, '$1"$3"');
    for (const t of [plain, plain.replace(/'/g, '"')]) {
      try {
        add(JSON.parse(t));
        break;
      } catch {
        // perhaps the other way of writing it
      }
    }
  }
  return rows;
}

const WHERE = /^(step|global_step|epoch|minutes|seconds|total_flos|learning_rate|lr|num_tokens|.*(runtime|per_second|MB))$/i;
const short = (n: number): string => (Number.isInteger(n) ? String(n) : Number(n.toPrecision(4)).toString());

/** What a person would notice in the numbers of a run. */
export function runNotes(rows: Row[]): string[] {
  const of = (k: string): number[] => rows.filter((r) => k in r).map((r) => r[k]);
  const notes: string[] = [];
  const broken = [...new Set(rows.flatMap((r) => Object.keys(r).filter((k) => !Number.isFinite(r[k]))))];
  if (broken.length) notes.push(`${broken.join(', ')} is no longer a number. Stop the run; a lower learning rate or clipped gradients usually help.`);
  const mean = (v: number[]): number => v.reduce((a, b) => a + b, 0) / v.length;
  const loss = of('loss').filter(Number.isFinite);
  const held = of(rows.some((r) => 'eval_loss' in r) ? 'eval_loss' : 'val_loss').filter(Number.isFinite);
  if (held.length >= 3) {
    const best = held.indexOf(Math.min(...held));
    if (best < held.length - 1 && held.at(-1)! > held[best] * 1.03) notes.push(`The loss on held-out examples was best at check ${best + 1} of ${held.length} and has risen since: it is learning the examples by heart. Use the state saved near check ${best + 1}, or more varied examples.`);
  }
  if (loss.length >= 8) {
    const q = Math.floor(loss.length / 4);
    const [before, last] = [mean(loss.slice(-2 * q, -q)), mean(loss.slice(-q))];
    if (last > before * 1.1) notes.push('The training loss is rising.');
    else if (last > before * 0.99) notes.push('The training loss has been flat for the last quarter: longer training alone will hardly help.');
  }
  return notes;
}

export const trainStatusTool: ToolDef<{ paths: string[] }> = {
  name: 'train_status',
  description: 'Read how one or more training runs go or went, from their logs or result files (trainer_state.json, JSON or Python dicts in a log): first, best and last value of every figure, runs side by side, and warnings (not a number, rising or flat loss, learning by heart). Use it instead of judging a log by eye.',
  parameters: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' }, description: 'One file for each run, relative to the working directory, at most 8.' } }, required: ['paths'] },
  kind: 'read',
  confirm: false,
  summarize: (a) => (Array.isArray(a.paths) ? a.paths.join(', ').slice(0, 80) : ''),
  async execute(args, rt) {
    if (!Array.isArray(args.paths) || !args.paths.length || args.paths.length > 8) throw new ToolError('paths must be a list of 1 to 8 files.');
    const parts = args.paths.map((p) => {
      const abs = resolveInside(rt.cwd, p);
      if (!fs.existsSync(abs)) throw new ToolError(`File not found: ${p}`);
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 50 * 2 ** 20) throw new ToolError(`"${p}" is no log, or larger than 50 MB.`);
      const buf = fs.readFileSync(abs);
      const rows = metricRows(buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le').slice(1) : buf.toString('utf8').replace(/^\uFEFF/, ''));
      const age = Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 60_000));
      if (!rows.length) return `${p}: no figures found (last written ${age} min ago)`;
      const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
      const where = keys.filter((k) => /^(step|global_step|epoch|minutes)$/.test(k)).map((k) => `${k} ${short(rows.filter((r) => k in r).at(-1)![k])}`);
      const lines = keys.filter((k) => !WHERE.test(k)).slice(0, 30).map((k) => {
        const v = rows.filter((r) => k in r).map((r) => r[k]);
        const good = v.filter(Number.isFinite);
        return `- ${k}: first ${short(v[0])}, last ${short(v.at(-1)!)}${good.length > 2 ? `, lowest ${short(Math.min(...good))}, highest ${short(Math.max(...good))}` : ''}${v.length > 1 ? ` (${v.length} values)` : ''}`;
      });
      return [`${p} · last written ${age} min ago${where.length ? ` · at ${where.join(', ')}` : ''}`, ...lines, ...runNotes(rows).map((n) => `! ${n}`)].join('\n');
    });
    return { content: parts.join('\n\n'), display: `train_status · ${parts.length} run${parts.length === 1 ? '' : 's'}`, ok: true };
  },
};
