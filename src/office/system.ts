/** What the computer already has: a browser that prints any script to PDF, and OCR for scanned pages. */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseMarkdown, type Block, type Run } from './blocks.ts';
import { esc } from './xml.ts';

function run(cmd: string, args: string[], opts: { env?: Record<string, string>; timeout: number; signal?: AbortSignal }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: opts.timeout, signal: opts.signal, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...opts.env } }, (e, out, err) => (e ? reject(new Error(`${path.basename(cmd)}: ${(err || e.message).trim().slice(0, 300)}`)) : resolve(out)));
  });
}

function which(names: string[]): string | null {
  const exts = process.platform === 'win32' ? ['.exe'] : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) for (const n of names) for (const x of exts) if (dir && fs.existsSync(path.join(dir, n + x))) return path.join(dir, n + x);
  return null;
}

export function findBrowser(): string | null {
  const own = process.env.DEEPCODE_BROWSER;
  if (own) return fs.existsSync(own) ? own : null;
  const { platform } = process;
  const spots =
    platform === 'win32'
      ? [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].flatMap((d) => (d ? ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe'].map((p) => path.join(d, p)) : []))
      : platform === 'darwin'
        ? ['Google Chrome', 'Microsoft Edge', 'Chromium', 'Brave Browser'].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`)
        : [];
  return spots.find((p) => fs.existsSync(p)) ?? which(['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']);
}

export function toHtml(markdown: string, opts: { title?: string; letter?: boolean }): string {
  const inline = (runs: Run[]): string =>
    runs
      .map((r) => {
        let s = esc(r.text).replace(/\n/g, '<br>');
        if (r.code) s = `<code>${s}</code>`;
        if (r.bold) s = `<b>${s}</b>`;
        if (r.italic) s = `<i>${s}</i>`;
        return r.link && /^(https?:|mailto:)/i.test(r.link) ? `<a href="${esc(r.link)}">${s}</a>` : s;
      })
      .join('');
  const one = (b: Block): string => {
    if (b.type === 'heading') return `<h${b.level}>${inline(b.runs)}</h${b.level}>`;
    if (b.type === 'para') return `<p>${inline(b.runs)}</p>`;
    if (b.type === 'quote') return `<blockquote>${inline(b.runs)}</blockquote>`;
    if (b.type === 'code') return `<pre>${esc(b.lines.join('\n'))}</pre>`;
    if (b.type === 'rule') return '<hr>';
    if (b.type === 'pagebreak') return '<div style="break-after:page"></div>';
    if (b.type === 'item') return `<div class="li" style="margin-left:${16 + 18 * b.level}pt"><span class="m">${b.ordered ? `${b.number}.` : b.level % 2 ? '–' : '•'}</span><span>${inline(b.runs)}</span></div>`;
    const cell = (c: Run[], i: number, tag: string): string => `<${tag} style="text-align:${b.align[i]}">${inline(c)}</${tag}>`;
    return `<table><thead><tr>${b.rows[0].map((c, i) => cell(c, i, 'th')).join('')}</tr></thead><tbody>${b.rows.slice(1).map((r) => `<tr>${r.map((c, i) => cell(c, i, 'td')).join('')}</tr>`).join('')}</tbody></table>`;
  };
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${esc(opts.title ?? '')}</title><style>
@page{size:${opts.letter ? 'letter' : 'A4'};margin:22mm 22mm 20mm;@bottom-center{content:counter(page) " / " counter(pages);font:8.5pt Helvetica,Arial,sans-serif;color:#737373}}
body{font:10.5pt/1.45 Helvetica,Arial,"Nirmala UI","Noto Sans","Segoe UI",sans-serif;color:#212126;margin:0;-webkit-print-color-adjust:exact}
h1,h2,h3,h4,h5,h6,.t{color:#1f3350;line-height:1.25;margin:14pt 0 5pt;break-after:avoid}.t{font-size:22pt;font-weight:bold;margin:0 0 12pt}
h1{font-size:18pt}h2{font-size:15pt}h3{font-size:13pt}h4{font-size:11.5pt}h5,h6{font-size:11pt}p{margin:0 0 7pt}
.li{display:flex;margin-bottom:3pt}.m{flex:none;min-width:14pt;margin:0 5pt 0 -19pt;text-align:right;white-space:nowrap}
blockquote{margin:0 0 7pt;padding-left:12pt;border-left:2.5pt solid #9db2cc;color:#44546a}
pre,code{font-family:Consolas,"Courier New","Nirmala UI",monospace;font-size:9pt}pre{background:#f3f5f8;padding:6pt 8pt;white-space:pre-wrap;overflow-wrap:anywhere;margin:0 0 8pt}
table{border-collapse:collapse;font-size:9.5pt;margin:4pt 0 12pt}th,td{border:.5pt solid #bfbfbf;padding:4pt 5pt;vertical-align:top;overflow-wrap:anywhere}th{background:#e8edf3}tr{break-inside:avoid}
a{color:#0563c1}hr{border:0;border-top:.7pt solid #bfbfbf}</style></head><body>${opts.title ? `<div class="t">${esc(opts.title)}</div>` : ''}${parseMarkdown(markdown).map(one).join('\n')}</body></html>`;
}

/** Print with the installed browser, which has the fonts and the letter shaping that Indic, Arabic, Chinese etc. need. */
export async function browserPdf(markdown: string, opts: { title?: string; letter?: boolean }, signal?: AbortSignal): Promise<Buffer | null> {
  const browser = findBrowser();
  if (!browser) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepcode-pdf-'));
  try {
    const page = path.join(dir, 'page.html');
    const out = path.join(dir, 'out.pdf');
    fs.writeFileSync(page, toHtml(markdown, opts), 'utf8');
    await run(browser, ['--headless=new', '--disable-gpu', '--no-first-run', '--disable-extensions', '--disable-background-networking', '--disable-sync', '--no-pdf-header-footer', `--user-data-dir=${path.join(dir, 'profile')}`, `--print-to-pdf=${out}`, pathToFileURL(page).href], { timeout: 60_000, signal });
    // On Windows the launcher can return before the file is complete.
    for (let i = 0; i < 100; i++) {
      if (fs.existsSync(out)) {
        const b = fs.readFileSync(out);
        if (b.subarray(-32).toString('latin1').includes('%%EOF')) return b;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('the browser did not produce a PDF');
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      /* the browser may still hold its profile for a moment; the folder is in the temp directory */
    }
  }
}

const WINDOWS_OCR = String.raw`
try{
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null=[Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
$null=[Windows.Data.Pdf.PdfDocument,Windows.Data.Pdf,ContentType=WindowsRuntime]
$null=[Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$null=[Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics,ContentType=WindowsRuntime]
$null=[Windows.Storage.Streams.InMemoryRandomAccessStream,Windows.Storage.Streams,ContentType=WindowsRuntime]
$ext=[System.WindowsRuntimeSystemExtensions].GetMethods()
$op=($ext|?{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation${'`'}1'})[0]
$act=($ext|?{$_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncAction'})[0]
function Wait-Op($x,$t){$k=$op.MakeGenericMethod($t).Invoke($null,@($x));$null=$k.Wait(-1);$k.Result}
$file=Wait-Op ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:DC_FILE)) ([Windows.Storage.StorageFile])
$pdf=Wait-Op ([Windows.Data.Pdf.PdfDocument]::LoadFromFileAsync($file)) ([Windows.Data.Pdf.PdfDocument])
if($env:DC_LANG){$engine=[Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime]::new($env:DC_LANG))}else{$engine=[Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()}
if(-not $engine){throw ('Windows has no OCR for that language; installed: '+(([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages|%{$_.LanguageTag}) -join ', ')+'. Others can be added in Windows Settings, Language')}
foreach($n in $env:DC_PAGES.Split(',')){
 $page=$pdf.GetPage([int]$n-1)
 $o=[Windows.Data.Pdf.PdfPageRenderOptions]::new()
 $side=[Math]::Max($page.Size.Width,$page.Size.Height)
 $scale=[Math]::Min(3.0,[Windows.Media.Ocr.OcrEngine]::MaxImageDimension/$side)
 $o.DestinationWidth=[uint32]($page.Size.Width*$scale);$o.DestinationHeight=[uint32]($page.Size.Height*$scale)
 $s=[Windows.Storage.Streams.InMemoryRandomAccessStream]::new()
 $null=$act.Invoke($null,@($page.RenderToStreamAsync($s,$o))).Wait(-1)
 $dec=Wait-Op ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($s)) ([Windows.Graphics.Imaging.BitmapDecoder])
 $bmp=Wait-Op ($dec.GetSoftwareBitmapAsync([Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8,[Windows.Graphics.Imaging.BitmapAlphaMode]::Premultiplied)) ([Windows.Graphics.Imaging.SoftwareBitmap])
 $r=Wait-Op ($engine.RecognizeAsync($bmp)) ([Windows.Media.Ocr.OcrResult])
 $lines=@($r.Lines|%{$w=@($_.Words);@{t=$_.Text;x=$w[0].BoundingRect.X;y=($w|%{$_.BoundingRect.Y}|Measure-Object -Minimum).Minimum;h=($w|%{$_.BoundingRect.Height}|Measure-Object -Maximum).Maximum}})
 @{n=[int]$n;lang=$engine.RecognizerLanguage.LanguageTag;lines=$lines}|ConvertTo-Json -Compress -Depth 4
 $s.Dispose();$page.Dispose()
}
}catch{[Console]::Error.WriteLine($_.Exception.GetBaseException().Message);exit 1}`;

export interface OcrLine {
  t: string;
  x: number;
  y: number;
  h: number;
}

/** Lines that sit side by side (table cells) go on one row. */
export function joinLines(lines: OcrLine[]): string {
  const rows: OcrLine[][] = [];
  for (const l of lines) {
    const row = rows.find((r) => Math.abs(r[0].y + r[0].h / 2 - (l.y + l.h / 2)) < 0.4 * Math.max(r[0].h, l.h) && r.every((o) => Math.abs(o.x - l.x) > l.h));
    if (row) row.push(l);
    else rows.push([l]);
  }
  return rows.map((r) => r.sort((a, b) => a.x - b.x).map((l) => l.t).join('  ')).join('\n');
}

/** Read scanned pages: Windows' own OCR, or tesseract with pdftoppm. Null when neither is there. */
export async function ocrPages(file: string, pages: number[], opts: { plain?: () => Buffer; lang?: string; signal?: AbortSignal }): Promise<{ text: Map<number, string>; engine: string } | null> {
  if (!opts.plain) return ocr(path.resolve(file), pages, opts);
  // A locked file: the engines get an unlocked copy, removed right after.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepcode-ocr-'));
  try {
    const copy = path.join(dir, 'page.pdf');
    fs.writeFileSync(copy, opts.plain(), { mode: 0o600 });
    return await ocr(copy, pages, opts);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

async function ocr(file: string, pages: number[], opts: { lang?: string; signal?: AbortSignal }): Promise<{ text: Map<number, string>; engine: string } | null> {
  const text = new Map<number, string>();
  const timeout = 30_000 + 15_000 * pages.length;
  if (process.platform === 'win32') {
    const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const out = await run(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_OCR, 'utf16le').toString('base64')], { timeout, signal: opts.signal, env: { DC_FILE: file, DC_PAGES: pages.join(','), DC_LANG: opts.lang ?? '' } });
    let lang = '';
    for (const l of out.split(/\r?\n/).filter((x) => x.startsWith('{'))) {
      const r = JSON.parse(l) as { n: number; lang: string; lines: OcrLine[] };
      lang = r.lang;
      text.set(r.n, joinLines(r.lines));
    }
    return { text, engine: `Windows OCR, language ${lang}` };
  }
  const tesseract = which(['tesseract']);
  const pdftoppm = which(['pdftoppm']);
  if (!tesseract || !pdftoppm) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deepcode-ocr-'));
  try {
    for (const n of pages) {
      const img = path.join(dir, `p${n}`);
      await run(pdftoppm, ['-r', '250', '-gray', '-png', '-singlefile', '-f', String(n), '-l', String(n), file, img], { timeout, signal: opts.signal });
      text.set(n, (await run(tesseract, [`${img}.png`, 'stdout', ...(opts.lang ? ['-l', opts.lang] : [])], { timeout, signal: opts.signal })).trim());
    }
    return { text, engine: `Tesseract${opts.lang ? `, language ${opts.lang}` : ''}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
