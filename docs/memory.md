# Memory and DEEPCODE.md

**Why:** DeepSeek flash (like most fast models) forgets the plan across long tool loops and loses earlier requests when the chat grows. deepcode does not rely on the model to remember — code keeps the memory and injects it every request.

- **Task memory (`task_list` → `.deepcode/tasks.json`)** — the agent records the goal (the first user message is auto-captured), remembers every user request, and tracks tasks (`pending` / `in_progress` / `done` / `blocked` / `cancelled`, with notes). The whole state is rendered by code into a **Task memory** block in the system prompt at the start of each request of yours and after compaction, so it survives both restarts and compaction. In between it stays the same, because DeepSeek bills unchanged text at a much lower price; the model sees changes in the `task_list` results.
- **Non-committed work** — the same block lists what is still outstanding: tasks in progress / pending / blocked, the git working-tree status (branch + uncommitted changes, cached 3 s, only when the directory is a git repo) and the files deepcode changed this session. When the code is fresh — everything done, clean tree, no edits — the section is omitted entirely so the prompt stays lean.
- **Reminders** — if a turn goes past its first tool round without touching `task_list`, a deterministic reminder is appended to the memory block (record the steps; mark what is in progress). A successful `task_list` call clears it for that turn.
- **Automatic context compaction** — when the last response's prompt-token count exceeds `DEEPCODE_CONTEXT_TOKENS` (default 64000, `DEEPCODE_CONTEXT_TOKENS` to change), older complete user turns are dropped from the chat (the UI prints `↻ context compacted: dropped N older messages…`); inside a single long turn, the oldest large tool outputs beyond the last four are trimmed. The goal, task list, request log, non-committed work and changed files stay in the memory block, so compacting never loses the task.
- **`/task`** — `/task` shows goal + checklist + stored file; `/task add <title>`, `/task start|done|block|pending|cancel <id>`, `/task goal <text>`, `/task clear` edit it by hand.

## DEEPCODE.md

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

[Back to the README](../README.md)
