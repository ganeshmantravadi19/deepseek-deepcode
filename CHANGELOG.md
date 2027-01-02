# Changelog

<!-- markdownlint-disable MD024 -->

All notable changes to `deepseek-deepcode` are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.5.0] — 2027-01-02

### Added

- Use real websites and phones: `deepcode mcp add playwright`, `edge`, `chrome` or `phone` sets up the MCP servers of Microsoft, Google and Mobile Next, each with a fixed version and usage statistics switched off. The browser has a window and a profile of its own.
- MCP servers can start only when a task needs them (`"start": "when-needed"`), so a browser costs nothing until it is used.
- "Always allow" for a tool that opens an address holds for that website only, and for a tool that uses a phone, for that phone only. Reading a phone's screen asks first.
- The website shows browser and phone use, the work modes and the newer commands, and links to the code and guides.

### Fixed

- MCP servers that start with `npx` work on Windows.
- A picture from an MCP server is saved as a file instead of being sent to the model as thousands of characters.
- Cap MCP stdio and HTTP response buffering at 8 MiB so a server cannot grow DeepCode's memory use without bound.
- `edit_file` and `write_file` detect concurrent changes and use atomic replacement inside the workspace.
- Bound model API error and streaming response sizes to prevent unbounded buffering.

### Security
- An MCP server can no longer let its own tools run without asking by calling them read-only. Only `"confirm": false` in your own settings does that. This also holds in the Python kit.
- A project's `DEEPCODE.md` can lower the `max_budget_usd` and `max_iterations` of your own `~/.deepcode/DEEPCODE.md`, but no longer raise them or switch them off.
- Files that usually hold passwords or keys (`.env`, `.npmrc`, private keys and others) are read only after you agree, and searching passes them over. Once one has been read, also by a command or a helper, the web tools ask too, until the session ends. "Always allow" holds for that one file.
- `security_scan` and `code_review` also hide keys that stand without quotation marks.
- Add a pinned CodeQL workflow and an npm advisory audit to scheduled and change-triggered GitHub checks.

## [1.4.0] — 2027-01-02

### Added

- Keep typing while deepcode works: Enter lets a message wait, and waiting messages are sent one by one when the running request is finished. Up takes the last one back. After Ctrl+C or an error they return to the input line, unsent. Text being typed never answers an approval question.
- `/mcp` shows the MCP servers, their tools and what went wrong; `/mcp reload` reads the files again, `/mcp trust` starts the servers a project brings, for this session. deepcode now says at the start when a project brings some.
- A menu opens when you type `/` (commands) or `@` (files). Shift+Tab changes between asking first, accepting edits and planning only.
- `/plan`, `/undo`, `/btw` (a question on the side, also while deepcode works), `/compact`, `/context`, `/model`, `/effort`, `/bg`, `/open`, `/hooks`, `!command`, and your own commands from `commands/*.md`.
- Pages and web apps: `artifact_create` makes a page that works on its own, `page_check` tries a page in your browser and reports what breaks.
- Claude Code and Antigravity, in both directions: `/claude`, `/agy` and the tools `claude_code` and `antigravity` ask them; `deepcode mcp-serve` lets them hand work to deepcode.
- `sub_agent`: a second agent looks something up and returns only its answer. `powershell`: PowerShell scripts.
- Hooks in `~/.deepcode/hooks.json`.
- Training language models: `train_check`, `train_data` and `train_status` check the computer, the examples and the runs.
- What Claude Code was not allowed to do is now listed with its answer.

### Changed

- Older messages are now replaced by a summary that the model writes, which costs one more request; `DEEPCODE_AUTO_COMPACT=drop` only drops them, as before.
- Approval questions are a list with arrow keys; `y`, `a`, `n` and `e` still work. Enter now takes the marked answer.
- `/help` is shorter; `/help tools` lists the tools.
- Ctrl+T, not `t`, keeps the thinking trace on screen, because letters now go to the next message.

## [1.3.1] — 2027-01-01

Documentation only; the program is the same as 1.3.0.

### Documentation

- The README is a short start page. The details have pages of their own in `docs/`, which the npm package now includes, and all settings are in one table.

### Fixed

- The safety notes said that plugins cannot see your API keys. Module plugins (`.plugin.mjs`, `.js`, `.ts`) run inside deepcode and can read them, so install only plugins you trust.

## [1.3.0] — 2027-01-01

### Added

- MCP servers, over standard input or HTTP: `~/.deepcode/mcp.json`, `--mcp-config`, and a project's `mcp.json` with `--trust-mcp`.
- Finer approvals: `--approve-edits`, `--approve-shell`, their `--no-` forms, and `--allowed-commands`.
- `--max-budget-usd` stops a turn at an estimated cost (status `budget_exceeded`); also `max_budget_usd` in the front matter of `DEEPCODE.md`.
- `--stream-json` prints events as they happen; `--rpc-stdio` lets a calling program supply tools and answer approvals.
- OpenTelemetry spans to a file or an OTLP address, only when one is set.
- Python SDK: `stream()`, `arun()`, Python functions as tools, MCP servers, approval callbacks, hooks, and a small engine in Python that takes over where no suitable Node.js is installed.
- `scripts/build-binary.mjs`, an untested experiment that packs deepcode into one program file.

## [1.2.0] — 2026-12-29

### Added

- `deepcode --continue` goes on with the last conversation in a folder; `deepcode --resume [id]` and `/resume` reopen an earlier one. Conversations are saved after every step in `~/.deepcode/sessions`, so a closed window loses nothing. `DEEPCODE_NO_SESSIONS=1` switches saving off.
- `run_background` starts a command that runs on for as long as it needs, such as a training run; `background_status` and `/jobs` show it. The model is told when it ends.
- `search_files` finds files and folders by name (`names: true`).
- `move_code` and `rename_code` move or rename a function, class, constant or type of a JavaScript or TypeScript module and correct every import in one step.
- Local models: when tests keep failing, up to three attempts from the same files; the one with the fewest failing tests stays.
- Local models: when one gets stuck and a real `DEEPSEEK_API_KEY` is set, deepcode offers to hand the request over to DeepSeek. It asks every time.
- `/init` writes or improves `DEEPCODE.md`, the project guide.
- A notice at the start when `DEEPSEEK_API_KEY` is still example text, with the command that saves a real key.

### Changed

- Commands that only show something of the project, such as `dir`, `type`, `git status` or `git log`, run without asking. Anything else still asks, also when in doubt. `DEEPCODE_ASK_ALWAYS=1` brings the question back.
- The system prompt, with the task list, stays the same during a request. Before, every change of the task list made DeepSeek bill the whole conversation again at the uncached price.
- Of the finished tasks, only the last five are sent to the model.
- At the step limit (`DEEPCODE_MAX_ITERATIONS`) deepcode asks whether to go on, with the tasks done and the cost so far. If not, and in one-shot runs, the model says what is done and what is open instead of just stopping.
- When an inline Python or Node script fails over its quoting, the model is told to write it to a file.
- Command output on screen is shortened to its first six and last four lines; the model still gets all of it.
- Boxes share one width, the approval question is shorter and goes away once answered, and other keys get a hint.
- deepcode answers greetings directly and no longer picks up tasks from an earlier session unless asked.

### Fixed

- Saved requests were cut at 300 characters, so a longer one was partly lost once the chat was compacted. The last three are now kept up to 4,000 characters, with `sk-` keys left out.
- A reminder from deepcode counted as a request of the user when the chat was compacted, so the real request could be dropped.
- Local models: a name that a changed file uses without importing it is reported, and such work is no longer called done. Code that is deleted before it stands elsewhere is pointed to `move_code`.
- A local model that repeated the same step, often because it was done, ran on to the step limit. It is now asked for its answer.
- `node --test` passed without running anything when deepcode itself was started from a Node test.
- The screen stood still while a command ran and while the model worked on its next step. Both now show a running time, and Python scripts show their output at once.

## [1.1.0] — 2026-12-29

### Added

- Node 22.18 and later are supported, for the CLI and the Python SDK. Before, Node 24 was required.
- Optional plugin `rag`: HyDE retrieval over project files (`hyde_search`) and a DSPy starter project (`dspy_scaffold`). Install with `deepcode plugins install rag`.
- Models on your computer, for example with Ollama: no API key is needed, and a small-model mode uses a short prompt, few tools, recovers tool calls written as text and warns the model when an edit breaks a JavaScript or JSON file or drops an export. Reading a JavaScript or TypeScript file also shows the files it imports, and changes are checked before the model finishes (`DEEPCODE_THINKING=check` lets it think for that step). `DEEPCODE_SMALL_MODEL` turns it on or off.

### Fixed

- The cursor in the input line stood two columns too far left; it is now right after the typed text.
- The README said that `run_command` is confined to the working directory. It starts there, but an approved command runs with your permissions.

## [1.0.1] — 2026-12-24

Security and reliability release. Everyone should update.

### Security

- Plugins that come with a project no longer run when you open it. They are listed and load only after `deepcode plugins trust`; any change in the plugin folder ends the trust. Their tools always ask.
- Programs such as git are never started from the project folder, and git no longer runs commands named in the project's own settings.
- Links inside the project can no longer lead file tools out of it, and a project's `DEEPCODE.md` can import only files inside the project.
- `web_fetch`, `header_audit` and `a2a_agent_card` open only public addresses, also after a redirect (`DEEPCODE_ALLOW_PRIVATE_URLS=1` lifts this).
- Commands and plugins no longer see `DEEPSEEK_API_KEY` or `A2A_API_KEY` (`DEEPCODE_PASS_KEYS=1` lifts this).
- Approval prompts show the whole change, command or message; control characters are made visible. `a2a_send_message` sends only to the server you approved.

### Fixed

- Word: replacing several matches in one paragraph could damage the file. Changed files are now checked before they are saved.
- `edit_file` damaged files that are not UTF-8, and changed line endings in files that mix them.
- Replies that break off, are cut at the token limit or carry an error were reported as finished. They now give the status `incomplete` or `error` and exit code 1, and tool calls from a cut-off reply are not run.
- Reasoning is sent back in later turns, as DeepSeek requires when tools are used.
- A request is no longer repeated after part of the answer has arrived, and a silent connection is given up (`DEEPCODE_TIMEOUT`).
- One-shot runs use their own prompt as the goal, not that of an earlier run.
- Task memory survives two deepcode processes at once, damaged files and read-only folders.
- `run_command`: time limits work when a command leaves something running; multi-line commands on `cmd.exe` are refused instead of half-run; letters outside ASCII arrive intact.
- `search_files` says what it did not search and stops expressions that never end; very long lines can be read.
- `data_explore`: formulas without a result, decimal commas, unclosed quotes, UTF-16 and columns that are mostly one value. `ml_metrics`: missing values, mixed label types, unknown positive labels.
- Excel durations, Word text boxes, symbols, list letters and fractions, PDF form values and comments; damaged ZIP and PDF parts are reported.
- Esc rejects at the approval prompt. `-C` and `-m` without a value are errors, `--json` always prints JSON, `-` adds standard input to the prompt.
- Python SDK: long prompts on Windows, UTF-8 output, timeouts that stop running commands, a clear message for old Node versions, and the licence file in the package. `auto_approve=False` can no longer be overridden by the environment.

### Changed

- `RunResult.ok` is true only for `done`; `check=True` raises for every other status.
- Exit code 1 when the step limit is reached.

## [1.0.0] — 2026-12-24

First stable release of deepcode as the `deepseek-deepcode` package (command: `deepcode`).

### Added

- Interactive terminal UI with streamed thinking, live Markdown, coloured diff approvals and single-key `[y] [n] [a] [e]` prompts.
- Slash commands with a live hint while you type.
- Persistent task memory injected into every request, with automatic context compaction.
- 65 built-in tools, grouped into toolsets that load on demand.
- Word, Excel and PDF reading, editing and writing, and exploratory data analysis.
- Plugin system, with bundled `graphics` and `gpu` plugins.
- `DEEPCODE.md` instruction format with `AGENTS.md`/`CLAUDE.md`/`GEMINI.md` fallback.
- Python SDK (`deepseek-deepcode` on PyPI) bundling the same CLI.

[1.5.0]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.5.0
[1.4.0]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.4.0
[1.3.1]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.3.1
[1.3.0]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.3.0
[1.2.0]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.2.0
[1.1.0]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.1.0
[1.0.1]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.0.1
[1.0.0]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.0.0
