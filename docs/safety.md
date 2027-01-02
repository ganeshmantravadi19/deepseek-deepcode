# Safety

- File tools are confined to the working directory: no `../`, no absolute paths outside it, and no links that lead out of it. `cloud_cli`, `kubectl_cli` and `run_command` use the user's own CLI credentials; `cloud_cli`/`kubectl_cli` use an argument array with no shell, and every such call is shown and must be approved.
- Commands that only show something inside the project (`dir`, `type`, `ls`, `cat`, `grep`, `git status`, `git log`, `git diff` and a few more, with known options) run without asking, also in one-shot runs. Paths outside the project, redirections, variables, programs that the project brings and repositories whose settings start programs always ask. `DEEPCODE_ASK_ALWAYS=1` asks every time.
- `run_command` runs through the platform shell (`cmd.exe` on Windows; override with `DEEPCODE_SHELL`) and kills the process tree on timeout or cancel.
- Secret findings in `security_scan`/`code_review` are redacted before they reach the model; `a2a_send_message` gets its token from `A2A_API_KEY` unless an explicit authorization header is supplied.
- deepcode is not a sandbox. A command or plugin you approve runs with your rights and can reach everything you can.
- Commands, command plugins (`.plugin.json`) and MCP servers are started without `DEEPSEEK_API_KEY` and `A2A_API_KEY` (unless `DEEPCODE_PASS_KEYS=1`). Module plugins (`.plugin.mjs`, `.js`, `.ts`) run inside deepcode and can read both keys. Programs such as git are never started from the project folder, and git runs no command named in the project's own settings.
- Files that usually hold passwords or keys, known by their name (`.env`, `.npmrc`, `.git-credentials`, `id_rsa`, `*.pem`, `*.key` and others, not `.env.example`), are read only after you agree, also through `type` or `cat`; `search_files` passes them over. After one has been read, `web_fetch`, `web_search`, `header_audit` and `a2a_agent_card` ask as well, until deepcode is closed; a session that is resumed starts without this. A command you approve that names such a file counts as reading it. "Always allow" holds for that one file. Secrets in files with other names are not recognised, and `git diff` or `git log -p` can show secrets that were committed.
- `web_fetch`, `header_audit` and `a2a_agent_card` run without approval and so open only public addresses, unless you set `DEEPCODE_ALLOW_PRIVATE_URLS=1`, which lifts this for all three. The address is checked just before each request; a hostile name server that changes its answer in that moment is not covered.
- Text from files, web pages and commands is shown with control characters made visible, so it cannot hide or fake what is on screen. It can still try to talk the model into something: read each approval.
- Plugins are code: module plugins run with full Node permissions when they load. Install or trust only files you have checked; disabled and untrusted plugins are not imported.
- `--auto-approve` skips all approvals — use only in sandboxes or tests.
- The cost estimate uses DeepSeek's reported token counts and configurable price defaults; the API billing is authoritative.

To report a security problem, see [SECURITY.md](../SECURITY.md).

[Back to the README](../README.md)
