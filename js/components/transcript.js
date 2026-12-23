// js/components/transcript.js
// The transcript table: one row per line, in time order.
// Speaker, times, translation, emotion and intensity can be edited here.
// Rows are updated in place, so the box you are typing in keeps the cursor.
import { h } from '../ui/dom.js';
import { setValue } from '../ui/form.js';
import { clock, parseClock } from '../ui/format.js';
import { emptyState } from '../ui/states.js';
import { EMOTIONS, FAST_CPS } from '../domain/constants.js';

const SPEAKER_VARS = ['--spk-1', '--spk-2', '--spk-3', '--spk-4', '--spk-5', '--spk-6'];
const cap = word => word.charAt(0).toUpperCase() + word.slice(1);

// createTranscript({ onEdit, onSelect })
//   onEdit(lineId, patch, mergeKey)  a field changed. Returns false when the change was refused.
//   onSelect(lineId, { seek })       a row was clicked, or got keyboard focus
// update({ lines, speakers, issues, readOnly, selectedId, activeId }) draws the table.
// setActive(lineId, follow) moves the highlight when the playhead moves.
export function createTranscript({ onEdit, onSelect }) {
  const state = { lines: [], speakers: [], issues: new Map(), readOnly: false, selectedId: null, activeId: null };
  const rows = new Map();
  let lastSelected = null;

  const count = h('span', { class: 'meta mono' });
  const tbody = h('tbody', {});
  const table = h('table', { class: 'tr' },
    h('thead', {}, h('tr', {}, ['#', 'Time', 'Speaker', 'Original', 'Translation', 'Emotion', 'Checks']
      .map(text => h('th', { scope: 'col' }, text)))),
    tbody);
  const emptyBox = h('div', {}, emptyState({
    iconName: 'mic',
    title: 'No lines yet',
    text: 'Lines appear here after the transcribe and translate steps finish.'
  }));
  const scroll = h('div', { class: 'tr-scroll' }, table, emptyBox);
  const el = h('section', { class: 'panel transcript-panel', 'aria-label': 'Transcript' },
    h('div', { class: 'panel-head' }, h('span', {}, 'Transcript'), count),
    scroll);

  // Builds one row once. Later updates only change values inside it.
  function createRow(id) {
    const row = {};
    row.index = h('span', { class: 'idx' });
    row.start = h('input', {
      class: 'tc-input', inputmode: 'decimal', 'aria-label': 'Start time',
      title: 'Type a time such as 00:01:12.4', onchange: e => commitTime(id, 'start', e.target)
    });
    row.end = h('input', {
      class: 'tc-input', inputmode: 'decimal', 'aria-label': 'End time',
      title: 'Type a time such as 00:01:15.0', onchange: e => commitTime(id, 'end', e.target)
    });
    row.dur = h('span', { class: 'cell-meta' });
    row.dot = h('span', { class: 'spk-dot', 'aria-hidden': 'true' });
    row.speaker = h('select', {
      class: 'select', 'aria-label': 'Speaker', onchange: e => onEdit(id, { speaker_id: e.target.value })
    });
    row.speakerSig = '';
    row.orig = h('div', { class: 'orig-text' });
    row.text = h('textarea', {
      class: 'tr-text', rows: '2', 'aria-label': 'Translation',
      oninput: e => onEdit(id, { translated_text: e.target.value }, `text:${id}`)
    });
    row.emotion = h('select', {
      class: 'select', 'aria-label': 'Emotion', onchange: e => onEdit(id, { emotion: e.target.value })
    }, EMOTIONS.map(name => h('option', { value: name }, cap(name))));
    row.intensityOut = h('output', { class: 'cell-meta' });
    row.intensity = h('input', {
      class: 'range', type: 'range', min: '0', max: '100', step: '1', 'aria-label': 'Emotion intensity',
      oninput: e => {
        row.intensityOut.textContent = e.target.value;
        onEdit(id, { emotion_intensity: Number(e.target.value) }, `intensity:${id}`);
      }
    });
    row.issues = h('div', { class: 'issues' });
    row.tr = h('tr', {
      'data-line': id,
      onclick: e => { if (!e.target.closest('input, select, textarea, button')) onSelect(id, { seek: true }); },
      onfocusin: () => onSelect(id, { seek: false })
    },
      h('td', { class: 'cell-idx' }, row.index),
      h('td', { class: 'cell-time' }, h('div', { class: 'tc-cell' },
        h('div', { class: 'tc-pair' }, row.start, h('span', { class: 'arrow', 'aria-hidden': 'true' }, '→'), row.end),
        row.dur)),
      h('td', { class: 'cell-spk' }, h('div', { class: 'spk-cell' }, row.dot, row.speaker)),
      h('td', { class: 'cell-orig', 'data-label': 'Original' }, row.orig),
      h('td', { class: 'cell-text', 'data-label': 'Translation' }, row.text),
      h('td', { class: 'cell-emo' }, h('div', { class: 'emo-cell' }, row.emotion, h('div', { class: 'row' }, row.intensity, row.intensityOut))),
      h('td', { class: 'cell-issues' }, row.issues));
    return row;
  }

  // Reads a typed time. A refused time is put back to the value in the draft.
  function commitTime(id, which, input) {
    const seconds = parseClock(input.value);
    if (!Number.isNaN(seconds)) onEdit(id, { [which]: seconds });
    const line = state.lines.find(item => item.id === id);
    if (line) input.value = clock(line[which]);
  }

  // Writes the current values of one line into its row
  function patch(row, line, index) {
    const issues = state.issues.get(line.id) || [];
    const text = line.translated_text || '';
    const seconds = Math.max(0.01, line.end - line.start);
    const cps = [...text.trim()].length / seconds;
    const speakerIndex = Math.max(0, state.speakers.findIndex(s => s.id === line.speaker_id));
    const ro = state.readOnly;

    row.index.textContent = String(index + 1);
    row.tr.classList.toggle('is-selected', line.id === state.selectedId);
    row.tr.classList.toggle('is-active', line.id === state.activeId);
    row.tr.classList.toggle('is-issue', issues.length > 0);
    row.tr.classList.toggle('has-block', issues.some(item => item.level === 'block'));

    setValue(row.start, clock(line.start));
    setValue(row.end, clock(line.end));
    row.dur.textContent = `${seconds.toFixed(1)} s · ${Math.round(cps)} cps`;
    row.dur.classList.toggle('text-warn', cps > FAST_CPS);

    const sig = state.speakers.map(s => `${s.id}:${s.name}`).join('|');
    if (row.speakerSig !== sig) {
      row.speakerSig = sig;
      row.speaker.replaceChildren(...state.speakers.map(s => h('option', { value: s.id }, s.name)));
    }
    setValue(row.speaker, line.speaker_id);
    row.dot.style.background = `var(${SPEAKER_VARS[speakerIndex % SPEAKER_VARS.length]})`;

    row.orig.textContent = line.original_text || '—';
    setValue(row.text, text);
    setValue(row.emotion, line.emotion);
    setValue(row.intensity, line.emotion_intensity ?? 50);
    row.intensityOut.textContent = row.intensity.value;
    row.issues.replaceChildren(...issues.map(item => h('span', {
      class: `badge tone-${item.level === 'block' ? 'bad' : 'warn'}`
    }, item.message)));

    [row.start, row.end, row.speaker, row.text, row.emotion, row.intensity].forEach(control => {
      control.disabled = ro;
    });
  }

  // Draws the table. Rows are reused, and moved only when their order changes.
  function update(next) {
    Object.assign(state, next);
    const lines = [...state.lines].sort((a, b) => a.start - b.start);
    const live = new Set(lines.map(line => line.id));
    for (const [id, row] of rows) {
      if (!live.has(id)) {
        row.tr.remove();
        rows.delete(id);
      }
    }
    lines.forEach((line, i) => {
      let row = rows.get(line.id);
      if (!row) {
        row = createRow(line.id);
        rows.set(line.id, row);
      }
      patch(row, line, i);
      if (tbody.children[i] !== row.tr) tbody.insertBefore(row.tr, tbody.children[i] || null);
    });
    table.hidden = lines.length === 0;
    emptyBox.hidden = lines.length > 0;
    count.textContent = `${lines.length} lines · ${state.issues.size} to check`;
    if (state.selectedId !== lastSelected) {
      lastSelected = state.selectedId;
      revealRow(rows.get(state.selectedId));
    }
  }

  // Scrolls the table just enough to show a row. The header row covers the top 34 px.
  function revealRow(row) {
    if (!row) return;
    const box = scroll.getBoundingClientRect();
    const rect = row.tr.getBoundingClientRect();
    if (rect.top < box.top + 34) scroll.scrollTop -= box.top + 34 - rect.top;
    else if (rect.bottom > box.bottom) scroll.scrollTop += rect.bottom - box.bottom;
  }

  // Moves the highlight to the line under the playhead. While playing, the table follows it.
  function setActive(id, follow = false) {
    state.activeId = id;
    for (const [lineId, row] of rows) row.tr.classList.toggle('is-active', lineId === id);
    if (follow) revealRow(rows.get(id));
  }

  // Brings the selected row back into view, for example after switching tabs
  function revealSelected() {
    revealRow(rows.get(state.selectedId));
  }

  return { el, update, setActive, revealSelected };
}
