/**
 * Windows-1252 decoding. Some Node versions, 22.18 among them, decode 'windows-1252' as Latin-1:
 * bytes 0x80-0x9F (euro sign, dashes, curly quotes) come out as control characters. So the table is here.
 */
const HIGH = '\u20ac\x81\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\x8d\u017d\x8f\x90\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\x9d\u017e\u0178';

export function decode1252(bytes: Uint8Array): string {
  const latin1 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  return latin1.replace(/[\x80-\x9f]/g, (c) => HIGH[c.charCodeAt(0) - 0x80]);
}

/** Decode with a named encoding. As on the web, Latin-1 and ASCII labels mean Windows-1252. Throws on an unknown name. */
export function decodeAs(label: string, bytes: Uint8Array): string {
  const decoder = new TextDecoder(label);
  return decoder.encoding === 'windows-1252' ? decode1252(bytes) : decoder.decode(bytes);
}
