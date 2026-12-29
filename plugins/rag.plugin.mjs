/**
 * deepcode bundled plugin: rag
 *   hyde_search   — HyDE retrieval over the project's text files: the model writes passages that would answer the
 *                   question, and real passages that resemble them are returned (BM25, or embeddings when configured)
 *   dspy_scaffold — writes a small DSPy project: a ReAct agent, a HyDE RAG program, evaluation and optimisation
 *   skill dspy-rag — when and how to use both
 * Embeddings are optional: DEEPCODE_EMBED_URL (an OpenAI-compatible /v1/embeddings address), DEEPCODE_EMBED_MODEL,
 * DEEPCODE_EMBED_KEY. Zero dependencies. Pure ESM for Node 22.18+.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage', '__pycache__', 'venv', 'site-packages']);
const TEXT_EXT = new Set('.md .mdx .txt .rst .adoc .org .html .htm .csv .tsv .json .jsonl .yaml .yml .toml .ini .xml .sql .js .jsx .mjs .cjs .ts .tsx .py .rb .go .java .kt .cs .php .rs .c .h .cpp .hpp .swift .sh .ps1 .css .scss .vue .svelte .r .lua .proto .graphql'.split(' '));
const CODE_EXT = new Set('.js .jsx .mjs .cjs .ts .tsx .py .rb .go .java .kt .cs .php .rs .c .h .cpp .hpp .swift .css .scss .vue .svelte .r .lua .proto .graphql'.split(' '));
const SECRET_FILE = /(^|[^a-z0-9])\.?env([^a-z0-9]|$)|^id_(rsa|dsa|ecdsa|ed25519)|^auth\.[a-z]+$|^kubeconfig/;
const SECRET_WORD = /secret|credential|passw(or)?d|passphrase|(^|[^a-z0-9])(token|pwd)s?([^a-z0-9]|$)|(api|access|private|signing|encryption)[^a-z0-9]?keys?([^a-z0-9]|$)|service[^a-z0-9]?account/;
const SECRET_DIR = /^\.?(secrets?|credentials?|passwords?|(private|api)[-_]?keys?)$/i;
const MAX_FILES = 5000;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_CHUNKS = 40000;
const MAX_DENSE_CHUNKS = 4000;
const CHUNK_LINES = 30;
const CHUNK_OVERLAP = 6;
const CHUNK_CHARS = 2400;
const LINE_PIECES = new RegExp(`[^]{1,${CHUNK_CHARS}}`, 'g');

/** Files whose name or folder says that they hold secrets. Source code may be named after secrets, so there only .env counts. */
function looksSecret(rel) {
  const parts = rel.split(/[\\/]/);
  const name = parts.pop().replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1-$2').toLowerCase();
  return SECRET_FILE.test(name) || parts.some((d) => SECRET_DIR.test(d)) || (!CODE_EXT.has(path.extname(name)) && SECRET_WORD.test(name));
}

/** An absolute path that is inside the project, also after links are followed. The path itself need not exist yet. */
function inside(cwd, input) {
  const root = fs.realpathSync(cwd);
  const full = path.resolve(root, String(input || '.'));
  let known = full;
  while (!fs.lstatSync(known, { throwIfNoEntry: false })) known = path.dirname(known);
  const real = path.join(fs.realpathSync(known), path.relative(known, full));
  const rel = path.relative(root, real);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(`"${input}" is outside the project folder`);
  return real;
}

function collect(root, start, signal) {
  const files = [];
  const notes = { large: 0, secret: 0, unreadable: 0, more: false };
  const visit = (file) => {
    const name = path.basename(file);
    if (!TEXT_EXT.has(path.extname(name).toLowerCase())) return;
    if (looksSecret(path.relative(root, file))) return void notes.secret++;
    if (files.length >= MAX_FILES) return void (notes.more = true);
    try {
      if (fs.statSync(file).size > MAX_FILE_BYTES) notes.large++;
      else files.push(file);
    } catch {
      notes.unreadable++;
    }
  };
  const walk = (dir) => {
    signal?.throwIfAborted();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      notes.unreadable++;
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (notes.more) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!e.name.startsWith('.') && !SKIP_DIRS.has(e.name)) walk(full);
      } else if (e.isFile()) visit(full); // links are not followed
    }
  };
  if (fs.statSync(start).isDirectory()) walk(start);
  else visit(start);

  const chunks = [];
  for (const file of files) {
    signal?.throwIfAborted();
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      notes.unreadable++;
      continue;
    }
    if (text.includes('\0')) continue;
    // Lines longer than a passage are cut into pieces that keep their line number.
    const lines = text.replace(/\r?\n$/, '').split(/\r?\n/).flatMap((line, i) => (line.match(LINE_PIECES) ?? ['']).map((s) => ({ s, at: i + 1 })));
    const name = path.relative(root, file).split(path.sep).join('/');
    for (let from = 0; from < lines.length; ) {
      let to = from;
      let size = 0;
      while (to < lines.length && to - from < CHUNK_LINES && (to === from || size + lines[to].s.length < CHUNK_CHARS)) size += lines[to++].s.length + 1;
      const body = lines.slice(from, to).map((l) => l.s).join('\n');
      if (body.trim()) chunks.push({ file: name, from: lines[from].at, to: lines[to - 1].at, text: body });
      if (chunks.length >= MAX_CHUNKS) {
        notes.more = true;
        return { files, chunks, notes };
      }
      if (to >= lines.length) break;
      from = Math.max(from + 1, to - CHUNK_OVERLAP);
    }
  }
  return { files, chunks, notes };
}

const STOP = new Set('a an and are as at be been but by can did do does for from had has have how i if in into is it its of on or our should so such than that the their them then there these they this to us was we were what when where which while who why will with would you your'.split(' '));

/** Words, plus the parts of camelCase and snake_case names, with plural endings removed. */
export function tokens(text) {
  const out = [];
  for (const word of text.match(/[\p{L}\p{N}_]+/gu) ?? []) {
    const parts = word.replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2').split(/[\s_]+/).filter(Boolean);
    for (const p of parts.length > 1 ? [word, ...parts] : parts) {
      const t = p.toLowerCase();
      if (t.length < 2 || STOP.has(t)) continue;
      out.push(t.length > 4 && /[^s]s$/.test(t) ? t.slice(0, -1) : t);
    }
  }
  return out;
}

export function bm25(chunks) {
  const postings = new Map();
  const lengths = chunks.map((c, i) => {
    const words = tokens(`${c.file} ${c.text}`);
    const counts = new Map();
    for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
    for (const [w, n] of counts) (postings.get(w) ?? postings.set(w, []).get(w)).push([i, n]);
    return words.length;
  });
  const average = lengths.reduce((a, b) => a + b, 0) / Math.max(1, chunks.length);
  return (query) => {
    const scores = new Float64Array(chunks.length);
    for (const w of new Set(tokens(query))) {
      const list = postings.get(w);
      if (!list) continue;
      const idf = Math.log(1 + (chunks.length - list.length + 0.5) / (list.length + 0.5));
      for (const [i, n] of list) scores[i] += (idf * n * 2.2) / (n + 1.2 * (0.25 + (0.75 * lengths[i]) / average));
    }
    return scores;
  };
}

/** The question and the average of the passages count the same, so a wrong guess cannot push the question aside. */
export function lexicalScores(chunks, question, passages) {
  const score = bm25(chunks);
  const scaled = (query) => {
    const s = score(query);
    const top = s.reduce((a, b) => Math.max(a, b), 0);
    return top > 0 ? s.map((x) => x / top) : s;
  };
  const total = scaled(question);
  for (const p of passages) scaled(p).forEach((x, i) => (total[i] += x / passages.length));
  return total;
}

const vectors = new Map(); // model + text hash -> unit vector, for this session

async function embed(texts, cfg, signal) {
  const { protocol, hostname } = new URL(cfg.url);
  if (cfg.key && protocol !== 'https:' && !/^(localhost|127(\.\d+){3}|\[::1\])$/.test(hostname)) throw new Error('DEEPCODE_EMBED_KEY is sent only over https or to this computer');
  const key = (t) => createHash('sha256').update(`${cfg.url}\n${cfg.model}\n${t}`).digest('base64');
  const missing = [...new Set(texts)].filter((t) => !vectors.has(key(t)));
  for (let i = 0; i < missing.length; i += 64) {
    const input = missing.slice(i, i + 64);
    const timeout = AbortSignal.timeout(120_000);
    const res = await fetch(cfg.url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'content-type': 'application/json', ...(cfg.key ? { authorization: `Bearer ${cfg.key}` } : {}) },
      body: JSON.stringify({ model: cfg.model, input }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!res.ok) throw new Error(`the embedding service answered ${res.status}`);
    const data = (await res.json())?.data;
    if (!Array.isArray(data) || data.length !== input.length) throw new Error('the embedding service sent an answer of an unexpected shape');
    data.forEach((d, n) => {
      const v = d.embedding;
      const norm = Array.isArray(v) ? Math.hypot(...v) : 0;
      if (!Number.isFinite(norm) || norm === 0) throw new Error('the embedding service sent an empty or invalid vector');
      vectors.set(key(input[d.index ?? n]), Float32Array.from(v, (x) => x / norm));
    });
  }
  return texts.map((t) => vectors.get(key(t)));
}

/** HyDE as published (Gao et al., arXiv 2212.10496): one query vector, the mean of the question and the passages. */
async function denseScores(chunks, question, passages, cfg, signal) {
  const queries = await embed([question, ...passages], cfg, signal);
  const docs = await embed(chunks.map((c) => `${c.file}\n${c.text}`), cfg, signal);
  const mean = queries[0].map((_, i) => queries.reduce((a, v) => a + v[i], 0) / queries.length);
  return docs.map((d) => {
    if (d.length !== mean.length) throw new Error('the embedding service sent vectors of different lengths');
    return d.reduce((a, x, i) => a + x * mean[i], 0);
  });
}

const hydeSearch = {
  name: 'hyde_search',
  description:
    'Find passages in the project\'s text and code files by meaning rather than exact words (HyDE retrieval). First write 1-5 short passages ("hypothetical") as they would appear in a file that answers the question, in the wording such a file would use; they may be wrong in detail, since they are only used to find real text. Returns real passages with file and line numbers. Use it when search_files finds nothing because the project may use other words. Answer only from the returned passages, never from the hypothetical ones.',
  parameters: {
    type: 'object',
    properties: {
      question: { type: 'string', description: 'What you want to know.' },
      hypothetical: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5, description: 'Passages (about 40-120 words each) that would answer the question if they existed.' },
      path: { type: 'string', description: 'Folder or file inside the project to search (default: the whole project).' },
      top_k: { type: 'integer', description: 'How many passages to return (default 6, at most 20).' },
    },
    required: ['question', 'hypothetical'],
  },
  confirm: false,
  kind: 'read',
  summarize: (a) => `"${String(a.question ?? '').slice(0, 60)}"${a.path ? ` in ${a.path}` : ''}`,
  async execute(args, rt) {
    const fail = (message) => ({ content: `Error: ${message}`, display: 'hyde_search failed', ok: false });
    try {
      const question = String(args.question ?? '').trim();
      const passages = (Array.isArray(args.hypothetical) ? args.hypothetical : []).map((p) => String(p).trim().slice(0, 4000)).filter(Boolean).slice(0, 5);
      if (!question) return fail('"question" is empty');
      if (!passages.length) return fail('write at least one passage in "hypothetical"; without it this is an ordinary search (use search_files)');
      const wanted = Math.floor(Number(args.top_k ?? 6));
      const k = Number.isFinite(wanted) ? Math.min(20, Math.max(1, wanted)) : 6;
      const { files, chunks, notes } = collect(fs.realpathSync(rt.cwd), inside(rt.cwd, args.path), rt.signal);
      if (!chunks.length) return { content: `No readable text files there.${notes.secret ? ` Skipped ${notes.secret} files whose name or folder suggests secrets.` : ''}${notes.unreadable ? ` Could NOT read ${notes.unreadable} files or folders.` : ''}`, display: 'hyde_search · no text files', ok: true };

      const url = process.env.DEEPCODE_EMBED_URL?.trim();
      const model = process.env.DEEPCODE_EMBED_MODEL?.trim();
      let method = 'word matching (BM25)';
      let scores;
      if (url && model && chunks.length <= MAX_DENSE_CHUNKS) {
        try {
          scores = await denseScores(chunks, question, passages, { url, model, key: process.env.DEEPCODE_EMBED_KEY?.trim() }, rt.signal);
          method = `embeddings (${model} at ${new URL(url).host})`;
        } catch (e) {
          rt.signal?.throwIfAborted();
          method += `; embeddings failed: ${e.message}`;
        }
      } else if (url && model) method += `; more than ${MAX_DENSE_CHUNKS} passages, so embeddings were not used. Narrow "path" to use them`;
      else if (url) method += '; DEEPCODE_EMBED_MODEL is not set, so embeddings were not used';
      scores ??= lexicalScores(chunks, question, passages);

      const found = [];
      for (const [i, s] of [...scores].map((s, i) => [i, s]).sort((a, b) => b[1] - a[1])) {
        if (s <= 0 || found.length === k) break;
        const c = chunks[i];
        if (!found.some((f) => f.file === c.file && c.from <= f.to && f.from <= c.to)) found.push(c);
      }
      const searched = `Searched ${files.length} files (${chunks.length} passages) with ${method}.${notes.large ? ` Skipped ${notes.large} files over 1 MB.` : ''}${notes.secret ? ` Skipped ${notes.secret} files whose name or folder suggests secrets.` : ''}${notes.unreadable ? ` Could NOT read ${notes.unreadable} files or folders.` : ''}${notes.more ? ' The project is larger than the search limit, so part of it was NOT searched; narrow "path".' : ''}`;
      if (!found.length) return { content: `Nothing similar found. ${searched}`, display: 'hyde_search · 0 passages', ok: true };
      const body = found.map((c, n) => `[${n + 1}] ${c.file}:${c.from}-${c.to}\n${c.text}`).join('\n\n');
      return {
        content: `${searched}\nThese are the closest passages, not proof that they answer the question. If none does, say so. Cite file and lines.\n\n${body}`,
        display: `hyde_search · ${found.length} passages from ${files.length} files`,
        ok: true,
      };
    } catch (e) {
      if (rt.signal?.aborted) throw e;
      return fail(e.message);
    }
  },
};

const PROGRAMS = `"""A DSPy agent and a HyDE RAG program over a folder of text files. Written by deepcode (dspy_scaffold)."""
from __future__ import annotations

import math
import os
import re
from collections import Counter
from pathlib import Path

import dspy

DOCS = Path(os.environ.get("DOCS_DIR", "docs"))


def configure() -> None:
    """DeepSeek by default. DSPY_MODEL is "provider/model"; DSPY_API_BASE and DSPY_API_KEY are for other services."""
    key = os.environ.get("DSPY_API_KEY") or os.environ.get("DEEPSEEK_API_KEY")
    if not key:
        raise SystemExit("Set DEEPSEEK_API_KEY first.")
    base = os.environ.get("DSPY_API_BASE")
    # "chat": without it DSPy 3.5 calls /responses for openai/ models, which many compatible services lack.
    dspy.configure(
        lm=dspy.LM(
            os.environ.get("DSPY_MODEL", "deepseek/deepseek-flash"),
            model_type="chat",
            api_key=key,
            **({"api_base": base} if base else {}),
        )
    )


def words(text: str) -> list[str]:
    return re.findall(r"[^\\W_]{2,}", text.lower())


class Index:
    """BM25 over paragraphs. Replace search() to use your own vector store."""

    def __init__(self, folder: Path = DOCS):
        self.passages: list[str] = []
        inside = folder.resolve()
        for file in sorted(folder.rglob("*")):
            if not file.resolve().is_relative_to(inside):
                continue  # a link that leads out of the folder
            if file.is_file() and file.suffix.lower() in {".md", ".txt", ".rst"}:
                for part in re.split(r"\\n\\s*\\n", file.read_text(encoding="utf-8", errors="replace")):
                    if part.strip():
                        self.passages.append(f"[{file.relative_to(folder).as_posix()}] {part.strip()}")
        if not self.passages:
            raise SystemExit(f"No .md, .txt or .rst text in {folder.resolve()}. Put documents there or set DOCS_DIR.")
        self.counts = [Counter(words(p)) for p in self.passages]
        self.lengths = [sum(c.values()) for c in self.counts]
        self.average = sum(self.lengths) / len(self.lengths) or 1.0
        self.df = Counter(w for c in self.counts for w in c)

    def scores(self, query: str) -> list[float]:
        n = len(self.passages)
        total = [0.0] * n
        for w in set(words(query)):
            idf = math.log(1 + (n - self.df[w] + 0.5) / (self.df[w] + 0.5))
            for i, c in enumerate(self.counts):
                if c[w]:
                    total[i] += idf * c[w] * 2.2 / (c[w] + 1.2 * (0.25 + 0.75 * self.lengths[i] / self.average))
        top = max(total)
        return [s / top for s in total] if top else total

    def search(self, question: str, hypothetical: list[str] | None = None, k: int = 5) -> list[str]:
        total = self.scores(question)
        guesses = [g for g in hypothetical or [] if g.strip()]
        for guess in guesses:
            total = [a + b / len(guesses) for a, b in zip(total, self.scores(guess))]
        best = sorted(range(len(total)), key=lambda i: -total[i])[:k]
        return [self.passages[i] for i in best if total[i] > 0]


class WritePassage(dspy.Signature):
    """Write a short passage as it would appear in a document that answers the question. It is used only to find real documents."""

    question: str = dspy.InputField()
    passage: str = dspy.OutputField()


class AnswerFromContext(dspy.Signature):
    """Answer only from the context. If the context does not hold the answer, say that it was not found."""

    context: list[str] = dspy.InputField()
    question: str = dspy.InputField()
    answer: str = dspy.OutputField()


class HyDERAG(dspy.Module):
    """HyDE (Gao et al., arXiv 2212.10496): search with a hypothetical answer, then answer from what was really found."""

    def __init__(self, index: Index, k: int = 5):
        super().__init__()
        self.index = index
        self.k = k
        self.imagine = dspy.Predict(WritePassage)
        self.answer = dspy.ChainOfThought(AnswerFromContext)

    def forward(self, question: str) -> dspy.Prediction:
        guess = self.imagine(question=question).passage
        context = self.index.search(question, [guess], self.k)
        if not context:
            return dspy.Prediction(answer="Not found in the documents.", context=[])
        return dspy.Prediction(answer=self.answer(context=context, question=question).answer, context=context)


def build_agent(index: Index) -> dspy.Module:
    """A ReAct agent. Every tool is a typed function with a docstring; add your own to the list."""

    def search_docs(question: str, hypothetical_passage: str) -> list[str]:
        """Search the documents. hypothetical_passage: a short passage as it would appear in a document with the answer."""
        return index.search(question, [hypothetical_passage])

    return dspy.ReAct("question -> answer", tools=[search_docs], max_iters=6)


if __name__ == "__main__":
    import sys

    if len(sys.argv) < 3 or sys.argv[1] not in {"rag", "agent"}:
        raise SystemExit('Usage: python programs.py rag|agent "your question"')
    configure()
    idx = Index()
    program = HyDERAG(idx) if sys.argv[1] == "rag" else build_agent(idx)
    print(program(question=" ".join(sys.argv[2:])).answer)
`;

const OPTIMIZE = `"""Measure the HyDE RAG program, then improve it with a DSPy optimizer.

examples.jsonl holds one {"question": "...", "answer": "..."} per line, written or checked by a person.
Optimising makes many model calls and costs money: start with "python optimize.py evaluate".
"""
from __future__ import annotations

import json
import random
import sys
from pathlib import Path

import dspy

from programs import HyDERAG, Index, configure

SAVED = Path("hyde_rag.json")


def contains_answer(example, prediction, trace=None) -> bool:
    """A simple check: the expected answer appears in the reply. Replace it with what matters for your task."""
    return example.answer.strip().lower() in prediction.answer.lower()


def load(path: str = "examples.jsonl"):
    lines = Path(path).read_text(encoding="utf-8").splitlines()
    rows = [dspy.Example(**json.loads(line)).with_inputs("question") for line in lines if line.strip()]
    if len(rows) < 20:
        raise SystemExit(f"{path} has {len(rows)} examples. Add at least 20, so that a held-out half means something.")
    random.Random(0).shuffle(rows)
    return rows[: len(rows) // 2], rows[len(rows) // 2 :]  # train, held out


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else "evaluate"
    if mode not in {"evaluate", "optimize"}:
        raise SystemExit("Usage: python optimize.py [evaluate|optimize]")
    train, held_out = load()
    configure()
    program = HyDERAG(Index())
    evaluate = dspy.Evaluate(devset=held_out, metric=contains_answer, num_threads=4, display_progress=True)
    print("before:", evaluate(program).score)
    if mode == "optimize":
        optimizer = dspy.BootstrapFewShot(metric=contains_answer, max_bootstrapped_demos=2, max_labeled_demos=2)
        better = optimizer.compile(program, trainset=train)
        print("after: ", evaluate(better).score)
        better.save(str(SAVED))
        print(f"saved {SAVED}. Load it with HyDERAG(Index()).load(...). Keep it only if the held-out score rose.")
`;

const README = `# DSPy agent and HyDE RAG

- \`programs.py\`: \`HyDERAG\` (writes a hypothetical passage, searches with it, answers from the real text) and a \`dspy.ReAct\` agent with a document search tool.
- \`optimize.py\`: scores the RAG program on held-out examples and improves it with a DSPy optimizer.

\`\`\`bash
python -m venv .venv                      # then activate it
pip install -r requirements.txt
export DEEPSEEK_API_KEY=sk-...
# put .md, .txt or .rst files in docs/ (or set DOCS_DIR)
python programs.py rag "your question"
python programs.py agent "your question"
python optimize.py evaluate               # needs examples.jsonl with at least 20 checked questions
python optimize.py optimize               # makes many model calls
\`\`\`
`;

const FILES = { 'programs.py': PROGRAMS, 'optimize.py': OPTIMIZE, 'requirements.txt': 'dspy>=3.5.1,<3.6\n', 'README.md': README };

const dspyScaffold = {
  name: 'dspy_scaffold',
  description:
    'Write a small DSPy project (Python) into a new folder: a ReAct agent with a document search tool, a HyDE RAG program, evaluation on held-out examples and an optimizer run. Uses DeepSeek by default. Never replaces files and installs nothing. Adapt the files afterwards to the user\'s task.',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'New folder inside the project (default "dspy_app").' } },
  },
  confirm: true,
  kind: 'write',
  summarize: (a) => `${a.path || 'dspy_app'}/ (${Object.keys(FILES).join(', ')})`,
  async preview(args) {
    const dir = args.path || 'dspy_app';
    return { kind: 'note', title: `Create ${dir}/`, path: dir, body: Object.entries(FILES).map(([n, t]) => `--- ${dir}/${n}\n${t}`).join('\n') };
  },
  async execute(args, rt) {
    try {
      const dir = inside(rt.cwd, args.path || 'dspy_app');
      const taken = Object.keys(FILES).filter((n) => fs.lstatSync(path.join(dir, n), { throwIfNoEntry: false }));
      if (taken.length) throw new Error(`${taken.join(', ')} already there; nothing was written. Choose another folder`);
      fs.mkdirSync(dir, { recursive: true });
      for (const [name, text] of Object.entries(FILES)) {
        const file = path.join(dir, name);
        fs.writeFileSync(file, text, { flag: 'wx' });
        rt.onFileEdited?.(file, null, text);
      }
      const rel = path.relative(fs.realpathSync(rt.cwd), dir) || '.';
      return { content: `Wrote ${Object.keys(FILES).join(', ')} in ${rel}. Nothing was installed or run. Next: put documents in ${rel}/docs, install requirements.txt in a virtual environment, then run programs.py from ${rel}.`, display: `dspy_scaffold · ${rel}`, ok: true };
    } catch (e) {
      return { content: `Error: ${e.message}`, display: 'dspy_scaffold failed', ok: false };
    }
  },
};

const SKILL = `# DSPy agents and HyDE retrieval

Which tool:
- Exact name, error text or symbol: search_files. It is faster and complete.
- The project may word it differently, or the question is about behaviour: hyde_search.
- The user wants their own agent or RAG application in Python: dspy_scaffold, then adapt the files.

HyDE:
1. Write 1-3 passages in the style of the files you expect: documentation prose for docs, code with likely names for code.
2. Vary the wording between passages instead of repeating one. Never put invented facts from them into the answer.
3. Read the returned files around the cited lines before you rely on them. If nothing fits, say so.
HyDE helps when the question and the documents use different words. It can hurt when the model knows nothing of the subject, because the guess then points elsewhere. Compare with a plain search on real questions before you adopt it.
Without DEEPCODE_EMBED_URL and DEEPCODE_EMBED_MODEL the search matches words, not meaning, so the wording of the passages matters. With them, the searched text is sent to that address.

DSPy:
- A signature says what goes in and out; a module (Predict, ChainOfThought, ReAct) says how. Put instructions in the signature's docstring, not in prompt strings.
- Tools for dspy.ReAct are typed functions with a docstring.
- Write the metric and at least 20 checked examples first, keep a held-out part, and measure before optimising.
- BootstrapFewShot is the cheap start; MIPROv2 and GEPA need more calls. Tell the user about the cost before you run one.
- Check the installed version and its documentation: the DSPy interface changes between releases.`;

export default {
  name: 'rag',
  description: 'HyDE retrieval over project files, and a DSPy starter project with a ReAct agent, HyDE RAG, evaluation and optimisation.',
  tools: [hydeSearch, dspyScaffold],
  skills: [{ name: 'dspy-rag', description: 'Choosing between search_files, HyDE retrieval and a DSPy program, and using them well', body: SKILL }],
};
