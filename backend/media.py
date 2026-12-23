# backend/media.py
# Everything that touches a real film file: reading its details, cutting it
# into segments, measuring the waveform, merging segments again, extracting
# audio and writing subtitles. ffmpeg and ffprobe do the heavy work.
#
# The split is keyframe-aware. When a film is H.264/AAC it is copied, not
# re-encoded, so uploading a two-hour film stays quick. Other codecs are
# converted to H.264/AAC once, because browsers cannot play every format.

import array
import bisect
import json
import math
import re
import subprocess
import sys
from pathlib import Path

import config


class MediaError(Exception):
    """A readable problem from ffmpeg, shown to the user."""


def _run(args, cwd=None, timeout=None):
    """Run a command and return stdout. Raises MediaError with the last line."""
    try:
        proc = subprocess.run(
            [str(a) for a in args],
            cwd=str(cwd) if cwd else None,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
        )
    except FileNotFoundError:
        raise MediaError(
            f"{args[0]} was not found. Install ffmpeg and make sure it is on PATH."
        )
    except subprocess.TimeoutExpired:
        raise MediaError("ffmpeg took too long and was stopped.")

    if proc.returncode != 0:
        text = proc.stderr.decode("utf-8", "replace").strip()
        line = text.splitlines()[-1] if text else "ffmpeg failed."
        raise MediaError(line)
    return proc.stdout


def probe(path):
    """Read length, codecs and picture size from a film."""
    raw = _run([
        config.FFPROBE, "-v", "error", "-print_format", "json",
        "-show_format", "-show_streams", path
    ])
    try:
        data = json.loads(raw.decode("utf-8", "replace"))
    except ValueError:
        raise MediaError("That file could not be read as a video.")

    streams = data.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"
                  and not (s.get("disposition") or {}).get("attached_pic")), None)
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)

    duration = 0.0
    for value in (
        (data.get("format") or {}).get("duration"),
        (video or {}).get("duration"),
        (audio or {}).get("duration"),
    ):
        try:
            duration = max(duration, float(value))
        except (TypeError, ValueError):
            pass

    return {
        "duration": duration,
        "has_video": video is not None,
        "has_audio": audio is not None,
        "video_codec": (video or {}).get("codec_name"),
        "audio_codec": (audio or {}).get("codec_name"),
        "width": int((video or {}).get("width") or 0),
        "height": int((video or {}).get("height") or 0),
        "format": (data.get("format") or {}).get("format_name"),
    }


def keyframes(path):
    """Timestamps of the video keyframes, in seconds, sorted."""
    raw = _run([
        config.FFPROBE, "-v", "error", "-select_streams", "v:0",
        "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", path
    ])
    times = set()
    for line in raw.decode("utf-8", "replace").splitlines():
        parts = line.strip().split(",")
        if len(parts) < 2 or "K" not in parts[1]:
            continue
        try:
            value = float(parts[0])
        except ValueError:
            continue
        if value >= 0:
            times.add(round(value, 3))
    keys = sorted(times)
    if not keys or keys[0] > 0.05:
        keys.insert(0, 0.0)
    return keys


def exact_boundaries(duration, minutes):
    """Segment starts and ends at exact minute marks."""
    length = max(30, int(minutes) * 60)
    out = [0.0]
    t = length
    while t < duration - 1:
        out.append(float(t))
        t += length
    out.append(float(duration))
    return out


def snapped_boundaries(duration, minutes, keys):
    """Segment boundaries moved back to the nearest keyframe.

    Returns (boundaries, can_copy). If a boundary has no usable keyframe,
    can_copy is False and the caller re-encodes with exact minute marks.
    """
    length = max(30, int(minutes) * 60)
    desired = []
    t = length
    while t < duration - 1:
        desired.append(float(t))
        t += length

    if not desired:
        return [0.0, float(duration)], True

    keys = [k for k in keys if 0 <= k <= duration]
    out = [0.0]
    for target in desired:
        previous = out[-1]
        index = bisect.bisect_right(keys, target) - 1
        candidate = None
        while index >= 0:
            value = keys[index]
            if value > previous + 1.0:
                candidate = value
                break
            index -= 1
        if candidate is None:
            return exact_boundaries(duration, minutes), False
        out.append(candidate)

    out.append(float(duration))
    # A tiny last piece is not useful; let the previous segment absorb it.
    if len(out) > 2 and out[-1] - out[-2] < 1.0:
        out.pop(-2)
    return out, True


def cut_segments(source, out_dir, boundaries, mode, has_video=True, has_audio=True):
    """Cut one film into files. mode: copy, copy_video or encode."""
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    for old in out_dir.glob("seg_*.mp4"):
        old.unlink(missing_ok=True)

    files = []
    for i in range(len(boundaries) - 1):
        start = boundaries[i]
        end = boundaries[i + 1]
        if end - start < 0.2:
            continue
        target = out_dir / f"seg_{i + 1:03d}.mp4"
        args = [
            config.FFMPEG, "-y", "-v", "error",
            "-ss", f"{start:.3f}", "-i", source,
            "-t", f"{end - start:.3f}",
        ]
        if has_video:
            args += ["-map", "0:v:0"]
        if has_audio:
            args += ["-map", "0:a:0"]

        if mode == "copy":
            args += ["-c", "copy", "-avoid_negative_ts", "make_zero"]
        elif mode == "copy_video":
            args += ["-c:v", "copy"]
            if has_audio:
                args += ["-c:a", "aac", "-b:a", "192k"]
        else:
            if has_video:
                args += ["-c:v", "libx264", "-preset", "veryfast",
                         "-crf", "21", "-pix_fmt", "yuv420p"]
            if has_audio:
                args += ["-c:a", "aac", "-b:a", "192k"]
            if not has_video:
                args += ["-vn"]

        args += ["-movflags", "+faststart", str(target)]
        _run(args)
        files.append(target)
    return files


def waveform(path, duration):
    """One peak per half second, measured from the real audio."""
    raw = _run([
        config.FFMPEG, "-v", "error", "-i", path, "-vn",
        "-ac", "1", "-ar", "8000", "-f", "s16le", "-"
    ])
    if not raw:
        return []

    samples = array.array("h")
    samples.frombytes(raw)
    if sys.byteorder == "big":
        samples.byteswap()

    per_bin = 4000                       # 8000 samples per second, half a second
    bins = max(1, math.ceil(duration / 0.5))
    peaks = []
    for i in range(bins):
        chunk = samples[i * per_bin:(i + 1) * per_bin]
        if chunk:
            peak = max(max(chunk), -min(chunk)) / 32768.0
        else:
            peak = 0.0
        peaks.append(round(min(1.0, peak), 3))
    return peaks


def srt_time(seconds):
    seconds = max(0.0, float(seconds))
    hours = int(seconds // 3600)
    minutes = int((seconds % 3600) // 60)
    whole = int(seconds % 60)
    millis = int(round((seconds - int(seconds)) * 1000))
    if millis >= 1000:
        whole += 1
        millis = 0
    return f"{hours:02d}:{minutes:02d}:{whole:02d},{millis:03d}"


def write_srt(lines, path):
    """Write a sidecar subtitle file. Returns the number of cues."""
    blocks = []
    for number, line in enumerate(sorted(lines, key=lambda item: item["start"]), 1):
        text = (line.get("translated_text") or "").strip()
        if not text:
            continue
        blocks.append(
            f"{number}\n{srt_time(line['start'])} --> {srt_time(line['end'])}\n{text}\n"
        )
    Path(path).write_text("\n".join(blocks), encoding="utf-8-sig")
    return len(blocks)


def concat_file(segment_files, path):
    """Write the list that tells ffmpeg how to join the segments."""
    rows = []
    for item in segment_files:
        absolute = Path(item).resolve().as_posix().replace("'", "'\\''")
        rows.append(f"file '{absolute}'")
    Path(path).write_text("\n".join(rows) + "\n", encoding="utf-8")


def _container_args(path):
    suffix = Path(path).suffix.lower()
    if suffix in (".mp4", ".mov", ".m4v"):
        return ["-movflags", "+faststart"]
    return []


def concat_copy(segment_files, out_path, list_path):
    """Join finished segments without touching the picture. Very fast."""
    concat_file(segment_files, list_path)
    args = [
        config.FFMPEG, "-y", "-v", "error",
        "-f", "concat", "-safe", "0", "-i", list_path,
        "-c", "copy",
    ]
    args += _container_args(out_path)
    args.append(str(out_path))
    _run(args)


def encode_movie(segment_files, out_path, list_path, resolution="Source",
                 subtitle_path=None, has_audio=True):
    """Join segments and re-encode. Used for scaling, burned subtitles, or
    when the source codecs are not compatible with the chosen container."""
    concat_file(segment_files, list_path)
    args = [
        config.FFMPEG, "-y", "-v", "error",
        "-f", "concat", "-safe", "0", "-i", list_path,
    ]

    filters = []
    height = resolution_height(resolution)
    if height:
        filters.append(f"scale=-2:{height}")
    if subtitle_path:
        filters.append(
            f"subtitles={Path(subtitle_path).name}:"
            "force_style='FontName=Nirmala UI,FontSize=20,Outline=1,Shadow=0'"
        )
    if filters:
        args += ["-vf", ",".join(filters)]

    args += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21",
             "-pix_fmt", "yuv420p"]
    if has_audio:
        args += ["-c:a", "aac", "-b:a", "256k"]
    else:
        args += ["-an"]
    args += _container_args(out_path)
    args.append(str(out_path))
    _run(args, cwd=Path(subtitle_path).parent if subtitle_path else None)


def mux_segment_audio(video_path, audio_source, out_path, has_video=True):
    """Replace a segment's audio with another file (for example its AI dub),
    copying the picture and the new audio without re-encoding."""
    args = [
        config.FFMPEG, "-y", "-v", "error",
        "-i", str(video_path), "-i", str(audio_source),
    ]
    if has_video:
        args += ["-map", "0:v:0", "-c:v", "copy"]
    else:
        args += ["-vn"]
    args += ["-map", "1:a:0", "-c:a", "copy", "-movflags", "+faststart", str(out_path)]
    _run(args, timeout=180)


def extract_audio(movie, out_path, audio_format="aac", has_audio=True, duration=0):
    """Save the film's audio as M4A (AAC) or WAV. Silent if the film has none."""
    if has_audio:
        args = [config.FFMPEG, "-y", "-v", "error", "-i", movie, "-vn"]
    else:
        args = [
            config.FFMPEG, "-y", "-v", "error",
            "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo",
            "-t", f"{max(0.1, duration):.3f}",
        ]
    if audio_format == "wav":
        args += ["-c:a", "pcm_s24le", "-ar", "48000"]
    else:
        args += ["-c:a", "aac", "-b:a", "256k", "-ar", "48000"]
    args += _container_args(out_path)
    args.append(str(out_path))
    _run(args)


def resolution_height(resolution):
    """'1080p' -> 1080, 'Source' -> None."""
    if not resolution or str(resolution).lower() == "source":
        return None
    match = re.match(r"^(\d{3,4})p$", str(resolution))
    if not match:
        return None
    return max(240, min(2160, int(match.group(1))))


def safe_slug(text):
    slug = re.sub(r"[^a-z0-9]+", "-", str(text or "").lower()).strip("-")
    return (slug or "voxnova")[:60]


def file_size(path):
    try:
        return Path(path).stat().st_size
    except OSError:
        return 0
