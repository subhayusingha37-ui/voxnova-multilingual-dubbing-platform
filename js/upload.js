// js/upload.js
// Resumable upload. The movie is cut into pieces (8 MB by default) and sent one by one.
// If the connection drops, only the piece in flight is lost. Pieces the server
// already has are skipped, so an upload can carry on after a page reload.
import { CONFIG } from './config.js';

const MiB = 1024 * 1024;
const MAX_ATTEMPTS = 5;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class ResumableUpload {
  // onProgress receives:
  //   { state, sent, total, fraction, doneChunks, totalChunks, speed, eta, attempt?, message? }
  // state is one of: uploading, paused, retrying, done, cancelled
  constructor({ api, projectId, uploadId, file, onProgress }) {
    this.api = api;
    this.projectId = projectId;
    this.uploadId = uploadId;
    this.file = file;
    this.onProgress = onProgress || (() => {});
    this.pieceBytes = CONFIG.CHUNK_MB * MiB;
    this.totalChunks = Math.max(1, Math.ceil(file.size / this.pieceBytes));
    this.done = new Set();
    this.doneBytes = 0;       // bytes of finished pieces, including pieces from earlier sessions
    this.sessionBytes = 0;    // bytes finished in this session (used for the speed)
    this.inFlight = 0;        // bytes of the piece that is being sent right now
    this.startedAt = 0;
    this.paused = false;
    this.cancelled = false;
    this.controller = null;   // AbortController for the piece in flight
    this.wake = null;         // resolves the wait while paused
  }

  pieceSize(index) {
    return Math.min(this.pieceBytes, this.file.size - index * this.pieceBytes);
  }

  // Starts or resumes the upload. Resolves with the server's last reply.
  async start() {
    this.cancelled = false;
    const status = await this.api.getUploadStatus(this.projectId, this.uploadId);
    this.done = new Set(status.received || []);
    this.doneBytes = [...this.done].reduce((sum, i) => sum + this.pieceSize(i), 0);
    this.sessionBytes = 0;
    this.startedAt = performance.now();
    this.report('uploading');

    let reply = null;
    for (let i = 0; i < this.totalChunks; i++) {
      if (this.done.has(i)) continue;
      await this.waitWhilePaused();
      if (this.cancelled) throw this.abortError();

      reply = await this.sendPiece(i);

      const size = this.pieceSize(i);
      this.done.add(i);
      this.doneBytes += size;
      this.sessionBytes += size;
      this.inFlight = 0;
      this.report('uploading');
    }
    this.report('done');
    return reply || status;
  }

  // Sends one piece. Failed pieces are retried with a growing pause between tries.
  async sendPiece(index) {
    const start = index * this.pieceBytes;
    const blob = this.file.slice(start, start + this.pieceSize(index));

    for (let attempt = 1; ; attempt++) {
      try {
        this.controller = new AbortController();
        this.inFlight = 0;
        return await this.api.uploadChunk(this.projectId, this.uploadId, index, this.totalChunks, blob, {
          signal: this.controller.signal,
          onProgress: loaded => {
            this.inFlight = loaded;
            this.report('uploading');
          }
        });
      } catch (err) {
        if (this.cancelled) throw this.abortError();

        // Paused on purpose: wait for resume, then send this same piece again
        if (err.name === 'AbortError' && this.paused) {
          await this.waitWhilePaused();
          attempt--;
          continue;
        }
        if (err.name === 'AbortError' || attempt >= MAX_ATTEMPTS) throw err;

        this.report('retrying', { attempt, message: err.message });
        await sleep(1000 * 2 ** (attempt - 1));
      }
    }
  }

  waitWhilePaused() {
    if (!this.paused) return Promise.resolve();
    this.report('paused');
    return new Promise(resolve => { this.wake = resolve; });
  }

  pause() {
    if (this.paused || this.cancelled) return;
    this.paused = true;
    this.controller?.abort();   // the piece in flight is sent again on resume
    this.report('paused');
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.wake?.();
    this.wake = null;
    this.report('uploading');
  }

  cancel() {
    this.cancelled = true;
    this.paused = false;
    this.controller?.abort();
    this.wake?.();
    this.wake = null;
    this.report('cancelled');
  }

  report(state, extra = {}) {
    const sent = Math.min(this.file.size, this.doneBytes + this.inFlight);
    const seconds = (performance.now() - this.startedAt) / 1000;
    const speed = seconds > 0.5 ? (this.sessionBytes + this.inFlight) / seconds : 0;
    this.onProgress({
      state,
      sent,
      total: this.file.size,
      fraction: this.file.size ? sent / this.file.size : 0,
      doneChunks: this.done.size,
      totalChunks: this.totalChunks,
      speed,
      eta: speed > 0 ? (this.file.size - sent) / speed : null,
      ...extra
    });
  }

  abortError() {
    return new DOMException('Upload paused or cancelled', 'AbortError');
  }
}
