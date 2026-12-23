// js/components/player.js
// The monitor: the picture for the segment, with play, pause, frame stepping,
// a scrub bar and the Original / Dubbed toggle.
//   • With real media (segment.video set), an HTML <video> plays the clip.
//   • Without media (demo mode), a canvas draws a simulated picture with subtitles.
import { CONFIG } from '../config.js';
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { timecode } from '../ui/format.js';
import { LANGUAGES } from '../domain/constants.js';

const W = 1280;
const H = 720;

// createMonitor({ segment, getCaption, onTime, onPlayState, onLineStep })
//   getCaption(time, mode) → { speaker, text } | null   the text shown over the picture
//   onTime(seconds)        called on every change of the playhead
//   onPlayState(bool)      called when playback starts or stops
//   onLineStep(±1)         called by the previous / next line buttons
export function createMonitor({ segment, getCaption, onTime, onPlayState, onLineStep }) {
  const hasMedia = Boolean(segment.video);
  // A separate dubbed track exists only when the server sends a different URL.
  // Stage 1 plays the original audio, so the Original/Dubbed switch is hidden then.
  const canCompare = !hasMedia ||
    Boolean(segment.video.dubbed_url && segment.video.dubbed_url !== segment.video.original_url);
  const duration = segment.end - segment.start;
  let mode = canCompare ? 'dubbed' : 'original';
  let time = segment.start;
  let playing = false;
  let stopAt = null;
  let raf = 0;
  let lastFrame = 0;
  let destroyed = false;

  // ----- Picture -----
  const video = hasMedia ? h('video', { playsinline: true, preload: 'auto' }) : null;
  const canvas = hasMedia ? null : h('canvas', { width: W, height: H, role: 'img', 'aria-label': 'Simulated picture for this segment' });

  // ----- Controls -----
  const modeOriginal = h('button', { type: 'button', 'aria-pressed': 'false', onclick: () => setMode('original') }, 'Original');
  const modeDubbed = h('button', { type: 'button', 'aria-pressed': 'true', onclick: () => setMode('dubbed') }, 'Dubbed');
  const playBtn = h('button', {
    class: 'tbtn is-play', type: 'button', 'aria-label': 'Play', title: 'Play or pause (Space)',
    onclick: () => toggle()
  }, icon('play', 16));
  const tcText = h('span', { class: 'mono' }, timecode(time));
  const tcInfo = h('small', { title: 'Position inside this segment' }, '');
  const scrub = h('input', {
    class: 'scrub', type: 'range', min: '0', max: '1000', step: '1', value: '0',
    'aria-label': 'Scrub through the segment',
    oninput: e => seek(segment.start + (Number(e.target.value) / 1000) * duration)
  });

  const panel = h('section', { class: 'panel monitor', 'aria-label': 'Monitor' },
    h('div', { class: 'panel-head' },
      h('span', {}, 'Monitor'),
      canCompare
        ? h('div', { class: 'segmented', role: 'group', 'aria-label': 'Compare original and dubbed' },
          modeOriginal, modeDubbed)
        : h('span', {
          class: 'stage-note',
          title: 'The AI dubbing stage is not connected yet. This plays the film with its original audio.'
        }, 'Stage 1 · original audio')),
    h('div', { class: 'monitor-screen' },
      h('div', { class: 'monitor-frame' }, video || canvas)),
    h('div', { class: 'monitor-transport' },
      h('div', { class: 'transport-row' },
        h('div', { class: 'timecode' }, tcText, tcInfo),
        h('div', { class: 'transport-buttons' },
          tbtn('prev', 'Previous line (↑)', () => onLineStep?.(-1)),
          tbtn('stepBack', 'Back one frame (←)', () => step(-1)),
          playBtn,
          tbtn('stepFwd', 'Forward one frame (→)', () => step(1)),
          tbtn('next', 'Next line (↓)', () => onLineStep?.(1)))),
      scrub));

  // ----- Playback -----
  function play() {
    if (playing) return;
    if (hasMedia) {
      if (time >= segment.end - 0.05) seek(segment.start);
      setPlaying(true);
      startVideoClock();
      video.play().catch(() => { if (!destroyed) setPlaying(false); });
      return;
    }
    if (time >= segment.end) time = segment.start;
    lastFrame = performance.now();
    setPlaying(true);
    raf = requestAnimationFrame(tick);
  }

  function pause() {
    if (hasMedia) {
      cancelAnimationFrame(raf);
      video.pause();
      setPlaying(false);
      return;
    }
    cancelAnimationFrame(raf);
    setPlaying(false);
    sync();
  }

  // Keeps the clock, scrub bar, timeline and transcript moving smoothly while a real video plays
  function startVideoClock() {
    cancelAnimationFrame(raf);
    const tickVideo = () => {
      if (destroyed || !playing) return;
      const next = Math.min(segment.end, segment.start + (video.currentTime || 0));
      if (Math.abs(next - time) >= 0.005) {
        time = next;
        sync();
      }
      raf = requestAnimationFrame(tickVideo);
    };
    raf = requestAnimationFrame(tickVideo);
  }

  function toggle() {
    if (playing) pause();
    else play();
  }

  function tick(now) {
    if (!playing) return;
    time = Math.min(segment.end, time + Math.min(0.1, (now - lastFrame) / 1000));
    lastFrame = now;
    if (time >= segment.end || (stopAt !== null && time >= stopAt)) {
      stopAt = null;
      pause();
      return;
    }
    sync();
    raf = requestAnimationFrame(tick);
  }

  // Frame steps pause first, then move by one frame (1 / FPS seconds)
  function step(frames) {
    pause();
    seek(time + frames / CONFIG.FPS);
  }

  function seek(t) {
    time = Math.min(segment.end, Math.max(segment.start, t));
    if (hasMedia) video.currentTime = time - segment.start;
    sync();
  }

  function setPlaying(value) {
    playing = value;
    playBtn.replaceChildren(icon(value ? 'pause' : 'play', 16));
    playBtn.setAttribute('aria-label', value ? 'Pause' : 'Play');
    onPlayState?.(value);
  }

  // Changes between the original and dubbed picture, and keeps the place in the segment
  function setMode(next) {
    if (!canCompare) return;
    mode = next;
    modeOriginal.setAttribute('aria-pressed', String(mode === 'original'));
    modeDubbed.setAttribute('aria-pressed', String(mode === 'dubbed'));
    if (hasMedia) loadSource();
    else draw();
  }

  function loadSource() {
    const wasPlaying = playing;
    video.src = mode === 'dubbed' ? segment.video.dubbed_url : segment.video.original_url;
    video.onloadedmetadata = () => {
      if (destroyed) return;
      video.currentTime = Math.max(0, time - segment.start);
      if (wasPlaying) video.play().catch(() => { if (!destroyed) setPlaying(false); });
    };
  }

  // The <video> element is the source of truth for real media: its events keep
  // the play button, the clock, the timeline and the transcript in step.
  if (hasMedia) {
    const readVideoTime = () => Math.min(segment.end, segment.start + (video.currentTime || 0));
    video.addEventListener('play', () => {
      if (destroyed) return;
      setPlaying(true);
      startVideoClock();
    });
    video.addEventListener('pause', () => {
      if (destroyed) return;
      cancelAnimationFrame(raf);
      setPlaying(false);
    });
    video.addEventListener('ended', () => {
      if (destroyed) return;
      cancelAnimationFrame(raf);
      time = segment.end;
      setPlaying(false);
      sync();
    });
    video.addEventListener('timeupdate', () => {
      if (destroyed || video.seeking) return;
      const next = readVideoTime();
      if (Math.abs(next - time) < 0.01) return;
      time = next;
      sync();
    });
    video.addEventListener('seeked', () => {
      if (destroyed) return;
      time = readVideoTime();
      sync();
    });
  }

  // Updates the readout, the scrub bar and the picture, then tells the editor the time
  function sync() {
    tcText.textContent = timecode(time);
    tcInfo.textContent = `· +${timecode(time - segment.start)}`;
    scrub.value = String(Math.round(((time - segment.start) / duration) * 1000));
    if (!hasMedia) draw();
    onTime?.(time);
  }

  // ----- Simulated picture (demo mode) -----
  function draw() {
    const g = canvas.getContext('2d');
    const warm = mode === 'dubbed';
    const hue = warm ? 28 : 205;
    const progress = (time - segment.start) / duration;

    const sky = g.createLinearGradient(0, 0, 0, H);
    sky.addColorStop(0, `hsl(${hue} 40% 22%)`);
    sky.addColorStop(1, `hsl(${hue + 25} 30% 7%)`);
    g.fillStyle = sky;
    g.fillRect(0, 0, W, H);

    // A moving light and a wavy ground, so the picture changes as the playhead moves
    g.fillStyle = `hsla(${hue + 30} 80% 70% / 0.25)`;
    g.beginPath();
    g.arc(W * (0.2 + 0.6 * progress), H * 0.32, 110, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = 'rgba(0, 0, 0, 0.55)';
    g.beginPath();
    g.moveTo(0, H * 0.72);
    for (let x = 0; x <= W; x += 40) g.lineTo(x, H * 0.72 + Math.sin(x / 180 + progress * 6) * 18);
    g.lineTo(W, H);
    g.lineTo(0, H);
    g.closePath();
    g.fill();

    g.fillStyle = 'rgba(255, 255, 255, 0.9)';
    g.font = '600 26px "Cascadia Mono", Consolas, monospace';
    g.fillText(timecode(time), 36, 56);
    const label = warm
      ? `DUBBED · ${LANGUAGES[segment.target_language] || segment.target_language}`
      : `ORIGINAL · ${LANGUAGES[segment.source_language] || segment.source_language}`;
    g.textAlign = 'right';
    g.fillText(label, W - 36, 56);
    g.textAlign = 'left';

    const caption = getCaption?.(time, mode);
    if (caption) drawCaption(g, caption);

    g.font = '400 18px "Segoe UI", system-ui, sans-serif';
    g.fillStyle = 'rgba(255, 255, 255, 0.55)';
    g.fillText('Simulated picture. Connect a video file to see the real frames.', 36, H - 24);
  }

  function drawCaption(g, caption) {
    g.font = '500 34px "Nirmala UI", "Segoe UI", system-ui, sans-serif';
    const lines = wrapLines(g, caption.text, W * 0.8);
    const widest = Math.max(...lines.map(line => g.measureText(line).width));
    const boxH = lines.length * 46 + 26;
    const top = H - 90 - boxH;

    g.fillStyle = 'rgba(0, 0, 0, 0.62)';
    g.fillRect(W / 2 - widest / 2 - 22, top, widest + 44, boxH);
    g.fillStyle = '#ffffff';
    g.textAlign = 'center';
    lines.forEach((line, i) => g.fillText(line, W / 2, top + 42 + i * 46));

    g.font = '600 22px "Segoe UI", system-ui, sans-serif';
    g.fillStyle = '#ffd38a';
    g.fillText(caption.speaker || '', W / 2, top - 12);
    g.textAlign = 'left';
  }

  // Shows the first line of the playhead first, so the first frame is not blank
  setPlaying(false);
  if (hasMedia) loadSource();
  sync();

  return {
    el: panel,
    play,
    pause,
    toggle,
    seek,
    step,
    setMode,
    setStopAt: t => { stopAt = t; },
    refresh: () => { if (!hasMedia) draw(); },
    get time() { return time; },
    get playing() { return playing; },
    get mode() { return mode; },
    destroy() {
      destroyed = true;
      cancelAnimationFrame(raf);
      if (hasMedia) {
        video.pause();
        video.removeAttribute('src');
        video.load();
      }
    }
  };

  // Small round button for the transport row
  function tbtn(iconName, label, onclick) {
    return h('button', { class: 'tbtn', type: 'button', 'aria-label': label, title: label, onclick },
      icon(iconName, 14));
  }

  function wrapLines(g, text, maxWidth) {
    const words = String(text).split(/\s+/);
    const lines = [];
    let current = '';
    for (const word of words) {
      const test = current ? `${current} ${word}` : word;
      if (current && g.measureText(test).width > maxWidth) {
        lines.push(current);
        current = word;
      } else {
        current = test;
      }
    }
    if (current) lines.push(current);
    return lines.slice(0, 3);
  }
}
