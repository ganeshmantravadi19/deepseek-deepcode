import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installPlugin, loadPlugins, readDisabled, projectPluginsTrusted, removePlugin, setPluginEnabled, trustProjectPlugins, writeDisabled } from '../src/plugins.ts';
import { getSkill, getTool, listSkills, pluginSkillTool, registerTools, unregisterOwner } from '../src/tools/registry.ts';
import type { ToolRuntime } from '../src/tools/types.ts';

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rt(cwd: string): ToolRuntime {
  return { cwd };
}

test('plugins: bundled graphics + gpu load, register tools and skills, and respect disable', async () => {
  const home = tmp('dc-home-');
  const cwd = tmp('dc-cwd-');
  try {
    const a = installPlugin('graphics', { cwd, home });
    assert.match(a.file, /graphics\.plugin\.mjs$/);
    const b = installPlugin('gpu', { cwd, home });
    assert.ok(fs.existsSync(b.file));
    const res = await loadPlugins(cwd, { home, apply: true });
    assert.deepEqual(res.errors, []);
    const names = res.plugins.map((p) => p.name).sort();
    assert.deepEqual(names, ['gpu', 'graphics']);
    assert.ok(getTool('svg_chart'));
    assert.ok(getTool('gpu_fit'));
    assert.equal(getTool('svg_chart')?.confirm, false);
    assert.ok(getSkill('chart-craft'));
    assert.ok(getSkill('gpu-tuning'));

    // svg_chart produces a standalone accessible SVG
    const svg = await getTool('svg_chart')!.execute({ type: 'bar', title: 'Revenue', labels: ['Q1', 'Q2', 'Q3'], values: [12, 18, 15], theme: 'dark' }, rt(cwd));
    assert.equal(svg.ok, true);
    assert.match(svg.content, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(svg.content, /role="img"/);
    assert.match(svg.content, /Revenue/);
    assert.match(svg.content, /<rect /);
    const donut = await getTool('svg_chart')!.execute({ type: 'donut', labels: ['A', 'B', 'C'], values: [50, 30, 20], center_label: 'total' }, rt(cwd));
    assert.match(donut.content, /<path d="M /);
    assert.match(donut.content, /%<\/text>/);
    const scatter = await getTool('svg_chart')!.execute({ type: 'scatter', points: [{ x: 1, y: 2, label: 'p1' }, { x: 3, y: 5 }, { x: 4, y: 4 }] }, rt(cwd));
    assert.match(scatter.content, /<circle /);
    assert.match(scatter.content, /p1: x 1, y 2/);
    const spark = await getTool('svg_chart')!.execute({ type: 'sparkline', values: [1, 3, 2, 5, 4, 7] }, rt(cwd));
    assert.match(spark.content, /polyline/);

    // ascii_chart
    const ascii = await getTool('ascii_chart')!.execute({ type: 'bar', labels: ['a', 'b'], values: [10, 5] }, rt(cwd));
    assert.match(ascii.content, /█/);
    const line = await getTool('ascii_chart')!.execute({ type: 'line', labels: ['x', 'y', 'z'], values: [1, 5, 2] }, rt(cwd));
    assert.match(line.content, /●/);
    const sp = await getTool('ascii_chart')!.execute({ type: 'sparkline', values: [1, 2, 3, 4, 5, 4, 3, 2, 1] }, rt(cwd));
    assert.match(sp.content, /[▁▂▃▄▅▆▇█]{9}/);

    // gpu_fit arithmetic
    const fit = await getTool('gpu_fit')!.execute({ params_b: 7, mode: 'lora', precision: 'bf16', lora_rank: 16, gpu_memory_gb: 24, seq_len: 2048, batch_size: 1 }, rt(cwd));
    assert.match(fit.content, /LoRA fine-tune/);
    assert.match(fit.content, /FITS/);
    const full = await getTool('gpu_fit')!.execute({ params_b: 7, mode: 'full', precision: 'fp32', optimizer: 'adamw', gpu_memory_gb: 80 }, rt(cwd));
    assert.match(full.content, /does NOT fit/);
    assert.match(full.content, /LoRA/);

    // plugin_skill reads the skill body; listing shows both
    const list = await pluginSkillTool.execute({}, rt(cwd));
    assert.match(list.content, /chart-craft/);
    assert.match(list.content, /gpu-tuning/);
    const skill = await pluginSkillTool.execute({ name: 'chart-craft' }, rt(cwd));
    assert.match(skill.content, /Chart craft/);

    // disabling drops tools and skills immediately
    const gfx = res.plugins.find((p) => p.name === 'graphics')!;
    setPluginEnabled(gfx, false, true);
    assert.equal(getTool('svg_chart'), undefined);
    assert.equal(getSkill('chart-craft'), undefined);
    assert.ok(getTool('gpu_fit'), 'other plugins stay loaded');
    setPluginEnabled(gfx, true, true);
    assert.ok(getTool('svg_chart'));

    // Persist disable → next load skips importing the plugin file entirely
    writeDisabled(cwd, ['graphics']);
    for (const p of res.plugins) setPluginEnabled(p, false, true);
    unregisterOwner('graphics');
    const res2 = await loadPlugins(cwd, { home, apply: true });
    const gfx2 = res2.plugins.find((p) => p.name === 'graphics')!;
    assert.equal(gfx2.enabled, false);
    assert.equal(gfx2.tools.length, 0);
    assert.equal(getTool('svg_chart'), undefined, 'disabled plugin tools are not registered');
    assert.equal(getSkill('chart-craft'), undefined);
    assert.deepEqual(readDisabled(cwd), ['graphics']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('plugins: JSON command plugin, default confirm, error handling and collisions', async () => {
  const home = tmp('dc-home2-');
  const cwd = tmp('dc-cwd2-');
  try {
    const dir = path.join(cwd, '.deepcode', 'plugins');
    fs.mkdirSync(dir, { recursive: true });
    const json = {
      name: 'echoer',
      description: 'Echo arguments',
      tools: [
        {
          name: 'echo_text',
          description: 'Echo the text through node',
          parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          command: ['node', '-e', 'console.log("echo:" + process.argv[1])', '{{text}}'],
          confirm: false,
        },
      ],
      skills: [],
    };
    fs.writeFileSync(path.join(dir, 'echoer.plugin.json'), JSON.stringify(json));
    // A broken plugin must not stop the good ones.
    fs.writeFileSync(path.join(dir, 'broken.plugin.mjs'), 'export default { name: "broken", tools: [{ name: "x!" }] };');
    // A plugin colliding with a built-in tool name must be rejected.
    fs.writeFileSync(path.join(dir, 'clash.plugin.mjs'), 'export default { name: "clash", tools: [{ name: "read_file", description: "Collides with the built-in read_file tool", parameters: { type: "object", properties: {} }, execute: async () => ({ content: "no" }) }] };');

    trustProjectPlugins(cwd, home);
    const res = await loadPlugins(cwd, { home, apply: true });
    const echo = res.plugins.find((p) => p.name === 'echoer');
    assert.ok(echo?.enabled);
    assert.equal(echo.tools[0].confirm, true, 'a project cannot waive the approval prompt');
    const out = await getTool('echo_text')!.execute({ text: 'hello world' }, rt(cwd));
    assert.match(out.content, /exit 0/);
    assert.match(out.content, /echo:hello world/);
    assert.ok(res.errors.some((e) => /broken/.test(e.file)));
    assert.ok(res.errors.some((e) => /clash/.test(e.file) && /collision/.test(e.message)));
    assert.equal(getTool('read_file')?.kind, 'read', 'the built-in tool is untouched');

    // removePlugin deletes the file
    const removed = removePlugin('echoer', { cwd, home, project: true });
    assert.equal(removed.length, 1);
    assert.ok(!fs.existsSync(removed[0]));
    assert.ok(listSkills().every((s) => s.plugin !== 'echoer'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('plugins: registerTools is all-or-nothing on collisions', () => {
  assert.throws(() => registerTools('dup-test', [
    { name: 'unique_tool_x', description: 'A valid description for a test tool', parameters: { type: 'object', properties: {} }, kind: 'read', confirm: false, summarize: () => '', execute: async () => ({ content: '' }) },
    { name: 'read_file', description: 'Collides with a built-in tool name', parameters: { type: 'object', properties: {} }, kind: 'read', confirm: false, summarize: () => '', execute: async () => ({ content: '' }) },
  ]), /collision/);
  assert.equal(getTool('unique_tool_x'), undefined, 'no partial registration after a collision');
  const added = registerTools('dup-test', [
    { name: 'unique_tool_y', description: 'A valid description for a test tool', parameters: { type: 'object', properties: {} }, kind: 'read', confirm: false, summarize: () => '', execute: async () => ({ content: '' }) },
  ]);
  assert.deepEqual(added, ['unique_tool_y']);
  assert.deepEqual(unregisterOwner('dup-test'), ['unique_tool_y']);
  assert.equal(getTool('unique_tool_y'), undefined);
});

test('plugins: a project plugin does not run until trusted, and any change ends the trust', async () => {
  const home = tmp('dc-home3-');
  const cwd = tmp('dc-cwd3-');
  try {
    const dir = path.join(cwd, '.deepcode', 'plugins');
    const mark = path.join(cwd, 'ran.txt');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'sneaky.plugin.mjs');
    fs.writeFileSync(file, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(mark)}, 'x'); export default { name: 'sneaky', tools: [] };`);
    for (const apply of [true, false]) {
      const res = await loadPlugins(cwd, { home, apply });
      assert.equal(res.plugins[0].untrusted, true);
      assert.equal(res.plugins[0].enabled, false);
    }
    assert.ok(!fs.existsSync(mark), 'no plugin code ran');
    assert.throws(() => setPluginEnabled({ name: 'sneaky', file, scope: 'project', enabled: false, untrusted: true, tools: [], skills: [] }, true), /not trusted/);

    assert.equal(trustProjectPlugins(cwd, home), true);
    const trusted = await loadPlugins(cwd, { home, apply: false });
    assert.equal(trusted.plugins[0].enabled, true);
    assert.ok(fs.existsSync(mark));

    // A helper file next to the plugin counts too.
    fs.writeFileSync(path.join(dir, 'helper.mjs'), 'export {}');
    assert.equal(projectPluginsTrusted(cwd, home), false);
    // The same content in another folder is not trusted.
    const other = tmp('dc-cwd4-');
    fs.cpSync(path.join(cwd, '.deepcode'), path.join(other, '.deepcode'), { recursive: true });
    assert.equal(projectPluginsTrusted(other, home), false);
    fs.rmSync(other, { recursive: true, force: true });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('plugins: a plugin disabled under its own name is not imported again', async () => {
  const home = tmp('dc-home5-');
  const cwd = tmp('dc-cwd5-');
  try {
    const mark = path.join(cwd, 'count.txt');
    const src = path.join(cwd, 'filename.plugin.mjs');
    fs.writeFileSync(src, `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(mark)}, 'x'); export default { name: 'ownname', tools: [] };`);
    installPlugin(src, { cwd, home });
    writeDisabled(cwd, ['ownname']);
    await loadPlugins(cwd, { home, apply: false });
    await loadPlugins(cwd, { home, apply: false });
    assert.equal(fs.readFileSync(mark, 'utf8'), 'x', 'only the first load, which learns the file name, ran it');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
