# backend/config.py
# ------------------------------------------------------------
# Settings for the local Vox Nova server.
# Everything else reads its values from here.
# ------------------------------------------------------------

import os
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent      # backend/
ROOT_DIR = BASE_DIR.parent                      # vox-nova/ (the website files)
STORAGE_DIR = BASE_DIR / "storage"              # films, segments, exports, database
DB_PATH = STORAGE_DIR / "voxnova.sqlite3"

FFMPEG = "ffmpeg"
FFPROBE = "ffprobe"

# The local address. Open http://127.0.0.1:8080 in Chrome.
HOST = os.environ.get("VOXNOVA_HOST", "127.0.0.1")
PORT = int(os.environ.get("VOXNOVA_PORT", "8080"))

FPS = 24
DEFAULT_SEGMENT_MINUTES = 5
CHUNK_MB = 8
MAX_CHUNK_BYTES = 64 * 1024 * 1024              # one piece is 8 MB; allow room to spare
MAX_UPLOAD_GB = 20

# Containers and suffixes accepted for an uploaded film.
SOURCE_SUFFIXES = {".mp4", ".mov", ".mkv", ".webm", ".avi", ".m4v", ".ts", ".mts", ".m2ts"}

# How long an export is expected to take, for the progress bar.
# Copying the finished segments is quick; re-encoding is much slower.
EXPORT_COPY_MS_PER_SECOND = 12
EXPORT_ENCODE_MS_PER_SECOND = 500
EXPORT_MIN_ESTIMATE_MS = 6000

# The AI steps are simulated for now. One segment takes this long.
# The environment variable lets the smoke test run faster:
#   set VOXNOVA_PIPELINE_MS=2000
PIPELINE_MS = int(os.environ.get("VOXNOVA_PIPELINE_MS", "90000"))
WORKERS = 4                                     # segments processed at the same time
TICK_SECONDS = 1.0

LANGUAGES = {
    "bn": "Bengali", "en": "English", "hi": "Hindi", "ta": "Tamil",
    "es": "Spanish", "fr": "French", "ja": "Japanese"
}

EMOTIONS = ["neutral", "happy", "angry", "sad", "whisper", "shout"]

# Four voices for every target language (same names as the demo data).
VOICES = [
    {"name": "Aria", "gender": "Female", "style": "Warm"},
    {"name": "Rahul", "gender": "Male", "style": "Neutral"},
    {"name": "Nora", "gender": "Female", "style": "Bright"},
    {"name": "Felix", "gender": "Male", "style": "Deep"}
]

MUSIC_LABELS = ["Strings theme", "Ambient rain", "Low drone", "Piano motif"]
EFFECT_LABELS = ["Door slam", "Thunder", "Footsteps", "Glass clink"]

# Share of the pipeline time taken by each automatic step.
WEIGHTS = {
    "transcribe": 0.15,
    "translate": 0.10,
    "clone": 0.20,
    "speech": 0.15,
    "lipsync": 0.25,
    "mix": 0.15
}
STEPS = list(WEIGHTS)

# When each step starts and ends, as a fraction of the whole pipeline.
RANGES = {}
_at = 0.0
for _key in STEPS:
    RANGES[_key] = {"start": _at, "end": _at + WEIGHTS[_key]}
    _at += WEIGHTS[_key]
del _at, _key

# The five stages shown on the Queue page.
QUEUE_STAGES = [
    {"key": "transcribe", "label": "Transcribing", "groups": ["transcribe"]},
    {"key": "translate", "label": "Translating", "groups": ["translate"]},
    {"key": "clone", "label": "Cloning voices", "groups": ["clone", "speech"]},
    {"key": "lipsync", "label": "Lip-syncing", "groups": ["lipsync"]},
    {"key": "merge", "label": "Merging", "groups": ["mix"]}
]

# Above this many characters per second, a line is too fast to read.
FAST_CPS = 17
