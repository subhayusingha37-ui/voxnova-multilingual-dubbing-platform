-- backend/schema.sql
-- The database. Run automatically on start-up by db.init_db().
-- JSON columns hold text; db.py loads them into Python lists and dicts.

CREATE TABLE IF NOT EXISTS projects (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  source_language   TEXT NOT NULL,
  target_languages  TEXT NOT NULL,            -- JSON array, for example ["en","hi"]
  segment_minutes   INTEGER NOT NULL,
  speaker_count     INTEGER NOT NULL DEFAULT 3,
  duration_seconds  REAL NOT NULL DEFAULT 0,
  upload_id         TEXT,
  source_name       TEXT,                     -- original file name, for example "my-film.mp4"
  video_path        TEXT,                     -- relative to storage/, for example projects/prj_x/source.mp4
  split_mode        TEXT,                     -- copy, copy_video or encode (how the segments were cut)
  ready             INTEGER NOT NULL DEFAULT 0,   -- 1 after the film has been split into segments
  segmenting        INTEGER NOT NULL DEFAULT 0,   -- 1 while ffmpeg is working
  error             TEXT,                     -- why splitting failed, if it did
  export            TEXT NOT NULL DEFAULT '{}',   -- JSON: status, progress, options, downloads, history
  characters        TEXT NOT NULL DEFAULT '[]',   -- JSON: cast sheet [{id, name, description, notes}]
  glossary          TEXT NOT NULL DEFAULT '[]',   -- JSON: [{id, source, target, language, note, case_sensitive}]
  qa                TEXT NOT NULL DEFAULT '{}',   -- JSON: reference evaluations and QA snapshots
  created_at        REAL NOT NULL,            -- milliseconds since 1970
  updated_at        REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS segments (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  idx         INTEGER NOT NULL,               -- 1, 2, 3 ... in film order
  start       REAL NOT NULL,                  -- seconds from the start of the film
  end         REAL NOT NULL,
  status      TEXT NOT NULL DEFAULT 'waiting',-- waiting, processing, review, editing, approved, failed
  started_at  REAL,                           -- when processing began, in milliseconds
  error       TEXT,                           -- JSON {stage, message}
  revision    INTEGER NOT NULL DEFAULT 1,
  approved_at REAL,
  base_lines  TEXT NOT NULL DEFAULT '[]',     -- JSON: the automatic transcript before edits
  tracks      TEXT NOT NULL DEFAULT '{}',     -- JSON {music: [], effects: []}
  waveform    TEXT NOT NULL DEFAULT '[]',     -- JSON: one peak per half second
  file        TEXT,                           -- relative to storage/, the segment video
  drafts      TEXT NOT NULL DEFAULT '{}',     -- JSON {lang: {lines, speakers, mix, lipsync_strength}}
  line_state  TEXT NOT NULL DEFAULT '{}',     -- JSON {lineId: {kind, until}} while a line regenerates
  ai          TEXT NOT NULL DEFAULT '{}'      -- JSON: real AI transcript, dubbed audio and diarization
);

CREATE INDEX IF NOT EXISTS idx_segments_project ON segments(project_id, idx);

CREATE TABLE IF NOT EXISTS uploads (
  id          TEXT PRIMARY KEY,
  project_id  TEXT NOT NULL,
  filename    TEXT,                           -- original file name, used for the suffix
  total       INTEGER NOT NULL,
  received    TEXT NOT NULL DEFAULT '[]'      -- JSON array of piece numbers already on disk
);

CREATE TABLE IF NOT EXISTS screenings (
  id            TEXT PRIMARY KEY,             -- scr_xxx
  project_id    TEXT NOT NULL,
  token         TEXT NOT NULL UNIQUE,         -- random public token in the share link
  password_hash TEXT,                         -- NULL when the screening is open
  password_salt TEXT,
  created_at    REAL NOT NULL,
  expires_at    REAL,                         -- NULL = never expires
  revoked       INTEGER NOT NULL DEFAULT 0,
  views         INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_screenings_project ON screenings(project_id);
