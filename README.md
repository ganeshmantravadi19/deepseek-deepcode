# deepcode

A coding agent for the terminal, powered by DeepSeek. It reads your code, edits files and runs commands, and asks before it writes a file or runs a command that could change something.

[Website](https://ganeshmantravadi19.github.io/deepseek-deepcode/) · [Python SDK](sdk/python/README.md) · [Changelog](CHANGELOG.md)

## Start

You need [Node](https://nodejs.org/) 22.18 or newer (but not 23.0 to 23.5; `node --version` shows yours) and a [DeepSeek key](https://platform.deepseek.com/api_keys). For a model on your own computer you need no key: see [local models](docs/local-models.md).

```bash
npm install -g deepseek-deepcode
export DEEPSEEK_API_KEY=sk-...               # PowerShell: $env:DEEPSEEK_API_KEY = "sk-..."
deepcode                                     # run it inside your project
```

```
  ╭─ ◆ deepcode v1.5.0 ────────────────────────────────────────────────╮
  │ deepseek-flash · thinking on · DeepSeek                             │
  │ C:\Users\you\project                                                │
  │ asks before changes & commands · /help commands · Ctrl+C …         │
  │ ⬡ plugins: graphics (svg_chart, ascii_chart, skill chart-craft) …  │
  ╰─────────────────────────────────────────────────────────────────────╯
  deepseek-flash · thinking collapse · session 12.4k tok · ≈$0.0041 · 2 files changed
  ❯ fix the failing test in src/parser.ts
```

The package is called `deepseek-deepcode`, on npm and on PyPI, because `deepcode` on npm is an unrelated package. The command is `deepcode`.

| Command | What it does |
| --- | --- |
| `deepcode "explain this repo"` | Starts with a first request |
| `deepcode --continue` | Goes on with the last conversation in this folder |
| `deepcode -p "fix the tests"` | One request without the interactive screen, for scripts |
| `deepcode plugins install graphics` | Adds a bundled plugin (also `gpu`, `rag`) |

## What it does

- **Works on code.** It finds, reads, edits, moves and renames code, runs your tests, and shows every change as a diff first.
- **Asks first.** You see every change and command and choose from a list. Shift+Tab lets edits through, or only plans; `/undo` takes changes back. You can allow only edits or only certain commands, and set a [cost limit](docs/approvals.md).
- **Remembers the task.** Code, not the model, keeps the goal, the checklist and your requests, also after a restart.
- **Follows your project's rules** in `DEEPCODE.md`, or in `AGENTS.md`, `CLAUDE.md` or `GEMINI.md`.
- **Brings more tools when needed:** web, Word, Excel and PDF files, data analysis, security checks, diagrams, plugins and MCP servers.
- **Makes pages and web apps** and tries them in your browser before it says that they work.
- **Uses websites and phones:** `deepcode mcp add playwright`, `edge`, `chrome` or `phone` connects [a browser or a phone](docs/approvals.md) to it.
- **Works with Claude Code and Antigravity:** [each can ask the other](docs/other-agents.md).
- **Runs from Python** with the [SDK](sdk/python/README.md): `pip install deepseek-deepcode`.

It has no npm dependencies.

## Folders

| Folder | What is in it |
| --- | --- |
| `src/` | The program, TypeScript that Node runs without a build step |
| `plugins/` | The bundled plugins |
| `sdk/python/` | The Python SDK |
| `tests/` | All tests. None uses the network or your key |
| `docs/` | The pages below |
| `site/` | The website |
| `scripts/` | Version check, screen demo and an experiment that packs everything into one file |

## Read more

- Use it: [screen, options and settings](docs/usage.md), [tools](docs/tools.md), [plugins](docs/plugins.md), [memory and DEEPCODE.md](docs/memory.md)
- Control it: [approvals, hooks, budget, MCP servers and traces](docs/approvals.md), [safety](docs/safety.md)
- Other ways to run it: [with Claude Code and Antigravity](docs/other-agents.md), [local models](docs/local-models.md), [Python SDK](sdk/python/README.md)
- Work on it: [development](docs/development.md), [DEEPCODE.md](DEEPCODE.md), [security policy](SECURITY.md)

## Known limits

- It is not a sandbox. What you approve runs with your rights, so read each approval.
- Models make mistakes. Check the diff before you accept it; small local models need the most care.
- The cost is an estimate from token counts. Your DeepSeek bill is what counts.

[MIT license](LICENSE)
