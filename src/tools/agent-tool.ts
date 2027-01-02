/** sub_agent: a second agent with a conversation of its own looks something up and returns only its answer. It cannot change anything. */
import { ToolError, type ToolDef } from './types.ts';

export const subAgentTool: ToolDef<{ task: string }> = {
  name: 'sub_agent',
  description:
    'Give a question about this project to a second agent that reads and searches on its own and returns only its answer, so that the many files it reads do not fill this conversation. It changes nothing and knows nothing of this conversation: state the whole question, where to look and what the answer should contain. Use it for broad searches through many files, and call it several times in one reply for independent questions (they run side by side). Do not use it for what one or two reads would answer. It costs as much as any other model step.',
  parameters: {
    type: 'object',
    properties: { task: { type: 'string', description: 'The complete question or task, understandable on its own.' } },
    required: ['task'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => (a.task ?? '').split('\n')[0].slice(0, 80),
  async execute(args, rt) {
    if (!rt.delegate) throw new ToolError('sub_agent is not available here.');
    if (typeof args.task !== 'string' || !args.task.trim()) throw new ToolError('task must be a non-empty string.');
    const r = await rt.delegate(args.task.trim());
    return { content: r.text, display: `sub_agent · ${args.task.trim().split('\n')[0].slice(0, 60)} · ${r.steps} step${r.steps === 1 ? '' : 's'}${r.ok ? '' : ' · not finished'}`, ok: r.ok };
  },
};
