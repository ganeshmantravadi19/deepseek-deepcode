// Fails unless every place that states the version agrees, and, on a tag build, the tag too.
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const read = (file) => fs.readFileSync(new URL(file, root), 'utf8');
const find = (file, pattern) => pattern.exec(read(file))?.[1] ?? '(not found)';

const lock = JSON.parse(read('package-lock.json'));
const found = {
  'package.json': JSON.parse(read('package.json')).version,
  'package-lock.json': lock.version,
  'package-lock.json (root package)': lock.packages[''].version,
  'src/ui.ts': find('src/ui.ts', /VERSION = '([^']+)'/),
  'sdk/python/pyproject.toml': find('sdk/python/pyproject.toml', /^version = "([^"]+)"/m),
  'sdk/python/src/deepseek_deepcode/__init__.py': find('sdk/python/src/deepseek_deepcode/__init__.py', /__version__ = "([^"]+)"/),
};
if (process.env.GITHUB_REF_TYPE === 'tag') found['git tag'] = (process.env.GITHUB_REF_NAME ?? '').replace(/^v/, '');

const versions = new Set(Object.values(found));
for (const [where, version] of Object.entries(found)) console.log(`${version.padEnd(12)} ${where}`);
if (versions.size !== 1) {
  console.error('\nThese versions must all be the same.');
  process.exit(1);
}
