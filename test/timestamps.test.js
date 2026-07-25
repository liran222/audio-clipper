'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { parseBlock, parseTimeToken, formatTime, slugify } = require('../lib/timestamps');

const secs = (t) => parseTimeToken(t).seconds;

test('time token formats', () => {
  assert.equal(secs('90'), 90);
  assert.equal(secs('83.5'), 83.5);
  assert.equal(secs('1:20'), 80);
  assert.equal(secs('0:45'), 45);
  assert.equal(secs('00:01:20'), 80);
  assert.equal(secs('01:00:00'), 3600);
  assert.equal(secs('00:01:20.500'), 80.5);
  assert.equal(secs('00:01:20,500'), 80.5, 'SRT comma decimals');
  assert.equal(secs('2:03:04'), 7384);
});

test('malformed tokens throw', () => {
  assert.throws(() => parseTimeToken('1:2:3:4'), /too many colons/);
  assert.throws(() => parseTimeToken('ab:cd'), /not a valid time/);
});

test('formatTime round-trips for display and filenames', () => {
  assert.equal(formatTime(80), '01:20');
  assert.equal(formatTime(3661), '1:01:01');
  assert.equal(formatTime(80.5), '01:20.500');
  assert.equal(formatTime(80, { forFilename: true }), '01-20');
  assert.equal(formatTime(3661, { forFilename: true }), '1-01-01');
});

test('accepts every documented range syntax', () => {
  const block = `
# a comment, ignored
00:01:20 - 00:02:45
1:20 - 2:45
00:01:20.500 --> 00:02:45.250
00:01:20,500 - 00:02:45,250
83.5 165.2
0:45 to 1:30
0:10 – 0:20
0:30 → 0:40
`;
  const { segments, hasErrors } = parseBlock(block, { duration: 600 });
  assert.equal(hasErrors, false, JSON.stringify(segments.filter((s) => s.error), null, 2));
  assert.equal(segments.length, 8);
  assert.deepEqual(
    segments.map((s) => [s.start, s.end]),
    [[80, 165], [80, 165], [80.5, 165.25], [80.5, 165.25], [83.5, 165.2], [45, 90], [10, 20], [30, 40]]
  );
});

test('labels become filenames, unlabelled fall back to times', () => {
  const { segments } = parseBlock('0:45 - 1:30  Cold open\n2:00 - 2:30', {
    duration: 600,
    extension: 'mp3',
  });
  assert.equal(segments[0].label, 'Cold open');
  assert.equal(segments[0].name, '01_Cold-open.mp3');
  assert.equal(segments[1].name, '02_02-00_to_02-30.mp3');
});

test('a label containing digits is not mistaken for a timestamp', () => {
  const { segments } = parseBlock('0:10 - 0:20  Take 2 of 3', { duration: 600 });
  assert.equal(segments.length, 1);
  assert.equal(segments[0].start, 10);
  assert.equal(segments[0].end, 20);
  assert.equal(segments[0].label, 'Take 2 of 3');
});

test('rejects end <= start', () => {
  const { segments } = parseBlock('2:00 - 1:00\n1:00 - 1:00', { duration: 600 });
  assert.match(segments[0].error, /end is before start/);
  assert.match(segments[1].error, /start and end are the same/);
});

test('rejects a range starting past the end of the recording', () => {
  const { segments } = parseBlock('9:00 - 9:30', { duration: 120 });
  assert.match(segments[0].error, /past the end of the recording/);
});

test('clamps an overlong end instead of rejecting it', () => {
  const { segments } = parseBlock('1:00 - 5:00', { duration: 120 });
  assert.equal(segments[0].error, null);
  assert.equal(segments[0].end, 120);
  assert.match(segments[0].warnings.join(' '), /trimmed/);
});

test('warns on sub-half-second segments', () => {
  const { segments } = parseBlock('10.0 10.2', { duration: 600 });
  assert.equal(segments[0].error, null);
  assert.match(segments[0].warnings.join(' '), /very short/);
});

test('a single time on a line is an error, not a silent skip', () => {
  const { segments } = parseBlock('0:45', { duration: 600 });
  assert.match(segments[0].error, /only one time/);
});

test('negative times cannot be constructed', () => {
  // The leading `-` is a separator, never part of a token.
  const { segments } = parseBlock('-5 - 10', { duration: 600 });
  assert.equal(segments[0].start, 5);
  assert.equal(segments[0].end, 10);
  assert.ok(segments.every((s) => s.start >= 0 && s.end >= 0));
});

test('a whole SRT block parses, cue numbers and text ignored', () => {
  const srt = `1
00:00:10,000 --> 00:00:14,500
This is the first subtitle

2
00:01:02,250 --> 00:01:05,000
And the second one
`;
  const { segments, skipped, hasErrors } = parseBlock(srt, { duration: 600 });
  assert.equal(hasErrors, false);
  assert.equal(segments.length, 2);
  assert.deepEqual(segments.map((s) => [s.start, s.end]), [[10, 14.5], [62.25, 65]]);
  // Subtitle text is reported as skipped rather than swallowed.
  assert.equal(skipped.length, 2);
  assert.match(skipped[0].raw, /first subtitle/);
});

test('duplicate ranges get distinct filenames', () => {
  const { segments } = parseBlock('1:00 - 2:00\n1:00 - 2:00', { duration: 600, extension: 'wav' });
  assert.notEqual(segments[0].name, segments[1].name);
  assert.equal(segments[0].name, '01_01-00_to_02-00.wav');
  assert.equal(segments[1].name, '02_01-00_to_02-00.wav');
});

test('slugify strips accents and non-ASCII', () => {
  assert.equal(slugify('Café — Übung'), 'Cafe-Ubung');
  assert.equal(slugify('הקדמה'), '');
  assert.equal(slugify('a/b\\c:d'), 'a-b-c-d');
});

test('parsing without a known duration skips range checks but still catches ordering', () => {
  const { segments } = parseBlock('9:00 - 9:30\n2:00 - 1:00', { duration: null });
  assert.equal(segments[0].error, null);
  assert.match(segments[1].error, /end is before start/);
});
