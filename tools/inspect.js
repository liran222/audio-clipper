#!/usr/bin/env node
'use strict';

// Reports how a real recording is structured, using the exact same parser the
// web app uses. Nothing is uploaded, copied, or modified — the file is opened
// read-only and only its header region is read, so a 500MB recording is
// inspected as fast as a 5MB one.
//
//   node tools/inspect.js /path/to/recording.wav

const fs = require('node:fs');
const path = require('node:path');

const Wav = require('../lib/wav');
const Mp3 = require('../lib/mp3');
const Timestamps = require('../lib/timestamps');

/**
 * A File-like view over a path that reads lazily, so we never pull a huge
 * recording into memory just to look at its header.
 */
function lazyFile(filePath) {
  const stat = fs.statSync(filePath);
  const fd = fs.openSync(filePath, 'r');

  const makeSlice = (start, end) => ({
    size: Math.max(0, end - start),
    async arrayBuffer() {
      const length = Math.max(0, end - start);
      const buffer = Buffer.alloc(length);
      if (length > 0) fs.readSync(fd, buffer, 0, length, start);
      return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + length);
    },
    slice(s = 0, e = this.size) {
      return makeSlice(start + s, Math.min(start + e, end));
    },
  });

  return {
    name: path.basename(filePath),
    size: stat.size,
    slice: (start = 0, end = stat.size) => makeSlice(start, Math.min(end, stat.size)),
    close: () => fs.closeSync(fd),
  };
}

function humanBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${i === 0 ? v : v.toFixed(1)} ${units[i]}`;
}

/** Walk the RIFF chunk list and report what's actually in the file. */
async function listChunks(file) {
  const read = async (offset, length) => {
    const buf = await file.slice(offset, offset + length).arrayBuffer();
    return new DataView(buf);
  };

  const chunks = [];
  let offset = 12;
  while (offset + 8 <= file.size && chunks.length < 40) {
    const head = await read(offset, 8);
    const id = String.fromCharCode(
      head.getUint8(0), head.getUint8(1), head.getUint8(2), head.getUint8(3)
    );
    const size = head.getUint32(4, true);
    if (!/^[\x20-\x7E]{4}$/.test(id)) break;
    chunks.push({ id, size, offset });
    if (id === 'data') break;               // audio follows; stop walking
    offset += 8 + size + (size % 2);
    if (size === 0) break;
  }
  return chunks;
}

async function main() {
  const target = process.argv[2];
  if (!target) {
    console.error('Usage: node tools/inspect.js /path/to/recording.wav');
    process.exit(1);
  }
  if (!fs.existsSync(target)) {
    console.error(`No such file: ${target}`);
    process.exit(1);
  }

  const file = lazyFile(target);
  console.log(`\n  ${file.name}  (${humanBytes(file.size)})\n`);

  const magic = new Uint8Array(await file.slice(0, 4).arrayBuffer());
  const isRiff = magic[0] === 0x52 && magic[1] === 0x49 && magic[2] === 0x46 && magic[3] === 0x46;

  try {
    if (isRiff) {
      const chunks = await listChunks(file);
      console.log('  RIFF chunks found:');
      for (const c of chunks) {
        const label = c.id === 'data' ? `${humanBytes(c.size)} of audio` : humanBytes(c.size);
        console.log(`    ${c.id.padEnd(6)} at ${String(c.offset).padStart(10)}  ${label}`);
      }
      console.log('');

      const source = await Wav.parseHeader(file);
      console.log('  Parsed successfully:');
      console.log(`    Length        ${Timestamps.formatTime(source.duration)}  (${source.duration.toFixed(3)}s)`);
      console.log(`    Format        ${source.bitsPerSample}-bit, ${source.sampleRate} Hz, ${source.channels} channel(s)`);
      console.log(`    Block align   ${source.blockAlign} bytes per sample frame`);
      console.log(`    Audio at      byte ${source.data.offset}, ${humanBytes(source.data.size)}`);
      console.log(`    Accuracy      ${source.accuracy}`);
      if (source.data.truncated) console.log('    NOTE          header over-declares the data size');
      source.warnings.forEach((w) => console.log(`    WARNING       ${w}`));

      // Prove a cut would work, without writing anything.
      const mid = Math.min(10, source.duration / 2);
      const test = await Wav.extract(source, { start: mid, end: Math.min(mid + 5, source.duration) });
      console.log(`\n  Test cut of 5s → ${humanBytes(test.bytes)}, ${test.exactDuration.toFixed(3)}s. Works.\n`);
    } else {
      process.stdout.write('  Scanning MP3 frames... ');
      const source = await Mp3.parseHeader(file, () => {});
      console.log('done\n');
      console.log(`    Length        ${Timestamps.formatTime(source.duration)}  (${source.duration.toFixed(3)}s)`);
      console.log(`    Format        MP3, ${Math.round(source.averageBitrate / 1000)} kbps${source.vbr ? ' VBR' : ' CBR'}, ${source.sampleRate} Hz`);
      console.log(`    Frames        ${source.frameCount}`);
      console.log(`    Accuracy      ${source.accuracy}\n`);
    }
  } catch (err) {
    console.log(`  COULD NOT PARSE: ${err.message}\n`);
    console.log('  Send me the output above and I will add support for this variant.\n');
    process.exitCode = 2;
  } finally {
    file.close();
  }
}

main();
