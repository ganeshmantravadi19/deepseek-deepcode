# Changelog

All notable changes to `deepseek-deepcode` are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project adheres to [Semantic Versioning](https://semver.org/).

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

[1.0.0]: https://github.com/ganeshmantravadi19/deepseek-deepcode/releases/tag/v1.0.0
