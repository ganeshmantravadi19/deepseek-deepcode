/** artifact_create and page_check: make a page that works on its own, and see how a page or web app behaves in a real browser. */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkPage, type PageStep } from '../browser.ts';
import { findBrowser } from '../office/system.ts';
import { resolveInside, writeFileTool } from './fs-tools.ts';
import { ToolError, type ToolDef } from './types.ts';

export const ARTIFACTS = 'artifacts';

interface ArtifactArgs {
  name: string;
  title: string;
  html: string;
}

function artifact(args: ArtifactArgs): { path: string; content: string } {
  const name = String(args.name ?? '').trim().toLowerCase().replace(/\.html?$/, '');
  if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(name)) throw new ToolError('name must be letters, digits and hyphens, such as "sales-dashboard".');
  if (typeof args.html !== 'string' || !args.html.trim()) throw new ToolError('html must be a non-empty string.');
  const outside = [...args.html.matchAll(/<(?:script|img|iframe|source|video|audio)\b[^>]*?\bsrc\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)|<link\b[^>]*?\bhref\s*=\s*["']?((?:https?:)?\/\/[^"'\s>]+)|(?:@import\s+(?:url\()?|url\()\s*["']?((?:https?:)?\/\/[^"'\s)]+)/gi)].map((m) => m[1] ?? m[2] ?? m[3]);
  if (outside.length) throw new ToolError(`The page must work on its own, without the network, but it loads: ${[...new Set(outside)].slice(0, 5).join(', ')}. Put styles, scripts and images (as data: or SVG) into the page.`);
  const title = String(args.title ?? '').trim() || name;
  const escaped = title.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const whole = /<html[\s>]/i.test(args.html);
  const content = whole ? args.html : `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${escaped}</title>\n</head>\n<body>\n${args.html.trim()}\n</body>\n</html>\n`;
  return { path: `${ARTIFACTS}/${name}.html`, content };
}

export const artifactCreateTool: ToolDef<ArtifactArgs> = {
  name: 'artifact_create',
  description:
    'Make a page that the user opens in the browser: a report, dashboard, diagram, small app, game or prototype. One HTML file with its styles and scripts inside, no frameworks or fonts from the network; it is saved as artifacts/<name>.html, and the same name replaces it. Make it usable on a phone and by keyboard, readable in light and dark. Use real data from the project, never invented figures. Check it with page_check, then tell the user to open it with /open <name>. For an application of several files or with a server, write the files of a project instead.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Short file name, such as "sales-dashboard".' },
      title: { type: 'string', description: 'Title of the page.' },
      html: { type: 'string', description: 'The whole page, or only what belongs into <body> (with <style> and <script>).' },
    },
    required: ['name', 'title', 'html'],
  },
  kind: 'write',
  confirm: true,
  summarize: (a) => a.name ?? '',
  preview: (args, rt) => writeFileTool.preview!(artifact(args), rt),
  async execute(args, rt) {
    const page = artifact(args);
    const r = await writeFileTool.execute(page, rt);
    return { ...r, content: `${r.content}\nCheck it with page_check { "target": "${page.path}" }. The user opens it with /open ${page.path.slice(ARTIFACTS.length + 1, -5)}` };
  },
};

interface CheckArgs {
  target: string;
  steps?: PageStep[];
  wait_ms?: number;
}

/** Only this project and this computer: a page may run scripts. */
function addressOf(target: unknown, cwd: string): string {
  const text = String(target ?? '').trim();
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      throw new ToolError(`"${text}" is no address.`);
    }
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new ToolError('page_check only opens pages of this project and of servers on this computer (http://localhost:…). Use web_fetch for others.');
    return url.href;
  }
  const abs = resolveInside(cwd, text);
  if (!/\.html?$/i.test(abs) || !fs.existsSync(abs)) throw new ToolError(`There is no HTML file "${text}" here.`);
  return pathToFileURL(abs).href;
}

export const pageCheckTool: ToolDef<CheckArgs> = {
  name: 'page_check',
  description:
    'Open a page in the installed browser, without a window, and report what a user would meet: the visible text, script and console errors, files that do not load, and whether it is too wide for a phone. With "steps" it uses the page first: click buttons, fill in fields. Target: an HTML file of this project or http://localhost:<port>. Use it after every change to a page or web app, and test what the user will do, not only that it opens. Start a development server with run_background first.',
  parameters: {
    type: 'object',
    properties: {
      target: { type: 'string', description: 'For example "artifacts/report.html" or "http://localhost:5173/".' },
      steps: {
        type: 'array',
        description: 'Taken in order, at most 30.',
        items: {
          type: 'object',
          properties: {
            click: { type: 'string', description: 'CSS selector, or the exact text of a button or link.' },
            fill: { type: 'string', description: 'CSS selector of a field.' },
            text: { type: 'string', description: 'What to put into the field.' },
            wait_ms: { type: 'integer', description: 'How long to wait afterwards.' },
          },
        },
      },
      wait_ms: { type: 'integer', description: 'How long to wait after loading (default 500, max 20000).' },
    },
    required: ['target'],
  },
  kind: 'exec',
  confirm: true,
  summarize: (a) => a.target ?? '',
  async preview(args, rt) {
    return { kind: 'command', title: 'page_check', command: `opens ${addressOf(args.target, rt.cwd)} in the browser without a window${Array.isArray(args.steps) && args.steps.length ? `, ${args.steps.length} step(s): ${JSON.stringify(args.steps).slice(0, 400)}` : ''}` };
  },
  async execute(args, rt) {
    const url = addressOf(args.target, rt.cwd);
    const browser = findBrowser();
    if (!browser) throw new ToolError('No browser found (Edge, Chrome or Chromium). Set DEEPCODE_BROWSER to its program.');
    if (args.steps !== undefined && !Array.isArray(args.steps)) throw new ToolError('steps must be a list.');
    let r;
    try {
      r = await checkPage(browser, url, (args.steps ?? []).slice(0, 30), Math.min(20_000, Math.max(0, Number(args.wait_ms ?? 500) || 0)), rt.signal);
    } catch (e) {
      throw new ToolError(`The page could not be checked: ${(e as Error).message}`);
    }
    const text = r.text.length > 6000 ? `${r.text.slice(0, 6000)}\n… [${r.text.length - 6000} more characters]` : r.text;
    return {
      content: [
        r.problems.length ? `${r.problems.length} problem(s):\n${r.problems.slice(0, 30).map((p) => `- ${p}`).join('\n')}` : 'No problems found.',
        ...(r.steps.length ? [`Steps:\n${r.steps.map((s) => `- ${s}`).join('\n')}`] : []),
        `Title: ${r.title || '(none)'}`,
        `Screenshot for the user (you cannot see it): ${r.screenshot}`,
        `Visible text${r.steps.length ? ' after the steps' : ''}:\n${text.trim() || '(none)'}`,
      ].join('\n\n'),
      display: `page_check · ${r.problems.length ? `${r.problems.length} problem${r.problems.length === 1 ? '' : 's'}` : 'no problems'} · ${path.basename(r.screenshot)}`,
      ok: r.problems.length === 0,
    };
  },
};
