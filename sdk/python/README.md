# deepseek-deepcode (Python SDK)

Drive **deepcode** — the zero-dependency DeepSeek terminal coding agent — from Python.
The package bundles the Node CLI (`src/` + `plugins/`), so the only prerequisites are:

- Python 3.9+
- Node.js 22.18+ (not 23.0 to 23.5) on `PATH` (the CLI is plain TypeScript with zero npm dependencies)
- `DEEPSEEK_API_KEY` in the environment (or passed as `api_key=`)

```bash
# from a built wheel (offline)
pip install dist/deepseek_deepcode-1.1.0-py3-none-any.whl

# or from the package folder in editable mode
cd deepseek-deepcode/sdk/python && python scripts/sync_node.py && pip install -e .

# or from PyPI
pip install deepseek-deepcode
```

Source: <https://github.com/ganeshmantravadi19/deepseek-deepcode>

## Quick start

```python
from deepseek_deepcode import DeepCode

dc = DeepCode(cwd="/path/to/repo")          # DEEPSEEK_API_KEY comes from the environment
result = dc.run("Find why tests/test_math.py fails and fix it", auto_approve=True)
print(result.status)        # "done"
print(result.text)          # final assistant reply
print(result.edits)         # files changed this run
print(result.tool_names)    # tool calls made (read_file, edit_file, run_command, ...)
print(result.usage)         # token usage reported by DeepSeek
print(result.cost_usd)      # estimated cost in USD

print(dc.ask("Summarise this repository"))  # convenience: just the reply text
```

Without `auto_approve=True`, file writes and shell commands are refused by the agent
(it is told the user rejected them), so the run is read-only; `DEEPCODE_AUTO_APPROVE` in your shell is
ignored. Pass `auto_approve=True`
only in trusted, sandboxed automation where the agent may edit files and run commands
unattended. You can also pass `api_key="..."`, `model="deepseek-flash"`,
`plugins=False`, `env={...}`, `timeout=600`, `cli="/path/to/src/cli.ts"`,
`node="/path/to/node"`, `extra_args=[...]` (more CLI options, passed on as they are).

## Result object

| Field | Meaning |
|---|---|
| `status` | `done`, `incomplete` (reply cut off or withheld), `limit` (hit `DEEPCODE_MAX_ITERATIONS`), `cancelled`, or `error`; `ok` is true only for `done` |
| `text` | final assistant message |
| `tools` | list of `{name, arguments, ok, display, result}` for every tool call |
| `edits` | working-directory-relative paths written/edited this run |
| `usage` | `prompt_tokens`, `completion_tokens`, `reasoning_tokens`, `cache_hit_tokens`, `cache_miss_tokens` |
| `cost_usd` | estimated cost from the token counts and price env vars |
| `model`, `turns`, `error`, `raw` | model id, number of user turns, error text, full JSON |

`dc.run(..., check=True)` raises `DeepCodeError` unless the status is `done`.

## CLI

```bash
deepseek-deepcode "Explain this codebase" --cwd . --json
deepseek-deepcode --auto-approve "Add a README section about deployment"
deepseek-deepcode                         # launches the interactive TUI
```

## How it works

`dc.run(prompt)` executes:

```
node <bundled>/node/src/cli.ts -p --json --cwd <cwd> [--model M] [--auto-approve] [--no-plugins]
```

with the prompt on standard input, and parses the single JSON object printed to stdout. Set `DEEPCODE_CLI` to use a
different checkout of the Node CLI instead of the bundled copy.

## Environment

- `DEEPSEEK_API_KEY` (required), `DEEPCODE_MODEL`, `DEEPCODE_THINKING`, `DEEPCODE_MAX_TOKENS`, `DEEPCODE_MAX_ITERATIONS`
- `DEEPCODE_API_URL` (e.g. a proxy or mock endpoint), `DEEPCODE_PRICE_*` for cost estimates
- `DEEPCODE_NODE`, `DEEPCODE_CLI`, `DEEPCODE_HOME` (history and user plugins), `DEEPCODE_NO_PLUGINS=1`
- `DEEPCODE_TIMEOUT` (seconds without data before a request counts as lost), `DEEPCODE_PASS_KEYS`, `DEEPCODE_ALLOW_PRIVATE_URLS`
- `A2A_API_KEY` for the `a2a_send_message` tool

## Plugins

The SDK bundles the `graphics` (SVG/ASCII charts + chart-craft skill) and `gpu`
(GPU status, GPU memory fit estimator + gpu-tuning skill) plugins. Install them for
the CLI with `deepcode plugins install graphics` / `deepcode plugins install gpu`, or
place `*.plugin.{mjs,json}` files in `~/.deepcode/plugins` or `<cwd>/.deepcode/plugins`
(the latter load only after `deepcode plugins trust`).
Disable a plugin for a project with `.deepcode/plugins.json` (`{"disabled": ["gpu"]}`).

## Development

```bash
python scripts/sync_node.py     # copy ../../src, ../../plugins, package.json into the package
PYTHONPATH=src python -m unittest discover -s tests -v
python -m pip install build && python -m build      # wheel + sdist in dist/
```
