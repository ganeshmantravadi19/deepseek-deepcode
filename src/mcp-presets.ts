/** Ready-made tool servers for browsers and phones: `deepcode mcp add edge` writes one into ~/.deepcode/mcp.json. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deepcodeHome } from './config.ts';

interface Entry {
  command: string;
  args: string[];
  env?: Record<string, string>;
  start: 'when-needed';
  about: string;
  /** Tools that only look and therefore need no approval. */
  allow: string[];
  hide?: string[];
  timeout_ms: number;
}

export interface Preset {
  title: string;
  entry: (home: string) => Entry;
}

// Fixed versions: a newer one is taken over here after it has been tried.
const PLAYWRIGHT = '@playwright/mcp@0.0.88';
const DEVTOOLS = 'chrome-devtools-mcp@1.11.0';
const MOBILE = '@mobilenext/mobile-mcp@1.0.25';

const START = { start: 'when-needed' as const, timeout_ms: 120_000 };

function browserFile(which: 'edge' | 'chrome'): string | null {
  const e = process.env;
  const spots =
    process.platform === 'win32'
      ? [e['ProgramFiles(x86)'], e.ProgramFiles, e.LOCALAPPDATA].filter((d): d is string => !!d).map((d) => path.join(d, which === 'edge' ? 'Microsoft/Edge/Application/msedge.exe' : 'Google/Chrome/Application/chrome.exe'))
      : process.platform === 'darwin'
        ? [which === 'edge' ? '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' : '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']
        : (which === 'edge' ? ['microsoft-edge', 'microsoft-edge-stable'] : ['google-chrome', 'google-chrome-stable']).map((n) => `/usr/bin/${n}`);
  return spots.find((p) => fs.existsSync(p)) ?? null;
}

function androidSdk(): string | null {
  const { ANDROID_HOME, ANDROID_SDK_ROOT, LOCALAPPDATA } = process.env;
  const spots = [ANDROID_HOME, ANDROID_SDK_ROOT, LOCALAPPDATA && path.join(LOCALAPPDATA, 'Android', 'Sdk'), path.join(os.homedir(), 'Library', 'Android', 'sdk'), path.join(os.homedir(), 'Android', 'Sdk')];
  return spots.find((p): p is string => !!p && fs.existsSync(path.join(p, 'platform-tools'))) ?? null;
}

/** Its own profile: the user's sign-ins, bookmarks and history stay out of reach. */
const profile = (home: string, name: string): string => path.join(home, 'browser', name);

const SEES = 'Opens a visible window with a browser profile of its own. If a page wants a sign-in, ask the user to do it in that window; never type passwords.';

function devtools(which: 'edge' | 'chrome', label: string): Preset {
  return {
    title: `${label}: use websites and find out why a page is slow or broken`,
    entry: (home) => {
      const file = browserFile(which);
      if (!file) throw new Error(`${label} was not found on this computer.`);
      return {
        ...START,
        command: 'npx',
        args: ['-y', DEVTOOLS, '--executablePath', file, '--userDataDir', profile(home, which), '--fileNavigations=false', '--no-usage-statistics', '--no-performance-crux', '--redactNetworkHeaders'],
        about: `use websites in ${label}, and look into a page: console, network, speed. Call take_snapshot to see the page as a list with a uid for each element, act on a uid, then take a snapshot again. ${SEES}`,
        allow: ['take_snapshot', 'take_screenshot', 'list_pages', 'list_console_messages', 'get_console_message', 'list_network_requests', 'get_network_request', 'get_css_styles', 'wait_for', 'performance_analyze_insight'],
      };
    },
  };
}

export const PRESETS: Record<string, Preset> = {
  playwright: {
    title: 'Playwright: use websites step by step, in Edge or Chrome',
    entry: (home) => {
      const which = browserFile('edge') ? 'msedge' : browserFile('chrome') ? 'chrome' : null;
      if (!which) throw new Error('Neither Edge nor Chrome was found on this computer.');
      return {
        ...START,
        command: 'npx',
        args: ['-y', PLAYWRIGHT, '--browser', which, '--user-data-dir', profile(home, 'playwright'), '--output-dir', path.join(home, 'browser', 'output'), '--image-responses', 'omit'],
        about: `use websites step by step: open, click, type, choose, scroll, tabs. Call browser_snapshot to see the page as a list with a ref for each element, act on a ref, then take a snapshot again. ${SEES}`,
        allow: ['browser_snapshot', 'browser_find', 'browser_take_screenshot', 'browser_console_messages', 'browser_network_requests', 'browser_network_request', 'browser_wait_for'],
        hide: ['browser_run_code_unsafe'],
      };
    },
  },
  edge: devtools('edge', 'Microsoft Edge'),
  chrome: devtools('chrome', 'Google Chrome'),
  phone: {
    title: 'Android and iPhone: try an app on an emulator, simulator or connected phone',
    entry: () => {
      const sdk = androidSdk();
      return {
        ...START,
        command: 'npx',
        args: ['-y', MOBILE],
        env: { MOBILEMCP_DISABLE_TELEMETRY: '1', ...(sdk ? { ANDROID_HOME: sdk } : {}) },
        about: 'try apps on an Android emulator or phone, or on an iPhone or its simulator (the simulator needs a Mac). List the devices first. List the elements on the screen before each tap and after it, and act on a ref; if the list is empty, the screen is still loading, so list again. ' +
          (sdk ? `If no device is there, start an emulator with run_background: "${path.join(sdk, 'emulator', 'emulator')}" -avd <name> (-list-avds shows the names); it needs about a minute. ` : '') +
          'Use a real phone only if the user named it, and never type passwords.',
        // Reading the screen asks, once for each phone with "always allow": it may show messages, contacts or photos, also on an emulator.
        allow: ['mobile_list_available_devices', 'mobile_get_screen_size', 'mobile_get_orientation'],
        // Rented phones in a cloud, and many actions under one approval.
        hide: ['mobile_login_to_cloud_provider', 'mobile_list_remote_devices', 'mobile_allocate_remote_device', 'mobile_release_remote_device', 'mobile_batch_commands'],
      };
    },
  },
};

const ALIASES: Record<string, string> = { android: 'phone', iphone: 'phone', ios: 'phone', mobile: 'phone', msedge: 'edge', 'chrome-devtools': 'chrome' };

type Config = Record<string, unknown> & { mcpServers: Record<string, unknown> };

function readConfig(file: string): Config {
  if (!fs.existsSync(file)) return { mcpServers: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    throw new Error(`${file} is not valid JSON, so it was left as it is: ${(e as Error).message}`);
  }
  const servers = (raw as Config)?.mcpServers;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || (servers !== undefined && (typeof servers !== 'object' || servers === null || Array.isArray(servers))) || (servers === undefined && 'servers' in raw)) {
    throw new Error(`${file} does not hold {"mcpServers": {…}}, so it was left as it is.`);
  }
  return { ...(raw as Config), mcpServers: { ...servers } };
}

function writeConfig(file: string, config: Config): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
}

/** `deepcode mcp list | add <name>… | remove <name>…`, and the same after /mcp. Returns the lines to show. */
export function mcpCommand(words: string[], home = deepcodeHome()): string[] {
  const file = path.join(home, 'mcp.json');
  const [action = 'list', ...rest] = words;
  const config = readConfig(file);
  if (action === 'list') {
    const own = Object.keys(config.mcpServers).filter((n) => !PRESETS[n]);
    return [
      ...Object.entries(PRESETS).map(([name, p]) => `${config.mcpServers[name] ? '●' : '○'} ${name.padEnd(11)} ${p.title}`),
      ...own.map((n) => `● ${n.padEnd(11)} your own entry`),
      '',
      `● is set up in ${file}. Set one up with: deepcode mcp add <name>`,
    ];
  }
  if (action !== 'add' && action !== 'remove') throw new Error(`unknown command "${action}". Use: list | add <name>… | remove <name>…`);
  const names = [...new Set(rest.map((n) => ALIASES[n.toLowerCase()] ?? n))];
  if (!names.length) throw new Error(`which one? ${Object.keys(PRESETS).join(', ')}`);
  const lines: string[] = [];
  for (const name of names) {
    if (action === 'remove') {
      if (!config.mcpServers[name]) throw new Error(`"${name}" is not in ${file}.`);
      delete config.mcpServers[name];
      lines.push(`Removed ${name}.`);
      continue;
    }
    const preset = Object.hasOwn(PRESETS, name) ? PRESETS[name] : undefined;
    if (!preset) throw new Error(`there is no ready-made server "${name}". There are: ${Object.keys(PRESETS).join(', ')}. Others go into ${file} by hand.`);
    if (config.mcpServers[name]) {
      lines.push(`${name} is set up already; your entry was left as it is.`);
      continue;
    }
    const entry = preset.entry(home);
    config.mcpServers[name] = entry;
    lines.push(`Added ${name}: ${preset.title}.`, `  It starts when a task needs it, and runs: ${entry.command} ${entry.args.join(' ')}`);
    if (name === 'phone' && !entry.env?.ANDROID_HOME) lines.push('  No Android SDK was found: install its platform-tools for Android phones and emulators.');
  }
  writeConfig(file, config);
  if (action === 'add') lines.push('The first start downloads the server from npm.');
  return lines;
}
