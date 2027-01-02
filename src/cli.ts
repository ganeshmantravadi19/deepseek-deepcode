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
import { initColor, setColorEnabled, visibleText } from './ansi.ts';
import { loadConfig } from './config.ts';
import { McpManager, type McpServerSpec } from './mcp.ts';
import { mcpCommand } from './mcp-presets.ts';
import { serveMcp } from './mcp-server.ts';
import { bundledPluginDir, describePlugin, installPlugin, loadPlugins, pluginAliases, readDisabled, removePlugin, trustProjectPlugins, untrustProjectPlugins, writeDisabled } from './plugins.ts';
import { applyInstructionOverrides } from './prompt.ts';
import { RpcBridge } from './rpc.ts';
import { VERSION, errorLines } from './ui.ts';

const HELP = `deepcode ${VERSION} — DeepSeek terminal coding agent

Usage:
  deepcode                     interactive session in the current directory
  deepcode "fix the tests"     interactive session; first prompt sent immediately
  deepcode -p "prompt"         one-shot: run one prompt, print the reply, exit
  echo "prompt" | deepcode     one-shot from piped stdin
  deepcode -p "summarise" - < notes.txt   "-" adds stdin to the prompt
  deepcode --continue          go on with the last conversation in this folder
  deepcode --resume            choose an earlier conversation of this folder
  deepcode -p --json "prompt"  one-shot with a JSON result (for scripts and SDKs)
  deepcode mcp add <name>      set up a browser or phone: playwright, edge, chrome, phone (also: mcp list, mcp remove)
  deepcode mcp-serve [options] work for another agent: an MCP server on stdin/stdout. Claude Code:
                               claude mcp add deepcode -- deepcode mcp-serve   (Windows: … -- cmd /c deepcode mcp-serve)
                               Antigravity: agy mcp add deepcode deepcode mcp-serve
                               It only reads unless you add --approve-edits or --allowed-commands
  deepcode plugins <cmd>       list | install <name|file> [--project] | remove <name> [--project] | enable <name> |
                               disable <name> | trust | untrust   (trust: load the plugins this project brings)

Options:
  -c, --continue         go on with the last conversation in this folder
  -r, --resume [id]      reopen a conversation by its id or words of its title; without one, choose from a list
  -p, --print            non-interactive single turn
      --json             with --print: emit one JSON object (status, text, tools, edits, usage, cost_usd)
      --stream-json      with --print: stream newline-delimited JSON (NDJSON) events in real time
  -y, --auto-approve     skip approval prompts for writes/shell commands (dangerous; for scripts/tests)
      --approve-edits    auto-approve file/document write tools without approving shell commands
      --no-approve-edits require approval for file/document write tools
      --approve-shell    auto-approve shell/CLI commands (run_command, cloud_cli, kubectl_cli)
      --no-approve-shell require approval for shell/CLI commands
      --allowed-commands <list>  comma-separated or JSON array of safe shell command prefixes (e.g. "pytest,ruff,git diff")
      --max-budget-usd <n> halt the turn if estimated USD cost reaches this cap
      --mcp-config <path>  load MCP servers from an mcp.json file (or inline JSON)
      --trust-mcp        allow project-local mcp.json servers to connect
      --no-mcp           disable MCP server discovery/connection
      --rpc-stdio        bidirectional NDJSON stdio RPC mode (for SDK tool & approval callbacks)
  -C, --cwd <dir>        working directory (default: current directory)
  -m, --model <model>    model id (default: deepseek-flash)
      --no-plugins       do not load plugins (tools/skills from ~/.deepcode/plugins and .deepcode/plugins)
      --no-color         disable ANSI colour
  -h, --help             show this help
  -v, --version          print version

Exit codes for one-shot runs: 0 finished, 1 error or unfinished (cut off, or step limit reached), 2 wrong usage, 130 cancelled.

Environment:
  DEEPSEEK_API_KEY          required — create one at https://platform.deepseek.com/api_keys
  DEEPCODE_MODEL            default deepseek-flash
  DEEPCODE_THINKING         enabled (default) | disabled
  DEEPCODE_REASONING_EFFORT low (default) | medium | high | max
  DEEPCODE_MAX_TOKENS       default 16000
  DEEPCODE_MAX_ITERATIONS   default 30
  DEEPCODE_CONTEXT_TOKENS   prompt size at which older messages are compacted (default 64000)
  DEEPCODE_AUTO_COMPACT     summary (default), drop or off: what happens at that size
  DEEPCODE_TOOLSETS         tool groups to load at the start (default core,plugins; "all" for every group)
  DEEPCODE_TIMEOUT          seconds without any data before a request counts as lost (default 120)
  DEEPCODE_API_URL          default https://api.deepseek.com/chat/completions; for Ollama http://localhost:11434/v1/chat/completions (no key needed)
  DEEPCODE_SMALL_MODEL      1 | 0: short prompt and few tools (default: on for a model on this computer)
  DEEPCODE_HOME             folder for history, user plugins and user instructions (default ~/.deepcode)
  DEEPCODE_SHELL            shell used by run_command (default: cmd.exe on Windows, /bin/sh elsewhere)
  DEEPCODE_BROWSER          browser used to print PDFs in non-Western scripts
  DEEPCODE_PASS_KEYS        "1" lets commands and plugins see DEEPSEEK_API_KEY and A2A_API_KEY (hidden by default)
  DEEPCODE_ALLOW_PRIVATE_URLS  "1" lets web tools open addresses on this computer and the local network
  DEEPCODE_AUTO_APPROVE     "1" behaves like --auto-approve
  DEEPCODE_NO_PLUGINS       "1" behaves like --no-plugins
  DEEPCODE_PRICE_INPUT / DEEPCODE_PRICE_CACHE_INPUT / DEEPCODE_PRICE_OUTPUT
                            USD per 1M tokens for the cost estimate
  DEEPCODE_ASK_ALWAYS       "1": ask before every command, also those that only look, such as dir or git status
  DEEPCODE_NO_SESSIONS      "1": do not save conversations (they are kept in ~/.deepcode/sessions, the last 50 per folder)
  A2A_API_KEY               optional bearer token used by a2a_send_message
`;

interface CliArgs {
  help: boolean;
  version: boolean;
  print: boolean;
  json: boolean;
  streamJson: boolean;
  rpcStdio: boolean;
  autoApprove: boolean;
  approveEdits?: boolean;
  approveShell?: boolean;
  allowedCommands?: string;
  maxBudgetUsd?: string;
  mcpConfig?: string;
  trustMcp: boolean;
  noMcp: boolean;
  noColor: boolean;
  noPlugins: boolean;
  stdin: boolean;
  continueLast: boolean;
  resume?: string;
  cwd?: string;
  model?: string;
  prompt?: string;
}

function usageError(message: string, json: boolean, streamJson = false): never {
  if (streamJson) process.stdout.write(JSON.stringify({ type: 'turn_complete', status: 'error', error: message, text: '', tools: [], edits: [], turns: 0, usage: {}, cost_usd: 0 }) + '\n');
  else if (json) process.stdout.write(JSON.stringify({ status: 'error', error: message }) + '\n');
  else process.stderr.write(`deepcode: ${message} (try --help)\n`);
  process.exit(2);
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {
    help: false,
    version: false,
    print: false,
    json: false,
    streamJson: false,
    rpcStdio: false,
    autoApprove: false,
    trustMcp: false,
    noMcp: false,
    noColor: false,
    noPlugins: false,
    stdin: false,
    continueLast: false,
  };
  const positional: string[] = [];
  const hasJson = argv.includes('--json');
  const hasStreamJson = argv.includes('--stream-json') || argv.includes('--rpc-stdio');
  const valueOf = (option: string, value: string | undefined): string => {
    if (value === undefined || value === '' || (value.startsWith('-') && value !== '-')) usageError(`${option} needs a value`, hasJson, hasStreamJson);
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '-v' || a === '--version') out.version = true;
    else if (a === '-c' || a === '--continue') out.continueLast = true;
    else if (a === '-r' || a === '--resume') out.resume = argv[i + 1] !== undefined && !argv[i + 1].startsWith('-') ? argv[++i] : '';
    else if (a.startsWith('--resume=')) out.resume = valueOf('--resume', a.slice('--resume='.length));
    else if (a === '-p' || a === '--print') out.print = true;
    else if (a === '--json') out.json = true;
    else if (a === '--stream-json') out.streamJson = true;
    else if (a === '--rpc-stdio') {
      out.rpcStdio = true;
      out.streamJson = true;
      out.print = true;
    } else if (a === '--auto-approve' || a === '--yes' || a === '-y') out.autoApprove = true;
    else if (a === '--approve-edits') out.approveEdits = true;
    else if (a === '--no-approve-edits') out.approveEdits = false;
    else if (a === '--approve-shell') out.approveShell = true;
    else if (a === '--no-approve-shell') out.approveShell = false;
    else if (a === '--allowed-commands') out.allowedCommands = valueOf(a, argv[++i]);
    else if (a.startsWith('--allowed-commands=')) out.allowedCommands = valueOf('--allowed-commands', a.slice('--allowed-commands='.length));
    else if (a === '--max-budget-usd') out.maxBudgetUsd = valueOf(a, argv[++i]);
    else if (a.startsWith('--max-budget-usd=')) out.maxBudgetUsd = valueOf('--max-budget-usd', a.slice('--max-budget-usd='.length));
    else if (a === '--mcp-config') out.mcpConfig = valueOf(a, argv[++i]);
    else if (a.startsWith('--mcp-config=')) out.mcpConfig = valueOf('--mcp-config', a.slice('--mcp-config='.length));
    else if (a === '--trust-mcp') out.trustMcp = true;
    else if (a === '--no-mcp') out.noMcp = true;
    else if (a === '--no-color') out.noColor = true;
    else if (a === '--no-plugins') out.noPlugins = true;
    else if (a === '-C' || a === '--cwd') out.cwd = valueOf(a, argv[++i]);
    else if (a.startsWith('--cwd=')) out.cwd = valueOf('--cwd', a.slice('--cwd='.length));
    else if (a === '-m' || a === '--model') out.model = valueOf(a, argv[++i]);
    else if (a.startsWith('--model=')) out.model = valueOf('--model', a.slice('--model='.length));
    else if (a === '-') out.stdin = true;
    else if (a.startsWith('-')) usageError(`unknown option ${a}`, hasJson, hasStreamJson);
    else positional.push(a);
  }
  if (out.continueLast && out.resume !== undefined) usageError('use either --continue or --resume', hasJson, hasStreamJson);
  if (positional.length) out.prompt = positional.join(' ');
  return out;
}

async function readStdin(): Promise<string> {
  const chunks: string[] = [];
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) chunks.push(chunk as string);
  return chunks.join('').replace(/^\uFEFF/, '');
}

const PLUGINS_HELP = `Usage: deepcode plugins <command>

  list                            show installed plugins
  install <name|file> [--project] add a bundled plugin (graphics, gpu, rag) or a plugin file
  remove <name> [--project]       delete a plugin file (also: uninstall)
  enable <name> | disable <name>  switch a plugin on or off for this folder
  trust                           load the plugins that this project brings, as they are now
  untrust                         stop loading them

Plugins in <project>/.deepcode/plugins are not loaded until you trust them. If one of
their files changes, deepcode asks again.
`;

async function pluginsCommand(args: string[]): Promise<void> {
  let cwd = process.cwd();
  const argv = [...args];
  const at = argv.findIndex((a) => a === '-C' || a === '--cwd' || a.startsWith('--cwd='));
  if (at >= 0) {
    const joined = argv[at].startsWith('--cwd=');
    const dir = joined ? argv[at].slice('--cwd='.length) : argv[at + 1];
    if (!dir) throw new Error(`${joined ? '--cwd' : argv[at]} needs a value`);
    cwd = path.resolve(dir);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) throw new Error(`not a directory: ${cwd}`);
    argv.splice(at, joined ? 1 : 2);
  }
  const project = argv.includes('--project');
  const rest = argv.filter((a) => !a.startsWith('--'));
  const [sub, target] = rest;
  if (argv.includes('--help') || argv.includes('-h') || sub === 'help') {
    process.stdout.write(PLUGINS_HELP);
    return;
  }
  const unknown = argv.find((a) => a.startsWith('--') && a !== '--project');
  if (unknown) throw new Error(`unknown option ${unknown} (try: deepcode plugins --help)`);
  const out = (s: string): void => {
    process.stdout.write(s + '\n');
  };
  if (!sub || sub === 'list') {
    const res = await loadPlugins(cwd, { apply: false });
    const disabled = new Set(readDisabled(cwd));
    out(`Plugin directories: ~/.deepcode/plugins (user) and .deepcode/plugins (project)`);
    out(`Bundled plugins: ${fs.existsSync(bundledPluginDir()) ? fs.readdirSync(bundledPluginDir()).filter((f) => /\.plugin\.(mjs|js|ts|json)$/.test(f)).map((f) => f.replace(/\.plugin\.(mjs|js|ts|json)$/, '')).join(', ') || '(none)' : '(none)'}`);
    if (!res.plugins.length && !res.errors.length) out('No plugins installed.');
    for (const p of res.plugins) out(describePlugin(p) + (pluginAliases(p).some((n) => disabled.has(n)) ? '  [disabled in .deepcode/plugins.json]' : ''));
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
    const known = (await loadPlugins(cwd, { apply: false })).plugins;
    const names = known.filter((p) => pluginAliases(p).includes(target)).flatMap(pluginAliases);
    if (!names.length && !disabled.has(target)) throw new Error(`no plugin named "${target}"${known.length ? `. Installed: ${known.map((p) => p.name).join(', ')}` : ' is installed'}`);
    for (const n of [target, ...names]) {
      if (sub === 'disable') disabled.add(n);
      else disabled.delete(n);
    }
    writeDisabled(cwd, [...disabled]);
    out(`${sub === 'disable' ? 'Disabled' : 'Enabled'} plugin "${target}" for ${cwd} (.deepcode/plugins.json).`);
    return;
  }
  if (sub === 'trust') {
    if (!trustProjectPlugins(cwd)) throw new Error('this folder has no plugins in .deepcode/plugins');
    out(`Trusted the plugins in ${path.join(cwd, '.deepcode', 'plugins')} as they are now. They run code on this computer; any change switches them off until you trust them again.`);
    return;
  }
  if (sub === 'untrust') {
    out(untrustProjectPlugins(cwd) ? 'The plugins of this folder are no longer trusted.' : 'The plugins of this folder were not trusted.');
    return;
  }
  throw new Error(`unknown plugins command "${sub}". Use: list | install <name|file> | remove <name> | enable <name> | disable <name> | trust | untrust`);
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
  if (rawArgs[0] === 'mcp') {
    try {
      process.stdout.write(mcpCommand(rawArgs.slice(1)).join('\n') + '\n');
    } catch (e) {
      process.stderr.write(`deepcode mcp: ${visibleText((e as Error).message)}\n`);
      process.exitCode = 1;
    }
    return;
  }
  const serve = rawArgs[0] === 'mcp-serve';
  const args = parseArgs(serve ? rawArgs.slice(1) : rawArgs);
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
  const structured = args.json || args.streamJson;
  const emitFatal = (error: string, code = 1): void => {
    if (args.streamJson) {
      process.stdout.write(JSON.stringify({ type: 'turn_complete', status: 'error', error, text: '', tools: [], edits: [], turns: 0, usage: {}, cost_usd: 0 }) + '\n');
    } else if (args.json) {
      process.stdout.write(JSON.stringify({ status: 'error', error }) + '\n');
    } else {
      process.stderr.write(`deepcode: ${error}\n`);
    }
    process.exitCode = code;
  };
  initColor(!args.noColor && stdoutTTY && !structured, process.env);
  if (structured || args.noColor) setColorEnabled(false);

  const cwd = path.resolve(args.cwd ?? process.cwd());
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    emitFatal(`working directory not found: ${cwd}`, 1);
    return;
  }

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (args.model) env.DEEPCODE_MODEL = args.model;
  if (args.autoApprove) env.DEEPCODE_AUTO_APPROVE = '1';
  if (args.approveEdits !== undefined) env.DEEPCODE_APPROVE_EDITS = args.approveEdits ? '1' : '0';
  if (args.approveShell !== undefined) env.DEEPCODE_APPROVE_SHELL = args.approveShell ? '1' : '0';
  if (args.allowedCommands !== undefined) env.DEEPCODE_ALLOWED_COMMANDS = args.allowedCommands;
  if (args.maxBudgetUsd !== undefined) env.DEEPCODE_MAX_BUDGET_USD = args.maxBudgetUsd;
  if (args.mcpConfig !== undefined) env.DEEPCODE_MCP_CONFIG = args.mcpConfig;
  if (args.trustMcp) env.DEEPCODE_TRUST_MCP = '1';
  if (args.noMcp) env.DEEPCODE_NO_MCP = '1';
  // Front matter in <cwd>/DEEPCODE.md fills in settings not already set by env or flags.
  applyInstructionOverrides(env, cwd);
  const config = loadConfig(env, cwd);

  let prompt = args.prompt;
  let rpcBridge: RpcBridge | undefined;
  let extraMcpSpecs: McpServerSpec[] | undefined;
  const headless = serve || args.print || args.streamJson || args.rpcStdio || args.stdin || !stdinTTY || !stdoutTTY;

  if (args.rpcStdio) {
    rpcBridge = new RpcBridge();
    try {
      const startMsg = await rpcBridge.waitForStart();
      prompt = startMsg.prompt;
      if (startMsg.tools?.length) rpcBridge.registerRemoteTools(startMsg.tools);
      if (startMsg.mcp_servers?.length) extraMcpSpecs = startMsg.mcp_servers;
      if (startMsg.policy) {
        if (typeof startMsg.policy.autoApprove === 'boolean') config.autoApprove = startMsg.policy.autoApprove;
        if (typeof startMsg.policy.approveEdits === 'boolean') config.approveEdits = startMsg.policy.approveEdits;
        if (typeof startMsg.policy.approveShell === 'boolean') config.approveShell = startMsg.policy.approveShell;
        if (Array.isArray(startMsg.policy.allowedCommands)) config.allowedCommands = startMsg.policy.allowedCommands;
      }
      if (typeof startMsg.max_budget_usd === 'number' && startMsg.max_budget_usd > 0) {
        config.maxBudgetUsd = startMsg.max_budget_usd;
      }
    } catch (e) {
      rpcBridge.close();
      emitFatal((e as Error).message, 2);
      return;
    }
  } else if (!serve && headless && (args.stdin || ((prompt === undefined || prompt === '') && !stdinTTY))) {
    prompt = [prompt ?? '', await readStdin()].filter((s) => s.trim()).join('\n\n');
  }

  if (!config.apiKey) {
    rpcBridge?.close();
    const msg =
      'DEEPSEEK_API_KEY is not set.\n\n' +
      'PowerShell:   $env:DEEPSEEK_API_KEY = "sk-..."\n' +
      'cmd.exe:      set DEEPSEEK_API_KEY=sk-...\n' +
      'bash / zsh:   export DEEPSEEK_API_KEY=sk-...\n\n' +
      'Create a key at https://platform.deepseek.com/api_keys, make it available in your environment, then run deepcode again.';
    if (structured) {
      emitFatal('DEEPSEEK_API_KEY is not set', 1);
    } else if (stdoutTTY) {
      setColorEnabled(!args.noColor);
      process.stdout.write(errorLines(msg, 84).map((l) => '  ' + l).join('\n') + '\n');
      process.exitCode = 1;
    } else {
      process.stderr.write(msg + '\n');
      process.exitCode = 1;
    }
    return;
  }

  let pluginResult: { plugins: import('./plugins.ts').LoadedPlugin[]; errors: Array<{ file: string; message: string }> } = { plugins: [], errors: [] };
  const warnings: string[] = [];
  if (!args.noPlugins && env.DEEPCODE_NO_PLUGINS !== '1') {
    pluginResult = await loadPlugins(cwd, { apply: true });
    if (!structured) {
      for (const e of pluginResult.errors) process.stderr.write(visibleText(`deepcode: plugin error in ${e.file}: ${e.message}`) + '\n');
    }
    const waiting = pluginResult.plugins.filter((p) => p.untrusted);
    if (headless && waiting.length) {
      warnings.push(`not loaded, because this project's plugins are not trusted: ${waiting.map((p) => p.name).join(', ')} (check them, then run: deepcode plugins trust)`);
    }
  }

  const mcpManager = new McpManager();
  if (!config.noMcp) {
    const mcpRes = await mcpManager.connectAll(cwd, {
      mcpConfig: config.mcpConfig,
      trustMcp: config.trustMcp,
      extraSpecs: extraMcpSpecs,
    });
    warnings.push(...mcpRes.warnings);
    for (const err of mcpRes.errors) {
      warnings.push(`MCP server "${err.server}": ${err.message}`);
      if (!structured) process.stderr.write(visibleText(`deepcode: MCP error (${err.server}): ${err.message}`) + '\n');
    }
  }

  try {
    if (serve) {
      for (const w of warnings) process.stderr.write(visibleText(`deepcode: ${w}`) + '\n');
      await serveMcp(config, cwd, process.stdin, process.stdout);
      return;
    }
    if (headless) {
      if (!prompt || !prompt.trim()) {
        if (structured) emitFatal('No prompt given', 2);
        else {
          process.stderr.write('No prompt given. Usage: deepcode -p "your prompt" (or pipe text on stdin).\n');
          process.exitCode = 2;
        }
        return;
      }
      const app = new App({
        config,
        cwd,
        initialPrompt: prompt,
        headless: true,
        json: args.json,
        streamJson: args.streamJson,
        rpcBridge,
        warnings,
        plugins: pluginResult.plugins,
        pluginErrors: pluginResult.errors,
        continueLast: args.continueLast,
        resume: args.resume,
      });
      try {
        app.checkResume();
      } catch (e) {
        usageError((e as Error).message, args.json, args.streamJson);
      }
      await app.run();
      return;
    }

    const app = new App({ config, cwd, initialPrompt: prompt, mcp: mcpManager, plugins: pluginResult.plugins, pluginErrors: pluginResult.errors, continueLast: args.continueLast, resume: args.resume });
    await app.run();
  } finally {
    rpcBridge?.close();
    await mcpManager.closeAll();
  }
}

main().catch((err) => {
  process.stderr.write(`deepcode: ${(err as Error)?.stack ?? String(err)}\n`);
  process.exit(1);
});
