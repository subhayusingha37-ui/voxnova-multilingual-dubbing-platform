// js/screens/qa.js
// QA dashboard: AI coverage, provider status, and quality numbers per language.
// Scores compare the project's lines with an uploaded reference .srt:
// WER, BLEU, chrF, timing offsets, reading speed and edit drift from the AI baseline.
import { api } from '../api/index.js';
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { errorState, skeletonRows } from '../ui/states.js';
import { setCrumbs, setDocTitle } from '../ui/chrome.js';
import { toast } from '../ui/toast.js';
import { LANGUAGES } from '../domain/constants.js';

const num = (value, digits = 1) => (
  typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : '—'
);
const pct = (value, digits = 1) => (
  typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : '—'
);
const ms = value => (
  typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)} ms` : '—'
);
const when = iso => {
  const date = iso ? new Date(iso) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleString() : '—';
};

export function renderQa(ctx) {
  const id = ctx.params.id;
  const state = { data: null, error: null, loading: true, busy: false };

  const notice = h('div', { class: 'stack' });
  const head = h('div', { class: 'page-head' });
  const body = h('div', { class: 'stack-lg' });

  ctx.root.append(h('div', { class: 'page' }, notice, head, body));

  async function load() {
    try {
      const data = await api.getQa(id);
      if (ctx.signal.aborted) return;
      state.data = data;
      state.error = null;
      setCrumbs([
        { label: 'Projects', href: '#/' },
        { label: data.project.title, href: `#/projects/${id}` },
        { label: 'QA dashboard' }
      ]);
      setDocTitle(`QA · ${data.project.title}`);
    } catch (err) {
      if (ctx.signal.aborted) return;
      state.error = err.message;
    }
    state.loading = false;
    if (!ctx.signal.aborted) draw();
  }

  function draw() {
    drawNotice();
    drawHead();
    drawBody();
  }

  function drawNotice() {
    const items = [];
    if (state.error) items.push(errorState({ message: state.error, onRetry: load }));
    if (state.data) {
      const ai = state.data.ai || {};
      if (!ai.enabled) {
        items.push(banner('info', icon('info', 18),
          'Real AI is switched off (demo mode or VOXNOVA_AI=0). '
          + 'QA still scores the simulated placeholder lines.'));
      }
      if (ai.pending > 0) {
        items.push(banner('info', icon('clock', 18),
          `${ai.pending} segment${ai.pending === 1 ? '' : 's'} still running a real AI pass. `
          + 'Scores refresh as those passes finish.'));
      }
    }
    notice.replaceChildren(...items);
  }

  function drawHead() {
    if (!state.data) {
      head.replaceChildren();
      return;
    }
    const project = state.data.project;
    const hasReference = (state.data.languages || []).some(item => item.reference);
    head.replaceChildren(
      h('div', {},
        h('h1', { class: 'page-title' }, 'QA dashboard'),
        h('p', { class: 'page-sub' },
          `${project.title} · ${LANGUAGES[project.source_language] || project.source_language} → `
          + project.target_languages.map(code => LANGUAGES[code] || code).join(', '))),
      h('div', { class: 'page-actions' },
        h('a', { class: 'btn ghost', href: `#/projects/${id}` }, icon('arrow', 14), 'Back to overview'),
        h('button', {
          class: 'btn primary', type: 'button',
          disabled: !hasReference || state.busy,
          title: hasReference ? 'Score every language that has a reference SRT' : 'Upload a reference SRT first',
          onclick: () => evaluate('')
        }, icon('activity', 14), state.busy ? 'Evaluating…' : 'Evaluate all')));
  }

  function drawBody() {
    if (state.loading) {
      body.replaceChildren(skeletonRows(4));
      return;
    }
    if (!state.data) {
      body.replaceChildren();
      return;
    }
    const data = state.data;
    const ai = data.ai || {};
    const candidates = Object.entries(data.providers || {});
    const languages = data.languages || [];

    const coverage = h('div', { class: 'kpis qa-kpis' },
      kpi('Segments with real AI', `${ai.real ?? 0} / ${ai.segments ?? 0}`, `${ai.fallback ?? 0} fell back, ${ai.pending ?? 0} pending`),
      kpi('Speech recognition', (ai.asr || []).length ? ai.asr.join(', ') : 'simulated', 'faster-whisper local model'),
      kpi('Machine translation', (ai.mt || []).length ? ai.mt.join(', ') : 'simulated', 'Google translate / MyMemory'),
      kpi('Neural voices', ai.tts === 'simulated' ? 'simulated' : String(ai.tts || '—'), 'edge-tts per language'),
      kpi('Diarization', `${ai.diarized ?? 0} / ${ai.segments ?? 0} segments`, `${ai.speakers_detected ?? 0} speaker guesses`),
      kpi('COMET', data.providers?.comet?.available ? 'available' : 'optional', 'Install unbabel-comet to enable'));

    const providerCards = h('div', { class: 'qa-providers' },
      candidates.map(([key, info]) => h('div', { class: 'qa-provider' },
        h('div', { class: 'row space' },
          h('strong', {}, info.name || key),
          tag(info.available || info.optional ? 'ok' : 'muted',
            info.available ? 'Available' : (info.optional ? 'Optional' : 'Unavailable'))),
        h('p', { class: 'meta' }, info.note || ''),
        info.model ? h('p', { class: 'meta mono' }, `model: ${info.model}`) : null,
        (info.fallbacks || []).length
          ? h('p', { class: 'meta' }, `fallbacks: ${info.fallbacks.join(', ')}`) : null)));

    const coverageCard = h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h2', {}, 'Real AI coverage'),
        h('span', { class: 'meta' }, 'Updated as the pipeline runs')),
      h('div', { class: 'card-body stack-lg' },
        coverage,
        h('div', { class: 'table-wrap' },
          h('table', { class: 'table' },
            h('thead', {}, h('tr', {},
              h('th', {}, 'Language'),
              h('th', {}, 'Real transcripts'),
              h('th', {}, 'Finished AI dubs'),
              h('th', {}, 'Lines'))),
            h('tbody', {}, languages.map(item => h('tr', {},
              h('td', {}, h('strong', {}, item.name), ' ', h('span', { class: 'code' }, item.code)),
              h('td', { class: 'mono' }, `${ai.transcripts?.[item.code] ?? 0} / ${ai.segments ?? 0}`),
              h('td', { class: 'mono' }, `${ai.dubbed?.[item.code] ?? 0} / ${ai.segments ?? 0}`),
              h('td', { class: 'mono' }, String(item.lines ?? 0)))))))));

    const providersCard = h('div', { class: 'card' },
      h('div', { class: 'card-head' },
        h('h2', {}, 'AI providers'),
        h('span', { class: 'meta' }, 'Free tools, no API keys')),
      h('div', { class: 'card-body stack-lg' }, providerCards,
        ai.enabled ? null : h('p', { class: 'hint' },
          'Providers are switched off until the Flask backend runs with the optional packages installed.')));

    const languageCards = languages.map(item => languageCard(item, ai.segments ?? 0));

    body.replaceChildren(
      ...(ai.enabled ? [] : [banner('warn', icon('alert', 18),
        'The AI layer is off, so the numbers below score simulated placeholder lines.')]),
      coverageCard,
      providersCard,
      h('div', { class: 'stack-lg' }, languageCards));
  }

  function languageCard(item, totalSegments) {
    const evaluation = item.evaluation;
    const drift = item.drift || evaluation?.drift || null;
    const reference = item.reference;
    const fileInput = h('input', {
      type: 'file', accept: '.srt,.vtt,text/plain', class: 'sr-only', tabindex: '-1',
      'aria-hidden': 'true',
      onchange: event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (file) uploadReference(item, file);
      }
    });
    const hasRef = Boolean(reference?.cues);

    const head = h('div', { class: 'card-head qa-lang-head' },
      h('div', { class: 'row wrap' },
        h('h2', {}, item.name || item.code),
        h('span', { class: 'code' }, item.code),
        reference
          ? tag('ok', `Reference: ${reference.name} · ${reference.cues} cues`)
          : tag('muted', 'No reference yet')),
      h('div', { class: 'row wrap' },
        h('label', { class: 'btn sm' }, icon('upload', 14), 'Upload reference SRT', fileInput),
        h('button', {
          class: 'btn sm primary', type: 'button',
          disabled: !hasRef || state.busy,
          title: hasRef ? 'Score this language against its reference' : 'Upload a reference SRT first',
          onclick: () => evaluate(item.code)
        }, icon('activity', 14), 'Evaluate')));

    const parts = [head];
    const summary = h('p', { class: 'meta' },
      `${item.lines ?? 0} current lines · ${item.ai_lines ?? 0} of ${totalSegments} segments have a real AI transcript · `
      + `${item.name || item.code} is in the export list`);

    if (!evaluation) {
      parts.push(h('div', { class: 'card-body stack' },
        summary,
        h('p', { class: 'hint' }, hasRef
          ? `Reference uploaded ${when(reference.uploaded_at)}. Press Evaluate to score the lines against it.`
          : `Upload a subtitle file (.srt) in ${item.name || item.code} with the same lines, then press Evaluate. `
            + 'WER, BLEU, chrF and timing offsets are calculated on this computer.')));
      return h('section', { class: 'card qa-lang' }, ...parts);
    }

    const timing = evaluation.timing || {};
    const metrics = h('div', { class: 'qa-metrics' },
      metric('WER', pct(evaluation.wer, 1), 'Word error rate, lower is better'),
      metric('BLEU', num(evaluation.bleu, 1), 'n-gram precision, 0–100'),
      metric('chrF', num(evaluation.chrf, 1), 'Character F-score, 0–100'),
      metric('Exact lines', `${evaluation.exact_lines ?? 0} / ${evaluation.lines ?? item.lines ?? 0}`, 'Lines that match the reference'),
      metric('COMET', typeof evaluation.comet === 'number' ? num(evaluation.comet, 1) : '—', 'Optional semantic score'),
      metric('Overlap', typeof timing.overlap === 'number' ? `${(timing.overlap * 100).toFixed(1)}%` : '—', `${timing.compared ?? 0} cues compared`));

    const timingRow = h('div', { class: 'qa-detail' },
      chip('Start offset', ms(timing.start_offset_ms)),
      chip('End offset', ms(timing.end_offset_ms)),
      chip('Worst offset', ms(timing.max_offset_ms)));

    const driftRow = drift
      ? h('div', { class: 'qa-detail' },
          chip('Edited lines', `${drift.changed_lines ?? 0} / ${drift.lines ?? item.lines ?? 0}`),
          chip('Edit similarity', `${num(drift.edit_similarity, 1)}%`),
          chip('Start drift', `${ms(drift.start_drift_ms)} avg · ${ms(drift.max_start_drift_ms)} max`),
          chip('End drift', `${ms(drift.end_drift_ms)} avg · ${ms(drift.max_end_drift_ms)} max`))
      : null;

    parts.push(h('div', { class: 'card-body stack-lg' },
      summary,
      metrics,
      timingRow,
      driftRow,
      h('p', { class: 'meta' },
        `Evaluated ${when(evaluation.evaluated_at)} against ${reference?.name || 'the reference'}`
        + (reference?.uploaded_at ? ` (uploaded ${when(reference.uploaded_at)})` : '')
        + (typeof evaluation.comet === 'number' ? '' : ' · COMET is optional and not installed'))));
    return h('section', { class: 'card qa-lang' }, ...parts);
  }

  async function uploadReference(item, file) {
    if (state.busy) return;
    state.busy = true;
    drawHead();
    try {
      const text = await file.text();
      const data = await api.uploadQaReference(id, {
        language: item.code, name: file.name, text
      });
      if (ctx.signal.aborted) return;
      state.data = data;
      state.error = null;
      toast(`Reference uploaded for ${item.name || item.code}. Press Evaluate to score.`, { tone: 'ok' });
    } catch (err) {
      toast(err.message || 'The reference could not be uploaded.', { tone: 'bad' });
    } finally {
      state.busy = false;
      if (!ctx.signal.aborted) draw();
    }
  }

  async function evaluate(language) {
    if (state.busy) return;
    state.busy = true;
    draw();
    try {
      const data = await api.evaluateQa(id, language ? { language } : {});
      if (ctx.signal.aborted) return;
      state.data = data;
      state.error = null;
      const names = data.languages
        .filter(item => item.evaluation && (!language || item.code === language))
        .map(item => item.name || item.code);
      toast(names.length ? `Scored ${names.join(', ')}.` : 'Evaluation finished.', { tone: 'ok' });
    } catch (err) {
      toast(err.message || 'The evaluation could not run.', { tone: 'bad' });
    } finally {
      state.busy = false;
      if (!ctx.signal.aborted) draw();
    }
  }

  load();
  return () => {};
}

function kpi(label, value, sub) {
  return h('div', { class: 'kpi' },
    h('div', { class: 'kpi-label' }, label),
    h('div', { class: 'kpi-value qa-kpi-value' }, value),
    h('div', { class: 'kpi-sub' }, sub));
}

function metric(label, value, hint) {
  return h('div', { class: 'qa-metric' },
    h('span', { class: 'qa-metric-label' }, label),
    h('strong', { class: 'mono qa-metric-value' }, value),
    h('span', { class: 'hint' }, hint));
}

function chip(label, value) {
  return h('span', { class: 'qa-chip' },
    h('span', { class: 'muted' }, `${label}: `),
    h('span', { class: 'mono' }, value));
}

function tag(tone, label) {
  return h('span', { class: `badge tone-${tone}` },
    h('span', { class: 'dot', 'aria-hidden': 'true' }), label);
}

function banner(tone, iconNode, text) {
  return h('div', { class: `banner tone-${tone}`, role: 'status' },
    iconNode, h('div', { class: 'grow' }, text));
}
