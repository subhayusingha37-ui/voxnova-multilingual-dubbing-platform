# backend/config.py
# ------------------------------------------------------------
# Settings for the local Vox Nova server.
# Everything else reads its values from here.
# ------------------------------------------------------------

import os
import socket
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent      # backend/
ROOT_DIR = BASE_DIR.parent                      # vox-nova/ (the website files)
STORAGE_DIR = BASE_DIR / "storage"              # films, segments, exports, database
DB_PATH = STORAGE_DIR / "voxnova.sqlite3"

FFMPEG = "ffmpeg"
FFPROBE = "ffprobe"

# The local address. 0.0.0.0 lets phones and laptops on the same Wi-Fi open
# Screening Room links and QR codes. Use VOXNOVA_HOST=127.0.0.1 to keep it private.
HOST = os.environ.get("VOXNOVA_HOST", "0.0.0.0")
PORT = int(os.environ.get("VOXNOVA_PORT", "8080"))


def lan_ip():
    """The computer's address on the local network, for share links and QR codes."""
    try:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        probe.settimeout(0.4)
        probe.connect(("8.8.8.8", 80))
        address = probe.getsockname()[0]
        probe.close()
        if address and not address.startswith("127."):
            return address
    except OSError:
        pass
    try:
        address = socket.gethostbyname(socket.gethostname())
        return address if address and not address.startswith("127.") else None
    except OSError:
        return None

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
EXPORT_HISTORY_LIMIT = 20

# Split + AI voice timing. The AI steps are simulated when the free local
# providers cannot be used. One segment takes this long.
# The environment variable lets the smoke test run faster:
#   set VOXNOVA_PIPELINE_MS=2000
PIPELINE_MS = int(os.environ.get("VOXNOVA_PIPELINE_MS", "90000"))
WORKERS = 4                                     # segments processed at the same time
TICK_SECONDS = 1.0

# ----- Stage 2: real AI provider layer (free, no API keys) -----
# faster-whisper transcribes locally, Google translate / MyMemory translate,
# edge-tts synthesises neural voices. Everything falls back to simulation.
#   set VOXNOVA_AI=0                 force the simulated Stage 1 pipeline
#   set VOXNOVA_WHISPER_MODEL=small  better accuracy, slower CPU
AI_ENABLED = os.environ.get("VOXNOVA_AI", "1").strip().lower() not in ("0", "false", "off", "no")
AI_WHISPER_MODEL = os.environ.get("VOXNOVA_WHISPER_MODEL", "base")
AI_WHISPER_DEVICE = os.environ.get("VOXNOVA_WHISPER_DEVICE", "cpu")
AI_WHISPER_COMPUTE = os.environ.get("VOXNOVA_WHISPER_COMPUTE", "int8")
AI_LIBRETRANSLATE = os.environ.get("VOXNOVA_LIBRETRANSLATE", "").strip().rstrip("/")
AI_DUB_ORIGINAL_VOLUME = float(os.environ.get("VOXNOVA_DUB_BED", "0.10"))
AI_STALE_MS = int(os.environ.get("VOXNOVA_AI_TIMEOUT_MS", "600000"))  # give up on a stuck AI pass after 10 min

# Edge neural voices for the four persona voices in VOICES (Aria, Rahul, Nora, Felix).
# Each list has female, male, female, male so the voice panel's voices are real.
TTS_VOICES = {
    "bn": ["bn-IN-TanishaaNeural", "bn-IN-BashkarNeural", "bn-BD-NabanitaNeural", "bn-BD-PradeepNeural"],
    "en": ["en-US-AriaNeural", "en-US-GuyNeural", "en-US-JennyNeural", "en-US-BrianNeural"],
    "hi": ["hi-IN-SwaraNeural", "hi-IN-MadhurNeural", "hi-IN-SwaraNeural", "hi-IN-MadhurNeural"],
    "ta": ["ta-IN-PallaviNeural", "ta-IN-ValluvarNeural", "ta-IN-PallaviNeural", "ta-IN-ValluvarNeural"],
    "es": ["es-ES-ElviraNeural", "es-ES-AlvaroNeural", "es-MX-DaliaNeural", "es-MX-JorgeNeural"],
    "fr": ["fr-FR-YvetteNeural", "fr-FR-YvesNeural", "fr-CA-SylvieNeural", "fr-CA-AntoineNeural"],
    "ja": ["ja-JP-NanamiNeural", "ja-JP-KeitaNeural", "ja-JP-NanamiNeural", "ja-JP-KeitaNeural"],
}

# Sharing / Screening Room
SCREENING_KEY_TTL_MS = 6 * 3600 * 1000        # how long an unlocked screening stays open
SCREENING_DEFAULT_EXPIRY_HOURS = 24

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
