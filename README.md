# Vox Nova

A multilingual AI dubbing studio for film editors. Plain HTML, CSS and JavaScript in the browser, with a self-hosted Flask backend, SQLite, ffmpeg and local disk storage. No build step, no npm, no third-party keys in the browser.

**What is real and what is simulated**

| Part | Today |
|---|---|
| Upload (resumable 8 MB pieces), split into segments, playback, editing, approval rules, reopen, export, downloads, export history | **Real.** Real ffmpeg cuts, real waveform, real MP4/MOV/MKV files |
| Speech-to-text | **Real when installed.** faster-whisper runs locally (model `base`, downloaded once). Falls back to simulated lines if it is missing or finds no speech |
| Translation | **Real when online.** Google's free endpoint, with MyMemory as fallback and optional LibreTranslate. Falls back to simulated text |
| Neural voices | **Real when installed.** edge-tts voices per language, needs internet. Exports use the dubbed audio only when every segment of a language has finished its dub; otherwise they keep the original audio and say so |
| Speaker grouping | **Real.** A lightweight numpy clustering guesses which speaker is talking. You can name the speakers in the Cast sheet |
| Live Dubbing | **Real when installed.** Microphone to subtitles over a WebSocket (`/ws/live`), optional spoken translation |
| QA dashboard | **Real.** WER, BLEU, chrF and timing scores against a reference `.srt` you upload. COMET is optional |
| Screening Room | **Real.** Password-protected share links for finished movies, with expiry, QR codes and revoke. Works on the same Wi-Fi |
| Lip-sync, voice cloning, music separation | **Simulated.** Not built yet |

Set `VOXNOVA_AI=0` to force the simulated pipeline everywhere. Demo mode (no Flask) is always simulated.

---

## Run it (Windows, first time)

You need three things on the PC:

1. **Python 3.10 or newer.** Check with `python --version` in a terminal. If it is missing, install it from [python.org](https://www.python.org/downloads/) and tick **"Add python.exe to PATH"** in the installer.
2. **ffmpeg and ffprobe** on the PATH. Check with `ffmpeg -version`. Easiest install: open a terminal and run
   ```
   winget install --id Gyan.FFmpeg -e
   ```
   then close and reopen the terminal. (Or download a build from ffmpeg.org and add its `bin` folder to PATH.)
3. **Chrome** (or Edge).

The AI features need a few free Python packages. Install them once:

```
python -m pip install -r backend\requirements.txt
```

The first real transcription downloads the speech model (about 150 MB for `base`). Without the packages the app still runs, using simulated AI.

Then:

1. Open the `vox-nova` folder in File Explorer and double-click **`start-vox-nova.bat`**.
   The first run installs Flask (a few seconds); after that it starts the server. Keep the black window open while you use the app.
2. Open **http://127.0.0.1:8080** in Chrome.
3. **Windows Firewall:** if Windows asks whether Python may communicate on networks, click **Allow** for private networks (or Cancel, it is not required). The server listens on `127.0.0.1` only, which means this PC and nothing else.
4. To stop the server: click the black window and press **Ctrl+C**, or just close it.

If Chrome says the site cannot be reached, look at the black window: it prints the address it is using and any error (usually ffmpeg is missing or port 8080 is already in use).

### Start it from a terminal or VS Code

Open the `vox-nova` folder in VS Code, then **Terminal → New Terminal**:

```powershell
cd backend
python -m pip install -r requirements.txt
python app.py
```

The server prints:

```
  Vox Nova server
  Website + API : http://127.0.0.1:8080
  Storage       : ...\vox-nova\backend\storage
  Pipeline      : 90s per segment, 4 at a time
  Press Ctrl+C to stop.
```

Optional settings (set them in the same terminal before `python app.py`):

| Variable | Default | Meaning |
|---|---|---|
| `VOXNOVA_PORT` | `8080` | Port to open in Chrome |
| `VOXNOVA_HOST` | `0.0.0.0` | Listen on the network, so phones on the same Wi-Fi can open Screening Room links. Set `127.0.0.1` to keep the app on this PC only. Windows Firewall will ask the first time |
| `VOXNOVA_PIPELINE_MS` | `90000` | Simulated time per segment. `4000` makes tests quick |
| `VOXNOVA_AI` | `1` | `0` turns off every real AI provider |
| `VOXNOVA_WHISPER_MODEL` | `base` | `small` is more accurate and slower on CPU |
| `VOXNOVA_LIBRETRANSLATE` | empty | Optional self-hosted LibreTranslate URL, tried before the free web endpoints |
| `VOXNOVA_AI_TIMEOUT_MS` | `600000` | A stuck AI pass is marked failed after this long |

### Try it with the sample film

`test-assets/small-film.mp4` is a 3-minute, 3.8 MB test pattern film with sound. Upload it on **New project**, pick **2 minutes** segments and target language **English**, wait for both segments to finish (fast with `VOXNOVA_PIPELINE_MS=4000`), edit line 1, approve segment 1 ("Approve with warnings?" → "Approve anyway"), approve segment 2, then **Merge & export**.

### Start again from a clean slate

Stop the server, delete the folder `backend/storage`, and start the server again. The database, uploads, projects and exports are all recreated empty. Nothing else needs resetting.

---

## Folder map

```
vox-nova/
  index.html                 page shell: top bar, #view, toasts, dialogs
  start-vox-nova.bat         double-click launcher: installs Flask, starts the server
  test-assets/
    small-film.mp4           3-minute sample film for trying the app and the smoke test
  css/
    tokens.css               colours, type and spacing (dark default, light overrides)
    components.css           buttons, fields, badges, tables, dialogs, toasts
    pages.css                dashboard, new project, overview, export, queue
    editor.css               segment editor: monitor, right dock, rail, floating window, timeline
  js/
    app.js                   start-up: routes, top bar, shortcut help
    router.js                hash router (#/projects/:id and so on)
    config.js                USE_MOCK, API_BASE, FPS, timings
    upload.js                resumable upload (8 MB pieces)
    api/
      http.js                fetch helper and ApiError
      real.js                the Flask client (one function per route)
      index.js               picks the mock or the real client
    mock/
      data.js                sample projects, lines, tracks and waveforms (demo mode)
      mock-api.js            fake backend with the same shapes as real.js
    domain/
      constants.js           labels, stages, languages
      rules.js               approval rules: blocking problems and warnings
    state/
      history.js             undo and redo
      autosave.js            saves the draft shortly after editing stops
    ui/                      shared helpers: DOM, icons, dialogs, format, chrome, resizer, toast
    components/
      stepper.js             pipeline steps (shown in the Pipeline tab)
      player.js              monitor: real <video> playback, clock, frame step, scrub
      timeline.js            waveform, speaker, music and effect lanes; drag/trim; zoom
      transcript.js          editable table of lines (cards when the dock is narrow)
      voice-panel.js         speaker name, voice, pitch, speed, intensity, re-clone
      lipsync-panel.js       per-line lip-sync status and strength
      sound-panel.js         dialogue, music and effects mixer
      shortcuts.js           keyboard help dialog
    screens/
      dashboard.js           project list
      new-project.js         drag-and-drop upload, resumable
      project-overview.js    segment cards in order, Cast & glossary, QA link
      segment-editor.js      the working screen for one segment
      export.js              format, resolution, subtitles, downloads, Screening Room links, export history
      queue.js               live stages, running segments, errors with Retry
      live.js                Live Dubbing: microphone to subtitles over WebSocket
      qa.js                  QA dashboard: AI coverage, provider status, scores
      screening.js           public Screening Room viewer (password, movie player)
  backend/
    app.py                   starts Flask; serves the website and the API on one address
    api.py                   every route, including /ws/live
    ai.py                    real AI providers: faster-whisper, translation, edge-tts, diarization (all optional)
    metrics.py               WER, BLEU, chrF, timing and reference .srt reader for QA
    config.py                paths, port, languages, voices, simulated pipeline timings, AI settings
    db.py                    SQLite helper (JSON columns become lists and dicts)
    schema.sql               tables: projects, uploads, segments
    serializers.py           database rows → the JSON shapes the screens expect
    content.py               placeholder lines, speakers, tracks, mix, waveforms
    media.py                 ffmpeg/ffprobe: probe, split, waveform, concat, encode, SRT, audio
    pipeline.py              background worker: splits films, moves segments through the steps, renders exports
    errors.py                ApiError → { "error": ..., "code": ... }
    smoke_test.py            end-to-end API test with a real film
    requirements.txt         Flask, plus the optional AI and WebSocket packages
    storage/                 created on first start (database, films, segments, exports)
```

---

## The segment editor

The monitor takes the full left side, so the whole picture is always visible (`object-fit: contain`, no cropping). Everything else lives in one **right-side dock** with six tabs:

**Transcript · Timeline · Voice · Lip-sync · Sound · Pipeline**

| Control | What it does |
|---|---|
| Tab strip | Switch panels. Click, or focus it and use ← / → / Home / End |
| Splitter between monitor and dock | Drag to change the dock width (280–900 px), or focus it and press ← / → |
| Hide button (top-right of the dock) | Collapses the dock into a 44 px rail. Click any vertical tab on the rail, or its open button, to bring the dock back on that tab |
| Pop-out button | Opens the dock as a floating window inside the editor. Drag it by the grip on its header, resize from the bottom-right corner. Double-click the grip, or press the dock button, to dock it back on the right |
| Pipeline tab | The six processing steps for this segment, vertical, with Done / Now / Failed / Next |
| Narrow screens | Below 760 px wide the dock stacks under the monitor |

The dock width, open tab, hidden state and floating position/size are remembered in the browser (`localStorage` key `voxnova.layout`). If a window ever looks wrong, open DevTools → Console and run `localStorage.removeItem('voxnova.layout')`, then reload.

In the **Transcript** tab, rows become stacked cards when the dock is narrow (about 860 px) and a table when the dock is wide, so nothing is squeezed or cut off.

### Editor keys

| Key | Action |
|---|---|
| Space | Play or pause |
| ← / → | Previous or next frame (pauses first) |
| ↑ / ↓ | Previous or next line |
| O | Original or Dubbed picture (only when a dubbed track exists; hidden in Stage 1) |
| Esc | Clear the line selection |
| Ctrl+Z / Ctrl+Shift+Z (or Ctrl+Y) | Undo / redo |
| Ctrl+S | Save the draft now |
| Ctrl+Enter | Approve and open the next segment |
| ? | Show the full list |

Space and the arrow keys stay out of the way while a text field, slider, button or drop-down has focus; the Ctrl shortcuts work everywhere in the editor.

---

## Rules the screens follow

- Only the first segment that is not approved can be edited. Later segments are read-only and show "Locked until segment N is approved".
- An approved segment is read-only until you press **Reopen to edit**.
- Approval is blocked by a missing translation, failed voice generation or failed lip-sync. Warnings (text too fast to read, low lip-sync confidence, overlapping lines from one speaker) need confirmation.
- Export unlocks when every segment is approved.
- The draft autosaves 1.5 s after the last change. The header shows Unsaved changes, Saving, Saved, or Not saved.

---

## Flask routes

Every response is JSON, except `GET /files/...` which streams the stored video, audio or subtitle file. Errors use this shape:

```json
{ "error": "Approve every segment before exporting.", "code": "not_all_approved" }
```

Blocking and warning errors also carry `"issues": [{ "line_id": "...", "message": "..." }]`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/projects` | Dashboard and queue list |
| POST | `/projects` | Create a project and an upload session |
| GET | `/projects/<id>/upload?upload_id=...` | Which pieces have arrived (resume) |
| POST | `/projects/<id>/upload` | Send one piece; the last piece joins them and starts the split |
| GET | `/projects/<id>/segments` | Segment cards for the overview |
| GET | `/projects/<id>/status` | Polled every 2 s: stages, running segments, export |
| POST | `/projects/<id>/export` | Start rendering the final files |
| GET | `/segments/<id>?lang=<code>` | Full working copy for the editor |
| PUT | `/segments/<id>/transcript` | Save the draft (autosave and Save button) |
| POST | `/segments/<id>/regenerate` | Re-run simulated steps (segment, line or speaker) |
| POST | `/segments/<id>/approve` | Approve, optionally accepting warnings |
| POST | `/segments/<id>/reopen` | Make an approved segment editable again |
| GET | `/files/<path>` | Stream a stored file (videos, exports, subtitles) |
| GET | `/health` | `{ "ok": true, "storage": "..." }` |

### 1. `GET /projects`

```json
{
  "projects": [
    {
      "id": "prj_5b3cf6",
      "title": "small-film",
      "source_language": "bn",
      "target_languages": ["en"],
      "segment_minutes": 2,
      "duration_seconds": 180.0,
      "status": "completed",
      "counts": { "waiting": 0, "processing": 0, "review": 0, "editing": 0, "approved": 2, "failed": 0 },
      "upload_progress": null,
      "segments_total": 2,
      "segments_approved": 2,
      "error": null,
      "created_at": "2026-12-21T17:01:11.534Z",
      "updated_at": "2026-12-21T17:30:14.675Z"
    }
  ]
}
```

`status` is one of `uploading`, `segmenting`, `processing`, `in_review`, `ready_to_export`, `exporting`, `needs_attention` or `completed`. While an upload is running, `upload_progress` is `{ "received": 3, "total": 24 }`.

### 2. `POST /projects`

Request:

```json
{
  "title": "The Last Monsoon",
  "source_language": "bn",
  "target_languages": ["en", "hi"],
  "segment_minutes": 2,
  "speaker_count": 2,
  "file": { "name": "monsoon.mp4", "size": 2147483648, "type": "video/mp4", "duration_seconds": 7140, "width": 1920, "height": 1080 }
}
```

`segment_minutes` must be `2`, `5` or `10`. `speaker_count` is clamped to 1–12 (0 means automatic, stored as 3).

Response:

```json
{
  "project": { "id": "prj_b7e2f1", "title": "The Last Monsoon", "status": "uploading", "segments_total": 0 },
  "upload": { "upload_id": "up_4f1c2a9b", "chunk_bytes": 8388608, "total_chunks": 256 }
}
```

### 3. `GET /projects/<id>/upload?upload_id=<upload_id>`

```json
{ "received": [0, 1, 2, 3, 4], "total": 256, "complete": false }
```

### 4. `POST /projects/<id>/upload`

Raw bytes, not multipart. Headers: `Content-Type: application/octet-stream`, `X-Upload-Id`, `X-Chunk-Index` (0-based), `X-Chunk-Total`. Pieces are stored in `storage/uploads/<upload_id>/`. When the last piece arrives, the server joins them into `storage/projects/<id>/source.<ext>`, probes the duration, creates placeholder segment rows and splits the film in a background thread.

Response:

```json
{ "received": 5, "total": 256, "complete": false }
```

How the split works: H.264/AAC films are cut at keyframes with stream copy (`-c copy`, stored as `split_mode: "copy"`). Other codecs keep the video stream and convert audio to AAC (`copy_video`), or are fully converted to H.264/AAC (`encode`). Each segment gets its own file `storage/projects/<id>/segments/seg_NNN.mp4`.

### 5. `GET /projects/<id>/segments`

```json
{
  "project": { "id": "prj_5b3cf6", "title": "small-film", "status": "completed", "segments_total": 2, "segments_approved": 2 },
  "segments": [
    {
      "id": "seg_5b3cf6_001", "index": 1, "start": 0.0, "end": 120.0, "duration": 120.0,
      "status": "approved", "stage": null, "progress": 1.0, "error": null,
      "lines_count": 9, "warnings_count": 1, "blocking_count": 0
    },
    {
      "id": "seg_5b3cf6_002", "index": 2, "start": 120.0, "end": 180.0, "duration": 60.0,
      "status": "approved", "stage": null, "progress": 1.0, "error": null,
      "lines_count": 8, "warnings_count": 0, "blocking_count": 0
    }
  ]
}
```

### 6. `GET /projects/<id>/status`

Polled every 2 s by the overview, queue and export screens.

```json
{
  "project_id": "prj_5b3cf6",
  "status": "completed",
  "counts": { "waiting": 0, "processing": 0, "review": 0, "editing": 0, "approved": 2, "failed": 0 },
  "segments": [
    { "id": "seg_5b3cf6_001", "index": 1, "status": "approved", "stage": null, "progress": 1.0, "eta_seconds": null, "error": null }
  ],
  "stages": {
    "transcribe": { "label": "Transcribing", "done": 2, "running": 0, "total": 2, "progress": 1.0, "eta_seconds": 0 },
    "translate": { "label": "Translating", "done": 2, "running": 0, "total": 2, "progress": 1.0, "eta_seconds": 0 },
    "clone": { "label": "Cloning voices", "done": 2, "running": 0, "total": 2, "progress": 1.0, "eta_seconds": 0 },
    "lipsync": { "label": "Lip-syncing", "done": 2, "running": 0, "total": 2, "progress": 1.0, "eta_seconds": 0 },
    "merge": { "label": "Merging", "done": 2, "running": 0, "total": 2, "progress": 1.0, "eta_seconds": 0 }
  },
  "export": {
    "status": "ready",
    "progress": 1.0,
    "downloads": [
      {
        "id": "movie-en", "kind": "movie", "language": "en",
        "label": "Movie · English · Source MP4 · original audio",
        "filename": "small-film_en_source.mp4",
        "url": "/files/exports/prj_5b3cf6/small-film_en_source.mp4",
        "size_bytes": 4039337
      },
      {
        "id": "audio-en", "kind": "audio", "language": "en",
        "label": "Audio · English · AAC 256 kbps · original mix",
        "filename": "small-film_en_audio.m4a",
        "url": "/files/exports/prj_5b3cf6/small-film_en_audio.m4a",
        "size_bytes": 2581342
      },
      {
        "id": "subtitles-en", "kind": "subtitles", "language": "en",
        "label": "Subtitles · English · SRT",
        "filename": "small-film_en.srt",
        "url": "/files/exports/prj_5b3cf6/small-film_en.srt",
        "size_bytes": 993
      }
    ],
    "error": null
  }
}
```

A running segment reports its current simulated step in `stage` (`transcribe`, `translate`, `clone`, `speech`, `lipsync`, `mix`) and `eta_seconds`. `export.status` is `idle`, `rendering`, `ready` or `error`; on error `export.error` holds the message and the Export screen shows it.

### 7. `POST /projects/<id>/export`

Request:

```json
{ "languages": ["en"], "format": "mp4", "resolution": "Source", "subtitles": "srt", "audio_format": "aac", "include_stems": false }
```

- `format`: `mp4`, `mov` or `mkv`
- `resolution`: `1080p`, `720p`, `480p` or `Source`
- `subtitles`: `off`, `srt` (separate `.srt` file) or `burned` (drawn into the picture)
- `audio_format`: `aac` (`.m4a`, 256 kbps) or `wav` (48 kHz, 24-bit)
- `include_stems`: adds `original_mix.wav` (the original mix, not separated stems)

Response: `{ "job_id": "job_9c0d1e", "status": "rendering" }`. If any segment is not approved, the server returns 409 with `code: "not_all_approved"`.

How the export works: when the split used stream copy, the segment files are joined with stream copy (`concat`), so the picture is not re-encoded; otherwise (or for burned subtitles, or a different resolution) the segments are encoded to H.264/AAC. Files are written to `storage/exports/<id>/` and appear in `export.downloads`. In Stage 1 the audio track is the original film audio and every label says so.

### 8. `GET /segments/<id>?lang=<code>`

The full working copy for the editor. `lang` defaults to the first target language.

```json
{
  "id": "seg_5b3cf6_002",
  "project_id": "prj_5b3cf6",
  "project_title": "small-film",
  "target_languages": ["en"],
  "locked_by": null,
  "index": 2,
  "start": 120.0,
  "end": 180.0,
  "status": "editing",
  "stage": null,
  "progress": 1,
  "error": null,
  "source_language": "bn",
  "target_language": "en",
  "revision": 6,
  "approved_at": null,
  "video": {
    "original_url": "/files/projects/prj_5b3cf6/segments/seg_002.mp4",
    "dubbed_url": "/files/projects/prj_5b3cf6/segments/seg_002.mp4"
  },
  "waveform": [0.135, 0.129, 0.129, 0.129],
  "speakers": [
    { "id": "spk-1", "name": "Speaker 1", "voice_id": "en-aria", "pitch": 0, "speed": 1, "intensity": 70, "clone_quality": 0.9, "sample_seconds": 7.5 }
  ],
  "voices": [
    { "id": "en-aria", "name": "Aria", "gender": "Female", "style": "Warm" }
  ],
  "lines": [
    {
      "id": "seg_5b3cf6_002-L01", "speaker_id": "spk-1", "start": 124.958, "end": 127.75,
      "original_text": "(original line 1)", "translated_text": "Segment two — edited in the new layout.",
      "emotion": "happy", "emotion_intensity": 56,
      "voice_status": "ready",
      "lipsync": { "status": "off_screen", "confidence": null, "offset_ms": 4 }
    }
  ],
  "tracks": {
    "music": [{ "id": "m-1", "start": 121.083, "end": 180.0, "label": "Piano motif" }],
    "effects": [{ "id": "e-1", "start": 149.458, "end": 150.875, "label": "Thunder" }]
  },
  "mix": { "dialogue_db": 0, "music_db": -10, "effects_db": -6, "music_muted": false, "effects_muted": false, "duck_enabled": true, "duck_amount": 60, "loudness_target": -23 },
  "lipsync_strength": 81,
  "updated_at": "2026-12-21T17:30:14.675Z"
}
```

- `waveform` has one peak (0 to 1) per half second, shortened here. It is measured from the segment's real audio (flat fallback for silent files).
- `video` holds URLs for the real segment file. `dubbed_url` equals `original_url` in Stage 1; when a real dubbed track exists they differ and the monitor shows the Original / Dubbed switch.
- `locked_by` is `null`, or `{ "id": "...", "index": 1 }` for the first earlier segment that is not approved.
- Status values: `waiting`, `processing`, `review`, `editing`, `approved`, `failed`.
- `lipsync.status`: `synced`, `off_screen` or `failed`; `lipsync.confidence` is `null` for off-screen lines.

### 9. `PUT /segments/<id>/transcript`

Saves the draft. Called by autosave and by the Save button.

```json
{
  "language": "en",
  "lines": [
    { "id": "seg_5b3cf6_002-L01", "speaker_id": "spk-1", "start": 124.958, "end": 127.75, "translated_text": "Segment two — edited in the new layout.", "emotion": "happy", "emotion_intensity": 56 }
  ],
  "speakers": [{ "id": "spk-1", "name": "Speaker 1", "voice_id": "en-aria", "pitch": 0, "speed": 1, "intensity": 70 }],
  "mix": { "dialogue_db": 0, "music_db": -10, "effects_db": -6, "music_muted": false, "effects_muted": false, "duck_enabled": true, "duck_amount": 60, "loudness_target": -23 },
  "lipsync_strength": 81
}
```

Response: `{ "revision": 7, "saved_at": "2026-12-21T17:31:02.000Z", "status": "editing" }`. The first save of a segment in `review` changes it to `editing`. Drafts are stored per language.

Errors: 409 with `code` `read_only` (approved), `processing` (waiting or processing) or `locked` (an earlier segment is not approved).

### 10. `POST /segments/<id>/regenerate`

Three scopes:

```json
{ "scope": "segment", "from_stage": "lipsync" }
```

```json
{ "scope": "line", "line_id": "seg_5b3cf6_002-L01", "stage": "lipsync" }
```

```json
{ "scope": "speaker", "speaker_id": "spk-1" }
```

Response: `{ "job_id": "job_3f8a21", "status": "processing", "stage": "lipsync" }`.

`from_stage` is one of `transcribe`, `translate`, `clone`, `speech`, `lipsync`, `mix`. A `segment` scope restarts the segment from that step. A `line` scope with `stage: "lipsync"` re-runs lip-sync for that line only (about 2 seconds); any other `line` stage re-runs its voice. A `speaker` scope re-clones that voice and runs the rest of the segment again. Approved segments must be reopened first (409).

### 11. `POST /segments/<id>/approve`

```json
{ "language": "en", "accept_warnings": false }
```

Response:

```json
{
  "id": "seg_5b3cf6_002",
  "status": "approved",
  "approved_at": "2026-12-21T17:29:12.236Z",
  "next_segment_id": null,
  "project": { "id": "prj_5b3cf6", "segments_total": 2, "segments_approved": 2 }
}
```

Errors (all 409):

- `bad_state`: the segment is not in review or editing.
- `locked`: an earlier segment is not approved.
- `blocking_issues`: `issues` lists lines that must be fixed.
- `warnings`: `issues` lists lines to confirm. Resend with `accept_warnings: true`.

`next_segment_id` is `null` after the last segment.

### 12. `POST /segments/<id>/reopen`

Response: `{ "id": "seg_5b3cf6_002", "status": "editing" }`. Returns 409 if the segment is not approved. The project goes back to `in_review` until the segment is approved again.

### 13. `GET /files/<path>` and `GET /health`

`GET /files/projects/prj_5b3cf6/segments/seg_002.mp4` streams a segment with HTTP range support (so Chrome can seek and play it). `GET /files/exports/...` streams export files the same way.

`GET /health` → `{ "ok": true, "storage": "C:\\...\\vox-nova\\backend\\storage" }`.

---

### Stage 2 routes

These were added with the AI, Live, QA and Screening Room work. All return JSON except the file, QR and WebSocket routes.

| Method | Path | Purpose |
|---|---|---|
| GET | `/ai/providers` | Which AI providers are available, and whether live mode is ready |
| GET / PUT | `/projects/<id>/characters` | Cast sheet: speaker names, descriptions and notes |
| GET / PUT | `/projects/<id>/glossary` | Protected terms with preferred translations, optionally per language |
| GET | `/projects/<id>/qa` | QA dashboard: AI coverage, provider status, scores per language |
| POST | `/projects/<id>/qa/reference` | Upload a reference `.srt` for one language (`{ language, name, text }`) |
| POST | `/projects/<id>/qa/evaluate` | Score against the reference (`{ language? }`) |
| GET / POST | `/projects/<id>/screenings` | List or create Screening Room links (`{ password?, expires_hours? }`); creating needs a finished export |
| POST | `/screenings/<id>/revoke` | Close a link |
| GET | `/screening/<token>` | Public viewer data (`?key=` after unlocking); lists only movie and subtitle files |
| POST | `/screening/<token>/unlock` | Check the password, returns a short-lived key |
| GET | `/screening/<token>/file/<download_id>` | Stream a shared file (needs the key when a password is set) |
| GET | `/screening/<token>/qr.svg?target=lan\|local` | QR code for the link |
| WebSocket | `/ws/live` | Live Dubbing: `start`, `chunk`, `stop`, `ping` in; `status`, `subtitle`, `audio`, `error` out |

Screening links are served from this computer while it runs. Phones on the same Wi-Fi need `VOXNOVA_HOST=0.0.0.0` (the default) and an allowed firewall port.

## Smoke test

`backend/smoke_test.py` exercises the whole API against a running server with a real film: create, upload in pieces, split, check AI providers, save the cast sheet and glossary, score QA against a reference subtitle file, edit, approve with warnings, export, download every file, check export history, create and unlock a password-protected Screening Room link, close it, reopen a segment, retry it and regenerate one line. It leaves its project in storage.

```powershell
# terminal 1
cd backend
$env:VOXNOVA_PIPELINE_MS = "4000"
python app.py

# terminal 2
cd backend
python smoke_test.py "..\test-assets\small-film.mp4"
```

The last line prints `PASS: upload, split, providers, cast/glossary, QA, edit, approve, export, download, screening, reopen and retry.` To test a bigger film, pass its path instead; the 130 s, 29 MB test film used during development is not included.

---

## Demo mode (no backend)

The front end still works without Flask: set `USE_MOCK: true` in `js/config.js`, serve the `vox-nova` folder with any static server (`python -m http.server 8080` from inside `vox-nova`), and open `http://localhost:8080`. Five sample projects live in the browser (`localStorage` key `voxnova.mock.v1`); the **Demo data · reset** chip in the top bar restores them.

| | Demo (`USE_MOCK: true`) | Flask (`USE_MOCK: false`, default) |
|---|---|---|
| Processing | Simulated, 90 s per segment, 4 at a time | Simulated in Stage 1, same timings |
| Exports | JSON manifests labelled as demo files | Real MP4/MOV/MKV, audio track, SRT |
| Monitor | A simulated picture with subtitles | Real segment video with sound |
| Voice preview | The browser's built-in speech (not the cloned voice) | Same |
| Storage | localStorage | `backend/storage` (SQLite + files) |

---

## Not built yet

- Voice cloning and lip-sync. Dubbed speech uses stock neural voices, and lip-sync is still simulated.
- Live Dubbing has not been tested with a real microphone in every browser yet.
- Uploading a replacement clone sample. It needs its own route, for example `POST /segments/<id>/speakers/<speaker_id>/sample`.
- Accounts, multiple simultaneous editors and project deletion from the UI.
- Cloud hosting. For public use, move the static front end to Netlify/Cloudflare Pages, Flask to Render/Railway/Fly.io or a small VPS, files to Cloudflare R2, and the database to Neon/Supabase; the laptop should only be used for development.
