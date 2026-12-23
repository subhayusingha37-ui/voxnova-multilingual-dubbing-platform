# backend/api.py
# Every route the website calls. The paths and JSON shapes match
# js/api/real.js and js/mock/mock-api.js, so the screens do not need to know
# whether they are talking to the demo or to this server.

import base64
import hashlib
import hmac
import io
import json
import math
import secrets
import shutil
import tempfile
import threading
import time
import traceback
from pathlib import Path
from urllib.parse import unquote

from flask import Blueprint, Response, jsonify, request, send_file, send_from_directory

import ai
import config
import content
import db
import media
import metrics
import pipeline
import serializers
from errors import ApiError

try:
    from flask_sock import Sock
    sock = Sock()                       # WebSocket routes for Live Dubbing (optional dependency)
except Exception:                       # pragma: no cover - flask-sock is optional
    sock = None

bp = Blueprint("api", __name__)
_finalize_lock = threading.Lock()


# ---------- Small helpers ----------

def _body():
    data = request.get_json(silent=True)
    return data if isinstance(data, dict) else {}


def _project(conn, project_id):
    row = conn.execute("SELECT * FROM projects WHERE id=?", (project_id,)).fetchone()
    if not row:
        raise ApiError("Project not found.", 404)
    return serializers.project_dict(row)


def _segment(conn, segment_id):
    row = conn.execute("SELECT * FROM segments WHERE id=?", (segment_id,)).fetchone()
    if not row:
        raise ApiError("Segment not found.", 404)
    return serializers.segment_dict(row)


def _random(prefix, chars):
    return prefix + secrets.token_hex((chars + 1) // 2)[:chars]


def _number(value, default=0.0):
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _whole(value, default=0):
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return default


def _language(project, requested):
    return requested or (project["target_languages"] or ["en"])[0]


# ---------- Projects ----------

@bp.get("/projects")
def list_projects():
    with db.cursor() as conn:
        rows = conn.execute(
            "SELECT * FROM projects ORDER BY updated_at DESC"
        ).fetchall()
        projects = [
            serializers.project_summary(conn, serializers.project_dict(row))
            for row in rows
        ]
    return jsonify({"projects": projects})


@bp.post("/projects")
def create_project():
    data = _body()
    title = str(data.get("title") or "").strip()[:120]
    if not title:
        raise ApiError("Title is required.", 400)

    source = str(data.get("source_language") or "bn")
    raw_targets = data.get("target_languages")
    if not isinstance(raw_targets, list):
        raw_targets = []
    targets = []
    for code in raw_targets:
        code = str(code)
        if code in config.LANGUAGES and code != source and code not in targets:
            targets.append(code)
    if not targets:
        raise ApiError("Choose at least one target language.", 400)

    file_info = data.get("file") if isinstance(data.get("file"), dict) else {}
    size = _whole(file_info.get("size"))
    if size <= 0:
        raise ApiError("A movie file is required.", 400)
    if size > config.MAX_UPLOAD_GB * 1024 ** 3:
        raise ApiError(f"Files over {config.MAX_UPLOAD_GB} GB are not supported.", 400)

    minutes = _whole(data.get("segment_minutes"), config.DEFAULT_SEGMENT_MINUTES)
    if minutes not in (2, 5, 10):
        minutes = config.DEFAULT_SEGMENT_MINUTES
    speakers = _whole(data.get("speaker_count"), 0)
    speakers = max(1, min(12, speakers or 3))
    duration = _number(file_info.get("duration_seconds")) or 3600.0

    project_id = _random("prj_", 6)
    upload_id = _random("up_", 8)
    chunk_bytes = config.CHUNK_MB * 1024 * 1024
    total_chunks = max(1, math.ceil(size / chunk_bytes))
    filename = str(file_info.get("name") or "film.mp4")[:200]
    now = serializers.now_ms()
    export = {
        "status": "idle", "progress": 0, "started_at": 0,
        "options": None, "downloads": [], "error": None, "history": []
    }

    with db.cursor() as conn:
        conn.execute(
            """INSERT INTO projects
               (id, title, source_language, target_languages, segment_minutes,
                speaker_count, duration_seconds, upload_id, source_name,
                video_path, split_mode, ready, segmenting, error, export,
                created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, 0, NULL, ?, ?, ?)""",
            (project_id, title, source, db.dumps(targets), minutes,
             speakers, duration, upload_id, filename, db.dumps(export), now, now)
        )
        conn.execute(
            """INSERT INTO uploads (id, project_id, filename, total, received)
               VALUES (?, ?, ?, ?, '[]')""",
            (upload_id, project_id, filename, total_chunks)
        )
        row = conn.execute(
            "SELECT * FROM projects WHERE id=?", (project_id,)
        ).fetchone()
        summary = serializers.project_summary(conn, serializers.project_dict(row))

    return jsonify({
        "project": summary,
        "upload": {
            "upload_id": upload_id,
            "chunk_bytes": chunk_bytes,
            "total_chunks": total_chunks
        }
    })


@bp.get("/projects/<project_id>/segments")
def project_segments(project_id):
    with db.cursor() as conn:
        project = _project(conn, project_id)
        segments = serializers.segments_for(conn, project_id)
        lang = _language(project, None)
        return jsonify({
            "project": serializers.project_summary(conn, project),
            "segments": [
                serializers.segment_summary(seg, project, lang) for seg in segments
            ]
        })


@bp.get("/projects/<project_id>/status")
def project_status(project_id):
    with db.cursor() as conn:
        project = _project(conn, project_id)
        segments = serializers.segments_for(conn, project_id)
        now = serializers.now_ms()
        rows = [(seg, serializers.seg_state(seg, now)) for seg in segments]
        counts = {
            key: 0 for key in
            ("waiting", "processing", "review", "editing", "approved", "failed")
        }
        for _, state in rows:
            counts[state["status"]] = counts.get(state["status"], 0) + 1

        return jsonify({
            "project_id": project["id"],
            "status": serializers.project_status(
                project, [state for _, state in rows]
            ),
            "counts": counts,
            "segments": [
                {
                    "id": seg["id"],
                    "index": seg["idx"],
                    "status": state["status"],
                    "stage": state["stage"],
                    "progress": round(state["progress"] * 100) / 100,
                    "eta_seconds": (
                        round((1 - state["progress"]) * config.PIPELINE_MS / 1000)
                        if state["status"] == "processing" else None
                    ),
                    "error": seg["error"]
                }
                for seg, state in rows
            ],
            "stages": serializers.stage_report([state for _, state in rows]),
            "export": serializers.export_view(project),
            "ai": _ai_coverage(project, segments)
        })


def _ai_coverage(project, segments):
    """How much of the real AI pass is done, per target language."""
    total = len(segments)
    languages = {}
    for lang in project["target_languages"]:
        dubbed = transcript = pending = failed = 0
        for seg in segments:
            state = seg.get("ai") or {}
            if not isinstance(state, dict):
                continue
            if lang in (state.get("dubbed") or {}):
                dubbed += 1
            if lang in (state.get("transcript") or {}):
                transcript += 1
            if lang in (state.get("dub_pending") or {}):
                pending += 1
            if lang in (state.get("dub_failed") or {}):
                failed += 1
        languages[lang] = {
            "segments": total, "dubbed": dubbed, "transcript": transcript,
            "pending": pending, "failed": failed,
        }
    return {"enabled": config.AI_ENABLED, "languages": languages}


# ---------- Resumable upload ----------

@bp.get("/projects/<project_id>/upload")
def upload_status(project_id):
    upload_id = request.args.get("upload_id") or ""
    with db.cursor() as conn:
        _project(conn, project_id)
        row = conn.execute(
            "SELECT * FROM uploads WHERE id=? AND project_id=?",
            (upload_id, project_id)
        ).fetchone()
        if not row:
            raise ApiError("Unknown upload.", 404)
        received = sorted(set(db.loads(row["received"], [])))
        return jsonify({
            "received": received,
            "total": row["total"],
            "complete": len(received) == row["total"]
        })


@bp.post("/projects/<project_id>/upload")
def upload_chunk(project_id):
    upload_id = request.headers.get("X-Upload-Id") or ""
    index = _whole(request.headers.get("X-Chunk-Index"), -1)
    total = _whole(request.headers.get("X-Chunk-Total"), -1)

    with db.cursor() as conn:
        project = _project(conn, project_id)
        upload = conn.execute(
            "SELECT * FROM uploads WHERE id=? AND project_id=?",
            (upload_id, project_id)
        ).fetchone()
        if not upload:
            raise ApiError("Unknown upload.", 404)
        if total != upload["total"]:
            raise ApiError("The piece count does not match the upload.", 409)
        if index < 0 or index >= total:
            raise ApiError("Piece number is out of range.", 400)
        if project["ready"] or project["segmenting"]:
            received = sorted(set(db.loads(upload["received"], [])))
            return jsonify({
                "received": len(received), "total": total, "complete": True
            })

    body = request.get_data(cache=False)
    if not body:
        raise ApiError("The piece was empty.", 400)
    if len(body) > config.MAX_CHUNK_BYTES:
        raise ApiError("The piece was too large.", 413)

    chunk_dir = config.STORAGE_DIR / "uploads" / upload_id
    chunk_dir.mkdir(parents=True, exist_ok=True)
    part = chunk_dir / f"{index:05d}.part"
    temporary = part.with_suffix(".tmp")
    temporary.write_bytes(body)
    temporary.replace(part)

    with db.cursor() as conn:
        row = conn.execute(
            "SELECT * FROM uploads WHERE id=? AND project_id=?",
            (upload_id, project_id)
        ).fetchone()
        if not row:
            raise ApiError("Unknown upload.", 404)
        received = sorted(set(db.loads(row["received"], [])) | {index})
        conn.execute(
            "UPDATE uploads SET received=? WHERE id=?",
            (db.dumps(received), upload_id)
        )
        complete = len(received) == row["total"]

    if complete:
        try:
            _finalize_upload(project_id, upload_id)
        except Exception:
            # Let the browser send the last piece again after the problem is fixed.
            with db.cursor() as conn:
                row = conn.execute(
                    "SELECT * FROM uploads WHERE id=?", (upload_id,)
                ).fetchone()
                if row:
                    left = set(db.loads(row["received"], []))
                    left.discard(index)
                    conn.execute(
                        "UPDATE uploads SET received=? WHERE id=?",
                        (db.dumps(sorted(left)), upload_id)
                    )
            raise

    return jsonify({
        "received": len(received), "total": total, "complete": complete
    })


def _finalize_upload(project_id, upload_id):
    """Join the pieces into one film and queue the split. Runs once."""
    with _finalize_lock:
        with db.cursor() as conn:
            project = _project(conn, project_id)
            upload = conn.execute(
                "SELECT * FROM uploads WHERE id=? AND project_id=?",
                (upload_id, project_id)
            ).fetchone()
            if not upload:
                raise ApiError("Unknown upload.", 404)
            if project["ready"] or project["segmenting"]:
                return

            received = set(db.loads(upload["received"], []))
            if len(received) < upload["total"]:
                return

            filename = upload["filename"] or project.get("source_name") or "film.mp4"
            suffix = Path(filename).suffix.lower()
            if suffix not in config.SOURCE_SUFFIXES:
                suffix = ".mp4"

            project_dir = config.STORAGE_DIR / "projects" / project_id
            project_dir.mkdir(parents=True, exist_ok=True)
            source = project_dir / f"source{suffix}"

            total_bytes = 0
            with source.open("wb") as out:
                for i in range(upload["total"]):
                    part = (
                        config.STORAGE_DIR / "uploads" / upload_id
                        / f"{i:05d}.part"
                    )
                    if not part.exists():
                        raise ApiError(f"Upload piece {i} is missing.", 409)
                    with part.open("rb") as piece:
                        shutil.copyfileobj(piece, out, 1024 * 1024)
                    total_bytes += part.stat().st_size
            if total_bytes <= 0:
                raise ApiError("The uploaded film was empty.", 400)

            info = media.probe(source)
            duration = info["duration"] or project["duration_seconds"] or 0
            if duration < 2:
                raise ApiError("The film is too short to split into segments.", 400)

            now = serializers.now_ms()
            relative = source.relative_to(config.STORAGE_DIR).as_posix()
            conn.execute(
                """UPDATE projects SET video_path=?, source_name=?,
                   duration_seconds=?, segmenting=1, ready=0, error=NULL,
                   updated_at=? WHERE id=?""",
                (relative, filename, duration, now, project_id)
            )
            _create_placeholders(conn, project, duration)

        shutil.rmtree(config.STORAGE_DIR / "uploads" / upload_id, ignore_errors=True)
        pipeline.enqueue_split(project_id)


def _create_placeholders(conn, project, duration):
    """Empty segment rows, so the overview has something to show while the
    split runs. The split job replaces their timings and files."""
    length = max(30, int(project["segment_minutes"]) * 60)
    count = max(1, math.ceil(duration / length))
    suffix = project["id"][4:] if project["id"].startswith("prj_") else project["id"]
    conn.execute("DELETE FROM segments WHERE project_id=?", (project["id"],))
    for i in range(count):
        start = i * length
        end = min(duration, (i + 1) * length)
        conn.execute(
            """INSERT INTO segments
               (id, project_id, idx, start, end, status, started_at, error,
                revision, approved_at, base_lines, tracks, waveform, file,
                drafts, line_state)
               VALUES (?, ?, ?, ?, ?, 'waiting', NULL, NULL, 1, NULL,
                       '[]', '{}', '[]', NULL, '{}', '{}')""",
            (f"seg_{suffix}_{i + 1:03d}", project["id"], i + 1, start, end)
        )


# ---------- Segments ----------

@bp.get("/segments/<segment_id>")
def get_segment(segment_id):
    lang = request.args.get("lang")
    with db.cursor() as conn:
        seg = _segment(conn, segment_id)
        project = _project(conn, seg["project_id"])
        lang = _language(project, lang)
    # Opening a language whose neural dub is not made yet starts it in the background.
    if seg["status"] in ("review", "editing", "approved"):
        try:
            if ai.request_dub(seg, project, lang):
                with db.cursor() as conn:
                    seg = _segment(conn, segment_id)
        except Exception:
            traceback.print_exc()
    with db.cursor() as conn:
        return jsonify(serializers.segment_detail(conn, seg, project, lang))


@bp.put("/segments/<segment_id>/transcript")
def save_transcript(segment_id):
    data = _body()
    with db.cursor() as conn:
        seg = _segment(conn, segment_id)
        project = _project(conn, seg["project_id"])

        if seg["status"] == "approved":
            raise ApiError(
                "Reopen this segment before changing it.", 409, "read_only"
            )
        if seg["status"] in ("waiting", "processing"):
            raise ApiError(
                "The segment is still processing.", 409, "processing"
            )
        if serializers.locked_by(conn, seg):
            raise ApiError("Approve the earlier segments first.", 409, "locked")

        lang = _language(project, data.get("language"))
        lines = []
        for raw in data.get("lines") or []:
            if not isinstance(raw, dict):
                continue
            line_id = str(raw.get("id") or "")
            if not line_id:
                continue
            lines.append({
                "id": line_id,
                "speaker_id": str(raw.get("speaker_id") or "spk-1"),
                "start": _number(raw.get("start")),
                "end": _number(raw.get("end")),
                "translated_text": str(raw.get("translated_text") or ""),
                "emotion": (
                    raw.get("emotion") if raw.get("emotion") in config.EMOTIONS
                    else "neutral"
                ),
                "emotion_intensity": max(
                    0, min(100, _whole(raw.get("emotion_intensity"), 50))
                )
            })

        speakers = data.get("speakers")
        if not isinstance(speakers, list):
            speakers = []
        mix = data.get("mix")
        if not isinstance(mix, dict):
            mix = content.default_mix()
        strength = max(0, min(100, _whole(data.get("lipsync_strength"), 70)))

        drafts = seg["drafts"]
        drafts[lang] = {
            "lines": lines,
            "speakers": speakers,
            "mix": mix,
            "lipsync_strength": strength
        }
        revision = seg["revision"] + 1
        status = "editing" if seg["status"] == "review" else seg["status"]
        now = serializers.now_ms()
        conn.execute(
            """UPDATE segments SET drafts=?, revision=?, status=? WHERE id=?""",
            (db.dumps(drafts), revision, status, segment_id)
        )
        conn.execute(
            "UPDATE projects SET updated_at=? WHERE id=?",
            (now, seg["project_id"])
        )
        return jsonify({
            "revision": revision,
            "saved_at": serializers.iso(now),
            "status": status
        })


@bp.post("/segments/<segment_id>/regenerate")
def regenerate(segment_id):
    data = _body()
    scope = data.get("scope") or "segment"
    follow_up = None
    with db.cursor() as conn:
        seg = _segment(conn, segment_id)
        project = _project(conn, seg["project_id"])
        now = serializers.now_ms()

        if scope == "line":
            line_id = str(data.get("line_id") or "")
            if not line_id:
                raise ApiError("A line is required.", 400)
            stage = data.get("stage") or "speech"
            state = seg["line_state"]
            state[line_id] = {
                "kind": "lipsync" if stage == "lipsync" else "voice",
                "until": now + 2000
            }
            conn.execute(
                "UPDATE segments SET line_state=? WHERE id=?",
                (db.dumps(state), segment_id)
            )
            if stage != "lipsync":
                follow_up = ("line", _language(project, data.get("language")), line_id)
            result = {
                "job_id": _random("job_", 6),
                "status": "processing",
                "stage": stage
            }
        else:
            if seg["status"] == "approved":
                raise ApiError("Reopen this segment before re-processing it.", 409)
            if serializers.locked_by(conn, seg):
                raise ApiError("Approve the earlier segments first.", 409, "locked")

            from_stage = "clone" if scope == "speaker" else data.get("from_stage")
            if from_stage not in config.RANGES:
                from_stage = "transcribe"

            # A fresh AI pass starts in the same transaction, so the queue never
            # sees a processing segment without knowing whether AI is coming.
            pending_ai = db.dumps(ai.pending_state(now)) if config.AI_ENABLED else "{}"
            conn.execute(
                """UPDATE segments SET status='processing', error=NULL, started_at=?, ai=?
                   WHERE id=?""",
                (now - config.RANGES[from_stage]["start"] * config.PIPELINE_MS,
                 pending_ai, segment_id)
            )
            conn.execute(
                "UPDATE projects SET updated_at=? WHERE id=?",
                (now, seg["project_id"])
            )
            if config.AI_ENABLED:
                follow_up = ("prepare",)
            result = {
                "job_id": _random("job_", 6),
                "status": "processing",
                "stage": from_stage
            }

    # AI work starts only after the transaction is committed.
    if follow_up:
        try:
            if follow_up[0] == "prepare":
                ai.enqueue_prepare(segment_id)
            else:
                ai.redo_line(segment_id, follow_up[1], follow_up[2])
        except Exception:
            traceback.print_exc()
    return jsonify(result)


@bp.post("/segments/<segment_id>/approve")
def approve(segment_id):
    data = _body()
    with db.cursor() as conn:
        seg = _segment(conn, segment_id)
        project = _project(conn, seg["project_id"])

        if seg["status"] not in ("review", "editing"):
            raise ApiError(
                f"This segment is {seg['status']} and cannot be approved.",
                409, "bad_state"
            )
        if serializers.locked_by(conn, seg):
            raise ApiError("Approve the earlier segments first.", 409, "locked")

        lang = _language(project, data.get("language"))
        lines = serializers.lines_for(seg, lang, project["speaker_count"])
        blocking, warnings = serializers.summarize_issues(lines)

        if blocking:
            raise ApiError(
                "This segment still has problems to fix.", 409,
                "blocking_issues", blocking
            )
        if warnings and not data.get("accept_warnings"):
            raise ApiError(
                "Approve with warnings?", 409, "warnings", warnings
            )

        now = serializers.now_ms()
        conn.execute(
            "UPDATE segments SET status='approved', approved_at=? WHERE id=?",
            (now, segment_id)
        )
        conn.execute(
            "UPDATE projects SET updated_at=? WHERE id=?",
            (now, seg["project_id"])
        )
        next_row = conn.execute(
            """SELECT id FROM segments WHERE project_id=? AND status!='approved'
               ORDER BY idx LIMIT 1""",
            (seg["project_id"],)
        ).fetchone()
        total = conn.execute(
            "SELECT COUNT(*) FROM segments WHERE project_id=?",
            (seg["project_id"],)
        ).fetchone()[0]
        approved = conn.execute(
            "SELECT COUNT(*) FROM segments WHERE project_id=? AND status='approved'",
            (seg["project_id"],)
        ).fetchone()[0]

        return jsonify({
            "id": seg["id"],
            "status": "approved",
            "approved_at": serializers.iso(now),
            "next_segment_id": next_row["id"] if next_row else None,
            "project": {
                "id": seg["project_id"],
                "segments_total": total,
                "segments_approved": approved
            }
        })


@bp.post("/segments/<segment_id>/reopen")
def reopen(segment_id):
    with db.cursor() as conn:
        seg = _segment(conn, segment_id)
        if seg["status"] != "approved":
            raise ApiError("Only approved segments can be reopened.", 409)
        conn.execute(
            """UPDATE segments SET status='editing', approved_at=NULL,
               revision=revision+1 WHERE id=?""",
            (segment_id,)
        )
        return jsonify({"id": segment_id, "status": "editing"})


# ---------- Export ----------

@bp.post("/projects/<project_id>/export")
def start_export(project_id):
    data = _body()
    with db.cursor() as conn:
        project = _project(conn, project_id)
        segments = serializers.segments_for(conn, project_id)
        if not segments or any(seg["status"] != "approved" for seg in segments):
            raise ApiError(
                "Approve every segment before exporting.", 409, "not_all_approved"
            )
        if project["export"].get("status") == "rendering":
            raise ApiError("An export is already running.", 409)

        targets = project["target_languages"]
        raw_languages = data.get("languages")
        if not isinstance(raw_languages, list) or not raw_languages:
            languages = list(targets)
        else:
            languages = [str(code) for code in raw_languages if str(code) in targets]
            if not languages:
                languages = list(targets)

        fmt = str(data.get("format") or "mp4").lower()
        if fmt not in ("mp4", "mov", "mkv"):
            fmt = "mp4"
        resolution = str(data.get("resolution") or "1080p")
        if resolution not in ("1080p", "720p", "480p", "Source"):
            resolution = "1080p"
        subtitles = str(data.get("subtitles") or "off")
        if subtitles not in ("off", "burned", "srt"):
            subtitles = "off"
        audio_format = str(data.get("audio_format") or "aac").lower()
        if audio_format not in ("aac", "wav"):
            audio_format = "aac"

        options = {
            "languages": languages,
            "format": fmt,
            "resolution": resolution,
            "subtitles": subtitles,
            "audio_format": audio_format,
            "include_stems": bool(data.get("include_stems"))
        }
        now = serializers.now_ms()
        previous = project["export"] if isinstance(project.get("export"), dict) else {}
        history = previous.get("history") if isinstance(previous.get("history"), list) else []
        export = {
            "status": "rendering",
            "progress": 0,
            "started_at": now,
            "estimate_ms": pipeline.estimate_export_ms(project, options),
            "options": options,
            "downloads": [],
            "error": None,
            "history": history[:config.EXPORT_HISTORY_LIMIT]
        }
        conn.execute(
            "UPDATE projects SET export=?, updated_at=? WHERE id=?",
            (db.dumps(export), now, project_id)
        )

    pipeline.enqueue_export(project_id)
    return jsonify({"job_id": _random("job_", 6), "status": "rendering"})


# ---------- Files ----------

@bp.get("/files/<path:filename>")
def stored_file(filename):
    return send_from_directory(config.STORAGE_DIR, filename, conditional=True)


@bp.get("/health")
def health():
    return jsonify({"ok": True, "storage": str(config.STORAGE_DIR)})


# ---------- Stage 2: AI provider status ----------

@bp.get("/ai/providers")
def ai_providers():
    status = ai.provider_status()
    status["live"] = {
        "available": bool(sock is not None and config.AI_ENABLED and ai.whisper_installed()),
        "websocket": sock is not None,
    }
    return jsonify(status)


# ---------- Cast sheet and glossary ----------

@bp.get("/projects/<project_id>/characters")
def get_characters(project_id):
    with db.cursor() as conn:
        project = _project(conn, project_id)
    return jsonify({"characters": project["characters"]})


@bp.put("/projects/<project_id>/characters")
def save_characters(project_id):
    data = _body()
    raw = data.get("characters")
    if not isinstance(raw, list):
        raise ApiError("Send a list of characters.", 400)
    now = serializers.now_ms()
    with db.cursor() as conn:
        project = _project(conn, project_id)
        characters = content.normalize_characters(raw, project["speaker_count"])
        conn.execute(
            "UPDATE projects SET characters=?, updated_at=? WHERE id=?",
            (db.dumps(characters), now, project_id)
        )
    return jsonify({"characters": characters})


@bp.get("/projects/<project_id>/glossary")
def get_glossary(project_id):
    with db.cursor() as conn:
        project = _project(conn, project_id)
    return jsonify({"glossary": project["glossary"]})


@bp.put("/projects/<project_id>/glossary")
def save_glossary(project_id):
    data = _body()
    raw = data.get("glossary")
    if not isinstance(raw, list):
        raise ApiError("Send a list of glossary terms.", 400)
    now = serializers.now_ms()
    with db.cursor() as conn:
        _project(conn, project_id)
        glossary = content.normalize_glossary(raw)
        conn.execute(
            "UPDATE projects SET glossary=?, updated_at=? WHERE id=?",
            (db.dumps(glossary), now, project_id)
        )
    return jsonify({"glossary": glossary})


# ---------- QA dashboard ----------

def _qa_record(project):
    qa = project.get("qa")
    if not isinstance(qa, dict):
        qa = {}
    if not isinstance(qa.get("references"), dict):
        qa["references"] = {}
    if not isinstance(qa.get("evaluations"), dict):
        qa["evaluations"] = {}
    return qa


def _aggregate_drift(segments, project, lang):
    baseline, current = [], []
    for seg in segments:
        baseline.extend(serializers.base_lines_for(seg, lang, project["speaker_count"]))
        current.extend(serializers.lines_for(seg, lang, project["speaker_count"]))
    return metrics.line_drift(baseline, current, lang)


def _qa_payload(project_id):
    with db.cursor() as conn:
        row = conn.execute("SELECT * FROM projects WHERE id=?", (project_id,)).fetchone()
        if not row:
            raise ApiError("Project not found.", 404)
        project = serializers.project_dict(row)
        segments = serializers.segments_for(conn, project_id)

    qa = _qa_record(project)
    targets = project["target_languages"]
    summary = {
        "enabled": config.AI_ENABLED,
        "segments": len(segments),
        "real": 0, "fallback": 0, "none": 0, "pending": 0,
        "asr": [], "mt": [], "tts": "edge-tts" if (config.AI_ENABLED and ai.tts_installed()) else "simulated",
        "diarized": 0, "speakers_detected": 0,
        "transcripts": {lang: 0 for lang in targets},
        "dubbed": {lang: 0 for lang in targets},
    }
    for seg in segments:
        state = seg.get("ai") or {}
        if not isinstance(state, dict):
            state = {}
        status = state.get("status")
        if status == "done":
            summary["real"] += 1
        elif status == "fallback":
            summary["fallback"] += 1
        elif status in ("pending", "running"):
            summary["pending"] += 1
        else:
            summary["none"] += 1
        asr = state.get("asr")
        if isinstance(asr, dict) and asr.get("model") and asr["model"] not in summary["asr"]:
            summary["asr"].append(asr["model"])
        providers = state.get("providers")
        if isinstance(providers, dict):
            for name in providers.get("mt") or []:
                if isinstance(name, str) and name not in summary["mt"]:
                    summary["mt"].append(name)
        diar = state.get("diarization")
        if isinstance(diar, dict):
            summary["diarized"] += 1
            summary["speakers_detected"] += _whole(diar.get("speakers"))
        transcript = state.get("transcript") if isinstance(state.get("transcript"), dict) else {}
        dubbed = state.get("dubbed") if isinstance(state.get("dubbed"), dict) else {}
        for lang in targets:
            if lang in transcript:
                summary["transcripts"][lang] += 1
            if lang in dubbed:
                summary["dubbed"][lang] += 1

    languages = []
    for lang in targets:
        lines = []
        for seg in segments:
            lines.extend(serializers.lines_for(seg, lang, project["speaker_count"]))
        ref = qa["references"].get(lang)
        ref_cues = ref.get("cues") if isinstance(ref, dict) else None
        evaluation = qa["evaluations"].get(lang)
        languages.append({
            "code": lang,
            "name": config.LANGUAGES.get(lang, lang),
            "reference": {
                "name": ref.get("name") or "reference.srt",
                "uploaded_at": ref.get("uploaded_at"),
                "cues": len(ref_cues or []),
            } if isinstance(ref, dict) and ref_cues else None,
            "evaluation": evaluation if isinstance(evaluation, dict) else None,
            "drift": _aggregate_drift(segments, project, lang),
            "lines": len(lines),
            "ai_lines": summary["transcripts"][lang],
        })

    providers = ai.provider_status()
    return {
        "project": {
            "id": project["id"],
            "title": project["title"],
            "source_language": project["source_language"],
            "target_languages": targets,
        },
        "ai": summary,
        "providers": providers["providers"],
        "languages": languages,
    }


def _evaluate_language(project, segments, qa, lang):
    ref = qa["references"].get(lang)
    cues = ref.get("cues") if isinstance(ref, dict) else None
    if not cues:
        return False
    lines = []
    for seg in segments:
        lines.extend(serializers.lines_for(seg, lang, project["speaker_count"]))
    if not lines:
        return False
    result = metrics.evaluate_reference(
        cues, lines, lang,
        source_lines=True if metrics.comet_available() else None
    )
    result["evaluated_at"] = serializers.iso(serializers.now_ms())
    result["drift"] = _aggregate_drift(segments, project, lang)
    qa["evaluations"][lang] = result
    return True


@bp.get("/projects/<project_id>/qa")
def get_qa(project_id):
    return jsonify(_qa_payload(project_id))


@bp.post("/projects/<project_id>/qa/reference")
def upload_qa_reference(project_id):
    data = _body()
    with db.cursor() as conn:
        project = _project(conn, project_id)
    lang = str(data.get("language") or "")
    if lang not in project["target_languages"]:
        raise ApiError("Choose one of the project's target languages.", 400)
    text = data.get("text")
    if not isinstance(text, str) or not text.strip():
        raise ApiError("The subtitle file was empty.", 400)
    if len(text) > 4 * 1024 * 1024:
        raise ApiError("That subtitle file is too large (4 MB max).", 400)
    cues = metrics.parse_srt(text)
    if not cues:
        raise ApiError("No subtitle cues were found. Upload an .srt file with timed lines.", 400)
    if len(cues) > 5000:
        cues = cues[:5000]
    now = serializers.now_ms()
    qa = _qa_record(project)
    qa["references"][lang] = {
        "name": str(data.get("name") or "reference.srt")[:160],
        "uploaded_at": serializers.iso(now),
        "cues": cues,
    }
    with db.cursor() as conn:
        conn.execute(
            "UPDATE projects SET qa=?, updated_at=? WHERE id=?",
            (db.dumps(qa), now, project_id)
        )
    return jsonify(_qa_payload(project_id))


@bp.post("/projects/<project_id>/qa/evaluate")
def evaluate_qa(project_id):
    data = _body()
    with db.cursor() as conn:
        project = _project(conn, project_id)
        segments = serializers.segments_for(conn, project_id)
    qa = _qa_record(project)
    requested = str(data.get("language") or "")
    if requested:
        if requested not in project["target_languages"]:
            raise ApiError("That language is not a target of this project.", 400)
        languages = [requested]
    else:
        languages = list(project["target_languages"])

    ran = []
    for lang in languages:
        try:
            if _evaluate_language(project, segments, qa, lang):
                ran.append(lang)
        except Exception as exc:
            raise ApiError(f"Evaluation failed for {config.LANGUAGES.get(lang, lang)}: {exc}", 400)
    if not ran:
        raise ApiError("Upload a reference SRT (and make sure the project has lines) before evaluating.", 400)

    with db.cursor() as conn:
        conn.execute(
            "UPDATE projects SET qa=?, updated_at=? WHERE id=?",
            (db.dumps(qa), serializers.now_ms(), project_id)
        )
    return jsonify(_qa_payload(project_id))


# ---------- Screening Room (share links, password, QR) ----------

_screening_keys = {}
_screening_lock = threading.Lock()
PBKDF2_ROUNDS = 200_000


def _hash_password(password, salt_hex=None):
    salt = bytes.fromhex(salt_hex) if salt_hex else secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ROUNDS)
    return digest.hex(), salt.hex()


def _screening_urls(token):
    local_base = request.host_url.rstrip("/")
    host_only = request.host.split(":")[0]
    lan = config.lan_ip()
    if lan and host_only in ("127.0.0.1", "localhost", "::1"):
        lan_base = f"http://{lan}:{config.PORT}"
    elif lan:
        lan_base = local_base
    else:
        lan_base = None
    path = f"/#/screening/{token}"
    return {
        "local": local_base + path,
        "lan": (lan_base + path) if lan_base else None,
    }


def _screening_dict(row):
    now = serializers.now_ms()
    urls = _screening_urls(row["token"])
    return {
        "id": row["id"],
        "token": row["token"],
        "project_id": row["project_id"],
        "url": f"/#/screening/{row['token']}",
        "local_url": urls["local"],
        "lan_url": urls["lan"],
        "password_protected": bool(row["password_hash"]),
        "created_at": serializers.iso(row["created_at"]),
        "expires_at": serializers.iso(row["expires_at"]) if row["expires_at"] else None,
        "revoked": bool(row["revoked"]),
        "expired": bool(row["expires_at"] and row["expires_at"] <= now),
        "views": int(row["views"] or 0),
    }


def _find_screening(conn, token):
    row = conn.execute("SELECT * FROM screenings WHERE token=?", (token,)).fetchone()
    if not row:
        raise ApiError("This screening link is not valid.", 404, "not_found")
    if row["revoked"]:
        raise ApiError("This screening has been closed by the owner.", 410, "revoked")
    if row["expires_at"] and row["expires_at"] <= serializers.now_ms():
        raise ApiError("This screening link has expired.", 410, "expired")
    return row


def _issue_screening_key(screening_id):
    key = secrets.token_urlsafe(24)
    now = serializers.now_ms()
    until = now + config.SCREENING_KEY_TTL_MS
    with _screening_lock:
        for stale in [k for k, v in _screening_keys.items() if v["until"] <= now]:
            _screening_keys.pop(stale, None)
        _screening_keys[key] = {"id": screening_id, "until": until}
    return key, until


def _key_valid(screening_id, key):
    if not key:
        return False
    now = serializers.now_ms()
    with _screening_lock:
        info = _screening_keys.get(key)
        return bool(info and info["id"] == screening_id and info["until"] > now)


@bp.get("/projects/<project_id>/screenings")
def list_screenings(project_id):
    with db.cursor() as conn:
        _project(conn, project_id)
        rows = conn.execute(
            "SELECT * FROM screenings WHERE project_id=? ORDER BY created_at DESC",
            (project_id,)
        ).fetchall()
    return jsonify({
        "screenings": [_screening_dict(row) for row in rows],
        "lan_ip": config.lan_ip(),
        "port": config.PORT,
    })


@bp.post("/projects/<project_id>/screenings")
def create_screening(project_id):
    data = _body()
    with db.cursor() as conn:
        project = _project(conn, project_id)
    export = project["export"]
    if export.get("status") != "ready" or not export.get("downloads"):
        raise ApiError(
            "Render the export first. Screening links play the finished movie files.",
            409, "not_exported"
        )
    password = data.get("password")
    password = password.strip() if isinstance(password, str) else ""
    if len(password) > 72:
        raise ApiError("Keep the password to 72 characters or fewer.", 400)
    hours = config.SCREENING_DEFAULT_EXPIRY_HOURS
    if "expires_hours" in data and data.get("expires_hours") is not None:
        hours = _whole(data.get("expires_hours"), hours)
    hours = max(0, min(24 * 365, hours))
    now = serializers.now_ms()
    expires_at = now + hours * 3600 * 1000 if hours > 0 else None
    password_hash = password_salt = None
    if password:
        password_hash, password_salt = _hash_password(password)
    screening_id = _random("scr_", 8)
    with db.cursor() as conn:
        token = secrets.token_urlsafe(9)
        while conn.execute("SELECT 1 FROM screenings WHERE token=?", (token,)).fetchone():
            token = secrets.token_urlsafe(9)
        conn.execute(
            """INSERT INTO screenings
               (id, project_id, token, password_hash, password_salt,
                created_at, expires_at, revoked, views)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0)""",
            (screening_id, project_id, token, password_hash, password_salt,
             now, expires_at)
        )
        row = conn.execute("SELECT * FROM screenings WHERE id=?", (screening_id,)).fetchone()
    return jsonify({"screening": _screening_dict(row)})


@bp.post("/screenings/<screening_id>/revoke")
def revoke_screening(screening_id):
    with db.cursor() as conn:
        row = conn.execute("SELECT * FROM screenings WHERE id=?", (screening_id,)).fetchone()
        if not row:
            raise ApiError("Screening link not found.", 404)
        conn.execute("UPDATE screenings SET revoked=1 WHERE id=?", (screening_id,))
        row = conn.execute("SELECT * FROM screenings WHERE id=?", (screening_id,)).fetchone()
    return jsonify({"screening": _screening_dict(row)})


@bp.get("/screening/<token>")
def public_screening(token):
    key = request.args.get("key") or ""
    with db.cursor() as conn:
        row = _find_screening(conn, token)
        protected = bool(row["password_hash"])
        locked = protected and not _key_valid(row["id"], key)
        if not locked:
            conn.execute("UPDATE screenings SET views=views+1 WHERE id=?", (row["id"],))
            row = conn.execute("SELECT * FROM screenings WHERE id=?", (row["id"],)).fetchone()
        project_row = conn.execute(
            "SELECT * FROM projects WHERE id=?", (row["project_id"],)
        ).fetchone()
    project = serializers.project_dict(project_row) if project_row else None
    export = project["export"] if project else {}
    files = []
    if project and not locked:
        for item in export.get("downloads") or []:
            if item.get("kind") not in ("movie", "subtitles"):
                continue
            files.append({
                "id": item["id"],
                "kind": item["kind"],
                "language": item.get("language"),
                "label": item["label"],
                "filename": item.get("filename"),
                "size_bytes": item.get("size_bytes"),
                "url": f"/screening/{token}/file/{item['id']}",
            })
    meta = _screening_dict(row) if row else {}
    return jsonify({
        "token": token,
        "locked": locked,
        "title": project["title"] if project else "Screening",
        "project_title": project["title"] if project else "",
        "source_language": project["source_language"] if project else None,
        "target_languages": project["target_languages"] if project else [],
        "duration_seconds": project["duration_seconds"] if project else 0,
        "created_at": meta.get("created_at"),
        "expires_at": meta.get("expires_at"),
        "password_protected": protected,
        "views": int(row["views"] or 0) if row else 0,
        "files": files,
        "export_ready": export.get("status") == "ready",
    })


@bp.post("/screening/<token>/unlock")
def unlock_screening(token):
    data = _body()
    password = str(data.get("password") or "").strip()
    with db.cursor() as conn:
        row = _find_screening(conn, token)
    if row["password_hash"]:
        digest, _ = _hash_password(password, row["password_salt"])
        if not hmac.compare_digest(digest, row["password_hash"]):
            raise ApiError("That password is not right.", 403, "bad_password")
    key, until = _issue_screening_key(row["id"])
    return jsonify({"key": key, "expires_at": serializers.iso(until)})


@bp.get("/screening/<token>/file/<download_id>")
def screening_file(token, download_id):
    key = request.args.get("key") or ""
    with db.cursor() as conn:
        row = _find_screening(conn, token)
        if row["password_hash"] and not _key_valid(row["id"], key):
            raise ApiError("Enter the screening password first.", 403, "password_required")
        project_row = conn.execute(
            "SELECT * FROM projects WHERE id=?", (row["project_id"],)
        ).fetchone()
    if not project_row:
        raise ApiError("The project for this screening is gone.", 404)
    project = serializers.project_dict(project_row)
    export = project["export"]
    if export.get("status") != "ready":
        raise ApiError("The movie is not ready yet.", 409, "not_ready")
    download = next(
        (item for item in export.get("downloads") or [] if item.get("id") == download_id),
        None
    )
    if not download:
        raise ApiError("That file is not part of this screening.", 404)
    url = str(download.get("url") or "")
    if not url.startswith("/files/"):
        raise ApiError("That file cannot be shared.", 404)
    relative = unquote(url[len("/files/"):])
    storage = config.STORAGE_DIR.resolve()
    full_path = (storage / relative).resolve()
    if storage not in full_path.parents or not full_path.is_file():
        raise ApiError("The movie file is missing on the server.", 404)
    return send_file(full_path, conditional=True, download_name=download.get("filename"))


@bp.get("/screening/<token>/qr.svg")
def screening_qr(token):
    target = request.args.get("target") or "lan"
    with db.cursor() as conn:
        row = _find_screening(conn, token)
    try:
        import segno
    except Exception:
        raise ApiError("QR codes need the segno package. Run pip install -r backend/requirements.txt.", 503)
    urls = _screening_urls(row["token"])
    link = urls["lan"] if target != "local" and urls.get("lan") else urls["local"]
    qr = segno.make(link, error="m")
    buffer = io.BytesIO()
    qr.save(buffer, kind="svg", scale=6, border=2, dark="#0f1116", light="#ffffff")
    response = Response(buffer.getvalue(), mimetype="image/svg+xml")
    response.headers["Cache-Control"] = "no-store"
    return response


# ---------- Live Dubbing (WebSocket) ----------

def _ws_send(ws, payload):
    ws.send(json.dumps(payload, ensure_ascii=False))


def _live_chunk(ws, session, msg, work):
    raw_audio = msg.get("audio")
    if not isinstance(raw_audio, str) or not raw_audio:
        _ws_send(ws, {"type": "error", "message": "The audio chunk was empty."})
        return
    try:
        data = base64.b64decode(raw_audio, validate=False)
    except Exception:
        _ws_send(ws, {"type": "error", "message": "The audio chunk was not valid base64."})
        return
    if not data or len(data) > 16 * 1024 * 1024:
        _ws_send(ws, {"type": "error", "message": "The audio chunk was too large or empty."})
        return
    session["seq"] += 1
    seq = session["seq"]
    started = time.time()
    mime = str(msg.get("mime") or "audio/webm").lower()
    if "mp4" in mime:
        suffix = ".mp4"
    elif "ogg" in mime:
        suffix = ".ogg"
    elif "wav" in mime:
        suffix = ".wav"
    else:
        suffix = ".webm"
    raw_path = work / f"chunk-{seq}{suffix}"
    wav_path = work / f"chunk-{seq}.wav"
    raw_path.write_bytes(data)
    try:
        try:
            ai._extract_wav(raw_path, wav_path)
        except Exception as exc:
            _ws_send(ws, {"type": "error", "id": seq, "message": f"Could not read the recorded audio: {exc}"})
            return
        source = session["source"]
        target = session["target"]
        try:
            result = ai.transcribe_file(
                wav_path,
                language=None if source in ("", "auto") else source,
                vad_filter=True,
            )
        except Exception as exc:
            _ws_send(ws, {"type": "error", "id": seq, "message": f"Speech recognition failed: {exc}"})
            return
    finally:
        raw_path.unlink(missing_ok=True)
        wav_path.unlink(missing_ok=True)

    pieces = [str(seg.get("text") or "").strip() for seg in result.get("segments") or []]
    source_text = " ".join(piece for piece in pieces if piece).strip()
    if not source_text:
        _ws_send(ws, {"type": "silence", "id": seq, "took_ms": int((time.time() - started) * 1000)})
        return
    detected = result.get("language") or (source if source not in ("", "auto") else "en")
    provider = "same language"
    warning = None
    if detected == target:
        translated = source_text
    else:
        try:
            translated, provider, _hits = ai.translate_text(source_text, detected, target)
        except Exception:
            translated = source_text
            provider = "none"
            warning = "Translation is unavailable right now; showing the original words."
    event = {
        "type": "subtitle",
        "id": seq,
        "source_lang": detected,
        "target_lang": target,
        "source_text": source_text,
        "text": translated,
        "provider": provider,
        "engine": f"faster-whisper:{config.AI_WHISPER_MODEL}",
        "took_ms": int((time.time() - started) * 1000),
        "at": serializers.iso(serializers.now_ms()),
    }
    if warning:
        event["warning"] = warning
    _ws_send(ws, event)

    if session.get("voice") and ai.tts_installed():
        try:
            mp3 = ai.tts_audio_bytes(translated, target, voice_index=session.get("speaker", 0))
            _ws_send(ws, {
                "type": "audio",
                "id": seq,
                "mime": "audio/mpeg",
                "audio": base64.b64encode(mp3).decode("ascii"),
            })
        except Exception:
            _ws_send(ws, {"type": "audio_error", "id": seq, "message": "The neural voice is unavailable right now."})


def _live_session(ws):
    session = {"source": "auto", "target": "en", "voice": False, "speaker": 0, "seq": 0}
    work = Path(tempfile.mkdtemp(prefix="vox-live-"))
    try:
        while True:
            raw = ws.receive()
            if raw is None:
                break
            try:
                msg = json.loads(raw)
            except (TypeError, ValueError):
                continue
            if not isinstance(msg, dict):
                continue
            kind = msg.get("type")
            if kind == "start":
                source = str(msg.get("source") or "auto")
                if source != "auto" and source not in config.LANGUAGES:
                    source = "auto"
                target = str(msg.get("target") or "en")
                if target not in config.LANGUAGES:
                    target = "en"
                session.update({
                    "source": source,
                    "target": target,
                    "voice": bool(msg.get("voice")),
                    "speaker": max(0, min(3, _whole(msg.get("speaker"), 0))),
                    "seq": 0,
                })
                if not config.AI_ENABLED:
                    _ws_send(ws, {
                        "type": "error", "code": "ai_unavailable",
                        "message": "The AI layer is switched off (VOXNOVA_AI=0).",
                    })
                    continue
                if not ai.whisper_installed():
                    _ws_send(ws, {
                        "type": "error", "code": "ai_unavailable",
                        "message": "Live dubbing needs faster-whisper. Run: pip install -r backend/requirements.txt",
                    })
                    continue
                _ws_send(ws, {
                    "type": "status",
                    "state": "ready",
                    "source": source,
                    "target": target,
                    "voice": session["voice"] and ai.tts_installed(),
                    "asr": f"faster-whisper:{config.AI_WHISPER_MODEL}",
                    "tts": "edge-tts" if ai.tts_installed() else None,
                    "translate": "Google translate (fallback MyMemory)",
                })
            elif kind == "chunk":
                try:
                    _live_chunk(ws, session, msg, work)
                except Exception as exc:
                    traceback.print_exc()
                    try:
                        _ws_send(ws, {"type": "error", "message": f"Live dubbing failed on this chunk: {exc}"})
                    except Exception:
                        break
            elif kind == "stop":
                try:
                    _ws_send(ws, {"type": "stopped"})
                except Exception:
                    pass
                break
            elif kind == "ping":
                _ws_send(ws, {"type": "pong"})
    except Exception:
        # The browser closed the tab or the socket.
        pass
    finally:
        shutil.rmtree(work, ignore_errors=True)


if sock is not None:
    @sock.route("/ws/live")
    def ws_live(websocket):
        _live_session(websocket)
