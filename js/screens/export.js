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
import { openDialog } from '../ui/dialog.js';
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
    providers: null,
    aiCoverage: null,
    screenings: null,
    screeningsLoading: false,
    screeningsError: null,
    lanIp: null,
    port: 8080,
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
      const [data, providers] = await Promise.all([
        api.getProjectSegments(id),
        api.getAiProviders().catch(() => null)
      ]);
      if (ctx.signal.aborted) return;
      state.project = data.project;
      state.providers = providers;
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
        if (live.ai) state.aiCoverage = live.ai;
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
      items.push(aiBanner());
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

  function aiBanner() {
    const enabled = Boolean(state.providers?.ai_enabled ?? state.aiCoverage?.enabled);
    if (!enabled) {
      const off = state.providers?.ai_enabled === false || state.aiCoverage?.enabled === false;
      return h('div', { class: 'banner tone-info', role: 'status' },
        icon('help', 18),
        h('div', { class: 'grow' },
          h('strong', {}, off ? 'Simulated AI stage. ' : 'Checking the AI providers… '),
          'The movie, audio and subtitles are real files. '
          + (off
            ? 'Voices and translations are simulated placeholders, so exports carry the original audio bed.'
            : 'Dubbed audio is used when the server has a finished neural dub for that language.')));
    }
    const entries = Object.entries(state.aiCoverage?.languages || {});
    const total = state.aiCoverage?.segments ?? 0;
    const name = code => LANGUAGES[code] || code;
    const ready = entries.filter(([, info]) => info.segments > 0 && info.dubbed >= info.segments).map(([code]) => code);
    const partial = entries.filter(([, info]) => info.dubbed > 0 && info.dubbed < info.segments);
    const allReady = entries.length > 0 && ready.length === entries.length;
    const parts = [];
    if (allReady) {
      parts.push(`Every segment has a finished neural dub for ${ready.map(name).join(', ')}. `
        + 'Exports use the AI dub audio for those languages.');
    } else if (ready.length) {
      parts.push(`Ready for ${ready.map(name).join(', ')}: exports use the AI dub audio there. `
        + 'Other languages keep the original audio bed until every segment of that language finishes its dub.');
    } else {
      parts.push('Exports use a language\'s AI dub only when every segment has finished its dub. '
        + 'Until then, exports keep the original audio bed with your subtitles.');
    }
    if (partial.length) {
      parts.push('In progress: ' + partial.map(([code, info]) => `${name(code)} ${info.dubbed}/${info.segments}`).join(', ') + '.');
    }
    const failed = entries.filter(([, info]) => info.failed > 0);
    if (failed.length) {
      parts.push('Some voices could not be generated: ' + failed.map(([code, info]) => name(code)).join(', ')
        + '. Those lines keep the original audio or simulated voices.');
    }
    return h('div', { class: `banner tone-${allReady ? 'ok' : 'info'}`, role: 'status' },
      icon(allReady ? 'activity' : 'info', 18),
      h('div', { class: 'grow' },
        h('strong', {}, allReady ? 'Real AI dubbing is ready. ' : `Real AI dubbing is on (${ready.length} of ${entries.length || '—'} languages finished). `),
        parts.join(' ')),
      total ? h('span', { class: 'meta mono' }, `${total} segments`) : null);
  }

  function drawResults() {
    const downloads = state.exp?.status === 'ready' ? state.exp.downloads || [] : [];
    const history = Array.isArray(state.exp?.history) ? state.exp.history : [];
    const ready = state.exp?.status === 'ready';
    const nodes = [];

    if (downloads.length) {
      nodes.push(h('div', { class: 'card' },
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

    if (ready) {
      maybeLoadScreenings();
      nodes.push(shareCard());
    }

    if (history.length) nodes.push(historyCard(history));

    if (!nodes.length) {
      resultsBox.replaceChildren();
      return;
    }
    resultsBox.replaceChildren(h('div', { class: 'stack-lg results-stack' }, ...nodes));
  }

  // ----- Screening Room share links -----

  function maybeLoadScreenings(force = false) {
    if (state.exp?.status !== 'ready') return;
    if (state.screeningsLoading) return;
    if (state.screenings !== null && !force) return;
    state.screeningsLoading = true;
    state.screeningsError = null;
    api.listScreenings(id).then(result => {
      if (ctx.signal.aborted) return;
      state.screenings = result.screenings || [];
      state.lanIp = result.lan_ip || null;
      state.port = result.port || 8080;
    }).catch(err => {
      if (ctx.signal.aborted) return;
      state.screenings = [];
      state.screeningsError = err.message || 'Could not load the screening links.';
    }).finally(() => {
      state.screeningsLoading = false;
      if (!ctx.signal.aborted) drawResults();
    });
  }

  async function copyText(text, okMessage) {
    if (!text) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        toast(okMessage, { tone: 'ok' });
        return;
      }
    } catch (_) { /* fall back below */ }
    try {
      const area = h('textarea', { class: 'sr-only', readonly: true, 'aria-hidden': 'true' });
      area.value = text;
      document.body.append(area);
      area.select();
      const ok = document.execCommand('copy');
      area.remove();
      if (!ok) throw new Error('copy failed');
      toast(okMessage, { tone: 'ok' });
    } catch (_) {
      toast('Could not copy automatically. Select the link and copy it.', { tone: 'warn' });
    }
  }

  function shareCard() {
    const rows = state.screenings || [];
    let content;
    if (state.screeningsLoading && state.screenings === null) {
      content = h('div', { class: 'row' }, spinner('Loading share links'), h('span', { class: 'meta' }, 'Checking existing links…'));
    } else if (state.screeningsError) {
      content = h('div', { class: 'banner tone-warn', role: 'status' },
        icon('alert', 18),
        h('div', { class: 'grow' }, state.screeningsError),
        h('button', { class: 'btn sm', type: 'button', onclick: () => { state.screenings = null; drawResults(); } }, 'Retry'));
    } else if (!rows.length) {
      content = h('p', { class: 'hint' },
        'No share links yet. Create one to play the exported movie on a phone or another laptop on the same Wi-Fi.');
    } else {
      content = h('div', { class: 'share-list' }, rows.map(screeningRow));
    }

    return h('div', { class: 'card share-card' },
      h('div', { class: 'card-head' },
        h('h2', {}, 'Screening Room'),
        h('button', {
          class: 'btn sm primary', type: 'button',
          disabled: state.screeningsLoading,
          onclick: openCreateScreening
        }, icon('share', 14), 'Create share link')),
      h('div', { class: 'card-body stack' },
        h('p', { class: 'hint' },
          'Share the finished movie with reviewers on the same Wi-Fi. '
          + 'Links play the exported files only and you can close them at any time.'),
        content));
  }

  function screeningRow(s) {
    const local = s.local_url || s.url || '';
    const lan = s.lan_url || '';
    const closed = Boolean(s.revoked || s.expired);
    const status = s.revoked
      ? h('span', { class: 'badge tone-muted' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), 'Closed')
      : s.expired
        ? h('span', { class: 'badge tone-warn' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), 'Expired')
        : h('span', { class: 'badge tone-ok' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), 'Active');

    return h('div', { class: `share-row${closed ? ' is-closed' : ''}` },
      h('div', { class: 'row wrap share-row-top' },
        status,
        s.password_protected
          ? h('span', { class: 'badge tone-muted' }, icon('lock', 12), 'Password')
          : null,
        h('span', { class: 'meta mono' }, `${s.views ?? 0} view${s.views === 1 ? '' : 's'}`),
        h('span', { class: 'meta' }, s.expires_at ? `Expires ${formatWhen(s.expires_at)}` : 'No expiry'),
        h('span', { class: 'grow' }),
        h('button', {
          class: 'btn sm', type: 'button', disabled: closed,
          title: closed ? 'This link is closed' : 'Show QR code for phones',
          onclick: () => openQr(s)
        }, icon('qr', 14), 'QR'),
        h('button', {
          class: 'btn sm danger', type: 'button', disabled: closed,
          onclick: () => confirmRevoke(s)
        }, 'Close link')),
      h('div', { class: 'share-links' },
        shareLink('This computer', local, s),
        lan ? shareLink('Same Wi-Fi', lan, s) : null,
        !lan
          ? h('p', { class: 'hint' },
              'The server could not find a LAN address. Phones on the same Wi-Fi need the server to run on 0.0.0.0.')
          : null));
  }

  function shareLink(label, url, s) {
    return h('div', { class: 'share-link' },
      h('span', { class: 'share-link-label meta' }, label),
      h('code', { class: 'share-url mono', title: url }, url),
      h('button', {
        class: 'btn sm icon', type: 'button', title: `Copy ${label} link`,
        'aria-label': `Copy ${label} link`,
        onclick: () => copyText(url, `${label} screening link copied.`)
      }, icon('copy', 14)));
  }

  function openQr(s) {
    const target = !CONFIG.USE_MOCK && s.lan_url ? 'lan' : 'local';
    const url = target === 'lan' ? s.lan_url : (s.local_url || s.url);
    let media;
    if (CONFIG.USE_MOCK) {
      media = h('div', { class: 'qr-placeholder' },
        icon('qr', 42),
        h('p', { class: 'hint' }, 'QR images are drawn by the Flask server. Demo mode shows the links only.'));
    } else {
      media = h('img', {
        class: 'qr-img',
        src: `/screening/${encodeURIComponent(s.token)}/qr.svg?target=${target}`,
        alt: `QR code for ${url}`,
        width: 260, height: 260
      });
    }
    openDialog({
      title: 'Scan to open on a phone',
      body: h('div', { class: 'stack qr-dialog' },
        h('div', { class: 'qr-frame' }, media),
        h('p', { class: 'meta mono share-url' }, url),
        h('p', { class: 'hint' },
          target === 'lan'
            ? `Phones on the same Wi-Fi scan this to open ${url}. The computer's firewall must allow port ${state.port}.`
            : 'This QR opens the local link. Start the server on 0.0.0.0 to share over Wi-Fi.')),
      actions: [{ label: 'Close', value: 'close' }]
    });
  }

  async function openCreateScreening() {
    const password = h('input', {
      class: 'input', id: 'screening-new-password', type: 'password',
      autocomplete: 'new-password', maxlength: 72,
      placeholder: 'Leave empty for no password'
    });
    const expiry = h('select', { class: 'select', id: 'screening-new-expiry' },
      [24, 72, 168, 720, 0].map(hours => h('option', { value: hours, selected: hours === 24 },
        hours === 0 ? 'Never expires' : hours === 24 ? '24 hours' : hours === 72 ? '3 days' : hours === 168 ? '7 days' : '30 days')));
    const { action, values } = await openDialog({
      title: 'Create a screening link',
      body: h('div', { class: 'stack-lg' },
        h('p', { class: 'hint' },
          'Reviewers open the link in a browser. Movies play from this computer while it is on; no account is needed.'),
        h('div', { class: 'field' },
          h('label', { class: 'field-label', for: 'screening-new-password' }, 'Password (optional)'),
          password,
          h('span', { class: 'hint' }, 'A password adds a lock screen before the movie plays.')),
        h('div', { class: 'field' },
          h('label', { class: 'field-label', for: 'screening-new-expiry' }, 'Link expires after'),
          expiry,
          state.lanIp
            ? h('span', { class: 'hint' }, `Phones on this Wi-Fi use http://${state.lanIp}:${state.port}.`)
            : null)),
      actions: [
        { label: 'Cancel', value: 'cancel' },
        { label: 'Create link', value: 'create', primary: true }
      ],
      collect: dialog => ({
        password: dialog.querySelector('#screening-new-password')?.value || '',
        expires_hours: Number(dialog.querySelector('#screening-new-expiry')?.value ?? 24)
      })
    });
    if (action !== 'create' || !values || ctx.signal.aborted) return;
    try {
      const result = await api.createScreening(id, values);
      if (ctx.signal.aborted) return;
      const s = result.screening;
      const link = s.lan_url || s.local_url || s.url;
      state.screenings = [s, ...(state.screenings || [])];
      state.screeningsError = null;
      drawResults();
      toast('Screening link created.', {
        tone: 'ok',
        action: { label: 'Copy link', onClick: () => copyText(link, 'Screening link copied.') }
      });
    } catch (err) {
      if (!ctx.signal.aborted) toast(err.message || 'The screening link could not be created.', { tone: 'bad' });
    }
  }

  async function confirmRevoke(s) {
    const { action } = await openDialog({
      title: 'Close this screening link?',
      body: h('div', { class: 'stack' },
        h('p', {}, 'Anyone with the link will see a "closed" message instead of the movie. This cannot be undone.'),
        h('p', { class: 'meta mono share-url' }, s.lan_url || s.local_url || s.url)),
      actions: [
        { label: 'Keep it open', value: 'cancel' },
        { label: 'Close link', value: 'revoke', danger: true }
      ]
    });
    if (action !== 'revoke' || ctx.signal.aborted) return;
    try {
      const result = await api.revokeScreening(s.id);
      if (ctx.signal.aborted) return;
      state.screenings = (state.screenings || []).map(row => (
        row.id === s.id ? { ...row, ...result.screening } : row
      ));
      drawResults();
      toast('Screening link closed.', { tone: 'ok' });
    } catch (err) {
      if (!ctx.signal.aborted) toast(err.message || 'The link could not be closed.', { tone: 'bad' });
    }
  }

  function historyCard(history) {
    return h('div', { class: 'card export-history' },
      h('div', { class: 'card-head' },
        h('h2', {}, 'Export history'),
        h('span', { class: 'meta' }, `Last ${history.length} render${history.length === 1 ? '' : 's'} kept`)),
      h('div', { class: 'result-list' }, history.map(item => historyRow(item))));
  }

  function historyRow(item) {
    const failed = item.status === 'error';
    const opts = item.options || {};
    const audio = item.audio || {};
    const langs = (item.languages || []).map(code => LANGUAGES[code] || code).join(', ');
    const detail = failed
      ? (item.error || 'The export did not finish.')
      : [
          formatWhen(item.finished_at),
          langs || 'No languages',
          `${item.files ?? 0} file${item.files === 1 ? '' : 's'}`,
          bytes(item.size_bytes || 0),
          item.elapsed_ms != null ? `${(item.elapsed_ms / 1000).toFixed(1)} s` : null
        ].filter(Boolean).join(' · ');
    return h('div', { class: 'result-row' },
      icon(failed ? 'alert' : 'clock', 20),
      h('div', { class: 'grow' },
        h('strong', {},
          failed
            ? `Failed export · ${String(opts.format || 'mp4').toUpperCase()}`
            : `${String(opts.format || 'mp4').toUpperCase()} · ${opts.resolution || 'source'} · subtitles ${opts.subtitles || 'off'}`),
        h('div', { class: 'meta' }, detail)),
      !failed && Object.keys(audio).length
        ? h('div', { class: 'row wrap history-audio' },
            Object.entries(audio).map(([code, source]) => h('span', {
              class: `badge tone-${source === 'dubbed' ? 'violet' : 'muted'}`
            }, `${LANGUAGES[code] || code}: ${source === 'dubbed' ? 'AI dub' : 'original audio'}`)))
        : null);
  }

  async function startExport() {
    state.busy = true;
    drawSummary();
    try {
      await api.startExport(id, { ...state.options });
      state.screenings = null;
      state.screeningsError = null;
      state.screeningsLoading = false;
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

function formatWhen(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
}

function row(label, value) {
  return h('div', { class: 'sum-row' },
    h('span', { class: 'muted' }, label),
    h('span', { class: 'mono sum-value' }, value));
}
