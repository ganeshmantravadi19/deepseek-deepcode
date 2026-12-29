# Changelog

All notable changes to `deepseek-deepcode` are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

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

[1.1.0]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.1.0
[1.0.1]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.0.1
[1.0.0]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.0.0
