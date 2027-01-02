/**
 * Shared tool contracts: definitions, runtime context, previews and results.
 */
import type { DiffSummary } from '../diff.ts';
import type { Jobs } from '../jobs.ts';
import type { TaskStore } from '../tasks.ts';

export interface ToolRuntime {
  cwd: string;
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
  onFileEdited?: (absPath: string, before: string | null, after: string) => void;
  /** Persistent task memory (shared with the agent so task_list updates are seen immediately). */
  tasks?: TaskStore;
  /** Commands running in the background in this session. */
  jobs?: Jobs;
  /** Hand a question to a second agent that only reads (for sub_agent). */
  delegate?: (task: string) => Promise<{ text: string; steps: number; ok: boolean }>;
  /** Toolset activation hooks (provided by the agent) for the load_tools tool. */
  toolsetControl?: {
    active: () => string[];
    /** Activate toolsets and return the newly-available tool names. */
    activate: (names: string[]) => string[];
  };
}

export interface ToolPreview {
  kind: 'diff' | 'command' | 'note';
  title: string;
  path?: string;
  summary?: DiffSummary;
  /** A change of several files: one diff for each. */
  files?: ToolPreview[];
  /** Rows omitted from summary.rows for display (the model still sees exact content on execute). */
  truncated?: number;
  isNewFile?: boolean;
  command?: string;
  body?: string;
  /** Preview found nothing to do: skip approval and use this as the tool result. */
  noop?: string;
}

export interface ToolResult {
  content: string;
  display?: string;
  ok?: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface ToolDef<A = any> {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  kind: 'read' | 'write' | 'exec' | 'memory';
  /** When true the agent asks the user before executing (unless session-allowed). */
  confirm: boolean;
  /** Why this call needs approval although the tool as a whole does not, or null. */
  mustAsk?: (args: A) => string | null;
  /** What "always allow" covers for this call, such as one website; the whole tool when left out. */
  allowAs?: (args: A) => string;
  summarize: (args: A) => string;
  preview?: (args: A, rt: ToolRuntime) => Promise<ToolPreview | null>;
  execute: (args: A, rt: ToolRuntime) => Promise<ToolResult>;
}

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}
