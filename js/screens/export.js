// js/screens/export.js
// Export: choose the format, resolution, subtitles and languages, then render the files.
// The export is locked until every segment is approved.
import { api } from '../api/index.js';
import { CONFIG } from '../config.js';
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { bytes, hms, percent } from '../ui/format.js';
import { errorState, spinner } from '../ui/states.js';
import { setCrumbs, setDocTitle } from '../ui/chrome.js';
import { toast } from '../ui/toast.js';
import { LANGUAGES } from '../domain/constants.js';

const FORMATS = [
  { value: 'mp4', label: 'MP4 (H.264)', note: 'Plays almost everywhere. Best for review copies.' },
  { value: 'mov', label: 'MOV (H.264)', note: 'QuickTime container. Same picture as MP4.' },
  { value: 'mkv', label: 'MKV (H.264)', note: 'Matroska container. Same picture, less overhead.' }
];
const RESOLUTIONS = ['1080p', '720p', '480p', 'Source'];
const BITRATE = { '1080p': 8e6, '720p': 5e6, '480p': 2.5e6, Source: 16e6 };   // bits per second, for size estimates
const SUBTITLES = [['off', 'Off'], ['burned', 'Burned in'], ['srt', 'Sidecar SRT']];
const AUDIO = [['aac', 'AAC 256 kbps'], ['wav', 'WAV 48 kHz, 24-bit']];

export function renderExport(ctx) {
  const id = ctx.params.id;
  const state = {
    project: null,
    total: 0,
    approved: 0,
    exp: null,
    error: null,
    busy: false,
    options: {
      format: 'mp4', resolution: '1080p', subtitles: 'off',
      languages: [], audio_format: 'aac', include_stems: false
    }
  };
  let formBuilt = false;

  const notice = h('div', { class: 'stack' });
  const head = h('div', { class: 'page-head' });
  const formBox = h('div', { class: 'card' });
  const summaryBox = h('div', { class: 'card export-summary' });
  const resultsBox = h('div', {});

  ctx.root.append(h('div', { class: 'page' },
    notice,
    head,
    h('div', { class: 'export-layout' }, formBox, summaryBox),
    resultsBox));

  const allApproved = () => state.total > 0 && state.approved === state.total;
  const running = () => state.exp?.status === 'rendering';

  async function load() {
    try {
      const data = await api.getProjectSegments(id);
      if (ctx.signal.aborted) return;
      state.project = data.project;
      state.total = data.project.segments_total;
      state.approved = data.project.segments_approved;
      if (!state.options.languages.length) state.options.languages = [...data.project.target_languages];
      setCrumbs([{ label: 'Projects', href: '#/' }, { label: data.project.title, href: `#/projects/${id}` }, { label: 'Export' }]);
      setDocTitle(`Export · ${data.project.title}`);
      state.error = null;
    } catch (err) {
      if (ctx.signal.aborted) return;
      state.error = err.message;
    }
    await refresh();
  }

  async function refresh() {
    if (state.project) {
      try {
        const live = await api.getStatus(id);
        if (ctx.signal.aborted) return;
        state.exp = live.export;
        state.approved = live.counts.approved;
        state.total = Object.values(live.counts).reduce((sum, n) => sum + n, 0);
        state.error = null;
      } catch (err) {
        if (!ctx.signal.aborted) state.error = err.message;
      }
    }
    if (!ctx.signal.aborted) draw();
  }

  function draw() {
    notice.replaceChildren(...noticeItems());
    if (!state.project) return;

    if (!formBuilt) {
      buildForm();
      formBuilt = true;
    }
    const title = state.project.title;
    head.replaceChildren(
      h('div', {},
        h('h1', { class: 'page-title' }, 'Export'),
        h('p', { class: 'page-sub' }, `${title} · the final movie and audio tracks`)),
      h('div', { class: 'page-actions' },
        h('a', { class: 'btn ghost', href: `#/projects/${id}` }, icon('arrow', 14), 'Back to overview')));

    drawSummary();
    drawResults();
  }

  function noticeItems() {
    const items = [];
    if (state.error) items.push(errorState({ message: state.error, onRetry: load }));
    if (state.project && state.exp?.status === 'error') {
      items.push(h('div', { class: 'banner tone-bad', role: 'status' },
        icon('alert', 18),
        h('div', { class: 'grow' },
          h('strong', {}, 'The export did not finish. '),
          state.exp.error || 'Check the server window for the full message.'),
        h('button', { class: 'btn sm', type: 'button', onclick: startExport }, 'Try again')));
    }
    if (state.project && state.exp?.status !== 'error') {
      items.push(h('div', { class: 'banner tone-info', role: 'status' },
        icon('help', 18),
        h('div', { class: 'grow' },
          h('strong', {}, 'Stage 1: original audio. '),
          'The movie, audio and subtitles are real files, but the voices are not dubbed yet. '
          + 'Dubbed voices and lip-sync arrive when the AI stage is connected.')));
    }
    if (state.project && !allApproved() && !running()) {
      const left = state.total - state.approved;
      items.push(h('div', { class: 'banner tone-warn', role: 'status' },
        icon('lock', 18),
        h('div', { class: 'grow' }, `Export is locked. ${left} of ${state.total} segments still need approval.`),
        h('a', { class: 'btn sm', href: `#/projects/${id}` }, 'Go to overview')));
    }
    return items;
  }

  // The form is built once. Changing a value only refreshes the summary, so focus stays put.
  function buildForm() {
    const o = state.options;
    const onChange = () => drawSummary();

    formBox.replaceChildren(
      h('div', { class: 'card-head' }, h('h2', {}, 'Output')),
      h('div', { class: 'card-body stack-lg' },
        group('Format',
          h('div', { class: 'option-grid', role: 'radiogroup', 'aria-label': 'Format' },
            FORMATS.map(f => h('label', { class: 'choice' },
              h('input', {
                type: 'radio', name: 'format', value: f.value, checked: o.format === f.value,
                onchange: () => { o.format = f.value; onChange(); }
              }),
              h('span', {}, h('b', {}, f.label), h('span', { class: 'hint' }, f.note)))))),
        h('div', { class: 'form-2col' },
          group('Resolution',
            h('select', {
              class: 'select', 'aria-label': 'Resolution',
              onchange: e => { o.resolution = e.target.value; onChange(); }
            }, RESOLUTIONS.map(r => h('option', { value: r, selected: r === o.resolution }, r === 'Source' ? 'Source resolution' : r)))),
          group('Audio format',
            h('select', {
              class: 'select', 'aria-label': 'Audio format',
              onchange: e => { o.audio_format = e.target.value; onChange(); }
            }, AUDIO.map(([v, t]) => h('option', { value: v, selected: v === o.audio_format }, t))))),
        group('Subtitles',
          h('div', { class: 'segmented', role: 'group', 'aria-label': 'Subtitles' },
            SUBTITLES.map(([value, text]) => h('button', {
              type: 'button',
              'aria-pressed': String(o.subtitles === value),
              onclick: () => {
                o.subtitles = value;
                formBox.querySelectorAll('.segmented button').forEach(b => b.setAttribute('aria-pressed', String(b.textContent === text)));
                onChange();
              }
            }, text)))),
        group('Languages to render',
          h('div', { class: 'row wrap' },
            state.project.target_languages.map(code => h('label', { class: 'chip-check' },
              h('input', {
                type: 'checkbox', checked: o.languages.includes(code),
                onchange: e => {
                  o.languages = e.target.checked ? [...o.languages, code] : o.languages.filter(c => c !== code);
                  onChange();
                }
              }),
              LANGUAGES[code])))),
        h('label', { class: 'check' },
          h('input', {
            type: 'checkbox', checked: o.include_stems,
            onchange: e => { o.include_stems = e.target.checked; }
          }),
          'Also export the music and effects stem, for re-dubbing later')));
  }

  function drawSummary() {
    const o = state.options;
    const seconds = state.project.duration_seconds;
    const count = o.languages.length;
    const movieBytes = (seconds * BITRATE[o.resolution]) / 8 * count;
    const audioRate = o.audio_format === 'wav' ? 48000 * 24 * 2 : 256000;
    const audioBytes = (seconds * audioRate) / 8 * count;
    const locked = !allApproved();

    summaryBox.replaceChildren(
      h('h2', { class: 'card-title' }, 'Export summary'),
      row('Movie length', hms(seconds)),
      row('Segments approved', `${state.approved} of ${state.total}`),
      row('Files', `${count} movie${count === 1 ? '' : 's'} + ${count} audio track${count === 1 ? '' : 's'}`),
      row('Estimated size', count ? `≈ ${bytes(movieBytes + audioBytes)}` : '—'),
      // replaceChildren() would print a null child as the text "null", so only add the block when it is needed
      ...(running() ? [h('div', { class: 'export-progress' },
        h('div', { class: 'row' }, spinner('Rendering'), h('strong', {}, 'Rendering the final movie')),
        h('div', { class: 'progress' }, h('span', { style: { width: percent(state.exp.progress) } })),
        h('p', { class: 'meta mono' }, `${percent(state.exp.progress)} · merging ${state.approved} approved segments`))] : []),
      h('div', { class: 'row space' },
        h('span', { class: 'hint' }, locked ? 'Unlocks when every segment is approved.' : 'Every segment is approved.'),
        h('button', {
          class: 'btn primary', type: 'button',
          disabled: locked || running() || state.busy || count === 0,
          onclick: startExport
        }, 'Start export')));
  }

  function drawResults() {
    const downloads = state.exp?.status === 'ready' ? state.exp.downloads || [] : [];
    if (!downloads.length) {
      resultsBox.replaceChildren();
      return;
    }
    resultsBox.replaceChildren(h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h2', {}, 'Ready to download'),
        h('span', { class: 'meta' }, 'Rendered by your server and saved on this computer.')),
      h('div', { class: 'result-list' }, downloads.map(d => h('div', { class: 'result-row' },
        icon(d.kind === 'movie' ? 'film' : d.kind === 'subtitles' ? 'eye' : 'volume', 20),
        h('div', { class: 'grow' },
          h('strong', {}, d.label),
          h('div', { class: 'meta mono' }, `${d.filename} · ${bytes(d.size_bytes)}`)),
        h('a', { class: 'btn primary sm', href: d.url, download: d.filename },
          icon('download', 14), 'Download'))))));
  }

  async function startExport() {
    state.busy = true;
    drawSummary();
    try {
      await api.startExport(id, { ...state.options });
      toast('Export started. It keeps running if you leave this page.', { tone: 'ok' });
      await refresh();
    } catch (err) {
      toast(err.message, { tone: 'bad' });
    } finally {
      state.busy = false;
      if (!ctx.signal.aborted) drawSummary();
    }
  }

  load();
  const timer = setInterval(refresh, CONFIG.POLL_MS);
  return () => clearInterval(timer);
}

function group(label, control) {
  return h('div', { class: 'field' }, h('span', { class: 'field-label' }, label), control);
}

function row(label, value) {
  return h('div', { class: 'sum-row' },
    h('span', { class: 'muted' }, label),
    h('span', { class: 'mono sum-value' }, value));
}
