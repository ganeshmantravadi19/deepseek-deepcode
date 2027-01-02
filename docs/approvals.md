# Approvals, hooks, budget, MCP servers and traces

- **Approve part of the work:** `--approve-edits` allows file changes but not commands; `--allowed-commands "pytest,git diff"` allows commands that start with these words. A command with `&&`, a pipe, a redirect or a variable always asks. `--no-approve-edits` and `--no-approve-shell` ask even with `--auto-approve`.
- **PowerShell** has a tool of its own and always asks, unless commands are allowed as a whole (`--approve-shell`).
- **Hooks:** your own commands at fixed points of the work, in `~/.deepcode/hooks.json`, in the form Claude Code uses:

  ```json
  {"hooks": {"PreToolUse": [{"matcher": "run_command|powershell", "hooks": [{"type": "command", "command": "node C:/tools/check.mjs"}]}]}}
  ```

  Events: `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Stop`. Each command gets JSON on standard input. Exit code 2 blocks the request or the tool, or sends the model on at `Stop` (at most three times), and its output is the reason. What it prints with exit code 0 goes to the model, and `matcher` is a pattern for the tool name. A hook can only forbid, never approve. If a `PreToolUse` hook does not start or takes longer than `timeout` (60 seconds), the tool is refused; if the file is damaged, nothing runs. Hooks of a project are not read. `/hooks` shows yours.
- **Budget:** `--max-budget-usd 0.50` stops a turn once its estimated cost reaches the amount (status `budget_exceeded`). The step that crosses the line is still paid for.
- **MCP servers:** listed in `~/.deepcode/mcp.json` or a file given with `--mcp-config` (`{"mcpServers": {"name": {"command": "...", "args": []}}}`, or `"url"` for HTTP). A project's own `mcp.json` is ignored until you pass `--trust-mcp` or type `/mcp trust`, because it can start programs; `/mcp` shows what it would run, and that trust ends with the session. `/mcp` also lists connected servers, their tools and what went wrong, and `/mcp reload` reads the files again. `--no-mcp` turns all of them off. MCP tools ask first by default; remote `readOnlyHint` metadata cannot waive approval. A user or explicit MCP config can set server-level `"confirm": false` to allow its tools without prompts. Project MCP tools always ask.
- **Events:** `--stream-json` prints one JSON event per line as the work goes on. `--rpc-stdio` also lets the calling program supply tools and answer approvals; the Python SDK uses it.
- **Traces:** `DEEPCODE_OTEL_FILE` (JSON lines) or `DEEPCODE_OTEL_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP) receive OpenTelemetry spans with timings, tokens and cost, but not your prompts. Nothing is sent unless you set one.

Also as environment variables: `DEEPCODE_APPROVE_EDITS`, `DEEPCODE_APPROVE_SHELL`, `DEEPCODE_ALLOWED_COMMANDS`, `DEEPCODE_MAX_BUDGET_USD`, `DEEPCODE_MCP_CONFIG`, `DEEPCODE_TRUST_MCP`, `DEEPCODE_NO_MCP`.

[Back to the README](../README.md)
