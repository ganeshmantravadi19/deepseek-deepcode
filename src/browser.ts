/** Look at a page with the browser that is installed here, through its debugging connection: what it says, what breaks, and how it behaves when used. */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { childEnv, killTree } from './proc.ts';

export interface PageStep {
  click?: string;
  fill?: string;
  text?: string;
  wait_ms?: number;
}

export interface PageReport {
  title: string;
  text: string;
  problems: string[];
  /** One line for each step taken. */
  steps: string[];
  screenshot: string;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type Message = { id?: number; method?: string; params?: Record<string, never>; result?: unknown; error?: { message: string }; sessionId?: string };

class Connection {
  private readonly socket: WebSocket;
  private next = 1;
  private readonly open = new Map<number, { ok: (v: never) => void; no: (e: Error) => void }>();
  onEvent: (method: string, params: Record<string, never>) => void = () => undefined;
  session: string | undefined;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as Message;
      if (m.id === undefined) return this.onEvent(m.method ?? '', m.params ?? {});
      const waiting = this.open.get(m.id);
      this.open.delete(m.id);
      if (m.error) waiting?.no(new Error(m.error.message));
      else waiting?.ok(m.result as never);
    };
    socket.onclose = () => {
      for (const w of this.open.values()) w.no(new Error('the browser closed'));
      this.open.clear();
    };
  }

  static async to(url: string): Promise<Connection> {
    const socket = new WebSocket(url);
    await new Promise<void>((ok, no) => {
      socket.onopen = () => ok();
      socket.onerror = () => no(new Error('no connection to the browser'));
    });
    return new Connection(socket);
  }

  send<T>(method: string, params: object = {}): Promise<T> {
    const id = this.next++;
    return new Promise<T>((ok, no) => {
      this.open.set(id, { ok: ok as (v: never) => void, no });
      this.socket.send(JSON.stringify({ id, method, params, sessionId: this.session }));
    });
  }
}

/** Runs in the page. */
const USE = `(step) => {
  const find = (s) => { try { const e = document.querySelector(s); if (e) return e; } catch {} return [...document.querySelectorAll('button,a,[role=button],label,input[type=submit],summary')].find((e) => (e.innerText || e.value || '').trim() === s); };
  const el = find(step.click ?? step.fill);
  if (!el) return 'not found';
  el.scrollIntoView({ block: 'center' });
  if (step.click !== undefined) { if (el.disabled) return 'is disabled'; el.click(); return ''; }
  if (el instanceof HTMLSelectElement) el.value = step.text ?? '';
  else {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    if (!(el instanceof proto.constructor)) return 'is no field';
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, step.text ?? '');
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return '';
}`;

export async function checkPage(browser: string, url: string, steps: PageStep[], waitMs: number, signal?: AbortSignal): Promise<PageReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepcode-page-'));
  const profile = path.join(dir, 'profile');
  const child = spawn(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--disable-sync', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { env: childEnv(), windowsHide: true, detached: process.platform !== 'win32', stdio: 'ignore' });
  let failed: Error | undefined;
  child.on('error', (e) => (failed = e));
  let page: Connection | undefined;
  const work = async (): Promise<PageReport> => {
    const portFile = path.join(profile, 'DevToolsActivePort');
    let port = '';
    let wsPath = '';
    for (let i = 0; i < 200 && !wsPath; i++) {
      if (failed) throw failed;
      await sleep(100);
      try {
        [port, wsPath = ''] = fs.readFileSync(portFile, 'utf8').split('\n');
      } catch {
        // not written yet
      }
    }
    if (!wsPath) throw new Error('the browser did not start');
    const c = (page = await Connection.to(`ws://127.0.0.1:${port}${wsPath.trim()}`));
    const problems = new Set<string>();
    const addresses = new Map<string, string>();
    let loaded = false;
    c.onEvent = (method, p: Record<string, any>) => {
      if (method === 'Page.loadEventFired') loaded = true;
      else if (method === 'Network.requestWillBeSent') addresses.set(p.requestId, p.request.url);
      else if (method === 'Runtime.exceptionThrown') problems.add(`script error: ${p.exceptionDetails.exception?.description ?? p.exceptionDetails.text} (line ${p.exceptionDetails.lineNumber + 1} of ${p.exceptionDetails.url || 'the page'})`.slice(0, 600));
      else if (method === 'Runtime.consoleAPICalled' && p.type === 'error') problems.add(`console error: ${p.args.map((a: { value?: unknown; description?: string }) => a.value ?? a.description ?? '').join(' ')}`.slice(0, 600));
      else if (method === 'Network.responseReceived' && p.response.status >= 400) problems.add(`HTTP ${p.response.status}: ${p.response.url}`);
      else if (method === 'Network.loadingFailed' && !p.canceled) problems.add(`did not load (${p.errorText}): ${addresses.get(p.requestId) ?? ''}`);
      else if (method === 'Page.javascriptDialogOpening') {
        problems.add(`a dialog opened, which stops the page: ${p.message}`);
        void c.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => undefined);
      }
    };
    const { targetId } = await c.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    c.session = (await c.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    await Promise.all(['Page.enable', 'Runtime.enable', 'Network.enable'].map((m) => c.send(m)));
    const size = (width: number, height: number, mobile: boolean): Promise<unknown> => c.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
    const evaluate = async <T>(expression: string): Promise<T> => {
      const r = await c.send<{ result: { value: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
      return r.result.value;
    };
    await size(1280, 800, false);
    loaded = false;
    const nav = await c.send<{ errorText?: string }>('Page.navigate', { url });
    if (nav.errorText) throw new Error(`the page did not open: ${nav.errorText}`);
    for (let i = 0; i < 200 && !loaded; i++) await sleep(100);
    if (!loaded) problems.add('the page had not finished loading after 20 seconds');
    await sleep(waitMs);
    const taken: string[] = [];
    for (const s of steps) {
      const what = s.click !== undefined ? `click ${s.click}` : s.fill !== undefined ? `fill ${s.fill} with "${s.text ?? ''}"` : `wait ${s.wait_ms ?? 0} ms`;
      const wrong = s.click !== undefined || s.fill !== undefined ? await evaluate<string>(`(${USE})(${JSON.stringify(s)})`) : '';
      await sleep(Math.min(10_000, Math.max(0, Number(s.wait_ms) || (wrong ? 0 : 250))));
      taken.push(wrong ? `${what}: ${wrong}` : `${what}: done`);
      if (wrong) problems.add(`step failed: ${what}: ${wrong}`);
    }
    const { title, text } = await evaluate<{ title: string; text: string }>('({ title: document.title, text: (document.body?.innerText ?? "").replace(/\\n{3,}/g, "\\n\\n") })');
    if (!text.trim() && !(await evaluate<boolean>('!!document.querySelector("canvas,svg,img,video")'))) problems.add('the page is empty');
    const screenshot = path.join(dir, 'page.png');
    fs.writeFileSync(screenshot, Buffer.from((await c.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
    await size(390, 800, true);
    await sleep(300);
    const wide = await evaluate<string>('(() => { const w = innerWidth, d = document.documentElement; if (d.scrollWidth <= 391 && w <= 391) return ""; const e = [...document.body.querySelectorAll("*")].find((x) => x.getBoundingClientRect().right > 391); return Math.max(w, d.scrollWidth) + " pixels" + (e ? ", first at <" + e.tagName.toLowerCase() + (e.id ? "#" + e.id : e.classList[0] ? "." + e.classList[0] : "") + ">" : ""); })()');
    if (wide) problems.add(`on a phone (390 pixels wide) the page is too wide: ${wide}`);
    return { title, text, problems: [...problems], steps: taken, screenshot };
  };
  let timer: NodeJS.Timeout | undefined;
  let stop: (() => void) | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error('the page did not answer within 90 seconds')), 90_000);
        stop = () => no(new Error('cancelled by the user'));
        if (signal?.aborted) stop();
        signal?.addEventListener('abort', stop, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (stop) signal?.removeEventListener('abort', stop);
    void page?.send('Browser.close').catch(() => undefined);
    killTree(child);
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      // the browser may still hold it for a moment; it is in the temp folder
    }
  }
}
