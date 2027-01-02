# Using deepcode

## Start it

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

## On screen

- **Header & status** — compact banner (model, repo path, approval mode, plugins) and a subtle status line above the prompt (model · thinking mode · session tokens · `≈$` cost estimate · files changed). Each model step prints `↳ 1,200 in · 40 out · 12 thinking · ≈$0.0003 · 2.1s`.
- **Streaming with collapsible thinking** — the reasoning trace streams in a dim, bordered box with a live elapsed-time header; when thinking ends it collapses to `✦ Thought for 4.2s · 1,830 chars` (default `collapse`). Press **Ctrl+T** while thinking, or `/thinking keep`, to keep the full trace on screen; `/thinking quiet` shows only a spinner. The final reply renders as Markdown live (headings, bold/italic/code, lists, tables, blockquotes, syntax-highlighted fenced code boxes) with a bounded live region that commits finished lines to scrollback.
- **Readable tool cards** — reads/lists/searches are quiet one-line breadcrumbs (`◦ read_file src/app.ts · 64 lines ✓`). `edit_file`/`write_file` show a line-numbered, colour-coded diff preview inside a box with `+add −del` counts. `run_command` (and `cloud_cli`/`kubectl_cli`) puts the exact command in a highlighted box; output streams below and is capped for display while the model receives the full capped transcript.
- **Approvals** — before a change or a command, deepcode shows it and asks: yes · yes, and do not ask again for this tool in this session · no · no, and say what to do instead. Choose with the arrow keys and Enter, or press `y`, `a`, `n` or `e`. Tools that only read run by themselves.
- **Three ways to work** — **Shift+Tab** changes between them, and the input line shows which one is on: ask first, *accepts edits* (file changes go through, commands still ask), and *plan only* (deepcode looks and plans; nothing changes until you agree to the plan). `/plan <request>` does the last one once.
- **Menus** — `/` opens the list of commands and `@` the files of the project: arrow keys choose, Tab takes over, and for a command Enter runs it.
- **Your own commands** — `!npm test` runs at once, without a question, and the model sees its output with your next message. `/bg <command>` starts one that runs on in the background. `@src/app.ts` in a message points the model to that file.
- **On the side** — `/btw <question>` is answered from what the model knows so far, also in the middle of a request, and is not kept in the conversation. It costs as much as any other request.
- **Undo** — `/undo` puts back the files that deepcode's file tools changed in the last request, all or none; again for the one before. What commands did is not undone, and files changed since are left alone.
- **Context** — the status line shows how full it is. `/context` shows what fills it and lets you choose the size at which older messages are replaced by a summary (the default, which costs one more request), dropped, or left alone. `/compact [what to keep]` summarises at once. To keep a choice, put `context_tokens:` and `auto_compact:` into `~/.deepcode/DEEPCODE.md`.
- **Model** — `/model` and `/effort` change the model and how much it thinks, for this session.
- **Pages and web apps** — ask for a page, dashboard or small app, and deepcode makes one file in `artifacts/` that works without the network; `/open <name>` shows it. Pages and web apps are tried in your installed browser (`page_check`): it clicks, fills in fields, and reports script errors, missing files and pages too wide for a phone.
- **Other websites, and phones** — `/mcp add playwright` (or `edge`, `chrome`, `phone`) sets up a browser in a window of its own, or an Android or iPhone app; see [approvals](approvals.md). Then just ask: "open example.com and …".
- **Your own slash commands** — a text in `.deepcode/commands/<name>.md` (project) or `~/.deepcode/commands/` (everywhere) becomes `/<name>`; `$ARGUMENTS` stands for what you type after it.
- **Input** — raw-mode multi-line editor: Enter sends, **Ctrl+J** / **Shift+Enter** inserts a newline, bracketed-paste keeps lines, Up/Down browses persistent history (`~/.deepcode/history.jsonl`), Tab completes slash commands, Ctrl+A/E/U/K/W edit like a shell, Ctrl+L clears, Esc rejects at an approval prompt. **Ctrl+C** clears the current line, cancels the running turn (the session survives), or — pressed twice on an empty line — exits; Ctrl+D also exits.
- **Waiting messages** — keep typing while deepcode works. **Enter** lets a message wait, and waiting ones are sent one by one, in order, once the running request is finished; slash commands can wait too. They stand below the running work. **Up** takes the last one back to change it, **Esc** clears what you are typing. After Ctrl+C or an error nothing is sent by itself: the messages go back into the input line. Text you are typing never answers an approval question: finish it with Enter or Esc first.
- **Task memory** — the goal, a task checklist, your requests and the non-committed work are put into the system prompt by code at the start of each request of yours, so the agent keeps track across long tool loops, compaction and restarts (see [Memory and DEEPCODE.md](memory.md)). A reminder nudges the model to use `task_list` when it has not; the status line shows `tasks 2/4`; `/task` shows or edits the list.
- **Resume** — conversations are saved after every step in `~/.deepcode/sessions` (the last 50 per folder), so a closed window loses nothing. `deepcode --continue` (`-c`) goes on with the last one of the folder, `deepcode --resume [id or words]` (`-r`) or `/resume` reopens an earlier one, and deepcode names the command when it ends. They hold what was said and read, including file contents and command output; only `sk-` keys are taken out. `DEEPCODE_NO_SESSIONS=1` switches saving off. One-shot runs are saved only when they go on with a saved conversation (`-p --continue`, `-p --resume <id>`; `session_id` in the JSON).
- **Slash commands** — `/help` explains them, and `/help tools` lists what the model can use.

## Options

| Option | What it does |
| --- | --- |
| `-p`, `--print` | One request, print the final reply, end |
| `--json` | With `-p`: one JSON object with status, text, tools, edits, usage and cost |
| `--stream-json` | With `-p`: one JSON event per line while it works |
| `--rpc-stdio` | Lets the calling program supply tools and answer approvals |
| `-c`, `--continue` | Go on with the last conversation in this folder |
| `-r`, `--resume [id or words]` | Reopen an earlier conversation |
| `-y`, `--auto-approve` | Skip all approvals. Only for sandboxes and tests |
| `--approve-edits`, `--no-approve-edits` | Allow file changes, or always ask |
| `--approve-shell`, `--no-approve-shell` | Allow commands, or always ask |
| `--allowed-commands <list>` | Allow commands that start with these words, such as `"pytest,git diff"` |
| `--max-budget-usd <usd>` | Stop the turn at this estimated cost |
| `--mcp-config <path>`, `--trust-mcp`, `--no-mcp` | [MCP servers](approvals.md) |
| `-C`, `--cwd <dir>` | Work in this folder |
| `-m`, `--model <id>` | Model to use |
| `--no-plugins`, `--no-color` | Without plugins, without colour |
| `-h`, `--help`, `-v`, `--version` | Help, version |

Exit codes of one-shot runs: 0 finished, 1 error or unfinished (cut off, step limit, budget cap), 2 wrong usage, 130 cancelled. The JSON `status` is `done`, `incomplete`, `limit`, `budget_exceeded`, `cancelled` or `error`.

## Settings

All are environment variables. Some can also stand in [DEEPCODE.md](memory.md).

| Variable | Default | What it does |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | | Your key. Required, except for a model on this computer |
| `DEEPCODE_MODEL` | `deepseek-flash` | Model |
| `DEEPCODE_THINKING` | `enabled`; `disabled` in small-model mode | `enabled` or `disabled`; `check` for [local models](local-models.md) |
| `DEEPCODE_REASONING_EFFORT` | `low` | `low`, `medium`, `high` or `max` |
| `DEEPCODE_MAX_TOKENS` | 16000 | Longest reply |
| `DEEPCODE_MAX_ITERATIONS` | 30 | Model steps in one turn |
| `DEEPCODE_CONTEXT_TOKENS` | 64000 | Prompt size at which older messages are compacted |
| `DEEPCODE_AUTO_COMPACT` | `summary`; `drop` in small-model mode | How: `summary`, `drop` or `off` |
| `DEEPCODE_TOOLSETS` | `core,plugins`; `core` in small-model mode | [Tool groups](tools.md) to load at the start; `all` for everything. Others load on demand via the `load_tools` tool |
| `DEEPCODE_TIMEOUT` | 120 | Seconds without any data before a request counts as lost |
| `DEEPCODE_API_URL` | DeepSeek | Another address, such as Ollama. `DEEPSEEK_API_URL` works too |
| `DEEPCODE_SMALL_MODEL` | on for local models | `1` or `0`: small-model mode |
| `DEEPCODE_HANDOVER`, `DEEPCODE_HANDOVER_MODEL`, `DEEPCODE_HANDOVER_URL` | | Handing a stuck local model's work to DeepSeek: `0` turns the offer off; another model; another address |
| `DEEPCODE_AUTO_APPROVE` | | `1` is the same as `--auto-approve` |
| `DEEPCODE_ASK_ALWAYS` | | `1` asks before every command, also those that only look |
| `DEEPCODE_APPROVE_EDITS`, `DEEPCODE_APPROVE_SHELL`, `DEEPCODE_ALLOWED_COMMANDS`, `DEEPCODE_MAX_BUDGET_USD` | | Same as the [options](approvals.md) |
| `DEEPCODE_MCP_CONFIG`, `DEEPCODE_TRUST_MCP`, `DEEPCODE_NO_MCP` | | Same as the [options](approvals.md) |
| `DEEPCODE_OTEL_FILE`, `DEEPCODE_OTEL_ENDPOINT`, `OTEL_EXPORTER_OTLP_ENDPOINT` | | Where [traces](approvals.md) go. `OTEL_EXPORTER_OTLP_HEADERS` adds headers |
| `DEEPCODE_HOME` | `~/.deepcode` | Folder for history, conversations, your plugins and instructions |
| `DEEPCODE_NO_SESSIONS` | | `1` does not save conversations |
| `DEEPCODE_NO_PLUGINS` | | `1` loads no plugins |
| `DEEPCODE_SHELL` | `cmd.exe` or `/bin/sh` | Shell for commands |
| `DEEPCODE_BROWSER` | | Browser that tries pages and prints PDFs in non-Western scripts |
| `DEEPCODE_CLAUDE_MODEL` | | Model that `/claude` asks for, such as `sonnet` |
| `DEEPCODE_PASS_KEYS` | | `1` gives deepcode's own API keys to commands, command plugins and MCP servers too, see [safety](safety.md) |
| `DEEPCODE_ALLOW_PRIVATE_URLS` | | `1` lets web tools open local addresses |
| `DEEPCODE_PRICE_INPUT`, `DEEPCODE_PRICE_CACHE_INPUT`, `DEEPCODE_PRICE_OUTPUT` | 0.28, 0.028, 0.42 | USD per 1M tokens for the cost estimate; 0 for local models |
| `DEEPCODE_EMBED_URL`, `DEEPCODE_EMBED_MODEL`, `DEEPCODE_EMBED_KEY` | | Search by meaning in the [rag plugin](plugins.md) |
| `A2A_API_KEY` | | Token for the `a2a_send_message` tool |

The [Python SDK](../sdk/python/README.md) also reads `DEEPCODE_BACKEND`, `DEEPCODE_NODE` and `DEEPCODE_CLI`.

[Back to the README](../README.md)
