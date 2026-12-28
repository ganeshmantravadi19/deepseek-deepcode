/** Minimal ZIP reader and writer on node:zlib, enough for .docx and .xlsx. */
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

/** Largest unpacked size accepted for one part and for a whole file, so a small malicious file cannot fill the memory. */
const MAX_PART = 120 * 1024 * 1024;
const MAX_TOTAL = 300 * 1024 * 1024;

export class ZipFile {
  private readonly buf: Buffer;
  private readonly entries = new Map<string, { method: number; size: number; offset: number; crc: number; full: number }>();
  private unpacked = 0;

  constructor(buf: Buffer) {
    this.buf = buf;
    let end = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        end = i;
        break;
      }
    }
    if (end < 0) throw new Error('not a ZIP-based document (it may be damaged, encrypted, or in an older format)');
    const count = buf.readUInt16LE(end + 10);
    let p = buf.readUInt32LE(end + 16);
    for (let i = 0; i < count; i++) {
      if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new Error('damaged ZIP directory');
      const nameLen = buf.readUInt16LE(p + 28);
      const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
      this.entries.set(name.replace(/\\/g, '/'), { method: buf.readUInt16LE(p + 10), size: buf.readUInt32LE(p + 20), offset: buf.readUInt32LE(p + 42), crc: buf.readUInt32LE(p + 16), full: buf.readUInt32LE(p + 24) });
      p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    }
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  private raw(name: string, e: { offset: number; size: number }): Buffer {
    if (e.offset + 30 > this.buf.length || this.buf.readUInt32LE(e.offset) !== 0x04034b50) throw new Error(`damaged part "${name}"`);
    const start = e.offset + 30 + this.buf.readUInt16LE(e.offset + 26) + this.buf.readUInt16LE(e.offset + 28);
    return this.buf.subarray(start, start + e.size);
  }

  text(name: string): string | null {
    const e = this.entries.get(name);
    if (!e) return null;
    const raw = this.raw(name, e);
    let out: Buffer;
    if (e.method === 0) out = raw;
    else if (e.method === 8) out = inflateRawSync(raw, { maxOutputLength: MAX_PART });
    else throw new Error(`unsupported compression in "${name}"`);
    if (crc32(out) !== e.crc) throw new Error(`part "${name}" is damaged (its checksum does not match)`);
    this.unpacked += out.length;
    if (this.unpacked > MAX_TOTAL) throw new Error('the document unpacks to more than 300 MB');
    return out.toString('utf8').replace(/^\uFEFF/, '');
  }

  /** A new file with some parts changed (null removes one). Every other part is copied byte for byte. */
  with(changes: Map<string, string | null>): Buffer {
    const parts: Part[] = [];
    for (const [name, e] of this.entries) {
      const c = changes.get(name);
      if (c === undefined) parts.push({ name, method: e.method, crc: e.crc, full: e.full, data: this.raw(name, e) });
      else if (c !== null) parts.push(pack(name, c));
    }
    return assemble(parts);
  }
}

interface Part {
  name: string;
  method: number;
  crc: number;
  full: number;
  data: Buffer;
}

function pack(name: string, content: string): Part {
  const data = Buffer.from(content, 'utf8');
  return { name, method: 8, crc: crc32(data), full: data.length, data: deflateRawSync(data) };
}

export const writeZip = (files: Array<[name: string, content: string]>): Buffer => assemble(files.map(([n, c]) => pack(n, c)));

function assemble(files: Part[]): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const packed = f.data;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(0x04034b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // names are UTF-8
    head.writeUInt16LE(f.method, 8);
    head.writeUInt16LE(0, 10);
    head.writeUInt16LE(0x21, 12); // fixed date (1 Jan 1980), so equal input gives equal files
    head.writeUInt32LE(f.crc, 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(f.full, 22);
    head.writeUInt16LE(nameBuf.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    head.copy(dir, 6, 4, 30);
    dir.writeUInt32LE(offset, 42);
    local.push(head, nameBuf, packed);
    central.push(dir, nameBuf);
    offset += head.length + nameBuf.length + packed.length;
  }
  const dirBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dirBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, dirBuf, end]);
}
