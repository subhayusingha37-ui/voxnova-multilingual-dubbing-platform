// js/screens/dashboard.js
// Projects list: every movie being dubbed, with its languages, progress and status.
import { api } from '../api/index.js';
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { badge } from '../ui/status.js';
import { ago, percent } from '../ui/format.js';
import { emptyState, errorState, skeletonRows } from '../ui/states.js';
import { setCrumbs, setDocTitle } from '../ui/chrome.js';

// Each filter keeps the projects whose status passes its test
const FILTERS = {
  all: { label: 'All', test: () => true },
  active: { label: 'In progress', test: p => ['uploading', 'segmenting', 'processing', 'in_review'].includes(p.status) },
  attention: { label: 'Needs attention', test: p => p.status === 'needs_attention' },
  done: { label: 'Ready or exported', test: p => ['ready_to_export', 'exporting', 'completed'].includes(p.status) }
};

export function renderDashboard(ctx) {
  setCrumbs([{ label: 'Projects' }]);
  setDocTitle('Projects');

  const state = { projects: [], filter: 'all', query: '', loading: true, error: null };
  const filterButtons = {};

  const search = h('input', {
    class: 'input search-input',
    type: 'search',
    placeholder: 'Search by title',
    'aria-label': 'Search projects',
    oninput: e => {
      state.query = e.target.value.trim().toLowerCase();
      draw();
    }
  });

  const filterGroup = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Filter by status' },
    Object.entries(FILTERS).map(([key, f]) => {
      const button = h('button', {
        type: 'button',
        onclick: () => { state.filter = key; draw(); }
      }, f.label);
      filterButtons[key] = button;
      return button;
    }));

  const kpis = h('div', { class: 'kpis' });
  const list = h('div', { class: 'stack' });

  ctx.root.append(h('div', { class: 'page' },
    h('div', { class: 'page-head' },
      h('div', {},
        h('h1', { class: 'page-title' }, 'Projects'),
        h('p', { class: 'page-sub' }, 'Each movie is split into 5-minute segments that you review in order.')),
      h('div', { class: 'page-actions' },
        h('a', { class: 'btn primary', href: '#/projects/new' }, icon('plus', 14), 'New project'))),
    kpis,
    h('div', { class: 'toolbar' }, search, filterGroup),
    list));

  function draw() {
    Object.entries(filterButtons).forEach(([key, button]) => {
      button.setAttribute('aria-pressed', String(key === state.filter));
    });
    drawKpis();
    drawList();
  }

  function drawKpis() {
    const all = state.projects;
    const sum = fn => all.reduce((total, p) => total + fn(p), 0);
    const tiles = [
      ['Projects', all.length, 'movies in the workspace'],
      ['Waiting for review', sum(p => p.counts.review + p.counts.editing), 'segments ready for an editor'],
      ['Processing now', sum(p => p.counts.processing), 'segments in the pipeline'],
      ['Needs attention', all.filter(p => p.status === 'needs_attention').length, 'projects with a failed step']
    ];
    kpis.replaceChildren(...tiles.map(([label, value, note]) => h('div', { class: 'kpi' },
      h('div', { class: 'kpi-label' }, label),
      h('div', { class: 'kpi-value mono' }, state.loading && !all.length ? '—' : String(value)),
      h('div', { class: 'kpi-sub' }, note))));
  }

  function drawList() {
    if (state.loading && !state.projects.length) {
      list.replaceChildren(skeletonRows(3));
      return;
    }
    if (state.error) {
      list.replaceChildren(errorState({ message: state.error, onRetry: () => load() }));
      return;
    }
    if (!state.projects.length) {
      list.replaceChildren(emptyState({
        iconName: 'film',
        title: 'No projects yet',
        text: 'Create a project to upload a feature film. It is split into segments that you review one by one.',
        action: h('a', { class: 'btn primary', href: '#/projects/new' }, 'New project')
      }));
      return;
    }

    const visible = state.projects.filter(p =>
      FILTERS[state.filter].test(p) && p.title.toLowerCase().includes(state.query));
    if (!visible.length) {
      list.replaceChildren(h('p', { class: 'state muted' }, 'No projects match this filter.'));
      return;
    }

    list.replaceChildren(h('div', { class: 'table-wrap' },
      h('table', { class: 'table' },
        h('thead', {}, h('tr', {},
          ['Project', 'Languages', 'Progress', 'Status', 'Updated'].map(t => h('th', { scope: 'col' }, t)))),
        h('tbody', {}, visible.map(projectRow)))));
  }

  function projectRow(p) {
    const approvedShare = p.segments_total ? p.segments_approved / p.segments_total : 0;
    let progress;
    if (p.status === 'uploading') {
      progress = h('div', { class: 'progress-cell' },
        h('div', { class: 'progress' }, h('span', { style: { width: percent(p.upload_progress) } })),
        h('span', { class: 'meta' }, `Upload ${percent(p.upload_progress)}`));
    } else if (!p.segments_total) {
      progress = h('span', { class: 'muted' }, 'Not split yet');
    } else {
      progress = h('div', { class: 'progress-cell' },
        h('div', { class: `progress ${approvedShare >= 1 ? 'is-ok' : ''}` },
          h('span', { style: { width: percent(approvedShare) } })),
        h('span', { class: 'meta mono' }, `${p.segments_approved} of ${p.segments_total} approved · ${percent(approvedShare)}`));
    }

    const languages = h('div', { class: 'lang-pair' },
      h('span', { class: 'code' }, p.source_language.toUpperCase()),
      ' → ',
      p.target_languages.map(code => h('span', { class: 'code' }, code.toUpperCase())));

    return h('tr', {
      class: 'clickable',
      onclick: e => { if (!e.target.closest('a')) ctx.go(`/projects/${p.id}`); }
    },
      h('td', {},
        h('a', { class: 'title', href: `#/projects/${p.id}` }, p.title),
        h('div', { class: 'meta mono' }, p.id)),
      h('td', {}, languages),
      h('td', { style: { minWidth: '240px' } }, progress),
      h('td', {}, badge(p.status, {
        kind: 'project',
        label: p.status === 'uploading' ? `Uploading ${percent(p.upload_progress)}` : undefined
      })),
      h('td', { class: 'muted' }, ago(p.updated_at)));
  }

  // quiet = true refreshes in the background without showing the loading rows
  async function load(quiet = false) {
    if (!quiet) {
      state.loading = true;
      state.error = null;
      draw();
    }
    try {
      const data = await api.listProjects();
      if (ctx.signal.aborted) return;
      state.projects = data.projects;
      state.error = null;
    } catch (err) {
      if (ctx.signal.aborted) return;
      state.error = err.message;
    }
    state.loading = false;
    draw();
  }

  load();
  const timer = setInterval(() => load(true), 5000);
  return () => clearInterval(timer);
}
