/** OLE compound files: the container of .doc, .xls and password-protected .docx/.xlsx. */
import { createDecipheriv, createHmac, hash as digest, timingSafeEqual } from 'node:crypto';

export const isCfb = (buf: Buffer): boolean => buf.length > 512 && buf.readUInt32BE(0) === 0xd0cf11e0;

export class PasswordError extends Error {}

/** Stream name -> content, for every stream in the file. */
export function readCfb(buf: Buffer): Map<string, Buffer> {
  const size = 1 << buf.readUInt16LE(30);
  const mini = 1 << buf.readUInt16LE(32);
  if (size !== 512 && size !== 4096) throw new Error('damaged compound file');
  const sector = (n: number): Buffer => buf.subarray((n + 1) * size, (n + 2) * size);
  const limit = Math.ceil(buf.length / size) + 1;
  const fatSectors: number[] = [];
  for (let i = 0; i < 109; i++) fatSectors.push(buf.readInt32LE(76 + 4 * i));
  for (let s = buf.readInt32LE(68), n = 0; s >= 0 && n < limit; n++) {
    const d = sector(s);
    if (d.length < size) break;
    for (let i = 0; i < size / 4 - 1; i++) fatSectors.push(d.readInt32LE(4 * i));
    s = d.readInt32LE(size - 4);
  }
  const ints = (b: Buffer): number[] => Array.from({ length: b.length >> 2 }, (_, i) => b.readInt32LE(4 * i));
  const fat = fatSectors.filter((s) => s >= 0).flatMap((s) => ints(sector(s)));
  const chain = (start: number, table: number[], part: (n: number) => Buffer): Buffer => {
    const out: Buffer[] = [];
    for (let s = start; s >= 0 && s < table.length && out.length <= table.length; s = table[s]) out.push(part(s));
    return Buffer.concat(out);
  };
  const dir = chain(buf.readInt32LE(48), fat, sector);
  const miniFat = ints(chain(buf.readInt32LE(60), fat, sector));
  const cutoff = buf.readUInt32LE(56);
  const out = new Map<string, Buffer>();
  let miniStream = Buffer.alloc(0) as Buffer;
  for (let p = 0; p + 128 <= dir.length; p += 128) {
    const type = dir[p + 66];
    const start = dir.readInt32LE(p + 116);
    const length = dir.readUInt32LE(p + 120);
    if (type === 5) miniStream = chain(start, fat, sector);
    if (type !== 2) continue;
    const name = dir.toString('utf16le', p, p + Math.max(0, Math.min(64, dir.readUInt16LE(p + 64)) - 2));
    const data = length < cutoff ? chain(start, miniFat, (n) => miniStream.subarray(n * mini, (n + 1) * mini)) : chain(start, fat, sector);
    if (!out.has(name)) out.set(name, data.subarray(0, length));
  }
  return out;
}

/** Unlock a password-protected .docx/.xlsx (ECMA-376 "agile" and "standard" encryption). */
export function decryptOffice(buf: Buffer, password?: string): Buffer {
  const streams = readCfb(buf);
  const info = streams.get('EncryptionInfo');
  const data = streams.get('EncryptedPackage');
  if (!info || !data) throw new Error('it is an old .doc/.xls file with a new name');
  const major = info.readUInt16LE(0);
  const minor = info.readUInt16LE(2);
  // Excel opens files locked with this fixed password without asking.
  const tries = password === undefined ? ['VelvetSweatshop'] : [password];
  const total = Number(data.readBigUInt64LE(0));
  const hash = (alg: string, ...b: Buffer[]): Buffer => digest(alg, b.length === 1 ? b[0] : Buffer.concat(b), 'buffer');
  /** The slow part of a password check: hash a counter and the last hash, over and over. */
  const spinHash = (alg: string, h: Buffer, times: number): Buffer => {
    const b = Buffer.alloc(4 + h.length);
    for (let i = 0; i < times; i++) {
      b.writeUInt32LE(i);
      h.copy(b, 4);
      h = digest(alg, b, 'buffer');
    }
    return h;
  };
  const le = (n: number): Buffer => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const fit = (b: Buffer, n: number, pad: number): Buffer => (b.length >= n ? b.subarray(0, n) : Buffer.concat([b, Buffer.alloc(n - b.length, pad)]));
  const aes = (key: Buffer, iv: Buffer | null, d: Buffer): Buffer => {
    const c = createDecipheriv(`aes-${key.length * 8}-${iv ? 'cbc' : 'ecb'}`, key, iv);
    c.setAutoPadding(false);
    return Buffer.concat([c.update(d.subarray(0, d.length & ~15)), c.final()]);
  };
  const body = data.subarray(8);
  if (major === 4 && minor === 4) {
    const xml = info.toString('utf8', 8);
    const attrs = (tag: string): Record<string, string> => Object.fromEntries([...(new RegExp(`<(?:\\w+:)?${tag}\\b([^>]*)>`).exec(xml)?.[1] ?? '').matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
    const kd = attrs('keyData');
    const ek = attrs('encryptedKey');
    if (kd.cipherAlgorithm !== 'AES' || ek.cipherAlgorithm !== 'AES' || !ek.encryptedKeyValue) throw new Error('it uses a kind of encryption that is not supported');
    const b64 = (s: string): Buffer => Buffer.from(s, 'base64');
    const alg = (s: string): string => s.toLowerCase().replace('-', '');
    const spin = Number(ek.spinCount);
    if (!(spin <= 10_000_000)) throw new Error('damaged encryption settings');
    const salt = b64(ek.saltValue);
    for (const pw of tries) {
      const h = spinHash(alg(ek.hashAlgorithm), hash(alg(ek.hashAlgorithm), salt, Buffer.from(pw, 'utf16le')), spin);
      const open = (block: string, value: string): Buffer => aes(fit(hash(alg(ek.hashAlgorithm), h, Buffer.from(block, 'hex')), Number(ek.keyBits) / 8, 0x36), fit(salt, 16, 0x36), b64(value));
      const input = open('fea7d2763b4b9e79', ek.encryptedVerifierHashInput).subarray(0, Number(ek.saltSize));
      const check = hash(alg(ek.hashAlgorithm), input);
      if (!open('d7aa0f6d3061344e', ek.encryptedVerifierHashValue).subarray(0, check.length).equals(check)) continue;
      const key = open('146e0be7abacd0d6', ek.encryptedKeyValue).subarray(0, Number(kd.keyBits) / 8);
      const kSalt = b64(kd.saltValue);
      const di = attrs('dataIntegrity');
      if (di.encryptedHmacKey) {
        const iv = (block: string): Buffer => fit(hash(alg(kd.hashAlgorithm), kSalt, Buffer.from(block, 'hex')), 16, 0x36);
        const n = Number(kd.hashSize);
        const mac = createHmac(alg(kd.hashAlgorithm), aes(key, iv('5fb2ad010cb9e1f6'), b64(di.encryptedHmacKey)).subarray(0, n)).update(data).digest();
        if (!timingSafeEqual(mac, aes(key, iv('a0677f02b22c8433'), b64(di.encryptedHmacValue)).subarray(0, n))) throw new Error('the file is damaged or was changed after it was locked');
      }
      const out: Buffer[] = [];
      for (let i = 0; i * 4096 < body.length; i++) out.push(aes(key, fit(hash(alg(kd.hashAlgorithm), kSalt, le(i)), 16, 0x36), body.subarray(i * 4096, (i + 1) * 4096)));
      return Buffer.concat(out).subarray(0, total);
    }
  } else if (minor === 2 && major >= 2 && major <= 4) {
    const at = 12 + info.readUInt32LE(8);
    const bits = info.readUInt32LE(12 + 16);
    if (!(info.readUInt32LE(12 + 8) >> 8 === 0x66)) throw new Error('it uses a kind of encryption that is not supported');
    const salt = info.subarray(at + 4, at + 20);
    for (const pw of tries) {
      const h = hash('sha1', spinHash('sha1', hash('sha1', salt, Buffer.from(pw, 'utf16le')), 50000), le(0));
      const x = (v: number): Buffer => hash('sha1', Buffer.from(Buffer.alloc(64, v).map((b, i) => b ^ (h[i] ?? 0))));
      const key = Buffer.concat([x(0x36), x(0x5c)]).subarray(0, bits / 8);
      const verifier = hash('sha1', aes(key, null, info.subarray(at + 20, at + 36)));
      if (aes(key, null, info.subarray(at + 40, at + 72)).subarray(0, 20).equals(verifier)) return aes(key, null, body).subarray(0, total);
    }
  } else throw new Error('it uses a kind of encryption that is not supported');
  throw new PasswordError(password === undefined ? 'it is password-protected; ask the user for the password and pass it as "password"' : 'the password is wrong');
}
