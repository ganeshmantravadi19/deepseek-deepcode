/**
 * Built-in code review & local security scanning tools (deterministic, offline):
 *   code_review   — static review of a file or directory: security smells, risky
 *                   patterns, broad catches, debug leftovers, long functions, TODOs
 *   security_scan — security-only findings (secrets redacted, injection sinks,
 *                   TLS verification disabled, weak crypto, insecure URLs)
 */
import fs from 'node:fs';
import path from 'node:path';
import { ToolError, type ToolDef } from './types.ts';

const IGNORED = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.next', '.venv', 'venv', '__pycache__', '.deepcode', 'target', 'vendor', '.cache']);
const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.rb', '.go', '.java', '.kt', '.cs', '.php', '.rs', '.c', '.h', '.cpp', '.hpp', '.swift', '.sh', '.ps1', '.sql', '.html', '.vue', '.svelte', '.css', '.scss']);
const CONFIG_EXT = new Set(['.yml', '.yaml', '.json', '.toml', '.ini', '.env', '.conf', '.xml', '.md', '.txt', '.properties']);
const MAX_FILE_BYTES = 600_000;

type Severity = 'high' | 'medium' | 'low' | 'nit';
type Category = 'security' | 'reliability' | 'quality' | 'style' | 'docs';

export interface Finding {
  file: string;
  line: number;
  rule: string;
  severity: Severity;
  category: Category;
  message: string;
  fix: string;
  snippet?: string;
}

interface Rule {
  id: string;
  category: Category;
  severity: Severity;
  message: string;
  fix: string;
  /** Regex tested per line (unless fileRule). */
  re?: RegExp;
  languages?: 'brace' | 'hash' | 'any' | 'py' | 'js';
  /** Skip test/spec files for some style rules. */
  skipTests?: boolean;
  /** Do not show the matching text (secrets). */
  redact?: boolean;
  /** Custom matcher returns true when the line (with context) triggers. */
  test?: (line: string, lines: string[], idx: number, ext: string) => boolean;
}

const SECRET_KEY = /(api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|access[_-]?token|auth[_-]?token|private[_-]?key|db[_-]?pass)\s*[:=]\s*['"]([^'"\s]{8,})['"]/i;
const SECRET_PATTERNS: Array<{ id: string; re: RegExp; label: string }> = [
  { id: 'secret-aws-key', re: /\bAKIA[0-9A-Z]{16}\b/, label: 'AWS access key id' },
  { id: 'secret-private-key', re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/, label: 'private key block' },
  { id: 'secret-openai-style', re: /\bsk-[A-Za-z0-9_-]{20,}\b/, label: 'API secret key (sk-…)' },
  { id: 'secret-github-token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, label: 'GitHub token' },
  { id: 'secret-slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, label: 'Slack token' },
  { id: 'secret-google-api', re: /\bAIza[0-9A-Za-z_-]{30,}\b/, label: 'Google API key' },
  { id: 'secret-stripe', re: /\bsk_(?:live|test)_[0-9A-Za-z]{16,}\b/, label: 'Stripe secret key' },
];

function looksPlaceholder(value: string): boolean {
  return /(example|sample|dummy|placeholder|changeme|change_me|your[_-]?|xxxx|<|\$\{|\{\{|process\.env|os\.environ|%\(|\.\.\.)/i.test(value) || /^[*xX0-9_-]{0,12}$/.test(value);
}

const RULES: Rule[] = [
  {
    id: 'secret-literal',
    category: 'security',
    severity: 'high',
    message: 'Possible hardcoded credential in source',
    fix: 'Read it from the environment or a secret manager instead of a literal; rotate the exposed secret.',
    redact: true,
    test: (line) => {
      const m = SECRET_KEY.exec(line);
      if (!m) return false;
      return !looksPlaceholder(m[2]);
    },
  },
  ...SECRET_PATTERNS.map(
    (p): Rule => ({
      id: p.id,
      category: 'security',
      severity: 'high',
      message: `Possible ${p.label} in source`,
      fix: 'Remove the secret from the repository and rotate it; load credentials from the environment or a secret store.',
      redact: true,
      re: p.re,
    }),
  ),
  {
    id: 'eval-call',
    category: 'security',
    severity: 'high',
    message: 'Dynamic code execution (eval / new Function) with non-literal input can run attacker code',
    fix: 'Avoid eval; use JSON.parse for data or an explicit dispatch table. Never pass user input to it.',
    re: /\b(?:eval|new\s+Function|setTimeout|setInterval)\s*\(\s*(?!['"`]|\s*\d)/,
    skipTests: true,
    test: (line) => /\b(eval|new\s+Function)\s*\(/.test(line) && !/\b(eval|new\s+Function)\s*\(\s*['"`]/.test(line),
  },
  {
    id: 'dangerous-html',
    category: 'security',
    severity: 'high',
    message: 'Raw HTML sink (innerHTML / document.write / dangerouslySetInnerHTML)',
    fix: 'Use textContent or a sanitising library; never insert untrusted HTML.',
    re: /(\.innerHTML\s*[+]?=|document\.write\s*\(|dangerouslySetInnerHTML)/,
  },
  {
    id: 'command-injection',
    category: 'security',
    severity: 'high',
    message: 'Shell command built with dynamic input (possible command injection)',
    fix: 'Use execFile/spawn with an argument array and shell:false, or hard-code the command.',
    test: (line) => {
      const sink = /\b(child_process\.)?(exec|execSync)\s*\(|\bos\.system\s*\(|\bsubprocess\.(?:call|run|Popen|check_output)\s*\([^)]*shell\s*=\s*True/;
      if (!sink.test(line)) return false;
      return /\$\{|`\s*\+|\+\s*['"a-zA-Z]|f['"]|\.format\s*\(|%\s*\(|%\s*[a-zA-Z_]|shell\s*=\s*True/.test(line) || /\bexec(Sync)?\s*\(\s*[^'"`\s]/.test(line);
    },
  },
  {
    id: 'sql-concat',
    category: 'security',
    severity: 'medium',
    message: 'SQL statement assembled with string interpolation/concatenation',
    fix: 'Use parameterised queries (placeholders) instead of building SQL strings.',
    test: (line) => /\b(SELECT|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\b/i.test(line) && /(\$\{|`\s*\+|['"]\s*\+\s*[A-Za-z_]|%\s*[a-zA-Z_(]|\.format\s*\(|f['"])/.test(line),
  },
  {
    id: 'unsafe-deserialization',
    category: 'security',
    severity: 'high',
    message: 'Unsafe deserialisation or unsafe YAML load',
    fix: 'Use JSON or yaml.safe_load / SafeLoader; avoid pickle on untrusted data.',
    re: /\b(pickle\.loads?|yaml\.load\s*\((?![^)]*SafeLoader)|marshal\.loads|unserialize\s*\()/,
  },
  {
    id: 'tls-disabled',
    category: 'security',
    severity: 'high',
    message: 'TLS certificate verification disabled',
    fix: 'Remove verify=False / rejectUnauthorized:false; fix the certificate chain instead.',
    re: /(verify\s*=\s*False|rejectUnauthorized\s*:\s*false|NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0|InsecureSkipVerify\s*:\s*true)/,
  },
  {
    id: 'weak-crypto',
    category: 'security',
    severity: 'medium',
    message: 'Weak hash algorithm (MD5/SHA-1)',
    fix: 'Use SHA-256+ for integrity, and bcrypt/scrypt/argon2 for passwords.',
    re: /(createHash\s*\(\s*['"](?:md5|sha1)['"]|hashlib\.(?:md5|sha1)\s*\(|MessageDigest\.getInstance\s*\(\s*['"](?:MD5|SHA-?1)['"]|md5\.New|sha1\.New)/i,
  },
  {
    id: 'insecure-url',
    category: 'security',
    severity: 'low',
    message: 'Plain http:// URL (non-localhost)',
    fix: 'Use https:// for remote endpoints.',
    re: /http:\/\/(?!(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])[:/])[\w.-]+/,
    skipTests: true,
  },
  {
    id: 'broad-catch',
    category: 'reliability',
    severity: 'low',
    message: 'Overly broad or empty exception handler hides failures',
    fix: 'Catch the specific error, handle it, and re-throw or log unexpected ones.',
    test: (line, lines, idx) => {
      if (/^\s*except\s*(Exception|BaseException)?\s*(as\s+\w+)?\s*:\s*$/.test(line)) {
        const next = lines[idx + 1] ?? '';
        return /^\s*(pass|\.\.\.)\s*$/.test(next) || line.includes('BaseException');
      }
      return /catch\s*(\([^)]*\))?\s*\{\s*\}/.test(line) || /except\s*:\s*(pass)?\s*$/.test(line);
    },
  },
  {
    id: 'debug-leftover',
    category: 'quality',
    severity: 'low',
    message: 'Debug statement left in code',
    fix: 'Remove debugger statements before shipping; use a logger with levels instead of console.log.',
    re: /\bdebugger\s*;?|\balert\s*\(/,
    skipTests: true,
  },
  {
    id: 'console-log',
    category: 'quality',
    severity: 'nit',
    message: 'console.log in source code',
    fix: 'Use a logger or remove the debug output.',
    re: /\bconsole\.log\s*\(/,
    skipTests: true,
    languages: 'js',
  },
  {
    id: 'var-usage',
    category: 'style',
    severity: 'nit',
    message: 'var declaration',
    fix: 'Use const, or let when reassigned.',
    re: /^\s*var\s+[A-Za-z_$]/,
    skipTests: true,
    languages: 'js',
  },
  {
    id: 'todo-comment',
    category: 'docs',
    severity: 'nit',
    message: 'Unresolved TODO/FIXME/HACK marker',
    fix: 'Resolve it or link it to an issue.',
    re: /\b(TODO|FIXME|HACK|XXX)\b/,
  },
  {
    id: 'long-line',
    category: 'style',
    severity: 'nit',
    message: 'Very long line',
    fix: 'Wrap the line for readability.',
    test: (line, _l, _i, ext) => line.length > 160 && (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx' || ext === '.py'),
  },
];

function langOf(ext: string): Array<'js' | 'py' | 'hash' | 'any'> {
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.vue', '.svelte'].includes(ext)) return ['js', 'any'];
  if (ext === '.py') return ['py', 'any'];
  if (['.sh', '.rb', '.ps1', '.yml', '.yaml', '.toml'].includes(ext)) return ['hash', 'any'];
  return ['any'];
}

function isTestFile(rel: string): boolean {
  return /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$/i.test(rel);
}

function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 4000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function collectTargets(cwd: string, input: string): Array<{ abs: string; rel: string }> {
  const abs = path.resolve(cwd, input);
  const relCheck = path.relative(cwd, abs);
  if (relCheck === '..' || relCheck.startsWith('..' + path.sep) || path.isAbsolute(relCheck)) {
    throw new ToolError(`Path "${input}" is outside the working directory.`);
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch {
    throw new ToolError(`Path not found: ${input}`);
  }
  const out: Array<{ abs: string; rel: string }> = [];
  const rel = (p: string): string => path.relative(cwd, p).split(path.sep).join('/') || '.';
  if (st.isFile()) return [{ abs, rel: rel(abs) }];
  const walk = (dir: string, depth: number): void => {
    if (depth > 12 || out.length > 3000) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!IGNORED.has(e.name)) walk(p, depth + 1);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (CODE_EXT.has(ext) || CONFIG_EXT.has(ext) || e.name === '.env' || e.name.startsWith('.env.')) out.push({ abs: p, rel: rel(p) });
      }
    }
  };
  walk(abs, 0);
  return out;
}

export function reviewFile(
  rel: string,
  lines: string[],
  rules: Rule[],
  categoryFilter?: Category,
): Finding[] {
  const ext = path.extname(rel).toLowerCase() || (path.basename(rel).startsWith('.env') ? '.env' : '');
  const langs = langOf(ext);
  const testFile = isTestFile(rel);
  const isMd = ext === '.md' || ext === '.txt';
  const findings: Finding[] = [];
  if (isMd) return findings;

  const active = rules.filter((r) => {
    if (categoryFilter && r.category !== categoryFilter) return false;
    if (r.skipTests && testFile) return false;
    if (r.languages === 'js' && !langs.includes('js')) return false;
    if (r.languages === 'py' && !langs.includes('py')) return false;
    return true;
  });

  for (const rule of active) {
    const re = rule.re ? new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : rule.re.flags + 'g') : null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 2000) continue;
      let hit = false;
      if (rule.test) hit = rule.test(line, lines, i, ext);
      else if (re) {
        re.lastIndex = 0;
        hit = re.test(line);
      }
      if (!hit) continue;
      // Avoid flagging commented-out example lines for most rules? Keep them: secrets in comments matter.
      let snippet = line.trim();
      if (snippet.length > 140) snippet = snippet.slice(0, 140) + '…';
      if (rule.redact) {
        const nameOnly = SECRET_KEY.exec(line)?.[1] ?? snippet.replace(/['"][^'"]*['"]/g, '…');
        snippet = snippet.replace(/(['"])([^'"]{6,})(\1)/g, (m, q1, val) => (val.length >= 8 && !looksPlaceholder(val) ? `${q1}<redacted ${val.length} chars>${q1}` : m));
        void nameOnly;
        if (rule.re) snippet = snippet.replace(new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`), (m) => `<redacted ${m.length} chars>`);
      }
      findings.push({ file: rel, line: i + 1, rule: rule.id, severity: rule.severity, category: rule.category, message: rule.message, fix: rule.fix, snippet });
    }
  }

  // Long functions (> 80 lines) for brace languages and Python.
  if (!categoryFilter || categoryFilter === 'quality') {
    let start = -1;
    let baseDepth = 0;
    let depth = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/\/\/.*$/, '');
      for (const ch of line) {
        if (ch === '{') depth++;
        else if (ch === '}') depth = Math.max(0, depth - 1);
      }
      if (start === -1) {
        const fnLine = /\bfunction\b[^{]*\{|=>\s*\{|\b(?:const|let)\s+\w+\s*=\s*(?:async\s*)?\([^)]*\)\s*=>\s*\{/.test(line) && !langs.includes('py');
        const pyDef = /^\s*(?:async\s+)?def\s+\w+\s*\(/.test(line);
        if (fnLine && depth > baseDepth) {
          start = i;
          baseDepth = depth - 1;
        } else if (pyDef) {
          const indent = line.length - line.trimStart().length;
          let end = lines.length - 1;
          for (let j = i + 1; j < lines.length; j++) {
            if (lines[j].trim() === '') continue;
            const ind = lines[j].length - lines[j].trimStart().length;
            if (ind <= indent && !/^\s*[)\]}]/.test(lines[j])) {
              end = j - 1;
              break;
            }
          }
          const len = end - i + 1;
          if (len > 80) {
            findings.push({ file: rel, line: i + 1, rule: 'long-function', severity: 'low', category: 'quality', message: `Function is about ${len} lines long`, fix: 'Split it into smaller named helpers.' });
          }
        }
      } else if (depth <= baseDepth) {
        const len = i - start + 1;
        if (len > 80) {
          findings.push({ file: rel, line: start + 1, rule: 'long-function', severity: 'low', category: 'quality', message: `Function is about ${len} lines long`, fix: 'Split it into smaller named helpers.' });
        }
        start = -1;
      }
    }
  }
  return findings;
}

const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2, nit: 3 };

function formatFindings(findings: Finding[], scanned: number, target: string, label: string, maxFindings: number): { content: string; counts: Record<Severity, number>; shown: Finding[] } {
  const counts: Record<Severity, number> = { high: 0, medium: 0, low: 0, nit: 0 };
  for (const f of findings) counts[f.severity]++;
  findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
  const shown = findings.slice(0, maxFindings);
  const lines: string[] = [`${label} of ${target} — ${scanned} file${scanned === 1 ? '' : 's'} scanned · ${counts.high} high · ${counts.medium} medium · ${counts.low} low · ${counts.nit} nit`];
  for (const sev of ['high', 'medium', 'low', 'nit'] as Severity[]) {
    const group = shown.filter((f) => f.severity === sev);
    if (!group.length) continue;
    lines.push('', `${sev.toUpperCase()}`);
    for (const f of group) {
      lines.push(`  ${f.file}:${f.line}  [${f.rule}] ${f.message}`);
      lines.push(`      ${f.snippet}`);
      lines.push(`      fix: ${f.fix}`);
    }
  }
  if (findings.length > shown.length) lines.push('', `… ${findings.length - shown.length} more finding(s) not shown (raise max_findings).`);
  if (!findings.length) lines.push('', 'No findings. (Heuristic static scan — it complements tests and human review, it does not replace them.)');
  return { content: lines.join('\n'), counts, shown };
}

function scan(cwd: string, targetInput: string, rules: Rule[], category: Category | undefined, severityMin: Severity, maxFindings: number): { findings: Finding[]; scanned: number; target: string } {
  const targets = collectTargets(cwd, targetInput);
  const minOrder = SEVERITY_ORDER[severityMin];
  const findings: Finding[] = [];
  let scanned = 0;
  for (const t of targets) {
    if (scanned >= 2000) break;
    let buf: Buffer;
    try {
      const st = fs.statSync(t.abs);
      if (st.size > MAX_FILE_BYTES) continue;
      buf = fs.readFileSync(t.abs);
    } catch {
      continue;
    }
    if (isBinary(buf)) continue;
    const text = buf.toString('utf8');
    if (text.includes('\uFFFD') && (text.match(/\uFFFD/g) ?? []).length > 20) continue;
    if (/^\s*[{[]/.test(text) && (t.rel.endsWith('.json') || t.rel.endsWith('lock.json'))) {
      // minified JSON/lockfiles: skip
      if (text.length > 20_000) continue;
    }
    const lines = text.split(/\r?\n/);
    scanned++;
    const found = reviewFile(t.rel, lines, rules, category).filter((f) => SEVERITY_ORDER[f.severity] <= minOrder);
    findings.push(...found);
  }
  return { findings, scanned, target: targetInput };
}

interface ReviewArgs {
  path?: string;
  severity_min?: Severity;
  max_findings?: number;
}

export const codeReviewTool: ToolDef<ReviewArgs> = {
  name: 'code_review',
  description:
    'Static, deterministic code review of a file or directory inside the working directory (no network, no AI calls). Checks for secrets, injection sinks, raw HTML sinks, unsafe deserialisation, disabled TLS verification, weak hashes, SQL string building, plain http URLs, broad/empty exception handlers, debug statements, long functions, var/console.log, long lines and TODO markers. Findings carry severity (high/medium/low/nit), file:line, rule id, a redacted snippet and a fix suggestion. It is a heuristic first pass to complement reading the code and running tests.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File or directory to review (default ".").' },
      severity_min: { type: 'string', enum: ['high', 'medium', 'low', 'nit'], description: 'Lowest severity to include (default "low").' },
      max_findings: { type: 'integer', description: 'Maximum findings to print (default 60, max 200).' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `review ${a.path ?? '.'}`,
  async execute(args, rt) {
    const target = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.';
    const min = (['high', 'medium', 'low', 'nit'].includes(args.severity_min ?? '') ? args.severity_min : 'low') as Severity;
    const maxF = Math.max(1, Math.min(200, Math.floor(Number(args.max_findings) || 60)));
    const { findings, scanned, target: tgt } = scan(rt.cwd, target, RULES, undefined, min, maxF);
    const fmt = formatFindings(findings, scanned, tgt, 'Code review', maxF);
    return {
      content: fmt.content,
      display: `code_review ${tgt} · ${scanned} files · ${findings.length} finding${findings.length === 1 ? '' : 's'} (${fmt.counts.high} high)`,
      ok: true,
    };
  },
};

interface SecurityScanArgs {
  path?: string;
  max_findings?: number;
}

export const securityScanTool: ToolDef<SecurityScanArgs> = {
  name: 'security_scan',
  description:
    'Local security scan of a file or directory inside the working directory (deterministic, offline): hardcoded secrets (values redacted in the output), eval/new Function, raw HTML sinks, command injection, SQL concatenation, unsafe deserialisation, disabled TLS verification, weak hashes and plain http URLs. Returns findings grouped by severity with file:line and remediation. Use it before commits or reviews; it complements (does not replace) dependency scanning (dep_vuln_scan) and a real security review.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File or directory to scan (default ".").' },
      max_findings: { type: 'integer', description: 'Maximum findings to print (default 60, max 200).' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `security scan ${a.path ?? '.'}`,
  async execute(args, rt) {
    const target = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.';
    const maxF = Math.max(1, Math.min(200, Math.floor(Number(args.max_findings) || 60)));
    const { findings, scanned, target: tgt } = scan(rt.cwd, target, RULES, 'security', 'nit', maxF);
    const fmt = formatFindings(findings, scanned, tgt, 'Security scan', maxF);
    return {
      content: fmt.content,
      display: `security_scan ${tgt} · ${scanned} files · ${findings.length} finding${findings.length === 1 ? '' : 's'} (${fmt.counts.high} high)`,
      ok: true,
    };
  },
};
