# Plugins

Tools and skills can be loaded like plugins — put files in `~/.deepcode/plugins/` (user) or `<cwd>/.deepcode/plugins/` (project; overrides user scope by plugin name).

A plugin is a program, and a module plugin can read your API keys. Plugins that come with a project are therefore **listed but not loaded** until you trust them: look at the files, then run `deepcode plugins trust` in the project (or `/plugins trust`). If a file in that folder changes, or the project is moved, you are asked again; files that a plugin loads from elsewhere in the project are not watched. Tools of project plugins always ask before they run.

```bash
deepcode plugins list
deepcode plugins install graphics      # bundled → ~/.deepcode/plugins
deepcode plugins install gpu
deepcode plugins install ./my.plugin.mjs --project
deepcode plugins disable gpu           # persisted in .deepcode/plugins.json for this project
deepcode plugins enable gpu
deepcode plugins remove gpu            # also: uninstall
deepcode plugins trust                 # load the plugins this project brings, as they are now (untrust: stop)
```

**Module plugin** (`name.plugin.mjs`, `.js` or `.ts`) default-exports:

```js
export default {
  name: 'myplugin',
  description: 'What it does',
  tools: [{
    name: 'word_count',                       // lowercase, digits, _; must not collide with built-ins
    description: 'Count words in a text string.',
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    confirm: false,                           // default true: ask every call (always true for project plugins)
    summarize: (args) => `count ${args.text.length} chars`,
    async execute(args, rt) {                 // rt: { cwd, signal, onOutput, store, ... }
      return { content: String(args.text.trim().split(/\s+/).length), display: 'word_count' };
    },
  }],
  skills: [{ name: 'my-skill', description: 'When to use…', body: 'Full guidance text…' }],
};
```

**Declarative command plugin** (`name.plugin.json`) — no JS needed; `{{arg}}` placeholders are substituted into argv and run with `execFile` (no shell):

```json
{ "name": "say", "description": "Echo helper",
  "tools": [{ "name": "say_text", "description": "Echo text through a script.",
              "parameters": { "type": "object", "properties": { "text": { "type": "string" } }, "required": ["text"] },
              "command": ["node", "scripts/echo.mjs", "{{text}}"] }] }
```

Rules and behaviour:

- Plugin tools are normal tools; plugin tools default to `confirm: true`. Name collisions with built-ins or other plugins reject the whole plugin with a load error (other plugins still load).
- **Skills** are listed in the system prompt by name/description only; the model reads the full text on demand with `plugin_skill { name }`, so skill bodies never bloat the prompt.
- **Disabling drops everything**: a plugin listed in `.deepcode/plugins.json` `{"disabled": ["name"]}` is never imported (its code does not run) and its tools and skills are not registered or sent to the model. `/plugins disable <name>` does this live and persists it; `/plugins enable <name>` brings it back; `/plugins reload` re-scans the directories.

## Bundled plugins (`plugins/`, install with `deepcode plugins install <name>`)

- **graphics** — `svg_chart` (bar, line, area, pie, donut, scatter, sparkline; accessible standalone SVG with titles, ticks, gridlines, legend, light/dark themes), `ascii_chart` (bar/line/sparkline for terminals), skill `chart-craft`.
- **gpu** — `gpu_status` (nvidia-smi / rocm-smi / OS fallback), `gpu_fit` (deterministic VRAM estimate for weights + gradients + optimizer + activations with fit verdict and options), skill `gpu-tuning`.
- **rag** — `hyde_search` (HyDE retrieval: the model writes passages that would answer the question, and the real passages that resemble them come back with file and lines), `dspy_scaffold` (writes a DSPy starter project: a ReAct agent, a HyDE RAG program, evaluation and an optimizer run), skill `dspy-rag`. `hyde_search` matches words (BM25) and sends nothing anywhere. To match by meaning, set `DEEPCODE_EMBED_URL` (an OpenAI-compatible `/v1/embeddings` address, for example a local Ollama), `DEEPCODE_EMBED_MODEL` and, if needed, `DEEPCODE_EMBED_KEY`; the searched text is then sent to that address. Files whose name or folder suggests secrets are skipped, but a secret inside an ordinary file is not recognised.

[Back to the README](../README.md)
