/** Widths of the standard PDF fonts (thousandths of the font size) and Windows-1252 helpers. */
import { decode1252 } from '../cp1252.ts';

const HELVETICA_ASCII = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELVETICA_HIGH = [556, 350, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 350, 611, 350, 350, 222, 222, 333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 350, 500, 667, 278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611, 667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611, 556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278, 556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500];
const BOLD_ASCII = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
const BOLD_HIGH = [556, 350, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 350, 611, 350, 350, 278, 278, 500, 500, 350, 556, 1000, 333, 1000, 556, 333, 944, 350, 500, 667, 278, 333, 556, 556, 556, 556, 280, 556, 333, 737, 370, 556, 584, 333, 737, 333, 400, 584, 333, 333, 333, 611, 556, 278, 333, 333, 365, 556, 834, 834, 834, 611, 722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278, 722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611, 556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278, 611, 611, 611, 611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556];

const table = (ascii: number[], high: number[]): number[] => [...Array<number>(32).fill(0), ...ascii, 0, ...high];
export const HELVETICA = table(HELVETICA_ASCII, HELVETICA_HIGH);
export const HELVETICA_BOLD = table(BOLD_ASCII, BOLD_HIGH);
export const COURIER = Array<number>(256).fill(600);

const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
export const WIN_ANSI = [...decode1252(bytes)];
export const MAC_ROMAN = [...new TextDecoder('macintosh').decode(bytes)];
const TO_BYTE = new Map(WIN_ANSI.map((c, i) => [c, i]));

/** Common characters the standard fonts lack, with a plain equivalent. */
const PLAIN: Record<string, string> = {
  '→': '->', '←': '<-', '↔': '<->', '⇒': '=>', '≤': '<=', '≥': '>=', '≠': '!=', '≈': '~', '−': '-', '‐': '-', '‑': '-', '☐': '[ ]', '☑': '[x]', '✓': '[x]', '✔': '[x]', '✗': '[ ]', '▪': '•', '◦': '•', '●': '•',
  '\u2009': ' ', '\u202f': ' ', '\u2002': ' ', '\u2003': ' ', '\u200b': '', '\u200d': '', '\ufeff': '', '\ufe0f': '', '\t': '    ',
};

/** Text -> Windows-1252 bytes as a latin1 string. Characters the fonts cannot draw go into `missing`. */
export function encodeWinAnsi(text: string, missing: Set<string>): string {
  let out = '';
  for (const c of text.normalize('NFC')) {
    const b = TO_BYTE.get(c);
    if (b !== undefined && b >= 32 && b !== 127) out += String.fromCharCode(b);
    else if (c in PLAIN) out += encodeWinAnsi(PLAIN[c], missing);
    else {
      missing.add(c);
      out += '?';
    }
  }
  return out;
}

const NAMED: Record<string, string> = Object.fromEntries(
  ('space= exclam=! quotedbl=" numbersign=# dollar=$ percent=% ampersand=& quotesingle=\' quoteright=’ quoteleft=‘ parenleft=( parenright=) asterisk=* plus=+ comma=, hyphen=- minus=− period=. slash=/ zero=0 one=1 two=2 three=3 four=4 five=5 six=6 seven=7 eight=8 nine=9 colon=: semicolon=; less=< equal== greater=> question=? at=@ bracketleft=[ backslash=\\ bracketright=] asciicircum=^ underscore=_ grave=` braceleft={ bar=| braceright=} asciitilde=~ ' +
    'exclamdown=¡ cent=¢ sterling=£ currency=¤ yen=¥ brokenbar=¦ section=§ dieresis=¨ copyright=© ordfeminine=ª guillemotleft=« logicalnot=¬ registered=® macron=¯ degree=° plusminus=± acute=´ mu=µ paragraph=¶ periodcentered=· cedilla=¸ ordmasculine=º guillemotright=» onequarter=¼ onehalf=½ threequarters=¾ questiondown=¿ multiply=× divide=÷ germandbls=ß AE=Æ ae=æ OE=Œ oe=œ Oslash=Ø oslash=ø Eth=Ð eth=ð Thorn=Þ thorn=þ dotlessi=ı Lslash=Ł lslash=ł ' +
    'endash=– emdash=— quotedblleft=“ quotedblright=” quotesinglbase=‚ quotedblbase=„ ellipsis=… bullet=• dagger=† daggerdbl=‡ perthousand=‰ trademark=™ Euro=€ florin=ƒ fraction=⁄ guilsinglleft=‹ guilsinglright=› fi=fi fl=fl ff=ff ffi=ffi ffl=ffl nbspace=\u00a0 ' +
    'arrowright=→ arrowleft=← lessequal=≤ greaterequal=≥ notequal=≠ approxequal=≈ infinity=∞ summation=∑ product=∏ radical=√ integral=∫ partialdiff=∂ alpha=α beta=β gamma=γ delta=δ epsilon=ε theta=θ lambda=λ pi=π rho=ρ sigma=σ tau=τ phi=φ chi=χ psi=ψ omega=ω Delta=Δ Gamma=Γ Sigma=Σ Omega=Ω Phi=Φ Pi=Π')
    .split(' ')
    .map((p) => [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]),
);
NAMED.space = ' ';
const MARKS: Record<string, string> = { grave: '\u0300', acute: '\u0301', circumflex: '\u0302', tilde: '\u0303', dieresis: '\u0308', ring: '\u030a', cedilla: '\u0327', caron: '\u030c', ogonek: '\u0328', breve: '\u0306', macron: '\u0304', dotaccent: '\u0307', hungarumlaut: '\u030b' };

/** PostScript glyph name -> text, or null when the name says nothing. */
export function glyphText(name: string): string | null {
  const n = name.split('.')[0];
  if (n in NAMED) return NAMED[n];
  if (/^[A-Za-z]$/.test(n)) return n;
  const hex = /^uni((?:[0-9A-F]{4})+)$/.exec(n)?.[1] ?? /^u([0-9A-F]{4,6})$/.exec(n)?.[1];
  if (hex) {
    const codes = n.startsWith('uni') ? hex.match(/.{4}/g)! : [hex];
    return codes.map((h) => (parseInt(h, 16) <= 0x10ffff ? String.fromCodePoint(parseInt(h, 16)) : '')).join('');
  }
  const accent = /^([A-Za-z])([a-z]+)$/.exec(n);
  if (accent && MARKS[accent[2]]) return (accent[1] + MARKS[accent[2]]).normalize('NFC');
  if (n.includes('_')) {
    const parts = n.split('_').map(glyphText);
    if (parts.every((p) => p !== null)) return parts.join('');
  }
  return null;
}
