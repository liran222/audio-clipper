// Parses a pasted block of timestamp ranges into validated segments.
//
// Every accepted spelling of a time is normalised to decimal seconds here, and
// nothing downstream ever sees the user's raw text. Loaded as a plain script so
// it works from file:// as well as from a web host, and can be require()d by
// the Node tests.

(function (root) {
'use strict';

const MIN_USEFUL_DURATION = 0.5;

// One time token: 1-3 colon-separated groups, optional decimal (. or ,).
// Deliberately does not match a leading `-`, so "1:20 - 2:45" splits cleanly
// and negative times can never be constructed.
const TIME_TOKEN = /\d{1,3}(?::\d{1,2}){0,2}(?:[.,]\d{1,3})?/g;

// A line that is nothing but an integer is an SRT cue number, not a timestamp.
const SRT_CUE_NUMBER = /^\d+$/;

/**
 * Convert a single time token to decimal seconds.
 * Accepts SS, SS.mmm, MM:SS, MM:SS.mmm, HH:MM:SS, HH:MM:SS.mmm (`,` for `.` too).
 * @returns {{seconds: number, warning: string|null}}
 * @throws {Error} if the token is malformed
 */
function parseTimeToken(token) {
  const parts = String(token).replace(',', '.').split(':');
  if (parts.length > 3) throw new Error(`"${token}" has too many colons`);

  const nums = parts.map((p) => {
    const n = Number(p);
    if (!Number.isFinite(n) || n < 0) throw new Error(`"${token}" is not a valid time`);
    return n;
  });

  let seconds;
  let warning = null;

  if (nums.length === 1) {
    seconds = nums[0];
  } else if (nums.length === 2) {
    seconds = nums[0] * 60 + nums[1];
    if (nums[1] >= 60) warning = `"${token}" has ${nums[1]} seconds — did you mean minutes?`;
  } else {
    seconds = nums[0] * 3600 + nums[1] * 60 + nums[2];
    if (nums[1] >= 60 || nums[2] >= 60) warning = `"${token}" has an out-of-range field`;
  }

  return { seconds, warning };
}

/** Seconds -> "H:MM:SS.mmm" (hours dropped when zero, ms dropped when zero). */
function formatTime(seconds, { forFilename = false } = {}) {
  const sign = seconds < 0 ? '-' : '';
  const s = Math.abs(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  const ms = Math.round((s - Math.floor(s)) * 1000);

  const sep = forFilename ? '-' : ':';
  const pad = (n, w = 2) => String(n).padStart(w, '0');

  let out = h > 0 ? `${h}${sep}${pad(m)}${sep}${pad(sec)}` : `${pad(m)}${sep}${pad(sec)}`;
  if (ms > 0 && !forFilename) out += `.${pad(ms, 3)}`;
  return sign + out;
}

/**
 * Slugify a user label into a safe ASCII filename fragment.
 * ASCII-only on purpose: the zip writer sets the UTF-8 flag correctly, but
 * plain names survive every unzip tool without mojibake.
 */
function slugify(label) {
  return label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')  // strip combining accents left by NFKD
    .replace(/[^\x20-\x7E]/g, '')     // drop remaining non-ASCII
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '');
}

/**
 * Parse a whole pasted block.
 *
 * @param {string} text
 * @param {{duration?: number|null, extension?: string}} opts
 *   duration — verified source length in seconds; enables range validation
 *   extension — output file extension, e.g. "mp3", used to build names
 * @returns {{segments: Array, skipped: Array, hasErrors: boolean}}
 */
function parseBlock(text, { duration = null, extension = 'mp3' } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const segments = [];
  const skipped = [];

  lines.forEach((rawLine, i) => {
    const lineNo = i + 1;
    const line = rawLine.trim();

    if (!line) return;
    if (line.startsWith('#') || line.startsWith('//')) return;
    if (/^WEBVTT/i.test(line)) return;
    if (SRT_CUE_NUMBER.test(line)) return;   // SRT cue index — paste a whole .srt and it just works

    TIME_TOKEN.lastIndex = 0;
    const matches = [...line.matchAll(TIME_TOKEN)];

    if (matches.length === 0) {
      // Subtitle text, a heading, whatever. Report it rather than swallowing it.
      skipped.push({ lineNo, raw: line, reason: 'no timestamps found' });
      return;
    }

    const seg = {
      lineNo,
      raw: line,
      start: null,
      end: null,
      label: '',
      name: null,
      error: null,
      warnings: [],
    };

    if (matches.length === 1) {
      seg.error = 'only one time on this line — a range needs a start and an end';
      segments.push(seg);
      return;
    }

    try {
      const a = parseTimeToken(matches[0][0]);
      const b = parseTimeToken(matches[1][0]);
      seg.start = a.seconds;
      seg.end = b.seconds;
      if (a.warning) seg.warnings.push(a.warning);
      if (b.warning) seg.warnings.push(b.warning);
    } catch (err) {
      seg.error = err.message;
      segments.push(seg);
      return;
    }

    // Anything after the second timestamp is a label for the clip.
    const afterSecond = matches[1].index + matches[1][0].length;
    seg.label = line
      .slice(afterSecond)
      .replace(/^[\s\-–—>:,|]+/, '')   // strip leftover separator punctuation
      .trim();

    validateRange(seg, duration);
    segments.push(seg);
  });

  assignNames(segments, extension);

  return {
    segments,
    skipped,
    hasErrors: segments.some((s) => s.error),
  };
}

/** Apply the range checks that each correspond to a real silent-failure mode. */
function validateRange(seg, duration) {
  if (seg.end <= seg.start) {
    seg.error =
      seg.end === seg.start
        ? 'start and end are the same'
        : 'end is before start';
    return;
  }

  if (duration != null && Number.isFinite(duration)) {
    if (seg.start >= duration) {
      seg.error = `starts at ${formatTime(seg.start)}, past the end of the recording (${formatTime(duration)})`;
      return;
    }
    if (seg.end > duration) {
      // Common and benign — "…to the end" written a little long. Clamp, don't reject.
      seg.warnings.push(`end trimmed to ${formatTime(duration)} (end of recording)`);
      seg.end = duration;
    }
  }

  if (seg.end - seg.start < MIN_USEFUL_DURATION) {
    seg.warnings.push(`very short (${(seg.end - seg.start).toFixed(2)}s) — the cut may overshoot noticeably`);
  }
}

/** Build output filenames. Indexed by position so duplicates can't collide. */
function assignNames(segments, extension) {
  const width = String(segments.length).length < 2 ? 2 : String(segments.length).length;
  segments.forEach((seg, i) => {
    if (seg.error) return;
    const idx = String(i + 1).padStart(width, '0');
    const slug = slugify(seg.label);
    const tail = slug
      ? slug
      : `${formatTime(seg.start, { forFilename: true })}_to_${formatTime(seg.end, { forFilename: true })}`;
    seg.name = `${idx}_${tail}.${extension}`;
  });
}

const api = { parseBlock, parseTimeToken, formatTime, slugify, MIN_USEFUL_DURATION };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
else root.Timestamps = api;

})(typeof self !== 'undefined' ? self : globalThis);
