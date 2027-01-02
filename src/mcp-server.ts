/**
 * `deepcode mcp-serve`: deepcode as an MCP server on standard input and output, so that Claude Code, or another program that speaks MCP,
 * can hand work to it. What it may do is set by the options it was started with, never by the program that calls it.
 */
import path from 'node:path';
import readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { Agent, EXPLORE } from './agent.ts';
import type { Config } from './config.ts';
import { VERSION } from './ui.ts';

type Id = string | number;
type Request = { id?: Id; method?: string; params?: Record<string, unknown> };

const TOOL = {
  name: 'deepcode',
  description:
    'Hand a complete coding task or question about the project in the working directory to deepcode, a coding agent that runs on another model (DeepSeek). It reads and searches files itself and returns its answer, the files it changed and what was refused. State the whole task: it does not see your conversation. Check its work before you rely on it.',
  inputSchema: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The complete task.' },
      continue: { type: 'boolean', description: 'Go on with the conversation of the previous call instead of starting a new one.' },
      read_only: { type: 'boolean', description: 'Change and run nothing, only look and answer.' },
    },
    required: ['task'],
  },
};

export async function serveMcp(config: Config, cwd: string, input: Readable, output: Writable, fetchImpl?: typeof fetch): Promise<void> {
  const send = (message: object): void => {
    output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  };
  let agent: Agent | null = null;
  let running: { id: Id; agent: Agent } | null = null;

  const call = async (id: Id, params: Record<string, unknown>): Promise<void> => {
    const args = (params.arguments ?? {}) as { task?: unknown; continue?: unknown; read_only?: unknown };
    const answer = (text: string, isError: boolean): void => send({ id, result: { content: [{ type: 'text', text }], isError } });
    if (params.name !== TOOL.name) return send({ id, error: { code: -32602, message: `Unknown tool: ${String(params.name)}` } });
    if (typeof args.task !== 'string' || !args.task.trim()) return answer('task must be a non-empty string.', true);
    if (running) return answer('deepcode is still busy with the previous task. Wait for its answer.', true);
    if (!agent || args.continue !== true) agent = new Agent({ config, cwd, fetchImpl });
    running = { id, agent };
    const mine = agent;
    const before = new Map([...mine.edits].map(([file, e]) => [file, e.after]));
    const refused: string[] = [];
    const cost = mine.costUsd;
    let text = '';
    let steps = 0;
    const token = (params._meta as { progressToken?: Id } | undefined)?.progressToken;
    try {
      const outcome = await mine.runTurn(args.task, {
        onAssistantMessage: (m) => {
          if (m.content.trim()) text = m.content;
        },
        approve: async (req) => {
          refused.push(`${req.def.name}: ${req.summary}`);
          return { type: 'no' };
        },
        onToolStart: (_call, def) => {
          if (token !== undefined) send({ method: 'notifications/progress', params: { progressToken: token, progress: ++steps, message: def?.name ?? 'working' } });
        },
      }, { newGoal: args.continue !== true, ...(args.read_only === true ? { readOnly: EXPLORE } : {}) });
      const changed = [...mine.edits].filter(([file, e]) => before.get(file) !== e.after).map(([file]) => path.relative(cwd, path.resolve(cwd, file)));
      const notes = [
        ...(outcome.status === 'done' ? [] : [`Not finished: ${outcome.error ?? outcome.status}`]),
        ...(changed.length ? [`Files changed: ${changed.join(', ')}`] : []),
        ...(refused.length ? [`Refused, because this server was not started with leave for it (see "deepcode --help", --approve-edits and --allowed-commands): ${refused.slice(0, 10).join('; ')}`] : []),
        `Cost: about $${(mine.costUsd - cost).toFixed(4)}`,
      ];
      answer(`${text || '(no answer)'}\n\n---\n${notes.join('\n')}`, outcome.status !== 'done');
    } catch (e) {
      answer(`deepcode failed: ${(e as Error).message}`, true);
    } finally {
      running = null;
    }
  };

  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let last: Promise<void> = Promise.resolve();
  for await (const line of lines) {
    if (!line.trim()) continue;
    let m: Request;
    try {
      m = JSON.parse(line) as Request;
    } catch {
      send({ id: null, error: { code: -32700, message: 'Parse error' } });
      continue;
    }
    if (m.id === undefined) {
      const current = running as { id: Id; agent: Agent } | null;
      if (m.method === 'notifications/cancelled' && current && current.id === m.params?.requestId) current.agent.cancel();
      continue;
    }
    if (m.method === 'initialize') {
      const asked = m.params?.protocolVersion;
      send({ id: m.id, result: { protocolVersion: typeof asked === 'string' && ['2024-11-05', '2025-03-26', '2025-06-18'].includes(asked) ? asked : '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'deepcode', version: VERSION } } });
    } else if (m.method === 'ping') send({ id: m.id, result: {} });
    else if (m.method === 'tools/list') send({ id: m.id, result: { tools: [TOOL] } });
    else if (m.method === 'tools/call') last = call(m.id, m.params ?? {});
    else send({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
  }
  // The caller is gone, so nobody reads the answer any more.
  (running as { agent: Agent } | null)?.agent.cancel();
  await last;
}
