// js/screens/live.js
// Live Dubbing Mode: speak into the microphone, hear/see the translation almost live.
// The browser sends short audio chunks over a WebSocket (/ws/live); the Flask server
// runs faster-whisper -> translation -> optional edge-tts and sends back subtitle
// events plus optional MP3 voice audio.
import { api } from '../api/index.js';
import { CONFIG } from '../config.js';
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { errorState } from '../ui/states.js';
import { setDocTitle } from '../ui/chrome.js';
import { toast } from '../ui/toast.js';
import { LANGUAGES } from '../domain/constants.js';

const CHUNK_MS = 2200;
const MAX_ENTRIES = 40;
const DEMO_LINES = [
  { src: 'en', text: 'Welcome to Vox Nova Live Dubbing.', translated: 'Bienvenidos a Vox Nova Live Dubbing.' },
  { src: 'en', text: 'This demo line stands in for your microphone.', translated: 'Esta línea de demostración representa tu micrófono.' },
  { src: 'hi', text: 'नमस्ते, आप कैसे हैं?', translated: 'Hello, how are you?' },
  { src: 'es', text: 'La película empieza en cinco minutos.', translated: 'The film starts in five minutes.' }
];

function wsUrl() {
  const base = CONFIG.API_BASE || location.origin;
  try {
    const url = new URL(base, location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${url.origin}/ws/live`;
  } catch (_) {
    return 'ws://127.0.0.1:8080/ws/live';
  }
}

function blobToBase64(blob) {
  return blob.arrayBuffer().then(buffer => {
    const bytes = new Uint8Array(buffer);
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  });
}

function pickMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return candidates.find(type => MediaRecorder.isTypeSupported?.(type)) || '';
}

export function renderLive(ctx) {
  const demo = CONFIG.USE_MOCK;
  const state = {
    providers: null,
    providerError: null,
    phase: 'idle',            // idle | starting | listening | error
    status: null,             // status event from the server
    error: null,
    seq: 0,
    entries: [],
    sent: 0,
    received: 0,
    voice: false,
    source: 'auto',
    target: 'en'
  };

  let ws = null;
  let stream = null;
  let recorder = null;
  let chunkTimer = null;
  let nextCycle = null;
  let demoTimer = null;
  let demoTick = 0;
  let stopping = false;
  const audioPlayers = new Set();

  const notice = h('div', { class: 'stack' });
  const head = h('div', { class: 'page-head' });
  const sourceSelect = h('select', { class: 'select', 'aria-label': 'Spoken language' },
    h('option', { value: 'auto' }, 'Auto-detect'),
    Object.entries(LANGUAGES).map(([code, name]) => h('option', { value: code }, name)));
  const targetSelect = h('select', { class: 'select', 'aria-label': 'Translate into' },
    Object.entries(LANGUAGES).map(([code, name]) => h('option', { value: code }, name)));
  const voiceCheck = h('input', { type: 'checkbox' });
  const startButton = h('button', { class: 'btn primary', type: 'button', onclick: toggle },
    icon('mic', 14), 'Start listening');
  const clearButton = h('button', { class: 'btn sm ghost', type: 'button', onclick: clearFeed }, 'Clear');
  const statusBox = h('div', { class: 'live-status' });
  const feed = h('div', { class: 'live-feed', 'aria-live': 'polite' });
  const controlsCard = h('section', { class: 'card live-controls' });
  const feedCard = h('section', { class: 'card live-feed-card' });

  sourceSelect.value = state.source;
  targetSelect.value = state.target;
  voiceCheck.checked = state.voice;

  sourceSelect.addEventListener('change', () => {
    state.source = sourceSelect.value;
    pushConfig();
    drawStatus();
  });
  targetSelect.addEventListener('change', () => {
    state.target = targetSelect.value;
    pushConfig();
    drawStatus();
  });
  voiceCheck.addEventListener('change', () => {
    state.voice = voiceCheck.checked;
    if (state.voice && !demo && !state.providers?.providers?.tts?.available) {
      toast('Neural voices (edge-tts) are not installed. Subtitles still work.', { tone: 'warn' });
    }
    pushConfig();
    drawStatus();
  });

  ctx.root.append(h('div', { class: 'page live-page' }, notice, head,
    h('div', { class: 'live-layout' }, controlsCard, feedCard)));

  setDocTitle('Live dubbing');
  buildChrome();
  drawStatus();
  drawFeed();
  checkProviders();

  function buildChrome() {
    head.replaceChildren(
      h('div', {},
        h('h1', { class: 'page-title' }, 'Live dubbing'),
        h('p', { class: 'page-sub' },
          'Speak into your microphone and read the translation live. '
          + 'Each short chunk is transcribed, translated and optionally spoken back.')),
      h('div', { class: 'page-actions' },
        h('span', { class: 'badge tone-violet' }, h('span', { class: 'dot', 'aria-hidden': 'true' }), 'Live')));

    controlsCard.replaceChildren(
      h('div', { class: 'card-head' }, h('h2', {}, 'Microphone & languages')),
      h('div', { class: 'card-body stack-lg' },
        h('div', { class: 'field' },
          h('label', { class: 'field-label', for: 'live-source' }, 'I am speaking'),
          sourceSelect),
        h('div', { class: 'field' },
          h('label', { class: 'field-label', for: 'live-target' }, 'Translate into'),
          targetSelect),
        h('label', { class: 'check' }, voiceCheck,
          h('span', {}, 'Speak the translation back', h('span', { class: 'hint' }, ' (edge-tts neural voice)'))),
        h('div', { class: 'row' }, startButton),
        statusBox,
        h('p', { class: 'hint' },
          'Microphone access needs http://127.0.0.1:8080 (or https). '
          + 'Chunks are about 2.2 seconds long; each answer arrives a moment later.')));

    feedCard.replaceChildren(
      h('div', { class: 'card-head' },
        h('h2', {}, 'Live subtitles'),
        clearButton),
      h('div', { class: 'live-feed-wrap' }, feed));
    sourceSelect.id = 'live-source';
    targetSelect.id = 'live-target';
  }

  async function checkProviders() {
    if (demo) {
      state.providers = {
        ai_enabled: false,
        providers: { tts: { available: false }, asr: { available: false } },
        live: { available: true, websocket: true, demo: true }
      };
      drawStatus();
      return;
    }
    try {
      const data = await api.getAiProviders();
      if (ctx.signal.aborted) return;
      state.providers = data;
      state.providerError = null;
    } catch (err) {
      if (ctx.signal.aborted) return;
      state.providers = null;
      state.providerError = err.message || 'Could not reach the server.';
    }
    drawStatus();
  }

  function liveReady() {
    if (demo) return true;
    return Boolean(state.providers?.live?.available);
  }

  function drawNotice() {
    const items = [];
    if (state.providerError) {
      items.push(errorState({ message: state.providerError, onRetry: checkProviders }));
    }
    if (state.error) {
      items.push(h('div', { class: 'banner tone-bad', role: 'alert' },
        icon('alert', 18),
        h('div', { class: 'grow' }, h('strong', {}, 'Live dubbing stopped. '), state.error),
        h('button', { class: 'btn sm', type: 'button', onclick: () => { state.error = null; drawStatus(); } }, 'Dismiss')));
    }
    if (demo) {
      items.push(h('div', { class: 'banner tone-info', role: 'status' },
        icon('info', 18),
        h('div', { class: 'grow' },
          h('strong', {}, 'Demo mode. '),
          'Microphone capture is simulated with canned lines. Start the Flask server to use the real microphone, faster-whisper and edge-tts.')));
    } else if (state.providers && !state.providers.live?.available) {
      let text = 'Live dubbing needs faster-whisper on the server.';
      if (!state.providers.ai_enabled) text = 'The AI layer is switched off on the server (VOXNOVA_AI=0).';
      else if (state.providers.live && !state.providers.live.websocket) text = 'Install flask-sock on the server: pip install -r backend/requirements.txt';
      items.push(h('div', { class: 'banner tone-warn', role: 'status' },
        icon('alert', 18),
        h('div', { class: 'grow' }, h('strong', {}, 'Live mode is unavailable. '), text)));
    }
    if (state.voice && !demo && state.phase === 'listening' && state.status?.tts === null) {
      items.push(h('div', { class: 'banner tone-info', role: 'status' },
        icon('volume', 18),
        h('div', { class: 'grow' }, 'edge-tts is not installed, so only subtitles will come back.')));
    }
    notice.replaceChildren(...items);
  }

  function drawStatus() {
    drawNotice();
    const ready = liveReady();
    const listening = state.phase === 'listening';
    startButton.disabled = state.phase === 'starting' || (!ready && !listening);
    startButton.replaceChildren(
      listening || state.phase === 'starting'
        ? icon('pause', 14)
        : icon('mic', 14),
      state.phase === 'starting' ? 'Connecting…' : listening ? 'Stop listening' : 'Start listening');
    startButton.classList.toggle('danger', listening || state.phase === 'starting');

    const phaseText = {
      idle: ready ? 'Ready to listen' : 'Unavailable',
      starting: 'Connecting to the server…',
      listening: 'Listening — speak normally',
      error: 'Stopped'
    }[state.phase];
    const dotTone = state.phase === 'listening' ? 'ok' : state.phase === 'error' ? 'bad' : state.phase === 'starting' ? 'warn' : 'muted';
    const s = state.status;
    const pills = [];
    if (s?.asr) pills.push(pill('Speech', s.asr));
    if (s?.translate) pills.push(pill('Translation', s.translate));
    if (s?.tts) pills.push(pill('Voice', s.tts));
    else if (s && demo === false) pills.push(pill('Voice', 'off (subtitles only)'));
    if (demo) pills.push(pill('Engine', 'simulated demo'));
    if (state.received) pills.push(pill('Lines', String(state.received)));

    statusBox.replaceChildren(
      h('div', { class: 'live-state' },
        h('span', { class: `live-pip tone-${dotTone}`, 'aria-hidden': 'true' }),
        h('strong', {}, phaseText),
        !demo && state.phase === 'listening' ? h('span', { class: 'spinner', role: 'status', 'aria-label': 'Listening' }) : h('span')),
      pills.length ? h('div', { class: 'live-pills' }, ...pills) : h('span'));
  }

  function pill(label, value) {
    return h('span', { class: 'live-pill' },
      h('span', { class: 'muted' }, `${label}: `),
      h('span', { class: 'mono' }, value));
  }

  function drawFeed() {
    if (!state.entries.length) {
      feed.replaceChildren(h('div', { class: 'state' },
        h('div', { class: 'state-icon' }, icon('mic', 22)),
        h('h3', {}, 'Nothing heard yet'),
        h('p', {}, 'Press Start listening and say a sentence in any supported language. '
          + 'Translations appear here as each chunk finishes.')));
      return;
    }
    feed.replaceChildren(...state.entries.slice(-MAX_ENTRIES).map(entryCard));
    requestAnimationFrame(() => {
      const wrap = feed.parentElement;
      if (wrap) wrap.scrollTop = wrap.scrollHeight;
    });
  }

  function entryCard(entry) {
    return h('article', { class: 'live-entry' },
      h('div', { class: 'live-entry-meta' },
        h('span', { class: 'badge tone-violet' },
          `${LANGUAGES[entry.source_lang] || entry.source_lang || 'Auto'} → ${LANGUAGES[entry.target_lang] || entry.target_lang}`),
        entry.engine ? h('span', { class: 'code' }, entry.engine) : null,
        entry.provider ? h('span', { class: 'meta' }, entry.provider) : null,
        entry.took_ms != null ? h('span', { class: 'meta mono' }, `${entry.took_ms} ms`) : null),
      h('p', { class: 'live-entry-text' }, entry.text || ''),
      entry.source_text && entry.source_text !== entry.text
        ? h('p', { class: 'live-entry-source' }, entry.source_text) : null,
      entry.warning ? h('p', { class: 'hint' }, entry.warning) : null);
  }

  function addEntry(entry) {
    state.entries.push(entry);
    if (state.entries.length > MAX_ENTRIES) state.entries.shift();
    state.received += 1;
    drawFeed();
    drawStatus();
  }

  function clearFeed() {
    state.entries = [];
    state.received = 0;
    drawFeed();
    drawStatus();
  }

  function send(payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (_) {
      return false;
    }
  }

  function pushConfig() {
    if (state.phase === 'listening' && !demo) {
      send({
        type: 'start',
        source: state.source,
        target: state.target,
        voice: state.voice
      });
    }
    drawStatus();
  }

  async function toggle() {
    if (state.phase === 'listening' || state.phase === 'starting') {
      stop();
      return;
    }
    state.error = null;
    if (demo) {
      startDemo();
      return;
    }
    if (!liveReady()) {
      drawStatus();
      return;
    }
    await startReal();
  }

  // ---------- Real microphone + WebSocket ----------

  async function startReal() {
    state.phase = 'starting';
    state.error = null;
    drawStatus();

    if (!navigator.mediaDevices?.getUserMedia) {
      state.phase = 'error';
      state.error = 'This browser cannot use the microphone here. Open the app over http://127.0.0.1:8080 or https.';
      drawStatus();
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 }
      });
    } catch (err) {
      state.phase = 'error';
      state.error = err?.name === 'NotAllowedError'
        ? 'Microphone permission was blocked. Allow the microphone in the browser and try again.'
        : `Could not open the microphone: ${err?.message || err}`;
      drawStatus();
      return;
    }
    if (ctx.signal.aborted) {
      releaseMic();
      return;
    }

    try {
      ws = new WebSocket(wsUrl());
    } catch (err) {
      state.phase = 'error';
      state.error = `Could not open the live connection: ${err?.message || err}`;
      releaseMic();
      drawStatus();
      return;
    }
    ws.onopen = () => beginRecording();
    ws.onmessage = event => onServerMessage(event);
    ws.onerror = () => {
      if (state.phase === 'starting' || state.phase === 'listening') {
        state.error = 'The live connection failed. Check that the Flask server is running and flask-sock is installed.';
      }
    };
    ws.onclose = () => {
      if (state.phase === 'listening' || state.phase === 'starting') {
        const hadError = Boolean(state.error);
        if (!state.error) state.error = 'The server closed the live connection.';
        if (!hadError) toast('Live connection closed.', { tone: 'warn' });
        stop();
      }
    };
  }

  function beginRecording() {
    if (!stream) return;
    send({ type: 'start', source: state.source, target: state.target, voice: state.voice });
    state.phase = 'listening';
    recordCycle();
    drawStatus();
  }

  // Each chunk is a complete, short recording. MediaRecorder webm chunks cut at
  // a timeslice are not standalone files, so the recorder is restarted every
  // CHUNK_MS instead; the server's ffmpeg can read every piece on its own.
  function recordCycle() {
    if (state.phase !== 'listening' || !stream) return;
    const mime = pickMime();
    let rec;
    try {
      rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
    } catch (err) {
      state.phase = 'error';
      state.error = `This browser cannot record audio: ${err?.message || err}`;
      cleanup();
      drawStatus();
      return;
    }
    recorder = rec;
    const chunkMime = rec.mimeType || mime || 'audio/webm';
    rec.ondataavailable = event => {
      const blob = event.data;
      if (!blob || !blob.size) return;
      blobToBase64(blob).then(audio => {
        if (!audio || state.phase !== 'listening') return;
        if (send({ type: 'chunk', mime: chunkMime, audio })) state.sent += 1;
      }).catch(() => { /* skip one unreadable chunk */ });
    };
    rec.onerror = () => {
      toast('The microphone recorder had a problem. Stop and start again.', { tone: 'warn' });
    };
    rec.onstop = () => {
      if (chunkTimer) {
        clearTimeout(chunkTimer);
        chunkTimer = null;
      }
      if (recorder === rec) recorder = null;
      if (state.phase !== 'listening') return;
      nextCycle = setTimeout(recordCycle, 80);
    };
    try {
      rec.start();
    } catch (err) {
      state.phase = 'error';
      state.error = `Recording could not start: ${err?.message || err}`;
      cleanup();
      drawStatus();
      return;
    }
    chunkTimer = setTimeout(() => {
      try {
        if (rec.state === 'recording') rec.stop();
      } catch (_) { /* ignore */ }
    }, CHUNK_MS);
  }

  function onServerMessage(event) {
    let msg = null;
    try { msg = JSON.parse(event.data); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'status') {
      state.status = msg;
      drawStatus();
    } else if (msg.type === 'subtitle') {
      addEntry({
        id: msg.id ?? (state.seq += 1),
        source_lang: msg.source_lang,
        target_lang: msg.target_lang || state.target,
        source_text: msg.source_text || '',
        text: msg.text || '',
        provider: msg.provider,
        engine: msg.engine,
        took_ms: msg.took_ms,
        warning: msg.warning || ''
      });
    } else if (msg.type === 'audio') {
      playAudio(msg.audio);
    } else if (msg.type === 'audio_error') {
      toast(msg.message || 'The neural voice is unavailable.', { tone: 'warn' });
    } else if (msg.type === 'silence') {
      drawStatus();
    } else if (msg.type === 'error') {
      if (msg.code === 'ai_unavailable') {
        state.error = msg.message;
        stop(true);
      } else {
        toast(msg.message || 'Live dubbing hit an error.', { tone: 'warn' });
      }
      drawStatus();
    } else if (msg.type === 'stopped') {
      stop(true);
    }
  }

  function playAudio(base64) {
    if (!base64) return;
    try {
      const player = new Audio(`data:audio/mpeg;base64,${base64}`);
      audioPlayers.add(player);
      const forget = () => audioPlayers.delete(player);
      player.addEventListener('ended', forget, { once: true });
      player.addEventListener('error', forget, { once: true });
      const started = player.play();
      if (started?.catch) started.catch(() => { audioPlayers.delete(player); });
    } catch (_) {
      // audio playback is optional
    }
  }

  // ---------- Demo simulation (no backend) ----------

  function startDemo() {
    state.phase = 'listening';
    state.status = { asr: 'simulated', translate: 'simulated', tts: 'simulated' };
    demoTick = 0;
    const tick = () => {
      const line = DEMO_LINES[demoTick % DEMO_LINES.length];
      demoTick += 1;
      const targetLang = state.target === line.src ? 'en' : state.target;
      addEntry({
        id: ++state.seq,
        source_lang: line.src,
        target_lang: targetLang,
        source_text: line.text,
        text: line.translated,
        provider: 'demo',
        engine: 'simulated demo',
        took_ms: 420 + Math.round(Math.random() * 380)
      });
    };
    tick();
    demoTimer = setInterval(tick, 2600);
    drawStatus();
  }

  // ---------- Stopping and cleanup ----------

  function releaseMic() {
    if (chunkTimer) {
      clearTimeout(chunkTimer);
      chunkTimer = null;
    }
    if (nextCycle) {
      clearTimeout(nextCycle);
      nextCycle = null;
    }
    if (recorder) {
      const rec = recorder;
      recorder = null;
      try { rec.ondataavailable = null; rec.onerror = null; rec.onstop = null; } catch (_) { /* ignore */ }
      if (rec.state !== 'inactive') {
        try { rec.stop(); } catch (_) { /* ignore */ }
      }
    }
    if (stream) {
      try { stream.getTracks().forEach(track => track.stop()); } catch (_) { /* ignore */ }
      stream = null;
    }
  }

  function cleanup() {
    releaseMic();
    if (ws) {
      const socket = ws;
      ws = null;
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      if (socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ type: 'stop' })); } catch (_) { /* ignore */ }
        try { socket.close(); } catch (_) { /* ignore */ }
      } else if (socket.readyState === WebSocket.CONNECTING) {
        try { socket.close(); } catch (_) { /* ignore */ }
      }
    }
    if (demoTimer) {
      clearInterval(demoTimer);
      demoTimer = null;
    }
    for (const player of audioPlayers) {
      try { player.pause(); } catch (_) { /* ignore */ }
    }
    audioPlayers.clear();
  }

  function stop(silent = false) {
    if (stopping) return;
    stopping = true;
    const wasActive = state.phase === 'listening' || state.phase === 'starting';
    cleanup();
    state.phase = wasActive ? 'idle' : state.phase;
    stopping = false;
    drawStatus();
  }

  const onPageHide = () => cleanup();
  window.addEventListener('pagehide', onPageHide);

  return () => {
    window.removeEventListener('pagehide', onPageHide);
    cleanup();
  };
}
