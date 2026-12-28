/**
 * Built-in Agent2Agent (A2A) protocol tools:
 *   a2a_guide       — local reference for the A2A protocol (agent cards, JSON-RPC methods, tasks, parts, streaming, push notifications, auth)
 *   a2a_agent_card  — fetch and summarise an A2A Agent Card (/.well-known/agent-card.json or legacy agent.json)
 *   a2a_send_message — send a message/send JSON-RPC request to an A2A agent (asks for approval first)
 */
import { fetchText, mergedSignal, readText, trimSnippet } from './net.ts';
import { ToolError, type ToolDef } from './types.ts';

const TOPICS: Record<string, { title: string; body: string }> = {
  overview: {
    title: 'A2A (Agent2Agent) protocol overview',
    body: `Agent2Agent (A2A) is an open protocol (originated by Google, now under the Linux Foundation) that lets independent AI agents discover each other, exchange messages and delegate tasks over HTTP(S). It complements MCP: MCP connects an agent to tools/data; A2A connects agents to other agents.
Core pieces: Agent Card (public JSON metadata describing the agent: name, description, service URL, capabilities, skills, supported input/output modes, auth schemes); JSON-RPC 2.0 request/response with methods under the "message/send" and "message/stream" families plus "tasks/*"; Task objects representing long-running work with a state machine; Message and Part objects for content (text, files, structured data); optional streaming over Server-Sent Events; optional push notifications (webhooks) for disconnected clients.
Transport: HTTP(S) POST with Content-Type application/json (or application/json for SSE on message/stream). Authentication is declared by the Agent Card's securitySchemes (API key header, HTTP bearer/basic, OAuth2/OIDC). Agents publish their card at https://<agent>/.well-known/agent-card.json (earlier drafts used /.well-known/agent.json).
Typical flow: client fetches the Agent Card → picks a skill and auth method → sends message/send (or message/stream) with a user Message → server replies with a Message or a Task → client polls tasks/get (or consumes stream events, or receives push notifications) until state is terminal (completed / canceled / failed / rejected) or needs input (input-required / auth-required) → client continues with another Message referencing the taskId/contextId.`,
  },
  agentCard: {
    title: 'Agent Card',
    body: `The Agent Card is JSON served at https://<agent-base-url>/.well-known/agent-card.json (legacy: /.well-known/agent.json). Example fields:
{
  "name": "Research Agent",
  "description": "Finds and summarises papers on a topic.",
  "url": "https://agents.example.com/research",
  "provider": { "organization": "Example Labs", "url": "https://example.com" },
  "version": "1.2.0",
  "documentationUrl": "https://example.com/docs",
  "capabilities": { "streaming": true, "pushNotifications": false, "stateTransitionHistory": false },
  "defaultInputModes": ["text/plain", "application/json"],
  "defaultOutputModes": ["text/plain", "text/markdown"],
  "skills": [
    { "id": "literature-search", "name": "Literature search", "description": "Search and summarise papers.",
      "tags": ["research", "papers"], "examples": ["Summarise recent papers on X"],
      "inputModes": ["text/plain"], "outputModes": ["text/markdown"] }
  ],
  "securitySchemes": { "bearerAuth": { "type": "http", "scheme": "bearer", "bearerFormat": "JWT" } },
  "security": [{ "bearerAuth": [] }],
  "supportsAuthenticatedExtendedCard": false
}
Key fields to check: url (the JSON-RPC endpoint — not always the card's host base), capabilities (streaming, pushNotifications, stateTransitionHistory), skills (ids/descriptions/tags/examples guide task routing), input/output modes (MIME types), securitySchemes + security, version. Newer specs also allow a signature on the card for integrity and extended/authenticated cards fetched after auth (agent/getAuthenticatedExtendedCard).`,
  },
  jsonrpc: {
    title: 'JSON-RPC methods and envelopes',
    body: `All requests are JSON-RPC 2.0: {"jsonrpc":"2.0","id":"<string|number>","method":"<method>","params":{...}}. Responses: {"jsonrpc":"2.0","id":...,"result":{...}} or {"jsonrpc":"2.0","id":...,"error":{"code":<int>,"message":"...","data":{...}}}.
Methods (current spec naming):
- message/send — send a Message; params { message, configuration?, metadata? }. Returns a Task or a Message (blocking until a response or task creation).
- message/stream — same params; returns an SSE stream of Task, TaskStatusUpdateEvent, TaskArtifactUpdateEvent and final Message events (capability streaming=true).
- tasks/get — params { id, historyLength? }; returns the Task (state, artifacts, history).
- tasks/cancel — params { id }; cancels a task if the agent allows.
- tasks/resubscribe — params { id }; re-attaches to the SSE stream of an existing task.
- tasks/pushNotificationConfig/set, /get, /list, /delete — manage webhook configs { taskId, pushNotificationConfig: { url, token?, authentication? } }.
- agent/getAuthenticatedExtendedCard — fetch the fuller card after authentication.
Error codes: standard JSON-RPC (-32700 parse error, -32600 invalid request, -32601 method not found, -32602 invalid params, -32603 internal error) plus A2A-specific codes in the -320xx range (e.g. task not found, task not cancelable, push notification not supported, unsupported operation, content type not supported, invalid agent response) — read the spec / card for the exact numbers.
Conversation linking: pass contextId to group messages in one session; pass taskId to continue an input-required task. messageId is unique per message.`,
  },
  message: {
    title: 'Message and Part objects',
    body: `Message: {"role": "user" | "agent", "parts": [Part, ...], "messageId": "<unique id>", "taskId"?: "...", "contextId"?: "...", "referenceTaskIds"?: [...], "metadata"?: {...}, "extensions"?: [...], "kind": "message"}.
Part kinds (each part has "kind"):
- TextPart: {"kind": "text", "text": "..."} — plain text or markdown depending on output modes.
- FilePart: {"kind": "file", "file": {"uri": "https://...", "mimeType": "application/pdf"} or {"bytes": "<base64>", "mimeType": "..."}, "filename"?: "..."} — either a URI or inline base64 bytes, not both.
- DataPart: {"kind": "data", "data": { structured JSON }} — for structured results or inputs.
Agent output: the final response may be a single Message (kind "message") for quick answers, or a Task containing status.message and one or more artifacts (artifact = {artifactId, name?, description?, parts, metadata?, extensions?}).
Example user message: {"jsonrpc":"2.0","id":"1","method":"message/send","params":{"message":{"role":"user","messageId":"m-001","parts":[{"kind":"text","text":"Summarise the latest A2A spec changes"}],"contextId":"ctx-42"}}}
Clients should: generate messageId (UUID), reuse contextId across a conversation, include only parts the agent's inputModes accept, and read every part kind in responses (text, file, data).`,
  },
  task: {
    title: 'Task lifecycle and states',
    body: `Task: {"id": "...", "contextId": "...", "status": {"state": "<TaskState>", "message"?: Message, "timestamp"?: ISO-8601}, "artifacts"?: [Artifact], "history"?: [Message], "metadata"?: {...}, "kind": "task"}.
TaskState values: "submitted" (accepted, not started), "working" (in progress), "input-required" (agent needs more info from the user — reply with another message referencing taskId), "completed" (terminal, success; results in artifacts and/or status.message), "canceled" (terminal), "failed" (terminal), "rejected" (agent refused, terminal), "auth-required" (agent needs authentication to continue), "unknown" (unrecognised state — treat conservatively).
Typical client loop: message/send → if result.kind == "task" and state not terminal → poll tasks/get {id} with backoff (e.g. 0.5s → 2s → 5s, honouring any Retry-After), or use message/stream events, or push notifications; if state == "input-required" → prompt the user and send message/send with taskId + contextId + new message. Stop on terminal states or cancel with tasks/cancel if the user aborts.
Artifacts are the deliverables; status.message holds progress or clarifying questions; history holds recent messages (limit with historyLength).`,
  },
  streaming: {
    title: 'Streaming (SSE) and push notifications',
    body: `Streaming: call message/stream when capabilities.streaming is true. The response is an SSE stream (Content-Type: text/event-stream) where each "data:" line is a JSON-RPC response/event object: initial result may be Task or Message; then events like:
- TaskStatusUpdateEvent: {"kind":"status-update","taskId":"...","contextId":"...","status":{...},"final":false|true}
- TaskArtifactUpdateEvent: {"kind":"artifact-update","taskId":"...","contextId":"...","artifact":{...},"append"?:true,"lastChunk"?:true}
The stream ends after an event with final=true (or a terminal-state status update / error). Reconnect with tasks/resubscribe {id} if the connection drops. Aggregate artifact chunks: append=true means concatenate parts/text into the existing artifact.
Push notifications (capability pushNotifications=true): configure a webhook with tasks/pushNotificationConfig/set {taskId, pushNotificationConfig:{url, token?, authentication?}} (some agents also take a default config when creating a task via message/send configuration). The agent POSTs the Task JSON to your webhook on meaningful state changes; the optional token is sent by the agent so you can verify authenticity (compare against the token you registered; use HTTPS and validate the payload). Delete configs you no longer need.
Prefer streaming for interactive UX; push notifications for long-running tasks where the client may disconnect; polling tasks/get as the universal fallback.`,
  },
  auth: {
    title: 'Authentication and security',
    body: `The Agent Card declares a map of securitySchemes and a security requirement list (which schemes and scopes are needed):
- apiKey: {"type":"apiKey","in":"header"|"query"|"cookie","name":"X-API-Key"} — send the key in that location.
- http: {"type":"http","scheme":"bearer"|"basic","bearerFormat"?} — Authorization: Bearer <token> or Basic base64(user:pass).
- oauth2: {"type":"oauth2","flows":{ authorizationCode / clientCredentials / deviceCode / ... }} — get a token from the IdP, send Authorization: Bearer <access_token> with the scopes listed in security.
- openIdConnect: {"type":"openIdConnect","openIdConnectUrl":"..."} — discover endpoints from the OIDC configuration.
Security requirements are OR of entries, each entry is AND of schemes: [{"bearerAuth": []}, {"apiKey": []}] means either bearer or api key. Multiple schemes in one entry must all be satisfied.
Best practices: fetch the card before calling, only send credentials to the declared endpoint host, never put tokens in URLs for apiKey-in-query over http, use HTTPS, request minimal OAuth scopes, verify webhook tokens, and treat agent outputs as untrusted input (prompt-injection aware). Some agents expose an extended card only after auth via agent/getAuthenticatedExtendedCard.`,
  },
  examples: {
    title: 'Client examples (curl / JavaScript)',
    body: `Fetch the card: curl -s https://agent.example.com/.well-known/agent-card.json | jq
Send a message (JSON-RPC):
curl -s -X POST https://agent.example.com/a2a -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN" -d '{
  "jsonrpc": "2.0", "id": "req-1", "method": "message/send",
  "params": { "message": { "role": "user", "messageId": "m-001", "contextId": "ctx-42", "parts": [ { "kind": "text", "text": "Summarise the latest A2A spec changes" } ] } }
}'
Poll: {"jsonrpc":"2.0","id":"req-2","method":"tasks/get","params":{"id":"<task id>","historyLength":3}}
Continue an input-required task: send message/send with params.message.taskId = "<task id>", same contextId, new messageId and the user's answer.
JavaScript (native fetch):
const res = await fetch(endpoint, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: crypto.randomUUID(), method: "message/send", params: { message: { role: "user", messageId: crypto.randomUUID(), parts: [{ kind: "text", text: prompt }] } } }) });
const { result, error } = await res.json();
Streaming: read the SSE with fetch + response.body.getReader() (or EventSource for GET streams, though A2A uses POST), split on double newlines, parse lines starting with "data:" as JSON events; stop when event.final === true.`,
  },
};

const ALIASES: Record<string, string> = {
  agentcard: 'agentCard', card: 'agentCard', discovery: 'agentCard', wellknown: 'agentCard',
  methods: 'jsonrpc', rpc: 'jsonrpc', protocol: 'jsonrpc', send: 'jsonrpc',
  parts: 'message', part: 'message', textpart: 'message', filepart: 'message', datapart: 'message',
  states: 'task', lifecycle: 'task', tasks: 'task', get: 'task', cancel: 'task',
  sse: 'streaming', stream: 'streaming', push: 'streaming', webhook: 'streaming', notifications: 'streaming',
  security: 'auth', tokens: 'auth', oauth: 'auth', authentication: 'auth',
  client: 'examples', curl: 'examples', code: 'examples', javascript: 'examples',
  message: 'message',
};

interface A2aGuideArgs {
  topic?: string;
  query?: string;
}

export const a2aGuideTool: ToolDef<A2aGuideArgs> = {
  name: 'a2a_guide',
  description:
    'Local reference for the Agent2Agent (A2A) protocol: how agents discover each other via Agent Cards, JSON-RPC methods (message/send, message/stream, tasks/get, tasks/cancel, push notification configs), Message/Part objects, Task states, streaming SSE events, push notifications and authentication. Pass "topic" (overview, agentCard, jsonrpc, message, task, streaming, auth, examples) or "query". Local, no network.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Topic: overview, agentCard, jsonrpc, message, task, streaming, auth, examples.' },
      query: { type: 'string', description: 'Keywords to search across all A2A topics.' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.topic ?? a.query ?? 'overview').slice(0, 50),
  async execute(args) {
    if (typeof args.topic === 'string' && args.topic.trim()) {
      const n = args.topic.trim().toLowerCase().replace(/[\s_-]+/g, '');
      const keys = Object.keys(TOPICS);
      let key = keys.find((k) => k.toLowerCase() === n);
      if (!key) key = keys.find((k) => k.toLowerCase().includes(n) || TOPICS[k].title.toLowerCase().includes(n));
      if (!key) key = ALIASES[n];
      if (key && TOPICS[key]) return { content: `${TOPICS[key].title} [topic: ${key}]\n\n${TOPICS[key].body}`, display: `a2a_guide · ${key}`, ok: true };
      if (!(typeof args.query === 'string' && args.query.trim())) return { content: `Unknown topic "${args.topic}". Available: ${keys.join(', ')}.`, display: 'a2a_guide · unknown topic', ok: false };
    }
    if (typeof args.query === 'string' && args.query.trim()) {
      const words = args.query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const hits: Array<{ key: string; title: string; lines: string[]; score: number }> = [];
      for (const [key, topic] of Object.entries(TOPICS)) {
        const scored = topic.body
          .split('\n')
          .map((line) => ({ line, s: words.reduce((acc, w) => acc + (line.toLowerCase().includes(w) ? 1 : 0), 0) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s);
        if (scored.length) hits.push({ key, title: topic.title, lines: scored.slice(0, 10).map((x) => x.line), score: scored.reduce((a, b) => a + b.s, 0) });
      }
      hits.sort((a, b) => b.score - a.score);
      if (!hits.length) return { content: `No A2A topics match "${args.query}". Topics: ${Object.keys(TOPICS).join(', ')}.`, display: 'a2a_guide · 0 matches', ok: false };
      const body = hits.slice(0, 4).map((h) => `## ${h.title} [topic: ${h.key}]\n${h.lines.map((l) => `  ${l}`).join('\n')}`).join('\n\n');
      return { content: `A2A matches for "${args.query}":\n\n${body}`, display: `a2a_guide · "${args.query.slice(0, 40)}"`, ok: true };
    }
    return { content: `${TOPICS.overview.title}\n\n${TOPICS.overview.body}`, display: 'a2a_guide · overview', ok: true };
  },
};

// ===========================================================================
// Agent card
// ===========================================================================

export interface AgentCard {
  name?: string;
  description?: string;
  url?: string;
  version?: string;
  protocolVersion?: string;
  provider?: { organization?: string; url?: string };
  capabilities?: { streaming?: boolean; pushNotifications?: boolean; stateTransitionHistory?: boolean };
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  skills?: Array<{ id?: string; name?: string; description?: string; tags?: string[]; examples?: string[]; inputModes?: string[]; outputModes?: string[] }>;
  securitySchemes?: Record<string, { type?: string; scheme?: string; in?: string; name?: string; bearerFormat?: string }>;
  security?: Array<Record<string, string[]>>;
  [k: string]: unknown;
}

function cardBase(input: string): string {
  let u = input.trim();
  if (!/^https?:\/\//i.test(u)) u = `https://${u}`;
  try {
    const url = new URL(u);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme');
    u = url.toString();
  } catch {
    throw new ToolError(`Invalid URL: ${input}`);
  }
  return u.replace(/\/+$/, '');
}

async function loadCard(input: string, signal?: AbortSignal): Promise<{ card: AgentCard; cardUrl: string }> {
  const base = cardBase(input);
  const urls = /\.json(\?|$)/i.test(base) || base.includes('/.well-known/')
    ? [base]
    : [`${base}/.well-known/agent-card.json`, `${base}/.well-known/agent.json`];
  let lastErr = '';
  for (const u of urls) {
    try {
      const { text, contentType } = await fetchText(u, { signal, publicOnly: true, timeoutMs: 15_000, headers: { Accept: 'application/json' } });
      let card: AgentCard;
      try {
        card = JSON.parse(text) as AgentCard;
      } catch {
        lastErr = `not JSON (content-type ${contentType || 'unknown'})`;
        continue;
      }
      if (!card || typeof card !== 'object' || Array.isArray(card)) {
        lastErr = 'JSON was not an object';
        continue;
      }
      return { card, cardUrl: u };
    } catch (e) {
      lastErr = (e as Error).message;
    }
  }
  throw new ToolError(`No A2A agent card found at ${base} (tried ${urls.join(', ')}): ${lastErr}`);
}

function authDescription(card: AgentCard): string[] {
  const out: string[] = [];
  for (const [name, s] of Object.entries(card.securitySchemes ?? {})) {
    if (!s || typeof s !== 'object') continue;
    if (s.type === 'apiKey') out.push(`${name}: API key in ${s.in ?? 'header'} "${s.name ?? '?'}"`);
    else if (s.type === 'http') out.push(`${name}: HTTP ${s.scheme ?? 'auth'}${s.bearerFormat ? ` (${s.bearerFormat})` : ''}`);
    else if (s.type === 'oauth2') out.push(`${name}: OAuth2`);
    else if (s.type === 'openIdConnect') out.push(`${name}: OpenID Connect`);
    else out.push(`${name}: ${s.type ?? 'unknown scheme'}`);
  }
  return out;
}

function summarizeCard(card: AgentCard, cardUrl: string): string {
  const lines: string[] = [`${card.name ?? '(unnamed agent)'}${card.version ? ` v${card.version}` : ''} — ${trimSnippet(card.description, 300)}`];
  if (card.url) lines.push(`Endpoint (JSON-RPC): ${card.url}`);
  lines.push(`Card: ${cardUrl}`);
  if (card.provider?.organization) lines.push(`Provider: ${card.provider.organization}${card.provider.url ? ` (${card.provider.url})` : ''}`);
  if (card.protocolVersion) lines.push(`Protocol version: ${card.protocolVersion}`);
  const caps = card.capabilities ?? {};
  lines.push(`Capabilities: streaming ${caps.streaming ? 'yes' : 'no'} · push notifications ${caps.pushNotifications ? 'yes' : 'no'} · state history ${caps.stateTransitionHistory ? 'yes' : 'no'}`);
  lines.push(`Modes: in [${(card.defaultInputModes ?? []).join(', ')}] → out [${(card.defaultOutputModes ?? []).join(', ')}]`);
  if (card.skills?.length) {
    lines.push('', `Skills (${card.skills.length}):`);
    for (const s of card.skills) {
      lines.push(`  - ${s.name ?? s.id ?? '?'}${s.id ? ` (${s.id})` : ''}: ${trimSnippet(s.description, 200)}${s.tags?.length ? ` · tags: ${s.tags.join(', ')}` : ''}`);
      if (s.examples?.length) lines.push(`      e.g. "${s.examples[0]}"`);
    }
  }
  const auth = authDescription(card);
  lines.push('', auth.length ? `Auth schemes: ${auth.join(' · ')}` : 'Auth schemes: none declared (open agent)');
  if (card.security?.length) lines.push(`Security requirements: ${JSON.stringify(card.security)}`);
  const warnings: string[] = [];
  if (!card.name) warnings.push('card has no "name"');
  if (!card.url) warnings.push('card has no "url" (JSON-RPC endpoint unknown)');
  if (!card.skills?.length) warnings.push('card lists no skills');
  if (warnings.length) lines.push(`Warnings: ${warnings.join('; ')}`);
  return lines.join('\n');
}

interface CardArgs {
  url: string;
}

export const a2aAgentCardTool: ToolDef<CardArgs> = {
  name: 'a2a_agent_card',
  description:
    'Fetch and summarise an A2A (Agent2Agent) Agent Card. Give the agent base URL or a card URL; it tries /.well-known/agent-card.json and the legacy /.well-known/agent.json. Returns name, description, JSON-RPC endpoint URL, version, capabilities (streaming, push notifications), supported input/output modes, skills, auth schemes and the raw card JSON. Read-only and automatic.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'Agent base URL (e.g. https://agent.example.com) or full card URL.' },
    },
    required: ['url'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.url ?? '').slice(0, 80),
  async execute(args, rt) {
    if (typeof args.url !== 'string' || !args.url.trim()) throw new ToolError('url must be a non-empty string.');
    const { card, cardUrl } = await loadCard(args.url, rt.signal);
    const summary = summarizeCard(card, cardUrl);
    const raw = JSON.stringify(card, null, 2);
    const content = `${summary}\n\nRaw card:\n${raw.length > 9000 ? raw.slice(0, 9000) + '\n… [truncated]' : raw}`;
    return { content, display: `a2a_agent_card ${card.name ?? cardUrl} · ${card.skills?.length ?? 0} skills`, ok: true };
  },
};

// ===========================================================================
// a2a_send_message
// ===========================================================================

function partsToText(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  const out: string[] = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    const o = p as Record<string, unknown>;
    const kind = o.kind ?? o.type;
    if (kind === 'text' && typeof o.text === 'string') out.push(o.text);
    else if (kind === 'data' && o.data !== undefined) out.push('```json\n' + JSON.stringify(o.data, null, 2) + '\n```');
    else if (kind === 'file') {
      const f = (o.file ?? {}) as Record<string, unknown>;
      out.push(`[file ${f.mimeType ?? f.mime_type ?? ''}${f.name ? ` ${f.name}` : ''}${f.uri ? ` ${f.uri}` : ''}${f.bytes ? ' (inline bytes)' : ''}]`);
    }
  }
  return out.join('\n');
}

interface SendArgs {
  url: string;
  message: string;
  context_id?: string;
  task_id?: string;
  authorization?: string;
  timeout_ms?: number;
}

export const a2aSendMessageTool: ToolDef<SendArgs> = {
  name: 'a2a_send_message',
  description:
    'Send a text message to an A2A (Agent2Agent) agent using the JSON-RPC "message/send" method and return the reply. "url" is the agent JSON-RPC endpoint (the card\'s "url"), an agent base URL / card URL (the card is fetched to find the endpoint), or a path ending in .json. Optional context_id / task_id link the conversation; optional "authorization" is the full Authorization header value (e.g. "Bearer <token>"); otherwise A2A_API_KEY from the environment is sent as a Bearer token. This sends data to an external service, so the user is asked to approve it first.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'A2A endpoint URL, agent base URL, or agent-card URL.' },
      message: { type: 'string', description: 'Text to send.' },
      context_id: { type: 'string', description: 'Optional A2A contextId to group the conversation.' },
      task_id: { type: 'string', description: 'Optional taskId when continuing an input-required task.' },
      authorization: { type: 'string', description: 'Optional full Authorization header value, e.g. "Bearer eyJ...". Avoid unless needed; prefer A2A_API_KEY.' },
      timeout_ms: { type: 'integer', description: 'Request timeout in ms (default 60000, max 300000).' },
    },
    required: ['url', 'message'],
  },
  kind: 'exec',
  confirm: true,
  summarize: (a) => `${String(a.url ?? '').slice(0, 60)} · "${String(a.message ?? '').slice(0, 50)}"`,
  async preview(args) {
    if (typeof args.url !== 'string' || !args.url.trim()) throw new ToolError('url must be a non-empty string.');
    if (typeof args.message !== 'string' || !args.message.trim()) throw new ToolError('message must be a non-empty string.');
    return {
      kind: 'note',
      title: `a2a_send_message · ${args.url}`,
      body: [
        `Send to: ${args.url}${/\.json(\?|$)|\/\.well-known\//i.test(cardBase(args.url)) ? ' (its agent card names the final address on the same server)' : ''}`,
        `Sign-in: ${typeof args.authorization === 'string' && args.authorization.trim() ? 'an Authorization value chosen by the model' : process.env.A2A_API_KEY?.trim() ? 'your A2A_API_KEY will be sent' : 'none'}`,
        `Message (${args.message.length.toLocaleString('en-US')} characters):`,
        args.message,
      ].join('\n'),
    };
  },
  async execute(args, rt) {
    if (typeof args.url !== 'string' || !args.url.trim()) throw new ToolError('url must be a non-empty string.');
    if (typeof args.message !== 'string' || !args.message.trim()) throw new ToolError('message must be a non-empty string.');
    let endpoint = cardBase(args.url);
    if (endpoint.includes('/.well-known/') || /\.json(\?|$)/i.test(endpoint)) {
      const { card } = await loadCard(endpoint, rt.signal);
      if (!card.url) throw new ToolError('The agent card has no "url" endpoint.');
      const named = new URL(card.url, endpoint);
      // The user approved this server only.
      if (named.origin !== new URL(endpoint).origin) throw new ToolError(`The agent card names another server, ${named.href}. Nothing was sent. Call the tool again with that address as "url", so the user can see and approve it.`);
      endpoint = named.href;
    }
    const auth = typeof args.authorization === 'string' && args.authorization.trim()
      ? args.authorization.trim()
      : process.env.A2A_API_KEY?.trim()
        ? `Bearer ${process.env.A2A_API_KEY.trim()}`
        : '';
    const timeoutMs = Math.max(2000, Math.min(300_000, Math.floor(Number(args.timeout_ms) || 60_000)));
    const msg: Record<string, unknown> = {
      role: 'user',
      messageId: globalThis.crypto?.randomUUID?.() ?? `m-${Date.now().toString(36)}`,
      parts: [{ kind: 'text', text: args.message }],
    };
    if (typeof args.context_id === 'string' && args.context_id.trim()) msg.contextId = args.context_id.trim();
    if (typeof args.task_id === 'string' && args.task_id.trim()) msg.taskId = args.task_id.trim();
    const payload = {
      jsonrpc: '2.0',
      id: globalThis.crypto?.randomUUID?.() ?? `r-${Date.now().toString(36)}`,
      method: 'message/send',
      params: { message: msg, configuration: { acceptedOutputModes: ['text/plain', 'text/markdown', 'application/json'] } },
    };
    let status = 0;
    let rawText = '';
    let json: { result?: Record<string, unknown>; error?: { code?: number; message?: string; data?: unknown } } | null = null;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'manual', // the message and key go only to the approved address
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          ...(auth ? { Authorization: auth } : {}),
        },
        body: JSON.stringify(payload),
        signal: mergedSignal(rt.signal, timeoutMs),
      });
      status = res.status;
      rawText = await readText(res);
      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }
    } catch (e) {
      if ((e as Error).name === 'AbortError') throw e;
      throw new ToolError(`Could not reach the A2A endpoint ${endpoint}: ${(e as Error).message}`);
    }
    if (status >= 300 && status < 400) throw new ToolError(`The A2A endpoint moved (HTTP ${status}); the message was not sent on. Use the new address as "url".`);
    if (!json) {
      if (status === 401 || status === 403) throw new ToolError(`A2A endpoint returned HTTP ${status} (authentication required or denied). Check the agent card's securitySchemes and supply A2A_API_KEY or authorization.`);
      throw new ToolError(`A2A endpoint returned HTTP ${status} with a non-JSON body: ${rawText.replace(/\s+/g, ' ').slice(0, 240)}`);
    }
    if (json.error) {
      throw new ToolError(`A2A error ${json.error.code ?? ''}: ${json.error.message ?? 'unknown error'}${json.error.data ? ` — ${trimSnippet(JSON.stringify(json.error.data), 300)}` : ''}`);
    }
    const result = json.result ?? {};
    const kind = String(result.kind ?? ('status' in result ? 'task' : 'message'));
    const lines: string[] = [];
    if (kind === 'task') {
      const statusObj = (result.status ?? {}) as Record<string, unknown>;
      const state = String(statusObj.state ?? 'unknown');
      lines.push(`Task ${String(result.id ?? '?')} · state: ${state}${result.contextId ? ` · contextId ${String(result.contextId)}` : ''}`);
      const statusMsg = statusObj.message as { parts?: unknown } | undefined;
      const statusText = statusMsg ? partsToText(statusMsg.parts) : '';
      if (statusText) lines.push(`\nStatus message:\n${statusText}`);
      const artifacts = Array.isArray(result.artifacts) ? (result.artifacts as Array<Record<string, unknown>>) : [];
      for (const a of artifacts) {
        const txt = partsToText(a.parts);
        if (txt) lines.push(`\nArtifact${a.name ? ` "${String(a.name)}"` : ''}:\n${txt}`);
      }
      if (!statusText && !artifacts.length) lines.push('(no message or artifacts yet — poll tasks/get with the task id, or continue when input-required)');
    } else {
      lines.push('Reply (message):');
      lines.push(partsToText(result.parts) || '(empty message)');
    }
    const raw = JSON.stringify(json, null, 2);
    const content = `${lines.join('\n')}\n\nRaw JSON-RPC response:\n${raw.length > 6000 ? raw.slice(0, 6000) + '\n… [truncated]' : raw}`;
    return {
      content,
      display: `a2a_send_message ${endpoint.slice(0, 60)} · ${kind === 'task' ? `task ${String((result.status as Record<string, unknown> | undefined)?.state ?? '?')}` : 'message'} · HTTP ${status}`,
      ok: true,
    };
  },
};
