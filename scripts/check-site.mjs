// Checks site/ against the code it describes, and keeps the two site files in step.
//
//   node scripts/check-site.mjs          check only (exit 1 on any failure)
//   node scripts/check-site.mjs --sync   copy the page into artifact.html first, then check
//
// What it checks:
//   - the tool count in the heading, and the catalogue: every built-in tool listed once,
//     no unknown names
//   - every bundled plugin (plugins/*.plugin.mjs) is named on the page, with its tools and skills
//   - copy buttons match their commands; the install commands match package.json / pyproject.toml
//   - "Node X.Y or newer" matches the engines field
//   - in-page links, aria references and the depth rail are consistent
//   - no remote assets beyond Google Fonts, no secret-looking strings
//   - site/artifact.html carries the same page (<style> onward) as site/index.html
//
// No network, no dependencies.
import fs from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = new URL('../', import.meta.url);
const read = (file) => fs.readFileSync(new URL(file, root), 'utf8');
const sync = process.argv.includes('--sync');

const failures = [];
const passed = [];
const ok = (msg) => passed.push(msg);
const fail = (msg) => failures.push(msg);

/* ---------------- files ---------------- */
let index, artifact;
try {
  index = read('site/index.html');
  artifact = read('site/artifact.html');
} catch (err) {
  console.error(`check-site: cannot read site files: ${err.message}`);
  process.exit(1);
}

if (sync) {
  // artifact.html keeps its claude.ai head (title + claude:search meta + font links) and
  // takes everything from <style> onward from index.html.
  const tail = index.slice(index.indexOf('<style>'));
  const at = artifact.indexOf('<style>');
  const head = at >= 0 ? artifact.slice(0, at) : '';
  if (!tail.startsWith('<style>') || !head) {
    console.error('check-site: cannot sync: both files need a <style> block and artifact.html needs its head.');
    process.exit(1);
  }
  const next = head + tail;
  if (next !== artifact) {
    fs.writeFileSync(new URL('site/artifact.html', root), next);
    artifact = next;
    console.log('check-site: synced site/artifact.html from site/index.html');
  }
}

/* ---------------- registry & plugins ---------------- */
const registry = await import(new URL('src/tools/registry.ts', root).href);
const tools = registry.TOOLS.map((t) => t.name);
const toolSet = new Set(tools);

const pluginDir = new URL('plugins/', root);
const plugins = [];
for (const file of fs.readdirSync(pluginDir).filter((f) => /\.plugin\.(mjs|js|ts)$/.test(f)).sort()) {
  try {
    const mod = await import(pathToFileURL(fileURLToPath(new URL(file, pluginDir))).href);
    const def = mod.default;
    if (def && typeof def.name === 'string') {
      plugins.push({ name: def.name, tools: (def.tools ?? []).map((t) => t.name), skills: (def.skills ?? []).map((s) => s.name) });
    } else {
      fail(`plugin ${file}: default export has no name`);
    }
  } catch (err) {
    fail(`plugin ${file}: cannot be imported (${err.message})`);
  }
}

/* ---------------- helpers ---------------- */
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' };
const decode = (s) => s.replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name) => ENTITIES[name]);

const ONES = { zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19 };
const TENS = { twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90 };
function wordsToNumber(text) {
  const words = text.toLowerCase().trim().split(/[\s-]+/).filter((w) => w && w !== 'and');
  if (!words.length) return null;
  let total = 0, current = 0;
  for (const w of words) {
    if (w in ONES) current += ONES[w];
    else if (w in TENS) current += TENS[w];
    else if (w === 'hundred') current *= 100;
    else if (w === 'thousand') { total += current * 1000; current = 0; }
    else return null;
  }
  return total + current;
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const mentions = (text, word) => new RegExp(`(^|[^A-Za-z0-9_-])${escapeRe(word)}($|[^A-Za-z0-9_-])`).test(text);

/* ---------------- tools: heading + catalogue ---------------- */
const countMatch = /<h2 id="h-tools">([^<]+?) tools before you add one\.<\/h2>/.exec(index);
if (!countMatch) {
  fail('tools heading: <h2 id="h-tools">… tools before you add one.</h2> not found');
} else {
  const words = countMatch[1];
  const n = wordsToNumber(words);
  if (n === null) fail(`tools heading: cannot read the number in "${words}" (write it as words, e.g. "Seventy-nine")`);
  else if (n !== tools.length) fail(`tools heading says ${n} ("${words}") but src/tools/registry.ts has ${tools.length} tools`);
  else ok(`tool count: "${words}" matches ${tools.length} tools in src/tools/registry.ts`);
}

const catStart = index.indexOf('<div class="index"');
const catEnd = index.indexOf('<div class="plugins-block"', catStart);
if (catStart < 0 || catEnd < 0) {
  fail('tool catalogue: <div class="index"> followed by <div class="plugins-block"> not found');
} else {
  const listed = [...index.slice(catStart, catEnd).matchAll(/<b>([a-z][a-z0-9_]*)<\/b>/g)].map((m) => m[1]);
  const seen = new Set();
  const dupes = listed.filter((n) => (seen.has(n) ? true : (seen.add(n), false)));
  const unknown = listed.filter((n) => !toolSet.has(n));
  const missing = tools.filter((n) => !seen.has(n));
  if (dupes.length) fail(`tool catalogue: listed more than once: ${[...new Set(dupes)].join(', ')}`);
  if (unknown.length) fail(`tool catalogue: not a tool in src/tools/registry.ts: ${[...new Set(unknown)].join(', ')}`);
  if (missing.length) fail(`tool catalogue: ${missing.length} tool(s) missing from the page: ${missing.join(', ')}`);
  if (!dupes.length && !unknown.length && !missing.length) ok(`tool catalogue: all ${tools.length} tools listed once, no unknown names`);
}

/* ---------------- plugins ---------------- */
const boxMatch = /(\w+) ship in the box:/.exec(index);
if (boxMatch) {
  const n = wordsToNumber(boxMatch[1]);
  if (n !== plugins.length) fail(`plugins: page says "${boxMatch[1]} ship in the box" but plugins/ holds ${plugins.length} (${plugins.map((p) => p.name).join(', ')})`);
  else ok(`plugins: "${boxMatch[0]}" matches plugins/ (${plugins.map((p) => p.name).join(', ')})`);
} else if (plugins.length) {
  fail('plugins: "… ship in the box:" line not found');
}
for (const p of plugins) {
  const re = new RegExp(`<li[^>]*>\\s*<span class="pl-name">${escapeRe(p.name)}</span>([\\s\\S]*?)<\\/li>`);
  const m = re.exec(index);
  if (!m) { fail(`plugins: ${p.name} is not described (no <li><span class="pl-name">${p.name}</span> …)`); continue; }
  const row = m[1];
  const absent = [...p.tools, ...p.skills].filter((name) => !mentions(row, name));
  if (absent.length) fail(`plugins: the ${p.name} entry does not name: ${absent.join(', ')}`);
  const clash = p.tools.filter((name) => toolSet.has(name));
  if (clash.length) fail(`plugins: ${p.name} tool(s) collide with built-in tools: ${clash.join(', ')}`);
  if (!absent.length) ok(`plugins: ${p.name} names its tools and skills (${[...p.tools, ...p.skills].join(', ')})`);
}

/* ---------------- copy buttons ---------------- */
let copyCount = 0;
const cmds = [...index.matchAll(/<div class="cmd"[^>]*>\s*<code>([\s\S]*?)<\/code>\s*<button[^>]*?data-copy=(?:"([^"]*)"|'([^']*)')/g)];
const badCopy = [];
for (const m of cmds) {
  copyCount++;
  const shown = decode(m[1].replace(/^<span class="prompt"[^>]*>[^<]*<\/span>/, '')).replace(/\s+/g, ' ').trim();
  const copied = decode(m[2] ?? m[3] ?? '').trim();
  if (shown !== copied) badCopy.push(`shows "${shown}" but copies "${copied}"`);
}
if (cmds.length < 4) fail(`copy buttons: expected commands with a Copy button, found ${cmds.length}`);
if (badCopy.length) fail(`copy buttons: ${badCopy.join('; ')}`);
else if (copyCount) ok(`copy buttons: all ${copyCount} copy exactly the command they sit beside`);

/* ---------------- package names and Node version ---------------- */
const pkg = JSON.parse(read('package.json'));
const npmMatches = [...index.matchAll(/npm install -g ([a-z0-9-]+)/g)].map((m) => m[1]);
const npmWrong = npmMatches.filter((n) => n !== pkg.name);
if (!npmMatches.length) fail('install: no "npm install -g …" command found');
else if (npmWrong.length) fail(`install: "npm install -g ${npmWrong[0]}" does not match package.json name "${pkg.name}"`);
else ok(`install: npm package name matches package.json ("${pkg.name}")`);

const pyName = /^name\s*=\s*"([^"]+)"/m.exec(read('sdk/python/pyproject.toml'))?.[1];
const pipMatches = [...index.matchAll(/pip install ([a-z0-9_-]+)/g)].map((m) => m[1]);
if (!pyName) fail('install: cannot read the name from sdk/python/pyproject.toml');
else if (!pipMatches.length) fail('install: no "pip install …" command found');
else if (pipMatches.some((n) => n !== pyName)) fail(`install: "pip install ${pipMatches.find((n) => n !== pyName)}" does not match the Python package name "${pyName}"`);
else ok(`install: Python package name matches pyproject.toml ("${pyName}")`);

const engineMin = /(\d+)\.(\d+)/.exec(pkg.engines?.node ?? '');
const nodeMention = [...index.matchAll(/Node (\d+)\.(\d+) or newer/g)].map((m) => `${m[1]}.${m[2]}`);
if (!engineMin) fail('engines: cannot read a minimum Node version from package.json engines');
else if (!nodeMention.length) fail('Node version: "Node X.Y or newer" not found on the page');
else if (nodeMention.some((v) => v !== `${engineMin[1]}.${engineMin[2]}`)) fail(`Node version: page says ${nodeMention.find((v) => v !== `${engineMin[1]}.${engineMin[2]}`)} but engines say ${engineMin[1]}.${engineMin[2]}`);
else ok(`Node version: page says ${engineMin[1]}.${engineMin[2]} or newer, engines agree`);

/* ---------------- page integrity ---------------- */
const ids = [...index.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
const idSet = new Set(ids);
const dupeIds = [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
if (dupeIds.length) fail(`ids: used more than once: ${dupeIds.join(', ')}`);

const deadLinks = [...index.matchAll(/href="#([^"]*)"/g)].map((m) => m[1]).filter((t) => t && !idSet.has(t));
if (deadLinks.length) fail(`links: href="#…" without a matching id: ${[...new Set(deadLinks)].join(', ')}`);
else ok('links: every #anchor has a matching id');

const ariaRefs = [...index.matchAll(/aria-(?:labelledby|describedby|controls|owns)="([^"]+)"/g)]
  .flatMap((m) => m[1].split(/\s+/))
  .filter((id) => id && !idSet.has(id));
if (ariaRefs.length) fail(`aria: reference to a missing id: ${[...new Set(ariaRefs)].join(', ')}`);
else ok('aria: every aria reference points at an existing id');

const rail = [...index.matchAll(/<li data-top="(\d+)"[^>]*>[\s\S]*?<span class="lab">([^<]*)<\/span>/g)];
const bands = [...index.matchAll(/<section class="band" id="[^"]+"[^>]*data-depth="(\d+)"/g)].map((m) => m[1]);
const railTops = rail.map((m) => m[1]);
if (rail.length < 2) fail('depth rail: list items not found');
else if (railTops.join(',') !== ['0', ...bands].join(',')) fail(`depth rail: marks ${railTops.join(', ')} do not match the sections (0, ${bands.join(', ')})`);
else if (rail.some((m) => m[2].trim() !== `${m[1]} m`)) fail('depth rail: a label does not match its data-top');
else ok(`depth rail: ${rail.length} marks line up with the hero and ${bands.length} sections`);

const bandK = [...index.matchAll(/<section class="band"[^>]*data-depth="(\d+)"[^>]*>[\s\S]*?<p class="band-k"><span>(\d+) m<\/span>/g)]
  .filter((m) => m[1] !== m[2]).map((m) => `${m[2]} m vs data-depth ${m[1]}`);
if (bandK.length) fail(`depth rail: band label differs from data-depth: ${bandK.join(', ')}`);

const allowedHosts = new Set(['fonts.googleapis.com', 'fonts.gstatic.com']);
const remote = [];
for (const m of index.replace(/<link rel="canonical"[^>]*>/g, '').matchAll(/<(?:link|script|img|iframe|source|audio|video)\b[^>]*?\b(?:href|src)\s*=\s*["'](https?:\/\/[^"']+)["']/g)) remote.push(m[1]);
for (const m of index.matchAll(/url\(\s*['"]?(https?:\/\/[^)'"]+)/g)) remote.push(m[1]);
const stray = remote.filter((u) => { try { return !allowedHosts.has(new URL(u).hostname); } catch { return true; } });
if (stray.length) fail(`remote assets: only Google Fonts is allowed, found: ${[...new Set(stray)].join(', ')}`);
else ok(`remote assets: none beyond Google Fonts (${remote.length} font link(s))`);

const secret = /(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/.exec(index);
if (secret) fail(`secrets: the page contains something key-like: ${secret[0].slice(0, 12)}…`);
else ok('secrets: nothing key-like on the page');

/* ---------------- index.html <-> artifact.html ---------------- */
const idxStyle = index.indexOf('<style>');
if (!/^<!doctype html>/i.test(index)) fail('index.html: does not start with <!doctype html>');
if (idxStyle < 0) fail('index.html: no <style> block');
if (!/<body[\s>]/.test(index)) fail('index.html: no <body>');

const artStyle = artifact.indexOf('<style>');
if (artStyle < 0) {
  fail('artifact.html: no <style> block (run: node scripts/check-site.mjs --sync)');
} else if (idxStyle >= 0) {
  const head = artifact.slice(0, artStyle);
  const same = artifact.slice(artStyle) === index.slice(idxStyle);
  if (!same) {
    const a = artifact.slice(artStyle).split('\n'), b = index.slice(idxStyle).split('\n');
    const line = a.findIndex((l, i) => l !== b[i]);
    fail(`artifact.html differs from index.html from <style> onward (first at tail line ${line + 1}); run: node scripts/check-site.mjs --sync`);
  } else if (!/<title>[^<]+<\/title>/.test(head)) {
    fail('artifact.html: head has no <title>');
  } else {
    ok('artifact.html: same page as index.html from <style> onward, with its own claude.ai head');
  }
}

/* ---------------- report ---------------- */
for (const line of passed) console.log(`ok    ${line}`);
for (const line of failures) console.error(`FAIL  ${line}`);
console.log(`\ncheck-site: ${passed.length} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
