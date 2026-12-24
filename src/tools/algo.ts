/**
 * Built-in algorithm tools (local, deterministic, no network):
 *   algo_graph  — shortest path (Dijkstra), topological sort, MST (Kruskal),
 *                 strongly connected components (Tarjan), connected components, BFS, DFS
 *   algo_string — Levenshtein distance + alignment, LCS, KMP search, longest
 *                 palindromic substring, anagram check, Z-function
 *   algo_number — factorization, primality (Miller-Rabin), prime sieve,
 *                 divisors, gcd/lcm/extended gcd, modular power, Euler totient
 */
import { ToolError, type ToolDef } from './types.ts';

// ===========================================================================
// Graph algorithms
// ===========================================================================

export interface GEdge {
  from: string;
  to: string;
  weight: number;
}

function normEdges(raw: unknown): { edges: GEdge[]; nodes: string[] } {
  if (!Array.isArray(raw)) throw new ToolError('edges must be an array of {from, to, weight?} objects or [from, to, weight?] tuples.');
  const edges: GEdge[] = [];
  const nodes = new Set<string>();
  for (const item of raw) {
    let from: unknown;
    let to: unknown;
    let weight: unknown;
    if (Array.isArray(item)) {
      [from, to, weight] = item;
    } else if (item && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      from = o.from;
      to = o.to;
      weight = o.weight;
    }
    if (typeof from !== 'string' || typeof to !== 'string' || !from || !to) {
      throw new ToolError('Each edge needs non-empty string "from" and "to".');
    }
    const w = weight === undefined || weight === null ? 1 : Number(weight);
    if (!Number.isFinite(w)) throw new ToolError(`Edge ${from} -> ${to} has a non-numeric weight.`);
    edges.push({ from, to, weight: w });
    nodes.add(from);
    nodes.add(to);
  }
  return { edges, nodes: [...nodes] };
}

function adjacency(nodes: string[], edges: GEdge[], directed: boolean): Map<string, Array<{ to: string; weight: number }>> {
  const adj = new Map<string, Array<{ to: string; weight: number }>>();
  for (const n of nodes) adj.set(n, []);
  for (const e of edges) {
    adj.get(e.from)!.push({ to: e.to, weight: e.weight });
    if (!directed) adj.get(e.to)!.push({ to: e.from, weight: e.weight });
  }
  return adj;
}

class MinHeap<T> {
  private items: Array<{ key: number; val: T }> = [];
  get size(): number {
    return this.items.length;
  }
  push(key: number, val: T): void {
    const a = this.items;
    a.push({ key, val });
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].key <= a[i].key) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): { key: number; val: T } | undefined {
    const a = this.items;
    if (!a.length) return undefined;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].key < a[m].key) m = l;
        if (r < a.length && a[r].key < a[m].key) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

export function dijkstra(nodes: string[], edges: GEdge[], source: string, directed: boolean): { dist: Map<string, number>; prev: Map<string, string | null> } {
  for (const e of edges) if (e.weight < 0) throw new ToolError('Dijkstra requires non-negative weights.');
  const adj = adjacency(nodes, edges, directed);
  const dist = new Map<string, number>();
  const prev = new Map<string, string | null>();
  for (const n of nodes) dist.set(n, Infinity);
  dist.set(source, 0);
  const heap = new MinHeap<string>();
  heap.push(0, source);
  while (heap.size) {
    const { key: d, val: u } = heap.pop()!;
    if (d > (dist.get(u) ?? Infinity)) continue;
    for (const e of adj.get(u) ?? []) {
      const nd = d + e.weight;
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, u);
        heap.push(nd, e.to);
      }
    }
  }
  return { dist, prev };
}

export function kruskal(nodes: string[], edges: GEdge[]): { chosen: GEdge[]; total: number; components: number } {
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r)!;
    while (parent.get(x) !== r) {
      const nx = parent.get(x)!;
      parent.set(x, r);
      x = nx;
    }
    return r;
  };
  for (const n of nodes) parent.set(n, n);
  const sorted = [...edges].sort((a, b) => a.weight - b.weight);
  const chosen: GEdge[] = [];
  let total = 0;
  for (const e of sorted) {
    const ra = find(e.from);
    const rb = find(e.to);
    if (ra !== rb) {
      parent.set(ra, rb);
      chosen.push(e);
      total += e.weight;
    }
  }
  const roots = new Set(nodes.map(find));
  return { chosen, total, components: roots.size };
}

export function tarjanScc(nodes: string[], edges: GEdge[]): string[][] {
  const adj = adjacency(nodes, edges, true);
  let index = 0;
  const idx = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const out: string[][] = [];
  const strong = (v: string): void => {
    idx.set(v, index);
    low.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);
    for (const e of adj.get(v) ?? []) {
      const w = e.to;
      if (!idx.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, idx.get(w)!));
      }
    }
    if (low.get(v) === idx.get(v)) {
      const comp: string[] = [];
      for (;;) {
        const w = stack.pop()!;
        onStack.delete(w);
        comp.push(w);
        if (w === v) break;
      }
      out.push(comp.sort());
    }
  };
  for (const n of nodes) if (!idx.has(n)) strong(n);
  return out;
}

export function topoSort(nodes: string[], edges: GEdge[]): { order?: string[]; cycleNodes?: string[] } {
  const adj = adjacency(nodes, edges, true);
  const indeg = new Map<string, number>();
  for (const n of nodes) indeg.set(n, 0);
  for (const e of edges) if (e.from !== e.to) indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  const queue: string[] = nodes.filter((n) => (indeg.get(n) ?? 0) === 0);
  const order: string[] = [];
  let qi = 0;
  while (qi < queue.length) {
    const u = queue[qi++];
    order.push(u);
    for (const e of adj.get(u) ?? []) {
      const d = (indeg.get(e.to) ?? 0) - 1;
      indeg.set(e.to, d);
      if (d === 0) queue.push(e.to);
    }
  }
  if (order.length === nodes.length) return { order };
  return { cycleNodes: nodes.filter((n) => (indeg.get(n) ?? 0) > 0).sort() };
}

function graphOp(args: Record<string, unknown>): string {
  const op = String(args.operation ?? '');
  const directed = args.directed !== false && args.directed !== 'false';
  const { edges, nodes } = normEdges(args.edges);
  const source = typeof args.source === 'string' ? args.source : undefined;
  const target = typeof args.target === 'string' ? args.target : undefined;
  if (source && !nodes.includes(source)) nodes.push(source);
  if (target && !nodes.includes(target)) nodes.push(target);

  if (op === 'shortest_path') {
    if (!source) throw new ToolError('shortest_path requires "source".');
    const { dist, prev } = dijkstra(nodes, edges, source, directed);
    const pathTo = (t: string): string[] | null => {
      if ((dist.get(t) ?? Infinity) === Infinity) return null;
      const path: string[] = [];
      let cur: string | null = t;
      while (cur !== null && cur !== undefined) {
        path.push(cur);
        cur = prev.get(cur) ?? null;
        if (cur === source) {
          path.push(source);
          break;
        }
      }
      return path.reverse();
    };
    if (target) {
      const p = pathTo(target);
      if (!p) return `No path from ${source} to ${target} (${directed ? 'directed' : 'undirected'} graph, ${nodes.length} nodes, ${edges.length} edges).`;
      return `Shortest path ${source} → ${target}: distance ${dist.get(target)}\nPath (${p.length} nodes): ${p.join(' → ')}`;
    }
    const reachable = nodes.filter((n) => (dist.get(n) ?? Infinity) < Infinity).sort((a, b) => dist.get(a)! - dist.get(b)!);
    const lines = reachable.map((n) => {
      const p = pathTo(n)!;
      return `  ${n}: ${dist.get(n)}${p.length > 1 ? `  (${p.join(' → ')})` : ''}`;
    });
    return `Shortest distances from ${source} (${directed ? 'directed' : 'undirected'}):\n${lines.join('\n')}`;
  }
  if (op === 'topological_sort') {
    if (!directed) return 'topological_sort treats edges as directed (the directed flag was false).';
    const r = topoSort(nodes, edges);
    if (r.order) return `Topological order:\n  ${r.order.join(' → ')}`;
    return `Graph has a cycle; no topological order. Nodes on or downstream of cycles: ${r.cycleNodes!.join(', ')}`;
  }
  if (op === 'mst') {
    const r = kruskal(nodes, edges);
    if (r.components > 1) {
      return `Minimum spanning forest (graph has ${r.components} connected components): total weight ${r.total}, ${r.chosen.length} edges\n${r.chosen.map((e) => `  ${e.from} — ${e.to} (${e.weight})`).join('\n')}`;
    }
    return `Minimum spanning tree: total weight ${r.total}, ${r.chosen.length} edges\n${r.chosen.map((e) => `  ${e.from} — ${e.to} (${e.weight})`).join('\n')}`;
  }
  if (op === 'scc') {
    const comps = tarjanScc(nodes, edges);
    const selfLoops = new Set(edges.filter((e) => e.from === e.to).map((e) => e.from));
    const interesting = comps.filter((c) => c.length > 1 || selfLoops.has(c[0]));
    const single = comps.filter((c) => !interesting.includes(c)).map((c) => c[0]);
    if (!interesting.length) return `No strongly connected components larger than one node: each of the ${nodes.length} nodes is a component of its own.`;
    return `Strongly connected components (${comps.length} in total, ${interesting.length} with a cycle):\n${interesting.map((c, i) => `  ${i + 1}. {${c.join(', ')}}`).join('\n')}${single.length ? `\n  Single nodes, each a component of its own: ${single.join(', ')}` : ''}`;
  }
  if (op === 'connected_components') {
    const adj = adjacency(nodes, edges, false);
    const seen = new Set<string>();
    const comps: string[][] = [];
    for (const n of nodes) {
      if (seen.has(n)) continue;
      const comp: string[] = [];
      const st = [n];
      seen.add(n);
      while (st.length) {
        const u = st.pop()!;
        comp.push(u);
        for (const e of adj.get(u) ?? []) {
          if (!seen.has(e.to)) {
            seen.add(e.to);
            st.push(e.to);
          }
        }
      }
      comps.push(comp.sort());
    }
    return `Connected components (${comps.length}):\n${comps.map((c, i) => `  ${i + 1}. {${c.join(', ')}}`).join('\n')}`;
  }
  if (op === 'bfs' || op === 'dfs') {
    if (!source) throw new ToolError(`${op} requires "source".`);
    const adj = adjacency(nodes, edges, directed);
    for (const k of adj.keys()) adj.get(k)!.sort((a, b) => a.to.localeCompare(b.to));
    const seen = new Set<string>([source]);
    const order: string[] = [];
    const parent = new Map<string, string | null>([[source, null]]);
    const depth = new Map<string, number>([[source, 0]]);
    if (op === 'bfs') {
      const q = [source];
      for (let qi = 0; qi < q.length; qi++) {
        const u = q[qi];
        order.push(u);
        for (const e of adj.get(u) ?? []) {
          if (!seen.has(e.to)) {
            seen.add(e.to);
            parent.set(e.to, u);
            depth.set(e.to, (depth.get(u) ?? 0) + 1);
            q.push(e.to);
          }
        }
      }
    } else {
      const st: string[] = [source];
      while (st.length) {
        const u = st.pop()!;
        order.push(u);
        const nbrs = [...(adj.get(u) ?? [])].reverse();
        for (const e of nbrs) {
          if (!seen.has(e.to)) {
            seen.add(e.to);
            parent.set(e.to, u);
            depth.set(e.to, (depth.get(u) ?? 0) + 1);
            st.push(e.to);
          }
        }
      }
    }
    const unreached = nodes.filter((n) => !seen.has(n));
    const lines = order.map((n) => `  ${n}${parent.get(n) ? ` ← ${parent.get(n)}` : ''} (depth ${depth.get(n) ?? 0})`);
    return `${op.toUpperCase()} from ${source} (order: ${order.join(', ')}):\n${lines.join('\n')}${unreached.length ? `\nUnreachable: ${unreached.join(', ')}` : ''}`;
  }
  throw new ToolError(`Unknown operation "${op}". Use: shortest_path, topological_sort, mst, scc, connected_components, bfs, dfs.`);
}

// ===========================================================================
// String algorithms
// ===========================================================================

export function levenshtein(a: string[], b: string[]): number {
  const m = b.length;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= m; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[m];
}

function levenshteinAlign(a: string[], b: string[]): string[] {
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = [];
  for (let i = 0; i <= n; i++) {
    const row = new Uint32Array(m + 1);
    row[0] = i;
    dp.push(row);
  }
  for (let j = 0; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  const ops: string[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1] && dp[i][j] === dp[i - 1][j - 1]) {
      ops.push(`  ${a[i - 1]}  ${b[j - 1]}  (match)`);
      i--;
      j--;
    } else if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) {
      ops.push(`  ${a[i - 1]}  ${b[j - 1]}  (substitute)`);
      i--;
      j--;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      ops.push(`  ${a[i - 1]}  -  (delete)`);
      i--;
    } else {
      ops.push(`  -  ${b[j - 1]}  (insert)`);
      j--;
    }
  }
  return ops.reverse();
}

export function lcsLength(a: string[], b: string[]): { len: number; seq: string[] } {
  const n = a.length;
  const m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const seq: string[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      seq.push(a[i - 1]);
      i--;
      j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) i--;
    else j--;
  }
  return { len: dp[n][m], seq: seq.reverse() };
}

export function zFunction(s: string): number[] {
  const n = s.length;
  const z = new Array<number>(n).fill(0);
  let l = 0;
  let r = 0;
  for (let i = 1; i < n; i++) {
    if (i < r) z[i] = Math.min(r - i, z[i - l]);
    while (i + z[i] < n && s[z[i]] === s[i + z[i]]) z[i]++;
    if (i + z[i] > r) {
      l = i;
      r = i + z[i];
    }
  }
  if (n) z[0] = n;
  return z;
}

function stringOp(args: Record<string, unknown>): string {
  const op = String(args.operation ?? '');
  if (typeof args.a !== 'string') throw new ToolError('"a" must be a string.');
  const a = args.a;
  const b = typeof args.b === 'string' ? args.b : undefined;
  const MAX = 2500;
  if (op === 'levenshtein' || op === 'lcs') {
    if (b === undefined) throw new ToolError(`${op} requires "b".`);
    const ac = [...a];
    const bc = [...b];
    if (ac.length > MAX || bc.length > MAX) throw new ToolError(`${op} supports strings up to ${MAX} characters.`);
    if (op === 'levenshtein') {
      const d = levenshtein(ac, bc);
      const sim = 1 - d / Math.max(1, ac.length, bc.length);
      const lines = ac.length * bc.length <= 40000 ? `\nAlignment (top = a, bottom = b):\n${levenshteinAlign(ac, bc).join('\n')}` : '';
      return `Levenshtein distance: ${d} (similarity ${(sim * 100).toFixed(1)}%)${lines}`;
    }
    const r = lcsLength(ac, bc);
    return `LCS length: ${r.len}\nLCS: ${r.seq.join('')}`;
  }
  if (op === 'kmp') {
    if (b === undefined) throw new ToolError('kmp requires "b" as the text to search (a = pattern).');
    const pat = [...a];
    const text = [...b];
    if (!pat.length) return 'Empty pattern matches at every position (0..' + text.length + ').';
    const pi = new Array<number>(pat.length).fill(0);
    for (let i = 1, k = 0; i < pat.length; i++) {
      while (k > 0 && pat[i] !== pat[k]) k = pi[k - 1];
      if (pat[i] === pat[k]) k++;
      pi[i] = k;
    }
    const hits: number[] = [];
    for (let i = 0, k = 0; i < text.length; i++) {
      while (k > 0 && text[i] !== pat[k]) k = pi[k - 1];
      if (text[i] === pat[k]) k++;
      if (k === pat.length) {
        hits.push(i - pat.length + 1);
        k = pi[k - 1];
      }
    }
    return hits.length ? `Pattern "${a}" found ${hits.length} time(s) in text at 0-based positions: ${hits.join(', ')}` : `Pattern "${a}" not found in the text.`;
  }
  if (op === 'palindrome') {
    const s = [...a];
    if (s.length > 5000) throw new ToolError('palindrome supports strings up to 5000 characters.');
    let best = '';
    const expand = (l: number, r: number): void => {
      while (l >= 0 && r < s.length && s[l] === s[r]) {
        if (r - l + 1 > best.length) best = s.slice(l, r + 1).join('');
        l--;
        r++;
      }
    };
    for (let i = 0; i < s.length; i++) {
      expand(i, i);
      expand(i, i + 1);
    }
    return best ? `Longest palindromic substring (length ${[...best].length}): ${best}` : 'No palindrome found.';
  }
  if (op === 'anagram') {
    if (b === undefined) throw new ToolError('anagram requires "b".');
    const norm = (s: string): string => [...s.toLowerCase()].filter((c) => /[\p{L}\p{N}]/u.test(c)).sort().join('');
    const na = norm(a);
    const nb = norm(b);
    return na === nb ? `Anagrams: yes (normalized "${na}")` : `Anagrams: no (a → "${na}", b → "${nb}")`;
  }
  if (op === 'z_function') {
    const s = [...a];
    if (s.length > 5000) throw new ToolError('z_function supports strings up to 5000 characters.');
    const z = zFunction(a);
    return `Z-array (length ${z.length}): ${z.join(', ')}`;
  }
  throw new ToolError(`Unknown operation "${op}". Use: levenshtein, lcs, kmp, palindrome, anagram, z_function.`);
}

// ===========================================================================
// Number theory
// ===========================================================================

function toBig(v: unknown, name: string, allowNegative = false): bigint {
  const s = typeof v === 'number' ? String(Math.trunc(v)) : typeof v === 'string' ? v.trim() : '';
  if (!/^-?\d+$/.test(s)) throw new ToolError(`"${name}" must be an integer.`);
  const n = BigInt(s);
  if (!allowNegative && n < 0n) throw new ToolError(`"${name}" must be non-negative.`);
  if (s.replace('-', '').length > 30) throw new ToolError(`"${name}" is too large (max 30 digits).`);
  return n;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  if (mod === 1n) return 0n;
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return result;
}

const SMALL_PRIMES = [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n];

export function isPrime(n: bigint): boolean {
  if (n < 2n) return false;
  for (const p of SMALL_PRIMES) {
    if (n === p) return true;
    if (n % p === 0n) return false;
  }
  if (n >= 1n << 64n) throw new ToolError('is_prime is deterministic only for n < 2^64.');
  let d = n - 1n;
  let s = 0;
  while (d % 2n === 0n) {
    d /= 2n;
    s++;
  }
  for (const a of SMALL_PRIMES) {
    let x = modPow(a, d, n);
    if (x === 1n || x === n - 1n) continue;
    let composite = true;
    for (let r = 1; r < s; r++) {
      x = (x * x) % n;
      if (x === n - 1n) {
        composite = false;
        break;
      }
    }
    if (composite) return false;
  }
  return true;
}

export function factorize(n: bigint): Array<[bigint, number]> {
  if (n < 2n) return [];
  if (n > 10n ** 18n) throw new ToolError('factorize supports n up to 10^18.');
  if (isPrime(n)) return [[n, 1]];
  const out: Array<[bigint, number]> = [];
  const div = (p: bigint): void => {
    let c = 0;
    while (n % p === 0n) {
      n /= p;
      c++;
    }
    if (c) out.push([p, c]);
  };
  for (const p of [2n, 3n, 5n]) div(p);
  for (let f = 7n; f * f <= n; f += 6n) {
    if (n % f === 0n) div(f);
    if (n % (f + 4n) === 0n) div(f + 4n);
  }
  if (n > 1n) out.push([n, 1]);
  return out;
}

function divisors(n: bigint): bigint[] {
  if (n <= 0n) throw new ToolError('divisors requires n >= 1.');
  if (n > 10n ** 18n) throw new ToolError('divisors supports n up to 10^18.');
  const factors = factorize(n);
  let ds = [1n];
  for (const [p, e] of factors) {
    const next: bigint[] = [];
    let pk = 1n;
    for (let k = 0; k <= e; k++) {
      for (const d of ds) next.push(d * pk);
      pk *= p;
    }
    ds = next;
  }
  return ds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function egcd(a: bigint, b: bigint): { g: bigint; x: bigint; y: bigint } {
  if (b === 0n) return { g: a < 0n ? -a : a, x: a < 0n ? -1n : 1n, y: 0n };
  const r = egcd(b, a % b);
  return { g: r.g, x: r.y, y: r.x - (a / b) * r.y };
}

function numberOp(args: Record<string, unknown>): string {
  const op = String(args.operation ?? '');
  if (op === 'primes') {
    const limit = Number(args.limit);
    if (!Number.isFinite(limit) || limit < 2 || limit > 2_000_000) throw new ToolError('primes requires "limit" between 2 and 2000000.');
    const n = Math.floor(limit);
    const sieve = new Uint8Array(n + 1);
    for (let i = 2; i * i <= n; i++) if (!sieve[i]) for (let j = i * i; j <= n; j += i) sieve[j] = 1;
    const primes: number[] = [];
    for (let i = 2; i <= n; i++) if (!sieve[i]) primes.push(i);
    const shown = primes.length > 300 ? primes.slice(0, 300).join(', ') + `, … (${primes.length - 300} more)` : primes.join(', ');
    return `There are ${primes.length} primes ≤ ${n}.\n${shown}`;
  }
  if (op === 'primes') return '';
  const n = toBig(args.n, 'n');
  if (op === 'is_prime') return `${n} is ${isPrime(n) ? 'prime' : 'not prime'}.`;
  if (op === 'factorize') {
    if (n < 2n) return `${n} has no prime factorization.`;
    const f = factorize(n);
    const check = f.reduce((acc, [p, e]) => acc * p ** BigInt(e), 1n);
    return `Prime factorization of ${n}:\n  ${f.map(([p, e]) => (e === 1 ? `${p}` : `${p}^${e}`)).join(' × ')}\n  Check: product = ${check}`;
  }
  if (op === 'divisors') {
    const ds = divisors(n);
    const sum = ds.reduce((a, b) => a + b, 0n);
    const shown = ds.length > 400 ? ds.slice(0, 400).join(', ') + `, … (${ds.length - 400} more)` : ds.join(', ');
    return `${n} has ${ds.length} divisors (σ(n) = ${sum}):\n  ${shown}`;
  }
  if (op === 'totient') {
    if (n < 1n) throw new ToolError('totient requires n >= 1.');
    const f = factorize(n);
    let phi = n;
    for (const [p] of f) phi = (phi / p) * (p - 1n);
    return `φ(${n}) = ${phi}`;
  }
  if (op === 'mod_pow') {
    const b = toBig(args.b ?? args.exp, 'b');
    const m = toBig(args.m ?? args.mod, 'm');
    if (m === 0n) throw new ToolError('modulus m must be non-zero.');
    return `${n}^${b} mod ${m} = ${modPow(n, b, m)}`;
  }
  const m = toBig(args.m ?? args.b, 'm');
  if (op === 'gcd' || op === 'lcm') {
    const g = egcd(n, m).g;
    if (op === 'gcd') return `gcd(${n}, ${m}) = ${g}`;
    const l = g === 0n ? 0n : (n / g) * m;
    return `lcm(${n}, ${m}) = ${l < 0n ? -l : l}`;
  }
  if (op === 'egcd') {
    const r = egcd(n, m);
    return `Extended Euclid for ${n}, ${m}:\n  gcd = ${r.g}\n  x = ${r.x}, y = ${r.y}\n  check: ${n}·${r.x} + ${m}·${r.y} = ${n * r.x + m * r.y}`;
  }
  throw new ToolError(`Unknown operation "${op}". Use: factorize, is_prime, primes, divisors, gcd, lcm, egcd, mod_pow, totient.`);
}

// ===========================================================================
// Tools
// ===========================================================================

export const algoGraphTool: ToolDef<Record<string, unknown>> = {
  name: 'algo_graph',
  description:
    'Run a graph algorithm locally and exactly. operation: "shortest_path" (Dijkstra, non-negative weights; needs source, optional target — returns distance and path), "topological_sort" (directed; reports cycles), "mst" (Kruskal minimum spanning tree/forest), "scc" (Tarjan strongly connected components), "connected_components", "bfs" or "dfs" (need source; returns order, parents, depths). edges: array of {from, to, weight?} (weight defaults to 1). directed defaults to true. Deterministic, no network.',
  parameters: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['shortest_path', 'topological_sort', 'mst', 'scc', 'connected_components', 'bfs', 'dfs'] },
      edges: { type: 'array', items: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, weight: { type: 'number' } }, required: ['from', 'to'] }, description: 'Edges as {from, to, weight?}.' },
      directed: { type: 'boolean', description: 'Treat edges as directed (default true).' },
      source: { type: 'string', description: 'Start node for shortest_path / bfs / dfs.' },
      target: { type: 'string', description: 'Optional end node for shortest_path.' },
    },
    required: ['operation', 'edges'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.operation}${a.source ? ` from ${a.source}` : ''}${a.target ? ` to ${a.target}` : ''}`,
  async execute(args) {
    const content = graphOp(args);
    return { content, display: `algo_graph · ${String(args.operation)}`, ok: true };
  },
};

export const algoStringTool: ToolDef<Record<string, unknown>> = {
  name: 'algo_string',
  description:
    'Run a string algorithm locally: "levenshtein" (edit distance + alignment of a→b), "lcs" (longest common subsequence), "kmp" (find pattern a in text b, 0-based positions), "palindrome" (longest palindromic substring of a), "anagram" (are a and b anagrams), "z_function" (Z-array of a). Deterministic, no network.',
  parameters: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['levenshtein', 'lcs', 'kmp', 'palindrome', 'anagram', 'z_function'] },
      a: { type: 'string', description: 'First string (the pattern for kmp).' },
      b: { type: 'string', description: 'Second string (the text for kmp) — needed for levenshtein, lcs, kmp, anagram.' },
    },
    required: ['operation', 'a'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.operation} · ${JSON.stringify(String(a.a ?? '')).slice(0, 40)}`,
  async execute(args) {
    const content = stringOp(args);
    return { content, display: `algo_string · ${String(args.operation)}`, ok: true };
  },
};

export const algoNumberTool: ToolDef<Record<string, unknown>> = {
  name: 'algo_number',
  description:
    'Exact number-theory operations on integers: "factorize" (prime factorization up to 10^18), "is_prime" (deterministic Miller-Rabin below 2^64), "primes" (sieve up to limit ≤ 2,000,000), "divisors", "totient", "gcd", "lcm", "egcd" (Bezout coefficients; second number in m), "mod_pow" (n^b mod m). Deterministic, no network.',
  parameters: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['factorize', 'is_prime', 'primes', 'divisors', 'totient', 'gcd', 'lcm', 'egcd', 'mod_pow'] },
      n: { type: 'string', description: 'Main integer (as a number or decimal string).' },
      m: { type: 'string', description: 'Second integer for gcd/lcm/egcd, or the modulus for mod_pow.' },
      b: { type: 'string', description: 'Exponent for mod_pow.' },
      limit: { type: 'integer', description: 'Upper limit for primes (sieve).' },
    },
    required: ['operation'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.operation}${a.n !== undefined ? ` ${a.n}` : ''}${a.limit !== undefined ? ` ≤ ${a.limit}` : ''}`,
  async execute(args) {
    const content = numberOp(args);
    return { content, display: `algo_number · ${String(args.operation)}`, ok: true };
  },
};
