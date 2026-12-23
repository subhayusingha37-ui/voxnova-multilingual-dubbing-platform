// js/mock/data.js
// Demo content for running the app without a backend.
// The dialogue is Bengali, with English and Hindi translations.
import { CONFIG } from '../config.js';

export const PIPELINE_MS = 90000;   // demo: one 5-minute segment takes 90 seconds to process
export const WORKERS = 4;           // demo: how many segments are processed at the same time

// One spoken line in several versions. spk: 0 = Anirban, 1 = Mou, 2 = Ray
export const SAMPLE_LINES = [
  { bn: 'তুমি কি সত্যিই চলে যাচ্ছো?', en: 'Are you really leaving?', hi: 'क्या तुम सच में जा रहे हो?', emo: 'sad', spk: 1 },
  { bn: 'আমি তোমাকে ছাড়া থাকতে পারব না।', en: 'I cannot live without you.', hi: 'मैं तुम्हारे बिना नहीं रह सकता।', emo: 'sad', spk: 0 },
  { bn: 'এখানে কেউ নেই।', en: 'There is no one here.', hi: 'यहाँ कोई नहीं है।', emo: 'whisper', spk: 0 },
  { bn: 'দাঁড়াও! ওদিকে যেও না।', en: 'Stop! Do not go that way.', hi: 'रुको! उस तरफ मत जाओ।', emo: 'shout', spk: 2 },
  { bn: 'ঠিক আছে, আমি আসছি।', en: 'Fine, I am coming.', hi: 'ठीक है, मैं आ रहा हूँ।', emo: 'neutral', spk: 0 },
  { bn: 'কতক্ষণ অপেক্ষা করব?', en: 'How long should I wait?', hi: 'कितनी देर इंतज़ार करूँ?', emo: 'angry', spk: 1 },
  { bn: 'বৃষ্টি থামলে আমরা বেরোব।', en: 'When the rain stops, we will leave.', hi: 'बारिश रुकेगी तो हम निकलेंगे।', emo: 'neutral', spk: 2 },
  { bn: 'তুমি কি আমাকে বিশ্বাস করো না?', en: 'Do you not trust me?', hi: 'क्या तुम मुझ पर भरोसा नहीं करते?', emo: 'sad', spk: 1 },
  { bn: 'এটা আমার শেষ সুযোগ।', en: 'This is my last chance.', hi: 'यह मेरा आखिरी मौका है।', emo: 'angry', spk: 0 },
  { bn: 'চুপ করো, ওরা শুনে ফেলবে।', en: 'Be quiet, they will hear us.', hi: 'चुप रहो, वे सुन लेंगे।', emo: 'whisper', spk: 1 },
  { bn: 'আমি জানতাম তুমি আসবে।', en: 'I knew you would come.', hi: 'मुझे पता था तुम आओगे।', emo: 'happy', spk: 1 },
  { bn: 'সব শেষ হয়ে গেছে।', en: 'It is all over.', hi: 'सब खत्म हो गया।', emo: 'sad', spk: 2 },
  { bn: 'আজ রাতটা খুব লম্বা লাগছে।', en: 'Tonight feels very long.', hi: 'आज की रात बहुत लंबी लग रही है।', emo: 'neutral', spk: 0 },
  { bn: 'চলো, সময় নষ্ট কোরো না।', en: 'Come on, do not waste time.', hi: 'चलो, वक़्त बर्बाद मत करो।', emo: 'angry', spk: 2 },
  { bn: 'দরজাটা একটু খুলে দাও।', en: 'Open the door a little, please.', hi: 'दरवाज़ा ज़रा सा खोल दो।', emo: 'neutral', spk: 1 },
  { bn: 'আমার কথা একবার শোনো।', en: 'Just listen to me once.', hi: 'एक बार मेरी बात सुनो।', emo: 'happy', spk: 0 }
];

const SPEAKER_NAMES = ['Anirban', 'Mou', 'Ray'];
const VOICE_NAMES = [
  { name: 'Aria', gender: 'Female', style: 'Warm' },
  { name: 'Rahul', gender: 'Male', style: 'Neutral' },
  { name: 'Nora', gender: 'Female', style: 'Bright' },
  { name: 'Felix', gender: 'Male', style: 'Deep' }
];
const MUSIC = ['Strings theme', 'Ambient rain', 'Low drone', 'Piano motif'];
const EFFECTS = ['Door slam', 'Thunder', 'Footsteps', 'Glass clink'];

// Snap a time to the nearest frame, so timings look like real film edits
const frame = t => Math.round(t * CONFIG.FPS) / CONFIG.FPS;

// A small hash, so the same segment always gets the same generated content
export function hash(text) {
  let h = 2166136261;
  for (const ch of String(text)) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
  return h >>> 0;
}

// Seeded random numbers: the same seed always gives the same sequence
export function rng(seed) {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export function voicesFor(lang) {
  return VOICE_NAMES.map(v => ({ id: `${lang}-${v.name.toLowerCase()}`, ...v }));
}

export function defaultSpeakers(lang) {
  const voices = voicesFor(lang);
  return SPEAKER_NAMES.map((name, i) => ({
    id: `spk-${i + 1}`,
    name,
    voice_id: voices[i].id,
    pitch: 0,
    speed: 1,
    intensity: 70,
    clone_quality: 0.9 + i * 0.02,
    sample_seconds: 7.5 + i
  }));
}

export function defaultMix() {
  return {
    dialogue_db: 0, music_db: -10, effects_db: -6,
    music_muted: false, effects_muted: false,
    duck_enabled: true, duck_amount: 60, loudness_target: -23
  };
}

// Lines for one segment in one language. Server-owned fields
// (voice_status, lipsync) are generated here too.
export function makeLines(seg, lang) {
  const r = rng(hash(seg.id));
  const count = 7 + Math.floor(r() * 5);
  const step = (seg.end - seg.start - 12) / count;
  const lines = [];

  for (let k = 0; k < count; k++) {
    const phrase = SAMPLE_LINES[Math.floor(r() * SAMPLE_LINES.length)];
    const start = frame(seg.start + 4 + k * step + r() * step * 0.25);
    let length = Math.min(step * 0.7, 2.2 + r() * 3.2);
    if (r() < 0.12) length = 1.1 + r() * 0.4;   // a tight slot, which triggers "Too fast to read"
    const roll = r();
    const lipStatus = phrase.spk === 2 && roll < 0.5 ? 'off_screen' : roll < 0.12 ? 'warning' : 'synced';

    lines.push({
      id: `${seg.id}-L${String(k + 1).padStart(2, '0')}`,
      speaker_id: `spk-${phrase.spk + 1}`,
      start,
      end: frame(start + length),
      original_text: phrase.bn,
      translated_text: phrase[lang] ?? phrase.en,
      emotion: phrase.emo,
      emotion_intensity: 40 + Math.floor(r() * 50),
      voice_status: 'ready',
      lipsync: {
        status: lipStatus,
        confidence: lipStatus === 'off_screen' ? null : lipStatus === 'warning' ? 0.68 + r() * 0.1 : 0.9 + r() * 0.08,
        offset_ms: Math.round((r() - 0.5) * 40)
      }
    });
  }

  // The segment that failed in lip-sync has one broken line, so the error is visible
  if (seg.error?.stage === 'lipsync' && lines[1]) {
    lines[1].lipsync = { status: 'failed', confidence: null, offset_ms: 0 };
  }
  return lines;
}

// Background music and sound effects for one segment
export function makeTracks(seg) {
  const r = rng(hash(`${seg.id}:tracks`));
  const music = [];
  let t = seg.start + r() * 10;
  while (t < seg.end - 20) {
    const end = Math.min(seg.end, t + 40 + r() * 70);
    music.push({ id: `m-${music.length + 1}`, start: frame(t), end: frame(end), label: MUSIC[Math.floor(r() * MUSIC.length)] });
    t = end + 5 + r() * 20;
  }
  const effects = [];
  const count = 1 + Math.floor(r() * 3);
  for (let i = 0; i < count; i++) {
    const at = seg.start + 5 + r() * (seg.end - seg.start - 12);
    effects.push({ id: `e-${i + 1}`, start: frame(at), end: frame(at + 1.2 + r()), label: EFFECTS[Math.floor(r() * EFFECTS.length)] });
  }
  return { music, effects };
}

// One peak per half second, taller where someone is speaking
export function makeWave(seg, lines, tracks) {
  const r = rng(hash(`${seg.id}:wave`));
  const peaks = [];
  const bins = Math.ceil((seg.end - seg.start) / 0.5);
  for (let i = 0; i < bins; i++) {
    const t = seg.start + i * 0.5;
    const speech = lines.some(line => t >= line.start && t < line.end);
    const music = tracks.music.some(m => t >= m.start && t < m.end);
    const base = speech ? 0.35 + r() * 0.55 : 0.04 + r() * 0.08;
    peaks.push(Number(Math.min(1, base + (music ? 0.12 : 0)).toFixed(3)));
  }
  return peaks;
}

// Empty segment records for a movie of a given length
export function makeSegments(projectId, duration, minutes) {
  const length = minutes * 60;
  const count = Math.max(1, Math.ceil(duration / length));
  return Array.from({ length: count }, (_, i) => ({
    id: `seg_${projectId.slice(4)}_${String(i + 1).padStart(3, '0')}`,
    project_id: projectId,
    index: i + 1,
    start: i * length,
    end: Math.min(duration, (i + 1) * length),
    status: 'waiting',
    stage: null,
    error: null,
    started_at: null,
    approved_at: null,
    revision: 1,
    drafts: {},       // saved edits, one entry per language
    line_state: {}    // temporary "regenerating" flags for single lines
  }));
}

// The starting data: five projects in different states, so every screen has something to show
export function seedDb() {
  const now = Date.now();
  const db = { version: 1, projects: {}, segments: {}, uploads: {} };

  const defs = [
    {
      id: 'prj_a41c09', title: 'Shadows of Kolkata', source: 'bn', targets: ['en', 'hi'],
      minutes: 5, duration: 10800, createdH: 150, updatedMin: 12,
      plan: [...Array(12).fill('approved'), 'editing', ...Array(7).fill('review'), 'processing', 'processing', ...Array(14).fill('waiting')],
      progress: { 20: 0.35, 21: 0.1 }
    },
    {
      id: 'prj_b7e2f1', title: 'The Last Monsoon', source: 'en', targets: ['bn'],
      minutes: 5, duration: 7140, createdH: 30, updatedMin: 2,
      plan: [...Array(6).fill('review'), 'processing', 'processing', ...Array(16).fill('waiting')],
      progress: { 6: 0.55, 7: 0.2 }
    },
    {
      id: 'prj_c03d88', title: 'Night Train to Siliguri', source: 'bn', targets: ['en', 'es'],
      minutes: 5, duration: 6300, createdH: 96, updatedMin: 180,
      plan: [...Array(19).fill('approved'), 'failed', 'waiting']
    },
    {
      id: 'prj_d54f20', title: 'River of Glass', source: 'hi', targets: ['en'],
      minutes: 5, duration: 5400, createdH: 240, updatedMin: 1200,
      plan: Array(18).fill('approved')
    },
    {
      id: 'prj_e9a1b3', title: 'Untitled upload', source: 'bn', targets: ['en'],
      minutes: 5, duration: 7200, createdH: 1, updatedMin: 4,
      uploading: { received: 126, total: 300 }   // 42% of the chunks have arrived
    }
  ];

  for (const def of defs) {
    db.projects[def.id] = {
      id: def.id,
      title: def.title,
      source_language: def.source,
      target_languages: def.targets,
      segment_minutes: def.minutes,
      duration_seconds: def.duration,
      speaker_count: 3,
      ready: !def.uploading,
      segmenting_until: 0,
      upload_id: def.uploading ? 'up_seed' : null,
      created_at: now - def.createdH * 3600e3,
      updated_at: now - def.updatedMin * 60e3,
      export: { status: 'idle', progress: 0, started_at: 0, options: null, downloads: [], error: null },
      segment_ids: []
    };

    if (def.uploading) {
      db.uploads.up_seed = {
        project_id: def.id,
        total: def.uploading.total,
        received: Array.from({ length: def.uploading.received }, (_, i) => i)
      };
      continue;
    }

    makeSegments(def.id, def.duration, def.minutes).forEach((seg, i) => {
      const status = def.plan[i];
      seg.status = status;
      if (status === 'processing') seg.started_at = now - (def.progress?.[i] ?? 0.2) * PIPELINE_MS;
      if (status === 'failed') {
        seg.stage = 'lipsync';
        seg.error = { stage: 'lipsync', message: 'GPU ran out of memory while lip-syncing line 2. Retry from lip-sync.' };
      }
      if (status === 'approved') seg.approved_at = now - (def.plan.length - i) * 20 * 60e3;
      db.segments[seg.id] = seg;
      db.projects[def.id].segment_ids.push(seg.id);
    });
  }
  return db;
}
