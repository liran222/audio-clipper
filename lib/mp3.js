// Frame-accurate lossless MP3 cutting, in the browser, with no dependencies.
//
// An MP3 is a bare sequence of self-contained frames, each ~26ms of audio with
// its own header. So a cut is a byte slice on a frame boundary — the encoded
// audio is copied untouched. The only cost versus WAV is that boundaries snap
// to the nearest frame rather than the nearest sample.
//
// Building the index means one sequential pass over the file (headers only,
// jumping frame to frame). That is the slow step on a phone, so it reports
// progress.

(function (root) {
'use strict';

const MPEG_2_5 = 0, MPEG_RESERVED = 1, MPEG_2 = 2, MPEG_1 = 3;
const LAYER_RESERVED = 0, LAYER_3 = 1, LAYER_2 = 2, LAYER_1 = 3;

const BITRATES = {
  // [version][layer] -> kbps by index
  [MPEG_1]: {
    [LAYER_1]: [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, -1],
    [LAYER_2]: [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, -1],
    [LAYER_3]: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, -1],
  },
  LOW: {
    // shared by MPEG-2 and MPEG-2.5
    [LAYER_1]: [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, -1],
    [LAYER_2]: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, -1],
    [LAYER_3]: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, -1],
  },
};

const SAMPLE_RATES = {
  [MPEG_1]: [44100, 48000, 32000, -1],
  [MPEG_2]: [22050, 24000, 16000, -1],
  [MPEG_2_5]: [11025, 12000, 8000, -1],
};

const SCAN_CHUNK = 1 << 21;   // 2MB
const MIN_VALID_FRAMES = 3;   // enough consecutive frames to trust a sync point

/** Decode a 4-byte frame header. Returns null if it isn't a valid frame. */
function parseFrameHeader(b0, b1, b2, b3) {
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const version = (b1 & 0x18) >> 3;
  const layer = (b1 & 0x06) >> 1;
  if (version === MPEG_RESERVED || layer === LAYER_RESERVED) return null;

  const bitrateIndex = (b2 & 0xf0) >> 4;
  const rateIndex = (b2 & 0x0c) >> 2;
  const padding = (b2 & 0x02) >> 1;
  const channelMode = (b3 & 0xc0) >> 6;

  if (bitrateIndex === 0 || bitrateIndex === 15 || rateIndex === 3) return null;

  const table = version === MPEG_1 ? BITRATES[MPEG_1] : BITRATES.LOW;
  const bitrate = table[layer][bitrateIndex] * 1000;
  const sampleRate = SAMPLE_RATES[version][rateIndex];
  if (bitrate <= 0 || sampleRate <= 0) return null;

  let samplesPerFrame;
  let length;
  if (layer === LAYER_1) {
    samplesPerFrame = 384;
    length = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4;
  } else {
    samplesPerFrame = layer === LAYER_2 ? 1152 : version === MPEG_1 ? 1152 : 576;
    const coefficient = layer === LAYER_2 ? 144 : version === MPEG_1 ? 144 : 72;
    length = Math.floor((coefficient * bitrate) / sampleRate) + padding;
  }

  if (length < 24) return null;

  return { version, layer, bitrate, sampleRate, samplesPerFrame, length, channelMode, padding };
}

/** Size of a leading ID3v2 tag, or 0. Sizes are syncsafe (7 bits per byte). */
function id3v2Size(view) {
  if (view.byteLength < 10) return 0;
  if (view.getUint8(0) !== 0x49 || view.getUint8(1) !== 0x44 || view.getUint8(2) !== 0x33) return 0;
  const flags = view.getUint8(5);
  const size =
    (view.getUint8(6) & 0x7f) * 0x200000 +
    (view.getUint8(7) & 0x7f) * 0x4000 +
    (view.getUint8(8) & 0x7f) * 0x80 +
    (view.getUint8(9) & 0x7f);
  const footer = flags & 0x10 ? 10 : 0;
  return 10 + size + footer;
}

/** True if this frame's side-info area holds a Xing/Info/VBRI header rather than audio. */
function isMetadataFrame(bytes, frameStart, header) {
  const mono = header.channelMode === 3;
  const sideInfo = header.version === MPEG_1 ? (mono ? 17 : 32) : mono ? 9 : 17;
  const tagAt = frameStart + 4 + sideInfo;

  const tagIs = (pos, text) => {
    if (pos + text.length > bytes.length) return false;
    for (let i = 0; i < text.length; i++) {
      if (bytes[pos + i] !== text.charCodeAt(i)) return false;
    }
    return true;
  };

  return tagIs(tagAt, 'Xing') || tagIs(tagAt, 'Info') || tagIs(frameStart + 4 + 32, 'VBRI');
}

/**
 * Scan the whole file and build a frame index.
 * @param {File} file
 * @param {(fraction: number) => void} [onProgress]
 */
async function parseHeader(file, onProgress) {
  const head = new DataView(await file.slice(0, 10).arrayBuffer());
  let pos = id3v2Size(head);

  // ID3v1 lives in the last 128 bytes and must not be scanned as audio.
  let end = file.size;
  if (file.size > 128) {
    const tail = new Uint8Array(await file.slice(file.size - 128, file.size - 125).arrayBuffer());
    if (tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47) end = file.size - 128;
  }

  const frames = [];       // byte offset of each audio frame
  const frameTimes = [];   // start time of each audio frame, seconds
  let totalSamples = 0;
  let sampleRate = 0;
  let channels = 2;
  let bitrateSum = 0;
  let vbr = false;
  let firstBitrate = 0;
  let skippedMetadataFrame = false;

  let buffer = new Uint8Array(0);
  let bufferStart = 0;
  let lastReported = -1;

  const ensure = async (absPos, need) => {
    const rel = absPos - bufferStart;
    if (rel >= 0 && rel + need <= buffer.length) return true;
    if (absPos >= end) return false;
    const stop = Math.min(absPos + SCAN_CHUNK, end);
    buffer = new Uint8Array(await file.slice(absPos, stop).arrayBuffer());
    bufferStart = absPos;
    return buffer.length >= need;
  };

  while (pos + 4 <= end) {
    if (!(await ensure(pos, 4))) break;
    const rel = pos - bufferStart;
    const header = parseFrameHeader(buffer[rel], buffer[rel + 1], buffer[rel + 2], buffer[rel + 3]);

    if (!header) {
      // Lost sync — garbage between frames, or an unrecognised tag. Step
      // forward one byte and look again rather than giving up on the file.
      pos += 1;
      continue;
    }

    if (frames.length === 0 && !skippedMetadataFrame) {
      await ensure(pos, Math.min(header.length, 200));
      if (isMetadataFrame(buffer, pos - bufferStart, header)) {
        // The Xing/Info frame describes the stream; it is not audio.
        skippedMetadataFrame = true;
        pos += header.length;
        continue;
      }
    }

    if (!sampleRate) {
      sampleRate = header.sampleRate;
      channels = header.channelMode === 3 ? 1 : 2;
      firstBitrate = header.bitrate;
    } else if (header.bitrate !== firstBitrate) {
      vbr = true;
    }

    frames.push(pos);
    frameTimes.push(totalSamples / header.sampleRate);
    totalSamples += header.samplesPerFrame;
    bitrateSum += header.bitrate;
    pos += header.length;

    if (onProgress && frames.length % 512 === 0) {
      const fraction = pos / end;
      if (fraction - lastReported > 0.01) {
        lastReported = fraction;
        onProgress(fraction);
        // Yield so the UI can paint during a long scan.
        await new Promise((r) => setTimeout(r, 0));
      }
    }
  }

  if (frames.length < MIN_VALID_FRAMES) {
    throw new Error('No MP3 audio frames found — this file may be damaged or not actually an MP3.');
  }

  if (onProgress) onProgress(1);

  const duration = totalSamples / sampleRate;
  frames.push(end);          // sentinel so the last frame has an end offset
  frameTimes.push(duration);

  const warnings = ['MP3 cuts land on frame boundaries, so they can shift by up to ~26ms.'];
  if (vbr) warnings.push('Variable bitrate detected — timings were measured frame by frame, so they are accurate.');

  return {
    kind: 'mp3',
    file,
    frames,
    frameTimes,
    duration,
    sampleRate,
    channels,
    totalSamples,
    frameCount: frames.length - 1,
    averageBitrate: Math.round(bitrateSum / (frames.length - 1)),
    vbr,
    extension: 'mp3',
    accuracy: '~26ms (one MP3 frame)',
    warnings,
  };
}

/** Index of the last frame starting at or before `seconds`. */
function frameIndexAt(source, seconds) {
  const times = source.frameTimes;
  let lo = 0;
  let hi = source.frameCount - 1;
  let best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= seconds) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Extract one segment as a Blob.
 * Frames are contiguous, so the clip is a single File.slice — no copying.
 */
async function extract(source, segment) {
  const startFrame = frameIndexAt(source, segment.start);
  let endFrame = frameIndexAt(source, segment.end);
  if (endFrame <= startFrame) endFrame = startFrame + 1;
  endFrame = Math.min(endFrame, source.frameCount);

  const startByte = source.frames[startFrame];
  const endByte = source.frames[endFrame];
  if (endByte <= startByte) throw new Error('This range contains no audio.');

  return {
    blob: new Blob([source.file.slice(startByte, endByte)], { type: 'audio/mpeg' }),
    bytes: endByte - startByte,
    exactDuration: source.frameTimes[endFrame] - source.frameTimes[startFrame],
    exactStart: source.frameTimes[startFrame],
  };
}

const api = { parseHeader, extract, parseFrameHeader, id3v2Size, frameIndexAt };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.Mp3Cutter = api;

})(typeof self !== 'undefined' ? self : globalThis);
