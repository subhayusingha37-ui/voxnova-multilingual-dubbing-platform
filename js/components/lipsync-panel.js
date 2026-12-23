// js/components/lipsync-panel.js
// The Lip-sync tab: how well each line's mouth movement matches the new speech.
// Re-run one line, or the whole segment, after a translation or timing change.
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { setValue } from '../ui/form.js';

const STATUS = {
  synced: { label: 'Synced', tone: 'ok' },
  warning: { label: 'Low confidence', tone: 'warn' },
  failed: { label: 'Failed', tone: 'bad' },
  off_screen: { label: 'Off screen', tone: 'muted' },
  pending: { label: 'Re-running', tone: 'info' }
};

// createLipsyncPanel({ onStrength, onRerun, onRerunSegment, onSelect })
//   onStrength(value)     the strength slider moved
//   onRerun(lineId)       re-run lip-sync for one line
//   onRerunSegment()      re-run lip-sync for the whole segment
//   onSelect(lineId)      a line's name was clicked
// update({ lines, speakers, strength, selectedId, readOnly }) shows the current values.
export function createLipsyncPanel({ onStrength, onRerun, onRerunSegment, onSelect }) {
  const state = { lines: [], speakers: [], strength: 70, selectedId: null, readOnly: false };

  const summary = h('div', { class: 'lip-summary' });
  const amountOut = h('output', { class: 'mono' });
  const amount = h('input', {
    class: 'range', type: 'range', min: '0', max: '100', step: '1', 'aria-label': 'Lip-sync strength',
    oninput: e => onStrength(Number(e.target.value))
  });
  const rerunAll = h('button', { class: 'btn sm', type: 'button', onclick: () => onRerunSegment() },
    icon('refresh', 14), 'Re-run lip-sync for this segment');
  const list = h('div', { class: 'lip-list' });

  const el = h('div', { class: 'insp-body', 'aria-label': 'Lip-sync settings' },
    h('section', { class: 'insp-section' }, h('h3', {}, 'Summary'), summary),
    h('section', { class: 'insp-section' },
      h('h3', {}, 'Strength'),
      h('div', { class: 'slider-row' }, h('span', { class: 'muted' }, 'Amount'), amount, amountOut),
      h('p', { class: 'insp-note' }, 'Higher values match the mouth more closely but can distort the face.'),
      rerunAll),
    h('section', { class: 'insp-section' }, h('h3', {}, 'Per line'), list));

  function update(next) {
    Object.assign(state, next);
    setValue(amount, state.strength);
    amountOut.textContent = String(amount.value);
    amount.disabled = state.readOnly;
    rerunAll.disabled = state.readOnly;

    const counts = {};
    state.lines.forEach(line => {
      const key = line.lipsync?.status || 'synced';
      counts[key] = (counts[key] || 0) + 1;
    });
    const badges = Object.entries(counts).map(([key, n]) => {
      const info = STATUS[key] || { label: key, tone: 'muted' };
      return h('span', { class: `badge tone-${info.tone}` }, `${info.label} ${n}`);
    });
    summary.replaceChildren(...(badges.length ? badges : [h('span', { class: 'muted' }, 'No lines yet')]));

    const sorted = [...state.lines].sort((a, b) => a.start - b.start);
    list.replaceChildren(...sorted.map((line, i) => lineRow(line, i)));
  }

  function lineRow(line, index) {
    const info = STATUS[line.lipsync?.status] || STATUS.synced;
    const confidence = line.lipsync?.confidence;
    const offset = line.lipsync?.offset_ms ?? 0;
    const speaker = state.speakers.find(s => s.id === line.speaker_id);
    return h('div', { class: `lip-row${line.id === state.selectedId ? ' is-selected' : ''}` },
      h('button', { class: 'btn ghost sm lip-name', type: 'button', onclick: () => onSelect(line.id) },
        `Line ${index + 1} · ${speaker ? speaker.name : ''}`),
      h('span', { class: `badge tone-${info.tone}` },
        confidence == null ? info.label : `${info.label} ${Math.round(confidence * 100)}%`),
      h('span', { class: 'meta mono' }, line.lipsync?.status === 'off_screen' ? '—' : `${offset > 0 ? '+' : ''}${offset} ms`),
      h('button', { class: 'btn sm', type: 'button', disabled: state.readOnly, onclick: () => onRerun(line.id) }, 'Re-run'));
  }

  return { el, update };
}
