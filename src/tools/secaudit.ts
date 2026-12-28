/**
 * Built-in security audit tools:
 *   dep_vuln_scan — known vulnerabilities in npm / PyPI dependencies via OSV.dev (no API key)
 *   header_audit  — audit a URL's HTTP security headers and cookie flags
 */
import fs from 'node:fs';
import path from 'node:path';
import { fetchJson, fetchText, mergedSignal, publicFetch, trimSnippet } from './net.ts';
import { normalizeUrl } from './web.ts';
import { ToolError, type ToolDef } from './types.ts';

// ===========================================================================
// dep_vuln_scan (OSV.dev)
// ===========================================================================

interface PkgRef {
  ecosystem: 'npm' | 'PyPI';
  name: string;
  version: string;
  source: string;
}

interface OsvVuln {
  id?: string;
  summary?: string;
  details?: string;
  aliases?: string[];
  severity?: Array<{ type?: string; score?: string }>;
  database_specific?: { severity?: string };
  affected?: Array<{
    ranges?: Array<{ type?: string; events?: Array<{ introduced?: string; fixed?: string; last_affected?: string }> }>;
    versions?: string[];
  }>;
}

function cleanVersion(raw: string): string | null {
  const s = raw.trim().replace(/^[\^~>=<v\s]+/, '');
  const m = /^(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?|\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?(?=:|\s|$))/.exec(raw.trim().replace(/^[\^~>=<v\s]+/, ''));
  if (!m) return null;
  if (/^(file|link|workspace|git|github|http|https|npm|portal|patch):/i.test(raw.trim())) return null;
  return m[1];
}

function parseRequirementsTxt(text: string, file: string): { pkgs: PkgRef[]; unpinned: number } {
  const pkgs: PkgRef[] = [];
  let unpinned = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#')[0].trim();
    if (!line || line.startsWith('-')) continue;
    const m = /^([A-Za-z0-9_.\-]+)\s*(?:\[[^\]]*\])?\s*==\s*([^\s;]+)/.exec(line);
    if (m) pkgs.push({ ecosystem: 'PyPI', name: m[1], version: m[2], source: file });
    else if (/^[A-Za-z0-9_.\-]+/.test(line) && !/^[a-z]+:\/\//i.test(line)) unpinned++;
  }
  return { pkgs, unpinned };
}

function parsePackageJson(text: string, file: string): PkgRef[] {
  const pkgs: PkgRef[] = [];
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return pkgs;
  }
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const deps = json[section];
    if (!deps || typeof deps !== 'object') continue;
    for (const [name, raw] of Object.entries(deps as Record<string, unknown>)) {
      if (typeof raw !== 'string') continue;
      const version = cleanVersion(raw);
      if (version) pkgs.push({ ecosystem: 'npm', name, version, source: file });
    }
  }
  return pkgs;
}

function parsePackageLock(text: string, file: string): PkgRef[] {
  const pkgs: PkgRef[] = [];
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return pkgs;
  }
  const packages = json.packages;
  if (packages && typeof packages === 'object') {
    for (const [key, val] of Object.entries(packages as Record<string, unknown>)) {
      if (!key || typeof val !== 'object' || !val) continue;
      const v = val as Record<string, unknown>;
      if (typeof v.version !== 'string' || v.link) continue;
      const idx = key.lastIndexOf('node_modules/');
      if (idx === -1) continue;
      const name = key.slice(idx + 'node_modules/'.length);
      if (!name || name.includes('/node_modules/')) continue;
      pkgs.push({ ecosystem: 'npm', name, version: v.version, source: file });
    }
  } else if (json.dependencies && typeof json.dependencies === 'object') {
    const walk = (deps: Record<string, unknown>): void => {
      for (const [name, val] of Object.entries(deps)) {
        if (!val || typeof val !== 'object') continue;
        const v = val as Record<string, unknown>;
        if (typeof v.version === 'string') pkgs.push({ ecosystem: 'npm', name, version: v.version, source: file });
        if (v.dependencies && typeof v.dependencies === 'object') walk(v.dependencies as Record<string, unknown>);
      }
    };
    walk(json.dependencies as Record<string, unknown>);
  }
  return pkgs;
}

const SEVERITY_RANK: Record<string, number> = { CRITICAL: 4, HIGH: 3, MODERATE: 2, MEDIUM: 2, LOW: 1, UNKNOWN: 0 };

function vulnSeverity(v: OsvVuln): string {
  const ds = v.database_specific?.severity;
  if (typeof ds === 'string' && ds) return ds.toUpperCase();
  for (const s of v.severity ?? []) {
    if (s.type === 'CVSS_V3' || s.type === 'CVSS_V4') return 'scored';
  }
  return 'UNKNOWN';
}

function fixedVersions(v: OsvVuln): string[] {
  const out: string[] = [];
  for (const a of v.affected ?? []) {
    for (const r of a.ranges ?? []) {
      for (const e of r.events ?? []) {
        if (e.fixed && !out.includes(e.fixed)) out.push(e.fixed);
      }
    }
  }
  return out.slice(0, 4);
}

interface DepScanArgs {
  path?: string;
  max_vulns?: number;
}

export const depVulnScanTool: ToolDef<DepScanArgs> = {
  name: 'dep_vuln_scan',
  description:
    'Check dependencies for known vulnerabilities using the OSV.dev database (no API key). Reads package.json dependencies and package-lock.json (including transitive packages when present) for npm, and pinned requirements.txt entries for PyPI, in the given directory (default "."). Returns vulnerable packages with advisory id, severity, aliases (CVE), summary, fixed versions and links. Read-only and automatic. Limitations: only pinned versions are checked; OSV coverage varies by ecosystem; it is advisory, not a guarantee.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Directory (or single manifest file) to inspect (default ".").' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.path ?? '.'),
  async execute(args, rt) {
    const input = typeof args.path === 'string' && args.path.trim() ? args.path.trim() : '.';
    const abs = path.resolve(rt.cwd, input);
    let isDir = false;
    try {
      isDir = fs.statSync(abs).isDirectory();
    } catch {
      throw new ToolError(`Path not found: ${input}`);
    }
    const files: string[] = [];
    if (isDir) {
      for (const name of ['package.json', 'package-lock.json', 'requirements.txt']) {
        const p = path.join(abs, name);
        if (fs.existsSync(p)) files.push(p);
      }
      if (!files.length) {
        return { content: `No package.json, package-lock.json or requirements.txt found in ${input}.`, display: `dep_vuln_scan ${input} · no manifests`, ok: false };
      }
    } else files.push(abs);

    const seen = new Set<string>();
    const pkgs: PkgRef[] = [];
    let unpinned = 0;
    for (const f of files) {
      const rel = path.relative(rt.cwd, f).split(path.sep).join('/');
      const text = fs.readFileSync(f, 'utf8');
      const base = path.basename(f);
      let list: PkgRef[] = [];
      if (base === 'package.json') list = parsePackageJson(text, rel);
      else if (base === 'package-lock.json') list = parsePackageLock(text, rel);
      else if (base === 'requirements.txt') {
        const r = parseRequirementsTxt(text, rel);
        list = r.pkgs;
        unpinned += r.unpinned;
      }
      for (const p of list) {
        const key = `${p.ecosystem}|${p.name}|${p.version}`;
        if (!seen.has(key)) {
          seen.add(key);
          pkgs.push(p);
        }
      }
    }
    if (!pkgs.length) {
      return { content: `No pinned dependencies found in ${input} (${unpinned} unpinned line(s) skipped).`, display: `dep_vuln_scan ${input} · 0 pinned deps`, ok: false };
    }
    if (pkgs.length > 2000) pkgs.length = 2000;

    const vulnerable = new Map<string, string[]>(); // pkg key -> ids
    const CHUNK = 400;
    for (let start = 0; start < pkgs.length; start += CHUNK) {
      const chunk = pkgs.slice(start, start + CHUNK);
      const body = JSON.stringify({ queries: chunk.map((p) => ({ package: { name: p.name, ecosystem: p.ecosystem }, version: p.version })) });
      const res = await fetchJson<{ results?: Array<{ vulns?: Array<{ id?: string }> }> }>('https://api.osv.dev/v1/querybatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        signal: rt.signal,
      });
      (res.results ?? []).forEach((r, i) => {
        const p = chunk[i];
        const ids = (r.vulns ?? []).map((v) => v.id).filter((x): x is string => !!x);
        if (ids.length) vulnerable.set(`${p.ecosystem}|${p.name}|${p.version}`, ids);
      });
    }

    if (!vulnerable.size) {
      return {
        content: `No known vulnerabilities found by OSV for ${pkgs.length} pinned package(s) in ${input}. (Advisory check only; OSV coverage varies and unpinned packages were skipped: ${unpinned}.)`,
        display: `dep_vuln_scan ${input} · ${pkgs.length} packages · 0 known vulns`,
        ok: true,
      };
    }

    const ids = [...new Set([...vulnerable.values()].flat())].slice(0, 80);
    const details = new Map<string, OsvVuln>();
    await Promise.all(
      ids.map(async (id) => {
        try {
          details.set(id, await fetchJson<OsvVuln>(`https://api.osv.dev/v1/vulns/${encodeURIComponent(id)}`, { signal: rt.signal, timeoutMs: 15_000 }));
        } catch {
          // keep the id without details
        }
      }),
    );

    const lines: string[] = [];
    let totalVulns = 0;
    const pkgList = [...vulnerable.entries()]
      .map(([key, vids]) => ({ pkg: pkgs.find((p) => `${p.ecosystem}|${p.name}|${p.version}` === key)!, vids }))
      .sort((a, b) => b.vids.length - a.vids.length || a.pkg.name.localeCompare(b.pkg.name));
    for (const { pkg, vids } of pkgList) {
      totalVulns += vids.length;
      lines.push(`${pkg.name}@${pkg.version} (${pkg.ecosystem}, ${pkg.source}) — ${vids.length} advisor${vids.length === 1 ? 'y' : 'ies'}`);
      const sorted = [...vids].sort((a, b) => (SEVERITY_RANK[vulnSeverity(details.get(b) ?? {})] ?? 0) - (SEVERITY_RANK[vulnSeverity(details.get(a) ?? {})] ?? 0));
      for (const id of sorted) {
        const d = details.get(id);
        const sev = d ? vulnSeverity(d) : 'UNKNOWN';
        const aliases = (d?.aliases ?? []).filter((a) => a !== id).slice(0, 3).join(', ');
        const fixed = d ? fixedVersions(d) : [];
        const summary = trimSnippet(d?.summary ?? d?.details ?? '(no summary)', 160);
        lines.push(`  - ${id} [${sev}]${aliases ? ` (${aliases})` : ''}: ${summary}${fixed.length ? ` — fixed in ${fixed.join(', ')}` : ''}`);
        lines.push(`    https://osv.dev/vulnerability/${id}`);
      }
    }
    const content = `Dependency vulnerability scan of ${input} (OSV.dev) — ${pkgs.length} pinned package(s), ${pkgList.length} with known vulnerabilities, ${totalVulns} advisor${totalVulns === 1 ? 'y' : 'ies'}:\n\n${lines.join('\n')}\n\nAdvisory only: upgrade to a fixed version, re-lock transitive deps, and re-run.`;
    return {
      content,
      display: `dep_vuln_scan ${input} · ${pkgs.length} packages · ${pkgList.length} vulnerable · ${totalVulns} vuln${totalVulns === 1 ? '' : 's'}`,
      ok: true,
    };
  },
};

// ===========================================================================
// header_audit
// ===========================================================================

interface HeaderArgs {
  url: string;
}

export function evaluateHeaders(url: string, finalUrl: string, status: number, headers: Headers, setCookies: string[]): { grade: string; score: number; lines: string[] } {
  const lines: string[] = [];
  let points = 0;
  const total = 7;
  const mark = (ok: boolean, label: string, detail: string): void => {
    lines.push(`  [${ok ? 'PASS' : 'MISS'}] ${label}: ${detail}`);
    if (ok) points++;
  };
  const httpUrl = url.startsWith('https://') === false;
  const finalHttps = finalUrl.startsWith('https://');
  if (!finalHttps) lines.push(`  [FAIL] HTTPS: page served over ${finalUrl.split(':')[0]}:// (traffic can be read or modified)`);
  else if (httpUrl) lines.push(`  [PASS] HTTPS: redirected from http:// to ${finalUrl}`);
  else lines.push(`  [PASS] HTTPS: served over https`);

  const hsts = headers.get('strict-transport-security');
  if (hsts) {
    const maxAge = Number(/max-age=(\d+)/i.exec(hsts)?.[1] ?? 0);
    if (maxAge >= 15552000) {
      points++;
      lines.push(`  [PASS] Strict-Transport-Security: ${trimSnippet(hsts, 100)}`);
    } else {
      lines.push(`  [WARN] Strict-Transport-Security: max-age=${maxAge} is below the recommended 15552000 (180 days): ${trimSnippet(hsts, 80)}`);
    }
  } else lines.push('  [MISS] Strict-Transport-Security: missing (add max-age=31536000; includeSubDomains)');

  const csp = headers.get('content-security-policy');
  if (csp) {
    const weak = /unsafe-inline|unsafe-eval/.test(csp);
    if (weak) lines.push(`  [WARN] Content-Security-Policy: present but contains ${/unsafe-eval/.test(csp) ? 'unsafe-eval' : 'unsafe-inline'}: ${trimSnippet(csp, 110)}`);
    else {
      points++;
      lines.push(`  [PASS] Content-Security-Policy: ${trimSnippet(csp, 110)}`);
    }
  } else lines.push('  [MISS] Content-Security-Policy: missing (restrict script/style/frame sources)');

  const xcto = headers.get('x-content-type-options');
  mark(!!xcto && xcto.toLowerCase().includes('nosniff'), 'X-Content-Type-Options', xcto ?? 'missing (set nosniff)');

  const xfo = headers.get('x-frame-options');
  const fa = csp ? /frame-ancestors\s+([^;]+)/i.exec(csp) : null;
  mark(!!xfo || !!fa, 'Clickjacking protection', xfo ? `X-Frame-Options ${xfo}` : fa ? `CSP frame-ancestors ${fa[1].trim()}` : 'missing (X-Frame-Options DENY/SAMEORIGIN or CSP frame-ancestors)');

  const rp = headers.get('referrer-policy');
  mark(!!rp && !/unsafe-url/i.test(rp), 'Referrer-Policy', rp ?? 'missing (use strict-origin-when-cross-origin)');

  const pp = headers.get('permissions-policy') ?? headers.get('feature-policy');
  mark(!!pp, 'Permissions-Policy', pp ? trimSnippet(pp, 90) : 'missing (restrict camera, microphone, geolocation…)');

  const coop = headers.get('cross-origin-opener-policy');
  lines.push(`  [${coop ? 'PASS' : 'INFO'}] Cross-Origin-Opener-Policy: ${coop ?? 'not set'}`);
  if (coop) points++;

  // Cookies.
  if (setCookies.length) {
    lines.push('', '  Cookies set on this response:');
    for (const c of setCookies) {
      const name = c.split('=')[0].trim();
      const flags: string[] = [];
      const missing: string[] = [];
      if (/;\s*Secure\b/i.test(c)) flags.push('Secure');
      else missing.push('Secure');
      if (/;\s*HttpOnly\b/i.test(c)) flags.push('HttpOnly');
      else missing.push('HttpOnly');
      const ss = /;\s*SameSite=(\w+)/i.exec(c)?.[1];
      if (ss) flags.push(`SameSite=${ss}`);
      else missing.push('SameSite');
      if (missing.length) lines.push(`    [WARN] ${name}: missing ${missing.join(', ')}`);
      else lines.push(`    [PASS] ${name}: ${flags.join(', ')}`);
    }
  }

  // Information disclosure.
  const server = headers.get('server');
  const powered = headers.get('x-powered-by');
  if (server || powered) {
    lines.push('', `  [INFO] Information disclosure: ${[server ? `Server: ${server}` : '', powered ? `X-Powered-By: ${powered}` : ''].filter(Boolean).join(' · ')}`);
  }

  const ratio = points / total;
  const grade = ratio >= 0.85 ? 'A' : ratio >= 0.7 ? 'B' : ratio >= 0.5 ? 'C' : ratio >= 0.3 ? 'D' : 'F';
  return { grade, score: points, lines };
}

export const headerAuditTool: ToolDef<HeaderArgs> = {
  name: 'header_audit',
  description:
    'Fetch a URL (http/https) and audit its HTTP security headers (HTTPS/HSTS, Content-Security-Policy, X-Content-Type-Options, clickjacking protection, Referrer-Policy, Permissions-Policy, COOP), cookie flags (Secure, HttpOnly, SameSite) and information-disclosure headers (Server, X-Powered-By). Returns PASS/MISS/WARN lines and a simple grade. Read-only and automatic. Only checks the single response; treat missing headers in context.',
  parameters: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'URL to audit (https:// assumed if no scheme).' },
    },
    required: ['url'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.url ?? '').slice(0, 80),
  async execute(args, rt) {
    if (typeof args.url !== 'string' || !args.url.trim()) throw new ToolError('url must be a non-empty string.');
    const target = normalizeUrl(args.url);
    let res: Response;
    try {
      res = await publicFetch(target, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; deepcode-header-audit/0.1)',
          Accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
        },
        signal: mergedSignal(rt.signal, 20_000),
      });
    } catch (e) {
      if ((e as Error).name === 'AbortError' || e instanceof ToolError) throw e;
      throw new ToolError(`Could not fetch ${target}: ${(e as Error).message}`);
    }
    // Drain a small amount of the body so the connection can close cleanly, then cancel.
    try {
      await res.body?.cancel();
    } catch {
      // ignore
    }
    const setCookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
    const ev = evaluateHeaders(target, res.url || target, res.status, res.headers, setCookies);
    const content = `HTTP security header audit for ${res.url || target} (HTTP ${res.status}) — grade ${ev.grade} (${ev.score}/7 key headers)\n\n${ev.lines.join('\n')}\n\nNote: single-response check; headers on error pages, static assets or APIs may differ. CSP quality depends on the full policy, not presence alone.`;
    return {
      content,
      display: `header_audit ${(res.url || target).slice(0, 70)} · grade ${ev.grade} (${ev.score}/7)`,
      ok: true,
    };
  },
};
