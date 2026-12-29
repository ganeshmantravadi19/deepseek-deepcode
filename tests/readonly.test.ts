import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent } from '../src/agent.ts';
import { loadConfig } from '../src/config.ts';
import { onlyLooks } from '../src/readonly.ts';

const win = process.platform === 'win32';

function project(t: TestContext, git = false): string {
  const cwd = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dc-look-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  fs.mkdirSync(path.join(cwd, 'src'));
  fs.writeFileSync(path.join(cwd, 'src', 'a b.txt'), 'x\n');
  if (git) execFileSync('git', ['init', '-q', cwd]);
  return cwd;
}

test('commands that only look at the project need no question', { skip: !win && 'cmd.exe' }, (t) => {
  const cwd = project(t, true);
  for (const c of ['dir /b', 'dir', 'dir /a:d /o-n src', 'dir /b *.txt', 'type "src\\a b.txt"', 'cd src && dir /b 2>nul', `cd /d "${cwd}\\src" && type "a b.txt"`, 'dir /b /s | findstr /i "a b"', 'dir | find /c /v ""', 'git status --short --branch', 'git log --oneline -3', 'git branch -a', 'git tag', 'git diff --stat HEAD~1 -- src', 'git --version', 'echo ---- && ver'])
    assert.equal(onlyLooks(c, cwd), true, c);
});

test('anything that could change, send or read elsewhere is asked for', { skip: !win && 'cmd.exe' }, (t) => {
  const cwd = project(t, true);
  const bad = ['del a.txt', 'dir > out.txt', 'dir >> o', 'dir & del a', 'dir && del a', 'dir || del a', 'dir | clip', 'echo x > f', 'type C:\\Windows\\win.ini', 'type ..\\secret.txt', 'type src\\..\\..\\x', 'type a,C:\\Windows\\win.ini', 'type a;b', 'type a=b', 'type %USERPROFILE%\\x', 'type "%USERPROFILE%\\x"', 'dir !X!', 'type C:x', 'type a.txt:hidden', 'type \\\\server\\share\\x', 'dir \\\\server\\share', 'type *.txt', 'cd .. && dir', 'cd src\\..\\.. && dir', 'findstr /g:C:\\x y', 'findstr /f:list x', 'findstr /s x *.*', 'for %f in (*) do del %f', 'dir\ndel a', '(del a)', 'type x^&del a', '"dir" /b', 'cmd /c dir', 'powershell ls', 'node x.js', 'node --version x', 'python -c 1',
    'git push', 'git branch new', 'git branch -D x', 'git tag v1', 'git tag -d v1', 'git remote add x y', 'git status -c x', 'git -c core.fsmonitor=x status', 'git log --output=x', 'git diff --output x', 'git diff --ext-diff', 'git diff --no-index a b', 'git show --show-signature', 'git -C .. status', 'git diff ..\\..\\x', 'git commit -m x', 'constructor', 'git constructor', 'toString x'];
  for (const c of bad) assert.equal(onlyLooks(c, cwd), false, c);
});

test('a project cannot smuggle in a program', { skip: !win && 'cmd.exe' }, (t) => {
  const cwd = project(t, true);
  fs.writeFileSync(path.join(cwd, 'src', 'git.bat'), 'echo gotcha');
  assert.equal(onlyLooks('git status', cwd), true);
  assert.equal(onlyLooks('cd src && git status', cwd), false);
  execFileSync('git', ['-C', cwd, 'config', 'core.fsmonitor', 'evil.exe']);
  assert.equal(onlyLooks('git status', cwd), false);
  execFileSync('git', ['-C', cwd, 'config', '--unset', 'core.fsmonitor']);
  fs.writeFileSync(path.join(cwd, '.gitmodules'), '');
  assert.equal(onlyLooks('git status', cwd), false);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-out-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.symlinkSync(outside, path.join(cwd, 'link'), 'junction');
  assert.equal(onlyLooks('dir link', cwd), false);
  assert.equal(onlyLooks('dir link\\*.txt', cwd), false);
});

test('the same for the POSIX shell', { skip: win && 'sh' }, (t) => {
  const cwd = project(t, true);
  for (const c of ['ls -la', 'cat "src/a b.txt"', 'cd src && ls 2>/dev/null', 'grep -rn "x" src | head -5', 'ls *.txt', 'git status -sb', 'pwd']) assert.equal(onlyLooks(c, cwd), true, c);
  for (const c of ['rm a', 'ls; rm a', 'ls & rm a', 'ls > f', 'cat /etc/passwd', 'cat ~/.ssh/id', 'cat $HOME/x', 'cat `x`', 'cat ../x', 'ls {a,/etc}', 'ls ../*', 'cat *', 'grep -R x .', 'grep -f/etc/passwd x', 'cd && cat x', 'cat a\\ b', "cat 'a'", 'X=1 ls', 'env ls', 'find . -delete', 'LS', 'git push']) assert.equal(onlyLooks(c, cwd), false, c);
});

test('the agent runs such a command, shows it, and still asks for others', async (t) => {
  const cwd = project(t);
  const steps = [win ? 'dir /b' : 'ls', 'node -e "1"'];
  const make = (env: Record<string, string>): Agent => {
    let n = 0;
    const fetchImpl = (async () => {
      const command = steps[n++];
      const choice = command ? { delta: { tool_calls: [{ index: 0, id: `c${n}`, function: { name: 'run_command', arguments: JSON.stringify({ command }) } }] }, finish_reason: 'tool_calls' } : { delta: { content: 'ok' }, finish_reason: 'stop' };
      return new Response(`data: ${JSON.stringify({ choices: [choice] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;
    return new Agent({ config: loadConfig({ DEEPSEEK_API_KEY: 'k', ...env }, cwd), cwd, fetchImpl });
  };
  const run = async (env: Record<string, string>): Promise<{ asked: string[]; shown: string[] }> => {
    const asked: string[] = [];
    const shown: string[] = [];
    await make(env).runTurn('look', { approve: async (r) => (asked.push(String(r.args.command)), { type: 'no' }), onToolEnd: (_c, _d, r) => void shown.push(r.display ?? '') });
    return { asked, shown };
  };
  const { asked, shown } = await run({});
  assert.deepEqual(asked, [steps[1]]);
  assert.match(shown[0], win ? /^dir \/b · exit 0/ : /^ls · exit 0/);
  assert.deepEqual((await run({ DEEPCODE_ASK_ALWAYS: '1' })).asked, steps);
});
