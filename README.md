# deepcode

A terminal coding agent powered by DeepSeek. It reads your code, edits files and runs commands, and asks before it writes a file or runs a shell command that could change something.

```bash
npm install -g deepseek-deepcode             # needs Node 22.18 or newer
export DEEPSEEK_API_KEY=sk-...               # PowerShell: $env:DEEPSEEK_API_KEY = "sk-..."
deepcode                                     # run it inside your project
```

Get a key at [platform.deepseek.com](https://platform.deepseek.com/api_keys). There are no npm dependencies to install. [Website](https://ganeshmantravadi19.github.io/deepseek-deepcode/) · [Python SDK](#python-sdk--deepseek-deepcode-pypi-installable) · [Changelog](CHANGELOG.md)

```
  ╭─ ◆ deepcode v1.3.0 ────────────────────────────────────────────────╮
  │ deepseek-flash · thinking on · DeepSeek                             │
  │ C:\Users\you\project                                                │
  │ asks before changes & commands · /help commands · Ctrl+C …         │
  │ ⬡ plugins: graphics (svg_chart, ascii_chart, skill chart-craft) …  │
  ╰─────────────────────────────────────────────────────────────────────╯
  deepseek-flash · thinking collapse · session 12.4k tok · ≈$0.0041 · 2 files changed
  ❯ fix the failing test in src/parser.ts
```

## Install

```bash
npm install -g deepseek-deepcode
deepcode --version
```

The npm package is `deepseek-deepcode` (the `deepcode` name on npm is taken by an unrelated package) and it installs the **`deepcode`** command. The Python SDK is also `deepseek-deepcode` on PyPI and bundles the same CLI.

Requires **Node 22.18 or newer** (but not 23.0 to 23.5). Check with `node --version`; if yours is older, get a current one from [nodejs.org](https://nodejs.org/) or your version manager (for example `nvm install 24`).

Then, in any project:

```powershell
$env:DEEPSEEK_API_KEY = "sk-..."             # PowerShell   (bash: export DEEPSEEK_API_KEY=sk-...)
cd C:\path\to\project
deepcode                                     # interactive session
deepcode "explain this repo"                 # interactive, first prompt sent immediately
deepcode --continue                          # go on with the last conversation in this folder
deepcode --resume                            # choose an earlier one (or: --resume <id>)
deepcode -p "fix the tests"                  # one-shot: print the final reply, exit
deepcode -p --json "fix the tests"           # one-shot with a JSON result (scripts / SDKs)
type notes.txt | deepcode -p "summarise" -   # "-" adds standard input to the prompt
deepcode plugins install graphics            # optional bundled plugins (also: gpu, rag)
```

<details>
<summary>Install from source or from a packed tarball</summary>

```powershell
git clone https://github.com/ganeshmantravadi19/deepseek-deepcode.git
cd deepseek-deepcode
npm ci --ignore-scripts                      # TypeScript, for the build only

# From the checkout
npm run build                                # dist/cli.js is the bin (Node cannot strip types inside node_modules)
npm install -g .
npm link                                     # or, for development: symlink the checkout (rebuild after edits)

# Or from a packed tarball
npm pack                                     # builds dist/ + runs checks (prepack), then makes deepseek-deepcode-1.3.0.tgz
npm install -g .\deepseek-deepcode-1.3.0.tgz

# Or let the helper script do it (checks → pack → global install → verify)
.\install.ps1                                # Windows PowerShell
./install.sh                                 # macOS / Linux / Git Bash
```

</details>

From a checkout without installing: `node src/cli.ts …` works identically. Releases are published by GitHub Actions from a version tag (see `DEEPCODE.md`).

Flags: `-p/--print`, `--json`, `--stream-json`, `--rpc-stdio`, `-y/--auto-approve`, `--approve-edits`, `--no-approve-edits`, `--approve-shell`, `--no-approve-shell`, `--allowed-commands <list>`, `--max-budget-usd <usd>`, `--mcp-config <path>`, `--trust-mcp`, `--no-mcp`, `-C/--cwd <dir>`, `-m/--model <id>`, `--no-plugins`, `--no-color`, `-h/--help`, `-v/--version`. Exit codes of one-shot runs: 0 finished, 1 error or unfinished (cut off, step limit, budget cap), 2 wrong usage, 130 cancelled. The JSON `status` is `done`, `incomplete`, `limit`, `budget_exceeded`, `cancelled` or `error`. `scripts/build-binary.mjs` is an experiment that packs deepcode into one program file; it has not been tested.

Environment: `DEEPSEEK_API_KEY` (required, except for a model on this computer), `DEEPCODE_MODEL` (default `deepseek-flash`), `DEEPCODE_THINKING` (`enabled` default | `disabled`), `DEEPCODE_REASONING_EFFORT` (`low` default | `medium` | `high` | `max`), `DEEPCODE_MAX_TOKENS` (16000), `DEEPCODE_MAX_ITERATIONS` (30), `DEEPCODE_CONTEXT_TOKENS` (64000 — prompt-token budget before context compaction), `DEEPCODE_TOOLSETS` (comma-separated tool groups to preload; default `core,plugins`, `all` for everything — other groups load on demand via the `load_tools` tool), `DEEPCODE_TIMEOUT` (120 — seconds without any data before a request counts as lost), `DEEPCODE_API_URL`, `DEEPCODE_SMALL_MODEL` (`1` or `0` turns small-model mode on or off; on by default for a model on this computer), `DEEPCODE_SHELL`, `DEEPCODE_BROWSER` (prints PDFs in non-Western scripts), `DEEPCODE_PASS_KEYS` (`1` lets commands and plugins see deepcode's own API keys), `DEEPCODE_ALLOW_PRIVATE_URLS` (`1` lets web tools open local addresses), `DEEPCODE_NO_PLUGINS`, `DEEPCODE_HOME`, `DEEPCODE_AUTO_APPROVE`, `DEEPCODE_PRICE_INPUT` / `DEEPCODE_PRICE_CACHE_INPUT` / `DEEPCODE_PRICE_OUTPUT` (USD per 1M tokens for the cost estimate; defaults 0.28 / 0.028 / 0.42), `A2A_API_KEY`. Project instructions come from `DEEPCODE.md` in the working directory (and `~/.deepcode/DEEPCODE.md`) — see "Memory & DEEPCODE.md" below.

### Models on your computer (Ollama)

```bash
export DEEPCODE_API_URL=http://localhost:11434/v1/chat/completions
export DEEPCODE_MODEL=qwen2.5:3b      # a model with tool support that you have pulled
export DEEPCODE_CONTEXT_TOKENS=12000  # keep this below Ollama's context length
deepcode
```

In PowerShell, write `$env:DEEPCODE_MODEL = "qwen2.5:3b"` and so on. No API key is needed, the model costs nothing and your DeepSeek key is not sent to it. Web tools and plugins still reach the internet when you use them.

deepcode then uses small-model mode: a short prompt that lists your files, eight basic tools (plus any toolset you name in `DEEPCODE_TOOLSETS`), no thinking (`DEEPCODE_THINKING=check` turns it on for the final check and after a failed command; in our tests that took about 2.5 times as long and solved no more tasks), and help when the model writes a tool call as text, stops at a plan, repeats an edit, breaks a JavaScript or JSON file or drops an export. For JavaScript and TypeScript, reading a file also shows the files it imports, and before the model finishes it must check its changes against your request, broken imports and related tests. Edits and commands still ask first. Small models make many mistakes, and may say that something is done when it is wrong: check each diff. For a large local model, set `DEEPCODE_SMALL_MODEL=0` to get the full prompt and all tools.

**When it gets stuck.** If the tests keep failing, deepcode undoes the attempt, starts again from the same files, and after three attempts keeps the one with the fewest failing tests. It asks before it puts files back. If the model still gets no further and `DEEPSEEK_API_KEY` holds a real key, deepcode offers to hand the request over to DeepSeek. It asks every time, also with "always allow" on, because your request, the project instructions and the files the larger model reads then leave your computer and use your DeepSeek balance. One-shot runs (`-p`) never hand over. `DEEPCODE_HANDOVER=0` turns the offer off, `DEEPCODE_HANDOVER_MODEL` picks another DeepSeek model.

**Speed.** A local model spends most of its time writing, and it writes far faster when all of it is on the graphics card. While it is loaded, `ollama ps` should say `100% GPU`. If it does not, make a copy with a shorter context and ask for every layer on the card:

```
FROM qwen3:8b
PARAMETER num_ctx 6144
PARAMETER num_gpu 99
```

Save that as `Modelfile`, run `ollama create qwen3-8b-6k -f Modelfile`, and set `DEEPCODE_MODEL=qwen3-8b-6k` and `DEEPCODE_CONTEXT_TOKENS=5000`. On a 6 GB card this wrote 32 tokens a second, against 12 with 31 of 37 layers on the card. It needs about 5.7 GB of free graphics memory; if the model does not load, close other programs that use the card or lower `num_ctx`.

## The experience

- **Header & status** — compact banner (model, repo path, approval mode, plugins) and a subtle status line above the prompt (model · thinking mode · session tokens · `≈$` cost estimate · files changed). Each model step prints `↳ 1,200 in · 40 out · 12 thinking · ≈$0.0003 · 2.1s`.
- **Streaming with collapsible thinking** — the reasoning trace streams in a dim, bordered box with a live elapsed-time header; when thinking ends it collapses to `✦ Thought for 4.2s · 1,830 chars` (default `collapse`). Press **t** while thinking, or `/thinking keep`, to keep the full trace on screen; `/thinking quiet` shows only a spinner. The final reply renders as Markdown live (headings, bold/italic/code, lists, tables, blockquotes, syntax-highlighted fenced code boxes) with a bounded live region that commits finished lines to scrollback.
- **Readable tool cards** — reads/lists/searches are quiet one-line breadcrumbs (`◦ read_file src/app.ts · 64 lines ✓`). `edit_file`/`write_file` show a line-numbered, colour-coded diff preview inside a box with `+add −del` counts. `run_command` (and `cloud_cli`/`kubectl_cli`) puts the exact command in a highlighted box; output streams below and is capped for display while the model receives the full capped transcript.
- **Frictionless approvals** — writes, shell commands, diagram/plugin writes and A2A messages ask with single keys: `[y] apply/run · [n] reject · [a] always allow this tool this session · [e] edit/feedback` (feedback is sent back to the model so it can steer without restarting). Read-only tools run automatically.
- **Input** — raw-mode multi-line editor: Enter sends, **Ctrl+J** / **Shift+Enter** inserts a newline, bracketed-paste keeps lines, Up/Down browses persistent history (`~/.deepcode/history.jsonl`), Tab completes slash commands, Ctrl+A/E/U/K/W edit like a shell, Ctrl+L clears, Esc rejects at an approval prompt. **Ctrl+C** clears the current line, cancels the running turn (the session survives), or — pressed twice on an empty line — exits; Ctrl+D also exits.
- **Task memory** — the goal, a task checklist, your requests and the non-committed work are put into the system prompt by code at the start of each request of yours, so the agent keeps track across long tool loops, compaction and restarts (see "Memory & DEEPCODE.md"). A reminder nudges the model to use `task_list` when it has not; the status line shows `tasks 2/4`; `/task` shows or edits the list.
- **Resume** — conversations are saved after every step in `~/.deepcode/sessions` (the last 50 per folder), so a closed window loses nothing. `deepcode --continue` (`-c`) goes on with the last one of the folder, `deepcode --resume [id or words]` (`-r`) or `/resume` reopens an earlier one, and deepcode names the command when it ends. They hold what was said and read, including file contents and command output; only `sk-` keys are taken out. `DEEPCODE_NO_SESSIONS=1` switches saving off. One-shot runs are saved only when they go on with a saved conversation (`-p --continue`, `-p --resume <id>`; `session_id` in the JSON).
- **Slash commands** — `/help`, `/init` (write or improve DEEPCODE.md), `/clear` (conversation, counters, edit log, task memory), `/diff` (every change made this session, net diff per file), `/thinking [collapse|keep|quiet]`, `/task [show|add <title>|start|done|block|pending|cancel <id>|goal <text>|clear]`, `/cost`, `/plugins [list|enable <n>|disable <n>|trust|reload]`, `/exit`.

## Tools

deepcode is a coding agent first. A session starts with the core tools below plus any plugins you enable. The other built-in tools are grouped into toolsets that the model loads only when a task calls for them, so their definitions are not sent with an ordinary coding request. Preload a group with `DEEPCODE_TOOLSETS`, for example `core,plugins,web`.

Read-only/local tools run automatically; the confirm tools are `edit_file`, `write_file`, `move_code`, `rename_code`, `run_command`, `run_background`, `cloud_cli`, `kubectl_cli`, `drawio_create`, `mermaid_create`, `document_write`, `document_edit`, `a2a_send_message` (plus plugin tools unless they opt out).

**Core, always on**

| Area | Tools |
|---|---|
| Coding | `read_file`, `list_dir`, `search_files`, `edit_file` (exact unique string replace, keeps line endings and the byte order mark; refuses files that are not UTF-8), `write_file`, `move_code` and `rename_code` (move or rename a top-level function, class, constant or type of a JavaScript or TypeScript module and correct every import; they refuse what they cannot place with certainty, such as CommonJS, JSX or a local variable of the same name) — these file tools are confined to the working directory. `run_command` (streams output, timeout, kill tree on cancel) starts there but is not confined: an approved command runs with your permissions. `run_background` starts a long command that runs on, also after deepcode closes; `background_status` and `/jobs` show it |
| Task memory | `task_list` — persistent goal + checklist + request log in `.deepcode/tasks.json` (`show`, `set_goal`, `add`, `update`, `remove`, `clear`); put into the system prompt with a Non-committed work section (tasks in progress/pending/blocked, git status, files changed by deepcode). The section is omitted when the code is fresh (nothing pending, clean tree, no edits) |
| Plugins | `plugin_skill` (read plugin skills on demand) + tools from enabled plugins |

**Common extras, loaded on demand**

| Area | Tools |
|---|---|
| Web | `web_search` (DuckDuckGo HTML/Lite, no key), `web_fetch` (HTML→text, JSON pretty-printed, 40k cap; public addresses only) |
| Security & review | `code_review`, `security_scan` (secrets redacted, injection sinks, TLS off, weak hashes…), `dep_vuln_scan` (OSV.dev for npm `package.json`/`package-lock.json` + pinned `requirements.txt`), `header_audit` (HTTP security headers + cookie flags) |
| Documents | `document_read` (Word `.docx`/`.doc` → Markdown, Excel `.xlsx`/`.xls` → tables, PDF → text by page; opens locked files with their password; reads scanned pages with Windows' own OCR, or Tesseract + poppler elsewhere; shows PDF form values and comments; says what it could not show or what is damaged; text in PDF columns comes in the order the file draws it), `document_edit` (changes text in `.docx` and cells in `.xlsx` and keeps images, charts, styles and macros), `document_write` (Markdown → Word or PDF; rows → Excel with real numbers, dates and formulas). No npm dependencies. PDFs in scripts beyond Western European are printed by the installed Edge/Chrome/Chromium (`DEEPCODE_BROWSER` sets the path) |
| Data | `data_explore` — exploratory data analysis of CSV, TSV, Excel (`.xlsx`, `.xls`) and JSON tables, computed by code over all rows: types, missing values, duplicates, statistics, outliers, distributions, categories, correlations, links with a `target` column, data-quality warnings |
| UI & diagrams | `ui_guide` (design playbook), `color_tool` (scales, WCAG contrast, nearest accessible colour, semantic palettes), `font_search` (Google Fonts), `icon_search`/`icon_get` (Lucide), `drawio_create` (.drawio XML with layered layout), `mermaid_check`/`mermaid_create` |

<details>
<summary><b>Specialist toolsets, loaded on demand</b>: science, patents, maths and algorithms, compliance, cloud platforms, machine learning</summary>

| Area | Tools |
|---|---|
| Biology | `bio_search` / `bio_fetch` — PubMed, UniProt, RCSB PDB, PubChem, ClinicalTrials.gov |
| Ontology & taxonomy | `ontology_search` / `ontology_fetch` (EMBL-EBI OLS: GO, DOID, HP, MONDO, ChEBI, UBERON, EFO, MeSH…); `taxonomy_search` / `taxonomy_fetch` (NCBI Taxonomy lineage, GBIF) |
| Patents | `patent_search` / `patent_fetch` (Google Patents: hits with dates/assignee/inventor; title, abstract, claims, description) |
| Physics | `physics_search` (arXiv, INSPIRE-HEP, OpenAlex), `physics_constants` (NIST CODATA table) |
| Mathematics | `math_eval` (exact BigInt rationals: `2^100`, `nCr(52,5)`, `sqrt(2)`, trig/log), `oeis_search` |
| Algorithms | `algo_graph` (Dijkstra, topological sort, Kruskal MST, Tarjan SCC, components, BFS, DFS), `algo_string` (Levenshtein+alignment, LCS, KMP, palindrome, anagram, Z), `algo_number` (factorize ≤10^18, Miller-Rabin, sieve, divisors, totient, gcd/lcm/egcd, mod_pow) |
| Compliance | `gxp_guide` (Part 11, Annex 11, ALCOA+, GAMP 5/CSV, validation docs, deviations/CAPA/change control, audits, GCP/GMP/GDP/GVP/GLP), `gxp_rtm` (traceability matrix + gaps); `gdpr_guide`, `hipaa_guide`, `sox_guide` |
| Platforms | `veeva_guide`, `veeva_vql_lint`; `a2a_guide`, `a2a_agent_card`, `a2a_send_message` (JSON-RPC `message/send`); `cloud_guide` (AWS/Azure/GCP cheat-sheets), `cloud_cli` (`aws`/`az`/`gcloud`, no shell, approved); `palantir_guide`, `dataiku_guide`, `terraform_guide`, `pulumi_guide`, `kubernetes_guide`, `kubectl_cli` (approved) |
| ML & deep learning | `ml_metrics` (classification/regression, ROC AUC, log loss, Brier), `ml_split` (seeded, stratified, k-fold), `ml_guide`, `dl_architect` (task recipes), `dl_guide` (transformers, RAG, training, troubleshooting) |

</details>

## Plugins

Tools and skills can be loaded like plugins — put files in `~/.deepcode/plugins/` (user) or `<cwd>/.deepcode/plugins/` (project; overrides user scope by plugin name).

A plugin is a program. Plugins that come with a project are therefore **listed but not loaded** until you trust them: look at the files, then run `deepcode plugins trust` in the project (or `/plugins trust`). If a file in that folder changes, or the project is moved, you are asked again; files that a plugin loads from elsewhere in the project are not watched. Tools of project plugins always ask before they run.

```bash
node src/cli.ts plugins list
node src/cli.ts plugins install graphics      # bundled → ~/.deepcode/plugins
node src/cli.ts plugins install gpu
node src/cli.ts plugins install ./my.plugin.mjs --project
node src/cli.ts plugins disable gpu           # persisted in .deepcode/plugins.json for this project
node src/cli.ts plugins enable gpu
node src/cli.ts plugins remove gpu            # also: uninstall
node src/cli.ts plugins trust                 # load the plugins this project brings, as they are now (untrust: stop)
```

**Module plugin** (`name.plugin.mjs`, `.js` or `.ts`) default-exports:

```js
export default {
  name: 'myplugin',
  description: 'What it does',
  tools: [{
    name: 'word_count',                       // lowercase, digits, _; must not collide with built-ins
    description: 'Count words in a text string.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    confirm: false,                           // default true: ask every call (always true for project plugins)
    summarize: (args) => `count ${args.text.length} chars`,
    async execute(args, rt) {                 // rt: { cwd, signal, onOutput, store, ... }
      return { content: String(args.text.trim().split(/\s+/).length), display: 'word_count' };
    },
  }],
  skills: [{ name: 'my-skill', description: 'When to use…', body: 'Full guidance text…' }],
};
```

**Declarative command plugin** (`name.plugin.json`) — no JS needed; `{{arg}}` placeholders are substituted into argv and run with `execFile` (no shell):

```json
{ "name": "say", "description": "Echo helper",
  "tools": [{ "name": "say_text", "description": "Echo text through a script.",
              "parameters": { "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] },
              "command": ["node", "scripts/echo.mjs", "{{text}}"] }] }
```

Rules and behaviour:

- Plugin tools are normal tools; plugin tools default to `confirm: true`. Name collisions with built-ins or other plugins reject the whole plugin with a load error (other plugins still load).
- **Skills** are listed in the system prompt by name/description only; the model reads the full text on demand with `plugin_skill { name }`, so skill bodies never bloat the prompt.
- **Disabling drops everything**: a plugin listed in `.deepcode/plugins.json` `{"disabled": ["name"]}` is never imported (its code does not run) and its tools and skills are not registered or sent to the model. `/plugins disable <name>` does this live and persists it; `/plugins enable <name>` brings it back; `/plugins reload` re-scans the directories.

### Bundled plugins (`plugins/`, install with `deepcode plugins install <name>`)

- **graphics** — `svg_chart` (bar, line, area, pie, donut, scatter, sparkline; accessible standalone SVG with titles, ticks, gridlines, legend, light/dark themes), `ascii_chart` (bar/line/sparkline for terminals), skill `chart-craft`.
- **gpu** — `gpu_status` (nvidia-smi / rocm-smi / OS fallback), `gpu_fit` (deterministic VRAM estimate for weights + gradients + optimizer + activations with fit verdict and options), skill `gpu-tuning`.
- **rag** — `hyde_search` (HyDE retrieval: the model writes passages that would answer the question, and the real passages that resemble them come back with file and lines), `dspy_scaffold` (writes a DSPy starter project: a ReAct agent, a HyDE RAG program, evaluation and an optimizer run), skill `dspy-rag`. `hyde_search` matches words (BM25) and sends nothing anywhere. To match by meaning, set `DEEPCODE_EMBED_URL` (an OpenAI-compatible `/v1/embeddings` address, for example a local Ollama), `DEEPCODE_EMBED_MODEL` and, if needed, `DEEPCODE_EMBED_KEY`; the searched text is then sent to that address. Files whose name or folder suggests secrets are skipped, but a secret inside an ordinary file is not recognised.

## Memory & DEEPCODE.md

**Why:** DeepSeek flash (like most fast models) forgets the plan across long tool loops and loses earlier requests when the chat grows. deepcode does not rely on the model to remember — code keeps the memory and injects it every request.

- **Task memory (`task_list` → `.deepcode/tasks.json`)** — the agent records the goal (the first user message is auto-captured), remembers every user request, and tracks tasks (`pending` / `in_progress` / `done` / `blocked` / `cancelled`, with notes). The whole state is rendered by code into a **Task memory** block in the system prompt at the start of each request of yours and after compaction, so it survives both restarts and compaction. In between it stays the same, because DeepSeek bills unchanged text at a much lower price; the model sees changes in the `task_list` results.
- **Non-committed work** — the same block lists what is still outstanding: tasks in progress / pending / blocked, the git working-tree status (branch + uncommitted changes, cached 3 s, only when the directory is a git repo) and the files deepcode changed this session. When the code is fresh — everything done, clean tree, no edits — the section is omitted entirely so the prompt stays lean.
- **Reminders** — if a turn goes past its first tool round without touching `task_list`, a deterministic reminder is appended to the memory block (record the steps; mark what is in progress). A successful `task_list` call clears it for that turn.
- **Automatic context compaction** — when the last response's prompt-token count exceeds `DEEPCODE_CONTEXT_TOKENS` (default 64000, `DEEPCODE_CONTEXT_TOKENS` to change), older complete user turns are dropped from the chat (the UI prints `↻ context compacted: dropped N older messages…`); inside a single long turn, the oldest large tool outputs beyond the last four are trimmed. The goal, task list, request log, non-committed work and changed files stay in the memory block, so compacting never loses the task.
- **`/task`** — `/task` shows goal + checklist + stored file; `/task add <title>`, `/task start|done|block|pending|cancel <id>`, `/task goal <text>`, `/task clear` edit it by hand.

**DEEPCODE.md is the standard instruction file** — richer than `CLAUDE.md`, `GEMINI.md` or `AGENTS.md`:

- Sources, in order: `~/.deepcode/DEEPCODE.md` (user) → `<cwd>/DEEPCODE.md` (project) → only if there is no project `DEEPCODE.md`, the first of `AGENTS.md`, `CLAUDE.md`, `GEMINI.md` as a compatibility fallback. Re-read on every model request, so edits take effect mid-session.
- **Front matter** for settings (the project's file wins over yours; env vars and CLI flags win over both):
  ```markdown
  ---
  model: deepseek-flash
  thinking: enabled            # enabled | disabled
  reasoning_effort: high       # low | medium | high | max
  max_tokens: 16000
  max_iterations: 30
  context_tokens: 64000
  ---
  ```
- **`@import` lines** — a line that is just `@path` includes another file: relative to the importing file, `~/` for home, wildcards like `@docs/*.md`, nested to depth 4, cycle-safe, capped (24k characters per file, 60k in total; cuts are marked). A project's files can import only from inside the project; `~/.deepcode/DEEPCODE.md` from anywhere.
- **Placeholders and comments** — `{{cwd}}`, `{{home}}`, `{{date}}` are substituted; `<!-- … -->` comments are stripped before the model sees the text.
- The `deepcode` repository's own reference is `DEEPCODE.md`; its `CLAUDE.md` simply imports `@DEEPCODE.md`.

## Approvals, budget, MCP and traces

- **Approve part of the work:** `--approve-edits` allows file changes but not commands; `--allowed-commands "pytest,git diff"` allows commands that start with these words. A command with `&&`, a pipe, a redirect or a variable always asks. `--no-approve-edits` and `--no-approve-shell` ask even with `--auto-approve`.
- **Budget:** `--max-budget-usd 0.50` stops a turn once its estimated cost reaches the amount (status `budget_exceeded`). The step that crosses the line is still paid for.
- **MCP servers:** listed in `~/.deepcode/mcp.json` or a file given with `--mcp-config` (`{"mcpServers": {"name": {"command": "...", "args": []}}}`, or `"url"` for HTTP). A project's own `mcp.json` is ignored until you pass `--trust-mcp`, because it can start programs. `--no-mcp` turns all of them off. Their tools ask first, unless a server you configured yourself marks a tool as read-only.
- **Events:** `--stream-json` prints one JSON event per line as the work goes on. `--rpc-stdio` also lets the calling program supply tools and answer approvals; the Python SDK uses it.
- **Traces:** `DEEPCODE_OTEL_FILE` (JSON lines) or `DEEPCODE_OTEL_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP) receive OpenTelemetry spans with timings, tokens and cost, but not your prompts. Nothing is sent unless you set one.

Also as environment variables: `DEEPCODE_APPROVE_EDITS`, `DEEPCODE_APPROVE_SHELL`, `DEEPCODE_ALLOWED_COMMANDS`, `DEEPCODE_MAX_BUDGET_USD`, `DEEPCODE_MCP_CONFIG`, `DEEPCODE_TRUST_MCP`, `DEEPCODE_NO_MCP`.

## Python SDK — `deepseek-deepcode` (PyPI-installable)

`sdk/python/` packages the SDK together with the Node CLI (`node/`), so `pip install deepseek-deepcode` is all you need (plus Node 22.18+ and `DEEPSEEK_API_KEY`):

```python
from deepseek_deepcode import DeepCode

dc = DeepCode(cwd="/path/to/repo")
res = dc.run("Fix the failing test and run the suite", auto_approve=True)
print(res.text, res.edits, res.usage, res.cost_usd)
```

Build it with `python scripts/sync_node.py && python -m build` from `sdk/python/`. See `sdk/python/README.md`. `dc.run()` shells out to the bundled CLI with `-p --json`; without `auto_approve=True` writes and shell commands are refused.

## Architecture

```
src/
  cli.ts          arg parsing, `plugins` subcommand, headless/auto-headless modes
  app.ts          interactive session: live thinking box, live Markdown, cards, approvals, slash commands
  agent.ts        turn loop: stream → tool calls → approval policy → results → repeat (cancellation-safe history)
  llm.ts          DeepSeek SSE client: reasoning_content + content + tool-call deltas, usage, retries, 400 fallbacks
  editor.ts       raw-mode multi-line line editor (history, paste, cursor, Tab completion, Ctrl+C semantics)
  term.ts         key-sequence parser + Terminal (raw mode, bracketed paste)
  live.ts         LiveRegion: bounded-height live redraw with commit-to-scrollback
  markdown.ts     streaming-tolerant Markdown renderer + syntax highlighting + tables
  diff.ts         LCS line diff, hunks, stats
  ui.ts           banner, status, thinking boxes, diff cards, command cards, approval line, help
  ansi.ts         colour/SGR, display width, ANSI-aware wrap/truncate
  tasks.ts        task memory (goal, tasks, request log) + memory-block renderer (goal, checklist, non-committed work)
  gitinfo.ts      git status summary for the Non-committed work section (cached, read-only, never throws)
  cp1252.ts       Windows-1252 text, decoded the same on every Node version
  proc.ts         finds and runs other programs: PATH lookup outside the project, output capture, stopping process trees
  plugins.ts      plugin discovery, trust,/validation/registration, runtime enable/disable, install/remove
  prompt.ts       system prompt + DEEPCODE.md loader (front matter, @imports, placeholders, AGENTS/CLAUDE/GEMINI fallback)
  config.ts       env config        usage.ts  token/cost accounting        history.ts  input history
  tools/          registry.ts (dynamic registration, plugin_skill), types.ts, fs-tools.ts, shell.ts,
                  task-tool.ts, web.ts, bio.ts, patent.ts, physics.ts, math.ts, algo.ts, ontology.ts,
                  taxonomy.ts, gxp.ts, compliance.ts, review.ts, secaudit.ts, ui-tools.ts, drawio.ts, mermaid.ts,
                  documents.ts, eda.ts, veeva.ts, a2a.ts, cloud.ts, enterprise.ts, ml.ts, deeplearning.ts, net.ts
  office/         Word, Excel and PDF readers and writers (docx, xlsx, legacy .doc/.xls, pdf-*), in-place editing (edit.ts), decryption (cfb.ts), browser PDF + OCR (system.ts)
plugins/          bundled plugins: graphics.plugin.mjs, gpu.plugin.mjs, rag.plugin.mjs
tests/            114 tests (node --test): documents, data, render, diff, task memory + DEEPCODE.md, tools, LLM SSE, agent loop, editor, plugins, safety, e2e CLI
DEEPCODE.md       the standard reference (deepcode's own instruction file; CLAUDE.md imports it)
sdk/python/       deepseek-deepcode (pyproject, bundled node CLI, tests)
```

## Tests

```bash
npm test            # node --test "tests/*.test.ts"  (114 tests, no network)
npm run typecheck   # tsc --noEmit (devDependencies: typescript, @types/node)
```

Coverage: ANSI width/wrapping, diff correctness, Markdown rendering, task memory (store, tool, injection, nudge, goal capture, compaction, tool-output trimming, git status, fresh-code omission), DEEPCODE.md loading (front matter, `@import` cycle safety, placeholders, fallbacks, env overrides), file/shell/tool logic across every domain tool, plugin loading/disabling/collisions, SSE streaming + retries, agent approval and cancel flow, broken and cut-off replies, untrusted projects, damaged files and unusual encodings, the editor state machine, LiveRegion, and an end-to-end CLI run against a local mock DeepSeek SSE server (spawns the real CLI with plugins, streams thinking + a tool call, approves an edit, checks the JSON result and the file change).

## Safety notes

- File tools are confined to the working directory: no `../`, no absolute paths outside it, and no links that lead out of it. `cloud_cli`, `kubectl_cli` and `run_command` use the user's own CLI credentials; `cloud_cli`/`kubectl_cli` use an argument array with no shell, and every such call is shown and must be approved.
- Commands that only show something inside the project (`dir`, `type`, `ls`, `cat`, `grep`, `git status`, `git log`, `git diff` and a few more, with known options) run without asking, also in one-shot runs. Paths outside the project, redirections, variables, programs that the project brings and repositories whose settings start programs always ask. `DEEPCODE_ASK_ALWAYS=1` asks every time.
- `run_command` runs through the platform shell (`cmd.exe` on Windows; override with `DEEPCODE_SHELL`) and kills the process tree on timeout or cancel.
- Secret findings in `security_scan`/`code_review` are redacted before they reach the model; `a2a_send_message` gets its token from `A2A_API_KEY` unless an explicit authorization header is supplied.
- deepcode is not a sandbox. A command or plugin you approve runs with your rights and can reach everything you can.
- Commands and plugins do not get `DEEPSEEK_API_KEY` or `A2A_API_KEY` (unless `DEEPCODE_PASS_KEYS=1`). Programs such as git are never started from the project folder, and git runs no command named in the project's own settings.
- `web_fetch`, `header_audit` and `a2a_agent_card` run without approval and so open only public addresses. The address is checked just before each request; a hostile name server that changes its answer in that moment is not covered.
- Text from files, web pages and commands is shown with control characters made visible, so it cannot hide or fake what is on screen. It can still try to talk the model into something: read each approval.
- Plugins are code: module plugins run with full Node permissions when they load. Install or trust only files you have checked; disabled and untrusted plugins are not imported.
- `--auto-approve` skips all approvals — use only in sandboxes or tests.
- The cost estimate uses DeepSeek's reported token counts and configurable price defaults; the API billing is authoritative.

## Landing page

`site/index.html` is a self-contained page with no build step: open it directly, or run `python -m http.server` in `site/`. A push to `main` that changes `site/` deploys it to [GitHub Pages](https://ganeshmantravadi19.github.io/deepseek-deepcode/) through `.github/workflows/pages.yml`. `site/artifact.html` is the same page without the outer HTML skeleton, for claude.ai artifacts. Neither is in the npm package.
