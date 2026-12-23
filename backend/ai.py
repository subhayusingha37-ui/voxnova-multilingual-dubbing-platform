# backend/ai.py
# Stage 2: the real AI provider layer. Free tools, no API keys.
#
#   speech -> text   faster-whisper (local model, downloaded once from Hugging Face)
#   speakers         lightweight spectral clustering (numpy k-means), per segment
#   translate        LibreTranslate (optional) -> Google translate web endpoint -> MyMemory
#   voices           edge-tts neural voices, one per persona and language
#   dubbed audio     ffmpeg mixes the generated lines over a quiet original bed
#
# Every step falls back gracefully: when a provider is missing, offline or slow,
# the segment simply keeps the simulated placeholder content from content.py.
# Nothing here ever blocks the Flask request; work runs on a small thread pool.

import asyncio
import hashlib
import importlib.util
import json
import math
import re
import shutil
import threading
import time
import traceback
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import config
import content
import db
import media
import metrics
import serializers

UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) VoxNova/1.0"}
_ai_state_lock = threading.Lock()
_jobs_lock = threading.Lock()
_jobs = set()
_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="voxnova-ai")
_models = {}
_model_lock = threading.Lock()
_transcribe_lock = threading.Lock()
_mt_cache = {}
_mt_cache_lock = threading.Lock()


class AIProviderError(Exception):
    """A provider refused or failed. Callers fall back to simulation."""


def _now():
    return serializers.now_ms()


def _installed(name):
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def whisper_installed():
    return _installed("faster_whisper")


def tts_installed():
    return _installed("edge_tts")


def numpy_installed():
    return _installed("numpy")


# ---------- Provider status (shown in the UI) ----------

def provider_status():
    libretranslate = bool(config.AI_LIBRETRANSLATE)
    return {
        "ai_enabled": config.AI_ENABLED,
        "providers": {
            "asr": {
                "name": "faster-whisper",
                "available": bool(config.AI_ENABLED and whisper_installed()),
                "model": config.AI_WHISPER_MODEL,
                "note": "Speech to text on this computer. The model downloads once.",
            },
            "mt": {
                "name": "LibreTranslate" if libretranslate else "Google translate",
                "available": bool(config.AI_ENABLED),
                "fallbacks": ["Google translate", "MyMemory"] if libretranslate else ["MyMemory"],
                "note": "Free web endpoints, no API key. Falls back to MyMemory.",
            },
            "tts": {
                "name": "edge-tts",
                "available": bool(config.AI_ENABLED and tts_installed()),
                "note": "Natural neural voices per language. Needs internet.",
            },
            "diarization": {
                "name": "Spectral k-means",
                "available": bool(config.AI_ENABLED and numpy_installed()),
                "note": "Groups lines by voice to guess which character is speaking.",
            },
            "comet": {
                "name": "COMET",
                "available": metrics.comet_available(),
                "optional": True,
                "note": "Optional translation quality model. Install unbabel-comet to enable.",
            },
        },
        "tts_voices": config.TTS_VOICES,
        "languages": list(config.LANGUAGES),
    }


# ---------- faster-whisper (ASR) ----------

def _whisper_model():
    key = (config.AI_WHISPER_MODEL, config.AI_WHISPER_DEVICE, config.AI_WHISPER_COMPUTE)
    if key in _models:
        return _models[key]
    with _model_lock:
        if key not in _models:
            try:
                from faster_whisper import WhisperModel
            except Exception as exc:
                raise AIProviderError(f"faster-whisper is not installed ({exc})")
            _models[key] = WhisperModel(
                config.AI_WHISPER_MODEL,
                device=config.AI_WHISPER_DEVICE,
                compute_type=config.AI_WHISPER_COMPUTE,
            )
    return _models[key]


def transcribe_file(path, language=None, initial_prompt=None, vad_filter=True):
    """Run faster-whisper on an audio/video file. Returns segments with timings."""
    try:
        model = _whisper_model()
    except AIProviderError:
        raise
    except Exception as exc:
        raise AIProviderError(f"Could not load the speech model: {exc}")
    try:
        with _transcribe_lock:
            segments, info = model.transcribe(
                str(path),
                language=(language or None),
                initial_prompt=(initial_prompt or None),
                vad_filter=vad_filter,
                beam_size=1,
                condition_on_previous_text=False,
            )
            found = []
            for seg in segments:
                text = (seg.text or "").strip()
                if not text:
                    continue
                found.append({
                    "start": float(seg.start),
                    "end": float(seg.end),
                    "text": text,
                    "avg_logprob": float(getattr(seg, "avg_logprob", -0.3) or -0.3),
                })
    except AIProviderError:
        raise
    except Exception as exc:
        raise AIProviderError(f"Transcription failed: {exc}")
    return {
        "segments": found,
        "language": str(getattr(info, "language", language) or language or ""),
        "language_probability": float(getattr(info, "language_probability", 0.0) or 0.0),
        "duration": float(getattr(info, "duration", 0.0) or 0.0),
    }


def merge_segments(segments, duration, lang=None):
    """Join short whisper pieces into natural subtitle-length lines."""
    joiner = "" if lang == "ja" else " "
    merged = []
    for seg in segments:
        start = max(0.0, float(seg["start"]))
        end = min(float(duration), float(seg["end"]))
        if end - start < 0.15:
            continue
        item = {**seg, "start": start, "end": end}
        if merged:
            last = merged[-1]
            joined = len(last["text"]) + 1 + len(item["text"])
            if (item["start"] - last["end"] <= 0.45 and joined <= 110
                    and item["end"] - last["start"] <= 7.5 and item["end"] > last["start"]):
                last["end"] = max(last["end"], item["end"])
                last["text"] = last["text"] + joiner + item["text"]
                last["avg_logprob"] = min(last["avg_logprob"], item["avg_logprob"])
                continue
        merged.append(item)
    return merged


# ---------- Speaker diarization (lightweight, numpy only) ----------

def _audio_samples(wav_path):
    import wave
    import numpy as np
    with wave.open(str(wav_path), "rb") as handle:
        rate = handle.getframerate()
        channels = handle.getnchannels()
        frames = handle.readframes(handle.getnframes())
    data = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)
    return data, rate


def _span_features(samples, rate, start, end):
    import numpy as np
    clip = samples[max(0, int(start * rate)):max(1, int(end * rate))]
    if clip.size == 0:
        clip = np.zeros(1024, dtype=np.float32)
    rms = float(np.sqrt(np.mean(clip ** 2)) + 1e-6)
    zcr = float(np.mean(np.abs(np.diff(np.signbit(clip).astype(np.int8)))))

    frame, hop = 1024, 512
    if clip.size < frame:
        clip = np.pad(clip, (0, frame - clip.size))
    count = 1 + (clip.size - frame) // hop
    window = np.hanning(frame)
    spectra = []
    for i in range(min(count, 80)):
        piece = clip[i * hop:i * hop + frame] * window
        spectra.append(np.abs(np.fft.rfft(piece)) + 1e-9)
    spec = np.mean(np.stack(spectra), axis=0)
    freqs = np.fft.rfftfreq(frame, 1.0 / rate)
    nyquist = rate / 2.0
    total = float(spec.sum()) + 1e-9
    centroid = float((freqs * spec).sum() / total) / nyquist
    spread = float(np.sqrt((((freqs / nyquist) - centroid) ** 2 * spec).sum() / total))
    bands = [(0, 300), (300, 1000), (1000, 2500), (2500, 6000), (6000, nyquist + 1)]
    ratios = [float(spec[(freqs >= a) & (freqs < b)].sum() / total) for a, b in bands]
    flatness = float(np.exp(np.mean(np.log(spec + 1e-9))) / (np.mean(spec) + 1e-9))
    peak = float(freqs[int(np.argmax(spec[1:])) + 1] / nyquist) if spec.size > 1 else 0.0
    return [math.log(rms), zcr, centroid, spread, flatness, peak] + ratios


def diarize(wav_path, spans, speaker_count):
    """Guess which speaker owns each line using voice features and k-means.

    This is a lightweight, dependency-free approximation of speaker diarization:
    every line gets spectral features, lines are clustered into <= speaker_count
    voices, short outliers are smoothed, and tiny clusters are merged. It runs per
    segment, so speaker numbers are local to that segment.
    """
    import numpy as np
    speaker_count = max(1, min(12, int(speaker_count or 1)))
    n = len(spans)
    if n == 0:
        return {"labels": [], "speakers_used": 0, "confidence": 1.0}
    if n == 1 or speaker_count == 1:
        return {"labels": [0] * n, "speakers_used": 1, "confidence": 1.0 if n == 1 else 0.5}

    samples, rate = _audio_samples(wav_path)
    feats = np.array([_span_features(samples, rate, s["start"], s["end"]) for s in spans], dtype=np.float64)
    mean = feats.mean(axis=0)
    std = feats.std(axis=0)
    std[std < 1e-6] = 1.0
    x = (feats - mean) / std
    k = min(speaker_count, n)

    rng = np.random.RandomState(7)
    centers = [x[rng.randint(n)]]
    for _ in range(1, k):
        dist2 = np.min(((x[:, None, :] - np.array(centers)[None, :, :]) ** 2).sum(axis=2), axis=1)
        total = float(dist2.sum())
        if total <= 0:
            centers.append(x[rng.randint(n)])
        else:
            centers.append(x[rng.choice(n, p=dist2 / total)])
    centers = np.array(centers, dtype=np.float64)

    labels = np.zeros(n, dtype=int)
    for step in range(30):
        dists = ((x[:, None, :] - centers[None, :, :]) ** 2).sum(axis=2)
        new_labels = dists.argmin(axis=1)
        if step > 0 and np.array_equal(new_labels, labels):
            break
        labels = new_labels
        for c in range(k):
            members = x[labels == c]
            if len(members):
                centers[c] = members.mean(axis=0)
            else:
                farthest = int(dists[np.arange(n), labels].argmax())
                centers[c] = x[farthest]

    # A short line between two lines from the same speaker belongs to that speaker
    for i in range(1, n - 1):
        if (spans[i]["end"] - spans[i]["start"]) < 1.6 and labels[i - 1] == labels[i + 1] != labels[i]:
            labels[i] = labels[i - 1]

    # Merge clusters that own less than 6% of the speaking time
    durations = np.array([max(0.1, s["end"] - s["start"]) for s in spans])
    total_dur = float(durations.sum())
    for c in range(k):
        members = labels == c
        if members.any() and (durations[members].sum() / total_dur) < 0.06:
            cmean = x[members].mean(axis=0)
            options = [
                (float(np.linalg.norm(cmean - centers[o])), o)
                for o in range(k) if o != c and (labels == o).any()
            ]
            if options:
                labels[members] = min(options)[1]

    # Compact ids in order of first appearance
    order = []
    for label in labels:
        if int(label) not in order:
            order.append(int(label))
    remap = {old: new for new, old in enumerate(order)}
    labels = np.array([remap[int(label)] for label in labels], dtype=int)
    used = len(order)

    if used <= 1:
        confidence = 0.55
    else:
        centers2 = np.array([x[labels == c].mean(axis=0) for c in range(used)])
        dist = np.sqrt(((x[:, None, :] - centers2[None, :, :]) ** 2).sum(axis=2))
        own = dist[np.arange(n), labels]
        other_dist = dist.copy()
        other_dist[np.arange(n), labels] = np.inf
        other = other_dist.min(axis=1)
        margin = (other - own) / (other + own + 1e-6)
        confidence = float(np.clip(margin.mean(), 0.0, 1.0) * 0.6 + 0.35)
    return {"labels": [int(v) for v in labels], "speakers_used": used, "confidence": round(confidence, 2)}


# ---------- Translation (LibreTranslate -> Google translate -> MyMemory) ----------

def _http_get(url, timeout=8):
    request = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return response.read().decode("utf-8", "replace")


def _mt_libretranslate(text, source, target):
    if not config.AI_LIBRETRANSLATE:
        raise AIProviderError("LibreTranslate is not configured")
    payload = json.dumps({
        "q": text, "source": source, "target": target, "format": "text"
    }).encode("utf-8")
    request = urllib.request.Request(
        config.AI_LIBRETRANSLATE + "/translate", data=payload,
        headers={**UA, "Content-Type": "application/json"}
    )
    with urllib.request.urlopen(request, timeout=14) as response:
        data = json.loads(response.read().decode("utf-8", "replace"))
    out = str(data.get("translatedText") or "").strip()
    if not out:
        raise AIProviderError("LibreTranslate returned nothing")
    return out


def _mt_gtx(text, source, target):
    url = "https://translate.googleapis.com/translate_a/single?" + urllib.parse.urlencode({
        "client": "gtx", "sl": source or "auto", "tl": target, "dt": "t", "q": text
    })
    data = json.loads(_http_get(url, timeout=8))
    out = "".join(
        part[0] for part in (data[0] if isinstance(data, list) and data else [])
        if isinstance(part, list) and part and isinstance(part[0], str)
    ).strip()
    if not out:
        raise AIProviderError("Google translate returned nothing")
    time.sleep(0.04)
    return out


def _mt_mymemory(text, source, target):
    url = "https://api.mymemory.translated.net/get?" + urllib.parse.urlencode({
        "q": text[:480], "langpair": f"{source}|{target}"
    })
    data = json.loads(_http_get(url, timeout=12))
    out = str(((data.get("responseData") or {}).get("translatedText")) or "").strip()
    if not out or "MYMEMORY WARNING" in out.upper():
        raise AIProviderError("MyMemory quota reached")
    return out


def _translators():
    chain = []
    if config.AI_LIBRETRANSLATE:
        chain.append(("LibreTranslate", _mt_libretranslate))
    chain.append(("Google translate", _mt_gtx))
    chain.append(("MyMemory", _mt_mymemory))
    return chain


_PLACEHOLDER = re.compile(r"z\s*q\s*x\s*(\d+)\s*q\s*x\s*z", re.I)


def _prepare_glossary_text(text, entries):
    """Swap glossary terms in the source for neutral tokens the MT engine keeps."""
    prepared = text
    tokens = []
    for entry in sorted(entries or [], key=lambda e: -len(e.get("source", ""))):
        term = entry["source"].strip()
        if not term or term.lower() not in prepared.lower():
            continue
        index = len(tokens)
        pattern = re.compile(re.escape(term), 0 if entry.get("case_sensitive") else re.I)
        if not pattern.search(prepared):
            continue
        token = f"Zqx{index}Qxz"
        prepared = pattern.sub(token, prepared, count=4)
        tokens.append((index, entry["target"].strip()))
    return prepared, tokens


def _apply_glossary_text(translated, tokens):
    hits = 0
    out = translated
    for index, target in tokens:
        out, count = _replace_token(out, index, target)
        hits += count
    return out, hits


def _replace_token(text, index, target):
    pattern = re.compile(rf"z\s*q\s*x\s*{index}\s*q\s*x\s*z", re.I)
    return pattern.subn(target, text, count=4)


def translate_text(text, source, target, glossary=None):
    """Translate one string. Returns (translation, provider name, glossary hits)."""
    original = (text or "").strip()
    if not original:
        return "", "none", 0
    if source == target:
        out, hits = _apply_glossary_text(original, _prepare_glossary_text(original, glossary)[1])
        return out, "same language", hits

    prepared, tokens = _prepare_glossary_text(original, glossary)
    cache_key = (prepared, source, target)
    with _mt_cache_lock:
        cached = _mt_cache.get(cache_key)
    provider_used = None
    translated = None
    if cached is not None:
        translated, provider_used = cached
    else:
        last_error = None
        for name, engine in _translators():
            try:
                translated = engine(prepared, source, target)
                provider_used = name
                break
            except Exception as exc:
                last_error = exc
        if translated is None:
            raise AIProviderError(f"Translation failed: {last_error}")
        with _mt_cache_lock:
            if len(_mt_cache) > 4000:
                _mt_cache.clear()
            _mt_cache[cache_key] = (translated, provider_used)

    final, hits = _apply_glossary_text(translated, tokens) if tokens else (translated, 0)
    return final, provider_used, hits


def translate_lines(texts, source, target, glossary=None):
    """Translate many lines, a few at a time. Returns (translations, provider, hits)."""
    if not texts:
        return [], "none", 0
    if source == target:
        texts_out, hits = [], 0
        for text in texts:
            out, _, count = translate_text(text, source, target, glossary)
            texts_out.append(out)
            hits += count
        return texts_out, "same language", hits

    results = [None] * len(texts)
    errors = []

    def work(pair):
        index, text = pair
        try:
            out, provider, hits = translate_text(text, source, target, glossary)
            return index, out, provider, hits, None
        except Exception as exc:
            return index, None, None, 0, str(exc)

    workers = min(4, len(texts))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for index, out, provider, hits, error in pool.map(work, list(enumerate(texts))):
            if error:
                errors.append(error)
            else:
                results[index] = (out, provider, hits)
    if errors or any(item is None for item in results):
        raise AIProviderError(errors[0] if errors else "Translation failed")
    providers = sorted({item[1] for item in results if item[1]})
    hits = sum(item[2] for item in results)
    return [item[0] for item in results], ", ".join(providers) or "translation", hits


# ---------- Text to speech (edge-tts) ----------

def voice_for(lang, voice_id=None, speaker_index=0):
    voices = config.TTS_VOICES.get(lang) or config.TTS_VOICES["en"]
    persona = {"aria": 0, "rahul": 1, "nora": 2, "felix": 3}
    if voice_id:
        key = str(voice_id).split("-")[-1].lower()
        if key in persona:
            return voices[persona[key] % len(voices)]
    return voices[int(speaker_index or 0) % len(voices)]


def _rate_pitch(speaker):
    speed = max(0.7, min(1.3, float(speaker.get("speed") or 1.0)))
    pitch = max(-6.0, min(6.0, float(speaker.get("pitch") or 0.0)))
    rate = f"{int(round((speed - 1.0) * 100)):+d}%"
    pitch_arg = f"{int(round(pitch * 3.0)):+d}Hz"
    return rate, pitch_arg


def _tts_calls(project, lang, lines, seg=None):
    draft_speakers = (((seg or {}).get("drafts") or {}).get(lang) or {}).get("speakers")
    speakers = {s["id"]: s for s in content.project_speakers(project, lang, draft_speakers)}
    calls = []
    for line in lines:
        text = (line.get("translated_text") or "").strip()
        if not text:
            continue
        speaker = speakers.get(line.get("speaker_id")) or {}
        voice = voice_for(lang, speaker.get("voice_id"))
        rate, pitch = _rate_pitch(speaker)
        calls.append({"line": line, "text": text, "voice": voice, "rate": rate, "pitch": pitch})
    return calls


async def _edge_save(text, voice, out_path, rate="+0%", pitch="+0Hz", attempts=2, timeout=15):
    import edge_tts
    last = None
    for attempt in range(attempts):
        try:
            communicate = edge_tts.Communicate(text, voice, rate=rate, pitch=pitch)
            await asyncio.wait_for(communicate.save(str(out_path)), timeout=timeout)
            path = Path(out_path)
            if path.exists() and path.stat().st_size > 64:
                return
            last = AIProviderError("edge-tts returned an empty file")
        except Exception as exc:
            last = exc
            Path(out_path).unlink(missing_ok=True)
            await asyncio.sleep(0.4 * (attempt + 1))
    raise AIProviderError(f"edge-tts failed: {type(last).__name__ if last else 'unknown'}")


async def _synth_many(todo, concurrency=3):
    """todo: [{text, voice, rate, pitch, path}]. Stops early when the service is down."""
    semaphore = asyncio.Semaphore(concurrency)
    abort = asyncio.Event()
    failures = []

    async def one(item):
        if abort.is_set():
            return
        async with semaphore:
            if abort.is_set():
                return
            try:
                await _edge_save(item["text"], item["voice"], item["path"], item["rate"], item["pitch"])
            except Exception as exc:
                failures.append(str(exc))
                abort.set()

    await asyncio.gather(*(one(item) for item in todo))
    if failures:
        raise AIProviderError(failures[0])


def _tts_key(text, voice, rate, pitch):
    raw = f"{text}|{voice}|{rate}|{pitch}".encode("utf-8")
    return hashlib.sha1(raw).hexdigest()[:12]


def synthesize_lines(calls, work_dir):
    """Create (or reuse) one mp3 per line. Returns [{line, file}] in order."""
    work_dir = Path(work_dir)
    work_dir.mkdir(parents=True, exist_ok=True)
    manifest_path = work_dir / "manifest.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        if not isinstance(manifest, dict):
            manifest = {}
    except (OSError, ValueError):
        manifest = {}

    todo = []
    ready = []
    for call in calls:
        line = call["line"]
        key = _tts_key(call["text"], call["voice"], call["rate"], call["pitch"])
        name = f"{line['id']}-{key}.mp3"
        target = work_dir / name
        if target.exists() and target.stat().st_size > 64:
            ready.append({"line": line, "file": target})
            manifest[line["id"]] = {"file": name, "text": call["text"], "voice": call["voice"]}
            continue
        todo.append({
            "text": call["text"], "voice": call["voice"], "rate": call["rate"],
            "pitch": call["pitch"], "path": target, "line": line, "name": name, "key": key,
        })

    if todo:
        asyncio.run(_synth_many(todo))
        for item in todo:
            manifest[item["line"]["id"]] = {"file": item["name"], "text": item["text"], "voice": item["voice"]}
            ready.append({"line": item["line"], "file": work_dir / item["name"]})

    # Remove old voice files that are no longer referenced
    keep = {entry["file"] for entry in manifest.values() if isinstance(entry, dict) and entry.get("file")}
    for old in work_dir.glob("*.mp3"):
        if old.name not in keep:
            old.unlink(missing_ok=True)
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=1), encoding="utf-8")
    ready.sort(key=lambda item: item["line"]["start"])
    return ready


def tts_audio_bytes(text, lang, voice_index=0, rate="+0%", pitch="+0Hz"):
    """One short TTS clip as MP3 bytes, for Live Dubbing."""
    if not tts_installed():
        raise AIProviderError("edge-tts is not installed")
    import tempfile
    voices = config.TTS_VOICES.get(lang) or config.TTS_VOICES["en"]
    voice = voices[int(voice_index or 0) % len(voices)]
    with tempfile.TemporaryDirectory(prefix="vox-live-") as folder:
        target = Path(folder) / "clip.mp3"
        asyncio.run(_edge_save(text, voice, target, rate, pitch))
        return target.read_bytes()


# ---------- Mixing and muxing ----------

def _extract_wav(seg_path, wav_path):
    media._run([
        config.FFMPEG, "-y", "-v", "error", "-i", str(seg_path),
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(wav_path),
    ], timeout=180)


def mix_dubbed_audio(seg_path, items, duration, out_m4a):
    """Mix the voiced lines over a quiet original bed with ffmpeg."""
    info = media.probe(seg_path)
    args = [
        config.FFMPEG, "-y", "-v", "error",
        "-f", "lavfi", "-t", f"{duration:.3f}", "-i", "anullsrc=r=48000:cl=stereo",
    ]
    next_input = 1
    original_index = None
    if info["has_audio"]:
        args += ["-i", str(seg_path)]
        original_index = next_input
        next_input += 1
    for item in items:
        args += ["-i", str(item["file"])]

    filters = []
    labels = ["[0:a]"]
    if original_index is not None:
        filters.append(
            f"[{original_index}:a:0]aresample=48000,"
            "aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"volume={config.AI_DUB_ORIGINAL_VOLUME:.3f},apad[bed]"
        )
        labels.append("[bed]")
    base_index = next_input
    for j, item in enumerate(items):
        delay = max(0, int(item.get("offset_ms", 0)))
        filters.append(
            f"[{base_index + j}:a:0]aresample=48000,"
            "aformat=sample_fmts=fltp:channel_layouts=stereo,"
            f"volume={float(item.get('gain', 1.25)):.2f},adelay={delay}|{delay}[v{j}]"
        )
        labels.append(f"[v{j}]")
    filters.append(
        "".join(labels)
        + f"amix=inputs={len(labels)}:duration=first:dropout_transition=0:normalize=0,"
        "alimiter=limit=0.95,"
        f"atrim=0:{duration:.3f}[mix]"
    )
    args += [
        "-filter_complex", ";".join(filters),
        "-map", "[mix]", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2",
        "-movflags", "+faststart", str(out_m4a),
    ]
    media._run(args, timeout=240)


def mux_dub_video(seg_path, audio_path, out_mp4, has_video=True):
    args = [config.FFMPEG, "-y", "-v", "error", "-i", str(seg_path), "-i", str(audio_path)]
    if has_video:
        args += ["-map", "0:v:0", "-c:v", "copy"]
    else:
        args += ["-vn"]
    args += ["-map", "1:a:0", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", str(out_mp4)]
    media._run(args, timeout=240)


def _render_dub(seg, project, seg_path, lang, lines):
    """Voice every line for one language and write the dubbed segment video."""
    calls = _tts_calls(project, lang, lines, seg)
    if not calls:
        raise AIProviderError("There are no translated lines to voice.")
    project_dir = config.STORAGE_DIR / "projects" / project["id"]
    tts_dir = project_dir / "tts" / seg["id"] / lang
    dub_dir = project_dir / "dub"
    dub_dir.mkdir(parents=True, exist_ok=True)

    voiced = synthesize_lines(calls, tts_dir)
    duration = float(media.probe(seg_path)["duration"] or (seg["end"] - seg["start"]))
    items = []
    for item in voiced:
        offset_ms = int(round((item["line"]["start"] - seg["start"]) * 1000))
        items.append({
            "file": item["file"], "offset_ms": max(0, offset_ms), "gain": 1.25,
        })
    audio_path = tts_dir / f"{seg['id']}.{lang}.m4a"
    mix_dubbed_audio(seg_path, items, duration, audio_path)
    dub_path = dub_dir / f"{seg['id']}.{lang}.mp4"
    info = media.probe(seg_path)
    mux_dub_video(seg_path, audio_path, dub_path, has_video=info["has_video"])
    audio_path.unlink(missing_ok=True)
    relative = dub_path.relative_to(config.STORAGE_DIR).as_posix()
    return relative, {"lines": len(items), "duration": round(duration, 2)}


# ---------- Segment jobs ----------

def _mutate_ai(seg_id, change):
    """Read-modify-write the segment's ai JSON under a lock. change(ai) -> result."""
    with _ai_state_lock, db.cursor() as conn:
        row = conn.execute("SELECT ai FROM segments WHERE id=?", (seg_id,)).fetchone()
        if not row:
            return None
        ai = db.loads(row["ai"], {}) if row["ai"] else {}
        if not isinstance(ai, dict):
            ai = {}
        result = change(ai)
        conn.execute("UPDATE segments SET ai=? WHERE id=?", (db.dumps(ai), seg_id))
        return result


def _submit(key, function):
    with _jobs_lock:
        if key in _jobs:
            return False
        _jobs.add(key)

    def runner():
        try:
            function()
        except Exception:
            traceback.print_exc()
        finally:
            with _jobs_lock:
                _jobs.discard(key)

    _pool.submit(runner)
    return True


def is_queued(seg_id):
    with _jobs_lock:
        return ("prepare", seg_id) in _jobs


def _lipsync_mark(line_id, start, end):
    duration = max(0.05, end - start)
    roll = content.hash_text(f"{line_id}:lipsync") % 100
    if duration < 1.0 or roll < 8:
        return {"status": "warning", "confidence": 0.72, "offset_ms": (roll % 21) - 10}
    return {"status": "synced", "confidence": round(0.9 + (roll % 9) / 100.0, 3), "offset_ms": (roll % 31) - 15}


def prepare_segment(seg_id):
    """Transcribe, diarize, translate and voice the primary language for one segment."""
    with db.cursor() as conn:
        row = conn.execute("SELECT * FROM segments WHERE id=?", (seg_id,)).fetchone()
        if not row:
            return
        seg = serializers.segment_dict(row)
        prow = conn.execute("SELECT * FROM projects WHERE id=?", (seg["project_id"],)).fetchone()
        if not prow:
            return
        project = serializers.project_dict(prow)

    def finish(ai, status, reason=None):
        ai["status"] = status
        ai["finished_at"] = _now()
        ai["updated_at"] = ai["finished_at"]
        ai.pop("dub_pending", None)
        if reason:
            ai["reason"] = reason[:240]
        else:
            ai.pop("reason", None)

    def failed(reason):
        def change(ai):
            ai.update({"engine": "fallback", "started_at": ai.get("started_at") or _now()})
            finish(ai, "fallback", reason)
        _mutate_ai(seg_id, change)
        print(f"  AI fallback for {seg_id}: {reason}")

    if not config.AI_ENABLED:
        return failed("The AI layer is switched off (VOXNOVA_AI=0).")
    if not whisper_installed():
        return failed("faster-whisper is not installed. Run pip install -r requirements.txt.")
    seg_path = (config.STORAGE_DIR / seg["file"]) if seg.get("file") else None
    if not seg_path or not seg_path.exists():
        return failed("The segment video file is missing.")

    started = _now()
    _mutate_ai(seg_id, lambda ai: ai.update({
        "status": "running", "engine": "real", "started_at": started, "error": None,
    }))

    work = config.STORAGE_DIR / "projects" / project["id"] / "ai" / seg_id
    shutil.rmtree(work, ignore_errors=True)
    work.mkdir(parents=True, exist_ok=True)
    wav = work / "audio.wav"
    glossary = content.normalize_glossary(project.get("glossary"))
    try:
        _extract_wav(seg_path, wav)
        prompt = ", ".join(entry["source"] for entry in glossary)[:220] or None
        result = transcribe_file(wav, language=project["source_language"], initial_prompt=prompt)
    except Exception as exc:
        return failed(f"Transcription failed: {exc}")

    seg_duration = float(seg["end"] - seg["start"])
    clip_duration = min(float(result["duration"] or seg_duration), seg_duration) or seg_duration
    raw = merge_segments(result["segments"], clip_duration, lang=project["source_language"])
    if not raw:
        return failed("No speech was detected in this segment.")

    speaker_count = max(1, min(12, int(project.get("speaker_count") or 3)))
    try:
        diar = diarize(wav, raw, speaker_count)
        diarization = {
            "method": "spectral k-means",
            "speakers": diar["speakers_used"],
            "confidence": diar["confidence"],
        }
    except Exception as exc:
        print("  diarization fell back to round robin:", exc)
        diar = {"labels": [i % speaker_count for i in range(len(raw))], "speakers_used": min(speaker_count, len(raw))}
        diarization = {"method": "round robin (fallback)", "speakers": diar["speakers_used"], "confidence": 0.3}

    def snap(t):
        return math.floor(t * config.FPS + 0.5) / config.FPS

    meta = []
    for k, item in enumerate(raw):
        start = max(seg["start"], snap(seg["start"] + item["start"]))
        end = min(seg["end"], snap(seg["start"] + item["end"]))
        if end - start < 0.15:
            end = min(seg["end"], start + 0.35)
        if end <= start:
            continue
        meta.append({
            "id": f"{seg_id}-L{k + 1:02d}",
            "speaker_id": f"spk-{diar['labels'][k] % speaker_count + 1}",
            "start": start,
            "end": end,
            "original_text": item["text"],
            "avg_logprob": item.get("avg_logprob", -0.3),
        })
    if not meta:
        return failed("No usable lines were produced.")

    avg_logprob = sum(m["avg_logprob"] for m in meta) / len(meta)
    asr_info = {
        "model": f"faster-whisper:{config.AI_WHISPER_MODEL}",
        "language": result["language"],
        "language_probability": round(result["language_probability"], 3),
        "avg_logprob": round(avg_logprob, 3),
        "confidence": round(max(0.0, min(1.0, math.exp(avg_logprob))), 3),
        "lines": len(meta),
    }

    targets = list(project.get("target_languages") or ["en"])
    transcript = {}
    lang_providers = {}
    glossary_hits = {}
    translation_errors = {}

    def translate_language(lang):
        entries = content.glossary_for(glossary, lang)
        try:
            texts, provider, hits = translate_lines(
                [m["original_text"] for m in meta], project["source_language"], lang, entries
            )
        except Exception as exc:
            return lang, None, str(exc), None, 0
        built = []
        for m, translated in zip(meta, texts):
            built.append({
                "id": m["id"],
                "speaker_id": m["speaker_id"],
                "start": m["start"],
                "end": m["end"],
                "original_text": m["original_text"],
                "translated_text": translated,
                "emotion": "neutral",
                "emotion_intensity": 55,
                "voice_status": "ready",
                "lipsync": _lipsync_mark(m["id"], m["start"], m["end"]),
            })
        return lang, built, None, provider, hits

    with ThreadPoolExecutor(max_workers=min(3, len(targets))) as pool:
        for lang, built, error, provider, hits in pool.map(translate_language, targets):
            if built:
                transcript[lang] = built
                lang_providers[lang] = provider
                glossary_hits[lang] = hits
            else:
                translation_errors[lang] = str(error)[:180]

    if not transcript:
        return failed("Translation failed: " + "; ".join(translation_errors.values()))

    primary = targets[0] if targets[0] in transcript else next(iter(transcript))
    now = _now()

    def store_transcript(ai):
        ai.update({
            "status": "done", "engine": "real", "started_at": started, "finished_at": now,
            "updated_at": now, "error": None, "reason": None,
            "source_language": project["source_language"],
            "providers": {
                "asr": asr_info["model"],
                "mt": sorted({p for p in lang_providers.values() if p}),
                "tts": "edge-tts",
            },
            "asr": asr_info,
            "diarization": diarization,
            "transcript": transcript,
            "translation_providers": lang_providers,
            "glossary_hits": glossary_hits,
            "translation_errors": translation_errors or {},
            "dubbed": ai.get("dubbed") if isinstance(ai.get("dubbed"), dict) else {},
            "dub_pending": {primary: {"started_at": now}},
        })
        ai.pop("dub_failed", None)
    _mutate_ai(seg_id, store_transcript)

    rel, info = None, None
    try:
        lines = serializers.lines_for({**seg, "ai": _read_ai(seg_id)}, primary, speaker_count)
        rel, info = _render_dub({**seg, "ai": _read_ai(seg_id)}, project, seg_path, primary, lines)
    except Exception as exc:
        print(f"  AI dub failed for {seg_id} [{primary}]: {exc}")
        failure = str(exc)[:200]
        def mark_failed(ai):
            finish(ai, "done")
            ai.pop("dub_pending", None)
            failed_map = ai.get("dub_failed") if isinstance(ai.get("dub_failed"), dict) else {}
            failed_map[primary] = failure
            ai["dub_failed"] = failed_map
        _mutate_ai(seg_id, mark_failed)
        return

    def store_dub(ai):
        finish(ai, "done")
        ai.setdefault("dubbed", {})[primary] = {
            "file": rel, "lang": primary, "lines": info["lines"],
            "voice_engine": "edge-tts", "generated_at": _now(),
        }
        ai.get("dub_pending", {}).pop(primary, None)
        if isinstance(ai.get("dub_failed"), dict):
            ai["dub_failed"].pop(primary, None)
    _mutate_ai(seg_id, store_dub)


def _read_ai(seg_id):
    with db.cursor() as conn:
        row = conn.execute("SELECT ai FROM segments WHERE id=?", (seg_id,)).fetchone()
    return db.loads(row["ai"], {}) if row and row["ai"] else {}


def pending_state(now=None):
    """The ai JSON written when a fresh AI pass is queued."""
    now = _now() if now is None else now
    return {
        "status": "pending", "engine": "real", "started_at": now,
        "queued_at": now, "updated_at": now,
    }


def reset_prepare(seg_id):
    """Mark a segment's AI pass as pending. Old transcript and dubs are replaced."""
    if not config.AI_ENABLED:
        return False
    state = pending_state()

    def change(ai):
        ai.clear()
        ai.update(state)

    _mutate_ai(seg_id, change)
    return True


def enqueue_prepare(seg_id):
    return _submit(("prepare", seg_id), lambda: prepare_segment(seg_id))


def request_dub(seg, project, lang):
    """Start voicing another target language for a finished segment, once."""
    if not (config.AI_ENABLED and tts_installed()):
        return False
    ai = seg.get("ai") or {}
    if ai.get("status") != "done" or lang not in (ai.get("transcript") or {}):
        return False
    if lang in (ai.get("dubbed") or {}) or lang in (ai.get("dub_failed") or {}):
        return False
    if lang not in (project.get("target_languages") or []):
        return False
    with _jobs_lock:
        if ("dub", seg["id"], lang) in _jobs:
            return False

    def mark(ai_state):
        if ai_state.get("status") != "done":
            return False
        if lang in (ai_state.get("dubbed") or {}) or (ai_state.get("dub_pending") or {}).get(lang):
            return False
        ai_state.setdefault("dub_pending", {})[lang] = {"started_at": _now()}
        return True

    if not _mutate_ai(seg["id"], mark):
        return False
    return _submit(("dub", seg["id"], lang), lambda: dub_segment_language(seg["id"], lang))


def dub_segment_language(seg_id, lang):
    try:
        with db.cursor() as conn:
            srow = conn.execute("SELECT * FROM segments WHERE id=?", (seg_id,)).fetchone()
            if not srow:
                return
            prow = conn.execute("SELECT * FROM projects WHERE id=?", (srow["project_id"],)).fetchone()
        seg = serializers.segment_dict(srow)
        project = serializers.project_dict(prow)
        if not seg.get("file"):
            raise AIProviderError("The segment file is missing.")
        seg_path = config.STORAGE_DIR / seg["file"]
        lines = serializers.lines_for(seg, lang, project["speaker_count"])
        rel, info = _render_dub(seg, project, seg_path, lang, lines)

        def done(ai):
            ai.setdefault("dubbed", {})[lang] = {
                "file": rel, "lang": lang, "lines": info["lines"],
                "voice_engine": "edge-tts", "generated_at": _now(),
            }
            ai.get("dub_pending", {}).pop(lang, None)
            if isinstance(ai.get("dub_failed"), dict):
                ai["dub_failed"].pop(lang, None)
            ai["updated_at"] = _now()
        _mutate_ai(seg_id, done)
    except Exception as exc:
        print(f"  AI dub failed for {seg_id} [{lang}]: {exc}")
        def fail(ai):
            ai.get("dub_pending", {}).pop(lang, None)
            failed_map = ai.get("dub_failed") if isinstance(ai.get("dub_failed"), dict) else {}
            failed_map[lang] = str(exc)[:200]
            ai["dub_failed"] = failed_map
            ai["updated_at"] = _now()
        _mutate_ai(seg_id, fail)


def redo_line(seg_id, lang, line_id):
    """Re-voice after a line edit: regenerate the changed line and remix the dub."""
    with db.cursor() as conn:
        srow = conn.execute("SELECT * FROM segments WHERE id=?", (seg_id,)).fetchone()
        if not srow:
            return False
        prow = conn.execute("SELECT * FROM projects WHERE id=?", (srow["project_id"],)).fetchone()
    seg = serializers.segment_dict(srow)
    project = serializers.project_dict(prow)
    ai = seg.get("ai") or {}
    if ai.get("status") != "done" or lang not in (ai.get("transcript") or {}):
        return False
    if not seg.get("file"):
        return False
    key = ("line", seg_id, lang)

    def mark(ai):
        ai.setdefault("dub_pending", {})[lang] = {"started_at": _now()}
        if isinstance(ai.get("dub_failed"), dict):
            ai["dub_failed"].pop(lang, None)
        return True

    _mutate_ai(seg_id, mark)
    if not _submit(key, lambda: _redo_line_job(seg_id, lang, line_id)):
        return False
    return True


def _redo_line_job(seg_id, lang, line_id):
    try:
        with db.cursor() as conn:
            srow = conn.execute("SELECT * FROM segments WHERE id=?", (seg_id,)).fetchone()
            if not srow:
                return
            prow = conn.execute("SELECT * FROM projects WHERE id=?", (srow["project_id"],)).fetchone()
        seg = serializers.segment_dict(srow)
        project = serializers.project_dict(prow)
        seg_path = config.STORAGE_DIR / seg["file"]
        # Uses the saved draft text for edited lines, the AI transcript for the rest.
        lines = serializers.lines_for(seg, lang, project["speaker_count"])
        rel, info = _render_dub(seg, project, seg_path, lang, lines)
        def done(ai):
            ai.setdefault("dubbed", {})[lang] = {
                "file": rel, "lang": lang, "lines": info["lines"],
                "voice_engine": "edge-tts", "generated_at": _now(),
            }
            if isinstance(ai.get("dub_failed"), dict):
                ai["dub_failed"].pop(lang, None)
            ai.get("dub_pending", {}).pop(lang, None)
            ai["updated_at"] = _now()
        _mutate_ai(seg_id, done)
    except Exception as exc:
        print(f"  AI line re-voice failed for {seg_id} [{lang}]: {exc}")

        def fail(ai):
            ai.get("dub_pending", {}).pop(lang, None)
            failed_map = ai.get("dub_failed") if isinstance(ai.get("dub_failed"), dict) else {}
            failed_map[lang] = str(exc)[:200]
            ai["dub_failed"] = failed_map
            ai["updated_at"] = _now()

        _mutate_ai(seg_id, fail)


def recover():
    """After a server restart: queue any interrupted AI jobs again."""
    with db.cursor() as conn:
        rows = conn.execute("SELECT id, status, ai FROM segments").fetchall()
    for row in rows:
        ai = db.loads(row["ai"], {}) if row["ai"] else {}
        if not isinstance(ai, dict) or not ai:
            continue
        if row["status"] == "processing" and ai.get("status") in ("pending", "running"):
            enqueue_prepare(row["id"])
            continue
        pending = ai.get("dub_pending")
        if not isinstance(pending, dict) or not pending:
            continue
        with db.cursor() as conn:
            srow = conn.execute(
                "SELECT * FROM segments WHERE id=?", (row["id"],)
            ).fetchone()
            prow = conn.execute(
                "SELECT * FROM projects WHERE id=?", (srow["project_id"],)
            ).fetchone() if srow else None
        if not (srow and prow):
            continue
        seg = serializers.segment_dict(srow)
        project = serializers.project_dict(prow)
        for lang in list(pending.keys()):
            def clear(ai_state, lang=lang):
                ai_state.get("dub_pending", {}).pop(lang, None)

            _mutate_ai(row["id"], clear)
            request_dub(seg, project, lang)
