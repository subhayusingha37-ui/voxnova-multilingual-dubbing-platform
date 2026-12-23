// js/components/voice-panel.js
// The Voice tab: who speaks, which voice they use, and how it sounds.
// It also regenerates the selected line.
// Preview uses the browser's built-in speech, so it does not sound like the cloned voice.
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { setValue } from '../ui/form.js';
import { toast } from '../ui/toast.js';
import { clock } from '../ui/format.js';
import { LANG_TAGS } from '../domain/constants.js';

const SPEAKER_VARS = ['--spk-1', '--spk-2', '--spk-3', '--spk-4', '--spk-5', '--spk-6'];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// createVoicePanel({ onSpeakerEdit, onRegenerateLine, onReclone })
//   onSpeakerEdit(speakerId, patch, mergeKey)  a setting changed
//   onRegenerateLine(lineId)                   "Regenerate this line" was pressed
//   onReclone(speakerId)                       "Re-clone voice" was pressed
// update({ speakers, voices, line, lineNo, lang, readOnly }) shows the current values.
export function createVoicePanel({ onSpeakerEdit, onRegenerateLine, onReclone }) {
  const state = { speakers: [], voices: [], line: null, lineNo: 0, lang: 'en', readOnly: false };
  let speakerId = null;
  let followedLine = null;
  let voiceSig = '';
  let speakerSig = '';

  const lineBox = h('div', { class: 'selected-line', 'aria-live': 'polite' });
  const speakerSelect = h('select', {
    class: 'select', 'aria-label': 'Speaker',
    onchange: e => { speakerId = e.target.value; draw(); }
  });
  const dot = h('span', { class: 'spk-dot', 'aria-hidden': 'true' });
  const nameInput = h('input', {
    class: 'input', 'aria-label': 'Speaker name', oninput: e => edit('name', e.target.value)
  });
  const voiceSelect = h('select', {
    class: 'select', 'aria-label': 'Voice', onchange: e => edit('voice_id', e.target.value)
  });
  const pitch = slider('Pitch', 'pitch', { min: -6, max: 6, step: 1, fmt: v => `${v > 0 ? '+' : ''}${v} st` });
  const speed = slider('Speed', 'speed', { min: 0.7, max: 1.3, step: 0.05, fmt: v => `${Number(v).toFixed(2)}×` });
  const intensity = slider('Intensity', 'intensity', { min: 0, max: 100, step: 1, fmt: v => `${v}%` });
  const sampleText = h('span', {});
  const qualityBar = h('span', {});
  const quality = h('div', { class: 'progress', role: 'progressbar', 'aria-label': 'Clone quality' }, qualityBar);
  const previewBtn = h('button', { class: 'btn sm', type: 'button', onclick: preview },
    icon('volume', 14), 'Preview');
  const recloneBtn = h('button', {
    class: 'btn sm', type: 'button', onclick: () => { if (speakerId) onReclone(speakerId); }
  }, icon('refresh', 14), 'Re-clone voice');
  const regenBtn = h('button', {
    class: 'btn primary block', type: 'button', onclick: () => { if (state.line) onRegenerateLine(state.line.id); }
  }, icon('refresh', 14), 'Regenerate this line');

  const card = h('div', { class: 'voice-card' },
    h('div', { class: 'voice-head' }, dot, nameInput),
    h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Voice'), voiceSelect),
    pitch.row, speed.row, intensity.row,
    h('div', { class: 'sample-row' }, sampleText, quality),
    h('div', { class: 'row wrap' }, previewBtn, recloneBtn));

  const el = h('div', { class: 'insp-body', 'aria-label': 'Voice settings' },
    h('section', { class: 'insp-section' }, h('h3', {}, 'Selected line'), lineBox),
    h('section', { class: 'insp-section' }, h('h3', {}, 'Speaker'), speakerSelect, card),
    h('section', { class: 'insp-section' }, regenBtn,
      h('p', { class: 'insp-note' }, 'Creates new speech for the selected line only. Other lines stay as they are.')));

  // A slider with a readout. draw() sets its value.
  function slider(label, field, { min, max, step, fmt }) {
    const out = h('output', { class: 'mono' });
    const input = h('input', {
      class: 'range', type: 'range', min: String(min), max: String(max), step: String(step),
      'aria-label': label, oninput: e => edit(field, Number(e.target.value))
    });
    return { input, out, fmt, row: h('div', { class: 'slider-row' }, h('span', { class: 'muted' }, label), input, out) };
  }

  const currentSpeaker = () => state.speakers.find(s => s.id === speakerId) || null;

  // Sends one change for the speaker on screen. Repeated changes to one setting merge into one undo step.
  function edit(field, value) {
    const speaker = currentSpeaker();
    if (speaker && !state.readOnly) onSpeakerEdit(speaker.id, { [field]: value }, `spk:${speaker.id}:${field}`);
  }

  function update(next) {
    Object.assign(state, next);
    const lineId = state.line ? state.line.id : null;
    if (lineId !== followedLine) {
      followedLine = lineId;
      if (state.line) speakerId = state.line.speaker_id;
    }
    if (!state.speakers.some(s => s.id === speakerId)) {
      speakerId = state.speakers.length ? state.speakers[0].id : null;
    }

    const voiceKey = state.voices.map(v => v.id).join('|');
    if (voiceKey !== voiceSig) {
      voiceSig = voiceKey;
      voiceSelect.replaceChildren(...state.voices.map(v =>
        h('option', { value: v.id }, `${v.name} · ${v.gender}, ${v.style}`)));
    }
    const speakerKey = state.speakers.map(s => `${s.id}:${s.name}`).join('|');
    if (speakerKey !== speakerSig) {
      speakerSig = speakerKey;
      speakerSelect.replaceChildren(...state.speakers.map(s => h('option', { value: s.id }, s.name)));
    }
    draw();
  }

  // Shows the speaker on screen. A control the user is using is left alone (setValue).
  function draw() {
    const speaker = currentSpeaker();
    const index = state.speakers.findIndex(s => s.id === speakerId);
    const ro = state.readOnly;

    lineBox.replaceChildren(...lineContent());
    speakerSelect.value = speakerId || '';
    card.hidden = !speaker;
    if (speaker) {
      const cloneQuality = Math.round((speaker.clone_quality || 0) * 100);
      dot.style.background = `var(${SPEAKER_VARS[Math.max(0, index) % SPEAKER_VARS.length]})`;
      setValue(nameInput, speaker.name);
      setValue(voiceSelect, speaker.voice_id);
      setSlider(pitch, speaker.pitch);
      setSlider(speed, speaker.speed);
      setSlider(intensity, speaker.intensity);
      sampleText.textContent = `Clone sample ${Number(speaker.sample_seconds || 0).toFixed(1)} s · quality ${cloneQuality}%`;
      qualityBar.style.width = `${cloneQuality}%`;
    }
    [nameInput, voiceSelect, pitch.input, speed.input, intensity.input, recloneBtn].forEach(control => {
      control.disabled = ro;
    });
    regenBtn.disabled = ro || !state.line;
  }

  function setSlider(s, value) {
    setValue(s.input, value);
    s.out.textContent = s.fmt(Number(s.input.value));
  }

  function lineContent() {
    const line = state.line;
    if (!line) return [h('p', {}, 'Click a line in the transcript or on the timeline to see its speaker and voice here.')];
    return [
      h('strong', {}, `Line ${state.lineNo} · ${clock(line.start)} → ${clock(line.end)}`),
      h('p', {}, line.translated_text || 'No translation yet.')
    ];
  }

  // Reads the translated line aloud with the browser's own voice, so the pitch and speed can be heard
  function preview() {
    const speaker = currentSpeaker();
    const text = state.line ? state.line.translated_text : '';
    if (!speaker || !text) {
      toast('Select a line with a translation to preview.', { tone: 'warn' });
      return;
    }
    if (!('speechSynthesis' in window)) {
      toast('This browser has no built-in speech for previews.', { tone: 'warn' });
      return;
    }
    speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = LANG_TAGS[state.lang] || 'en-US';
    utterance.rate = clamp(speaker.speed || 1, 0.5, 2);
    utterance.pitch = clamp(1 + (speaker.pitch || 0) / 12, 0, 2);
    speechSynthesis.speak(utterance);
  }

  function destroy() {
    if ('speechSynthesis' in window) speechSynthesis.cancel();
  }

  return { el, update, destroy };
}
