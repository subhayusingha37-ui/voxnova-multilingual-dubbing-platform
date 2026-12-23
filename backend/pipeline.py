# backend/pipeline.py
# The background worker. It moves segments through the simulated AI steps,
# splits uploaded films into real segment files, and renders real exports.
#
# Stage 1 simulates the AI (transcribe, translate, clone, speech, lip-sync,
# mix) so the whole app can be used for free. The files it produces are real:
# real cuts, real waveforms, real merged movies with the original audio.

import shutil
import threading
import time
import traceback
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import quote

import config
import content
import db
import media
import serializers


_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="voxnova-media")
_jobs_lock = threading.Lock()
_running_splits = set()
_running_exports = set()
_tick_lock = threading.Lock()
_started = False


def start():
    """Recover unfinished work, then start the queue ticker."""
    global _started
    if _started:
        return
    _started = True
    recover()
    threading.Thread(target=_loop, name="voxnova-pipeline", daemon=True).start()


def _loop():
    while True:
        try:
            tick()
        except Exception:
            traceback.print_exc()
        time.sleep(config.TICK_SECONDS)


def tick():
    """Move the queue forward: finish processing, start waiting segments."""
    with _tick_lock:
        with db.cursor() as conn:
            now = serializers.now_ms()
            conn.execute(
                """UPDATE segments SET status='review', started_at=NULL
                   WHERE status='processing' AND started_at IS NOT NULL
                     AND ? - started_at >= ?""",
                (now, config.PIPELINE_MS)
            )
            running = conn.execute(
                "SELECT COUNT(*) FROM segments WHERE status='processing'"
            ).fetchone()[0]

            free = max(0, config.WORKERS - running)
            if free:
                rows = conn.execute(
                    """SELECT s.id FROM segments s
                       JOIN projects p ON p.id = s.project_id
                       WHERE p.ready=1 AND s.status='waiting'
                       ORDER BY p.created_at, s.idx LIMIT ?""",
                    (free,)
                ).fetchall()
                for row in rows:
                    conn.execute(
                        """UPDATE segments SET status='processing', started_at=?
                           WHERE id=? AND status='waiting'""",
                        (now, row["id"])
                    )


def recover():
    """After a restart: finish splitting films and re-run interrupted exports."""
    with db.cursor() as conn:
        rows = conn.execute("SELECT * FROM projects").fetchall()
        projects = [serializers.project_dict(row) for row in rows]
        for project in projects:
            if project["segmenting"]:
                source = None
                if project.get("video_path"):
                    source = config.STORAGE_DIR / project["video_path"]
                if source and source.exists():
                    enqueue_split(project["id"])
                else:
                    conn.execute(
                        """UPDATE projects SET segmenting=0, ready=0, error=?,
                           updated_at=? WHERE id=?""",
                        ("The server stopped before the film could be split. "
                         "Upload the film again.", serializers.now_ms(), project["id"])
                    )
            if project["export"].get("status") == "rendering":
                enqueue_export(project["id"])


# ---------- Splitting ----------

def enqueue_split(project_id):
    with _jobs_lock:
        if project_id in _running_splits:
            return
        _running_splits.add(project_id)
    _pool.submit(_split_wrapper, project_id)


def _split_wrapper(project_id):
    try:
        _split_job(project_id)
    except Exception:
        traceback.print_exc()
        try:
            with db.cursor() as conn:
                conn.execute(
                    """UPDATE projects SET segmenting=0, ready=0, error=?, updated_at=?
                       WHERE id=?""",
                    ("The film could not be split. Check that ffmpeg is installed. "
                     "The terminal has the full message.", serializers.now_ms(), project_id)
                )
        except Exception:
            traceback.print_exc()
    finally:
        with _jobs_lock:
            _running_splits.discard(project_id)


def _split_job(project_id):
    with db.cursor() as conn:
        row = conn.execute("SELECT * FROM projects WHERE id=?", (project_id,)).fetchone()
        if not row:
            return
        project = serializers.project_dict(row)

    if not project.get("video_path"):
        raise RuntimeError("The uploaded film is missing.")
    source = config.STORAGE_DIR / project["video_path"]
    if not source.exists():
        raise RuntimeError("The uploaded film file is missing.")

    info = media.probe(source)
    duration = info["duration"] or project.get("duration_seconds") or 0
    if duration < 2:
        raise RuntimeError("The film is too short to split into segments.")

    keys = media.keyframes(source) if info["has_video"] else [0.0]
    boundaries, can_copy = media.snapped_boundaries(
        duration, project["segment_minutes"], keys
    )

    video_ok = info["has_video"] and info["video_codec"] == "h264"
    audio_ok = (not info["has_audio"]) or info["audio_codec"] == "aac"
    if can_copy and video_ok and audio_ok:
        mode = "copy"
    elif can_copy and video_ok:
        mode = "copy_video"
    else:
        mode = "encode"
        boundaries = media.exact_boundaries(duration, project["segment_minutes"])

    files = media.cut_segments(
        source, source.parent / "segments", boundaries, mode,
        has_video=info["has_video"], has_audio=info["has_audio"]
    )
    if not files:
        raise RuntimeError("No segments were produced from the film.")

    suffix = project_id[4:] if project_id.startswith("prj_") else project_id
    now = serializers.now_ms()
    with db.cursor() as conn:
        for i, file in enumerate(files):
            start = boundaries[i]
            end = boundaries[i + 1] if i + 1 < len(boundaries) else duration
            seg_id = f"seg_{suffix}_{i + 1:03d}"
            tracks = content.make_tracks(seg_id, start, end)
            peaks = media.waveform(file, end - start)
            if not peaks:
                lines = content.make_lines(
                    seg_id, start, end, project["speaker_count"],
                    (project["target_languages"] or ["en"])[0]
                )
                peaks = content.make_wave(seg_id, start, end, lines, tracks)
            relative = file.relative_to(config.STORAGE_DIR).as_posix()
            conn.execute(
                """INSERT INTO segments
                   (id, project_id, idx, start, end, status, started_at, error,
                    revision, approved_at, base_lines, tracks, waveform, file,
                    drafts, line_state)
                   VALUES (?, ?, ?, ?, ?, 'waiting', NULL, NULL, 1, NULL,
                           '[]', ?, ?, ?, '{}', '{}')
                   ON CONFLICT(id) DO UPDATE SET
                     idx=excluded.idx, start=excluded.start, end=excluded.end,
                     status='waiting', started_at=NULL, error=NULL,
                     tracks=excluded.tracks, waveform=excluded.waveform,
                     file=excluded.file""",
                (seg_id, project_id, i + 1, start, end,
                 db.dumps(tracks), db.dumps(peaks), relative)
            )
        conn.execute(
            "DELETE FROM segments WHERE project_id=? AND idx>?",
            (project_id, len(files))
        )
        conn.execute(
            """UPDATE projects SET ready=1, segmenting=0, duration_seconds=?,
               split_mode=?, error=NULL, updated_at=? WHERE id=?""",
            (duration, mode, now, project_id)
        )
    print(f"  split {project['title']}: {len(files)} segments ({mode})")


# ---------- Export ----------

def enqueue_export(project_id):
    with _jobs_lock:
        if project_id in _running_exports:
            return
        _running_exports.add(project_id)
    _pool.submit(_export_wrapper, project_id)


def _export_wrapper(project_id):
    try:
        _export_job(project_id)
    except Exception as exc:
        traceback.print_exc()
        try:
            with db.cursor() as conn:
                row = conn.execute(
                    "SELECT * FROM projects WHERE id=?", (project_id,)
                ).fetchone()
                if row:
                    project = serializers.project_dict(row)
                    export = project["export"]
                    export["status"] = "error"
                    export["progress"] = 0
                    export["downloads"] = []
                    export["error"] = str(exc)[:500]
                    conn.execute(
                        "UPDATE projects SET export=?, updated_at=? WHERE id=?",
                        (db.dumps(export), serializers.now_ms(), project_id)
                    )
        except Exception:
            traceback.print_exc()
    finally:
        with _jobs_lock:
            _running_exports.discard(project_id)


def _export_job(project_id):
    with db.cursor() as conn:
        row = conn.execute("SELECT * FROM projects WHERE id=?", (project_id,)).fetchone()
        if not row:
            return
        project = serializers.project_dict(row)
        segments = serializers.segments_for(conn, project_id)

    export = project["export"]
    options = export.get("options") or {}
    languages = options.get("languages") or project["target_languages"]
    fmt = options.get("format") or "mp4"
    resolution = options.get("resolution") or "1080p"
    subtitles = options.get("subtitles") or "off"
    audio_format = options.get("audio_format") or "aac"
    include_stems = bool(options.get("include_stems"))
    duration = float(project.get("duration_seconds") or 0)

    files = []
    for segment in segments:
        if not segment.get("file"):
            raise RuntimeError(f"Segment {segment['idx']} has no video file.")
        path = config.STORAGE_DIR / segment["file"]
        if not path.exists():
            raise RuntimeError(f"Segment {segment['idx']} video is missing.")
        files.append(path)

    export_dir = config.STORAGE_DIR / "exports" / project_id
    shutil.rmtree(export_dir, ignore_errors=True)
    export_dir.mkdir(parents=True, exist_ok=True)

    info = media.probe(files[0])
    has_audio = info["has_audio"]
    source_height = info["height"]
    target_height = media.resolution_height(resolution)
    same_height = not target_height or abs(target_height - source_height) <= 1
    can_copy = (
        project.get("split_mode") in ("copy", "copy_video")
        and same_height
        and subtitles != "burned"
    )

    slug = media.safe_slug(project["title"])
    res_label = "source" if str(resolution).lower() == "source" else str(resolution).lower()
    downloads = []
    first_movie = None

    for lang in languages:
        lines = []
        for segment in segments:
            lines.extend(serializers.lines_for(
                segment, lang, project["speaker_count"]
            ))
        srt_path = export_dir / f"{slug}_{lang}.srt"
        cues = media.write_srt(lines, srt_path) if subtitles in ("srt", "burned") else 0

        movie_name = f"{slug}_{lang}_{res_label}.{fmt}"
        movie_path = export_dir / movie_name
        list_path = export_dir / f".concat_{lang}.txt"
        if can_copy:
            try:
                media.concat_copy(files, movie_path, list_path)
            except media.MediaError:
                # A rare file can still refuse a stream copy. Re-encode this one.
                media.encode_movie(
                    files, movie_path, list_path, resolution,
                    subtitle_path=srt_path if subtitles == "burned" else None,
                    has_audio=has_audio
                )
        else:
            media.encode_movie(
                files, movie_path, list_path, resolution,
                subtitle_path=srt_path if subtitles == "burned" else None,
                has_audio=has_audio
            )
        list_path.unlink(missing_ok=True)
        first_movie = first_movie or movie_path

        downloads.append(_download(
            f"movie-{lang}", "movie", lang,
            f"Movie · {config.LANGUAGES.get(lang, lang)} · {resolution} "
            f"{fmt.upper()} · original audio",
            movie_name, movie_path
        ))

        audio_name = f"{slug}_{lang}_audio.{'wav' if audio_format == 'wav' else 'm4a'}"
        audio_path = export_dir / audio_name
        media.extract_audio(movie_path, audio_path, audio_format, has_audio, duration)
        downloads.append(_download(
            f"audio-{lang}", "audio", lang,
            f"Audio · {config.LANGUAGES.get(lang, lang)} · "
            f"{'WAV 48 kHz 24-bit' if audio_format == 'wav' else 'AAC 256 kbps'} "
            "· original mix",
            audio_name, audio_path
        ))

        if cues:
            downloads.append(_download(
                f"subtitles-{lang}", "subtitles", lang,
                f"Subtitles · {config.LANGUAGES.get(lang, lang)} · SRT",
                srt_path.name, srt_path
            ))

    if include_stems and first_movie:
        stem_name = f"{slug}_original_mix.wav"
        stem_path = export_dir / stem_name
        media.extract_audio(first_movie, stem_path, "wav", has_audio, duration)
        downloads.append(_download(
            "stems-all", "stems", None,
            "Original mix stem · music + dialogue + effects (not separated)",
            stem_name, stem_path
        ))

    export["status"] = "ready"
    export["progress"] = 1
    export["downloads"] = downloads
    export["error"] = None
    with db.cursor() as conn:
        conn.execute(
            "UPDATE projects SET export=?, updated_at=? WHERE id=?",
            (db.dumps(export), serializers.now_ms(), project_id)
        )
    print(f"  export {project['title']}: {len(downloads)} files")


def _download(item_id, kind, lang, label, filename, path):
    relative = Path(path).relative_to(config.STORAGE_DIR).as_posix()
    return {
        "id": item_id,
        "kind": kind,
        "language": lang,
        "label": label,
        "filename": filename,
        "url": "/files/" + quote(relative, safe="/"),
        "size_bytes": media.file_size(path),
    }


def estimate_export_ms(project, options):
    """A rough duration for the progress bar, based on the chosen options."""
    duration = float(project.get("duration_seconds") or 0)
    copy = (
        project.get("split_mode") in ("copy", "copy_video")
        and options.get("subtitles") != "burned"
        and str(options.get("resolution", "Source")).lower() == "source"
    )
    if copy:
        estimate = config.EXPORT_MIN_ESTIMATE_MS + duration * config.EXPORT_COPY_MS_PER_SECOND
    else:
        estimate = config.EXPORT_MIN_ESTIMATE_MS + duration * config.EXPORT_ENCODE_MS_PER_SECOND
    return int(max(config.EXPORT_MIN_ESTIMATE_MS, min(estimate, 6 * 3600 * 1000)))
