// js/components/stepper.js
// The pipeline stepper shown in the Pipeline tab of the editor:
// Transcribe → Translate → Clone voice → Generate speech → Lip-sync → Mix sound → Human review → Approve
import { h } from '../ui/dom.js';
import { PIPELINE_STEPS } from '../domain/constants.js';
import { stepStates } from '../domain/rules.js';

const STATE_TEXT = { done: 'Done', active: 'Now', failed: 'Failed', pending: 'Next' };

// stepper(segment) returns an <ol>. Each step shows its state as text, not only as colour.
export function stepper(segment) {
  const states = stepStates(segment);
  return h('ol', { class: 'stepper', 'aria-label': 'Pipeline steps' },
    PIPELINE_STEPS.map((step, i) => {
      const state = states[step.key];
      const mark = state === 'done' ? '✓' : state === 'failed' ? '!' : String(i + 1);
      return h('li', {
        class: `step is-${state}`,
        'aria-current': state === 'active' ? 'step' : null
      },
        h('span', { class: 'step-dot', 'aria-hidden': 'true' }, mark),
        h('span', { class: 'step-label' }, step.label),
        h('span', { class: 'step-state' }, STATE_TEXT[state] || state));
    }));
}
