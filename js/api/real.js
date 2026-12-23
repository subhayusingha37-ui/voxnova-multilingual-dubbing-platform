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
  reopen: id => request('POST', `/segments/${id}/reopen`)
};
