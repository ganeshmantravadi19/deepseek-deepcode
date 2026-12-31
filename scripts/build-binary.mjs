#!/usr/bin/env node
/**
 * Compile deepcode into a standalone platform binary (no external Node 24 required).
 *
 * Supports:
 *   - `bun build --compile` (supports cross-compilation: linux-x64, darwin-arm64, win32-x64)
 *   - Node 24 Single Executable Application (`node --experimental-sea-config` + postject)
 *
 * Usage:
 *   node scripts/build-binary.mjs [--compiler auto|bun|sea] [--target host|linux-x64|darwin-arm64|win32-x64] [--out <path>] [--install-sdk]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUN_TARGETS = {
  'linux-x64': 'bun-linux-x64',
  'darwin-arm64': 'bun-darwin-arm64',
  'win32-x64': 'bun-windows-x64',
};

function parseArgs(argv) {
  const opts = { compiler: 'auto', target: 'host', out: '', installSdk: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--compiler') opts.compiler = argv[++i] ?? 'auto';
    else if (a === '--target') opts.target = argv[++i] ?? 'host';
    else if (a === '--out') opts.out = argv[++i] ?? '';
    else if (a === '--install-sdk') opts.installSdk = true;
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node scripts/build-binary.mjs [--compiler auto|bun|sea] [--target host|linux-x64|darwin-arm64|win32-x64] [--out <path>] [--install-sdk]');
      process.exit(0);
    }
  }
  return opts;
}

function hasProgram(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function hostTarget() {
  return `${process.platform}-${process.arch}`;
}

function defaultOutPath(target, installSdk) {
  const isWin = target.startsWith('win32') || (target === 'host' && process.platform === 'win32');
  const ext = isWin ? '.exe' : '';
  if (installSdk) return path.join(ROOT, 'sdk', 'python', 'src', 'deepseek_deepcode', 'bin', `deepcode${ext}`);
  return path.join(ROOT, 'dist', 'bin', `deepcode-${target === 'host' ? hostTarget() : target}${ext}`);
}

function buildWithBun(target, outPath) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const args = ['build', '--compile', path.join(ROOT, 'src', 'cli.ts'), '--outfile', outPath];
  if (target !== 'host') {
    const bunTarget = BUN_TARGETS[target];
    if (!bunTarget) throw new Error(`Unsupported target "${target}". Use one of: host, ${Object.keys(BUN_TARGETS).join(', ')}`);
    args.push('--target', bunTarget);
  }
  execFileSync('bun', args, { cwd: ROOT, stdio: 'inherit', windowsHide: true });
  return outPath;
}

function buildWithNodeSea(target, outPath) {
  if (target !== 'host' && target !== hostTarget()) {
    throw new Error(`Node SEA only compiles for the current host (${hostTarget()}); install Bun for cross-compiling ${target}.`);
  }
  execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit', windowsHide: true });
  const seaDir = path.join(ROOT, 'dist', 'sea');
  fs.mkdirSync(seaDir, { recursive: true });
  const blob = path.join(seaDir, 'sea-prep.blob');
  const cfgPath = path.join(seaDir, 'sea-config.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ main: path.join(ROOT, 'dist', 'cli.js'), output: blob, disableExperimentalSEAWarning: true }, null, 2),
    'utf8',
  );
  execFileSync(process.execPath, ['--experimental-sea-config', cfgPath], { cwd: ROOT, stdio: 'inherit', windowsHide: true });
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.copyFileSync(process.execPath, outPath);
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const postjectArgs = [
    'postject',
    outPath,
    'NODE_SEA_BLOB',
    blob,
    '--sentinel-fuse',
    'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2',
  ];
  if (process.platform === 'darwin') postjectArgs.push('--macho-segment-name', 'NODE_SEA');
  execFileSync(npx, postjectArgs, { cwd: ROOT, stdio: 'inherit', windowsHide: true });
  return outPath;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const outPath = opts.out ? path.resolve(opts.out) : defaultOutPath(opts.target, opts.installSdk);
  const compiler = opts.compiler === 'auto' ? (hasProgram('bun') ? 'bun' : 'sea') : opts.compiler;
  const built = compiler === 'bun' ? buildWithBun(opts.target, outPath) : buildWithNodeSea(opts.target, outPath);
  console.log(`Built standalone deepcode binary (${compiler}): ${built}`);
}

main();
