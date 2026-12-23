// js/screens/new-project.js
// New project: pick a movie, set the languages and segment length, then upload.
// The upload is resumable. If the page closes, the same file continues from
// the last finished piece.
import { api } from '../api/index.js';
import { CONFIG } from '../config.js';
import { h, $$ } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { bytes, duration, etaText, hms, percent } from '../ui/format.js';
import { setCrumbs, setDocTitle } from '../ui/chrome.js';
import { toast } from '../ui/toast.js';
import { ResumableUpload } from '../upload.js';
import { LANGUAGES } from '../domain/constants.js';

const PENDING_KEY = 'voxnova.pendingUpload';
const MB = 1024 * 1024;
const MAX_BYTES = 20 * 1024 * MB;
const SEGMENT_OPTIONS = [2, 5, 10];

export function renderNewProject(ctx) {
  setCrumbs([{ label: 'Projects', href: '#/' }, { label: 'New project' }]);
  setDocTitle('New project');

  const state = {
    file: null,
    probe: null,          // { duration, width, height } read from the file, or null
    title: '',
    source: 'bn',
    targets: ['en'],
    minutes: CONFIG.SEGMENT_MINUTES,
    speakers: 0,
    pending: readPending(),
    uploader: null,
    uploading: false
  };

  // ----- Movie file -----
  const fileInput = h('input', {
    type: 'file', accept: 'video/*,.mkv', hidden: true,
    onchange: () => { if (fileInput.files[0]) chooseFile(fileInput.files[0]); }
  });
  const dropzone = h('div', {
    class: 'dropzone', role: 'button', tabindex: '0', 'aria-label': 'Choose or drop a movie file',
    onclick: () => fileInput.click(),
    onkeydown: e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); }
    },
    ondragover: e => { e.preventDefault(); dropzone.classList.add('is-over'); },
    ondragleave: () => dropzone.classList.remove('is-over'),
    ondrop: e => {
      e.preventDefault();
      dropzone.classList.remove('is-over');
      if (e.dataTransfer.files[0]) chooseFile(e.dataTransfer.files[0]);
    }
  },
    icon('upload', 28),
    h('strong', {}, 'Drop the movie here, or click to choose'),
    h('span', { class: 'muted' }, 'MP4, MOV, MKV or WebM · up to 20 GB · uploads resume if the connection drops'));
  const fileArea = h('div', {});

  // ----- Languages -----
  const sourceSelect = h('select', {
    class: 'select', id: 'np-source', 'aria-label': 'Source language',
    onchange: e => {
      state.source = e.target.value;
      state.targets = state.targets.filter(code => code !== state.source);
      drawTargets();
      refresh();
    }
  }, Object.entries(LANGUAGES).map(([code, name]) =>
    h('option', { value: code, selected: code === state.source }, name)));
  const targetBox = h('div', { class: 'row wrap', role: 'group', 'aria-label': 'Target languages' });

  // ----- Segments and speakers -----
  const lengthBox = h('div', { class: 'choice-grid', role: 'radiogroup', 'aria-label': 'Segment length' },
    SEGMENT_OPTIONS.map(minutes => h('label', { class: 'choice' },
      h('input', {
        type: 'radio', name: 'minutes', value: String(minutes), checked: minutes === state.minutes,
        onchange: () => { state.minutes = minutes; refresh(); }
      }),
      h('span', {},
        h('b', {}, `${minutes} minutes`),
        h('span', { class: 'hint' },
          minutes === 5 ? 'Recommended: a good balance for review' :
          minutes === 2 ? 'Finer control, more segments' : 'Fewer, longer segments')))));
  const speakersInput = h('input', {
    class: 'input', type: 'number', min: '0', max: '12', step: '1', value: '0',
    'aria-label': 'Number of speakers',
    oninput: e => { state.speakers = Number(e.target.value); refresh(); }
  });

  // ----- Title -----
  const titleInput = h('input', {
    class: 'input', type: 'text', maxlength: '120', placeholder: 'For example: Shadows of Kolkata',
    'aria-label': 'Project title',
    oninput: e => { state.title = e.target.value; refresh(); }
  });

  // ----- Side summary and upload panel -----
  const summaryBox = h('aside', { class: 'card np-summary' });

  const fill = h('span', { style: { width: '0%' } });
  const bar = h('div', {
    class: 'progress', role: 'progressbar', 'aria-label': 'Upload progress',
    'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0'
  }, fill);
  const stats = h('p', { class: 'meta mono' });
  const stateText = h('strong', {}, 'Starting…');
  const pauseBtn = h('button', { class: 'btn', type: 'button', onclick: togglePause }, 'Pause');
  const stopBtn = h('button', {
    class: 'btn danger', type: 'button', onclick: () => state.uploader?.cancel()
  }, 'Stop for now');
  const uploadBox = h('div', { class: 'card upload-panel', hidden: true },
    h('div', { class: 'upload-head' }, stateText, h('div', { class: 'row' }, pauseBtn, stopBtn)),
    bar,
    stats,
    h('p', { class: 'hint' }, 'If the browser closes, reopen this page and choose the same file. The upload continues from the last finished piece.'));

  const resumeBox = h('div', {});
  const hintText = h('p', { class: 'hint' });
  const submitBtn = h('button', { class: 'btn primary', type: 'button', onclick: submit }, 'Create project and upload');

  ctx.root.append(h('div', { class: 'page narrow' },
    h('div', { class: 'page-head' },
      h('div', {},
        h('h1', { class: 'page-title' }, 'New project'),
        h('p', { class: 'page-sub' }, 'Upload a feature film. It is split into segments that you review one at a time.'))),
    resumeBox,
    uploadBox,
    h('div', { class: 'np-layout' },
      h('div', { class: 'stack' },
        section('1', 'Movie file', fileInput, dropzone, fileArea),
        section('2', 'Languages',
          field('Source language', sourceSelect),
          field('Target languages', targetBox, 'Each target gets its own dubbed movie and audio track.')),
        section('3', 'Segments and speakers',
          field('Segment length', lengthBox),
          field('Number of speakers', speakersInput, '0 means detect automatically.')),
        section('4', 'Title', field('Project title', titleInput))),
      summaryBox),
    h('div', { class: 'np-footer' },
      h('a', { class: 'btn ghost', href: '#/' }, 'Cancel'),
      hintText,
      submitBtn)));

  drawTargets();
  drawFile();
  drawResume();
  refresh();

  // Leaving the page pauses the upload. Progress is kept, so it can resume later.
  return () => state.uploader?.cancel();

  // ----- Behaviour -----

  function refresh() {
    drawSummary();
    drawSubmit();
  }

  function drawTargets() {
    targetBox.replaceChildren(...Object.entries(LANGUAGES)
      .filter(([code]) => code !== state.source)
      .map(([code, name]) => h('label', { class: 'chip-check' },
        h('input', {
          type: 'checkbox',
          checked: state.targets.includes(code),
          onchange: e => {
            state.targets = e.target.checked
              ? [...state.targets, code]
              : state.targets.filter(c => c !== code);
            refresh();
          }
        }),
        name)));
  }

  function drawFile() {
    if (!state.file) {
      fileArea.replaceChildren();
      return;
    }
    const size = state.file.size;
    fileArea.replaceChildren(h('div', { class: 'file-card' },
      icon('film', 22),
      h('div', { class: 'grow' },
        h('strong', {}, state.file.name),
        h('div', { class: 'meta mono' },
          `${bytes(size)} · ${state.probe ? `${hms(state.probe.duration)} · ${state.probe.width}×${state.probe.height}` : 'Length is measured after upload'}`)),
      h('button', {
        class: 'btn ghost sm', type: 'button', 'aria-label': 'Remove file',
        onclick: () => { state.file = null; state.probe = null; drawFile(); refresh(); }
      }, icon('x', 14))));
  }

  function drawSummary() {
    const d = state.probe?.duration;
    const count = d ? Math.ceil(d / (state.minutes * 60)) : null;
    const last = d ? d - (count - 1) * state.minutes * 60 : null;
    const pieces = state.file ? Math.ceil(state.file.size / (CONFIG.CHUNK_MB * MB)) : null;
    summaryBox.replaceChildren(
      h('h2', { class: 'card-title' }, 'Summary'),
      summaryRow('Movie', state.file ? state.file.name : '—'),
      summaryRow('Length', d ? hms(d) : state.file ? 'Measured after upload' : '—'),
      summaryRow('Segments', count ? `${count} × ${state.minutes} min` : '—'),
      summaryRow('Last segment', last ? duration(last) : '—'),
      summaryRow('Dubbed outputs', state.targets.length ? `${state.targets.length} movie + audio` : '—'),
      summaryRow('Upload', state.file ? `${bytes(state.file.size)} in ${pieces} pieces` : '—'));
  }

  function drawSubmit() {
    const missing = missingItems();
    const resuming = Boolean(state.pending && state.file && matchesPending(state.pending, state.file));
    submitBtn.textContent = resuming ? 'Resume upload' : 'Create project and upload';
    submitBtn.disabled = state.uploading || missing.length > 0;
    hintText.textContent = missing.length ? `Still needed: ${missing.join(', ')}.` : 'Ready to upload.';
  }

  function drawResume() {
    resumeBox.replaceChildren();
    if (!state.pending || state.uploading) return;
    resumeBox.append(h('div', { class: 'banner tone-warn' }, icon('alert', 18),
      h('div', { class: 'grow' },
        h('strong', {}, 'An upload was interrupted. '),
        `"${state.pending.fileName}" can continue from where it stopped. Choose the same file to resume.`),
      h('button', {
        class: 'btn sm', type: 'button',
        onclick: () => {
          localStorage.removeItem(PENDING_KEY);
          state.pending = null;
          drawResume();
          refresh();
        }
      }, 'Discard')));
  }

  function missingItems() {
    const out = [];
    if (!state.file) out.push('a movie file');
    if (state.title.trim().length < 3) out.push('a title of 3 or more characters');
    if (!state.targets.length) out.push('at least one target language');
    if (!(state.speakers >= 0 && state.speakers <= 12)) out.push('a speaker count from 0 to 12');
    return out;
  }

  async function chooseFile(file) {
    if (state.uploading) return;
    const isVideo = file.type.startsWith('video/') || /\.(mp4|mov|mkv|webm|avi|m4v)$/i.test(file.name);
    if (!isVideo) {
      toast('That file is not a video. Choose MP4, MOV, MKV or WebM.', { tone: 'bad' });
      return;
    }
    if (file.size > MAX_BYTES) {
      toast('Files over 20 GB are not supported.', { tone: 'bad' });
      return;
    }

    state.file = file;
    state.probe = null;
    if (!state.title.trim()) {
      state.title = cleanTitle(file.name);
      titleInput.value = state.title;
    }
    applyPendingIfMatches();
    drawFile();
    refresh();

    state.probe = await probeVideo(file);
    drawFile();
    refresh();
  }

  // Reads the length and size from the browser. Some formats (like MKV) cannot be read.
  function probeVideo(file) {
    return new Promise(resolve => {
      const video = document.createElement('video');
      const url = URL.createObjectURL(file);
      let done = false;
      const finish = result => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        // Let go of the file before revoking its URL, otherwise the browser logs a load error
        video.onloadedmetadata = null;
        video.onerror = null;
        video.removeAttribute('src');
        try { video.load(); } catch (_) { /* nothing to unload */ }
        URL.revokeObjectURL(url);
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), 8000);
      video.preload = 'metadata';
      video.onloadedmetadata = () => finish(Number.isFinite(video.duration)
        ? { duration: video.duration, width: video.videoWidth, height: video.videoHeight }
        : null);
      video.onerror = () => finish(null);
      video.src = url;
    });
  }

  // If the chosen file is the interrupted one, restore its settings and resume
  function applyPendingIfMatches() {
    const p = state.pending;
    if (!p || !matchesPending(p, state.file)) return;
    state.title = p.title;
    state.source = p.source;
    state.targets = p.targets;
    state.minutes = p.minutes;
    state.speakers = p.speakers;
    titleInput.value = p.title;
    sourceSelect.value = p.source;
    speakersInput.value = String(p.speakers);
    $$('input[name="minutes"]', lengthBox).forEach(radio => { radio.checked = Number(radio.value) === p.minutes; });
    drawTargets();
    toast('This file matches the interrupted upload. It will resume.', { tone: 'ok' });
  }

  async function submit() {
    if (missingItems().length || state.uploading) return;
    state.uploading = true;
    uploadBox.hidden = false;
    drawResume();
    refresh();

    try {
      let record = state.pending && matchesPending(state.pending, state.file) ? state.pending : null;
      if (!record) {
        const created = await api.createProject({
          title: state.title.trim(),
          source_language: state.source,
          target_languages: state.targets,
          segment_minutes: state.minutes,
          speaker_count: state.speakers,
          file: {
            name: state.file.name,
            size: state.file.size,
            type: state.file.type,
            duration_seconds: state.probe?.duration ?? null,
            width: state.probe?.width ?? null,
            height: state.probe?.height ?? null
          }
        });
        record = {
          projectId: created.project.id,
          uploadId: created.upload.upload_id,
          fileName: state.file.name,
          fileSize: state.file.size,
          title: state.title.trim(),
          source: state.source,
          targets: state.targets,
          minutes: state.minutes,
          speakers: state.speakers
        };
        localStorage.setItem(PENDING_KEY, JSON.stringify(record));
        state.pending = record;
      }

      state.uploader = new ResumableUpload({
        api,
        projectId: record.projectId,
        uploadId: record.uploadId,
        file: state.file,
        onProgress: renderProgress
      });
      await state.uploader.start();
      if (ctx.signal.aborted) return;

      localStorage.removeItem(PENDING_KEY);
      state.pending = null;
      toast('Upload complete. The movie is being split into segments.', { tone: 'ok' });
      ctx.go(`/projects/${record.projectId}`);
    } catch (err) {
      if (ctx.signal.aborted) return;
      if (err.name === 'AbortError') {
        toast('Upload stopped. Press "Resume upload" to continue.', { tone: 'warn' });
      } else {
        toast(err.message, { tone: 'bad' });
      }
    } finally {
      if (!ctx.signal.aborted) {
        state.uploading = false;
        state.pending = readPending();
        drawResume();
        refresh();
      }
    }
  }

  function renderProgress(p) {
    const labels = {
      uploading: 'Uploading',
      paused: 'Paused',
      retrying: `Connection problem. Retrying (attempt ${p.attempt ?? 1})`,
      done: 'Upload complete',
      cancelled: 'Stopped'
    };
    fill.style.width = percent(p.fraction);
    bar.setAttribute('aria-valuenow', String(Math.round(p.fraction * 100)));
    stateText.textContent = labels[p.state] || 'Uploading';
    stats.textContent = `${bytes(p.sent)} of ${bytes(p.total)} · ${bytes(p.speed)}/s · `
      + `${p.eta ? `${etaText(p.eta)} left` : 'calculating'} · piece ${p.doneChunks} of ${p.totalChunks}`;
    pauseBtn.textContent = p.state === 'paused' ? 'Resume' : 'Pause';
  }

  function togglePause() {
    const up = state.uploader;
    if (!up) return;
    if (up.paused) up.resume();
    else up.pause();
  }
}

// ----- Small helpers (outside the screen) -----

function section(number, title, ...children) {
  return h('section', { class: 'card form-section' },
    h('h2', { class: 'section-title' }, h('span', { class: 'step-no' }, number), title),
    ...children);
}

function field(label, control, hint) {
  return h('div', { class: 'field' },
    h('span', { class: 'field-label' }, label),
    control,
    hint ? h('span', { class: 'hint' }, hint) : null);
}

function summaryRow(label, value) {
  return h('div', { class: 'sum-row' },
    h('span', { class: 'muted' }, label),
    h('span', { class: 'mono sum-value' }, value));
}

function cleanTitle(fileName) {
  return fileName.replace(/\.[^.]+$/, '').replace(/[._]+/g, ' ').trim();
}

function matchesPending(p, file) {
  return Boolean(p && file && p.fileName === file.name && p.fileSize === file.size);
}

function readPending() {
  try {
    return JSON.parse(localStorage.getItem(PENDING_KEY) || 'null');
  } catch (_) {
    return null;
  }
}
