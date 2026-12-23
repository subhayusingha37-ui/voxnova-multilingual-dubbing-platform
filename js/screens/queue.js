// js/screens/queue.js
// Processing queue: live progress for each stage, the segments being worked on, and the errors.
import { api } from '../api/index.js';
import { CONFIG } from '../config.js';
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { ago, etaText, percent } from '../ui/format.js';
import { emptyState, errorState, skeletonRows } from '../ui/states.js';
import { setCrumbs, setDocTitle } from '../ui/chrome.js';
import { toast } from '../ui/toast.js';
import { AUTO_STAGES, QUEUE_STAGES } from '../domain/constants.js';

export function renderQueue(ctx) {
  setCrumbs([{ label: 'Queue' }]);
  setDocTitle('Queue');

  const state = {
    projects: [],
    projectId: ctx.query.project || null,
    live: null,
    error: null,
    loading: true,
    updated: null
  };

  const picker = h('select', {
    class: 'select', 'aria-label': 'Project', style: { maxWidth: '320px' },
    onchange: e => ctx.go(`/queue?project=${e.target.value}`)
  });
  const stampText = h('span', {}, 'Live');
  const stamp = h('span', { class: 'live' }, h('i', { class: 'live-dot', 'aria-hidden': 'true' }), stampText);
  const notice = h('div', { class: 'stack' });
  const stageBox = h('div', { class: 'stage-grid' });
  const body = h('div', { class: 'queue-layout' });

  ctx.root.append(h('div', { class: 'page' },
    h('div', { class: 'page-head' },
      h('div', {},
        h('h1', { class: 'page-title' }, 'Processing queue'),
        h('p', { class: 'page-sub' }, 'Every stage of the pipeline with real progress. Failed steps can be retried here.')),
      h('div', { class: 'page-actions' },
        h('label', { class: 'row' }, h('span', { class: 'muted' }, 'Project'), picker),
        stamp)),
    notice,
    stageBox,
    body));

  // Chooses the project to show: the one from the URL, or the first one with work in progress
  async function loadProjects() {
    const data = await api.listProjects();
    if (ctx.signal.aborted) return;
    state.projects = data.projects.filter(p => p.segments_total > 0);
    if (!state.projectId || !state.projects.some(p => p.id === state.projectId)) {
      const busy = state.projects.find(p => ['processing', 'needs_attention', 'in_review'].includes(p.status));
      state.projectId = (busy || state.projects[0] || {}).id || null;
    }
    picker.replaceChildren(...state.projects.map(p =>
      h('option', { value: p.id, selected: p.id === state.projectId }, p.title)));
  }

  async function refreshLive() {
    if (!state.projectId) {
      state.live = null;
      state.loading = false;
      draw();
      return;
    }
    try {
      const live = await api.getStatus(state.projectId);
      if (ctx.signal.aborted) return;
      state.live = live;
      state.updated = Date.now();
      state.error = null;
    } catch (err) {
      if (ctx.signal.aborted) return;
      state.error = err.message;
    }
    state.loading = false;
    draw();
  }

  function draw() {
    notice.replaceChildren(...(state.error ? [errorState({ message: state.error, onRetry: refreshLive })] : []));
    if (state.updated) stampText.textContent = `Updated ${ago(state.updated)}`;

    if (state.loading) {
      stageBox.replaceChildren(skeletonRows(2));
      body.replaceChildren();
      return;
    }
    if (!state.projectId || !state.live) {
      stageBox.replaceChildren(emptyState({
        iconName: 'clock',
        title: 'Nothing in the queue',
        text: 'Upload a movie to start the pipeline.',
        action: h('a', { class: 'btn primary', href: '#/projects/new' }, 'New project')
      }));
      body.replaceChildren();
      return;
    }
    drawStages(state.live);
    drawBody(state.live);
  }

  function drawStages(live) {
    stageBox.replaceChildren(...QUEUE_STAGES.map(stage => {
      const s = live.stages[stage.key] || { progress: 0, done: 0, total: 0, running: 0, eta_seconds: null };
      const failed = live.segments.some(seg => seg.status === 'failed' && stage.groups.includes(seg.error?.stage));
      const complete = s.total > 0 && s.done === s.total;
      const label = failed ? 'Needs attention' : complete ? 'Done' : s.running > 0 ? 'Running' : 'Queued';
      const tone = failed ? 'bad' : complete ? 'ok' : s.running > 0 ? 'info' : 'muted';
      const barTone = failed ? 'is-bad' : complete ? 'is-ok' : '';

      return h('div', { class: 'card stage-card' },
        h('div', { class: 'row space' },
          h('strong', {}, stage.label),
          h('span', { class: `badge tone-${tone}` }, label)),
        h('p', { class: 'meta' }, stage.hint),
        h('div', {
          class: `progress ${barTone}`, role: 'progressbar', 'aria-label': `${stage.label} progress`,
          'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(s.progress * 100))
        }, h('span', { style: { width: percent(s.progress) } })),
        h('div', { class: 'row space meta' },
          h('span', { class: 'mono' }, `${s.done} of ${s.total} done`),
          h('span', { class: 'mono' }, complete ? 'Complete' : `ETA ${etaText(s.eta_seconds)}`)));
    }));
  }

  function drawBody(live) {
    const active = live.segments.filter(s => s.status === 'processing');
    const failed = live.segments.filter(s => s.status === 'failed');

    body.replaceChildren(
      h('section', { class: 'card' },
        h('div', { class: 'card-head' }, h('h2', {}, `Running now (${active.length})`)),
        active.length
          ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' },
            h('thead', {}, h('tr', {}, ['Segment', 'Step', 'Progress', 'ETA'].map(t => h('th', { scope: 'col' }, t)))),
            h('tbody', {}, active.map(seg => h('tr', {},
              h('td', {}, `Segment ${seg.index}`),
              h('td', {}, stageLabel(seg.stage)),
              h('td', { style: { minWidth: '180px' } },
                h('div', { class: 'progress' }, h('span', { style: { width: percent(seg.progress) } })),
                h('span', { class: 'meta mono' }, percent(seg.progress))),
              h('td', { class: 'mono' }, etaText(seg.eta_seconds)))))))
          : h('p', { class: 'state muted' }, 'Nothing is running right now.')),
      h('section', { class: 'card' },
        h('div', { class: 'card-head' },
          h('h2', {}, `Errors (${failed.length})`),
          failed.length > 1 ? h('button', { class: 'btn sm', type: 'button', onclick: retryAll }, 'Retry all') : null),
        failed.length
          ? h('div', { class: 'err-list' }, failed.map(errorItem))
          : h('p', { class: 'state muted' }, 'No errors. Failed steps appear here with a Retry button.')));
  }

  function errorItem(seg) {
    return h('div', { class: 'err-item' },
      icon('alert', 18),
      h('div', { class: 'grow' },
        h('strong', {}, `Segment ${seg.index} failed at ${stageLabel(seg.error?.stage)}`),
        h('p', { class: 'meta' }, seg.error?.message || 'Unknown error')),
      h('button', { class: 'btn sm', type: 'button', onclick: () => retry(seg) },
        icon('retry', 14), 'Retry'));
  }

  async function retry(seg) {
    try {
      await api.regenerate(seg.id, { scope: 'segment', from_stage: seg.error?.stage || 'transcribe' });
      toast(`Segment ${seg.index} is queued again from ${stageLabel(seg.error?.stage)}.`, { tone: 'ok' });
      await refreshLive();
    } catch (err) {
      toast(err.message, { tone: 'bad' });
    }
  }

  async function retryAll() {
    const failed = state.live.segments.filter(s => s.status === 'failed');
    try {
      await Promise.all(failed.map(seg =>
        api.regenerate(seg.id, { scope: 'segment', from_stage: seg.error?.stage || 'transcribe' })));
      toast(`${failed.length} segments queued again.`, { tone: 'ok' });
      await refreshLive();
    } catch (err) {
      toast(err.message, { tone: 'bad' });
    }
  }

  function stageLabel(key) {
    return AUTO_STAGES.find(stage => stage.key === key)?.label || key || '—';
  }

  loadProjects()
    .then(refreshLive)
    .catch(err => {
      if (ctx.signal.aborted) return;
      state.error = err.message;
      state.loading = false;
      draw();
    });

  const timer = setInterval(() => { if (!ctx.signal.aborted) refreshLive(); }, CONFIG.POLL_MS);
  return () => clearInterval(timer);
}
