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
  const history = Array.isArray(project.export.history) ? project.export.history : [];
  history.unshift({
    id: `exp_${Date.now()}`,
    status: 'ready',
    finished_at: iso(Date.now()),
    options: opts,
    languages: [...opts.languages],
    audio: Object.fromEntries(opts.languages.map(lang => [lang, 'original'])),
    files: downloads.length,
    size_bytes: downloads.reduce((sum, item) => sum + item.size_bytes, 0),
    elapsed_ms: EXPORT_MS
  });
  project.export.history = history.slice(0, 20);
}

function exportView(project) {
  const e = project.export;
  const progress = e.status === 'rendering' ? clamp01((Date.now() - e.started_at) / EXPORT_MS) : e.status === 'ready' ? 1 : 0;
  return { status: e.status, progress, downloads: e.downloads, error: e.error, history: e.history || [] };
}

function defaultCharacters(count) {
  const n = Math.max(1, Math.min(12, Number(count) || 3));
  return Array.from({ length: n }, (_, i) => ({
    id: `spk-${i + 1}`, name: `Speaker ${i + 1}`, description: '', notes: ''
  }));
}

function charactersFor(project) {
  if (!Array.isArray(project.characters)) project.characters = defaultCharacters(project.speaker_count);
  return project.characters;
}

function glossaryFor(project) {
  if (!Array.isArray(project.glossary)) project.glossary = [];
  return project.glossary;
}

function qaFor(project) {
  if (!project.qa || typeof project.qa !== 'object') project.qa = { references: {}, evaluations: {} };
  if (!project.qa.references) project.qa.references = {};
  if (!project.qa.evaluations) project.qa.evaluations = {};
  return project.qa;
}

function qaView(project) {
  const qa = qaFor(project);
  const total = project.segment_ids.length;
  const languages = project.target_languages.map(code => {
    const ref = qa.references[code] || null;
    const evaluation = qa.evaluations[code] || null;
    const linesCount = project.segment_ids.reduce((sum, sid) => sum + linesFor(db.segments[sid], code).length, 0);
    return {
      code,
      name: LANGUAGES[code],
      reference: ref ? { name: ref.name, uploaded_at: ref.uploaded_at, cues: ref.cues } : null,
      evaluation,
      drift: {
        lines: linesCount, changed_lines: 0, edit_similarity: 100,
        start_drift_ms: 0, max_start_drift_ms: 0, end_drift_ms: 0, max_end_drift_ms: 0
      },
      lines: linesCount,
      ai_lines: 0
    };
  });
  const zero = Object.fromEntries(project.target_languages.map(code => [code, 0]));
  return {
    project: {
      id: project.id, title: project.title,
      source_language: project.source_language, target_languages: project.target_languages
    },
    ai: {
      enabled: false, segments: total, real: 0, fallback: 0, none: total, pending: 0,
      asr: [], mt: [], tts: 'simulated', diarized: 0, speakers_detected: 0,
      transcripts: { ...zero }, dubbed: { ...zero }
    },
    providers: {
      asr: { name: 'faster-whisper', available: false },
      mt: { name: 'Google translate', available: false },
      tts: { name: 'edge-tts', available: false },
      diarization: { name: 'Spectral k-means', available: false },
      comet: { name: 'COMET', available: false, optional: true }
    },
    languages
  };
}

function screeningView(row) {
  const expired = Boolean(row.expires_at && Date.parse(row.expires_at) <= Date.now());
  return { ...row, expired };
}

const mockKeys = new Map();

function screeningUrl(row) {
  const path = `#/screening/${row.token}`;
  return {
    url: `/${path}`,
    local_url: `${location.origin}/${path}`,
    lan_url: null
  };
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
      export: exportView(project),
      ai: {
        enabled: false,
        languages: Object.fromEntries(project.target_languages.map(code => [code, {
          segments: project.segment_ids.length, dubbed: 0, transcript: 0, pending: 0, failed: 0
        }]))
      }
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
  },

  // ----- Stage 2: AI providers (demo mode is always simulated) -----
  async getAiProviders() {
    await delay();
    return {
      ai_enabled: false,
      providers: {
        asr: { name: 'faster-whisper', available: false, model: 'base', note: 'Demo mode uses simulated transcripts.' },
        mt: { name: 'Google translate', available: false, fallbacks: ['MyMemory'], note: 'Demo mode uses simulated translations.' },
        tts: { name: 'edge-tts', available: false, note: 'Demo mode uses simulated voices.' },
        diarization: { name: 'Spectral k-means', available: false, note: 'Demo mode uses simulated speakers.' },
        comet: { name: 'COMET', available: false, optional: true, note: 'Optional translation quality model.' }
      },
      tts_voices: {},
      languages: Object.keys(LANGUAGES),
      live: { available: false, websocket: false }
    };
  },

  // ----- Cast sheet and glossary -----
  async getCharacters(projectId) {
    await delay();
    const project = findProject(projectId);
    return { characters: charactersFor(project) };
  },

  async saveCharacters(projectId, characters) {
    await delay();
    const project = findProject(projectId);
    const count = Math.max(1, Math.min(12, Number(project.speaker_count) || 3));
    project.characters = (Array.isArray(characters) ? characters : []).slice(0, count).map((c, i) => ({
      id: c.id || `spk-${i + 1}`,
      name: String(c.name || `Speaker ${i + 1}`).trim().slice(0, 60) || `Speaker ${i + 1}`,
      description: String(c.description || '').trim().slice(0, 400),
      notes: String(c.notes || '').trim().slice(0, 400)
    }));
    project.updated_at = Date.now();
    save();
    return { characters: project.characters };
  },

  async getGlossary(projectId) {
    await delay();
    const project = findProject(projectId);
    return { glossary: glossaryFor(project) };
  },

  async saveGlossary(projectId, glossary) {
    await delay();
    const project = findProject(projectId);
    const seen = new Set();
    project.glossary = (Array.isArray(glossary) ? glossary : [])
      .map(g => {
        const source = String(g.source || '').trim().slice(0, 120);
        const target = String(g.target || '').trim().slice(0, 160);
        const language = String(g.language || '').trim();
        return {
          id: String(g.id || `g-${seen.size + 1}`).slice(0, 24),
          source,
          target,
          language: language in LANGUAGES ? language : '',
          note: String(g.note || '').trim().slice(0, 200),
          case_sensitive: Boolean(g.case_sensitive)
        };
      })
      .filter(g => g.source && g.target && g.source.toLowerCase() !== g.target.toLowerCase())
      .slice(0, 200);
    project.updated_at = Date.now();
    save();
    return { glossary: project.glossary };
  },

  // ----- QA dashboard -----
  async getQa(projectId) {
    await delay();
    tick();
    return qaView(findProject(projectId));
  },

  async uploadQaReference(projectId, payload) {
    await delay();
    const project = findProject(projectId);
    const lang = payload.language;
    if (!project.target_languages.includes(lang)) throw new ApiError('Choose a target language.', 400);
    const blocks = String(payload.text || '').trim().split(/\r?\n\s*\r?\n/).filter(Boolean);
    const cues = blocks.map(block => {
      const lines = block.split(/\r?\n/).filter(Boolean);
      const timed = lines.findIndex(line => line.includes('-->'));
      if (timed < 0) return null;
      const match = lines[timed].match(/(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)/);
      if (!match) return null;
      const toSec = (h, m, s, ms) => Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
      return {
        start: toSec(match[1], match[2], match[3], match[4]),
        end: toSec(match[5], match[6], match[7], match[8]),
        text: lines.slice(timed + 1).join(' ')
      };
    }).filter(Boolean);
    if (!cues.length) throw new ApiError('No subtitle cues were found. Upload an .srt file with timed lines.', 400);
    const qa = qaFor(project);
    qa.references[lang] = { name: payload.name || 'reference.srt', uploaded_at: new Date().toISOString(), cues };
    project.updated_at = Date.now();
    save();
    return qaView(project);
  },

  async evaluateQa(projectId, payload = {}) {
    await delay();
    const project = findProject(projectId);
    const qa = qaFor(project);
    const targets = payload.language ? [payload.language] : project.target_languages;
    let ran = 0;
    for (const lang of targets) {
      const ref = qa.references[lang];
      if (!ref?.cues?.length) continue;
      const lines = project.segment_ids.flatMap(sid => linesFor(db.segments[sid], lang));
      if (!lines.length) continue;
      const hyp = lines.map(l => l.translated_text || '').join(' ').trim();
      const reference = ref.cues.map(c => c.text || '').join(' ').trim();
      const exact = ref.cues.filter((cue, i) => (lines[i]?.translated_text || '').trim() === (cue.text || '').trim()).length;
      qa.evaluations[lang] = {
        cues: ref.cues.length,
        lines: lines.length,
        evaluated_at: new Date().toISOString(),
        wer: reference === hyp ? 0 : 0.25,
        bleu: reference === hyp ? 100 : 42.5,
        chrf: reference === hyp ? 100 : 61.2,
        exact_lines: exact,
        comet: null,
        timing: { compared: Math.min(ref.cues.length, lines.length), start_offset_ms: 0, end_offset_ms: 0, max_offset_ms: 0, overlap: 1 },
        drift: { lines: lines.length, changed_lines: 0, edit_similarity: 100, start_drift_ms: 0, max_start_drift_ms: 0, end_drift_ms: 0, max_end_drift_ms: 0 }
      };
      ran++;
    }
    if (!ran) throw new ApiError('Upload a reference SRT first.', 400);
    project.updated_at = Date.now();
    save();
    return qaView(project);
  },

  // ----- Screening Room -----
  async listScreenings(projectId) {
    await delay();
    const project = findProject(projectId);
    const rows = Object.values(db.screenings || {})
      .filter(row => row.project_id === projectId)
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .map(row => {
        const { password: _pw, ...rest } = row;
        return screeningView({ ...rest, ...screeningUrl(row) });
      });
    return { screenings: rows, lan_ip: null, port: 8080 };
  },

  async createScreening(projectId, payload = {}) {
    await delay();
    const project = findProject(projectId);
    if (project.export.status !== 'ready') throw new ApiError('Render the export first.', 409, { code: 'not_exported' });
    const password = String(payload.password || '').trim();
    const now = Date.now();
    const hours = Math.max(0, Math.min(24 * 365, Number(payload.expires_hours ?? 24)));
    const token = randomHex(12);
    const row = {
      id: `scr_${randomHex(8)}`,
      project_id: projectId,
      token,
      password_protected: Boolean(password),
      password,
      created_at: iso(now),
      expires_at: hours > 0 ? iso(now + hours * 3600 * 1000) : null,
      revoked: false,
      views: 0
    };
    if (!db.screenings) db.screenings = {};
    db.screenings[row.id] = row;
    save();
    const { password: _pw, ...rest } = row;
    return { screening: screeningView({ ...rest, ...screeningUrl(row) }) };
  },

  async revokeScreening(screeningId) {
    await delay();
    const row = Object.values(db.screenings || {}).find(item => item.id === screeningId);
    if (!row) throw new ApiError('Screening link not found.', 404);
    row.revoked = true;
    save();
    const { password: _pw, ...rest } = row;
    return { screening: screeningView({ ...rest, ...screeningUrl(row) }) };
  },

  async getScreening(token, key) {
    await delay();
    const row = Object.values(db.screenings || {}).find(item => item.token === token);
    if (!row) throw new ApiError('This screening link is not valid.', 404, { code: 'not_found' });
    if (row.revoked) throw new ApiError('This screening has been closed by the owner.', 410, { code: 'revoked' });
    if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
      throw new ApiError('This screening link has expired.', 410, { code: 'expired' });
    }
    const project = db.projects[row.project_id];
    const protectedFlag = Boolean(row.password_protected);
    const unlocked = !protectedFlag || (key && mockKeys.get(key)?.id === row.id && mockKeys.get(key).until > Date.now());
    const locked = !unlocked;
    if (!locked) row.views = (row.views || 0) + 1;
    const files = [];
    if (!locked && project?.export?.status === 'ready') {
      for (const item of project.export.downloads || []) {
        if (item.kind !== 'movie' && item.kind !== 'subtitles') continue;
        files.push({
          id: item.id, kind: item.kind, language: item.language,
          label: item.label, filename: item.filename, size_bytes: item.size_bytes,
          url: item.url, demo: true
        });
      }
    }
    save();
    return {
      token, locked, title: project?.title || 'Screening',
      project_title: project?.title || '', source_language: project?.source_language || null,
      target_languages: project?.target_languages || [], duration_seconds: project?.duration_seconds || 0,
      created_at: row.created_at, expires_at: row.expires_at,
      password_protected: protectedFlag, views: row.views || 0,
      files, export_ready: project?.export?.status === 'ready'
    };
  },

  async unlockScreening(token, password) {
    await delay();
    const row = Object.values(db.screenings || {}).find(item => item.token === token);
    if (!row) throw new ApiError('This screening link is not valid.', 404, { code: 'not_found' });
    if (row.revoked) throw new ApiError('This screening has been closed by the owner.', 410, { code: 'revoked' });
    if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
      throw new ApiError('This screening link has expired.', 410, { code: 'expired' });
    }
    if (row.password_protected && String(password || '').trim() !== row.password) {
      throw new ApiError('That password is not right.', 403, { code: 'bad_password' });
    }
    const key = randomHex(48);
    mockKeys.set(key, { id: row.id, until: Date.now() + 6 * 3600 * 1000 });
    return { key, expires_at: iso(Date.now() + 6 * 3600 * 1000) };
  }
};
