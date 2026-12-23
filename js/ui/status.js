// js/ui/status.js
// Coloured status badges. Every badge also has a text label,
// so colour is never the only way to read a status.
import { h } from './dom.js';
import { SEGMENT_STATUS, PROJECT_STATUS } from '../domain/constants.js';

// badge('review')                          → "Ready for review" in amber
// badge('processing', { label: 'Processing · Lip-sync 62%' })
// badge('in_review', { kind: 'project' })  → project-level status
export function badge(status, { kind = 'segment', label } = {}) {
  const map = kind === 'project' ? PROJECT_STATUS : SEGMENT_STATUS;
  const info = map[status] || { label: status, tone: 'muted' };
  return h('span', { class: `badge tone-${info.tone}` },
    h('span', { class: 'dot', 'aria-hidden': 'true' }),
    label || info.label);
}
