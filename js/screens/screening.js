// js/screens/screening.js
// Public Screening Room viewer. The host shares a link (#/screening/<token>),
// optionally protected by a password. It plays the exported movie files served
// through the gated /screening/<token>/file/<download_id> route.
import { api } from '../api/index.js';
import { CONFIG } from '../config.js';
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { bytes, hms } from '../ui/format.js';
import { errorState, emptyState, skeletonRows } from '../ui/states.js';
import { setCrumbs, setDocTitle } from '../ui/chrome.js';
import { toast } from '../ui/toast.js';
import { LANGUAGES } from '../domain/constants.js';

const storageKey = token => `voxnova.screening.${token}`;

function safeRead(token) {
  try { return sessionStorage.getItem(storageKey(token)) || ''; } catch (_) { return ''; }
}

function safeWrite(token, value) {
  try {
    if (value) sessionStorage.setItem(storageKey(token), value);
    else sessionStorage.removeItem(storageKey(token));
  } catch (_) { /* storage may be blocked */ }
}

function when(iso) {
  if (!iso) return 'never';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? 'unknown' : date.toLocaleString();
}

export function renderScreening(ctx) {
  const token = ctx.params.token;
  const state = {
    data: null,
    key: ctx.query.key || safeRead(token),
    loading: true,
    error: null,
    fatal: null,
    unlocking: false,
    selectedLang: null,
    playerError: null
  };

  setCrumbs([]);
  setDocTitle('Screening Room');
  const root = h('div', { class: 'page narrow screening-page' });
  ctx.root.append(root);
  let videoEl = null;

  async function load() {
    state.loading = true;
    state.error = null;
    state.fatal = null;
    draw();
    try {
      let data = await api.getScreening(token, state.key);
      if (ctx.signal.aborted) return;
      if (data.locked && state.key) {
        // A stored key can go stale (server restart or expiry); try once without it.
        state.key = '';
        safeWrite(token, '');
        data = await api.getScreening(token, '');
        if (ctx.signal.aborted) return;
      }
      state.data = data;
      if (!data.locked && state.key) safeWrite(token, state.key);
      const movies = (data.files || []).filter(file => file.kind === 'movie');
      if (!movies.some(movie => movie.language === state.selectedLang)) {
        state.selectedLang = movies[0]?.language || null;
      }
      setDocTitle(`${data.title || 'Screening'} · Vox Nova`);
    } catch (err) {
      if (ctx.signal.aborted) return;
      if (err?.status === 403 || err?.code === 'bad_password') {
        state.error = err.message;
      } else if (err?.status === 404 || err?.status === 410) {
        state.fatal = err.message || 'This screening link is not valid.';
      } else {
        state.error = err.message || 'The screening could not be loaded.';
      }
    }
    state.loading = false;
    if (!ctx.signal.aborted) draw();
  }

  function fileUrl(file) {
    if (!file) return '';
    if (file.demo) return file.url;
    return state.key ? `${file.url}?key=${encodeURIComponent(state.key)}` : file.url;
  }

  function draw() {
    if (state.loading && !state.data) {
      root.replaceChildren(h('div', { class: 'card screening-shell' },
        h('div', { class: 'card-body' }, skeletonRows(3))));
      return;
    }
    if (state.fatal) {
      stopPlayback();
      root.replaceChildren(h('div', { class: 'card screening-shell' },
        errorState({ message: state.fatal, onRetry: load }),
        h('div', { class: 'row screening-back' },
          h('a', { class: 'btn ghost', href: '#/' }, icon('arrow', 14), 'Open Vox Nova'))));
      return;
    }
    const data = state.data;
    if (!data) {
      root.replaceChildren(h('div', { class: 'card screening-shell' },
        errorState({ message: state.error || 'The screening could not be loaded.', onRetry: load })));
      return;
    }
    if (data.locked) {
      stopPlayback();
      root.replaceChildren(lockedView(data));
      return;
    }
    stopPlayback();
    root.replaceChildren(viewerView(data));
  }

  function stopPlayback() {
    if (videoEl) {
      try {
        videoEl.pause();
        videoEl.removeAttribute('src');
        videoEl.load();
      } catch (_) { /* ignore */ }
    }
  }

  function lockedView(data) {
    const input = h('input', {
      class: 'input', type: 'password', id: 'screening-password',
      autocomplete: 'current-password', placeholder: 'Screening password',
      'aria-label': 'Screening password'
    });
    const errorBox = h('p', { class: 'error-text', role: 'alert' });
    if (state.error) errorBox.textContent = state.error;
    const button = h('button', { class: 'btn primary', type: 'submit', disabled: state.unlocking },
      icon('lock', 14), state.unlocking ? 'Checking…' : 'Unlock screening');
    const form = h('form', {
      class: 'stack screening-unlock',
      onsubmit: async event => {
        event.preventDefault();
        if (state.unlocking) return;
        const password = input.value;
        if (!password) {
          errorBox.textContent = 'Type the password the host gave you.';
          input.focus();
          return;
        }
        state.unlocking = true;
        state.error = null;
        errorBox.textContent = '';
        button.disabled = true;
        button.replaceChildren(icon('lock', 14), 'Checking…');
        try {
          const result = await api.unlockScreening(token, password);
          if (ctx.signal.aborted) return;
          state.key = result.key;
          safeWrite(token, result.key);
          state.unlocking = false;
          await load();
        } catch (err) {
          if (ctx.signal.aborted) return;
          state.unlocking = false;
          state.error = err?.message || 'That password is not right.';
          errorBox.textContent = state.error;
          toast(state.error, { tone: 'bad' });
          button.disabled = false;
          button.replaceChildren(icon('lock', 14), 'Unlock screening');
          input.select();
        }
      }
    }, input, errorBox, button);

    return h('div', { class: 'card screening-shell' },
      h('div', { class: 'screening-hero' },
        h('span', { class: 'badge tone-violet' },
          h('span', { class: 'dot', 'aria-hidden': 'true' }), 'Screening Room'),
        h('div', { class: 'screening-lock-icon' }, icon('lock', 28)),
        h('h1', { class: 'page-title' }, data.title || 'Private screening'),
        h('p', { class: 'page-sub' }, 'This screening is password protected. Enter the password from your host to watch.')),
      h('div', { class: 'card-body stack' },
        form,
        h('p', { class: 'hint' }, 'Screening links are served from the host\'s computer. No account is needed.')));
  }

  function viewerView(data) {
    const files = data.files || [];
    const movies = files.filter(file => file.kind === 'movie');
    const selected = movies.find(file => file.language === state.selectedLang) || movies[0] || null;
    const demoFiles = files.some(file => file.demo);

    const hero = h('div', { class: 'screening-hero' },
      h('div', { class: 'row wrap' },
        h('span', { class: 'badge tone-violet' },
          h('span', { class: 'dot', 'aria-hidden': 'true' }), 'Screening Room'),
        data.password_protected
          ? h('span', { class: 'badge tone-muted' }, icon('lock', 12), 'Password protected')
          : null),
      h('h1', { class: 'page-title' }, data.title || 'Screening'),
      h('p', { class: 'page-sub' },
        `${LANGUAGES[data.source_language] || data.source_language || 'Film'}`
        + ` → ${(data.target_languages || []).map(code => LANGUAGES[code] || code).join(', ') || '—'}`
        + ` · ${hms(data.duration_seconds || 0)}`),
      h('div', { class: 'screening-meta meta' },
        h('span', { class: 'meta mono' }, `${data.views ?? 0} view${data.views === 1 ? '' : 's'}`),
        h('span', { class: 'meta' }, `Expires ${when(data.expires_at)}`)));

    let player = null;
    if (!files.length) {
      player = data.export_ready
        ? emptyState({
            iconName: 'film', title: 'No movie files in this screening',
            text: 'The host has not shared any movie files yet. Ask them for a new link.'
          })
        : emptyState({
            iconName: 'clock', title: 'The movie is not ready yet',
            text: 'The host is still rendering the export. Refresh this page in a few minutes.'
          });
    } else if (demoFiles) {
      player = h('div', { class: 'screening-demo' },
        h('div', { class: 'banner tone-info', role: 'status' },
          icon('info', 18),
          h('div', { class: 'grow' },
            h('strong', {}, 'Demo mode. '),
            'The exported files are small JSON manifests rather than real video. '
            + 'Start the Flask server to preview a real movie here.')),
        fileList(files));
    } else if (selected) {
      const langButtons = movies.length > 1
        ? h('div', { class: 'segmented', role: 'group', 'aria-label': 'Movie language' },
            movies.map(movie => h('button', {
              type: 'button',
              'aria-pressed': String(movie.language === (selected?.language ?? state.selectedLang)),
              onclick: () => {
                if (movie.language === state.selectedLang) return;
                state.selectedLang = movie.language;
                state.playerError = null;
                draw();
              }
            }, LANGUAGES[movie.language] || movie.language || 'Movie')))
        : null;

      const source = selected ? fileUrl(selected) : '';
      let stage;
      if (state.playerError) {
        stage = h('div', { class: 'banner tone-warn', role: 'status' },
          icon('alert', 18),
          h('div', { class: 'grow' }, state.playerError));
      } else {
        videoEl = h('video', {
          class: 'screening-video',
          controls: true,
          playsinline: true,
          preload: 'metadata',
          'aria-label': selected.label || 'Screening movie',
          onerror: () => {
            if (ctx.signal.aborted) return;
            state.playerError = 'The movie could not be played here. Download the file instead, or ask the host to check the export.';
            draw();
          }
        });
        videoEl.src = source;
        stage = h('div', { class: 'screening-player' }, videoEl);
      }

      player = h('div', { class: 'stack' },
        selected
          ? h('div', { class: 'row space wrap' },
              h('div', { class: 'row' },
                h('span', { class: 'mono' }, selected.filename || ''),
                h('span', { class: 'meta' }, `· ${bytes(selected.size_bytes)}`)),
              langButtons)
          : null,
        stage,
        selected
          ? h('div', { class: 'row wrap' },
              h('a', { class: 'btn primary sm', href: source, download: selected.filename || '' },
                icon('download', 14), 'Download movie'))
          : null);
    } else {
      player = emptyState({
        iconName: 'film', title: 'No movie to play',
        text: 'This link only includes subtitle files. Download them below.'
      });
    }

    const downloads = files.length && !demoFiles ? fileList(files) : null;

    return h('div', { class: 'card screening-shell' },
      hero,
      h('div', { class: 'card-body stack-lg' },
        player,
        downloads,
        h('p', { class: 'hint screening-foot' },
          'Screening Room links play the files rendered by the host. '
          + (CONFIG.USE_MOCK ? 'Demo mode active.' : 'Keep this link private; the host can close it at any time.'))));
  }

  function fileList(files) {
    return h('div', { class: 'result-list screening-files' },
      files.map(file => {
        const source = fileUrl(file);
        return h('div', { class: 'result-row' },
          icon(file.kind === 'movie' ? 'film' : file.kind === 'subtitles' ? 'eye' : 'volume', 20),
          h('div', { class: 'grow' },
            h('strong', {}, file.label || file.filename || 'File'),
            h('div', { class: 'meta mono' },
              `${file.filename || ''}${file.size_bytes ? ` · ${bytes(file.size_bytes)}` : ''}`)),
          h('a', { class: 'btn sm', href: source, download: file.filename || '' },
            icon('download', 14), 'Download'));
      }));
  }

  load();
  return () => { stopPlayback(); };
}
