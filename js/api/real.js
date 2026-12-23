// js/api/real.js
// The real backend client. Each function calls one Flask route.
// README.md lists every route with example JSON.
import { CONFIG } from '../config.js';
import { request, ApiError } from './http.js';

export const realApi = {
  // ----- Projects -----
  listProjects: () => request('GET', '/projects'),
  createProject: payload => request('POST', '/projects', { body: payload }),
  getProjectSegments: id => request('GET', `/projects/${id}/segments`),
  getStatus: id => request('GET', `/projects/${id}/status`),
  startExport: (id, payload) => request('POST', `/projects/${id}/export`, { body: payload }),

  // ----- Resumable upload -----
  getUploadStatus: (projectId, uploadId) =>
    request('GET', `/projects/${projectId}/upload?upload_id=${encodeURIComponent(uploadId)}`),

  // Sends one binary piece of the movie. XHR is used because it reports upload progress.
  uploadChunk(projectId, uploadId, index, total, blob, { onProgress, signal } = {}) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `${CONFIG.API_BASE}/projects/${projectId}/upload`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.setRequestHeader('X-Upload-Id', uploadId);
      xhr.setRequestHeader('X-Chunk-Index', String(index));
      xhr.setRequestHeader('X-Chunk-Total', String(total));

      xhr.upload.onprogress = e => onProgress?.(e.loaded);
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch (_) { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(data);
        else reject(new ApiError(data?.error || `Piece ${index} failed (${xhr.status})`, xhr.status, data));
      };
      xhr.onerror = () => reject(new ApiError(`Network error while sending piece ${index}.`));
      xhr.onabort = () => reject(new DOMException('Upload paused or cancelled', 'AbortError'));

      if (signal) {
        if (signal.aborted) xhr.abort();
        else signal.addEventListener('abort', () => xhr.abort(), { once: true });
      }
      xhr.send(blob);
    });
  },

  // ----- Segments -----
  getSegment: (id, lang) => request('GET', `/segments/${id}${lang ? `?lang=${lang}` : ''}`),
  saveTranscript: (id, payload) => request('PUT', `/segments/${id}/transcript`, { body: payload }),
  regenerate: (id, payload) => request('POST', `/segments/${id}/regenerate`, { body: payload }),
  approve: (id, payload) => request('POST', `/segments/${id}/approve`, { body: payload }),
  reopen: id => request('POST', `/segments/${id}/reopen`),

  // ----- Stage 2: AI providers -----
  getAiProviders: () => request('GET', '/ai/providers'),

  // ----- Cast sheet and glossary -----
  getCharacters: id => request('GET', `/projects/${id}/characters`),
  saveCharacters: (id, characters) => request('PUT', `/projects/${id}/characters`, { body: { characters } }),
  getGlossary: id => request('GET', `/projects/${id}/glossary`),
  saveGlossary: (id, glossary) => request('PUT', `/projects/${id}/glossary`, { body: { glossary } }),

  // ----- QA dashboard -----
  getQa: id => request('GET', `/projects/${id}/qa`),
  uploadQaReference: (id, payload) => request('POST', `/projects/${id}/qa/reference`, { body: payload }),
  evaluateQa: (id, payload) => request('POST', `/projects/${id}/qa/evaluate`, { body: payload }),

  // ----- Screening Room -----
  listScreenings: id => request('GET', `/projects/${id}/screenings`),
  createScreening: (id, payload) => request('POST', `/projects/${id}/screenings`, { body: payload }),
  revokeScreening: screeningId => request('POST', `/screenings/${screeningId}/revoke`),
  getScreening: (token, key) => request('GET', `/screening/${token}${key ? `?key=${encodeURIComponent(key)}` : ''}`),
  unlockScreening: (token, password) => request('POST', `/screening/${token}/unlock`, { body: { password } })
};
