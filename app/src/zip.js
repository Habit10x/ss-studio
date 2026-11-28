// Minimal streaming ZIP writer (store method: MP4 is already compressed). No dependencies.
// Standard (non-ZIP64) format, so one archive is limited to ~3.5 GB; callers split larger sets into parts.
import fs from 'node:fs';
import zlib from 'node:zlib';
import { once } from 'node:events';

export const ZIP_PART_LIMIT = 3.5 * 1024 ** 3;

function dos(d) {
  const y = Math.max(1980, d.getFullYear());
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
}

/** Splits entries [{name, size}] into parts that each stay under the limit. */
export function planZipParts(entries, limit = ZIP_PART_LIMIT) {
  const parts = [[]];
  let sum = 0;
  for (const e of entries) {
    if (sum + e.size > limit && parts.at(-1).length) { parts.push([]); sum = 0; }
    parts.at(-1).push(e);
    sum += e.size + 200;
  }
  return parts;
}

/** Writes entries [{name, path?|data?, mtime?}] to a writable stream (e.g. an HTTP response). */
export async function writeZip(out, entries) {
  let offset = 0;
  const central = [];
  const write = async (buf) => { offset += buf.length; if (!out.write(buf)) await once(out, 'drain'); };
  for (const e of entries) {
    const name = Buffer.from(e.name.replace(/\\/g, '/').replace(/^\/+/, ''), 'utf8');
    const { time, date } = dos(e.mtime || new Date());
    const start = offset;
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0); lfh.writeUInt16LE(20, 4); lfh.writeUInt16LE(0x0808, 6); lfh.writeUInt16LE(0, 8);
    lfh.writeUInt16LE(time, 10); lfh.writeUInt16LE(date, 12); lfh.writeUInt16LE(name.length, 26);
    await write(lfh); await write(name);
    let crc = 0; let size = 0;
    if (e.data) { crc = zlib.crc32(e.data); size = e.data.length; await write(e.data); }
    else for await (const chunk of fs.createReadStream(e.path)) { crc = zlib.crc32(chunk, crc); size += chunk.length; await write(chunk); }
    if (size > 0xfffffff0 || offset > 0xfffffff0) throw new Error('ZIP part too large; split the download into parts');
    const dd = Buffer.alloc(16);
    dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc >>> 0, 4); dd.writeUInt32LE(size, 8); dd.writeUInt32LE(size, 12);
    await write(dd);
    central.push({ name, crc: crc >>> 0, size, start, time, date });
  }
  const cdStart = offset;
  for (const c of central) {
    const h = Buffer.alloc(46);
    h.writeUInt32LE(0x02014b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(20, 6); h.writeUInt16LE(0x0808, 8); h.writeUInt16LE(0, 10);
    h.writeUInt16LE(c.time, 12); h.writeUInt16LE(c.date, 14); h.writeUInt32LE(c.crc, 16); h.writeUInt32LE(c.size, 20); h.writeUInt32LE(c.size, 24);
    h.writeUInt16LE(c.name.length, 28); h.writeUInt32LE(c.start, 42);
    await write(h); await write(c.name);
  }
  const cdSize = offset - cdStart;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10); end.writeUInt32LE(cdSize, 12); end.writeUInt32LE(cdStart, 16);
  await write(end);
  out.end();
}
