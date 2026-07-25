// Wiring for Audio Clipper.
//
// Everything runs on-device: the file is read through Blob.slice() and the
// clips are Blobs that reference it, so nothing is uploaded and nothing large
// is ever held in memory.

(function () {
'use strict';

const $ = (id) => document.getElementById(id);

const el = {
  drop: $('drop'), file: $('file'), loading: $('loading'), fileError: $('file-error'),
  stepInfo: $('step-info'), facts: $('facts'), warnings: $('warnings'),
  stepPlayer: $('step-player'), player: $('player'), markIn: $('mark-in'),
  markOut: $('mark-out'), marker: $('marker'),
  stepTimes: $('step-times'), times: $('times'), preview: $('preview'), cut: $('cut'),
  progress: $('progress'), progressLabel: $('progress-label'),
  stepResults: $('step-results'), results: $('results'), zip: $('zip'),
};

const state = {
  source: null,      // parsed header from WavCutter or Mp3Cutter
  cutter: null,      // the module that produced it
  sourceUrl: null,   // object URL backing the <audio> preview
  segments: [],      // currently valid parsed segments
  clips: [],         // { name, blob, url, ... } from the last run
  pendingStart: null,
};

// ---------------------------------------------------------------- helpers

const fmtTime = (s) => Timestamps.formatTime(s);

function fmtBytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function show(section, visible = true) { section.hidden = !visible; }

function setNote(node, message, isError) {
  if (!message) { node.hidden = true; return; }
  node.textContent = message;
  node.className = isError ? 'note error' : 'note';
  node.hidden = false;
}

function releaseClips() {
  state.clips.forEach((c) => URL.revokeObjectURL(c.url));
  state.clips = [];
}

// ---------------------------------------------------------------- loading

function looksLikeWav(file) {
  return /\.wave?$/i.test(file.name) || file.type === 'audio/wav' || file.type === 'audio/x-wav';
}
function looksLikeMp3(file) {
  return /\.mp3$/i.test(file.name) || file.type === 'audio/mpeg' || file.type === 'audio/mp3';
}

async function loadFile(file) {
  setNote(el.fileError, null);
  releaseClips();
  show(el.stepResults, false);
  state.source = null;
  state.pendingStart = null;

  el.loading.hidden = false;
  el.loading.textContent = 'Reading file…';

  try {
    // Sniff the actual bytes rather than trusting the extension — phones hand
    // over inconsistent MIME types, and a mislabelled file is common.
    const magic = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    const isRiff = magic[0] === 0x52 && magic[1] === 0x49 && magic[2] === 0x46 && magic[3] === 0x46;
    const isId3 = magic[0] === 0x49 && magic[1] === 0x44 && magic[2] === 0x33;
    const isMpegSync = magic[0] === 0xff && (magic[1] & 0xe0) === 0xe0;

    if (isRiff || (looksLikeWav(file) && !isId3 && !isMpegSync)) {
      state.cutter = WavCutter;
      state.source = await WavCutter.parseHeader(file);
    } else if (isId3 || isMpegSync || looksLikeMp3(file)) {
      state.cutter = Mp3Cutter;
      el.loading.textContent = 'Scanning MP3 frames… 0%';
      state.source = await Mp3Cutter.parseHeader(file, (fraction) => {
        el.loading.textContent = `Scanning MP3 frames… ${Math.round(fraction * 100)}%`;
      });
    } else {
      throw new Error(
        `This looks like neither a WAV nor an MP3. ` +
        `If it is an M4A or voice memo, convert it to WAV or MP3 first.`
      );
    }

    state.source.fileName = file.name;
    state.source.fileSize = file.size;
    renderSource();
    reparse();
  } catch (err) {
    setNote(el.fileError, err.message, true);
    show(el.stepInfo, false);
    show(el.stepPlayer, false);
    show(el.stepTimes, false);
  } finally {
    el.loading.hidden = true;
  }
}

function renderSource() {
  const s = state.source;

  const facts = [
    ['File', s.fileName],
    ['Length', fmtTime(s.duration)],
    ['Format', s.kind === 'wav'
      ? `WAV · ${s.bitsPerSample}-bit · ${(s.sampleRate / 1000).toFixed(1)} kHz · ${s.channels === 1 ? 'mono' : `${s.channels} ch`}`
      : `MP3 · ${Math.round(s.averageBitrate / 1000)} kbps${s.vbr ? ' VBR' : ''} · ${(s.sampleRate / 1000).toFixed(1)} kHz · ${s.channels === 1 ? 'mono' : 'stereo'}`],
    ['Size', fmtBytes(s.fileSize)],
    ['Cut accuracy', `<span class="badge">${s.accuracy}</span>`],
  ];

  el.facts.innerHTML = facts
    .map(([term, value]) => `<dt>${term}</dt><dd>${value}</dd>`)
    .join('');

  el.warnings.innerHTML = '';
  (s.warnings || []).forEach((text) => {
    const div = document.createElement('div');
    div.className = 'note';
    div.textContent = text;
    el.warnings.appendChild(div);
  });

  show(el.stepInfo);

  // Preview player. Object URL over the File is lazy — the browser range-reads
  // it rather than loading a 600MB recording into memory.
  if (state.sourceUrl) URL.revokeObjectURL(state.sourceUrl);
  state.sourceUrl = URL.createObjectURL(s.file);
  el.player.src = state.sourceUrl;
  show(el.stepPlayer);
  show(el.stepTimes);
}

// ---------------------------------------------------------------- marking

el.markIn.addEventListener('click', () => {
  state.pendingStart = el.player.currentTime;
  el.marker.innerHTML = `Start marked at <b>${fmtTime(state.pendingStart)}</b> — now mark the end.`;
});

el.markOut.addEventListener('click', () => {
  const end = el.player.currentTime;
  if (state.pendingStart === null) {
    el.marker.textContent = 'Mark the start first.';
    return;
  }
  if (end <= state.pendingStart) {
    el.marker.textContent = 'The end needs to come after the start.';
    return;
  }
  const line = `${fmtTime(state.pendingStart)} - ${fmtTime(end)}`;
  el.times.value = el.times.value.replace(/\s*$/, '') + (el.times.value.trim() ? '\n' : '') + line + '\n';
  state.pendingStart = null;
  el.marker.innerHTML = `Added <b>${line}</b>.`;
  reparse();
});

// ---------------------------------------------------------------- parsing

function reparse() {
  const parsed = Timestamps.parseBlock(el.times.value, {
    duration: state.source ? state.source.duration : null,
    extension: state.source ? state.source.extension : 'wav',
  });

  state.segments = parsed.segments.filter((s) => !s.error);
  el.preview.innerHTML = '';

  parsed.segments.forEach((seg) => {
    const li = document.createElement('li');
    const idx = document.createElement('span');
    idx.className = 'idx';
    idx.textContent = seg.lineNo;

    const grow = document.createElement('div');
    grow.className = 'grow';

    if (seg.error) {
      li.className = 'bad';
      grow.innerHTML =
        `<div class="name">Line ${seg.lineNo}: ${escapeHtml(seg.raw)}</div>` +
        `<div class="meta">${escapeHtml(seg.error)}</div>`;
    } else {
      const notes = seg.warnings.length ? ` · ${escapeHtml(seg.warnings.join(' · '))}` : '';
      grow.innerHTML =
        `<div class="name">${escapeHtml(seg.name)}</div>` +
        `<div class="meta">${fmtTime(seg.start)} → ${fmtTime(seg.end)} · ${fmtTime(seg.end - seg.start)} long${notes}</div>`;
    }

    li.append(idx, grow);
    el.preview.appendChild(li);
  });

  const usable = state.segments.length;
  el.cut.disabled = usable === 0 || parsed.hasErrors || !state.source;
  el.cut.textContent = parsed.hasErrors
    ? 'Fix the highlighted lines first'
    : usable === 0
      ? 'Cut clips'
      : `Cut ${usable} clip${usable === 1 ? '' : 's'}`;
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

// ---------------------------------------------------------------- cutting

el.cut.addEventListener('click', async () => {
  if (!state.source || state.segments.length === 0) return;

  releaseClips();
  el.cut.disabled = true;
  el.progress.hidden = false;
  el.progressLabel.hidden = false;
  el.progress.max = state.segments.length;
  el.progress.value = 0;

  const failures = [];

  for (let i = 0; i < state.segments.length; i++) {
    const seg = state.segments[i];
    el.progressLabel.textContent = `Cutting ${i + 1} of ${state.segments.length}…`;
    try {
      const out = await state.cutter.extract(state.source, seg);
      state.clips.push({
        name: seg.name,
        blob: out.blob,
        url: URL.createObjectURL(out.blob),
        bytes: out.bytes,
        duration: out.exactDuration,
        label: seg.label,
      });
    } catch (err) {
      failures.push(`${seg.name}: ${err.message}`);
    }
    el.progress.value = i + 1;
    await new Promise((r) => setTimeout(r, 0));   // keep the UI responsive
  }

  el.progress.hidden = true;
  el.progressLabel.hidden = true;
  el.cut.disabled = false;
  renderResults(failures);
});

function renderResults(failures) {
  el.results.innerHTML = '';

  state.clips.forEach((clip, i) => {
    const li = document.createElement('li');
    li.style.flexWrap = 'wrap';

    const idx = document.createElement('span');
    idx.className = 'idx';
    idx.textContent = i + 1;

    const grow = document.createElement('div');
    grow.className = 'grow';
    grow.innerHTML =
      `<div class="name">${escapeHtml(clip.name)}</div>` +
      `<div class="meta">${fmtTime(clip.duration)} · ${fmtBytes(clip.bytes)}</div>`;

    const link = document.createElement('a');
    link.className = 'btn dl';
    link.href = clip.url;
    link.download = clip.name;
    link.textContent = 'Save';

    const audio = document.createElement('audio');
    audio.className = 'clip-audio';
    audio.controls = true;
    audio.preload = 'none';
    audio.src = clip.url;

    li.append(idx, grow, link, audio);
    el.results.appendChild(li);
  });

  failures.forEach((message) => {
    const li = document.createElement('li');
    li.className = 'bad';
    li.innerHTML = `<div class="grow"><div class="meta">${escapeHtml(message)}</div></div>`;
    el.results.appendChild(li);
  });

  el.zip.hidden = state.clips.length < 2;
  el.zip.disabled = state.clips.length === 0;
  el.zip.textContent = `Download all ${state.clips.length} as .zip`;
  show(el.stepResults, state.clips.length > 0 || failures.length > 0);
  el.stepResults.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

// ---------------------------------------------------------------- zip

el.zip.addEventListener('click', async () => {
  if (state.clips.length === 0) return;

  const original = el.zip.textContent;
  el.zip.disabled = true;

  try {
    const base = (state.source.fileName || 'clips').replace(/\.[^.]+$/, '');
    const zipBlob = await ZipWriter.createZip(
      state.clips.map((c) => ({ name: c.name, blob: c.blob })),
      (fraction) => { el.zip.textContent = `Packing… ${Math.round(fraction * 100)}%`; }
    );

    const url = URL.createObjectURL(zipBlob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${Timestamps.slugify(base) || 'clips'}-clips.zip`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    // Give the download a moment to start before dropping the URL.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    el.zip.textContent = original;
  } catch (err) {
    el.zip.textContent = err.message;
  } finally {
    el.zip.disabled = false;
  }
});

// ---------------------------------------------------------------- input

el.file.addEventListener('change', () => {
  if (el.file.files && el.file.files[0]) loadFile(el.file.files[0]);
});

el.times.addEventListener('input', reparse);

['dragenter', 'dragover'].forEach((type) =>
  el.drop.addEventListener(type, (e) => {
    e.preventDefault();
    el.drop.classList.add('over');
  })
);
['dragleave', 'drop'].forEach((type) =>
  el.drop.addEventListener(type, (e) => {
    e.preventDefault();
    el.drop.classList.remove('over');
  })
);
el.drop.addEventListener('drop', (e) => {
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (file) loadFile(file);
});

// Clips are only valid while the page lives; make that unambiguous.
window.addEventListener('beforeunload', (e) => {
  if (state.clips.length > 0) {
    e.preventDefault();
    e.returnValue = '';
  }
});

})();
