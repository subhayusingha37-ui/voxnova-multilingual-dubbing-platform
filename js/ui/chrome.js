// js/ui/chrome.js
// Controls in the top bar: breadcrumbs, navigation highlight, theme and the demo badge.
import { h } from './dom.js';
import { icon } from './icons.js';

const THEME_KEY = 'voxnova.theme';

// setCrumbs([{ label: 'Projects', href: '#/' }, { label: 'Shadows of Kolkata' }])
export function setCrumbs(items) {
  const nav = document.getElementById('crumbs');
  nav.replaceChildren(...items.map((item, i) => {
    const isLast = i === items.length - 1;
    const label = item.href && !isLast
      ? h('a', { href: item.href }, item.label)
      : h('span', { class: 'crumb-current', 'aria-current': isLast ? 'page' : null }, item.label);
    return h('span', { class: 'crumb' },
      i > 0 ? h('span', { class: 'crumb-sep', 'aria-hidden': 'true' }, '/') : null,
      label);
  }));
}

export function setActiveNav(name) {
  document.querySelectorAll('[data-nav]').forEach(link => {
    if (link.dataset.nav === name) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

export function setDocTitle(text) {
  document.title = text ? `${text} · Vox Nova` : 'Vox Nova';
}

export function setDemoMode(on) {
  document.getElementById('demoChip').hidden = !on;
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const button = document.getElementById('themeBtn');
  const next = theme === 'dark' ? 'light' : 'dark';
  button.replaceChildren(icon(theme === 'dark' ? 'sun' : 'moon', 16));
  button.setAttribute('aria-label', `Switch to ${next} theme`);
  button.title = `Switch to ${next} theme`;
}

// Remembers the choice between visits. Dark is the default.
export function initTheme() {
  applyTheme(localStorage.getItem(THEME_KEY) || 'dark');
  document.getElementById('themeBtn').onclick = () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem(THEME_KEY, next);
    applyTheme(next);
  };
}
