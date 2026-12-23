# backend/smoke_test.py
# ------------------------------------------------------------
# Tests the whole API against a running server, with a real film.
#
#   1. Start the server in another window (fast pipeline recommended):
#        set VOXNOVA_PIPELINE_MS=4000
#        python app.py
#   2. Run this test:
#        python smoke_test.py "C:\path\to\film.mp4"
#
# It creates a project, uploads the film in pieces, edits and approves every
# segment, exports, downloads every file, reopens a segment and retries it.
# The test leaves its project in the server's storage.
# ------------------------------------------------------------

import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE = os.environ.get("VOXNOVA_URL", "http://127.0.0.1:8080")
CHUNK = 8 * 1024 * 1024
DEFAULT_FILM = Path(
    r"C:\Users\Subhayu Singha\AppData\Local\Temp\opencode\vox-test\test-film.mp4"
)


def call(method, path, payload=None, headers=None, raw=None):
    url = BASE + path
    data = None
    head = dict(headers or {})
    if raw is not None:
        data = raw
    elif payload is not None:
        data = json.dumps(payload).encode("utf-8")
        head["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=data, method=method, headers=head)
    try:
        with urllib.request.urlopen(request, timeout=600) as response:
            body = response.read()
            return response.status, (json.loads(body) if body else None)
    except urllib.error.HTTPError as error:
        body = error.read()
        try:
            parsed = json.loads(body)
        except ValueError:
            parsed = body.decode("utf-8", "replace")
        raise RuntimeError(f"{method} {path} -> {error.code}: {parsed}") from None


def wait_for(description, function, timeout=300, interval=1.0):
    started = time.time()
    last = None
    while time.time() - started < timeout:
        last = function()
        if last:
            return last
        time.sleep(interval)
    raise RuntimeError(f"Timed out waiting for {description}. Last: {last!r}")


def main():
    film = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_FILM
    if not film.exists():
        raise SystemExit(f"Film not found: {film}")

    print(f"Server: {BASE}")
    print(f"Film:   {film.name} ({film.stat().st_size / 1024 / 1024:.1f} MB)")

    _, project_data = call("POST", "/projects", {
        "title": "Backend smoke test",
        "source_language": "bn",
        "target_languages": ["en", "hi"],
        "segment_minutes": 2,
        "speaker_count": 3,
        "file": {
            "name": film.name,
            "size": film.stat().st_size,
            "type": "video/mp4",
            "duration_seconds": 130,
            "width": 640,
            "height": 360
        }
    })
    project_id = project_data["project"]["id"]
    upload_id = project_data["upload"]["upload_id"]
    total = project_data["upload"]["total_chunks"]
    print(f"Project {project_id}, {total} pieces")

    with film.open("rb") as handle:
        for index in range(total):
            piece = handle.read(CHUNK)
            call("POST", f"/projects/{project_id}/upload", headers={
                "Content-Type": "application/octet-stream",
                "X-Upload-Id": upload_id,
                "X-Chunk-Index": str(index),
                "X-Chunk-Total": str(total)
            }, raw=piece)
            print(f"  piece {index + 1}/{total} sent ({len(piece)} bytes)")

    def ready():
        _, live = call("GET", f"/projects/{project_id}/status")
        if live["status"] in ("uploading", "segmenting"):
            return None
        if not live["segments"]:
            return None
        if all(seg["status"] in ("review", "approved", "failed") for seg in live["segments"]):
            return live
        return None

    live = wait_for("segments to reach review", ready, timeout=300)
    print(f"Segments ready: {len(live['segments'])}")

    _, listing = call("GET", f"/projects/{project_id}/segments")
    assert listing["project"]["segments_total"] == len(listing["segments"])
    assert listing["segments"][0]["start"] == 0

    first_id = listing["segments"][0]["id"]
    _, detail = call("GET", f"/segments/{first_id}?lang=en")
    assert detail["video"] and detail["video"]["original_url"].startswith("/files/")
    assert detail["waveform"], "waveform is empty"
    assert detail["lines"], "no lines"
    assert detail["speakers"], "no speakers"
    assert detail["voices"], "no voices"
    print(f"  detail: {len(detail['lines'])} lines, {len(detail['waveform'])} waveform peaks")

    # Save an edit, then approve with warnings.
    lines = [{
        "id": line["id"],
        "speaker_id": line["speaker_id"],
        "start": line["start"],
        "end": line["end"],
        "translated_text": line["translated_text"],
        "emotion": line["emotion"],
        "emotion_intensity": line["emotion_intensity"]
    } for line in detail["lines"]]
    lines[0]["translated_text"] = "Edited in the smoke test."
    _, saved = call("PUT", f"/segments/{first_id}/transcript", {
        "language": "en",
        "lines": lines,
        "speakers": detail["speakers"],
        "mix": detail["mix"],
        "lipsync_strength": 80
    })
    assert saved["status"] == "editing", saved
    print(f"  saved revision {saved['revision']}")

    for segment in listing["segments"]:
        _, approved = call("POST", f"/segments/{segment['id']}/approve", {
            "language": "en", "accept_warnings": True
        })
        print(f"  approved {segment['index']} -> next {approved['next_segment_id']}")
    _, listing = call("GET", f"/projects/{project_id}/segments")
    assert listing["project"]["segments_approved"] == listing["project"]["segments_total"]

    # Export with scaling, sidecar subtitles and a stem.
    _, started = call("POST", f"/projects/{project_id}/export", {
        "languages": ["en", "hi"],
        "format": "mp4",
        "resolution": "480p",
        "subtitles": "srt",
        "audio_format": "wav",
        "include_stems": True
    })
    assert started["status"] == "rendering"

    def exported():
        _, live = call("GET", f"/projects/{project_id}/status")
        export = live["export"]
        if export["status"] == "error":
            raise RuntimeError(f"Export failed: {export['error']}")
        return export if export["status"] == "ready" else None

    export = wait_for("export to finish", exported, timeout=600, interval=2.0)
    print(f"  export ready: {len(export['downloads'])} files")
    assert len(export["downloads"]) >= 7, export["downloads"]

    for download in export["downloads"]:
        request = urllib.request.Request(BASE + download["url"], method="GET")
        with urllib.request.urlopen(request, timeout=120) as response:
            body = response.read()
        assert response.status == 200
        assert len(body) == download["size_bytes"], (
            download["filename"], len(body), download["size_bytes"]
        )
        print(f"  downloaded {download['filename']} ({len(body)} bytes)")

    # Reopen the first segment: later segments must lock again.
    call("POST", f"/segments/{first_id}/reopen")
    _, reopened = call("GET", f"/segments/{first_id}?lang=en")
    assert reopened["status"] == "editing"
    _, locked = call("GET", f"/segments/{listing['segments'][1]['id']}?lang=en")
    assert locked["locked_by"]["id"] == first_id, locked["locked_by"]

    # Retry the segment from lip-sync and wait for review again.
    call("POST", f"/segments/{first_id}/regenerate", {
        "scope": "segment", "from_stage": "lipsync"
    })

    def review_again():
        _, live = call("GET", f"/projects/{project_id}/status")
        row = next(item for item in live["segments"] if item["id"] == first_id)
        return row if row["status"] == "review" else None

    wait_for("segment to return to review", review_again, timeout=120)
    call("POST", f"/segments/{first_id}/approve", {
        "language": "en", "accept_warnings": True
    })

    # Single-line regeneration shows a temporary "generating" state.
    _, fresh = call("GET", f"/segments/{first_id}?lang=en")
    line_id = fresh["lines"][0]["id"]
    call("POST", f"/segments/{first_id}/regenerate", {
        "scope": "line", "line_id": line_id, "stage": "speech"
    })
    _, busy = call("GET", f"/segments/{first_id}?lang=en")
    assert busy["lines"][0]["voice_status"] == "generating", busy["lines"][0]
    time.sleep(2.5)
    _, calm = call("GET", f"/segments/{first_id}?lang=en")
    assert calm["lines"][0]["voice_status"] == "ready", calm["lines"][0]

    print("PASS: upload, split, edit, approve, export, download, reopen and retry.")


if __name__ == "__main__":
    main()
