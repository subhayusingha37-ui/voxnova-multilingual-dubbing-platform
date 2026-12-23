# backend/api.py
# Every route the website calls. The paths and JSON shapes match
# js/api/real.js and js/mock/mock-api.js, so the screens do not need to know
# whether they are talking to the demo or to this server.

import math
import secrets
import shutil
import threading
from pathlib import Path

from flask import Blueprint, jsonify, request, send_from_directory

import config
import content
import db
import media
import pipeline
import serializers
from errors import ApiError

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
        "options": None, "downloads": [], "error": None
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
            "export": serializers.export_view(project)
        })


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
    with db.cursor() as conn:
        seg = _segment(conn, segment_id)
        project = _project(conn, seg["project_id"])
        lang = _language(project, request.args.get("lang"))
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
    with db.cursor() as conn:
        seg = _segment(conn, segment_id)
        project = _project(conn, seg["project_id"])
        now = serializers.now_ms()

        if scope == "line":
            line_id = str(data.get("line_id") or "")
            if not line_id:
                raise ApiError("A line is required.", 400)
            state = seg["line_state"]
            state[line_id] = {
                "kind": "lipsync" if data.get("stage") == "lipsync" else "voice",
                "until": now + 2000
            }
            conn.execute(
                "UPDATE segments SET line_state=? WHERE id=?",
                (db.dumps(state), segment_id)
            )
            return jsonify({
                "job_id": _random("job_", 6),
                "status": "processing",
                "stage": data.get("stage") or "speech"
            })

        if seg["status"] == "approved":
            raise ApiError("Reopen this segment before re-processing it.", 409)
        if serializers.locked_by(conn, seg):
            raise ApiError("Approve the earlier segments first.", 409, "locked")

        from_stage = "clone" if scope == "speaker" else data.get("from_stage")
        if from_stage not in config.RANGES:
            from_stage = "transcribe"

        conn.execute(
            """UPDATE segments SET status='processing', error=NULL, started_at=?
               WHERE id=?""",
            (now - config.RANGES[from_stage]["start"] * config.PIPELINE_MS,
             segment_id)
        )
        conn.execute(
            "UPDATE projects SET updated_at=? WHERE id=?",
            (now, seg["project_id"])
        )
        return jsonify({
            "job_id": _random("job_", 6),
            "status": "processing",
            "stage": from_stage
        })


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
        export = {
            "status": "rendering",
            "progress": 0,
            "started_at": now,
            "estimate_ms": pipeline.estimate_export_ms(project, options),
            "options": options,
            "downloads": [],
            "error": None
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
