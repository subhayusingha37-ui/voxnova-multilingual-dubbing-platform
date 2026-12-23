// js/config.js
// ------------------------------------------------------------
// Central settings. Edit this file to connect the front end to Flask.
// ------------------------------------------------------------
export const CONFIG = {
  // true  = use the built-in demo data (no backend needed)
  // false = call the Flask routes listed in README.md
  USE_MOCK: false,

  // Leave empty when Flask serves this folder on the same address.
  // Otherwise use something like 'http://localhost:5000'.
  API_BASE: '',

  FPS: 24,                       // film frame rate: timecodes and frame stepping
  SEGMENT_MINUTES: 5,            // default segment length in the New project form
  CHUNK_MB: 8,                   // size of each piece in a resumable upload
  AUTOSAVE_MS: 1500,             // wait this long after the last edit before saving
  POLL_MS: 2000,                 // how often processing screens refresh progress
  MOCK_LATENCY_MS: [150, 400],   // fake network delay (demo mode only)
  MOCK_UPLOAD_MBPS: 90           // fake upload speed (demo mode only)
};
