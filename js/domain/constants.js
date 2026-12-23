// js/domain/constants.js
// Shared lists and labels. Change a label here and it changes on every screen.

export const LANGUAGES = {
  bn: 'Bengali', en: 'English', hi: 'Hindi', ta: 'Tamil',
  es: 'Spanish', fr: 'French', ja: 'Japanese'
};

// Language tags for the browser's built-in voice preview
export const LANG_TAGS = {
  bn: 'bn-IN', en: 'en-US', hi: 'hi-IN', ta: 'ta-IN', es: 'es-ES', fr: 'fr-FR', ja: 'ja-JP'
};

export const EMOTIONS = ['neutral', 'happy', 'angry', 'sad', 'whisper', 'shout'];

// The six automatic steps every segment goes through, in order
export const AUTO_STAGES = [
  { key: 'transcribe', label: 'Transcribe' },
  { key: 'translate', label: 'Translate' },
  { key: 'clone', label: 'Clone voice' },
  { key: 'speech', label: 'Generate speech' },
  { key: 'lipsync', label: 'Lip-sync' },
  { key: 'mix', label: 'Mix sound' }
];

// What the stepper shows: the automatic steps, then the two human steps
export const PIPELINE_STEPS = [
  ...AUTO_STAGES,
  { key: 'review', label: 'Human review' },
  { key: 'approve', label: 'Approve' }
];

// The five stages on the Queue page. Each one covers one or more automatic steps.
export const QUEUE_STAGES = [
  { key: 'transcribe', label: 'Transcribing', hint: 'Speech to text', groups: ['transcribe'] },
  { key: 'translate', label: 'Translating', hint: 'Source to target language', groups: ['translate'] },
  { key: 'clone', label: 'Cloning voices', hint: 'Voice clone and emotional speech', groups: ['clone', 'speech'] },
  { key: 'lipsync', label: 'Lip-syncing', hint: 'Match mouth movement', groups: ['lipsync'] },
  { key: 'merge', label: 'Merging', hint: 'Mix sound and join segments', groups: ['mix'] }
];

export const SEGMENT_STATUS = {
  waiting: { label: 'Waiting', tone: 'muted' },
  processing: { label: 'Processing', tone: 'info' },
  review: { label: 'Ready for review', tone: 'warn' },
  editing: { label: 'In editing', tone: 'violet' },
  approved: { label: 'Approved', tone: 'ok' },
  failed: { label: 'Failed', tone: 'bad' }
};

export const PROJECT_STATUS = {
  uploading: { label: 'Uploading', tone: 'info' },
  segmenting: { label: 'Splitting movie', tone: 'info' },
  processing: { label: 'Processing', tone: 'info' },
  in_review: { label: 'In review', tone: 'warn' },
  needs_attention: { label: 'Needs attention', tone: 'bad' },
  ready_to_export: { label: 'Ready to export', tone: 'ok' },
  exporting: { label: 'Exporting', tone: 'info' },
  completed: { label: 'Exported', tone: 'ok' }
};

// Reading speed limit. Above this many characters per second, a line is "too fast".
export const FAST_CPS = 17;
