// js/domain/rules.js
// Plain logic with no DOM and no network calls.
// It decides what is wrong with a segment. The same rules colour the warnings
// in the editor and decide whether approval is blocked.
import { FAST_CPS, AUTO_STAGES, PIPELINE_STEPS } from './constants.js';

// Returns Map(lineId → [{ level: 'block' | 'warn', message }])
// "block" stops approval. "warn" asks the editor to confirm first.
export function lineIssues(lines) {
  const issues = new Map();
  const add = (id, level, message) => {
    if (!issues.has(id)) issues.set(id, []);
    issues.get(id).push({ level, message });
  };

  lines.forEach(line => {
    const text = (line.translated_text || '').trim();
    const seconds = Math.max(0.01, line.end - line.start);

    if (!text) add(line.id, 'block', 'No translation');
    if (line.voice_status === 'failed') add(line.id, 'block', 'Voice generation failed');
    if (line.lipsync?.status === 'failed') add(line.id, 'block', 'Lip-sync failed');

    if (text && [...text].length / seconds > FAST_CPS) add(line.id, 'warn', 'Too fast to read');
    if (line.lipsync?.status === 'warning') add(line.id, 'warn', 'Low lip-sync confidence');

    // One speaker cannot talk twice at the same time
    const clash = lines.some(other =>
      other !== line && other.speaker_id === line.speaker_id &&
      other.start < line.end && other.end > line.start);
    if (clash) add(line.id, 'warn', 'Overlaps another line by the same speaker');
  });
  return issues;
}

// Flat lists for the approval dialog
export function summarizeIssues(lines) {
  const blocking = [];
  const warnings = [];
  for (const [lineId, list] of lineIssues(lines)) {
    list.forEach(issue => {
      const item = { line_id: lineId, message: issue.message };
      (issue.level === 'block' ? blocking : warnings).push(item);
    });
  }
  return { blocking, warnings };
}

// State of each step in the stepper: 'done' | 'active' | 'pending' | 'failed'.
// segment.stage is the step that is running, or the step that failed.
export function stepStates(segment) {
  const states = Object.fromEntries(PIPELINE_STEPS.map(step => [step.key, 'pending']));

  if (segment.status === 'approved') {
    PIPELINE_STEPS.forEach(step => { states[step.key] = 'done'; });
  } else if (segment.status === 'review' || segment.status === 'editing') {
    AUTO_STAGES.forEach(step => { states[step.key] = 'done'; });
    states.review = 'active';
  } else if (segment.status === 'processing' || segment.status === 'failed') {
    const current = Math.max(0, AUTO_STAGES.findIndex(step => step.key === segment.stage));
    AUTO_STAGES.forEach((step, i) => {
      if (i < current) states[step.key] = 'done';
      if (i === current) states[step.key] = segment.status === 'failed' ? 'failed' : 'active';
    });
  }
  return states;
}

// The first segment in order that is not approved yet. Only this one is editable.
export function nextSegment(segments) {
  return segments.find(segment => segment.status !== 'approved') || null;
}

// Approved segments can be viewed. The next segment can be edited.
export function canOpen(segment, next) {
  return segment.status === 'approved' || next?.id === segment.id;
}
