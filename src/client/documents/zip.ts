// A small ZIP reader for .docx/.xlsx/.pptx, on Node's zlib. It reads the central directory of an archive held in
// memory and inflates single entries on request; nothing is ever written to disk. Stored and deflated entries only;
// encrypted, ZIP64 and multi-disk archives are refused. Every size is checked on the bytes actually produced.
// Self-contained (no imports at run time): the function's source is the worker's code, see ../documents.ts.

export interface ZipLimits {
  /** Entries in the archive. */
  entries: number;
  /** Uncompressed bytes read from one entry; a longer entry is read up to here and reported as truncated. */
  entryBytes: number;
  /** Uncompressed bytes read from all entries together. */
  totalBytes: number;
  /** Largest uncompressed/compressed ratio of one entry, checked once it has produced ratioFloorBytes. */
  ratio: number;
  ratioFloorBytes: number;
}
export interface ZipPart { data: Buffer; truncated: boolean }
export interface ZipArchive {
  /** Entry names as stored (folders left out). */
  names: string[];
  has(name: string): boolean;
  /** The entry's content, or undefined when there is no such entry. Names are matched without regard to case. */
  read(name: string, limit?: number): Promise<ZipPart | undefined>;
  /** Uncompressed bytes that may still be read. */
  left(): number;
}

export function createZipReader(nodeRequire: NodeJS.Require, fail: (en: string, zh: string) => Error) {
  const zlib = nodeRequire("node:zlib") as typeof import("node:zlib");
  const mib = (bytes: number) => `${Math.round(bytes / 1048576)} MiB`;
  const damaged = (detail: string) => fail(`The file is damaged or is not a ZIP-based Office file (${detail}).`, `文件已损坏，或不是 Office 文档（${detail}）`);

  let table: Int32Array | undefined;
  const crc32 = (data: Buffer): number => {
    const native = (zlib as { crc32?: (data: Buffer) => number }).crc32;
    if (native) return native(data) >>> 0;
    if (!table) {
      table = new Int32Array(256);
      for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; table[n] = c; }
    }
    let crc = -1;
    for (let i = 0; i < data.length; i++) crc = table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ -1) >>> 0;
  };

  interface Entry { name: string; method: number; crc: number; packed: number; size: number; offset: number }

  function open(file: Buffer, limits: ZipLimits): ZipArchive {
    // End of central directory: the last 22 bytes, or earlier when the archive has a comment.
    let end = -1;
    for (let i = file.length - 22, stop = Math.max(0, file.length - 22 - 0xffff); i >= stop; i--) {
      if (file.readUInt32LE(i) === 0x06054b50 && i + 22 + file.readUInt16LE(i + 20) <= file.length) { end = i; break; }
    }
    if (end < 0) throw damaged("no ZIP directory");
    const count = file.readUInt16LE(end + 10), directorySize = file.readUInt32LE(end + 12), directoryOffset = file.readUInt32LE(end + 16);
    const zip64 = () => fail("This file is a ZIP64 archive, which is not supported (ordinary Office files are not ZIP64).", "这个文件是 ZIP64 格式，不支持");
    if ((end >= 20 && file.readUInt32LE(end - 20) === 0x07064b50) || count === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) throw zip64();
    if (file.readUInt16LE(end + 4) !== 0 || file.readUInt16LE(end + 6) !== 0 || file.readUInt16LE(end + 8) !== count) throw fail("This file is a multi-part ZIP archive, which is not supported.", "这个文件是分卷压缩包，不支持");
    if (count > limits.entries) throw fail(`The archive has ${count} entries, above the limit of ${limits.entries}; it was not read.`, `压缩包里有 ${count} 个文件，超过上限 ${limits.entries}，没有读取`);
    if (directoryOffset + directorySize > end) throw damaged("directory out of range");

    const entries = new Map<string, Entry>();
    const names: string[] = [];
    let at = directoryOffset;
    for (let index = 0; index < count; index++) {
      if (at + 46 > end || file.readUInt32LE(at) !== 0x02014b50) throw damaged("bad directory entry");
      const flags = file.readUInt16LE(at + 8), method = file.readUInt16LE(at + 10);
      const packed = file.readUInt32LE(at + 20), size = file.readUInt32LE(at + 24);
      const nameLength = file.readUInt16LE(at + 28), extraLength = file.readUInt16LE(at + 30), commentLength = file.readUInt16LE(at + 32);
      const offset = file.readUInt32LE(at + 42);
      const next = at + 46 + nameLength + extraLength + commentLength;
      if (next > end) throw damaged("bad directory entry");
      if (flags & 0x41) throw fail("This file is encrypted (password-protected); it cannot be read.", "这个文件有密码保护，读不了");
      if (packed === 0xffffffff || size === 0xffffffff || offset === 0xffffffff) throw zip64();
      const name = file.toString(flags & 0x800 ? "utf8" : "latin1", at + 46, at + 46 + nameLength);
      // Nothing is extracted to disk; such names still only appear in files built to confuse a reader.
      if (name.includes("\0") || name.includes("\\") || name.startsWith("/") || /^[A-Za-z]:/.test(name) || name.split("/").includes("..")) {
        throw fail("The archive contains an entry with an unsafe path; it was not read.", "压缩包里有路径异常的文件，没有读取");
      }
      if (!name.endsWith("/")) {
        const key = name.toLowerCase();
        if (entries.has(key)) throw fail("The archive contains two entries with the same name; it was not read.", "压缩包里有重名的文件，没有读取");
        entries.set(key, { name, method, crc: file.readUInt32LE(at + 16), packed, size, offset });
        names.push(name);
      }
      at = next;
    }

    let total = 0;
    const inflate = (packed: Buffer, limit: number, name: string) => new Promise<ZipPart>((resolve, reject) => {
      const stream = zlib.createInflateRaw({ chunkSize: 256 * 1024 });
      const chunks: Buffer[] = [];
      let length = 0, produced = 0, settled = false;
      const settle = (error: Error | undefined, truncated: boolean) => {
        if (settled) return;
        settled = true;
        stream.destroy();
        if (error) reject(error); else resolve({ data: Buffer.concat(chunks, length), truncated });
      };
      stream.on("data", (chunk: Buffer) => {
        if (settled) return;
        produced += chunk.length;
        if (produced > limits.ratioFloorBytes && produced > limits.ratio * Math.max(1, packed.length)) {
          settle(fail(`The archive entry ${name} expands more than ${limits.ratio} times (a decompression bomb, or a damaged file); it was not read.`,
            `压缩包里的 ${name} 解压后膨胀超过 ${limits.ratio} 倍（可能是压缩炸弹或文件已损坏），没有读取`), false);
          return;
        }
        const room = limit - length;
        if (chunk.length > room) { chunks.push(chunk.subarray(0, room)); length = limit; settle(undefined, true); return; }
        chunks.push(chunk);
        length += chunk.length;
      });
      stream.on("end", () => settle(undefined, false));
      stream.on("error", () => settle(damaged(`${name} cannot be decompressed`), false));
      stream.end(packed);
    });

    return {
      names,
      has: (name) => entries.has(name.toLowerCase()),
      left: () => Math.max(0, limits.totalBytes - total),
      async read(name, limit = limits.entryBytes) {
        const entry = entries.get(name.toLowerCase());
        if (!entry) return undefined;
        const room = Math.min(limit, limits.entryBytes, limits.totalBytes - total);
        if (room <= 0) throw fail(`The file's content expands to more than ${mib(limits.totalBytes)}; the rest was not read.`, `文件解压后超过 ${mib(limits.totalBytes)}，没有继续读取`);
        if (entry.offset + 30 > directoryOffset || file.readUInt32LE(entry.offset) !== 0x04034b50) throw damaged(`${entry.name} has no local header`);
        if (file.readUInt16LE(entry.offset + 6) & 0x41) throw fail("This file is encrypted (password-protected); it cannot be read.", "这个文件有密码保护，读不了");
        const start = entry.offset + 30 + file.readUInt16LE(entry.offset + 26) + file.readUInt16LE(entry.offset + 28);
        if (start + entry.packed > directoryOffset) throw damaged(`${entry.name} is out of range`);
        const packed = file.subarray(start, start + entry.packed);
        let part: ZipPart;
        if (entry.method === 0) {
          if (entry.packed !== entry.size) throw damaged(`${entry.name} has inconsistent sizes`);
          part = { data: packed.subarray(0, room), truncated: packed.length > room };
        } else if (entry.method === 8) part = await inflate(packed, room, entry.name);
        else throw fail(`The archive entry ${entry.name} uses compression method ${entry.method}; only "stored" and "deflate" are supported.`, `压缩包里的 ${entry.name} 用了不支持的压缩方式（${entry.method}）`);
        total += part.data.length;
        // A complete entry must be what the directory says it is.
        if (!part.truncated && (part.data.length !== entry.size || crc32(part.data) !== entry.crc)) throw damaged(`${entry.name} does not match its checksum`);
        return part;
      },
    };
  }

  return { open };
}
