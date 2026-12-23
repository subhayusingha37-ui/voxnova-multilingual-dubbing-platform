// js/screens/project-overview.js
// Project overview: every segment as a card, in order, with overall progress.
// Only the next unapproved segment opens for review. Approved segments can be viewed.
import { api } from '../api/index.js';
import { CONFIG } from '../config.js';
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { badge } from '../ui/status.js';
import { etaText, hms, percent } from '../ui/format.js';
import { emptyState, errorState, skeletonRows } from '../ui/states.js';
import { setCrumbs, setDocTitle } from '../ui/chrome.js';
import { toast } from '../ui/toast.js';
import { openDialog } from '../ui/dialog.js';
import { AUTO_STAGES, LANGUAGES, SEGMENT_STATUS } from '../domain/constants.js';
import { canOpen, nextSegment } from '../domain/rules.js';

const COLORS = {
  waiting: 'var(--muted)',
  processing: 'var(--info)',
  review: 'var(--warn)',
  editing: 'var(--violet)',
  approved: 'var(--ok)',
  failed: 'var(--bad)'
};

const FILTERS = {
  all: { label: 'All', test: () => true },
  review: { label: 'Needs review', test: s => s.status === 'review' || s.status === 'editing' },
  processing: { label: 'Processing', test: s => s.status === 'processing' || s.status === 'waiting' },
  approved: { label: 'Approved', test: s => s.status === 'approved' },
  failed: { label: 'Failed', test: s => s.status === 'failed' }
};

export function renderOverview(ctx) {
  const id = ctx.params.id;
  const state = { project: null, segments: [], counts: null, stages: null, filter: 'all', error: null, loading: true };
  const filterButtons = {};

  const notice = h('div', { class: 'stack' });
  const head = h('div', { class: 'page-head' });
  const summary = h('div', {});
  const filterBar = h('div', { class: 'segmented', role: 'group', 'aria-label': 'Filter segments' },
    Object.entries(FILTERS).map(([key, f]) => {
      const button = h('button', { type: 'button', onclick: () => { state.filter = key; draw(); } }, f.label);
      filterButtons[key] = button;
      return button;
    }));
  const timeline = h('div', { class: 'seg-row', role: 'group', 'aria-label': 'Segments in order' });

  ctx.root.append(h('div', { class: 'page' }, notice, head, summary, filterBar, timeline));

  // Reads the segment list once, then keeps the live status fresh
  async function load() {
    try {
      const data = await api.getProjectSegments(id);
      if (ctx.signal.aborted) return;
      state.project = data.project;
      state.segments = data.segments;
      state.error = null;
      setCrumbs([{ label: 'Projects', href: '#/' }, { label: data.project.title }]);
      setDocTitle(data.project.title);
    } catch (err) {
      if (ctx.signal.aborted) return;
      state.error = err.message;
    }
    state.loading = false;
    await refreshStatus();
    if (!ctx.signal.aborted) draw();
  }

  // Merges the live status (progress, errors, ETA) into the segment list
  async function refreshStatus() {
    if (!state.project) return;
    try {
      const live = await api.getStatus(id);
      if (ctx.signal.aborted) return;
      const byId = new Map(live.segments.map(s => [s.id, s]));
      state.segments = state.segments.map(seg => ({ ...seg, ...byId.get(seg.id) }));
      state.project = { ...state.project, status: live.status };
      state.counts = live.counts;
      state.stages = live.stages;
    } catch (err) {
      if (!ctx.signal.aborted) state.error = err.message;
    }
  }

  let polling = false;
  async function poll() {
    if (polling || ctx.signal.aborted) return;
    polling = true;
    await refreshStatus();
    polling = false;
    if (!ctx.signal.aborted) draw();
  }

  function draw() {
    notice.replaceChildren(...noticeItems());
    Object.entries(filterButtons).forEach(([key, button]) => {
      button.setAttribute('aria-pressed', String(key === state.filter));
    });

    if (!state.project) {
      head.replaceChildren();
      summary.replaceChildren(state.loading ? skeletonRows(2) : h('span'));
      timeline.replaceChildren();
      return;
    }
    drawHead();
    drawSummary();
    drawTimeline();
  }

  function noticeItems() {
    const items = [];
    if (state.error) items.push(errorState({ message: state.error, onRetry: load }));
    const p = state.project;
    if (!p) return items;

    if (p.status === 'uploading') {
      const seg = state.segments.length;
      items.push(banner('info', `The upload is not finished. Open New project and choose the same file to resume.`));
      if (seg) items.push(banner('info', 'Segments will appear once the upload is complete.'));
    } else if (p.status === 'segmenting') {
      items.push(banner('info', 'Splitting the movie into segments. This page updates by itself.'));
    } else if (p.error && p.status === 'needs_attention') {
      items.push(banner('bad', p.error));
    }

    const failed = state.segments.filter(s => s.status === 'failed').length;
    if (failed) {
      items.push(banner('bad', `${failed} segment${failed > 1 ? 's' : ''} failed. Retry from the Queue.`,
        h('a', { class: 'btn sm', href: `#/queue?project=${id}` }, 'Open queue')));
    }
    return items;
  }

  function drawHead() {
    const project = state.project;
    const total = state.segments.length;
    const approved = state.segments.filter(s => s.status === 'approved').length;
    const next = nextSegment(state.segments);
    const allApproved = total > 0 && approved === total;
    const targets = project.target_languages.map(code => LANGUAGES[code]).join(', ');

    head.replaceChildren(
      h('div', {},
        h('h1', { class: 'page-title' }, project.title),
        h('p', { class: 'page-sub' },
          `${LANGUAGES[project.source_language]} → ${targets} · ${hms(project.duration_seconds)} · `
          + `${total || '—'} segments of ${project.segment_minutes} min`),
        h('div', { class: 'row head-badges' }, badge(project.status, { kind: 'project' }))),
      h('div', { class: 'page-actions' },
        h('button', { class: 'btn', type: 'button', onclick: openCastDialog },
          icon('users', 14), 'Cast & glossary'),
        h('a', { class: 'btn', href: `#/projects/${id}/qa` },
          icon('activity', 14), 'QA dashboard'),
        next ? h('button', { class: 'btn primary', type: 'button', onclick: () => openSegment(next) },
          `Open segment ${next.index}`, icon('arrow', 14)) : null,
        h('button', {
          class: 'btn', type: 'button', disabled: !allApproved,
          title: allApproved ? 'Merge the approved segments into the final movie' : `Approve all ${total} segments to unlock`,
          onclick: () => ctx.go(`/projects/${id}/export`)
        }, icon('download', 14), 'Merge & export')));
  }

  // ----- Cast sheet and glossary dialog -----

  function castRow(character, index) {
    return h('div', { class: 'cast-row', 'data-cast-id': character.id || `spk-${index + 1}` },
      h('div', { class: 'cast-label' },
        h('span', { class: 'code' }, `SPK ${index + 1}`),
        h('span', { class: 'meta' }, `Speaker ${index + 1}`)),
      h('input', {
        class: 'input', 'data-cast-field': 'name', maxlength: 60,
        value: character.name || '', placeholder: `Speaker ${index + 1}`,
        'aria-label': `Speaker ${index + 1} name`
      }),
      h('input', {
        class: 'input', 'data-cast-field': 'description', maxlength: 400,
        value: character.description || '', placeholder: 'Role, age, tone of voice…',
        'aria-label': `Speaker ${index + 1} description`
      }),
      h('input', {
        class: 'input', 'data-cast-field': 'notes', maxlength: 400,
        value: character.notes || '', placeholder: 'Pronunciation or delivery notes',
        'aria-label': `Speaker ${index + 1} notes`
      }));
  }

  function glossaryRow(entry = {}) {
    const targets = state.project?.target_languages || [];
    const languageSelect = h('select', {
      class: 'select', 'data-gloss-field': 'language', 'aria-label': 'Glossary term language'
    },
      h('option', { value: '' }, 'Any language'),
      targets.map(code => h('option', { value: code, selected: entry.language === code }, LANGUAGES[code] || code)));
    languageSelect.value = entry.language || '';
    const row = h('div', { class: 'gloss-row' },
      h('input', {
        class: 'input', 'data-gloss-field': 'source', maxlength: 120,
        value: entry.source || '', placeholder: 'Source term (e.g. Kolkata)', 'aria-label': 'Source term'
      }),
      h('input', {
        class: 'input', 'data-gloss-field': 'target', maxlength: 160,
        value: entry.target || '', placeholder: 'Preferred translation', 'aria-label': 'Preferred translation'
      }),
      languageSelect,
      h('input', {
        class: 'input', 'data-gloss-field': 'note', maxlength: 200,
        value: entry.note || '', placeholder: 'Note (optional)', 'aria-label': 'Glossary note'
      }),
      h('button', {
        class: 'btn sm danger icon', type: 'button', 'aria-label': 'Remove term', title: 'Remove term',
        onclick: () => row.remove()
      }, icon('trash', 14)));
    return row;
  }

  async function openCastDialog() {
    const project = state.project;
    if (!project) return;
    const count = Math.max(1, Math.min(12, Number(project.speaker_count) || 3));
    const cast = Array.isArray(project.characters) && project.characters.length
      ? project.characters
      : Array.from({ length: count }, (_, i) => ({
          id: `spk-${i + 1}`, name: `Speaker ${i + 1}`, description: '', notes: ''
        }));
    const glossary = Array.isArray(project.glossary) ? project.glossary : [];
    const castBox = h('div', { class: 'stack' }, cast.map(castRow));
    const glossBox = h('div', { class: 'stack' }, glossary.map(glossaryRow));

    const body = h('div', { class: 'stack-lg dialog-scroll' },
      h('section', { class: 'stack' },
        h('div', { class: 'row space wrap' },
          h('h3', { class: 'section-title' }, icon('users', 16), 'Cast sheet'),
          h('span', { class: 'hint' }, `${cast.length} speaker${cast.length === 1 ? '' : 's'} in this project`)),
        castBox),
      h('section', { class: 'stack' },
        h('div', { class: 'row space wrap' },
          h('h3', { class: 'section-title' }, icon('book', 16), 'Glossary'),
          h('span', { class: 'hint' }, 'Protected names and phrases for translation and speech')),
        glossBox,
        h('p', { class: 'hint' },
          'Use the exact source term from the film and the wording you want in the target language. '
          + 'Leave the language on "Any language" to apply a term everywhere.'),
        h('div', { class: 'row' },
          h('button', {
            class: 'btn sm', type: 'button',
            onclick: () => {
              const row = glossaryRow();
              glossBox.append(row);
              row.querySelector('input')?.focus();
            }
          }, icon('plus', 14), 'Add term'))));

    const { action, values } = await openDialog({
      title: 'Cast & glossary',
      body,
      size: 'lg',
      actions: [
        { label: 'Cancel', value: 'cancel' },
        { label: 'Save changes', value: 'save', primary: true }
      ],
      collect: dialog => ({
        characters: [...dialog.querySelectorAll('[data-cast-id]')].map(row => ({
          id: row.dataset.castId,
          name: row.querySelector('[data-cast-field="name"]').value,
          description: row.querySelector('[data-cast-field="description"]').value,
          notes: row.querySelector('[data-cast-field="notes"]').value
        })),
        glossary: [...dialog.querySelectorAll('.gloss-row')].map(row => ({
          source: row.querySelector('[data-gloss-field="source"]').value,
          target: row.querySelector('[data-gloss-field="target"]').value,
          language: row.querySelector('[data-gloss-field="language"]').value,
          note: row.querySelector('[data-gloss-field="note"]').value
        }))
      })
    });
    if (action !== 'save' || !values || ctx.signal.aborted) return;
    try {
      const [savedCast, savedGloss] = await Promise.all([
        api.saveCharacters(id, values.characters),
        api.saveGlossary(id, values.glossary)
      ]);
      if (ctx.signal.aborted) return;
      state.project = {
        ...state.project,
        characters: savedCast.characters,
        glossary: savedGloss.glossary
      };
      toast('Cast sheet and glossary saved.', { tone: 'ok' });
    } catch (err) {
      if (!ctx.signal.aborted) toast(err.message || 'The cast sheet could not be saved.', { tone: 'bad' });
    }
  }

  function drawSummary() {
    const total = state.segments.length;
    const approved = state.segments.filter(s => s.status === 'approved').length;
    const counts = Object.fromEntries(Object.keys(COLORS).map(key => [key, state.segments.filter(s => s.status === key).length]));
    const remaining = state.stages ? Math.max(0, ...Object.values(state.stages).map(s => s.eta_seconds || 0)) : 0;
    const working = counts.processing + counts.waiting > 0;

    summary.replaceChildren(h('div', { class: 'card ov-summary' },
      h('div', { class: 'ov-top' },
        h('div', {},
          h('div', { class: 'kpi-value mono' }, `${approved} of ${total}`),
          h('div', { class: 'muted' }, 'segments approved')),
        h('div', { class: 'ov-percent mono' }, percent(total ? approved / total : 0)),
        h('div', { class: 'ov-eta muted' },
          working && remaining ? `Pipeline finishes in about ${etaText(remaining)}` : 'Pipeline is idle')),
      h('div', { class: 'stacked', role: 'img', 'aria-label': 'Segments by status' },
        Object.keys(COLORS).map(key => counts[key]
          ? h('span', { style: { flex: String(counts[key]), background: COLORS[key] }, title: `${SEGMENT_STATUS[key].label}: ${counts[key]}` })
          : null)),
      h('div', { class: 'legend' },
        Object.keys(COLORS).filter(key => counts[key]).map(key => h('span', { class: 'legend-item' },
          h('i', { class: 'legend-dot', style: { background: COLORS[key] } }),
          `${SEGMENT_STATUS[key].label} ${counts[key]}`))),
      h('div', { class: 'minimap', 'aria-label': 'Whole movie at a glance' },
        state.segments.map(seg => h('button', {
          type: 'button',
          class: 'mm-cell',
          style: { background: COLORS[seg.status] },
          title: `Segment ${seg.index}: ${SEGMENT_STATUS[seg.status].label}`,
          'aria-label': `Go to segment ${seg.index}`,
          onclick: () => document.querySelector(`[data-seg="${seg.id}"]`)
            ?.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' })
        })))));
  }

  function drawTimeline() {
    if (!state.segments.length) {
      timeline.replaceChildren(emptyState({
        iconName: 'clock', title: 'Preparing segments',
        text: 'The movie is still being split. This page updates by itself.'
      }));
      return;
    }
    const next = nextSegment(state.segments);
    const visible = state.segments.filter(FILTERS[state.filter].test);
    if (!visible.length) {
      timeline.replaceChildren(h('p', { class: 'state muted' }, 'No segments match this filter.'));
      return;
    }
    timeline.replaceChildren(...visible.map(seg => segmentCard(seg, next)));
  }

  function segmentCard(seg, next) {
    const isNext = next?.id === seg.id;
    const openable = canOpen(seg, next);
    const stageText = seg.status === 'processing' && seg.stage ? `${stageLabel(seg.stage)} ${percent(seg.progress)}` : undefined;

    return h('button', {
      type: 'button',
      class: `seg-card is-${seg.status}${isNext ? ' is-next' : ''}${openable ? '' : ' is-locked'}`,
      'data-seg': seg.id,
      'aria-label': `Segment ${seg.index}, ${SEGMENT_STATUS[seg.status].label}, `
        + `${hms(seg.start)} to ${hms(seg.end)}${isNext ? ', next to review' : ''}${openable ? '' : ', locked'}`,
      onclick: () => onCardClick(seg, next, openable)
    },
      h('div', { class: 'seg-top' },
        h('span', { class: 'seg-no' }, `Segment ${seg.index}`),
        openable ? null : icon('lock', 13)),
      h('div', { class: 'seg-time mono' }, `${hms(seg.start)} – ${hms(seg.end)}`),
      badge(seg.status, { label: stageText }),
      seg.status === 'processing'
        ? h('div', { class: 'progress seg-bar' }, h('span', { style: { width: percent(seg.progress) } }))
        : null,
      h('div', { class: 'seg-foot' }, footText(seg, next, openable)));
  }

  function footText(seg, next, openable) {
    if (seg.status === 'failed') return seg.error?.message || 'Failed';
    if (seg.status === 'waiting') return 'Queued in the pipeline';
    if (seg.status === 'processing') return `ETA ${etaText(seg.eta_seconds)}`;
    if (!openable) return `Locked until segment ${next?.index} is approved`;
    return `${seg.lines_count} lines · ${seg.warnings_count} warnings`;
  }

  function onCardClick(seg, next, openable) {
    if (openable) {
      openSegment(seg);
      return;
    }
    if (seg.status === 'failed') {
      toast(`Segment ${seg.index} failed. Retry it from the Queue.`, {
        tone: 'warn',
        action: { label: 'Open queue', onClick: () => ctx.go(`/queue?project=${id}`) }
      });
    } else if (seg.status === 'processing' || seg.status === 'waiting') {
      toast(`Segment ${seg.index} is still in the pipeline. It opens for review when it is ready.`);
    } else {
      toast(`Locked. Approve segment ${next.index} first.`, { tone: 'warn' });
    }
  }

  function openSegment(seg) {
    ctx.go(`/segments/${seg.id}`);
  }

  function stageLabel(key) {
    return AUTO_STAGES.find(stage => stage.key === key)?.label || key;
  }

  load();
  const timer = setInterval(poll, CONFIG.POLL_MS);
  return () => clearInterval(timer);
}

function banner(tone, text, action = null) {
  return h('div', { class: `banner tone-${tone}`, role: 'status' },
    icon('alert', 18),
    h('div', { class: 'grow' }, text),
    action);
}
