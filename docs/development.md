# Working on deepcode

[DEEPCODE.md](../DEEPCODE.md) is the full reference for the code and its rules. `main` only accepts pull requests.

## Install from source

```powershell
git clone https://github.com/ganeshmantravadi19/deepseek-deepcode.git
cd deepseek-deepcode
npm ci --ignore-scripts                      # TypeScript, for the build only

# From the checkout
npm run build                                # dist/cli.js is the bin (Node cannot strip types inside node_modules)
npm install -g .
npm link                                     # or, for development: symlink the checkout (rebuild after edits)

# Or from a packed tarball
npm pack                                     # builds dist/ + runs checks (prepack), then makes deepseek-deepcode-<version>.tgz
npm install -g .\deepseek-deepcode-<version>.tgz

# Or let the helper script do it (checks → pack → global install → verify)
.\install.ps1                                # Windows PowerShell
./install.sh                                 # macOS / Linux / Git Bash
```

From a checkout without installing: `node src/cli.ts …` works identically.

`scripts/build-binary.mjs` is an experiment that packs deepcode into one program file; it has not been tested.

The Python package is built with `python scripts/sync_node.py && python -m build` in `sdk/python/`. It bundles the CLI: `dc.run()` starts it with `-p --json`.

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
  plugins.ts      plugin discovery, trust, validation/registration, runtime enable/disable, install/remove
  prompt.ts       system prompt + DEEPCODE.md loader (front matter, @imports, placeholders, AGENTS/CLAUDE/GEMINI fallback)
  policy.ts       which tool calls need approval        readonly.ts  commands that only look and run without asking
  mcp.ts          MCP servers over standard input or HTTP
  mcp-presets.ts  ready-made browser and phone servers (`deepcode mcp add`), each with a fixed version
  rpc.ts          --rpc-stdio: tools and approvals from the calling program
  telemetry.ts    OpenTelemetry spans to a file or an address
  small.ts        small-model mode for models on this computer
  sessions.ts     saved conversations        jobs.ts  commands in the background        theme.ts  colours
  config.ts       env config        usage.ts  token/cost accounting        history.ts  input history
  tools/          registry.ts (dynamic registration, plugin_skill), types.ts, fs-tools.ts, refactor.ts (move and rename), shell.ts,
                  task-tool.ts, web.ts, bio.ts, patent.ts, physics.ts, math.ts, algo.ts, ontology.ts,
                  taxonomy.ts, gxp.ts, compliance.ts, review.ts, secaudit.ts, ui-tools.ts, drawio.ts, mermaid.ts,
                  documents.ts, eda.ts, veeva.ts, a2a.ts, cloud.ts, enterprise.ts, ml.ts, deeplearning.ts, net.ts
  office/         Word, Excel and PDF readers and writers (docx, xlsx, legacy .doc/.xls, pdf-*), in-place editing (edit.ts), decryption (cfb.ts), browser PDF + OCR (system.ts)
plugins/          bundled plugins: graphics.plugin.mjs, gpu.plugin.mjs, rag.plugin.mjs
tests/            node --test: documents, data, render, diff, task memory + DEEPCODE.md, tools, LLM SSE, agent loop, editor, plugins, safety, e2e CLI
docs/             the pages the README links to
DEEPCODE.md       the standard reference (deepcode's own instruction file; CLAUDE.md imports it)
site/             the website
scripts/          version check, site check (+ artifact sync), screen demo, single-file build (experiment)
sdk/python/       deepseek-deepcode (pyproject, bundled node CLI, tests)
```

## Tests

```bash
npm test            # node --test "tests/*.test.ts"  (no network)
npm run typecheck   # tsc --noEmit (devDependencies: typescript, @types/node)
```

Coverage: ANSI width/wrapping, diff correctness, Markdown rendering, task memory (store, tool, injection, nudge, goal capture, compaction, tool-output trimming, git status, fresh-code omission), DEEPCODE.md loading (front matter, `@import` cycle safety, placeholders, fallbacks, env overrides), file/shell/tool logic across every domain tool, plugin loading/disabling/collisions, SSE streaming + retries, agent approval and cancel flow, broken and cut-off replies, untrusted projects, damaged files and unusual encodings, the editor state machine, LiveRegion, and an end-to-end CLI run against a local mock DeepSeek SSE server (spawns the real CLI with plugins, streams thinking + a tool call, approves an edit, checks the JSON result and the file change).

## Releases

GitHub Actions publishes to npm and PyPI from a version tag. The steps are in [DEEPCODE.md](../DEEPCODE.md).

## Website

`site/index.html` is a self-contained page with no build step: open it directly, or run `python -m http.server` in `site/`. A push to `main` that changes `site/` deploys it to [GitHub Pages](https://ganeshmantravadi19.github.io/deepseek-deepcode/) through `.github/workflows/pages.yml`. `site/artifact.html` is the same page without the outer HTML skeleton, for claude.ai artifacts. Neither is in the npm package.

`npm run check:site` (also run by `npm run check` and therefore by CI and `npm pack`) compares the page with the code it describes: the tool count in the heading and the tool catalogue against `src/tools/registry.ts`, every bundled plugin with its tools and skills against `plugins/`, copy buttons against the commands they sit beside, the install package names, the minimum Node version, `#anchors`, aria references and the depth rail, remote assets (Google Fonts only) and key-like strings. It also fails when `site/artifact.html` differs from `site/index.html` from `<style>` onward. The workflow for a change:

1. Edit `site/index.html` (the page and its inline CSS/JS; the demo in the hero is an interactive script at the bottom).
2. `node scripts/check-site.mjs --sync` copies the page into `site/artifact.html`, keeping its claude.ai head. Commit both files.
3. Look at the result in a browser: open `site/index.html`, or run `page_check` on it (deepcode's own tool) to check for script errors, overflow on a phone and the interactive keys `y`/`n`/`a`/`e`.
4. `npm run check:site` must pass. Adding or removing a tool means updating the heading number (written as words, e.g. "Seventy-nine") and the catalogue row in the same change; adding a bundled plugin means adding its line with its tool and skill names.

[Back to the README](../README.md)
