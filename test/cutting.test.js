'use strict';

// Verifies the browser cutting code against ffmpeg as an independent reference.
// The libs are plain scripts with a CommonJS tail, so they require() cleanly.

const { test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const Wav = require('../lib/wav');
const Mp3 = require('../lib/mp3');
const Zip = require('../lib/zip');
const Timestamps = require('../lib/timestamps');

const DIR = path.join(os.tmpdir(), 'clipper-tests');

const ff = (args) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
const probe = (args) => execFileSync('ffprobe', ['-v', 'error', ...args]).toString().trim();

const durationOf = (file) =>
  Number(probe(['-show_entries', 'format=duration', '-of', 'csv=p=0', file]));

/** md5 of the decoded PCM — the real test of "did we cut the right audio". */
const pcmMd5 = (file) =>
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', file,
    '-f', 'md5', '-']).toString().trim();

/**
 * Length measured by decoding, not by reading the container.
 * A cut VBR MP3 has no Xing header, so ffprobe estimates its duration from the
 * first frame's bitrate and can be ~0.5% out. Counting decoded samples is the
 * only honest measure.
 */
function decodedDuration(file, rate = 44100, channels = 2) {
  const pcm = execFileSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-i', file,
     '-f', 's16le', '-ac', String(channels), '-ar', String(rate), '-'],
    { maxBuffer: 512 * 1024 * 1024 }
  );
  return pcm.length / 2 / channels / rate;
}

const fileFrom = async (p) => new File([await fsp.readFile(p)], path.basename(p));

before(() => {
  fs.mkdirSync(DIR, { recursive: true });

  // 60s of tone. ffmpeg writes a LIST/ISFT chunk into the WAV, which also
  // exercises the chunk walker rather than a bare 44-byte header.
  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100:duration=60',
      '-ac', '2', '-c:a', 'pcm_s16le', path.join(DIR, 'tone.wav')]);

  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=30',
      '-ac', '1', '-c:a', 'pcm_s24le', path.join(DIR, 'tone24.wav')]);

  ff(['-i', path.join(DIR, 'tone.wav'), '-c:a', 'libmp3lame', '-b:a', '128k',
      path.join(DIR, 'tone.mp3')]);

  ff(['-i', path.join(DIR, 'tone.wav'), '-c:a', 'libmp3lame', '-q:a', '4',
      path.join(DIR, 'tone-vbr.mp3')]);
});

// ------------------------------------------------------------------ WAV

test('WAV: header is parsed through ffmpeg\'s LIST chunk', async () => {
  const source = await Wav.parseHeader(await fileFrom(path.join(DIR, 'tone.wav')));
  assert.equal(source.sampleRate, 44100);
  assert.equal(source.channels, 2);
  assert.equal(source.bitsPerSample, 16);
  assert.equal(source.blockAlign, 4);
  assert.ok(Math.abs(source.duration - 60) < 0.01, `duration was ${source.duration}`);
});

test('WAV: extracted PCM is byte-identical to the source range', async () => {
  const srcPath = path.join(DIR, 'tone.wav');
  const raw = await fsp.readFile(srcPath);
  const source = await Wav.parseHeader(await fileFrom(srcPath));

  const start = 10.0;
  const end = 20.0;
  const out = await Wav.extract(source, { start, end });
  const bytes = Buffer.from(await out.blob.arrayBuffer());

  // Everything after our generated header must equal the exact source range.
  const headerLen = bytes.length - (end - start) * source.byteRate;
  const produced = bytes.subarray(headerLen);

  const from = source.data.offset + start * source.sampleRate * source.blockAlign;
  const to = source.data.offset + end * source.sampleRate * source.blockAlign;
  const expected = raw.subarray(from, to);

  assert.equal(produced.length, expected.length, 'byte count');
  assert.ok(produced.equals(expected), 'extracted PCM differs from the source range');
});

test('WAV: output is valid and reports the exact duration', async () => {
  const source = await Wav.parseHeader(await fileFrom(path.join(DIR, 'tone.wav')));
  const out = await Wav.extract(source, { start: 12.5, end: 18.5 });

  const outPath = path.join(DIR, 'cut.wav');
  await fsp.writeFile(outPath, Buffer.from(await out.blob.arrayBuffer()));

  const reported = durationOf(outPath);
  assert.ok(Math.abs(reported - 6.0) < 0.0005, `ffprobe reported ${reported}, expected 6.0`);

  // And it round-trips back through our own parser.
  const reparsed = await Wav.parseHeader(await fileFrom(outPath));
  assert.equal(reparsed.sampleRate, 44100);
  assert.equal(reparsed.channels, 2);
  assert.ok(Math.abs(reparsed.duration - 6.0) < 0.0005);
});

test('WAV: matches what ffmpeg produces for the same range', async () => {
  const srcPath = path.join(DIR, 'tone.wav');
  const source = await Wav.parseHeader(await fileFrom(srcPath));

  const out = await Wav.extract(source, { start: 7.25, end: 21.75 });
  const ours = path.join(DIR, 'ours.wav');
  await fsp.writeFile(ours, Buffer.from(await out.blob.arrayBuffer()));

  const theirs = path.join(DIR, 'theirs.wav');
  ff(['-ss', '7.25', '-to', '21.75', '-i', srcPath, '-c:a', 'pcm_s16le', theirs]);

  assert.equal(pcmMd5(ours), pcmMd5(theirs), 'decoded audio differs from ffmpeg\'s cut');
});

test('WAV: 24-bit mono survives with its format intact', async () => {
  const source = await Wav.parseHeader(await fileFrom(path.join(DIR, 'tone24.wav')));
  assert.equal(source.bitsPerSample, 24);
  assert.equal(source.channels, 1);
  assert.equal(source.blockAlign, 3);

  const out = await Wav.extract(source, { start: 5, end: 10 });
  const outPath = path.join(DIR, 'cut24.wav');
  await fsp.writeFile(outPath, Buffer.from(await out.blob.arrayBuffer()));

  const info = probe(['-select_streams', 'a:0', '-show_entries',
    'stream=codec_name,sample_rate,channels,bits_per_raw_sample',
    '-of', 'csv=p=0', outPath]);
  assert.equal(info, 'pcm_s24le,48000,1,24');
  assert.ok(Math.abs(durationOf(outPath) - 5.0) < 0.0005);
});

test('WAV: sample-accurate at a non-integer boundary', async () => {
  const source = await Wav.parseHeader(await fileFrom(path.join(DIR, 'tone.wav')));
  // 1.0001s is not a whole number of samples; it must snap to the nearest one.
  const out = await Wav.extract(source, { start: 1.0001, end: 2.0001 });
  const expectedSamples = Math.round(2.0001 * 44100) - Math.round(1.0001 * 44100);
  assert.equal(out.bytes - 44, expectedSamples * 4);
});

test('WAV: a range past the end is clamped, not garbage', async () => {
  const source = await Wav.parseHeader(await fileFrom(path.join(DIR, 'tone.wav')));
  const out = await Wav.extract(source, { start: 59, end: 65 });
  assert.ok(out.exactDuration > 0.9 && out.exactDuration <= 1.01,
    `expected ~1s of real audio, got ${out.exactDuration}`);
});

test('WAV: rejects a non-WAV file with a readable message', async () => {
  const mp3AsFile = await fileFrom(path.join(DIR, 'tone.mp3'));
  await assert.rejects(() => Wav.parseHeader(mp3AsFile), /not a WAV/);
});

// ------------------------------------------------------------------ MP3

test('MP3: frame scan finds the true duration', async () => {
  const source = await Mp3.parseHeader(await fileFrom(path.join(DIR, 'tone.mp3')));
  assert.equal(source.sampleRate, 44100);
  assert.ok(source.frameCount > 2000, `only ${source.frameCount} frames`);
  assert.ok(Math.abs(source.duration - 60) < 0.1, `duration was ${source.duration}`);
});

test('MP3: cut lands within one frame of the request', async () => {
  const source = await Mp3.parseHeader(await fileFrom(path.join(DIR, 'tone.mp3')));
  const out = await Mp3.extract(source, { start: 10, end: 20 });

  const outPath = path.join(DIR, 'cut.mp3');
  await fsp.writeFile(outPath, Buffer.from(await out.blob.arrayBuffer()));

  const actual = decodedDuration(outPath);
  assert.ok(Math.abs(actual - 10) < 0.03, `decoded ${actual}s, expected ~10s`);
  // The frame index and the decoder must agree.
  assert.ok(Math.abs(out.exactDuration - actual) < 0.03);
});

test('MP3: VBR is handled by measuring frames, not assuming a bitrate', async () => {
  const source = await Mp3.parseHeader(await fileFrom(path.join(DIR, 'tone-vbr.mp3')));
  assert.ok(Math.abs(source.duration - 60) < 0.15, `duration was ${source.duration}`);

  const out = await Mp3.extract(source, { start: 30, end: 45 });
  const outPath = path.join(DIR, 'cut-vbr.mp3');
  await fsp.writeFile(outPath, Buffer.from(await out.blob.arrayBuffer()));

  // Measured by decoding: the container's own estimate is unreliable here.
  const actual = decodedDuration(outPath);
  assert.ok(Math.abs(actual - 15) < 0.03, `decoded ${actual}s, expected ~15s`);
  assert.ok(Math.abs(out.exactDuration - 15) < 0.03,
    `frame index said ${out.exactDuration}s`);
});

test('MP3: extracted bytes are a verbatim slice of the source', async () => {
  const srcPath = path.join(DIR, 'tone.mp3');
  const raw = await fsp.readFile(srcPath);
  const source = await Mp3.parseHeader(await fileFrom(srcPath));

  const out = await Mp3.extract(source, { start: 5, end: 6 });
  const bytes = Buffer.from(await out.blob.arrayBuffer());
  assert.ok(raw.includes(bytes), 'output is not a contiguous slice of the original');
});

// ------------------------------------------------------------------ ZIP

test('ZIP: system unzip accepts the archive and the contents survive', async () => {
  const source = await Wav.parseHeader(await fileFrom(path.join(DIR, 'tone.wav')));

  const clips = [];
  for (const [i, range] of [[1, 3], [10, 12], [20, 23]].entries()) {
    const out = await Wav.extract(source, { start: range[0], end: range[1] });
    clips.push({ name: `0${i + 1}_clip.wav`, blob: out.blob });
  }

  const zipBlob = await Zip.createZip(clips);
  const zipPath = path.join(DIR, 'clips.zip');
  await fsp.writeFile(zipPath, Buffer.from(await zipBlob.arrayBuffer()));

  // -t verifies every CRC in the archive.
  const tested = execFileSync('unzip', ['-t', zipPath]).toString();
  assert.match(tested, /No errors detected/);

  const outDir = path.join(DIR, 'unzipped');
  await fsp.rm(outDir, { recursive: true, force: true });
  execFileSync('unzip', ['-o', '-q', zipPath, '-d', outDir]);

  const names = (await fsp.readdir(outDir)).sort();
  assert.deepEqual(names, ['01_clip.wav', '02_clip.wav', '03_clip.wav']);

  // Each entry must still be playable audio of the right length.
  assert.ok(Math.abs(durationOf(path.join(outDir, '01_clip.wav')) - 2) < 0.001);
  assert.ok(Math.abs(durationOf(path.join(outDir, '03_clip.wav')) - 3) < 0.001);
});

test('ZIP: CRC32 matches the known test vector', () => {
  const crc = Zip.crc32Update(new TextEncoder().encode('123456789'), 0xffffffff);
  assert.equal(((crc ^ 0xffffffff) >>> 0).toString(16), 'cbf43926');
});

// ------------------------------------------------------- end-to-end

test('end to end: pasted block becomes correctly named, correctly cut clips', async () => {
  const source = await Wav.parseHeader(await fileFrom(path.join(DIR, 'tone.wav')));

  const block = [
    '# what to keep',
    '0:05 - 0:12   Cold open',
    '00:00:30.5 --> 00:00:35.5',
    '45 50  Closing thought',
  ].join('\n');

  const { segments, hasErrors } = Timestamps.parseBlock(block, {
    duration: source.duration,
    extension: source.extension,
  });
  assert.equal(hasErrors, false);
  assert.deepEqual(segments.map((s) => s.name), [
    '01_Cold-open.wav',
    '02_00-30_to_00-35.wav',
    '03_Closing-thought.wav',
  ]);

  const expected = [7, 5, 5];
  for (const [i, seg] of segments.entries()) {
    const out = await Wav.extract(source, seg);
    const outPath = path.join(DIR, `e2e-${i}.wav`);
    await fsp.writeFile(outPath, Buffer.from(await out.blob.arrayBuffer()));
    const actual = durationOf(outPath);
    assert.ok(Math.abs(actual - expected[i]) < 0.001,
      `${seg.name}: expected ${expected[i]}s, got ${actual}s`);
  }
});
