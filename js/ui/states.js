// js/ui/states.js
// Shared empty, loading and error blocks, so every screen handles them the same way.
import { h } from './dom.js';
import { icon } from './icons.js';

// A friendly "nothing here yet" block with an optional button
export function emptyState({ iconName = 'film', title, text, action }) {
  return h('div', { class: 'state' },
    h('div', { class: 'state-icon' }, icon(iconName, 22)),
    h('h3', {}, title),
    text ? h('p', {}, text) : null,
    action || null);
}

// A red banner with a retry button
export function errorState({ message, onRetry }) {
  return h('div', { class: 'banner tone-bad', role: 'alert' },
    icon('alert', 18),
    h('div', { class: 'grow' }, h('strong', {}, 'Something went wrong. '), message),
    onRetry ? h('button', { class: 'btn sm', type: 'button', onclick: onRetry }, 'Try again') : null);
}

// Grey placeholder rows shown while data loads
export function skeletonRows(count = 3) {
  return h('div', { 'aria-busy': 'true', 'aria-label': 'Loading' },
    Array.from({ length: count }, () => h('div', { class: 'skeleton-row' })));
}

export function spinner(label = 'Loading') {
  return h('span', { class: 'spinner', role: 'status', 'aria-label': label });
}
