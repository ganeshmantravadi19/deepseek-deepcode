/**
 * deepcode bundled plugin: graphics
 *   svg_chart   — clean, accessible SVG charts (bar, line, area, pie, donut, scatter, sparkline)
 *   ascii_chart — terminal-friendly bar / line / sparkline charts
 *   skill chart-craft — how to pick and style a chart
 * Zero dependencies. Pure ESM for Node 22.18+.
 */
import fs from 'node:fs';
import path from 'node:path';

const PALETTE = ['#6366F1', '#22D3EE', '#F59E0B', '#10B981', '#F472B6', '#A78BFA', '#EF4444', '#84CC16'];
const THEMES = {
  light: { text: '#0F172A', muted: '#64748B', grid: '#E2E8F0', bg: '#FFFFFF', card: '#F8FAFC' },
  dark: { text: '#E6EAF2', muted: '#94A3B8', grid: '#273041', bg: '#0B1020', card: '#141B2D' },
};

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function clip(s, max) {
  const t = String(s ?? '');
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function fmt(n) {
  if (!Number.isFinite(n)) return '0';
  if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (Math.abs(n) >= 1e4) return (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  if (Number.isInteger(n)) return String(n);
  return String(Number(n.toFixed(2)));
}

function niceScale(min, max, count = 5) {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return { lo: 0, hi: 1, ticks: [0, 1] };
  if (min === max) {
    if (min === 0) return { lo: 0, hi: 1, ticks: [0, 0.5, 1] };
    max = min > 0 ? min * 1.2 : min * 0.8;
    min = min > 0 ? 0 : max;
  }
  const span = max - min;
  const step0 = span / count;
  const mag = Math.pow(10, Math.floor(Math.log10(step0)));
  const norm = step0 / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10) * mag;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step * 1e-9; v += step) ticks.push(Number(v.toFixed(10)));
  return { lo, hi, ticks };
}

function asNumbers(arr, name) {
  if (!Array.isArray(arr) || arr.length === 0) throw new Error(`"${name}" must be a non-empty array of numbers`);
  return arr.map((v, i) => {
    const n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n)) throw new Error(`${name}[${i}] is not a finite number`);
    return n;
  });
}

function svgOpen(width, height, title, desc) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="chart-title chart-desc" font-family="Inter, ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif">\n  <title id="chart-title">${esc(title || 'Chart')}</title>\n  <desc id="chart-desc">${esc(desc || title || 'Chart')}</desc>`;
}

function legendSvg(items, x, y, theme) {
  let out = '';
  items.forEach((it, i) => {
    const ly = y + i * 18;
    out += `\n  <circle cx="${x + 5}" cy="${ly - 4}" r="5" fill="${it.color}" />\n  <text x="${x + 16}" y="${ly}" font-size="12" fill="${theme.text}">${esc(clip(it.name, 20))}</text>`;
  });
  return out;
}

function titleBlock(title, subtitle, width, theme) {
  let out = '';
  let top = 30;
  if (title) {
    out += `\n  <text x="24" y="30" font-size="18" font-weight="700" fill="${theme.text}">${esc(clip(title, 70))}</text>`;
    top = 42;
  }
  if (subtitle) {
    out += `\n  <text x="24" y="${title ? 50 : 30}" font-size="12" fill="${theme.muted}">${esc(clip(subtitle, 90))}</text>`;
    top = title ? 60 : 42;
  }
  void width;
  return { out, top };
}

function scatterSvg(args, theme, width, height, colors) {
  const pts = Array.isArray(args.points) ? args.points : [];
  if (!pts.length) throw new Error('scatter requires points: [{x, y, label?}]');
  const xs = asNumbers(pts.map((p) => p.x), 'points.x');
  const ys = asNumbers(pts.map((p) => p.y), 'points.y');
  const sx = niceScale(Math.min(...xs), Math.max(...xs), 5);
  const sy = niceScale(Math.min(...ys), Math.max(...ys), 5);
  const { out: head, top } = titleBlock(args.title, args.subtitle, width, theme);
  const padL = 62;
  const padR = 24;
  const padB = 46;
  const plotW = width - padL - padR;
  const plotH = height - top - padB;
  const px = (v) => padL + ((v - sx.lo) / (sx.hi - sx.lo || 1)) * plotW;
  const py = (v) => top + plotH - ((v - sy.lo) / (sy.hi - sy.lo || 1)) * plotH;
  let out = svgOpen(width, height, args.title || 'Scatter chart', args.subtitle || `Scatter chart of ${pts.length} points`);
  out += `\n  <rect width="${width}" height="${height}" rx="12" fill="${theme.bg}" />` + head;
  for (const t of sy.ticks) {
    const ty = py(t);
    out += `\n  <line x1="${padL}" y1="${ty.toFixed(1)}" x2="${width - padR}" y2="${ty.toFixed(1)}" stroke="${theme.grid}" stroke-width="1" />`;
    out += `\n  <text x="${padL - 8}" y="${(ty + 4).toFixed(1)}" font-size="11" text-anchor="end" fill="${theme.muted}">${esc(fmt(t))}</text>`;
  }
  for (const t of sx.ticks) {
    const tx = px(t);
    out += `\n  <line x1="${tx.toFixed(1)}" y1="${top}" x2="${tx.toFixed(1)}" y2="${top + plotH}" stroke="${theme.grid}" stroke-width="1" />`;
    out += `\n  <text x="${tx.toFixed(1)}" y="${height - padB + 18}" font-size="11" text-anchor="middle" fill="${theme.muted}">${esc(fmt(t))}</text>`;
  }
  const color = colors[0];
  pts.forEach((p, i) => {
    out += `\n  <circle cx="${px(xs[i]).toFixed(1)}" cy="${py(ys[i]).toFixed(1)}" r="5" fill="${color}" fill-opacity="0.8" stroke="${theme.bg}" stroke-width="1.5"><title>${esc(p.label ?? `Point ${i + 1}`)}: x ${esc(fmt(xs[i]))}, y ${esc(fmt(ys[i]))}</title></circle>`;
    if (p.label && pts.length <= 20) out += `\n  <text x="${(px(xs[i]) + 8).toFixed(1)}" y="${(py(ys[i]) - 6).toFixed(1)}" font-size="10" fill="${theme.muted}">${esc(clip(p.label, 14))}</text>`;
  });
  if (args.x_label) out += `\n  <text x="${padL + plotW / 2}" y="${height - 8}" font-size="11" text-anchor="middle" fill="${theme.muted}">${esc(clip(args.x_label, 40))}</text>`;
  if (args.y_label) out += `\n  <text x="16" y="${top + plotH / 2}" font-size="11" fill="${theme.muted}" transform="rotate(-90 16 ${top + plotH / 2})" text-anchor="middle">${esc(clip(args.y_label, 30))}</text>`;
  out += `\n  <line x1="${padL}" y1="${top + plotH}" x2="${width - padR}" y2="${top + plotH}" stroke="${theme.muted}" stroke-width="1" />\n</svg>\n`;
  return out;
}

function cartesian(args, kind) {
  const theme = THEMES[args.theme === 'dark' ? 'dark' : 'light'];
  const width = Math.max(360, Math.min(1600, Math.floor(Number(args.width) || 720)));
  const height = Math.max(220, Math.min(1200, Math.floor(Number(args.height) || 420)));
  const colors = Array.isArray(args.colors) && args.colors.length ? args.colors : PALETTE;
  if (kind === 'scatter') return scatterSvg(args, theme, width, height, colors);
  let labels = Array.isArray(args.labels) ? args.labels.map(String) : [];
  let series;
  if (Array.isArray(args.series) && args.series.length) {
    series = args.series.map((s, i) => ({ name: String(s.name ?? `Series ${i + 1}`), values: asNumbers(s.values, `series[${i}].values`) }));
    const len = series[0].values.length;
    for (const s of series) if (s.values.length !== len) throw new Error('all series must have the same number of values');
    if (!labels.length) labels = series[0].values.map((_, i) => String(i + 1));
  } else {
    const values = asNumbers(args.values, 'values');
    series = [{ name: String(args.series_name ?? args.title ?? 'Value'), values }];
    if (!labels.length) labels = values.map((_, i) => String(i + 1));
  }
  if (labels.length !== series[0].values.length) throw new Error(`labels (${labels.length}) and values (${series[0].values.length}) must have the same length`);
  if (labels.length > 200) throw new Error('at most 200 data points');

  const all = series.flatMap((s) => s.values);
  let min = Math.min(...all);
  let max = Math.max(...all);
  if (kind === 'bar' || kind === 'area') min = Math.min(0, min);
  if (kind === 'bar') max = Math.max(0, max);
  const scale = niceScale(min, max, 5);
  const { out: head, top } = titleBlock(args.title, args.subtitle, width, theme);
  const legendItems = series.map((s, i) => ({ name: s.name, color: colors[i % colors.length] }));
  const showLegend = series.length > 1;
  const legendW = showLegend ? 150 : 0;
  const padL = 62;
  const padR = 20 + legendW;
  const padB = 46;
  const plotW = width - padL - padR;
  const plotH = height - top - padB;
  const y = (v) => top + plotH - ((v - scale.lo) / (scale.hi - scale.lo)) * plotH;
  const n = labels.length;
  const band = plotW / n;
  const xCenter = (i) => padL + band * i + band / 2;

  let out = svgOpen(width, height, args.title || `${kind} chart`, args.subtitle || `${kind} chart of ${series.length} series over ${n} categories`);
  out += `\n  <rect width="${width}" height="${height}" rx="12" fill="${theme.bg}" />` + head;

  // Horizontal grid + y ticks
  for (const t of scale.ticks) {
    const ty = y(t);
    out += `\n  <line x1="${padL}" y1="${ty.toFixed(1)}" x2="${width - padR}" y2="${ty.toFixed(1)}" stroke="${theme.grid}" stroke-width="1" />`;
    out += `\n  <text x="${padL - 8}" y="${(ty + 4).toFixed(1)}" font-size="11" text-anchor="end" fill="${theme.muted}">${esc(fmt(t))}</text>`;
  }
  if (args.y_label) out += `\n  <text x="16" y="${top + plotH / 2}" font-size="11" fill="${theme.muted}" transform="rotate(-90 16 ${top + plotH / 2})" text-anchor="middle">${esc(clip(args.y_label, 30))}</text>`;

  if (kind === 'bar') {
    const zeroY = y(Math.max(scale.lo, Math.min(scale.hi, 0)));
    const k = series.length;
    const groupW = band * 0.72;
    const barW = Math.max(2, groupW / k - (k > 1 ? 2 : 0));
    series.forEach((s, si) => {
      const color = colors[si % colors.length];
      s.values.forEach((v, i) => {
        const bx = padL + band * i + (band - groupW) / 2 + si * (barW + (k > 1 ? 2 : 0));
        const vy = y(v);
        const topY = Math.min(vy, zeroY);
        const h = Math.max(1, Math.abs(zeroY - vy));
        out += `\n  <rect x="${bx.toFixed(1)}" y="${topY.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${color}"><title>${esc(labels[i])}: ${esc(fmt(v))}</title></rect>`;
      });
    });
    // x labels (thin out when crowded)
    const every = Math.max(1, Math.ceil(n / Math.floor(plotW / 56)));
    labels.forEach((l, i) => {
      if (i % every !== 0 && i !== n - 1) return;
      out += `\n  <text x="${xCenter(i).toFixed(1)}" y="${height - padB + 18}" font-size="11" text-anchor="middle" fill="${theme.muted}">${esc(clip(l, 14))}</text>`;
    });
  } else if (kind === 'line' || kind === 'area') {
    const baseline = y(Math.max(scale.lo, Math.min(scale.hi, 0)));
    series.forEach((s, si) => {
      const color = colors[si % colors.length];
      const pts = s.values.map((v, i) => `${xCenter(i).toFixed(1)},${y(v).toFixed(1)}`);
      if (kind === 'area') {
        out += `\n  <path d="M ${xCenter(0).toFixed(1)} ${baseline.toFixed(1)} L ${pts.join(' L ')} L ${xCenter(n - 1).toFixed(1)} ${baseline.toFixed(1)} Z" fill="${color}" fill-opacity="0.18" stroke="none" />`;
      }
      out += `\n  <polyline points="${pts.join(' ')}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />`;
      if (n <= 40) s.values.forEach((v, i) => {
        out += `\n  <circle cx="${xCenter(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="3.5" fill="${theme.bg}" stroke="${color}" stroke-width="2"><title>${esc(labels[i])}${series.length > 1 ? ` · ${esc(s.name)}` : ''}: ${esc(fmt(v))}</title></circle>`;
      });
    });
    const every = Math.max(1, Math.ceil(n / Math.floor(plotW / 60)));
    labels.forEach((l, i) => {
      if (i % every !== 0 && i !== n - 1) return;
      out += `\n  <text x="${xCenter(i).toFixed(1)}" y="${height - padB + 18}" font-size="11" text-anchor="middle" fill="${theme.muted}">${esc(clip(l, 14))}</text>`;
    });
  } else if (kind === 'scatter') {
    const pts = Array.isArray(args.points) ? args.points : [];
    if (!pts.length) throw new Error('scatter requires points: [{x, y, label?}]');
    const xs = asNumbers(pts.map((p) => p.x), 'points.x');
    const ys = asNumbers(pts.map((p) => p.y), 'points.y');
    const sx = niceScale(Math.min(...xs), Math.max(...xs), 5);
    const sy = niceScale(Math.min(...ys), Math.max(...ys), 5);
    const px = (v) => padL + ((v - sx.lo) / (sx.hi - sx.lo || 1)) * plotW;
    const py = (v) => top + plotH - ((v - sy.lo) / (sy.hi - sy.lo || 1)) * plotH;
    const color = colors[0];
    // x ticks
    for (const t of sx.ticks) {
      const tx = px(t);
      out += `\n  <line x1="${tx.toFixed(1)}" y1="${top}" x2="${tx.toFixed(1)}" y2="${top + plotH}" stroke="${theme.grid}" stroke-width="1" />`;
      out += `\n  <text x="${tx.toFixed(1)}" y="${height - padB + 18}" font-size="11" text-anchor="middle" fill="${theme.muted}">${esc(fmt(t))}</text>`;
    }
    pts.forEach((p, i) => {
      out += `\n  <circle cx="${px(xs[i]).toFixed(1)}" cy="${py(ys[i]).toFixed(1)}" r="5" fill="${color}" fill-opacity="0.8" stroke="${theme.bg}" stroke-width="1.5"><title>${esc(p.label ?? `Point ${i + 1}`)}: x ${esc(fmt(xs[i]))}, y ${esc(fmt(ys[i]))}</title></circle>`;
      if (p.label && pts.length <= 20) out += `\n  <text x="${(px(xs[i]) + 8).toFixed(1)}" y="${(py(ys[i]) - 6).toFixed(1)}" font-size="10" fill="${theme.muted}">${esc(clip(p.label, 14))}</text>`;
    });
    if (args.x_label) out += `\n  <text x="${padL + plotW / 2}" y="${height - 8}" font-size="11" text-anchor="middle" fill="${theme.muted}">${esc(clip(args.x_label, 40))}</text>`;
  } else if (kind === 'sparkline') {
    // compact, axis-free sparkline
    const sw = Math.max(120, Math.min(800, Math.floor(Number(args.width) || 240)));
    const sh = Math.max(32, Math.min(300, Math.floor(Number(args.height) || 64)));
    const vals = series[0].values;
    const mn = Math.min(...vals);
    const mx = Math.max(...vals);
    const px = (i) => 10 + (i / Math.max(1, vals.length - 1)) * (sw - 20);
    const py = (v) => sh - 10 - ((v - mn) / (mx - mn || 1)) * (sh - 20);
    const pts = vals.map((v, i) => `${px(i).toFixed(1)},${py(v).toFixed(1)}`).join(' ');
    const color = colors[0];
    let s2 = svgOpen(sw, sh, args.title || 'Sparkline', `Sparkline of ${vals.length} values`);
    s2 += `\n  <rect width="${sw}" height="${sh}" rx="8" fill="${theme.bg}" />`;
    s2 += `\n  <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" />`;
    s2 += `\n  <circle cx="${px(vals.length - 1).toFixed(1)}" cy="${py(vals[vals.length - 1]).toFixed(1)}" r="3.5" fill="${color}" />`;
    s2 += `\n</svg>\n`;
    return s2;
  }

  if (showLegend) out += legendSvg(legendItems, width - padR + 16, top + 6, theme);
  // baseline
  out += `\n  <line x1="${padL}" y1="${top + plotH}" x2="${width - padR}" y2="${top + plotH}" stroke="${theme.muted}" stroke-width="1" />`;
  out += `\n</svg>\n`;
  return out;
}

function polar(args, donut) {
  const theme = THEMES[args.theme === 'dark' ? 'dark' : 'light'];
  const width = Math.max(360, Math.min(1200, Math.floor(Number(args.width) || 560)));
  const height = Math.max(260, Math.min(1000, Math.floor(Number(args.height) || 380)));
  const colors = Array.isArray(args.colors) && args.colors.length ? args.colors : PALETTE;
  const values = asNumbers(args.values, 'values');
  let labels = Array.isArray(args.labels) && args.labels.length ? args.labels.map(String) : values.map((_, i) => `Item ${i + 1}`);
  if (labels.length !== values.length) throw new Error(`labels (${labels.length}) and values (${values.length}) must have the same length`);
  const entries = values.map((v, i) => ({ label: labels[i], value: v })).filter((e) => e.value > 0);
  if (!entries.length) throw new Error('pie/donut requires at least one positive value');
  const total = entries.reduce((a, e) => a + e.value, 0);
  const { out: head, top } = titleBlock(args.title, args.subtitle, width, theme);
  const legendW = 190;
  const availH = height - top - 20;
  const R = Math.max(40, Math.min((width - legendW - 40) / 2, availH / 2 - 6));
  const cx = 24 + R + 6;
  const cy = top + availH / 2;
  const rIn = donut ? R * 0.58 : 0;
  let out = svgOpen(width, height, args.title || (donut ? 'Donut chart' : 'Pie chart'), `Share of ${entries.length} categories, total ${fmt(total)}`);
  out += `\n  <rect width="${width}" height="${height}" rx="12" fill="${theme.bg}" />` + head;
  let angle = -Math.PI / 2;
  const pt = (r, a) => [cx + r * Math.cos(a), cy + r * Math.sin(a)];
  entries.forEach((e, i) => {
    const frac = e.value / total;
    const sweep = frac * Math.PI * 2;
    const a0 = angle;
    const a1 = angle + sweep;
    angle = a1;
    const color = colors[i % colors.length];
    const [x0, y0] = pt(R, a0);
    const [x1, y1] = pt(R, a1);
    const large = sweep > Math.PI ? 1 : 0;
    let d;
    if (donut) {
      const [ix0, iy0] = pt(rIn, a1);
      const [ix1, iy1] = pt(rIn, a0);
      d = `M ${x0.toFixed(2)} ${y0.toFixed(2)} A ${R} ${R} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)} L ${ix0.toFixed(2)} ${iy0.toFixed(2)} A ${rIn} ${rIn} 0 ${large} 0 ${ix1.toFixed(2)} ${iy1.toFixed(2)} Z`;
    } else {
      d = `M ${cx} ${cy} L ${x0.toFixed(2)} ${y0.toFixed(2)} A ${R} ${R} 0 ${large} 1 ${x1.toFixed(2)} ${y1.toFixed(2)} Z`;
    }
    out += `\n  <path d="${d}" fill="${color}" stroke="${theme.bg}" stroke-width="2"><title>${esc(e.label)}: ${esc(fmt(e.value))} (${(frac * 100).toFixed(1)}%)</title></path>`;
    if (frac >= 0.06) {
      const mid = (a0 + a1) / 2;
      const [lx, ly] = pt(donut ? (R + rIn) / 2 : R * 0.68, mid);
      out += `\n  <text x="${lx.toFixed(1)}" y="${(ly + 4).toFixed(1)}" font-size="11" font-weight="600" text-anchor="middle" fill="#ffffff">${(frac * 100).toFixed(0)}%</text>`;
    }
  });
  if (donut) {
    out += `\n  <text x="${cx}" y="${cy - 2}" font-size="20" font-weight="700" text-anchor="middle" fill="${theme.text}">${esc(fmt(total))}</text>`;
    out += `\n  <text x="${cx}" y="${cy + 16}" font-size="11" text-anchor="middle" fill="${theme.muted}">${esc(clip(args.center_label ?? 'total', 14))}</text>`;
  }
  // Legend on the right
  const lx = width - legendW + 8;
  entries.slice(0, 14).forEach((e, i) => {
    const ly = top + 16 + i * 22;
    out += `\n  <rect x="${lx}" y="${ly - 11}" width="12" height="12" rx="3" fill="${colors[i % colors.length]}" />`;
    out += `\n  <text x="${lx + 20}" y="${ly}" font-size="12" fill="${theme.text}">${esc(clip(e.label, 16))}</text>`;
    out += `\n  <text x="${width - 20}" y="${ly}" font-size="12" font-weight="600" text-anchor="end" fill="${theme.text}">${esc(fmt(e.value))}</text>`;
  });
  if (entries.length > 14) out += `\n  <text x="${lx + 20}" y="${top + 16 + 14 * 22}" font-size="11" fill="${theme.muted}">+${entries.length - 14} more…</text>`;
  out += `\n</svg>\n`;
  return out;
}

function buildSvg(args) {
  const type = String(args.type ?? 'bar').toLowerCase();
  if (type === 'bar') return cartesian(args, 'bar');
  if (type === 'line') return cartesian(args, 'line');
  if (type === 'area') return cartesian(args, 'area');
  if (type === 'scatter') return cartesian(args, 'scatter');
  if (type === 'sparkline') return cartesian(args, 'sparkline');
  if (type === 'pie') return polar(args, false);
  if (type === 'donut') return polar(args, true);
  throw new Error(`Unknown chart type "${args.type}". Use: bar, line, area, pie, donut, scatter, sparkline.`);
}

const svgChartTool = {
  name: 'svg_chart',
  description:
    'Build a clean, accessible standalone SVG chart (light or dark theme, title/subtitle, axis ticks, gridlines, hover titles, legend, ARIA roles) from data. type: "bar" | "line" | "area" | "pie" | "donut" | "scatter" | "sparkline". For bar/line/area/pie/donut pass labels and values (or series: [{name, values}] for multi-series bar/line/area); scatter takes points: [{x, y, label?}]; sparkline takes values. Optional width/height, colors, x_label, y_label, title, subtitle, theme ("light"|"dark"). Returns SVG markup only — save it with write_file. No network.',
  parameters: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['bar', 'line', 'area', 'pie', 'donut', 'scatter', 'sparkline'] },
      title: { type: 'string' },
      subtitle: { type: 'string' },
      labels: { type: 'array', items: { type: 'string' } },
      values: { type: 'array', items: { type: 'number' } },
      series: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' }, values: { type: 'array', items: { type: 'number' } } }, required: ['values'] } },
      points: { type: 'array', items: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' }, label: { type: 'string' } }, required: ['x', 'y'] } },
      width: { type: 'number' },
      height: { type: 'number' },
      colors: { type: 'array', items: { type: 'string' } },
      x_label: { type: 'string' },
      y_label: { type: 'string' },
      center_label: { type: 'string' },
      theme: { type: 'string', enum: ['light', 'dark'] },
    },
    required: ['type'],
  },
  confirm: false,
  kind: 'read',
  summarize: (a) => `${a.type} chart${a.title ? ` · ${String(a.title).slice(0, 40)}` : ''}`,
  async execute(args) {
    let svg;
    try {
      svg = buildSvg(args);
    } catch (e) {
      return { content: `Error: ${e.message}`, display: `svg_chart failed · ${e.message.slice(0, 60)}`, ok: false };
    }
    const points = Array.isArray(args.series) ? args.series[0]?.values?.length ?? 0 : Array.isArray(args.points) ? args.points.length : Array.isArray(args.values) ? args.values.length : 0;
    return {
      content: `SVG chart (${args.type}, ${points} data point${points === 1 ? '' : 's'}, ${svg.length.toLocaleString('en-US')} chars). Save it with write_file to a .svg path or paste into HTML.\n\n${svg}`,
      display: `svg_chart · ${args.type} · ${points} points · ${svg.length.toLocaleString('en-US')} chars`,
      ok: true,
    };
  },
};

// ---------------------------------------------------------------------------
// ASCII charts
// ---------------------------------------------------------------------------

const SPARK = '▁▂▃▄▅▆▇█';

function asciiChart(args) {
  const type = String(args.type ?? 'bar').toLowerCase();
  const values = asNumbers(args.values, 'values');
  const labels = Array.isArray(args.labels) && args.labels.length === values.length ? args.labels.map(String) : values.map((_, i) => String(i + 1));
  const width = Math.max(20, Math.min(120, Math.floor(Number(args.width) || 56)));
  if (type === 'sparkline') {
    const mn = Math.min(...values);
    const mx = Math.max(...values);
    return values.map((v) => SPARK[Math.min(7, Math.max(0, Math.round(((v - mn) / (mx - mn || 1)) * 7)))]).join('');
  }
  if (type === 'bar') {
    const maxAbs = Math.max(...values.map((v) => Math.abs(v)), 1e-9);
    const labelW = Math.min(20, Math.max(...labels.map((l) => l.length)));
    const valW = Math.max(...values.map((v) => fmt(v).length));
    const barW = Math.max(4, width - labelW - valW - 6);
    const lines = [];
    if (args.title) lines.push(String(args.title));
    labels.forEach((l, i) => {
      const v = values[i];
      const len = Math.max(1, Math.round((Math.abs(v) / maxAbs) * barW));
      const bar = (v < 0 ? '◀' : '') + '█'.repeat(len);
      lines.push(`${clip(l, labelW).padEnd(labelW)} ${bar.padEnd(barW + 1)} ${fmt(v).padStart(valW)}`);
    });
    return lines.join('\n');
  }
  if (type === 'line') {
    const rows = Math.max(4, Math.min(24, Math.floor(Number(args.height) || 10)));
    const cols = Math.max(10, Math.min(100, width));
    const mn = Math.min(...values);
    const mx = Math.max(...values);
    const grid = Array.from({ length: rows }, () => new Array(cols).fill(' '));
    const n = values.length;
    const colOf = (i) => (n === 1 ? 0 : Math.round((i / (n - 1)) * (cols - 1)));
    const rowOf = (v) => Math.round((1 - (v - mn) / (mx - mn || 1)) * (rows - 1));
    for (let c = 0; c < cols; c++) {
      const pos = (c / (cols - 1)) * (n - 1);
      const i0 = Math.floor(pos);
      const i1 = Math.min(n - 1, i0 + 1);
      const frac = pos - i0;
      const v = values[i0] * (1 - frac) + values[i1] * frac;
      const r = rowOf(v);
      grid[r][c] = '●';
    }
    const gutter = Math.max(fmt(mn).length, fmt(mx).length);
    const lines = [];
    if (args.title) lines.push(String(args.title));
    for (let r = 0; r < rows; r++) {
      const lab = r === 0 ? fmt(mx) : r === rows - 1 ? fmt(mn) : '';
      const axis = r === rows - 1 || r === 0 ? '┤' : '│';
      lines.push(`${lab.padStart(gutter)} ${axis}${grid[r].join('')}`);
    }
    lines.push(`${' '.repeat(gutter)} └${'─'.repeat(cols)}`);
    const first = clip(labels[0], 12);
    const last = clip(labels[n - 1], 12);
    const mid = n > 2 ? clip(labels[Math.floor((n - 1) / 2)], 12) : '';
    const axisLine = new Array(cols + 1).fill(' ');
    for (let k = 0; k < first.length && k < cols; k++) axisLine[k] = first[k];
    for (let k = 0; k < last.length; k++) axisLine[Math.max(0, cols - last.length + k)] = last[k];
    if (mid) axisLine[Math.max(0, Math.floor(cols / 2 - mid.length / 2))] = mid[0] ?? '';
    lines.push(`${' '.repeat(gutter)}  ${axisLine.join('')}`);
    return lines.join('\n');
  }
  throw new Error(`Unknown ASCII chart type "${args.type}". Use: bar, line, sparkline.`);
}

const asciiChartTool = {
  name: 'ascii_chart',
  description:
    'Render a quick chart as text for the terminal or chat. type "bar" (horizontal bars with labels and values), "line" (dot plot on a labelled grid) or "sparkline" (one line of ▁▂▃▄▅▆▇█ blocks). Pass labels and values (same length); optional width (columns), height (line rows) and title. No network.',
  parameters: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['bar', 'line', 'sparkline'] },
      labels: { type: 'array', items: { type: 'string' } },
      values: { type: 'array', items: { type: 'number' } },
      width: { type: 'number' },
      height: { type: 'number' },
      title: { type: 'string' },
    },
    required: ['type', 'values'],
  },
  confirm: false,
  kind: 'read',
  summarize: (a) => `${a.type} chart · ${Array.isArray(a.values) ? a.values.length : 0} points`,
  async execute(args) {
    try {
      const text = asciiChart(args);
      return { content: text, display: `ascii_chart · ${args.type} · ${Array.isArray(args.values) ? args.values.length : 0} points`, ok: true };
    } catch (e) {
      return { content: `Error: ${e.message}`, display: `ascii_chart failed`, ok: false };
    }
  },
};

const CHART_SKILL = `# Chart craft

Pick the chart from the question, not from habit:
- Comparison across categories → horizontal bar (sorted by value); vertical bar for time-ordered categories.
- Trend over time → line (area only when the filled total matters); add a reference line for targets.
- Part of a whole → stacked bar or donut with at most 5 slices; never a pie with 12 slices.
- Relationship between two measures → scatter; distribution → histogram or box plot.
- Single number + direction → KPI tile with delta and sparkline.

Defaults that read well:
- Start bar/area axes at zero; let line charts zoom to the data range.
- One message per chart: put the insight in the title ("Conversion rose 12% after onboarding"), units in the subtitle or axis label.
- Colour: one accent for the series that matters, neutral grey for context; categorical palettes from color_tool with checked contrast; keep semantic colours consistent (green good, red bad, amber caution).
- Sort categories by value unless the order is meaningful (time, priority, stages).
- Direct-label the last point or the bars; drop the legend when there is a single series.
- Keep gridlines light, remove chartjunk (3D, shadows, gradients, heavy borders), use tabular numerals for metrics.
- Label ticks sparingly with nice numbers (1, 2, 5 × 10^n); thin category labels when crowded.
- Accessibility: colour is never the only encoding; give every chart a title and description, and text fallback (table or summary).
- Dark mode: dark surface, desaturated fills, lighter text — never invert the light chart blindly.`;

export default {
  name: 'graphics',
  description: 'Graphics tools: clean SVG charts (bar/line/area/pie/donut/scatter/sparkline), terminal ASCII charts, and a chart-craft skill.',
  tools: [svgChartTool, asciiChartTool],
  skills: [
    {
      name: 'chart-craft',
      description: 'How to choose, style and label charts so they read at a glance',
      body: CHART_SKILL,
    },
  ],
};

// silence unused import when the plugin is loaded in contexts that do not save files
void fs;
void path;
