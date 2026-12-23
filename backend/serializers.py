# backend/serializers.py
# Turns database rows into the JSON the website expects.
# The shapes are the same as js/mock/mock-api.js, which the screens were built on.

from datetime import datetime, timezone

import config
from content import (
    default_mix, default_speakers, make_lines, normalize_characters,
    normalize_glossary, project_speakers, voices_for,
)
from db import loads


def now_ms():
    return int(datetime.now(tz=timezone.utc).timestamp() * 1000)


def iso(ms):
    """Milliseconds since 1970 -> '2026-12-21T08:40:00.000Z'."""
    if not ms:
        return None
    ms = int(ms)
    seconds, millis = divmod(ms, 1000)
    moment = datetime.fromtimestamp(seconds, tz=timezone.utc)
    return moment.strftime("%Y-%m-%dT%H:%M:%S.") + f"{millis:03d}Z"


def clamp01(value):
    return max(0.0, min(1.0, value))


def project_dict(row):
    project = dict(row)
    project["target_languages"] = loads(project.get("target_languages"), [])
    export = loads(project.get("export"), {})
    if not isinstance(export, dict):
        export = {}
    export.setdefault("status", "idle")
    export.setdefault("progress", 0)
    export.setdefault("started_at", 0)
    export.setdefault("options", None)
    export.setdefault("downloads", [])
    export.setdefault("error", None)
    export.setdefault("history", [])
    project["export"] = export
    count = project.get("speaker_count") or 3
    project["characters"] = normalize_characters(loads(project.get("characters"), []), count)
    project["glossary"] = normalize_glossary(loads(project.get("glossary"), []))
    qa = loads(project.get("qa"), {})
    project["qa"] = qa if isinstance(qa, dict) else {}
    return project


def segment_dict(row):
    seg = dict(row)
    seg["error"] = loads(seg.get("error"), None)
    seg["base_lines"] = loads(seg.get("base_lines"), [])
    seg["tracks"] = loads(seg.get("tracks"), {"music": [], "effects": []})
    seg["waveform"] = loads(seg.get("waveform"), [])
    seg["drafts"] = loads(seg.get("drafts"), {})
    seg["line_state"] = loads(seg.get("line_state"), {})
    ai = loads(seg.get("ai"), {})
    seg["ai"] = ai if isinstance(ai, dict) else {}
    return seg


def segments_for(conn, project_id):
    rows = conn.execute(
        "SELECT * FROM segments WHERE project_id=? ORDER BY idx", (project_id,)
    ).fetchall()
    return [segment_dict(row) for row in rows]


# ---------- Pipeline state ----------

def seg_state(seg, now=None):
    """Where a segment is now: status, running step and overall progress."""
    now = now or now_ms()
    if seg["status"] == "processing" and seg.get("started_at"):
        progress = clamp01((now - seg["started_at"]) / config.PIPELINE_MS)
        stage = next((key for key in config.STEPS if progress < config.RANGES[key]["end"]), config.STEPS[-1])
        return {"status": "processing", "stage": stage, "progress": progress}
    if seg["status"] == "failed":
        stage = (seg.get("error") or {}).get("stage")
        start = config.RANGES.get(stage, {"start": 0})["start"]
        return {"status": "failed", "stage": stage, "progress": start}
    progress = 0 if seg["status"] == "waiting" else 1
    return {"status": seg["status"], "stage": None, "progress": progress}


def step_fractions(state):
    """How much of each automatic step is finished, from 0 to 1."""
    done = state["status"] in ("approved", "review", "editing")
    out = {}
    for key in config.STEPS:
        step = config.RANGES[key]
        if done:
            out[key] = 1
        elif state["status"] in ("processing", "failed"):
            out[key] = clamp01((state["progress"] - step["start"]) / (step["end"] - step["start"]))
        else:
            out[key] = 0
    return out


def stage_report(states):
    """Numbers for the five Queue page stages."""
    report = {}
    for stage in config.QUEUE_STAGES:
        weight = sum(config.WEIGHTS[key] for key in stage["groups"])
        done = 0
        running = 0
        total = 0.0
        remaining = 0.0
        for state in states:
            fractions = step_fractions(state)
            share = sum(fractions[key] * config.WEIGHTS[key] for key in stage["groups"]) / weight
            total += share
            if share >= 1:
                done += 1
            elif share > 0:
                running += 1
            if state["status"] != "failed":
                remaining += (1 - share) * weight * config.PIPELINE_MS
        report[stage["key"]] = {
            "label": stage["label"],
            "done": done,
            "running": running,
            "total": len(states),
            "progress": round(total / len(states), 2) if states else 0,
            "eta_seconds": round(remaining / config.WORKERS / 1000)
        }
    return report


def project_status(project, states):
    if not project["ready"]:
        if project.get("error"):
            return "needs_attention"
        return "segmenting" if project["segmenting"] else "uploading"
    if any(state["status"] == "failed" for state in states):
        return "needs_attention"
    if project["export"].get("status") == "rendering":
        return "exporting"
    if states and all(state["status"] == "approved" for state in states):
        return "completed" if project["export"].get("status") == "ready" else "ready_to_export"
    if any(state["status"] in ("review", "editing") for state in states):
        return "in_review"
    return "processing"


# ---------- Lines and approval rules ----------

def _real_transcript(seg, lang):
    ai = seg.get("ai") or {}
    transcript = ai.get("transcript") if isinstance(ai, dict) else None
    if not isinstance(transcript, dict):
        return None
    lines = transcript.get(lang)
    return lines if isinstance(lines, list) and lines else None


def base_lines_for(seg, lang, speaker_count=3):
    """The automatic lines before drafts: the real AI transcript, or placeholders."""
    real = _real_transcript(seg, lang)
    if real:
        out = []
        for line in real:
            if not isinstance(line, dict) or not line.get("id"):
                continue
            out.append({
                "id": line["id"],
                "speaker_id": line.get("speaker_id") or "spk-1",
                "start": float(line.get("start") or 0),
                "end": float(line.get("end") or 0),
                "original_text": line.get("original_text") or "",
                "translated_text": line.get("translated_text") or "",
                "emotion": line.get("emotion") if line.get("emotion") in config.EMOTIONS else "neutral",
                "emotion_intensity": max(0, min(100, int(line.get("emotion_intensity", 50) or 50))),
                "voice_status": "ready",
                "lipsync": line.get("lipsync") or {"status": "synced", "confidence": 1, "offset_ms": 0},
            })
        if out:
            return out
    return make_lines(seg["id"], seg["start"], seg["end"], speaker_count, lang)


def lines_for(seg, lang, speaker_count=3):
    """The automatic transcript, with the saved draft laid over it.

    The automatic lines come from the real AI transcript when the Stage 2
    provider layer succeeded, and from deterministic placeholders otherwise.
    Server-owned fields (voice_status, lipsync) always come from the server,
    so a save can never fake a finished voice or lip-sync. While the dubbed
    voice for a language is still being generated, every line reports
    voice_status "generating".
    """
    base = base_lines_for(seg, lang, speaker_count)
    draft = seg["drafts"].get(lang)

    if draft:
        by_id = {line["id"]: line for line in base}
        lines = []
        for saved in draft.get("lines", []):
            original = by_id.get(saved.get("id"), {})
            line = {**original, **saved}
            line["original_text"] = saved.get("original_text") or original.get("original_text") or ""
            line["voice_status"] = original.get("voice_status", "ready")
            line["lipsync"] = original.get("lipsync", {"status": "synced", "confidence": 1, "offset_ms": 0})
            lines.append(line)
    else:
        lines = [dict(line) for line in base]

    now = now_ms()
    for line in lines:
        busy = seg["line_state"].get(line["id"])
        if not busy or busy.get("until", 0) < now:
            continue
        if busy.get("kind") == "lipsync":
            line["lipsync"] = {**line["lipsync"], "status": "pending"}
        else:
            line["voice_status"] = "generating"

    ai = seg.get("ai") or {}
    pending = ai.get("dub_pending") if isinstance(ai, dict) else None
    if isinstance(pending, dict) and lang in pending:
        for line in lines:
            line["voice_status"] = "generating"
    return lines


def line_issues(lines):
    """Same rules as js/domain/rules.js."""
    found = []

    def add(line_id, level, message):
        found.append({"line_id": line_id, "level": level, "message": message})

    for line in lines:
        text = (line.get("translated_text") or "").strip()
        seconds = max(0.01, line["end"] - line["start"])
        lipsync = line.get("lipsync") or {}

        if not text:
            add(line["id"], "block", "No translation")
        if line.get("voice_status") == "failed":
            add(line["id"], "block", "Voice generation failed")
        if lipsync.get("status") == "failed":
            add(line["id"], "block", "Lip-sync failed")

        if text and len(text) / seconds > config.FAST_CPS:
            add(line["id"], "warn", "Too fast to read")
        if lipsync.get("status") == "warning":
            add(line["id"], "warn", "Low lip-sync confidence")

        for other in lines:
            if other is line:
                continue
            if (other["speaker_id"] == line["speaker_id"]
                    and other["start"] < line["end"] and other["end"] > line["start"]):
                add(line["id"], "warn", "Overlaps another line by the same speaker")
                break

    return found


def summarize_issues(lines):
    blocking = []
    warnings = []
    for issue in line_issues(lines):
        item = {"line_id": issue["line_id"], "message": issue["message"]}
        (blocking if issue["level"] == "block" else warnings).append(item)
    return blocking, warnings


def locked_by(conn, seg):
    """The first earlier segment that is not approved, or None."""
    row = conn.execute(
        """SELECT id, idx FROM segments
           WHERE project_id=? AND idx<? AND status!='approved'
           ORDER BY idx LIMIT 1""",
        (seg["project_id"], seg["idx"])
    ).fetchone()
    return {"id": row["id"], "index": row["idx"]} if row else None


# ---------- Response shapes ----------

def project_summary(conn, project):
    segments = segments_for(conn, project["id"])
    states = [seg_state(seg) for seg in segments]
    counts = {key: 0 for key in ("waiting", "processing", "review", "editing", "approved", "failed")}
    for state in states:
        counts[state["status"]] = counts.get(state["status"], 0) + 1

    upload = None
    if project.get("upload_id"):
        upload = conn.execute("SELECT * FROM uploads WHERE id=?", (project["upload_id"],)).fetchone()

    upload_progress = None
    if upload and not project["ready"]:
        received = loads(upload["received"], [])
        upload_progress = len(received) / max(1, upload["total"])

    return {
        "id": project["id"],
        "title": project["title"],
        "source_language": project["source_language"],
        "target_languages": project["target_languages"],
        "segment_minutes": project["segment_minutes"],
        "duration_seconds": project["duration_seconds"],
        "status": project_status(project, states),
        "counts": counts,
        "upload_progress": upload_progress,
        "segments_total": len(segments),
        "segments_approved": counts["approved"],
        "error": project.get("error"),
        "characters": project.get("characters", []),
        "glossary": project.get("glossary", []),
        "created_at": iso(project["created_at"]),
        "updated_at": iso(project["updated_at"])
    }


def segment_summary(seg, project, lang):
    state = seg_state(seg)
    lines = lines_for(seg, lang, project["speaker_count"])
    blocking, warnings = summarize_issues(lines)
    return {
        "id": seg["id"],
        "index": seg["idx"],
        "start": seg["start"],
        "end": seg["end"],
        "duration": seg["end"] - seg["start"],
        "status": state["status"],
        "stage": state["stage"],
        "progress": round(state["progress"] * 100) / 100,
        "error": seg["error"],
        "lines_count": len(lines),
        "warnings_count": len(warnings),
        "blocking_count": len(blocking)
    }


def ai_summary(seg, lang):
    """Small, UI-friendly view of the segment's AI state (no full transcript)."""
    ai = seg.get("ai") or {}
    if not isinstance(ai, dict) or not ai:
        return None
    pending = ai.get("dub_pending") if isinstance(ai.get("dub_pending"), dict) else {}
    failed = ai.get("dub_failed") if isinstance(ai.get("dub_failed"), dict) else {}
    dubbed = ai.get("dubbed") if isinstance(ai.get("dubbed"), dict) else {}
    transcript = ai.get("transcript") if isinstance(ai.get("transcript"), dict) else {}
    return {
        "status": ai.get("status"),
        "engine": ai.get("engine"),
        "reason": ai.get("reason"),
        "asr": ai.get("asr"),
        "diarization": ai.get("diarization"),
        "providers": ai.get("providers"),
        "translation_providers": ai.get("translation_providers"),
        "glossary_hits": ai.get("glossary_hits"),
        "translation_errors": ai.get("translation_errors"),
        "transcript_languages": sorted(transcript.keys()),
        "dubbed_languages": sorted(dubbed.keys()),
        "dub_pending": sorted(pending.keys()),
        "dub_failed": failed,
        "language_dub": (
            "ready" if lang in dubbed else
            "generating" if lang in pending else
            "failed" if lang in failed else "none"
        ),
    }


def segment_detail(conn, seg, project, lang):
    state = seg_state(seg)
    draft = seg["drafts"].get(lang)
    lines = lines_for(seg, lang, project["speaker_count"])

    video = None
    if seg.get("file"):
        url = "/files/" + seg["file"]
        dubbed_url = url
        ai = seg.get("ai") or {}
        dubbed = ai.get("dubbed") if isinstance(ai.get("dubbed"), dict) else {}
        pending = ai.get("dub_pending") if isinstance(ai.get("dub_pending"), dict) else {}
        failed = ai.get("dub_failed") if isinstance(ai.get("dub_failed"), dict) else {}
        dub = dubbed.get(lang)
        if isinstance(dub, dict) and dub.get("file") and lang not in pending:
            candidate = config.STORAGE_DIR / dub["file"]
            if candidate.exists():
                dubbed_url = "/files/" + dub["file"]
        dub_status = "ready" if dubbed_url != url else (
            "generating" if lang in pending else "failed" if lang in failed else "none"
        )
        video = {
            "original_url": url,
            "dubbed_url": dubbed_url,
            "dub_status": dub_status,
        }

    return {
        "id": seg["id"],
        "project_id": seg["project_id"],
        "project_title": project["title"],
        "target_languages": project["target_languages"],
        "locked_by": locked_by(conn, seg),
        "index": seg["idx"],
        "start": seg["start"],
        "end": seg["end"],
        "status": state["status"],
        "stage": state["stage"],
        "progress": state["progress"],
        "error": seg["error"],
        "source_language": project["source_language"],
        "target_language": lang,
        "revision": seg["revision"],
        "approved_at": iso(seg["approved_at"]) if seg["approved_at"] else None,
        "video": video,
        "waveform": seg["waveform"],
        "speakers": project_speakers(project, lang, (draft or {}).get("speakers")),
        "voices": voices_for(lang),
        "lines": lines,
        "tracks": seg["tracks"],
        "mix": (draft or {}).get("mix") or default_mix(),
        "lipsync_strength": (draft or {}).get("lipsync_strength", 70),
        "ai": ai_summary(seg, lang),
        "updated_at": iso(project["updated_at"])
    }


def export_view(project):
    export = project["export"]
    status = export.get("status", "idle")
    progress = export.get("progress", 0)
    if status == "rendering":
        started = export.get("started_at") or 0
        estimate = export.get("estimate_ms") or config.EXPORT_MIN_ESTIMATE_MS
        elapsed = max(0, now_ms() - started)
        # Keep a little room until the files are actually finished.
        progress = min(0.98, elapsed / max(1, estimate))
    elif status == "ready":
        progress = 1
    return {
        "status": status,
        "progress": clamp01(progress),
        "downloads": export.get("downloads", []),
        "error": export.get("error"),
        "history": export.get("history", [])
    }
