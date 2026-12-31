# Approvals, budget, MCP servers and traces

- **Approve part of the work:** `--approve-edits` allows file changes but not commands; `--allowed-commands "pytest,git diff"` allows commands that start with these words. A command with `&&`, a pipe, a redirect or a variable always asks. `--no-approve-edits` and `--no-approve-shell` ask even with `--auto-approve`.
- **Budget:** `--max-budget-usd 0.50` stops a turn once its estimated cost reaches the amount (status `budget_exceeded`). The step that crosses the line is still paid for.
- **MCP servers:** listed in `~/.deepcode/mcp.json` or a file given with `--mcp-config` (`{"mcpServers": {"name": {"command": "...", "args": []}}}`, or `"url"` for HTTP). A project's own `mcp.json` is ignored until you pass `--trust-mcp`, because it can start programs. `--no-mcp` turns all of them off. Their tools ask first, unless a server you configured yourself marks a tool as read-only.
- **Events:** `--stream-json` prints one JSON event per line as the work goes on. `--rpc-stdio` also lets the calling program supply tools and answer approvals; the Python SDK uses it.
- **Traces:** `DEEPCODE_OTEL_FILE` (JSON lines) or `DEEPCODE_OTEL_ENDPOINT` / `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP) receive OpenTelemetry spans with timings, tokens and cost, but not your prompts. Nothing is sent unless you set one.

Also as environment variables: `DEEPCODE_APPROVE_EDITS`, `DEEPCODE_APPROVE_SHELL`, `DEEPCODE_ALLOWED_COMMANDS`, `DEEPCODE_MAX_BUDGET_USD`, `DEEPCODE_MCP_CONFIG`, `DEEPCODE_TRUST_MCP`, `DEEPCODE_NO_MCP`.

[Back to the README](../README.md)
