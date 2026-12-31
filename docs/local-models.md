# Models on your computer (Ollama)

```bash
export DEEPCODE_API_URL=http://localhost:11434/v1/chat/completions
export DEEPCODE_MODEL=qwen2.5:3b      # a model with tool support that you have pulled
export DEEPCODE_CONTEXT_TOKENS=12000  # keep this below Ollama's context length
deepcode
```

In PowerShell, write `$env:DEEPCODE_MODEL = "qwen2.5:3b"` and so on. No API key is needed, the model costs nothing and your DeepSeek key is not sent to it. Web tools and plugins still reach the internet when you use them.

deepcode then uses small-model mode: a short prompt that lists your files, eight basic tools (plus any toolset you name in `DEEPCODE_TOOLSETS`), no thinking (`DEEPCODE_THINKING=check` turns it on for the final check and after a failed command; in our tests that took about 2.5 times as long and solved no more tasks), and help when the model writes a tool call as text, stops at a plan, repeats an edit, breaks a JavaScript or JSON file or drops an export. For JavaScript and TypeScript, reading a file also shows the files it imports, and before the model finishes it must check its changes against your request, broken imports and related tests. Edits and commands still ask first. Small models make many mistakes, and may say that something is done when it is wrong: check each diff. For a large local model, set `DEEPCODE_SMALL_MODEL=0` to get the full prompt and all tools.

**When it gets stuck.** If the tests keep failing, deepcode undoes the attempt, starts again from the same files, and after three attempts keeps the one with the fewest failing tests. It asks before it puts files back. If the model still gets no further and `DEEPSEEK_API_KEY` holds a real key, deepcode offers to hand the request over to DeepSeek. It asks every time, also with "always allow" on, because your request, the project instructions and the files the larger model reads then leave your computer and use your DeepSeek balance. One-shot runs (`-p`) never hand over. `DEEPCODE_HANDOVER=0` turns the offer off, `DEEPCODE_HANDOVER_MODEL` picks another DeepSeek model.

**Speed.** A local model spends most of its time writing, and it writes far faster when all of it is on the graphics card. While it is loaded, `ollama ps` should say `100% GPU`. If it does not, make a copy with a shorter context and ask for every layer on the card:

```
FROM qwen3:8b
PARAMETER num_ctx 6144
PARAMETER num_gpu 99
```

Save that as `Modelfile`, run `ollama create qwen3-8b-6k -f Modelfile`, and set `DEEPCODE_MODEL=qwen3-8b-6k` and `DEEPCODE_CONTEXT_TOKENS=5000`. On a 6 GB card this wrote 32 tokens a second, against 12 with 31 of 37 layers on the card. It needs about 5.7 GB of free graphics memory; if the model does not load, close other programs that use the card or lower `num_ctx`.

[Back to the README](../README.md)
