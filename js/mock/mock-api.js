// js/mock/mock-api.js
// A fake backend. It has the same functions as js/api/real.js and returns the
// same JSON shapes, so the screens work without Flask.
// Progress, processing and exports move forward with real time.
// Data is saved in localStorage, so approvals and edits survive a reload.
import { CONFIG } from '../config.js';
import { ApiError } from '../api/http.js';
import { summarizeIssues } from '../domain/rules.js';
import { LANGUAGES, QUEUE_STAGES } from '../domain/constants.js';
import {
  seedDb, makeSegments, makeLines, makeTracks, makeWave,
  voicesFor, defaultSpeakers, defaultMix, PIPELINE_MS, WORKERS
} from './data.js';

const KEY = 'voxnova.mock.v1';
const MiB = 1024 * 1024;
const EXPORT_MS = 8000;
const SEGMENTING_MS = 1500;

// Share of the total pipeline time that each automatic step takes
const WEIGHTS = { transcribe: 0.15, translate: 0.10, clone: 0.20, speech: 0.15, lipsync: 0.25, mix: 0.15 };
const STEPS = Object.keys(WEIGHTS);
const RANGE = {};
{
  let at = 0;
  for (const key of STEPS) {
    RANGE[key] = { start: at, end: at + WEIGHTS[key] };
    at += WEIGHTS[key];
  }
}

const MANIFEST_RATE = { '1080p': 8e6, '720p': 5e6, '480p': 2.5e6, Source: 16e6 };

let db = load();

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null');
    if (saved?.version === 1) return saved;
  } catch (_) { /* damaged data: start again */ }
  return seedDb();
}

function save() {
  try { localStorage.setItem(KEY, JSON.stringify(db)); } catch (_) { /* storage full: keep working in memory */ }
}

// Called by the "Demo data" badge in the top bar
export function resetMockDb() {
  localStorage.removeItem(KEY);
  db = seedDb();
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const delay = () => {
  const [min, max] = CONFIG.MOCK_LATENCY_MS;
  return sleep(min + Math.random() * (max - min));
};
const iso = ms => new Date(ms).toISOString();
const clamp01 = v => Math.max(0, Math.min(1, v));
const randomHex = n => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => b.toString(16).padStart(2, '0')).join('').slice(0, n);
const slug = text => text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const dataUrl = obj => `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(obj, null, 2))}`;

function findProject(id) {
  const project = db.projects[id];
  if (!project) throw new ApiError('Project not found.', 404);
  return project;
}

function findSegment(id) {
  const seg = db.segments[id];
  if (!seg) throw new ApiError('Segment not found.', 404);
  return seg;
}

// The first earlier segment that is not approved yet. Later segments stay locked until it is done.
function lockedBy(seg) {
  const project = db.projects[seg.project_id];
  const earlier = project.segment_ids.map(id => db.segments[id]).find(s => s.index < seg.index && s.status !== 'approved');
  return earlier ? { id: earlier.id, index: earlier.index } : null;
}

// ---------- Pipeline simulation ----------

// Where a segment is right now: its status, the running step, and overall progress 0..1
function segState(seg, now = Date.now()) {
  if (seg.status === 'processing') {
    const progress = clamp01((now - seg.started_at) / PIPELINE_MS);
    const stage = STEPS.find(key => progress < RANGE[key].end) || null;
    return { status: 'processing', stage, progress };
  }
  if (seg.status === 'failed') {
    return { status: 'failed', stage: seg.error.stage, progress: RANGE[seg.error.stage].start };
  }
  return { status: seg.status, stage: null, progress: seg.status === 'waiting' ? 0 : 1 };
}

// Moves the simulation forward. Called at the start of every mock request.
function tick() {
  const now = Date.now();
  let changed = false;

  for (const project of Object.values(db.projects)) {
    if (project.segmenting_until && now >= project.segmenting_until) {
      project.ready = true;
      project.segmenting_until = 0;
      changed = true;
    }
    for (const id of project.segment_ids) {
      const seg = db.segments[id];
      if (seg.status === 'processing' && now - seg.started_at >= PIPELINE_MS) {
        seg.status = 'review';
        seg.started_at = null;
        seg.stage = null;
        changed = true;
      }
    }
    if (project.export.status === 'rendering' && now - project.export.started_at >= EXPORT_MS) {
      finishExport(project);
      changed = true;
    }
  }

  // Start waiting segments while there are free workers
  let running = Object.values(db.segments).filter(s => s.status === 'processing').length;
  for (const project of Object.values(db.projects)) {
    if (!project.ready) continue;
    for (const id of project.segment_ids) {
      if (running >= WORKERS) break;
      const seg = db.segments[id];
      if (seg.status === 'waiting') {
        seg.status = 'processing';
        seg.started_at = now;
        running++;
        changed = true;
      }
    }
  }
  if (changed) save();
}

function projectStatus(project) {
  if (!project.ready) return project.segmenting_until ? 'segmenting' : 'uploading';
  const states = project.segment_ids.map(id => segState(db.segments[id]));
  if (states.some(s => s.status === 'failed')) return 'needs_attention';
  if (project.export.status === 'rendering') return 'exporting';
  if (states.every(s => s.status === 'approved')) {
    return project.export.status === 'ready' ? 'completed' : 'ready_to_export';
  }
  if (states.some(s => s.status === 'review' || s.status === 'editing')) return 'in_review';
  return 'processing';
}

// Lines as the editor sees them: the saved draft (if any) plus server-owned fields
function linesFor(seg, lang) {
  const now = Date.now();
  const base = makeLines(seg, lang);
  const draft = seg.drafts[lang];
  const lines = draft
    ? draft.lines.map(saved => {
        const original = base.find(line => line.id === saved.id) || {};
        return { ...original, ...saved, voice_status: original.voice_status, lipsync: original.lipsync };
      })
    : base;

  return lines.map(line => {
    const busy = seg.line_state[line.id];
    if (!busy || busy.until < now) return line;
    if (busy.kind === 'lipsync') return { ...line, lipsync: { ...line.lipsync, status: 'pending' } };
    return { ...line, voice_status: 'generating' };
  });
}

function projectSummary(project) {
  const counts = { waiting: 0, processing: 0, review: 0, editing: 0, approved: 0, failed: 0 };
  project.segment_ids.forEach(id => { counts[segState(db.segments[id]).status]++; });
  const upload = project.upload_id ? db.uploads[project.upload_id] : null;
  return {
    id: project.id,
    title: project.title,
    source_language: project.source_language,
    target_languages: project.target_languages,
    segment_minutes: project.segment_minutes,
    duration_seconds: project.duration_seconds,
    status: projectStatus(project),
    counts,
    upload_progress: !project.ready && upload ? upload.received.length / upload.total : null,
    segments_total: project.segment_ids.length,
    segments_approved: counts.approved,
    created_at: iso(project.created_at),
    updated_at: iso(project.updated_at)
  };
}

function segmentSummary(seg, lang) {
  const state = segState(seg);
  const lines = linesFor(seg, lang);
  const { blocking, warnings } = summarizeIssues(lines);
  return {
    id: seg.id,
    index: seg.index,
    start: seg.start,
    end: seg.end,
    duration: seg.end - seg.start,
    status: state.status,
    stage: state.stage,
    progress: Math.round(state.progress * 100) / 100,
    error: seg.error,
    lines_count: lines.length,
    warnings_count: warnings.length,
    blocking_count: blocking.length
  };
}

function segmentDetail(seg, lang) {
  const project = db.projects[seg.project_id];
  const state = segState(seg);
  const draft = seg.drafts[lang];
  const lines = linesFor(seg, lang);
  const tracks = makeTracks(seg);
  return {
    id: seg.id,
    project_id: seg.project_id,
    project_title: project.title,
    target_languages: project.target_languages,
    locked_by: lockedBy(seg),
    index: seg.index,
    start: seg.start,
    end: seg.end,
    status: state.status,
    stage: state.stage,
    progress: state.progress,
    error: seg.error,
    source_language: project.source_language,
    target_language: lang,
    revision: seg.revision,
    approved_at: seg.approved_at ? iso(seg.approved_at) : null,
    video: null,                       // null = the editor shows the simulated monitor
    waveform: makeWave(seg, lines, tracks),
    speakers: draft?.speakers ?? defaultSpeakers(lang),
    voices: voicesFor(lang),
    lines,
    tracks,
    mix: draft?.mix ?? defaultMix(),
    lipsync_strength: draft?.lipsync_strength ?? 70,
    updated_at: iso(project.updated_at)
  };
}

// Share of each automatic step that is finished, for one segment
function stepFractions(state) {
  const done = state.status === 'approved' || state.status === 'review' || state.status === 'editing';
  const out = {};
  for (const key of STEPS) {
    const range = RANGE[key];
    if (done) out[key] = 1;
    else if (state.status === 'processing' || state.status === 'failed') {
      out[key] = clamp01((state.progress - range.start) / (range.end - range.start));
    } else out[key] = 0;
  }
  return out;
}

// Numbers for the five Queue page stages
function stageReport(states) {
  const report = {};
  for (const stage of QUEUE_STAGES) {
    const weight = stage.groups.reduce((sum, key) => sum + WEIGHTS[key], 0);
    let done = 0;
    let running = 0;
    let sum = 0;
    let remainingMs = 0;
    for (const state of states) {
      const fractions = stepFractions(state);
      const f = stage.groups.reduce((total, key) => total + fractions[key] * WEIGHTS[key], 0) / weight;
      sum += f;
      if (f >= 1) done++;
      else if (f > 0) running++;
      if (state.status !== 'failed') remainingMs += (1 - f) * weight * PIPELINE_MS;
    }
    report[stage.key] = {
      label: stage.label,
      done,
      running,
      total: states.length,
      progress: states.length ? Math.round((sum / states.length) * 100) / 100 : 0,
      eta_seconds: Math.round(remainingMs / WORKERS / 1000)
    };
  }
  return report;
}

// Builds the download list. Here each file is a small JSON manifest, labelled as a demo.
function finishExport(project) {
  const opts = project.export.options;
  const size = seconds => Math.round((project.duration_seconds * seconds) / 8);
  const videoBytes = size(MANIFEST_RATE[opts.resolution] || 8e6);
  const audioBytes = size(opts.audio_format === 'wav' ? 48000 * 24 * 2 : 256000);
  const downloads = [];

  for (const lang of opts.languages) {
    const base = `${slug(project.title)}_${lang}`;
    const manifest = { title: project.title, language: LANGUAGES[lang], note: 'Demo export. Connect Flask to get the real file.' };
    downloads.push({
      id: `movie-${lang}`,
      kind: 'movie',
      language: lang,
      label: `Dubbed movie · ${LANGUAGES[lang]} · ${opts.resolution} ${opts.format.toUpperCase()}`,
      filename: `${base}_${opts.resolution}_demo.json`,
      url: dataUrl({ ...manifest, type: 'movie', format: opts.format, resolution: opts.resolution }),
      size_bytes: videoBytes
    });
    downloads.push({
      id: `audio-${lang}`,
      kind: 'audio',
      language: lang,
      label: `Audio · ${LANGUAGES[lang]} · ${opts.audio_format === 'wav' ? 'WAV 48 kHz' : 'AAC 256 kbps'}`,
      filename: `${base}_audio_demo.json`,
      url: dataUrl({ ...manifest, type: 'audio', format: opts.audio_format }),
      size_bytes: audioBytes
    });
  }
  project.export.status = 'ready';
  project.export.progress = 1;
  project.export.downloads = downloads;
}

function exportView(project) {
  const e = project.export;
  const progress = e.status === 'rendering' ? clamp01((Date.now() - e.started_at) / EXPORT_MS) : e.status === 'ready' ? 1 : 0;
  return { status: e.status, progress, downloads: e.downloads, error: e.error };
}

// ---------- The fake API ----------

export const mockApi = {
  async listProjects() {
    await delay();
    tick();
    const projects = Object.values(db.projects).map(projectSummary);
    projects.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    return { projects };
  },

  async createProject(payload) {
    await delay();
    const title = String(payload.title || '').trim();
    if (!title) throw new ApiError('Title is required.', 400);
    if (!payload.file?.size) throw new ApiError('A movie file is required.', 400);

    const id = `prj_${randomHex(6)}`;
    const minutes = payload.segment_minutes || CONFIG.SEGMENT_MINUTES;
    const duration = payload.file.duration_seconds || 3600;
    const uploadId = `up_${randomHex(8)}`;
    const chunkBytes = CONFIG.CHUNK_MB * MiB;

    const project = {
      id,
      title,
      source_language: payload.source_language,
      target_languages: payload.target_languages,
      segment_minutes: minutes,
      duration_seconds: duration,
      speaker_count: payload.speaker_count || 3,
      ready: false,
      segmenting_until: 0,
      upload_id: uploadId,
      created_at: Date.now(),
      updated_at: Date.now(),
      export: { status: 'idle', progress: 0, started_at: 0, options: null, downloads: [], error: null },
      segment_ids: []
    };
    const total = Math.max(1, Math.ceil(payload.file.size / chunkBytes));
    db.uploads[uploadId] = { project_id: id, total, received: [] };

    makeSegments(id, duration, minutes).forEach(seg => {
      db.segments[seg.id] = seg;
      project.segment_ids.push(seg.id);
    });
    db.projects[id] = project;
    save();

    return {
      project: projectSummary(project),
      upload: { upload_id: uploadId, chunk_bytes: chunkBytes, total_chunks: total }
    };
  },

  async getUploadStatus(projectId, uploadId) {
    await delay();
    const upload = db.uploads[uploadId];
    if (!upload || upload.project_id !== projectId) throw new ApiError('Unknown upload.', 404);
    return {
      received: [...upload.received].sort((a, b) => a - b),
      total: upload.total,
      complete: upload.received.length === upload.total
    };
  },

  // Pretends to send one piece. Progress is reported in steps, like a real connection.
  async uploadChunk(projectId, uploadId, index, total, blob, { onProgress, signal } = {}) {
    const upload = db.uploads[uploadId];
    if (!upload || upload.project_id !== projectId) throw new ApiError('Unknown upload.', 404);
    const steps = 8;
    const ms = (blob.size / (CONFIG.MOCK_UPLOAD_MBPS * MiB)) * 1000;
    for (let s = 1; s <= steps; s++) {
      await sleep(ms / steps);
      if (signal?.aborted) throw new DOMException('Upload paused or cancelled', 'AbortError');
      onProgress?.(Math.round((blob.size * s) / steps));
    }
    if (!upload.received.includes(index)) upload.received.push(index);
    const complete = upload.received.length === upload.total;
    if (complete) {
      const project = db.projects[projectId];
      project.segmenting_until = Date.now() + SEGMENTING_MS;
      project.updated_at = Date.now();
    }
    save();
    return { received: upload.received.length, total: upload.total, complete };
  },

  async getProjectSegments(projectId) {
    await delay();
    tick();
    const project = findProject(projectId);
    const lang = project.target_languages[0];
    return {
      project: projectSummary(project),
      segments: project.segment_ids.map(id => segmentSummary(db.segments[id], lang))
    };
  },

  async getStatus(projectId) {
    await delay();
    tick();
    const project = findProject(projectId);
    const now = Date.now();
    const rows = project.segment_ids.map(id => {
      const seg = db.segments[id];
      return { seg, state: segState(seg, now) };
    });
    const counts = { waiting: 0, processing: 0, review: 0, editing: 0, approved: 0, failed: 0 };
    rows.forEach(({ state }) => { counts[state.status]++; });

    return {
      project_id: project.id,
      status: projectStatus(project),
      counts,
      segments: rows.map(({ seg, state }) => ({
        id: seg.id,
        index: seg.index,
        status: state.status,
        stage: state.stage,
        progress: Math.round(state.progress * 100) / 100,
        eta_seconds: state.status === 'processing' ? Math.round((1 - state.progress) * PIPELINE_MS / 1000) : null,
        error: seg.error
      })),
      stages: stageReport(rows.map(r => r.state)),
      export: exportView(project)
    };
  },

  async getSegment(segmentId, lang) {
    await delay();
    tick();
    const seg = findSegment(segmentId);
    return segmentDetail(seg, lang || db.projects[seg.project_id].target_languages[0]);
  },

  async saveTranscript(segmentId, payload) {
    await delay();
    tick();
    const seg = findSegment(segmentId);
    if (seg.status === 'approved') throw new ApiError('Reopen this segment before changing it.', 409, { code: 'read_only' });
    if (seg.status === 'waiting' || seg.status === 'processing') {
      throw new ApiError('The segment is still processing.', 409, { code: 'processing' });
    }
    if (lockedBy(seg)) throw new ApiError('Approve the earlier segments first.', 409, { code: 'locked' });
    const lang = payload.language || db.projects[seg.project_id].target_languages[0];
    seg.drafts[lang] = {
      lines: (payload.lines || []).map(line => ({
        id: line.id,
        speaker_id: line.speaker_id,
        start: line.start,
        end: line.end,
        translated_text: line.translated_text,
        emotion: line.emotion,
        emotion_intensity: line.emotion_intensity
      })),
      speakers: payload.speakers || [],
      mix: payload.mix || defaultMix(),
      lipsync_strength: payload.lipsync_strength ?? 70
    };
    seg.revision += 1;
    if (seg.status === 'review') seg.status = 'editing';
    db.projects[seg.project_id].updated_at = Date.now();
    save();
    return { revision: seg.revision, saved_at: new Date().toISOString(), status: seg.status };
  },

  async regenerate(segmentId, payload = {}) {
    await delay();
    tick();
    const seg = findSegment(segmentId);

    if (payload.scope === 'line') {
      seg.line_state[payload.line_id] = {
        kind: payload.stage === 'lipsync' ? 'lipsync' : 'voice',
        until: Date.now() + 2000
      };
      save();
      return { job_id: `job_${randomHex(6)}`, status: 'processing', stage: payload.stage || 'speech' };
    }

    if (seg.status === 'approved') throw new ApiError('Reopen this segment before re-processing it.', 409);
    if (lockedBy(seg)) throw new ApiError('Approve the earlier segments first.', 409, { code: 'locked' });
    const from = payload.scope === 'speaker' ? 'clone' : (RANGE[payload.from_stage] ? payload.from_stage : 'transcribe');
    seg.status = 'processing';
    seg.error = null;
    seg.started_at = Date.now() - RANGE[from].start * PIPELINE_MS;
    db.projects[seg.project_id].updated_at = Date.now();
    save();
    return { job_id: `job_${randomHex(6)}`, status: 'processing', stage: from };
  },

  async approve(segmentId, payload = {}) {
    await delay();
    tick();
    const seg = findSegment(segmentId);
    if (seg.status !== 'review' && seg.status !== 'editing') {
      throw new ApiError(`This segment is ${seg.status} and cannot be approved.`, 409, { code: 'bad_state' });
    }
    if (lockedBy(seg)) throw new ApiError('Approve the earlier segments first.', 409, { code: 'locked' });
    const project = db.projects[seg.project_id];
    const lang = payload.language || project.target_languages[0];
    const { blocking, warnings } = summarizeIssues(linesFor(seg, lang));
    if (blocking.length) throw new ApiError('This segment still has problems to fix.', 409, { code: 'blocking_issues', issues: blocking });
    if (warnings.length && !payload.accept_warnings) {
      throw new ApiError('Approve with warnings?', 409, { code: 'warnings', issues: warnings });
    }

    seg.status = 'approved';
    seg.approved_at = Date.now();
    project.updated_at = Date.now();
    save();

    const segments = project.segment_ids.map(id => db.segments[id]);
    const next = segments.find(s => s.status !== 'approved');
    return {
      id: seg.id,
      status: 'approved',
      approved_at: iso(seg.approved_at),
      next_segment_id: next ? next.id : null,
      project: {
        id: project.id,
        segments_total: segments.length,
        segments_approved: segments.filter(s => s.status === 'approved').length
      }
    };
  },

  async reopen(segmentId) {
    await delay();
    tick();
    const seg = findSegment(segmentId);
    if (seg.status !== 'approved') throw new ApiError('Only approved segments can be reopened.', 409);
    seg.status = 'editing';
    seg.approved_at = null;
    seg.revision += 1;
    save();
    return { id: seg.id, status: 'editing' };
  },

  async startExport(projectId, payload = {}) {
    await delay();
    tick();
    const project = findProject(projectId);
    const allApproved = project.segment_ids.every(id => db.segments[id].status === 'approved');
    if (!allApproved) throw new ApiError('Approve every segment before exporting.', 409, { code: 'not_all_approved' });
    if (project.export.status === 'rendering') throw new ApiError('An export is already running.', 409);

    project.export = {
      status: 'rendering',
      progress: 0,
      started_at: Date.now(),
      options: {
        languages: payload.languages?.length ? payload.languages : project.target_languages,
        format: payload.format || 'mp4',
        resolution: payload.resolution || '1080p',
        subtitles: payload.subtitles || 'off',
        audio_format: payload.audio_format || 'aac',
        include_stems: Boolean(payload.include_stems)
      },
      downloads: [],
      error: null
    };
    project.updated_at = Date.now();
    save();
    return { job_id: `job_${randomHex(6)}`, status: 'rendering' };
  }
};
