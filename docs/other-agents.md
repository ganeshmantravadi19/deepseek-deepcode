# With Claude Code and Antigravity

It works in both directions. Each program keeps its own account: Claude Code talks to Anthropic, Antigravity to Google, deepcode to DeepSeek.

## deepcode asks them

Install [Claude Code](https://code.claude.com/docs) or [Antigravity](https://antigravity.google) and sign in there once. Then, in deepcode:

- `/claude <question>` or `/agy <question>` asks at once. They read the project and answer, and deepcode sees the answer with your next message.
- Or say it in a request, such as "let Claude review this change". deepcode then asks you before each call, because what they read goes to Anthropic or Google and uses your account there.

They run no commands. They change files only if the model asks for that and you approve it; `/undo` does not cover those changes. deepcode starts Claude Code without the settings and MCP servers of the project, and only against Anthropic itself: a redirection to another service is removed or refused.

If Claude Code is not allowed to do something, deepcode shows what was blocked and leaves the decision to you. It does not send another model after the same thing.

## They hand work to deepcode

```
claude mcp add deepcode -- deepcode mcp-serve            # Claude Code
claude mcp add deepcode -- cmd /c deepcode mcp-serve     # Claude Code on Windows
agy mcp add deepcode deepcode mcp-serve                  # Antigravity
```

They then have a tool `deepcode`: a task goes in, and the answer, the changed files, what was refused and the cost come back. `DEEPSEEK_API_KEY` must be set where they run. By default deepcode only reads there. You decide how much more it may do, by adding [options](approvals.md) at the end, such as `--approve-edits`, `--allowed-commands "npm test"` or `--max-budget-usd 0.50`; the calling program cannot change that.

[Back to the README](../README.md)
