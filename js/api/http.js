// js/api/http.js
// Shared fetch helper for the real Flask backend.
// Every failure is turned into an ApiError, so screens only need one catch block.
import { CONFIG } from '../config.js';

export class ApiError extends Error {
  constructor(message, status = 0, body = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body; // the JSON that Flask sent back, if any (for example a list of issues)
    this.code = body?.code || null;   // short machine code, for example "not_exported"
  }
}

// request('GET', '/projects')
// request('POST', '/projects', { body: { title: 'Shadows' } })
export async function request(method, path, { body, signal } = {}) {
  const init = { method, headers: { Accept: 'application/json' }, signal };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(CONFIG.API_BASE + path, init);
  } catch (err) {
    if (err.name === 'AbortError') throw err;
    throw new ApiError('Cannot reach the server. Check that Flask is running.');
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(data?.error || `Request failed (${res.status})`, res.status, data);
  }
  return data;
}
