# backend/content.py
# Placeholder transcript, speakers, music and effects for a real uploaded film.
# The shapes match js/mock/data.js, so the editor does not notice the difference.
# When the real AI steps are added, make_lines() is the function that gets replaced.

import math

import config


def hash_text(text):
    """The same small hash as data.js, so content is stable per segment."""
    h = 2166136261
    for ch in str(text):
        h = ((h ^ ord(ch)) * 16777619) & 0xFFFFFFFF
    return h


def rng(seed):
    """A seeded random number generator, like rng() in data.js."""
    state = (seed & 0xFFFFFFFF) or 1

    def nxt():
        nonlocal state
        state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
        return state / 4294967296

    return nxt


def frame(t):
    """Snap a time to the nearest film frame."""
    return math.floor(t * config.FPS + 0.5) / config.FPS


def voices_for(lang):
    return [
        {"id": f"{lang}-{voice['name'].lower()}", "name": voice["name"],
         "gender": voice["gender"], "style": voice["style"]}
        for voice in config.VOICES
    ]


def default_speakers(lang, count=3):
    count = max(1, min(12, int(count or 3)))
    voices = voices_for(lang)
    speakers = []
    for i in range(count):
        voice = voices[i % len(voices)]
        speakers.append({
            "id": f"spk-{i + 1}",
            "name": f"Speaker {i + 1}",
            "voice_id": voice["id"],
            "pitch": 0,
            "speed": 1,
            "intensity": 70,
            "clone_quality": round(0.9 + i * 0.02, 2),
            "sample_seconds": 7.5 + i
        })
    return speakers


def default_mix():
    return {
        "dialogue_db": 0, "music_db": -10, "effects_db": -6,
        "music_muted": False, "effects_muted": False,
        "duck_enabled": True, "duck_amount": 60, "loudness_target": -23
    }


# ---------- Cast sheet and glossary (project level) ----------

def default_characters(count=3):
    count = max(1, min(12, int(count or 3)))
    return [
        {"id": f"spk-{i + 1}", "name": f"Speaker {i + 1}", "description": "", "notes": ""}
        for i in range(count)
    ]


def normalize_characters(raw, count=3):
    """Keep spk-1..spk-<count> always present, plus any extra named characters."""
    count = max(1, min(12, int(count or 3)))
    by_id = {}
    if isinstance(raw, list):
        for item in raw:
            if not isinstance(item, dict):
                continue
            cid = str(item.get("id") or "").strip()[:24]
            if not cid:
                continue
            by_id[cid] = {
                "id": cid,
                "name": str(item.get("name") or "").strip()[:60] or f"Speaker {len(by_id) + 1}",
                "description": str(item.get("description") or "").strip()[:400],
                "notes": str(item.get("notes") or "").strip()[:400],
            }
    out = []
    seen = set()
    for char in default_characters(count):
        out.append(by_id.get(char["id"], char))
        seen.add(char["id"])
    for cid, char in by_id.items():
        if cid not in seen and len(out) < 12:
            out.append(char)
    return out


def project_speakers(project, lang, draft_speakers=None):
    """The segment's speakers: draft voice settings + names from the cast sheet."""
    count = max(1, min(12, int(project.get("speaker_count") or 3)))
    characters = {c["id"]: c for c in normalize_characters(project.get("characters"), count)}
    draft = {
        s.get("id"): s for s in (draft_speakers or [])
        if isinstance(s, dict) and s.get("id")
    }
    out = []
    for speaker in default_speakers(lang, count):
        merged = {**speaker, **draft.get(speaker["id"], {})}
        char = characters.get(speaker["id"])
        if char:
            merged["name"] = char["name"]
            merged["description"] = char.get("description", "")
            merged["notes"] = char.get("notes", "")
        out.append(merged)
    known = {s["id"] for s in out}
    for sid, speaker in draft.items():
        if sid not in known:
            out.append(speaker)
    return out


def normalize_glossary(raw):
    """Glossary entries: source term, preferred translation for a target language."""
    out = []
    if not isinstance(raw, list):
        return out
    for item in raw:
        if not isinstance(item, dict):
            continue
        source = str(item.get("source") or "").strip()[:120]
        target = str(item.get("target") or "").strip()[:160]
        if not source or not target or source.lower() == target.lower():
            continue
        language = str(item.get("language") or "").strip()
        out.append({
            "id": str(item.get("id") or f"g-{len(out) + 1}")[:24],
            "source": source,
            "target": target,
            "language": language if language in config.LANGUAGES else "",
            "note": str(item.get("note") or "").strip()[:200],
            "case_sensitive": bool(item.get("case_sensitive")),
        })
        if len(out) >= 200:
            break
    return out


def glossary_for(glossary, lang):
    """Entries that apply to one target language (blank language = every language)."""
    return [
        entry for entry in (glossary or [])
        if entry.get("source") and entry.get("target")
        and entry.get("language", "") in ("", lang)
    ]


def make_lines(seg_id, start, end, speaker_count=3, lang="en"):
    """A placeholder transcript with real timings, so the editor is usable.

    The text is not a transcription yet. Every line says "edit me" in the
    target language, and the Translate step will replace it when a speech
    model is connected. The timings, speakers and lip-sync marks are stable
    for a segment, so edits and approvals keep working across reloads.
    """
    duration = end - start
    r = rng(hash_text(seg_id))

    count = 7 + int(r() * 5)                    # 7 to 11 lines, like the demo data
    step = max(2.0, (duration - 12) / max(1, count))

    lines = []
    speakers = max(1, int(speaker_count or 3))
    for k in range(count):
        line_start = frame(start + 4 + k * step + r() * step * 0.25)
        length = min(step * 0.7, 2.2 + r() * 3.2)
        if r() < 0.12:
            length = 1.1 + r() * 0.4             # a tight slot, which warns "Too fast to read"
        line_end = frame(line_start + length)
        if line_end > end:
            line_end = frame(end)
        if line_end <= line_start:
            continue

        speaker = (k % speakers) + 1
        roll = r()
        if roll < 0.12:
            lipsync = {"status": "warning", "confidence": round(0.68 + r() * 0.1, 3),
                       "offset_ms": int(round((r() - 0.5) * 40))}
        elif roll < 0.24:
            lipsync = {"status": "off_screen", "confidence": None,
                       "offset_ms": int(round((r() - 0.5) * 40))}
        else:
            lipsync = {"status": "synced", "confidence": round(0.9 + r() * 0.08, 3),
                       "offset_ms": int(round((r() - 0.5) * 40))}

        lines.append({
            "id": f"{seg_id}-L{k + 1:02d}",
            "speaker_id": f"spk-{speaker}",
            "start": line_start,
            "end": line_end,
            "original_text": f"(original line {k + 1})",
            "translated_text": placeholder(lang, k + 1),
            "emotion": config.EMOTIONS[int(r() * len(config.EMOTIONS))],
            "emotion_intensity": 40 + int(r() * 50),
            "voice_status": "ready",
            "lipsync": lipsync
        })
    return lines


PLACEHOLDERS = {
    "bn": "লাইন {n} — সম্পাদনা করুন",
    "en": "Line {n} — edit me",
    "hi": "पंक्ति {n} — संपादित करें",
    "ta": "வரி {n} — திருத்தவும்",
    "es": "Línea {n} — editar",
    "fr": "Ligne {n} — à modifier",
    "ja": "行 {n} — 編集してください",
}


def placeholder(lang, number):
    template = PLACEHOLDERS.get(lang, PLACEHOLDERS["en"])
    return template.format(n=number)


def make_tracks(seg_id, start, end):
    """Background music and effects, placed like real cues."""
    r = rng(hash_text(f"{seg_id}:tracks"))

    music = []
    t = start + r() * 10
    while t < end - 20:
        stop = min(end, t + 40 + r() * 70)
        music.append({
            "id": f"m-{len(music) + 1}",
            "start": frame(t),
            "end": frame(stop),
            "label": config.MUSIC_LABELS[int(r() * len(config.MUSIC_LABELS))]
        })
        t = stop + 5 + r() * 20

    effects = []
    count = 1 + int(r() * 3)
    for i in range(count):
        at = start + 5 + r() * max(1, end - start - 12)
        effects.append({
            "id": f"e-{i + 1}",
            "start": frame(at),
            "end": frame(at + 1.2 + r()),
            "label": config.EFFECT_LABELS[int(r() * len(config.EFFECT_LABELS))]
        })

    return {"music": music, "effects": effects}


def make_wave(seg_id, start, end, lines=None, tracks=None):
    """A fallback waveform for a segment whose audio cannot be read.

    The real waveform is measured from the video with ffmpeg. This version
    only runs when a file has no audio track, so the timeline still draws.
    """
    r = rng(hash_text(f"{seg_id}:wave"))
    lines = lines or []
    tracks = tracks or {"music": [], "effects": []}
    peaks = []
    bins = max(1, math.ceil((end - start) / 0.5))
    for i in range(bins):
        t = start + i * 0.5
        speech = any(line["start"] <= t < line["end"] for line in lines)
        music = any(cue["start"] <= t < cue["end"] for cue in tracks.get("music", []))
        base = (0.35 + r() * 0.55) if speech else (0.04 + r() * 0.08)
        peaks.append(round(min(1.0, base + (0.12 if music else 0)), 3))
    return peaks
