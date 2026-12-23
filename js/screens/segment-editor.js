// js/screens/segment-editor.js
// The segment editor: watch the picture, check the translation, adjust timing and voices,
// then approve. Only the next unapproved segment can be changed.
//
// The screen keeps one draft (lines, speakers, mix, lip-sync strength).
// Every change goes through edit(), which records undo history, marks the draft
// as unsaved and starts autosave. Results the server owns (status, progress,
// voice and lip-sync status) are merged in while the page is open.
import { api } from '../api/index.js';
import { CONFIG } from '../config.js';
import { h } from '../ui/dom.js';
import { icon } from '../ui/icons.js';
import { badge } from '../ui/status.js';
import { hms, percent } from '../ui/format.js';
import { errorState, skeletonRows } from '../ui/states.js';
import { setCrumbs, setDocTitle } from '../ui/chrome.js';
import { openDialog } from '../ui/dialog.js';
import { makeResizable } from '../ui/resizer.js';
import { toast } from '../ui/toast.js';
import { AUTO_STAGES, LANGUAGES } from '../domain/constants.js';
import { lineIssues, summarizeIssues } from '../domain/rules.js';
import { createHistory } from '../state/history.js';
import { createAutosave } from '../state/autosave.js';
import { stepper } from '../components/stepper.js';
import { createMonitor } from '../components/player.js';
import { createTimeline } from '../components/timeline.js';
import { createTranscript } from '../components/transcript.js';
import { createVoicePanel } from '../components/voice-panel.js';
import { createLipsyncPanel } from '../components/lipsync-panel.js';
import { createSoundPanel } from '../components/sound-panel.js';

const LAYOUT_KEY = 'voxnova.layout';
const MIN_LINE = 0.2;   // seconds: the shortest line the editor allows

function readLayout() {
  try { return JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}'); } catch (_) { return {}; }
}

function writeLayout(patch) {
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ ...readLayout(), ...patch })); } catch (_) { /* storage full: layout is not kept */ }
}

const stageName = key => AUTO_STAGES.find(stage => stage.key === key)?.label || key || '—';
const snapFrame = t => Math.round(t * CONFIG.FPS) / CONFIG.FPS;
const clampNumber = (value, lo, hi) => Math.min(hi, Math.max(lo, value));
const timeOfDay = iso => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

// Typing and choosing in these controls keeps their own keys (arrows, space)
function isTextField(el) {
  if (!el) return false;
  if (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') return true;
  return el.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'button', 'submit', 'reset'].includes(el.type);
}

// The part of the segment that the draft keeps
function draftFrom(seg) {
  return {
    lines: seg.lines.map(line => ({ ...line })),
    speakers: seg.speakers.map(speaker => ({ ...speaker })),
    mix: { ...seg.mix },
    lipsync_strength: seg.lipsync_strength
  };
}

function banner(tone, iconName, text, action = null) {
  return h('div', { class: `banner tone-${tone}`, role: tone === 'bad' ? 'alert' : 'status' },
    icon(iconName, 18), h('div', { class: 'grow' }, text), action);
}

export function renderEditor(ctx) {
  const id = ctx.params.id;
  const history = createHistory({ limit: 100, mergeMs: 900 });
  const state = {
    seg: null,         // the segment as the server last sent it
    draft: null,       // what the user changes
    error: null,       // a failed background refresh
    selectedId: null,  // the line in focus
    activeId: null,    // the line under the playhead
    playing: false,
    seq: 0,            // counts every change the user makes
    savedSeq: 0,       // the value of seq the server last accepted
    savedAt: null,
    saving: false,
    saveError: null,
    busy: false,       // approve or re-process is running
    polling: false
  };
  const autosave = createAutosave({ delay: CONFIG.AUTOSAVE_MS, save: saveDraft, onState: onSaveState });
  let parts = null;    // the panels, created on the first load

  const readOnly = () => !state.seg || Boolean(state.seg.locked_by) ||
    ['approved', 'processing', 'waiting'].includes(state.seg.status);
  const canApprove = () => Boolean(state.seg) && !state.seg.locked_by && !state.busy &&
    ['review', 'editing'].includes(state.seg.status);
  const isDirty = () => state.seq !== state.savedSeq;
  const sortedLines = () => [...state.draft.lines].sort((a, b) => a.start - b.start);
  const findLine = lineId => state.draft.lines.find(line => line.id === lineId) || null;
  const selectedLine = () => findLine(state.selectedId);
  const lineNumber = lineId => sortedLines().findIndex(line => line.id === lineId) + 1;

  // ----- Header and frame, built once and updated in place -----
  const ui = {
    title: h('h1', {}, 'Segment'),
    badge: h('span', {}),
    meta: h('span', { class: 'ed-meta mono' }),
    lang: h('select', {
      class: 'select', 'aria-label': 'Language', style: { width: 'auto' }, disabled: true, onchange: changeLanguage
    }),
    undo: h('button', {
      class: 'btn sm', type: 'button', title: 'Undo (Ctrl+Z)', 'aria-label': 'Undo', onclick: undo
    }, icon('undo', 14), h('span', { class: 'ed-btn-text' }, 'Undo')),
    redo: h('button', {
      class: 'btn sm', type: 'button', title: 'Redo (Ctrl+Shift+Z)', 'aria-label': 'Redo', onclick: redo
    }, icon('redo', 14), h('span', { class: 'ed-btn-text' }, 'Redo')),
    save: h('button', {
      class: 'btn sm', type: 'button', title: 'Save draft now (Ctrl+S)', 'aria-label': 'Save draft', onclick: saveManual
    }, icon('save', 14), h('span', { class: 'ed-btn-text' }, 'Save draft')),
    reprocess: h('button', {
      class: 'btn sm', type: 'button', title: 'Re-process segment', 'aria-label': 'Re-process segment', onclick: reprocess
    }, icon('refresh', 14), h('span', { class: 'ed-btn-text' }, 'Re-process')),
    approve: h('button', {
      class: 'btn primary sm', type: 'button', disabled: true,
      'aria-label': 'Approve and go to next', onclick: approve
    }, icon('check', 14),
      h('span', { class: 'ed-btn-text' }, 'Approve and go to next'),
      h('span', { class: 'ed-btn-short' }, 'Approve')),
    stepBox: h('div', { class: 'dock-stepper' }),
    notices: h('div', { class: 'ed-notices' }),
    slot: h('div', { class: 'ed-slot' }, h('div', { class: 'panel-body' }, skeletonRows(4))),
    overlay: h('div', { class: 'ed-overlay', hidden: true })
  };
  ui.saveText = h('span', {}, 'Loading…');
  ui.saveBox = h('span', { class: 'save-state', role: 'status', 'aria-live': 'polite' },
    h('span', { class: 'dot', 'aria-hidden': 'true' }), ui.saveText);

  const head = h('header', { class: 'ed-head' },
    h('div', { class: 'ed-title' }, ui.title, ui.badge, ui.meta, ui.lang),
    h('div', { class: 'ed-actions' },
      ui.saveBox,
      h('span', { class: 'ed-divider', 'aria-hidden': 'true' }),
      ui.undo, ui.redo,
      h('span', { class: 'ed-divider', 'aria-hidden': 'true' }),
      ui.save, ui.reprocess, ui.approve));
  ctx.root.append(h('section', { class: 'editor', 'aria-label': 'Segment editor' },
    head, ui.notices, ui.slot, ui.overlay));

  // ----- Panels, created once after the first load -----
  function mount() {
    const transcript = createTranscript({ onEdit: editLine, onSelect: selectLine });
    const timeline = createTimeline({
      segment: state.seg,
      onSeek: t => monitor.seek(t),
      onSelect: lineId => selectLine(lineId),
      onMove: (lineId, span) => editLine(lineId, span, `retime:${lineId}`)
    });
    const monitor = createMonitor({
      segment: state.seg,
      getCaption,
      onTime,
      onPlayState: on => { state.playing = on; },
      onLineStep: dir => stepLine(dir)
    });
    const voice = createVoicePanel({
      onSpeakerEdit: editSpeaker, onRegenerateLine: regenerateLine, onReclone: recloneSpeaker
    });
    const lipsync = createLipsyncPanel({
      onStrength: setStrength,
      onRerun: rerunLipsyncLine,
      onRerunSegment: rerunLipsyncSegment,
      onSelect: lineId => selectLine(lineId, { seek: true })
    });
    const sound = createSoundPanel({ onMix: editMix });

    const pipeline = h('div', { class: 'insp-body dock-steps', 'aria-label': 'Pipeline steps' },
      h('section', { class: 'insp-section' },
        h('h3', {}, 'Automatic steps'),
        h('p', { class: 'insp-note' },
          'The server runs these steps for every segment. In Stage 1 they are simulated; your film, cuts and edits are real.'),
        ui.stepBox),
      h('section', { class: 'insp-section' },
        h('h3', {}, 'Your steps'),
        h('p', { class: 'insp-note' },
          'Check the translation and timing, then approve. Only the next unapproved segment can be changed.')));

    // Every panel lives in one right-side column. Only the chosen tab is shown,
    // so the video keeps the rest of the window.
    const tabs = [
      { key: 'transcript', label: 'Transcript', panel: transcript.el },
      { key: 'timeline', label: 'Timeline', panel: timeline.el },
      { key: 'voice', label: 'Voice', panel: voice.el },
      { key: 'lipsync', label: 'Lip-sync', panel: lipsync.el },
      { key: 'sound', label: 'Sound', panel: sound.el },
      { key: 'pipeline', label: 'Pipeline', panel: pipeline }
    ];
    const tabButtons = tabs.map(tab => h('button', {
      class: 'tab', type: 'button', role: 'tab', id: `dock-tab-${tab.key}`,
      'aria-controls': `dock-panel-${tab.key}`, 'aria-selected': 'false', tabindex: '-1',
      onclick: () => showTab(tab.key)
    }, tab.label));
    tabs.forEach(tab => {
      tab.panel.id = `dock-panel-${tab.key}`;
      tab.panel.setAttribute('role', 'tabpanel');
      tab.panel.setAttribute('aria-labelledby', `dock-tab-${tab.key}`);
      tab.panel.hidden = true;
    });

    // ----- Layout state (remembered between visits) -----
    const layout = readLayout();
    const dockState = {
      width: clampNumber(Number(layout.dockWidth) || 400, 280, 900),
      collapsed: Boolean(layout.collapsed),
      floating: Boolean(layout.floating),
      float: layout.float && Number.isFinite(Number(layout.float.width)) ? {
        left: Number(layout.float.left) || 0,
        top: Number(layout.float.top) || 0,
        width: Number(layout.float.width) || 440,
        height: Number(layout.float.height) || 480
      } : null,
      tab: typeof layout.dockTab === 'string' ? layout.dockTab : 'transcript'
    };
    let currentTab = null;
    let railButtons = [];

    function showTab(key) {
      if (!tabs.some(tab => tab.key === key)) key = 'transcript';
      currentTab = key;
      tabs.forEach((tab, i) => {
        const on = tab.key === key;
        tabButtons[i].setAttribute('aria-selected', String(on));
        tabButtons[i].tabIndex = on ? 0 : -1;
        tab.panel.hidden = !on;
        railButtons[i]?.classList.toggle('is-current', on);
      });
      dockState.tab = key;
      writeLayout({ dockTab: key });
      requestAnimationFrame(() => {
        // Keep the chosen tab visible when the strip is narrower than its buttons
        const index = tabs.findIndex(tab => tab.key === key);
        const btn = tabButtons[index];
        if (btn && !dock.hidden) {
          const b = btn.getBoundingClientRect();
          const list = tabList.getBoundingClientRect();
          if (b.left < list.left) tabList.scrollLeft -= list.left - b.left + 4;
          else if (b.right > list.right) tabList.scrollLeft += b.right - list.right + 4;
        }
        if (key === 'timeline') timeline.layout();
        if (key === 'transcript') transcript.revealSelected();
      });
    }

    function onTabKeys(e) {
      const moves = { ArrowLeft: -1, ArrowRight: 1, Home: 'first', End: 'last' };
      if (!(e.key in moves)) return;
      e.preventDefault();
      const index = tabs.findIndex(tab => tab.key === currentTab);
      let next = index;
      if (moves[e.key] === 'first') next = 0;
      else if (moves[e.key] === 'last') next = tabs.length - 1;
      else next = (index + moves[e.key] + tabs.length) % tabs.length;
      showTab(tabs[next].key);
      tabButtons[next].focus();
    }

    const tabList = h('div', {
      class: 'tabs dock-tabs', role: 'tablist', 'aria-label': 'Editing panels', onkeydown: onTabKeys
    }, tabButtons);
    const dockGrip = h('span', {
      class: 'dock-grip', title: 'Drag to move this window · double-click to dock it'
    }, icon('move', 14));
    const floatBtn = h('button', {
      class: 'icon-btn sm', type: 'button', onclick: () => setFloating(!dockState.floating)
    }, icon('popOut', 14));
    const hideBtn = h('button', {
      class: 'icon-btn sm', type: 'button', title: 'Hide panels (more room for the video)',
      'aria-label': 'Hide panels', onclick: () => setCollapsed(true)
    }, icon('panelRight', 14));
    const dockHead = h('div', { class: 'dock-head' }, dockGrip, tabList,
      h('div', { class: 'dock-actions' }, floatBtn, hideBtn));
    const dockResize = h('div', { class: 'dock-resize', title: 'Drag to resize', 'aria-hidden': 'true' });
    const dock = h('aside', { class: 'ed-dock', 'aria-label': 'Editing panels' },
      dockHead, h('div', { class: 'dock-panels' }, tabs.map(tab => tab.panel)), dockResize);

    const splitX = h('div', {
      class: 'splitter split-x', role: 'separator', tabindex: '0',
      'aria-orientation': 'vertical', 'aria-label': 'Resize the panels column'
    });
    // When the dock is hidden, this slim strip still gives one-click access to every tab.
    railButtons = tabs.map(tab => h('button', {
      class: 'rail-tab', type: 'button', title: `Show ${tab.label}`,
      onclick: () => { showTab(tab.key); setCollapsed(false); }
    }, tab.label));
    const rail = h('nav', { class: 'ed-rail', 'aria-label': 'Editing panels' },
      h('button', {
        class: 'rail-open', type: 'button', title: 'Show the panel column',
        'aria-label': 'Show panels', onclick: () => setCollapsed(false)
      }, icon('panelRight', 15)),
      h('div', { class: 'rail-tabs' }, railButtons));
    const body = h('div', { class: 'ed-body' }, monitor.el, splitX, dock, rail);

    function defaultFloat(rect) {
      const W = rect.width || 900;
      const H = rect.height || 500;
      const width = clampNumber(440, 300, Math.max(300, W - 24));
      const height = clampNumber(H - 24, Math.min(240, H), 620);
      return { left: Math.max(12, W - width - 14), top: 12, width, height };
    }

    function clampFloat(f, rect) {
      if (!rect.width || !rect.height) return f;
      const width = clampNumber(f.width, Math.min(300, rect.width), rect.width);
      const height = clampNumber(f.height, Math.min(220, rect.height), rect.height);
      return {
        width, height,
        left: clampNumber(f.left, 0, Math.max(0, rect.width - width)),
        top: clampNumber(f.top, 0, Math.max(0, rect.height - height))
      };
    }

    // Applies docked / floating / hidden state and keeps everything inside the window.
    function applyLayout() {
      const rect = body.getBoundingClientRect();
      const measured = rect.width > 0 && rect.height > 0;
      const floating = dockState.floating && !dockState.collapsed;
      body.classList.toggle('is-collapsed', dockState.collapsed);
      body.classList.toggle('is-floating', floating);
      body.classList.toggle('is-docked', !dockState.collapsed && !floating);
      splitX.hidden = dockState.collapsed || floating;
      rail.hidden = !dockState.collapsed;
      dock.hidden = dockState.collapsed;
      dock.classList.toggle('is-floating', floating);

      if (!dockState.collapsed) {
        if (floating) {
          dockState.float = measured
            ? clampFloat(dockState.float || defaultFloat(rect), rect)
            : (dockState.float || defaultFloat(rect));
          const f = dockState.float;
          dock.style.left = `${Math.round(f.left)}px`;
          dock.style.top = `${Math.round(f.top)}px`;
          dock.style.width = `${Math.round(f.width)}px`;
          dock.style.height = `${Math.round(f.height)}px`;
        } else {
          dock.style.left = dock.style.top = dock.style.width = dock.style.height = '';
          const maxW = measured ? Math.max(280, rect.width - 320) : 900;
          const width = clampNumber(dockState.width, 280, maxW);
          body.style.setProperty('--dock-w', `${Math.round(width)}px`);
        }
      }

      const label = floating ? 'Dock the panel back on the right side' : 'Open the panel as a floating window';
      floatBtn.replaceChildren(icon(floating ? 'dock' : 'popOut', 14));
      floatBtn.title = label;
      floatBtn.setAttribute('aria-label', label);
      floatBtn.setAttribute('aria-pressed', String(floating));
    }

    function saveLayout() {
      writeLayout({
        dockWidth: Math.round(dockState.width),
        collapsed: dockState.collapsed,
        floating: dockState.floating,
        float: dockState.float,
        dockTab: dockState.tab
      });
    }

    function setFloating(on) {
      if (on === dockState.floating) return;
      if (on) {
        dockState.collapsed = false;
        dockState.floating = true;
        const rect = body.getBoundingClientRect();
        dockState.float = dockState.float
          ? clampFloat(dockState.float, rect)
          : defaultFloat(rect);
      } else {
        dockState.floating = false;
      }
      applyLayout();
      saveLayout();
      requestAnimationFrame(() => timeline.layout());
      toast(on
        ? 'Floating window. Drag its header grip to move it, or the corner to resize.'
        : 'Panel docked on the right side.', { duration: 2400 });
    }

    function setCollapsed(on) {
      if (on === dockState.collapsed) return;
      dockState.collapsed = on;
      if (on) dockState.floating = false;
      applyLayout();
      saveLayout();
      requestAnimationFrame(() => timeline.layout());
    }

    // ----- Drag the floating window by its header grip -----
    dockGrip.addEventListener('pointerdown', e => {
      if (!dockState.floating || e.button !== 0) return;
      e.preventDefault();
      const rect = body.getBoundingClientRect();
      const f = dockState.float;
      const start = { x: e.clientX, y: e.clientY, left: f.left, top: f.top };
      dockGrip.setPointerCapture(e.pointerId);
      dockGrip.classList.add('dragging');
      document.body.classList.add('is-resizing');
      const move = ev => {
        const cur = dockState.float;
        cur.left = clampNumber(start.left + ev.clientX - start.x, 0, Math.max(0, rect.width - cur.width));
        cur.top = clampNumber(start.top + ev.clientY - start.y, 0, Math.max(0, rect.height - cur.height));
        dock.style.left = `${Math.round(cur.left)}px`;
        dock.style.top = `${Math.round(cur.top)}px`;
      };
      const end = () => {
        dockGrip.removeEventListener('pointermove', move);
        dockGrip.removeEventListener('pointerup', end);
        dockGrip.removeEventListener('pointercancel', end);
        dockGrip.classList.remove('dragging');
        document.body.classList.remove('is-resizing');
        saveLayout();
      };
      dockGrip.addEventListener('pointermove', move);
      dockGrip.addEventListener('pointerup', end);
      dockGrip.addEventListener('pointercancel', end);
    });
    dockGrip.addEventListener('dblclick', () => { if (dockState.floating) setFloating(false); });

    // ----- Resize the floating window from its bottom-right corner -----
    dockResize.addEventListener('pointerdown', e => {
      if (!dockState.floating || e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const rect = body.getBoundingClientRect();
      const cur = dockState.float;
      const start = { x: e.clientX, y: e.clientY, width: cur.width, height: cur.height };
      dockResize.setPointerCapture(e.pointerId);
      document.body.classList.add('is-resizing');
      const move = ev => {
        const f = dockState.float;
        const minW = Math.min(300, rect.width);
        const minH = Math.min(220, rect.height);
        const maxW = Math.max(minW, rect.width - f.left);
        const maxH = Math.max(minH, rect.height - f.top);
        f.width = clampNumber(start.width + ev.clientX - start.x, minW, maxW);
        f.height = clampNumber(start.height + ev.clientY - start.y, minH, maxH);
        dock.style.width = `${Math.round(f.width)}px`;
        dock.style.height = `${Math.round(f.height)}px`;
      };
      const end = () => {
        dockResize.removeEventListener('pointermove', move);
        dockResize.removeEventListener('pointerup', end);
        dockResize.removeEventListener('pointercancel', end);
        document.body.classList.remove('is-resizing');
        saveLayout();
        requestAnimationFrame(() => timeline.layout());
      };
      dockResize.addEventListener('pointermove', move);
      dockResize.addEventListener('pointerup', end);
      dockResize.addEventListener('pointercancel', end);
    });

    // ----- Resize the docked column with the splitter -----
    makeResizable(splitX, {
      axis: 'x', invert: true, min: 280, max: () => Math.max(280, body.clientWidth - 320),
      get: () => dock.getBoundingClientRect().width,
      set: px => {
        dockState.width = px;
        body.style.setProperty('--dock-w', `${Math.round(px)}px`);
      },
      onEnd: px => {
        dockState.width = clampNumber(px, 280, 900);
        saveLayout();
        requestAnimationFrame(() => timeline.layout());
      }
    });

    let frame = 0;
    const observer = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => {
        if (frame) return;
        frame = requestAnimationFrame(() => { frame = 0; applyLayout(); });
      })
      : null;
    observer?.observe(body);

    showTab(dockState.tab);
    applyLayout();

    return {
      body, monitor, timeline, transcript, voice, lipsync, sound,
      layout: () => {
        applyLayout();
        requestAnimationFrame(() => timeline.layout());
      },
      destroy: () => {
        observer?.disconnect();
        if (frame) cancelAnimationFrame(frame);
      }
    };
  }

  // ----- Drawing -----
  function refreshAll() {
    drawHeader();
    drawStepper();
    drawNotices();
    drawOverlay();
    if (!parts || !state.seg) return;
    const ro = readOnly();
    const lines = state.draft.lines;
    const speakers = state.draft.speakers;
    parts.timeline.update({
      lines, speakers, tracks: state.seg.tracks, waveform: state.seg.waveform,
      readOnly: ro, selectedId: state.selectedId
    });
    parts.transcript.update({
      lines, speakers, issues: lineIssues(lines), readOnly: ro,
      selectedId: state.selectedId, activeId: state.activeId
    });
    parts.voice.update({
      speakers, voices: state.seg.voices, line: selectedLine(), lineNo: lineNumber(state.selectedId),
      lang: state.seg.target_language, readOnly: ro
    });
    parts.lipsync.update({
      lines, speakers, strength: state.draft.lipsync_strength, selectedId: state.selectedId, readOnly: ro
    });
    parts.sound.update({ mix: state.draft.mix, readOnly: ro });
    parts.monitor.refresh();
  }

  function drawHeader() {
    const seg = state.seg;
    if (!seg) return;
    ui.title.textContent = `Segment ${seg.index}`;
    const label = seg.status === 'processing' && seg.stage ? `${stageName(seg.stage)} · ${percent(seg.progress)}` : undefined;
    ui.badge.replaceChildren(badge(seg.status, { label }));
    ui.meta.textContent = `${hms(seg.start)} → ${hms(seg.end)}`;

    const status = saveStatus();
    ui.saveBox.className = `save-state ${status.cls}`;
    ui.saveText.textContent = status.text;

    const ro = readOnly();
    ui.undo.disabled = ro || !history.canUndo();
    ui.redo.disabled = ro || !history.canRedo();
    ui.save.disabled = ro || state.saving || (!isDirty() && !state.saveError);
    ui.reprocess.disabled = ro || state.busy;
    ui.approve.disabled = !canApprove();
    ui.approve.title = approveHint();
  }

  function saveStatus() {
    if (state.saveError) return { cls: 'is-error', text: 'Not saved' };
    if (state.saving) return { cls: 'is-saving', text: 'Saving…' };
    if (isDirty()) return { cls: 'is-dirty', text: 'Unsaved changes' };
    if (readOnly()) return { cls: '', text: 'Read-only' };
    return { cls: '', text: state.savedAt ? `Saved ${timeOfDay(state.savedAt)}` : 'No changes' };
  }

  function approveHint() {
    const seg = state.seg;
    if (!seg) return '';
    if (seg.locked_by) return `Locked until segment ${seg.locked_by.index} is approved`;
    if (seg.status === 'approved') return 'This segment is already approved';
    if (seg.status === 'failed') return 'Retry the failed step first';
    if (seg.status === 'processing' || seg.status === 'waiting') return 'Wait until processing finishes';
    return 'Approve this segment and open the next one (Ctrl+Enter)';
  }

  function drawStepper() {
    if (!state.seg) return;
    ui.stepBox.hidden = false;
    ui.stepBox.replaceChildren(stepper(state.seg));
  }

  function drawNotices() {
    const seg = state.seg;
    const items = [];
    if (state.error) items.push(errorState({ message: state.error, onRetry: () => refreshServer() }));
    if (seg && seg.locked_by) {
      items.push(banner('info', 'lock',
        `Locked until segment ${seg.locked_by.index} is approved. You can read this segment, but not change it.`,
        h('a', { class: 'btn sm', href: `#/segments/${seg.locked_by.id}` }, `Open segment ${seg.locked_by.index}`)));
    }
    if (seg && seg.status === 'failed') {
      const detail = seg.error ? seg.error.message : '';
      items.push(banner('bad', 'alert', `Failed at ${stageName(seg.error && seg.error.stage)}. ${detail}`,
        h('button', { class: 'btn sm', type: 'button', onclick: () => retryFailed() }, icon('retry', 14), 'Retry from this step')));
    }
    if (seg && seg.status === 'approved') {
      items.push(banner('ok', 'check', 'Approved. This segment is read-only until you reopen it.',
        h('button', { class: 'btn sm', type: 'button', onclick: () => reopen() }, 'Reopen to edit')));
    }
    if (state.saveError) {
      items.push(banner('bad', 'alert', `The last save failed: ${state.saveError}`,
        h('button', { class: 'btn sm', type: 'button', onclick: () => autosave.flush() }, 'Try again')));
    }
    ui.notices.replaceChildren(...items);
  }

  // Shown over the editor while the segment is in the pipeline
  function drawOverlay() {
    const seg = state.seg;
    const busy = Boolean(seg) && (seg.status === 'processing' || seg.status === 'waiting');
    ui.overlay.hidden = !busy;
    if (!busy) {
      ui.overlay.replaceChildren();
      return;
    }
    const processing = seg.status === 'processing';
    ui.overlay.replaceChildren(h('div', { class: 'ed-overlay-card', role: 'status' },
      h('h2', {}, processing ? `Segment ${seg.index} is being processed` : `Segment ${seg.index} is waiting in the queue`),
      h('p', { class: 'muted' }, processing
        ? `Now: ${stageName(seg.stage)}. Editing opens when every step is done.`
        : 'It starts when a worker is free. Editing opens when processing is done.'),
      h('div', {
        class: 'progress', role: 'progressbar', 'aria-label': 'Segment progress',
        'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(Math.round(seg.progress * 100))
      }, h('span', { style: { width: percent(seg.progress) } })),
      h('div', { class: 'row space' },
        h('span', { class: 'meta mono' }, processing ? `${percent(seg.progress)} done` : 'Waiting'),
        h('div', { class: 'row' },
          h('a', { class: 'btn sm', href: `#/queue?project=${seg.project_id}` }, 'Open queue'),
          h('a', { class: 'btn sm ghost', href: `#/projects/${seg.project_id}` }, 'Back to overview')))));
  }

  // ----- Loading and server refresh -----
  async function load() {
    ui.slot.replaceChildren(h('div', { class: 'panel-body' }, skeletonRows(4)));
    try {
      const seg = await api.getSegment(id, ctx.query.lang);
      if (ctx.signal.aborted) return;
      state.seg = seg;
      state.draft = draftFrom(seg);
      state.error = null;
      state.seq = 0;
      state.savedSeq = 0;
      state.savedAt = null;
      state.saveError = null;
      state.activeId = null;
      if (!state.draft.lines.some(line => line.id === state.selectedId)) state.selectedId = null;
      history.clear();
      setCrumbs([
        { label: 'Projects', href: '#/' },
        { label: seg.project_title, href: `#/projects/${seg.project_id}` },
        { label: `Segment ${seg.index}` }
      ]);
      setDocTitle(`Segment ${seg.index} · ${seg.project_title}`);
      ui.lang.replaceChildren(...seg.target_languages.map(code =>
        h('option', { value: code }, LANGUAGES[code] || code)));
      ui.lang.value = seg.target_language;
      ui.lang.disabled = seg.target_languages.length < 2;
      if (!parts) parts = mount();
      ui.slot.replaceChildren(parts.body);
      refreshAll();
    } catch (err) {
      if (ctx.signal.aborted) return;
      ui.slot.replaceChildren(h('div', { class: 'panel-body stack-lg' },
        errorState({ message: err.message, onRetry: load }),
        h('a', { class: 'btn', href: '#/' }, 'Back to projects')));
    }
  }

  // Fetches the segment again. Unsaved edits are kept; server results are merged in.
  async function refreshServer() {
    if (state.polling || !state.seg) return;
    state.polling = true;
    try {
      const before = state.seg.status;
      const seg = await api.getSegment(id, state.seg.target_language);
      if (ctx.signal.aborted) return;
      state.seg = seg;
      mergeIntoDraft(seg);
      state.error = null;
      if (before === 'processing' && seg.status === 'review') {
        toast(`Segment ${seg.index} is ready for review.`, { tone: 'ok' });
      }
      if (before === 'processing' && seg.status === 'failed') {
        toast(`Segment ${seg.index} failed at ${stageName(seg.error && seg.error.stage)}.`, { tone: 'bad' });
      }
    } catch (err) {
      if (!ctx.signal.aborted) state.error = err.message;
    } finally {
      state.polling = false;
    }
    if (!ctx.signal.aborted) refreshAll();
  }

  // With no unsaved edits, the server copy is used as it is. Otherwise the user's text and
  // timing are kept, and only the results the server owns are updated.
  function mergeIntoDraft(seg) {
    if (!isDirty()) {
      state.draft = draftFrom(seg);
      return;
    }
    const freshLines = new Map(seg.lines.map(line => [line.id, line]));
    state.draft.lines.forEach(line => {
      const fresh = freshLines.get(line.id);
      if (fresh) {
        line.voice_status = fresh.voice_status;
        line.lipsync = fresh.lipsync;
      }
    });
    const freshSpeakers = new Map(seg.speakers.map(speaker => [speaker.id, speaker]));
    state.draft.speakers.forEach(speaker => {
      const fresh = freshSpeakers.get(speaker.id);
      if (fresh) {
        speaker.clone_quality = fresh.clone_quality;
        speaker.sample_seconds = fresh.sample_seconds;
      }
    });
  }

  function needsPoll() {
    const seg = state.seg;
    if (!seg) return false;
    if (seg.status === 'processing' || seg.status === 'waiting') return true;
    return state.draft.lines.some(line =>
      line.voice_status === 'generating' || (line.lipsync && line.lipsync.status === 'pending'));
  }

  // ----- Saving -----
  function draftPayload() {
    const d = state.draft;
    return {
      language: state.seg.target_language,
      lines: d.lines.map(line => ({
        id: line.id,
        speaker_id: line.speaker_id,
        start: line.start,
        end: line.end,
        translated_text: line.translated_text,
        emotion: line.emotion,
        emotion_intensity: line.emotion_intensity
      })),
      speakers: d.speakers,
      mix: d.mix,
      lipsync_strength: d.lipsync_strength
    };
  }

  // Called by autosave. Records which edits the server now holds.
  async function saveDraft() {
    const seq = state.seq;
    const res = await api.saveTranscript(state.seg.id, draftPayload());
    state.savedSeq = Math.max(state.savedSeq, seq);
    state.savedAt = res.saved_at;
    state.saveError = null;
    state.seg.status = res.status;
    state.seg.revision = res.revision;
    return res;
  }

  function onSaveState(name, payload) {
    if (name === 'saving') state.saving = true;
    if (name === 'saved' || name === 'error') state.saving = false;
    if (name === 'error') state.saveError = (payload && payload.message) || 'Unknown error';
    drawHeader();
    drawStepper();
    drawNotices();
  }

  // Saves now if there are changes. Resolves true when the server holds everything.
  async function saveNow() {
    if (!isDirty()) return true;
    return autosave.flush();
  }

  async function saveManual() {
    if (!isDirty()) {
      toast('Everything is saved.', { duration: 1800 });
      return;
    }
    if (await autosave.flush()) toast('Draft saved.', { tone: 'ok', duration: 1800 });
  }

  // ----- Editing -----
  // Every change goes through here: undo history, unsaved marker, autosave, redraw.
  // Changes with the same mergeKey (typing, dragging a slider) share one undo step.
  function edit(mergeKey, mutate) {
    if (readOnly()) return false;
    history.checkpoint(() => structuredClone(state.draft), mergeKey);
    mutate();
    state.seq++;
    autosave.schedule();
    refreshAll();
    return true;
  }

  // Changes one line. Times snap to frames and must stay inside the segment.
  function editLine(lineId, patch, mergeKey = null) {
    const line = findLine(lineId);
    if (!line || readOnly()) return false;
    let change = patch;
    if ('start' in patch || 'end' in patch) {
      const start = snapFrame(patch.start ?? line.start);
      const end = snapFrame(patch.end ?? line.end);
      if (start < state.seg.start || end > state.seg.end || end - start < MIN_LINE) {
        toast(`That time does not fit. A line must stay inside this segment and be at least ${MIN_LINE} s long.`, { tone: 'warn' });
        return false;
      }
      change = { start, end };
    }
    return edit(mergeKey, () => Object.assign(line, change));
  }

  function editSpeaker(speakerId, patch, mergeKey) {
    const speaker = state.draft.speakers.find(s => s.id === speakerId);
    if (speaker) edit(mergeKey, () => Object.assign(speaker, patch));
  }

  function editMix(patch, mergeKey) {
    edit(mergeKey, () => Object.assign(state.draft.mix, patch));
  }

  function setStrength(value) {
    edit('lipsync-strength', () => { state.draft.lipsync_strength = value; });
  }

  function undo() {
    if (readOnly()) return;
    const previous = history.undo(structuredClone(state.draft));
    if (previous) applyDraft(previous);
    else toast('Nothing to undo.', { duration: 1800 });
  }

  function redo() {
    if (readOnly()) return;
    const next = history.redo(structuredClone(state.draft));
    if (next) applyDraft(next);
    else toast('Nothing to redo.', { duration: 1800 });
  }

  function applyDraft(next) {
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    state.draft = next;
    state.seq++;
    autosave.schedule();
    refreshAll();
  }

  // ----- Selection, playback and the monitor -----
  function selectLine(lineId, { seek = false } = {}) {
    if (lineId === state.selectedId && !seek) return;
    state.selectedId = lineId;
    const line = findLine(lineId);
    if (seek && line) parts.monitor.seek(line.start);
    refreshAll();
  }

  // Moves to the previous or next line. With no line selected, the playhead decides where to start.
  function stepLine(dir) {
    const lines = sortedLines();
    if (!lines.length) return;
    const t = parts.monitor.time;
    const current = lines.findIndex(line => line.id === state.selectedId);
    let next;
    if (current >= 0) {
      next = Math.min(lines.length - 1, Math.max(0, current + dir));
    } else if (dir > 0) {
      next = lines.findIndex(line => line.start > t + 0.01);
    } else {
      next = -1;
      lines.forEach((line, i) => { if (line.start < t - 0.01) next = i; });
    }
    if (next < 0) next = dir > 0 ? lines.length - 1 : 0;
    selectLine(lines[next].id, { seek: true });
  }

  // Called by the monitor on every frame. Moves the playhead and the transcript highlight.
  function onTime(t) {
    if (!parts) return;
    parts.timeline.setPlayhead(t, state.playing);
    const active = sortedLines().find(line => t >= line.start && t < line.end);
    const activeId = active ? active.id : null;
    if (activeId !== state.activeId) {
      state.activeId = activeId;
      parts.transcript.setActive(activeId, state.playing);
    }
  }

  // The subtitle the monitor shows at a point in time
  function getCaption(t, mode) {
    const line = state.draft && state.draft.lines.find(item => t >= item.start && t < item.end);
    if (!line) return null;
    const speaker = state.draft.speakers.find(s => s.id === line.speaker_id);
    return {
      speaker: speaker ? speaker.name : '',
      text: mode === 'original' ? line.original_text : line.translated_text
    };
  }

  // Keys: Space, arrows and O work outside text boxes. Ctrl keys work everywhere in the editor.
  function onKey(e) {
    if (!parts || document.querySelector('dialog[open]')) return;
    const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;

    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      if (key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((key === 'z' && e.shiftKey) || key === 'y') { e.preventDefault(); redo(); }
      else if (key === 's') { e.preventDefault(); saveManual(); }
      else if (key === 'Enter') { e.preventDefault(); approve(); }
      return;
    }
    if (e.altKey || e.ctrlKey || e.metaKey || isTextField(e.target)) return;

    const onSlider = e.target.matches && e.target.matches('input[type="range"]');
    const onControl = e.target.closest && e.target.closest('button, a[href], input, select, textarea');
    switch (e.key) {
      case ' ':
        if (onControl) return;   // Space on a focused button presses that button
        e.preventDefault();
        parts.monitor.toggle();
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
        if (onSlider) return;
        e.preventDefault();
        parts.monitor.step(e.key === 'ArrowLeft' ? -1 : 1);
        break;
      case 'ArrowUp':
      case 'ArrowDown':
        if (onSlider) return;
        e.preventDefault();
        stepLine(e.key === 'ArrowUp' ? -1 : 1);
        break;
      case 'o':
      case 'O':
        parts.monitor.setMode(parts.monitor.mode === 'original' ? 'dubbed' : 'original');
        break;
      case 'Escape':
        if (state.selectedId) selectLine(null);
        break;
      default:
        break;
    }
  }

  // ----- Approval and server actions -----
  async function approve() {
    if (!canApprove()) return;
    if (!(await saveNow())) return;
    const { blocking, warnings } = summarizeIssues(state.draft.lines);
    if (blocking.length) {
      await showProblems(blocking);
      return;
    }
    if (warnings.length) {
      const { action } = await openDialog({
        title: 'Approve with warnings?',
        body: issueList(warnings),
        actions: [
          { label: 'Keep editing', value: 'stay' },
          { label: 'Approve anyway', value: 'approve', primary: true }
        ]
      });
      if (action === 'approve') await submitApproval(true);
      return;
    }
    await submitApproval(false);
  }

  async function submitApproval(acceptWarnings) {
    state.busy = true;
    drawHeader();
    try {
      const res = await api.approve(state.seg.id, {
        language: state.seg.target_language,
        accept_warnings: acceptWarnings
      });
      toast(`Segment ${state.seg.index} approved.`, { tone: 'ok' });
      if (res.next_segment_id) {
        ctx.go(`/segments/${res.next_segment_id}`);
      } else {
        ctx.go(`/projects/${state.seg.project_id}`);
        toast('Every segment is approved. Merge & export is now open.', { tone: 'ok' });
      }
    } catch (err) {
      const code = err.body && err.body.code;
      if (code === 'blocking_issues') {
        await showProblems(err.body.issues);
      } else if (code === 'warnings' && !acceptWarnings) {
        const { action } = await openDialog({
          title: 'Approve with warnings?',
          body: issueList(err.body.issues),
          actions: [
            { label: 'Keep editing', value: 'stay' },
            { label: 'Approve anyway', value: 'approve', primary: true }
          ]
        });
        if (action === 'approve') await submitApproval(true);
      } else {
        toast(err.message, { tone: 'bad' });
      }
    } finally {
      state.busy = false;
      if (!ctx.signal.aborted) drawHeader();
    }
  }

  async function showProblems(items) {
    const first = items.length ? items[0].line_id : null;
    const { action } = await openDialog({
      title: 'Fix these before approving',
      body: issueList(items),
      actions: [
        { label: 'Close', value: 'close' },
        ...(first ? [{ label: 'Go to first problem', value: 'go', primary: true }] : [])
      ]
    });
    if (action === 'go') selectLine(first, { seek: true });
  }

  function issueList(items) {
    return h('ul', { class: 'issue-list' }, items.map(item => h('li', {},
      h('strong', {}, `Line ${lineNumber(item.line_id) || '?'}: `),
      item.message)));
  }

  // Calls the server for a job, then fetches the segment so the new state shows at once
  async function runServer(call, message) {
    try {
      await call();
      toast(message);
      await refreshServer();
    } catch (err) {
      toast(err.message, { tone: 'bad' });
    }
  }

  async function reprocess() {
    if (readOnly() || state.busy) return;
    if (!(await saveNow())) return;
    const stage = h('select', { class: 'select', 'aria-label': 'Start from step' },
      AUTO_STAGES.map(item => h('option', { value: item.key }, item.label)));
    stage.value = (state.seg.error && state.seg.error.stage) || 'transcribe';
    const { action, values } = await openDialog({
      title: `Re-process segment ${state.seg.index}`,
      body: h('div', { class: 'stack-lg' },
        h('label', { class: 'field' }, h('span', { class: 'field-label' }, 'Start from'), stage),
        h('p', { class: 'hint' }, 'The chosen step and every step after it run again. Their automatic output is replaced.')),
      actions: [
        { label: 'Cancel', value: 'cancel' },
        { label: 'Re-process', value: 'run', primary: true }
      ],
      collect: () => ({ from: stage.value })
    });
    if (action !== 'run') return;
    await runServer(() => api.regenerate(state.seg.id, { scope: 'segment', from_stage: values.from }),
      `Re-processing from ${stageName(values.from)}.`);
  }

  function retryFailed() {
    const from = (state.seg.error && state.seg.error.stage) || 'transcribe';
    return runServer(() => api.regenerate(state.seg.id, { scope: 'segment', from_stage: from }),
      `Retrying from ${stageName(from)}.`);
  }

  async function reopen() {
    try {
      await api.reopen(state.seg.id);
      toast('Segment reopened for editing.', { tone: 'ok' });
      await load();
    } catch (err) {
      toast(err.message, { tone: 'bad' });
    }
  }

  async function regenerateLine(lineId) {
    if (readOnly() || !(await saveNow())) return;
    const line = findLine(lineId);
    if (line) line.voice_status = 'generating';
    refreshAll();
    await runServer(() => api.regenerate(state.seg.id, { scope: 'line', line_id: lineId, stage: 'speech' }),
      `Regenerating line ${lineNumber(lineId)}.`);
  }

  async function recloneSpeaker(speakerId) {
    const speaker = state.draft.speakers.find(s => s.id === speakerId);
    if (readOnly() || !speaker) return;
    const { action } = await openDialog({
      title: `Re-clone ${speaker.name}'s voice?`,
      body: h('p', {}, 'This runs voice cloning and speech again for the whole segment. Automatic speech for this segment is replaced.'),
      actions: [
        { label: 'Cancel', value: 'cancel' },
        { label: 'Re-clone', value: 'run', primary: true }
      ]
    });
    if (action !== 'run' || !(await saveNow())) return;
    await runServer(() => api.regenerate(state.seg.id, { scope: 'speaker', speaker_id: speakerId }),
      `Re-cloning ${speaker.name}'s voice.`);
  }

  async function rerunLipsyncLine(lineId) {
    if (readOnly() || !(await saveNow())) return;
    const line = findLine(lineId);
    if (line) line.lipsync = { ...line.lipsync, status: 'pending' };
    refreshAll();
    await runServer(() => api.regenerate(state.seg.id, { scope: 'line', line_id: lineId, stage: 'lipsync' }),
      `Re-running lip-sync for line ${lineNumber(lineId)}.`);
  }

  async function rerunLipsyncSegment() {
    if (readOnly() || !(await saveNow())) return;
    await runServer(() => api.regenerate(state.seg.id, { scope: 'segment', from_stage: 'lipsync' }),
      'Re-running lip-sync for this segment.');
  }

  async function changeLanguage() {
    if (!(await saveNow())) {
      ui.lang.value = state.seg.target_language;
      return;
    }
    ctx.go(`/segments/${id}?lang=${ui.lang.value}`);
  }

  // ----- Start -----
  document.addEventListener('keydown', onKey, { signal: ctx.signal });
  window.addEventListener('beforeunload', event => {
    if (isDirty()) {
      event.preventDefault();
      event.returnValue = '';
    }
  }, { signal: ctx.signal });
  const timer = setInterval(() => { if (needsPoll()) refreshServer(); }, CONFIG.POLL_MS);
  load();

  return () => {
    clearInterval(timer);
    if (parts) {
      parts.destroy();
      parts.monitor.destroy();
      parts.timeline.destroy();
      parts.voice.destroy();
    }
    if (state.seg && isDirty() && !readOnly()) autosave.flush();
  };
}
