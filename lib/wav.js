// Sample-accurate lossless WAV cutting, in the browser, with no dependencies.
//
// A WAV file is a RIFF container whose `data` chunk is raw PCM. Cutting is
// therefore just arithmetic: find the byte offset of a sample, slice, and write
// a fresh header. The samples themselves are copied untouched, so the result is
// bit-identical to the source — not "lossless" in the codec sense, literally
// the same bytes.
//
// Everything is done through File.slice(), which returns a lazy reference
// rather than reading anything. A 600MB source and a 5MB clip both use about
// the same amount of memory.

(function (root) {
'use strict';

const ASCII = (view, offset) =>
  String.fromCharCode(
    view.getUint8(offset), view.getUint8(offset + 1),
    view.getUint8(offset + 2), view.getUint8(offset + 3)
  );

const WAVE_FORMAT_PCM = 0x0001;
const WAVE_FORMAT_FLOAT = 0x0003;
const WAVE_FORMAT_ALAW = 0x0006;
const WAVE_FORMAT_MULAW = 0x0007;
const WAVE_FORMAT_EXTENSIBLE = 0xfffe;

// Formats where a byte range is a valid standalone stream. Anything else
// (ADPCM and friends) carries state across blocks and can't be cut this way.
const SLICEABLE_FORMATS = new Set([
  WAVE_FORMAT_PCM, WAVE_FORMAT_FLOAT, WAVE_FORMAT_ALAW, WAVE_FORMAT_MULAW, WAVE_FORMAT_EXTENSIBLE,
]);

async function readSlice(file, start, length) {
  const buf = await file.slice(start, start + length).arrayBuffer();
  return new DataView(buf);
}

/**
 * Walk the RIFF chunk list to locate `fmt ` and `data`.
 *
 * Deliberately progressive rather than "read the first N bytes and hope":
 * real-world WAVs from recorders carry LIST/INFO/bext chunks that can push the
 * data chunk a long way in, and broadcast WAVs put metadata after the audio.
 *
 * @returns {Promise<object>} parsed header info
 */
async function parseHeader(file) {
  if (file.size < 44) throw new Error('This file is too small to be a WAV.');

  const riff = await readSlice(file, 0, 12);
  const magic = ASCII(riff, 0);
  const form = ASCII(riff, 8);

  if (magic === 'RF64') {
    throw new Error('This is an RF64 file (a WAV variant for recordings over 4GB). Not supported yet.');
  }
  if (magic !== 'RIFF' || form !== 'WAVE') {
    throw new Error('This is not a WAV file.');
  }

  let fmt = null;
  let data = null;
  let offset = 12;

  // Chunk headers are 8 bytes; bodies are padded to an even length.
  while (offset + 8 <= file.size) {
    const head = await readSlice(file, offset, 8);
    const id = ASCII(head, 0);
    const size = head.getUint32(4, true);
    const body = offset + 8;

    if (id === 'fmt ') {
      if (size < 16) throw new Error('This WAV has a malformed format chunk.');
      const f = await readSlice(file, body, Math.min(size, 40));
      fmt = {
        chunkOffset: body,
        chunkSize: size,
        audioFormat: f.getUint16(0, true),
        channels: f.getUint16(2, true),
        sampleRate: f.getUint32(4, true),
        byteRate: f.getUint32(8, true),
        blockAlign: f.getUint16(12, true),
        bitsPerSample: f.getUint16(14, true),
      };
      if (size >= 40 && fmt.audioFormat === WAVE_FORMAT_EXTENSIBLE) {
        // The real codec lives in the extensible sub-format GUID's first 2 bytes.
        fmt.subFormat = f.getUint16(24, true);
      }
    } else if (id === 'data') {
      // Some encoders write 0 or 0xFFFFFFFF for a stream of unknown length;
      // in that case the audio simply runs to the end of the file.
      const declared = size;
      const remaining = file.size - body;
      data = {
        offset: body,
        size: declared === 0 || declared === 0xffffffff || declared > remaining ? remaining : declared,
        declaredSize: declared,
        truncated: declared > remaining,
      };
      break;   // no need to walk past the audio
    }

    offset = body + size + (size % 2);   // skip body plus pad byte
    if (size === 0 && id !== 'data') break;   // malformed; stop rather than spin
  }

  if (!fmt) throw new Error('This WAV has no format chunk — the file may be damaged.');
  if (!data) throw new Error('This WAV has no audio data chunk — the file may be damaged.');

  const effectiveFormat = fmt.subFormat ?? fmt.audioFormat;
  if (!SLICEABLE_FORMATS.has(fmt.audioFormat)) {
    throw new Error(
      `This WAV uses a compressed format (code ${fmt.audioFormat}) that can't be cut without re-encoding.`
    );
  }

  const blockAlign = fmt.blockAlign || Math.max(1, (fmt.channels * fmt.bitsPerSample) / 8);
  const byteRate = fmt.byteRate || fmt.sampleRate * blockAlign;
  if (!byteRate) throw new Error('This WAV has an unreadable sample rate.');

  return {
    kind: 'wav',
    file,
    fmt,
    data,
    blockAlign,
    byteRate,
    effectiveFormat,
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bitsPerSample: fmt.bitsPerSample,
    totalSamples: Math.floor(data.size / blockAlign),
    duration: data.size / byteRate,
    extension: 'wav',
    accuracy: 'sample-accurate',
    warnings: buildWarnings(fmt, data, effectiveFormat),
  };
}

function buildWarnings(fmt, data, effectiveFormat) {
  const warnings = [];
  if (data.truncated) {
    warnings.push('The file looks truncated — its header claims more audio than is actually there. Using what exists.');
  }
  if (effectiveFormat === WAVE_FORMAT_ALAW || effectiveFormat === WAVE_FORMAT_MULAW) {
    warnings.push('This is a companded (A-law/µ-law) WAV. Cuts are still exact, but it is telephone-quality audio.');
  }
  return warnings;
}

/** Byte offset within the file for a given time, snapped to a whole sample frame. */
function timeToOffset(source, seconds) {
  const sample = Math.round(seconds * source.sampleRate);
  const clamped = Math.min(Math.max(sample, 0), source.totalSamples);
  return source.data.offset + clamped * source.blockAlign;
}

/**
 * Build the 44-byte (or larger) header for an extracted clip.
 *
 * The source's `fmt` chunk is copied verbatim rather than regenerated, so
 * 24-bit, 32-bit float, multichannel and WAVE_FORMAT_EXTENSIBLE files all keep
 * exactly the format description they came with.
 */
function buildHeader(fmtBytes, dataLength) {
  const fmtSize = fmtBytes.byteLength;
  const header = new ArrayBuffer(12 + 8 + fmtSize + 8);
  const view = new DataView(header);
  const bytes = new Uint8Array(header);

  const writeTag = (offset, tag) => {
    for (let i = 0; i < 4; i++) bytes[offset + i] = tag.charCodeAt(i);
  };

  writeTag(0, 'RIFF');
  view.setUint32(4, 4 + (8 + fmtSize) + (8 + dataLength), true);   // everything after this field
  writeTag(8, 'WAVE');

  writeTag(12, 'fmt ');
  view.setUint32(16, fmtSize, true);
  bytes.set(new Uint8Array(fmtBytes), 20);

  writeTag(20 + fmtSize, 'data');
  view.setUint32(24 + fmtSize, dataLength, true);

  return bytes;
}

/**
 * Extract one segment as a Blob.
 * The PCM is a File.slice reference, so this is effectively free regardless of
 * clip length — bytes are only read when the Blob is actually downloaded.
 *
 * @param {object} source  result of parseHeader
 * @param {{start: number, end: number}} segment  times in seconds
 * @returns {Promise<{blob: Blob, bytes: number, exactDuration: number}>}
 */
async function extract(source, segment) {
  const startByte = timeToOffset(source, segment.start);
  const endByte = timeToOffset(source, segment.end);
  const length = endByte - startByte;

  if (length <= 0) throw new Error('This range contains no audio.');

  const fmtBytes = await source.file
    .slice(source.fmt.chunkOffset, source.fmt.chunkOffset + source.fmt.chunkSize)
    .arrayBuffer();

  const header = buildHeader(fmtBytes, length);
  const pcm = source.file.slice(startByte, endByte);

  return {
    blob: new Blob([header, pcm], { type: 'audio/wav' }),
    bytes: header.byteLength + length,
    exactDuration: length / source.byteRate,
  };
}

const api = { parseHeader, extract, timeToOffset, buildHeader };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.WavCutter = api;

})(typeof self !== 'undefined' ? self : globalThis);
