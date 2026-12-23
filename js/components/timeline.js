// js/components/timeline.js
// The timeline: a waveform, one lane per speaker, and read-only lanes for music and effects.
// Drag a line to move it. Drag its left or right edge to trim it.
// Lines never overlap other lines from the same speaker.
import { CONFIG } from '../config.js';
import { h } from '../ui/dom.js';
import { clock, hms } from '../ui/format.js';

const DEFAULT_LABEL_W = 150;  // width of the sticky column with the lane names (set per panel width)
const TICKS = [1, 2, 5, 10, 15, 30, 60, 120, 300];
const MIN_LINE = 0.2;         // a line can never be shorter than this (seconds)
const ZOOM = { min: 0.25, max: 60 };
const EDGE_PX = 8;            // how close to an edge counts as a trim drag
const SPEAKER_VARS = ['--spk-1', '--spk-2', '--spk-3', '--spk-4', '--spk-5', '--spk-6'];

const snapToFrame = t => Math.round(t * CONFIG.FPS) / CONFIG.FPS;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// createTimeline({ segment, onSeek, onSelect, onMove })
//   onSeek(seconds)              the user clicked or dragged on the ruler, waveform or empty lane
//   onSelect(lineId | null)      a line was clicked
//   onMove(lineId, { start, end }) a drag or trim has finished
// Call update({ lines, speakers, tracks, waveform, readOnly, selectedId }) to draw.
// Call setSelected(id) for selection only: it does not redraw, so a drag in progress is safe.
export function createTimeline({ segment, onSeek, onSelect, onMove }) {
  const duration = segment.end - segment.start;
  const state = {
    lines: [], speakers: [], tracks: { music: [], effects: [] }, waveform: [],
    selectedId: null, readOnly: false, snap: true, pps: 12
  };
  let playheadTime = segment.start;
  let labelW = DEFAULT_LABEL_W;

  const info = h('span', { class: 'tl-info' }, '');
  const zoomText = h('span', { class: 'mono muted' }, '');
  const snapBtn = h('button', {
    class: 'btn sm', type: 'button', 'aria-pressed': 'true', title: 'Snap lines to frames (N)',
    onclick: () => {
      state.snap = !state.snap;
      snapBtn.setAttribute('aria-pressed', String(state.snap));
    }
  }, 'Snap');

  const toolbar = h('div', { class: 'tl-toolbar' },
    h('strong', {}, 'Timeline'),
    h('button', { class: 'btn sm', type: 'button', 'aria-label': 'Zoom out', onclick: () => setPps(state.pps / 1.25) }, '−'),
    zoomText,
    h('button', { class: 'btn sm', type: 'button', 'aria-label': 'Zoom in', onclick: () => setPps(state.pps * 1.25) }, '+'),
    h('button', { class: 'btn sm', type: 'button', onclick: fit }, 'Fit'),
    snapBtn,
    info,
    h('span', { class: 'meta tl-hint' }, 'Drag to move · drag an edge to trim'));

  const scroller = h('div', { class: 'tl-scroll' });
  const body = h('div', { class: 'tl-body' });
  const playhead = h('div', { class: 'playhead', 'aria-hidden': 'true' });
  scroller.append(body);
  const el = h('section', { class: 'panel timeline-panel', 'aria-label': 'Timeline' }, toolbar, scroller);
  el.style.setProperty('--tl-label-w', `${labelW}px`);

  // The lane-name column gets narrower when the panel is in the side dock.
  function measureLabel() {
    const w = el.clientWidth || 600;
    return Math.max(92, Math.min(DEFAULT_LABEL_W, Math.round(w * 0.3)));
  }

  // ----- Drawing -----
  function update(next) {
    Object.assign(state, next);
    render();
  }

  function render() {
    labelW = measureLabel();
    el.style.setProperty('--tl-label-w', `${labelW}px`);
    zoomText.textContent = `${state.pps >= 10 ? Math.round(state.pps) : state.pps.toFixed(1)} px/s`;
    const width = Math.round(duration * state.pps);
    const keepTop = scroller.scrollTop;
    const keepLeft = scroller.scrollLeft;

    const rows = [
      rulerRow(width),
      waveRow(width),
      ...state.speakers.map((speaker, i) => speakerRow(speaker, i, width)),
      blockRow('Music', state.tracks.music, width, false),
      blockRow('Effects', state.tracks.effects, width, true)
    ];
    body.replaceChildren(...rows, playhead);
    body.style.width = `${labelW + width + 40}px`;
    scroller.scrollTop = keepTop;
    scroller.scrollLeft = keepLeft;
    setPlayhead(playheadTime);
    updateInfo();
  }

  function head(label, meta, color) {
    return h('div', { class: 'tl-head' },
      color ? h('span', { class: 'spk-dot', style: { background: color } }) : null,
      h('span', { class: 'name' }, label),
      h('span', { class: 'meta mono' }, meta));
  }

  function rulerRow(width) {
    const step = TICKS.find(s => s * state.pps >= 80) || 600;
    const lane = h('div', {
      class: 'tl-lane',
      style: { width: `${width}px`, height: '24px', border: '0' },
      title: 'Click or drag to move the playhead',
      onpointerdown: e => scrubFrom(e, lane)
    });
    for (let s = 0; s * state.pps <= width; s += step) {
      lane.append(h('span', { class: 'tl-tick', style: { left: `${s * state.pps}px` } }, hms(segment.start + s)));
    }
    return h('div', { class: 'tl-row tl-ruler' }, head('Time', ''), lane);
  }

  function waveRow(width) {
    const canvas = h('canvas', {});
    const lane = h('div', {
      class: 'tl-lane is-wave',
      style: { width: `${width}px` },
      onpointerdown: e => scrubFrom(e, lane)
    }, canvas);
    drawWave(canvas, width);
    return h('div', { class: 'tl-row' }, head('Waveform', ''), lane);
  }

  // One bar per half second of audio, drawn in the theme's waveform colour
  function drawWave(canvas, width) {
    const dpr = window.devicePixelRatio || 1;
    const height = 64;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    canvas.style.width = `${width}px`;
    const g = canvas.getContext('2d');
    g.scale(dpr, dpr);
    g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--wave').trim() || '#5fd4c4';
    g.globalAlpha = 0.8;
    const bar = 0.5 * state.pps;
    state.waveform.forEach((peak, i) => {
      const barHeight = Math.max(1, peak * (height - 8));
      g.fillRect(i * bar, (height - barHeight) / 2, Math.max(1, bar - 1), barHeight);
    });
  }

  function speakerRow(speaker, index, width) {
    const color = `var(${SPEAKER_VARS[index % SPEAKER_VARS.length]})`;
    const lines = state.lines.filter(line => line.speaker_id === speaker.id);
    const lane = h('div', {
      class: 'tl-lane is-empty',
      style: { width: `${width}px` },
      onpointerdown: e => {
        if (e.target !== lane || e.button !== 0) return;
        onSelect?.(null);
        scrubFrom(e, lane);
      }
    }, lines.map(line => clipEl(line, color)));
    return h('div', { class: 'tl-row' }, head(speaker.name, String(lines.length), color), lane);
  }

  function blockRow(label, items, width, isEffect) {
    const lane = h('div', { class: 'tl-lane', style: { width: `${width}px` } },
      items.map(item => h('div', {
        class: `tl-block${isEffect ? ' is-effect' : ''}`,
        title: `${item.label} · ${clock(item.start)}`,
        style: {
          left: `${(item.start - segment.start) * state.pps}px`,
          width: `${Math.max(10, (item.end - item.start) * state.pps)}px`
        }
      }, item.label)));
    return h('div', { class: 'tl-row' }, head(label, String(items.length)), lane);
  }

  function clipEl(line, color) {
    const el = h('div', {
      class: `clip${line.id === state.selectedId ? ' is-selected' : ''}${state.readOnly ? ' is-readonly' : ''}`,
      'data-line': line.id,
      title: `${clock(line.start)} → ${clock(line.end)}`,
      onpointerdown: e => beginDrag(e, line)
    }, line.translated_text || '(no translation yet)');
    el.style.left = `${(line.start - segment.start) * state.pps}px`;
    el.style.width = `${Math.max(12, (line.end - line.start) * state.pps)}px`;
    el.style.setProperty('--clip', color);
    return el;
  }

  // ----- Dragging and trimming -----
  // The drag listens on the window, not on the clip: selecting a line redraws the
  // timeline, so the clip element under the pointer is replaced right after the press.
  function beginDrag(e, line) {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (state.readOnly) {
      onSelect?.(line.id);
      return;
    }
    e.preventDefault();

    const rect = e.currentTarget.getBoundingClientRect();
    const local = e.clientX - rect.left;
    const mode = local < EDGE_PX ? 'start' : local > rect.width - EDGE_PX ? 'end' : 'move';
    const startX = e.clientX;
    const origin = { start: line.start, end: line.end };
    const limits = limitsFor(line);
    let next = origin;

    onSelect?.(line.id);
    const move = ev => {
      next = dragResult(mode, origin, (ev.clientX - startX) / state.pps, limits);
      const live = body.querySelector(`.clip[data-line="${line.id}"]`);
      if (live) {
        live.style.left = `${(next.start - segment.start) * state.pps}px`;
        live.style.width = `${Math.max(12, (next.end - next.start) * state.pps)}px`;
      }
      info.textContent = `Line ${state.lines.indexOf(line) + 1} · ${clock(next.start)} → ${clock(next.end)} · ${(next.end - next.start).toFixed(2)} s`;
    };
    const finish = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      if (next.start !== origin.start || next.end !== origin.end) onMove?.(line.id, next);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
  }

  // The space a line may move in: up to the previous and next line of the same speaker
  function limitsFor(line) {
    let min = segment.start;
    let max = segment.end;
    for (const other of state.lines) {
      if (other.id === line.id || other.speaker_id !== line.speaker_id) continue;
      if (other.end <= line.start + 0.001) min = Math.max(min, other.end);
      if (other.start >= line.end - 0.001) max = Math.min(max, other.start);
    }
    return { min, max };
  }

  function dragResult(mode, origin, dt, limits) {
    const snap = t => (state.snap ? snapToFrame(t) : t);
    const length = origin.end - origin.start;
    if (mode === 'move') {
      const start = clamp(snap(origin.start + dt), limits.min, Math.max(limits.min, limits.max - length));
      return { start, end: start + length };
    }
    if (mode === 'start') {
      return { start: clamp(snap(origin.start + dt), limits.min, origin.end - MIN_LINE), end: origin.end };
    }
    return { start: origin.start, end: clamp(snap(origin.end + dt), origin.start + MIN_LINE, limits.max) };
  }

  // Click or drag on a lane to move the playhead
  function scrubFrom(e, lane) {
    if (e.button !== 0) return;
    const seekAt = ev => onSeek(segment.start + (ev.clientX - lane.getBoundingClientRect().left) / state.pps);
    seekAt(e);
    const move = ev => seekAt(ev);
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
  }

  // ----- Playhead, selection and zoom -----
  function setPlayhead(t, follow = false) {
    playheadTime = t;
    const x = labelW + (t - segment.start) * state.pps;
    playhead.style.left = `${x}px`;
    if (follow) {
      const view = scroller.clientWidth;
      const left = scroller.scrollLeft;
      if (x < left + labelW || x > left + view - 60) {
        scroller.scrollLeft = Math.max(0, x - labelW - view * 0.3);
      }
    }
  }

  function setSelected(id) {
    state.selectedId = id;
    body.querySelectorAll('.clip').forEach(clip => clip.classList.toggle('is-selected', clip.dataset.line === id));
    updateInfo();
  }

  function updateInfo() {
    const index = state.lines.findIndex(line => line.id === state.selectedId);
    if (index < 0) {
      info.textContent = `${state.lines.length} lines in this segment`;
      return;
    }
    const line = state.lines[index];
    info.textContent = `Line ${index + 1} · ${clock(line.start)} → ${clock(line.end)} · ${(line.end - line.start).toFixed(2)} s`;
  }

  function setPps(value) {
    state.pps = clamp(value, ZOOM.min, ZOOM.max);
    render();
  }

  function fit() {
    setPps((scroller.clientWidth - labelW - 40) / duration);
  }

  // Called when the panel is shown or resized. Refits once when the panel first gets a width.
  function layout() {
    const w = el.clientWidth;
    if (!w) return;
    const next = measureLabel();
    if (next !== labelW) {
      labelW = next;
      el.style.setProperty('--tl-label-w', `${labelW}px`);
      render();
    }
    if (!fitted && state.lines.length) {
      fitted = true;
      fit();
    }
  }

  let fitted = false;
  let lastWidth = 0;
  const observer = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => {
      const w = el.clientWidth;
      if (!w || Math.abs(w - lastWidth) < 4) return;
      lastWidth = w;
      layout();
    })
    : null;
  observer?.observe(el);

  return { el, update, setSelected, setPlayhead, layout, destroy: () => observer?.disconnect() };
}
