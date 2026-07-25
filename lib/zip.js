// Minimal STORE-only ZIP writer for the browser. No dependencies.
//
// Two reasons it stores rather than deflates: audio is already compressed (and
// even WAV barely benefits), and storing keeps every size known up front. That
// second point matters more than it sounds — it means the archive can be built
// as a Blob whose parts are *references* to slices of the original file, so a
// 500MB zip never occupies 500MB of phone memory. The browser reads the bytes
// only when the download actually runs.
//
// The one unavoidable cost is CRC32, which requires reading every byte. That is
// done in chunks with progress reporting, and nothing is retained.

(function (root) {
'use strict';

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;

const FLAG_UTF8 = 0x0800;       // bit 11 — filenames are UTF-8
const METHOD_STORE = 0;
const VERSION_NEEDED = 20;
const VERSION_MADE_BY = 0x031e;  // unix, spec 3.0
const UNIX_MODE_644 = 0o100644;

const ZIP64_LIMIT = 0xffffffff;
const CRC_CHUNK = 1 << 22;       // 4MB per read

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Update(bytes, seed) {
  let crc = seed;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return crc >>> 0;
}

/** CRC32 of a Blob, read in chunks so memory stays flat. */
async function crc32Blob(blob, onProgress) {
  let crc = 0xffffffff;
  let done = 0;
  for (let offset = 0; offset < blob.size; offset += CRC_CHUNK) {
    const slice = blob.slice(offset, Math.min(offset + CRC_CHUNK, blob.size));
    crc = crc32Update(new Uint8Array(await slice.arrayBuffer()), crc);
    done += slice.size;
    if (onProgress) {
      onProgress(done / blob.size);
      await new Promise((r) => setTimeout(r, 0));   // let the UI breathe
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  return {
    dosTime: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    dosDate: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function localHeader(entry) {
  const buf = new ArrayBuffer(30 + entry.nameBytes.length);
  const view = new DataView(buf);
  view.setUint32(0, LOCAL_SIG, true);
  view.setUint16(4, VERSION_NEEDED, true);
  view.setUint16(6, FLAG_UTF8, true);
  view.setUint16(8, METHOD_STORE, true);
  view.setUint16(10, entry.dosTime, true);
  view.setUint16(12, entry.dosDate, true);
  view.setUint32(14, entry.crc, true);
  view.setUint32(18, entry.size, true);   // compressed == uncompressed when stored
  view.setUint32(22, entry.size, true);
  view.setUint16(26, entry.nameBytes.length, true);
  view.setUint16(28, 0, true);
  new Uint8Array(buf).set(entry.nameBytes, 30);
  return new Uint8Array(buf);
}

function centralHeader(entry) {
  const buf = new ArrayBuffer(46 + entry.nameBytes.length);
  const view = new DataView(buf);
  view.setUint32(0, CENTRAL_SIG, true);
  view.setUint16(4, VERSION_MADE_BY, true);
  view.setUint16(6, VERSION_NEEDED, true);
  view.setUint16(8, FLAG_UTF8, true);
  view.setUint16(10, METHOD_STORE, true);
  view.setUint16(12, entry.dosTime, true);
  view.setUint16(14, entry.dosDate, true);
  view.setUint32(16, entry.crc, true);
  view.setUint32(20, entry.size, true);
  view.setUint32(24, entry.size, true);
  view.setUint16(28, entry.nameBytes.length, true);
  view.setUint16(30, 0, true);   // extra length
  view.setUint16(32, 0, true);   // comment length
  view.setUint16(34, 0, true);   // disk number
  view.setUint16(36, 0, true);   // internal attributes
  view.setUint32(38, UNIX_MODE_644 << 16, true);
  view.setUint32(42, entry.localOffset, true);
  new Uint8Array(buf).set(entry.nameBytes, 46);
  return new Uint8Array(buf);
}

function endOfCentralDirectory(count, centralSize, centralOffset) {
  const buf = new ArrayBuffer(22);
  const view = new DataView(buf);
  view.setUint32(0, EOCD_SIG, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  view.setUint16(20, 0, true);
  return new Uint8Array(buf);
}

/**
 * Build a ZIP archive from named blobs.
 *
 * @param {Array<{name: string, blob: Blob}>} files
 * @param {(fraction: number, label: string) => void} [onProgress]
 * @returns {Promise<Blob>}
 */
async function createZip(files, onProgress) {
  const encoder = new TextEncoder();
  const now = new Date();
  const { dosTime, dosDate } = toDosDateTime(now);

  const totalBytes = files.reduce((sum, f) => sum + f.blob.size, 0);
  if (totalBytes > ZIP64_LIMIT) {
    throw new Error('These clips total over 4GB — download them individually instead.');
  }

  const parts = [];
  const entries = [];
  let offset = 0;
  let hashed = 0;

  for (const file of files) {
    const nameBytes = encoder.encode(file.name);
    const crc = await crc32Blob(file.blob, (fraction) => {
      if (onProgress) {
        onProgress((hashed + fraction * file.blob.size) / totalBytes, `Packing ${file.name}`);
      }
    });
    hashed += file.blob.size;

    const entry = {
      nameBytes,
      crc,
      size: file.blob.size,
      dosTime,
      dosDate,
      localOffset: offset,
    };
    entries.push(entry);

    const header = localHeader(entry);
    parts.push(header, file.blob);   // the Blob stays a reference, not a copy
    offset += header.length + file.blob.size;
  }

  const centralOffset = offset;
  let centralSize = 0;
  for (const entry of entries) {
    const header = centralHeader(entry);
    parts.push(header);
    centralSize += header.length;
  }
  parts.push(endOfCentralDirectory(entries.length, centralSize, centralOffset));

  if (onProgress) onProgress(1, 'Finishing archive');
  return new Blob(parts, { type: 'application/zip' });
}

const api = { createZip, crc32Blob, crc32Update, toDosDateTime };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.ZipWriter = api;

})(typeof self !== 'undefined' ? self : globalThis);
