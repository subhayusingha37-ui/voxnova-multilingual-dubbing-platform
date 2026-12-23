// js/components/sound-panel.js
// The Sound tab: levels for dialogue, music and effects, ducking and loudness.
// The meters show the level setting. They are not measured from the audio.
import { h } from '../ui/dom.js';
import { setValue } from '../ui/form.js';

const LEVELS = [
  { key: 'dialogue_db', label: 'Dialogue', min: -30, max: 6 },
  { key: 'music_db', label: 'Music', min: -40, max: 6, mute: 'music_muted' },
  { key: 'effects_db', label: 'Effects', min: -40, max: 6, mute: 'effects_muted' }
];
const LOUDNESS = [
  { value: -23, label: '−23 LUFS · broadcast' },
  { value: -16, label: '−16 LUFS · streaming' }
];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// createSoundPanel({ onMix })   onMix(patch, mergeKey) a setting changed
// update({ mix, readOnly }) shows the current values.
export function createSoundPanel({ onMix }) {
  const state = { mix: null, readOnly: false };
  const controls = [];

  const strips = LEVELS.map(def => {
    const input = h('input', {
      class: 'range', type: 'range', min: String(def.min), max: String(def.max), step: '1',
      'aria-label': `${def.label} level`,
      oninput: e => onMix({ [def.key]: Number(e.target.value) }, `mix:${def.key}`)
    });
    const out = h('output', { class: 'mono' });
    const meter = h('span', {});
    const mute = def.mute
      ? h('input', { type: 'checkbox', onchange: e => onMix({ [def.mute]: e.target.checked }) })
      : null;
    controls.push(input);
    if (mute) controls.push(mute);
    return {
      def, input, out, meter, mute,
      root: h('div', { class: 'mix-strip' },
        h('div', { class: 'mix-label' }, h('span', {}, def.label), mute ? h('label', { class: 'check' }, mute, 'Mute') : null),
        input,
        out,
        h('div', { class: 'meter', 'aria-hidden': 'true' }, meter))
    };
  });

  const duck = h('input', { type: 'checkbox', onchange: e => onMix({ duck_enabled: e.target.checked }) });
  const duckAmount = h('input', {
    class: 'range', type: 'range', min: '0', max: '100', step: '5', 'aria-label': 'Ducking amount',
    oninput: e => onMix({ duck_amount: Number(e.target.value) }, 'mix:duck_amount')
  });
  const duckOut = h('output', { class: 'mono' });
  const loudness = h('select', {
    class: 'select', 'aria-label': 'Loudness target',
    onchange: e => onMix({ loudness_target: Number(e.target.value) })
  }, LOUDNESS.map(option => h('option', { value: option.value }, option.label)));
  controls.push(duck, duckAmount, loudness);

  const el = h('div', { class: 'insp-body', 'aria-label': 'Sound mix' },
    h('section', { class: 'insp-section' }, h('h3', {}, 'Levels'), strips.map(strip => strip.root)),
    h('section', { class: 'insp-section' }, h('h3', {}, 'Ducking'),
      h('label', { class: 'check' }, duck, 'Lower the music while people speak'),
      h('div', { class: 'slider-row' }, h('span', { class: 'muted' }, 'Amount'), duckAmount, duckOut)),
    h('section', { class: 'insp-section' }, h('h3', {}, 'Output'),
      h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Loudness'), loudness),
      h('p', { class: 'insp-note' }, 'The meters show the level setting, not a measurement of the audio.')));

  function update(next) {
    Object.assign(state, next);
    const mix = state.mix;
    if (!mix) return;
    strips.forEach(strip => {
      const muted = strip.def.mute ? Boolean(mix[strip.def.mute]) : false;
      setValue(strip.input, mix[strip.def.key]);
      strip.out.textContent = `${strip.input.value} dB`;
      if (strip.mute) strip.mute.checked = muted;
      const span = strip.def.max - strip.def.min;
      const level = muted ? 0 : clamp(((Number(strip.input.value) - strip.def.min) / span) * 100, 0, 100);
      strip.meter.style.width = `${Math.round(level)}%`;
    });
    duck.checked = Boolean(mix.duck_enabled);
    setValue(duckAmount, mix.duck_amount);
    duckOut.textContent = `${duckAmount.value}%`;
    setValue(loudness, mix.loudness_target);
    controls.forEach(control => { control.disabled = state.readOnly; });
  }

  return { el, update };
}
