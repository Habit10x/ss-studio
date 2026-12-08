// Minimal ZIP reader (stored and deflate entries, no encryption, no ZIP64) so that asset packs can be unpacked without an
// extra dependency or an unzip tool on the machine. Only the files that are asked for are read, one at a time.
import fs from 'node:fs/promises';
import zlib from 'node:zlib';
import { ApiError } from './errors.js';

const SIG_EOCD = 0x06054b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

const bad = (msg) => new ApiError(400, 'BAD_ZIP', `This is not a usable ZIP file: ${msg}`);

/** Entries of a ZIP file: { name, size, packed, method, offset }. Directories are left out. */
export async function listZip(file) {
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    if (size < 22) throw bad('too small');
    const tailLen = Math.min(size, 22 + 65535);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let e = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === SIG_EOCD) { e = i; break; }
    if (e < 0) throw bad('no central directory');
    const count = tail.readUInt16LE(e + 10);
    const cenSize = tail.readUInt32LE(e + 12);
    const cenOffset = tail.readUInt32LE(e + 16);
    if (count === 0xffff || cenSize === 0xffffffff || cenOffset === 0xffffffff) throw bad('ZIP64 archives are not supported');
    if (cenOffset + cenSize > size) throw bad('damaged central directory');
    const cen = Buffer.alloc(cenSize);
    await fh.read(cen, 0, cenSize, cenOffset);
    const out = [];
    let p = 0;
    for (let n = 0; n < count; n++) {
      if (p + 46 > cen.length || cen.readUInt32LE(p) !== SIG_CEN) throw bad('damaged central directory');
      const flags = cen.readUInt16LE(p + 8);
      const method = cen.readUInt16LE(p + 10);
      const packed = cen.readUInt32LE(p + 20);
      const rawSize = cen.readUInt32LE(p + 24);
      const nameLen = cen.readUInt16LE(p + 28);
      const extraLen = cen.readUInt16LE(p + 30);
      const commentLen = cen.readUInt16LE(p + 32);
      const offset = cen.readUInt32LE(p + 42);
      const name = cen.subarray(p + 46, p + 46 + nameLen).toString(flags & 0x800 ? 'utf8' : 'latin1');
      p += 46 + nameLen + extraLen + commentLen;
      if (name.endsWith('/') || name.startsWith('__MACOSX/')) continue;
      out.push({ name, size: rawSize, packed, method, offset, encrypted: !!(flags & 1) });
    }
    return out;
  } finally { await fh.close(); }
}

/** Writes one entry to destFile. Refuses encrypted entries, unknown methods and anything that inflates beyond maxBytes. */
export async function extractZipEntry(file, entry, destFile, { maxBytes = 512 * 1024 ** 2 } = {}) {
  if (entry.encrypted) throw bad(`"${entry.name}" is encrypted`);
  if (entry.size > maxBytes) throw new ApiError(413, 'FILE_TOO_LARGE', `"${entry.name}" is larger than ${Math.round(maxBytes / 1048576)} MB`);
  const fh = await fs.open(file, 'r');
  try {
    const head = Buffer.alloc(30);
    await fh.read(head, 0, 30, entry.offset);
    if (head.readUInt32LE(0) !== SIG_LOC) throw bad(`"${entry.name}" has a damaged header`);
    const start = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    const packed = Buffer.alloc(entry.packed);
    await fh.read(packed, 0, entry.packed, start);
    let data;
    if (entry.method === 0) data = packed;
    else if (entry.method === 8) data = zlib.inflateRawSync(packed, { maxOutputLength: Math.max(1, Math.min(maxBytes, entry.size + 1)) });
    else throw bad(`"${entry.name}" uses an unsupported compression method (${entry.method})`);
    if (data.length !== entry.size) throw bad(`"${entry.name}" does not match its recorded size`);
    await fs.writeFile(destFile, data);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw bad(`"${entry.name}" could not be unpacked (${e.message})`);
  } finally { await fh.close(); }
}
