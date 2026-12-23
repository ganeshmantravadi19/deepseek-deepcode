#!/usr/bin/env node
/**
 * deepcode CLI entry point.
 *
 * Interactive:      deepcode [initial prompt]
 * One-shot:         deepcode -p "prompt"  |  echo "prompt" | deepcode  |  deepcode -p --json "prompt"
 */
import fs from 'node:fs';
import path from 'node:path';
import { App } from './app.ts';
import { initColor, setColorEnabled } from './ansi.ts';
import { loadConfig } from './config.ts';
import { bundledPluginDir, describePlugin, installPlugin, loadPlugins, readDisabled, removePlugin, writeDisabled } from './plugins.ts';
import { applyInstructionOverrides } from './prompt.ts';
import { VERSION, errorLines } from './ui.ts';

const HELP = `deepcode ${VERSION} — DeepSeek terminal coding agent

Usage:
  deepcode                     interactive session in the current directory
  deepcode "fix the tests"     interactive session; first prompt sent immediately
  deepcode -p "prompt"         one-shot: run one prompt, print the reply, exit
  echo "prompt" | deepcode     one-shot from piped stdin
  deepcode -p --json "prompt"  one-shot with a JSON result (for scripts and SDKs)
  deepcode plugins <cmd>       plugins: list | install <name|file> | remove <name> | enable <name> | disable <name>

Options:
  -p, --print            non-interactive single turn
      --json             with --print: emit one JSON object (text, tool_calls, usage, cost_usd, edits)
      --auto-approve     skip approval prompts for writes/shell commands (dangerous; for scripts/tests)
  -C, --cwd <dir>        working directory (default: current directory)
  -m, --model <model>    model id (default: deepseek-flash)
      --no-plugins       do not load plugins (tools/skills from ~/.deepcode/plugins and .deepcode/plugins)
      --no-color         disable ANSI colour
  -h, --help             show this help
  -v, --version          print version

Environment:
  DEEPSEEK_API_KEY          required — create one at https://platform.deepseek.com/api_keys
  DEEPCODE_MODEL            default deepseek-flash
  DEEPCODE_THINKING         enabled (default) | disabled
  DEEPCODE_REASONING_EFFORT low (default) | high | max
  DEEPCODE_MAX_TOKENS       default 16000
  DEEPCODE_MAX_ITERATIONS   default 30
  DEEPCODE_API_URL          default https://api.deepseek.com/chat/completions
  DEEPCODE_SHELL            shell used by run_command (default: cmd.exe on Windows, /bin/sh elsewhere)
  DEEPCODE_AUTO_APPROVE     "1" behaves like --auto-approve
  DEEPCODE_NO_PLUGINS       "1" behaves like --no-plugins
  DEEPCODE_PRICE_INPUT / DEEPCODE_PRICE_CACHE_INPUT / DEEPCODE_PRICE_OUTPUT
                            USD per 1M tokens for the cost estimate
  A2A_API_KEY               optional bearer token used by a2a_send_message
`;

interface CliArgs {
  help: boolean;
  version: boolean;
  print: boolean;
  json: boolean;
  autoApprove: boolean;
  noColor: boolean;
  noPlugins: boolean;
  cwd?: string;
  model?: string;
  prompt?: string;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = { help: false, version: false, print: false, json: false, autoApprove: false, noColor: false, noPlugins: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '-v' || a === '--version') out.version = true;
    else if (a === '-p' || a === '--print') out.print = true;
    else if (a === '--json') out.json = true;
    else if (a === '--auto-approve' || a === '--yes' || a === '-y') out.autoApprove = true;
    else if (a === '--no-color') out.noColor = true;
    else if (a === '--no-plugins') out.noPlugins = true;
    else if (a === '-C' || a === '--cwd') out.cwd = argv[++i];
    else if (a.startsWith('--cwd=')) out.cwd = a.slice('--cwd='.length);
    else if (a === '-m' || a === '--model') out.model = argv[++i];
    else if (a.startsWith('--model=')) out.model = a.slice('--model='.length);
    else if (a.startsWith('-') && a !== '-') {
      process.stderr.write(`deepcode: unknown option ${a} (try --help)\n`);
      process.exit(2);
    } else positional.push(a);
  }
  if (positional.length) out.prompt = positional.join(' ');
  return out;
}

async function readStdin(): Promise<string> {
  const chunks: string[] = [];
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) chunks.push(chunk as string);
  return chunks.join('');
}

async function pluginsCommand(argv: string[]): Promise<void> {
  const cwd = process.cwd();
  const project = argv.includes('--project');
  const rest = argv.filter((a) => !a.startsWith('--'));
  const [sub, target] = rest;
  const out = (s: string): void => {
    process.stdout.write(s + '\n');
  };
  if (!sub || sub === 'list') {
    const res = await loadPlugins(cwd, { apply: false });
    const disabled = new Set(readDisabled(cwd));
    out(`Plugin directories: ~/.deepcode/plugins (user) and .deepcode/plugins (project)`);
    out(`Bundled plugins: ${fs.existsSync(bundledPluginDir()) ? fs.readdirSync(bundledPluginDir()).filter((f) => /\.plugin\.(mjs|js|ts|json)$/.test(f)).map((f) => f.replace(/\.plugin\.(mjs|js|ts|json)$/, '')).join(', ') || '(none)' : '(none)'}`);
    if (!res.plugins.length && !res.errors.length) out('No plugins installed.');
    for (const p of res.plugins) out(describePlugin(p) + (disabled.has(p.name) ? '  [disabled in .deepcode/plugins.json]' : ''));
    for (const e of res.errors) out(`load error: ${e.file}: ${e.message}`);
    return;
  }
  if (sub === 'install') {
    if (!target) throw new Error('usage: deepcode plugins install <bundled-name|file> [--project]');
    const res = installPlugin(target, { cwd, project });
    out(`Installed plugin "${res.name}" → ${res.file}`);
    return;
  }
  if (sub === 'remove' || sub === 'uninstall') {
    if (!target) throw new Error('usage: deepcode plugins remove <name> [--project]');
    const removed = removePlugin(target, { cwd, project });
    out(removed.length ? `Removed:\n  ${removed.join('\n  ')}` : `No installed plugin file named "${target}" was found.`);
    return;
  }
  if (sub === 'disable' || sub === 'enable') {
    if (!target) throw new Error(`usage: deepcode plugins ${sub} <name>`);
    const disabled = new Set(readDisabled(cwd));
    if (sub === 'disable') disabled.add(target);
    else disabled.delete(target);
    writeDisabled(cwd, [...disabled]);
    out(`${sub === 'disable' ? 'Disabled' : 'Enabled'} plugin "${target}" for ${cwd} (.deepcode/plugins.json).`);
    return;
  }
  throw new Error(`unknown plugins command "${sub}". Use: list | install <name|file> | remove <name> | enable <name> | disable <name>`);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === 'plugins') {
    try {
      await pluginsCommand(rawArgs.slice(1));
    } catch (e) {
      process.stderr.write(`deepcode plugins: ${(e as Error).message}\n`);
      process.exitCode = 1;
    }
    return;
  }
  const args = parseArgs(rawArgs);
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  if (args.version) {
    process.stdout.write(`deepcode ${VERSION}\n`);
    return;
  }
  const stdinTTY = !!process.stdin.isTTY;
  const stdoutTTY = !!process.stdout.isTTY;
  initColor(!args.noColor && stdoutTTY && !args.json, process.env);
  if (args.json || args.noColor) setColorEnabled(false);

  const cwd = path.resolve(args.cwd ?? process.cwd());
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    process.stderr.write(`deepcode: working directory not found: ${cwd}\n`);
    process.exitCode = 1;
    return;
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (args.model) env.DEEPCODE_MODEL = args.model;
  if (args.autoApprove) env.DEEPCODE_AUTO_APPROVE = '1';
  // Front matter in <cwd>/DEEPCODE.md fills in settings not already set by env or flags.
  applyInstructionOverrides(env, cwd);
  const config = loadConfig(env, cwd);

  let prompt = args.prompt;
  let headless = args.print || !stdinTTY || !stdoutTTY;
  if (headless && (prompt === undefined || prompt === '') && !stdinTTY) {
    prompt = await readStdin();
  }

  if (!config.apiKey) {
    const msg =
      'DEEPSEEK_API_KEY is not set.\n\n' +
      'PowerShell:   $env:DEEPSEEK_API_KEY = "sk-..."\n' +
      'cmd.exe:      set DEEPSEEK_API_KEY=sk-...\n' +
      'bash / zsh:   export DEEPSEEK_API_KEY=sk-...\n\n' +
      'Create a key at https://platform.deepseek.com/api_keys, make it available in your environment, then run deepcode again.';
    if (args.json) {
      process.stdout.write(JSON.stringify({ status: 'error', error: 'DEEPSEEK_API_KEY is not set' }) + '\n');
    } else if (stdoutTTY) {
      setColorEnabled(!args.noColor);
      process.stdout.write(errorLines(msg, 84).map((l) => '  ' + l).join('\n') + '\n');
    } else {
      process.stderr.write(msg + '\n');
    }
    process.exitCode = 1;
    return;
  }

  let pluginResult: { plugins: import('./plugins.ts').LoadedPlugin[]; errors: Array<{ file: string; message: string }> } = { plugins: [], errors: [] };
  if (!args.noPlugins && env.DEEPCODE_NO_PLUGINS !== '1') {
    pluginResult = await loadPlugins(cwd, { apply: true });
    if (!args.json) {
      for (const e of pluginResult.errors) process.stderr.write(`deepcode: plugin error in ${e.file}: ${e.message}\n`);
    }
  }

  if (headless) {
    if (!prompt || !prompt.trim()) {
      const msg = 'No prompt given. Usage: deepcode -p "your prompt" (or pipe text on stdin).\n';
      if (args.json) process.stdout.write(JSON.stringify({ status: 'error', error: 'No prompt given' }));
      else process.stderr.write(msg);
      process.exitCode = args.json ? 0 : 2;
      return;
    }
    const app = new App({ config, cwd, initialPrompt: prompt, headless: true, json: args.json, plugins: pluginResult.plugins, pluginErrors: pluginResult.errors });
    await app.run();
    return;
  }

  const app = new App({ config, cwd, initialPrompt: prompt, plugins: pluginResult.plugins, pluginErrors: pluginResult.errors });
  await app.run();
}

main().catch((err) => {
  process.stderr.write(`deepcode: ${(err as Error)?.stack ?? String(err)}\n`);
  process.exit(1);
});
