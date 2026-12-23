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
# It creates a project, uploads the film in pieces, checks the AI providers,
# saves the cast sheet and glossary, edits and approves every segment, scores
# the QA dashboard against a reference SRT, exports, downloads every file,
# creates and closes a password-protected screening link, reopens a segment
# and retries it. The test leaves its project in the server's storage.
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


def expect_error(method, path, payload, status, code=None):
    """Send a request that must fail, and return the JSON error body."""
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            body = response.read()
            raise AssertionError(
                f"{method} {path} should have failed with {status}, got {response.status}: {body[:200]!r}"
            )
    except urllib.error.HTTPError as error:
        body = error.read()
        try:
            parsed = json.loads(body)
        except ValueError:
            parsed = {}
        assert error.code == status, f"{method} {path}: expected {status}, got {error.code}: {parsed}"
        if code:
            assert parsed.get("code") == code, f"{method} {path}: expected code {code}, got {parsed}"
        return parsed


def fetch(path):
    """GET a non-JSON response (file download, SVG). Returns (status, headers, bytes)."""
    with urllib.request.urlopen(BASE + path, timeout=120) as response:
        return response.status, dict(response.headers), response.read()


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
    assert "dubbed_url" in detail["video"], detail["video"]

    # AI provider status, cast sheet and glossary.
    _, providers = call("GET", "/ai/providers")
    for key in ("asr", "mt", "tts", "diarization", "comet"):
        assert key in providers["providers"], key
    assert "live" in providers and "tts_voices" in providers
    print(f"  providers: AI {'on' if providers['ai_enabled'] else 'off'}, "
          f"live {'ready' if providers['live']['available'] else 'simulated'}")

    _, cast = call("PUT", f"/projects/{project_id}/characters", {"characters": [
        {"id": "spk-1", "name": "Meera", "description": "The narrator", "notes": "Warm voice"},
        {"id": "spk-2", "name": "Arjun", "description": "The rival", "notes": ""}
    ]})
    assert cast["characters"][0]["name"] == "Meera", cast
    _, gloss = call("PUT", f"/projects/{project_id}/glossary", {"glossary": [
        {"source": "Kolkata", "target": "Kolkata (Calcutta)", "language": "", "note": "Keep the city name"},
        {"source": "Durga Puja", "target": "Durga Puja festival", "language": "en", "note": ""}
    ]})
    assert len(gloss["glossary"]) == 2 and gloss["glossary"][0]["source"] == "Kolkata", gloss
    _, cast_again = call("GET", f"/projects/{project_id}/characters")
    assert cast_again["characters"][1]["name"] == "Arjun", cast_again
    _, gloss_again = call("GET", f"/projects/{project_id}/glossary")
    assert gloss_again["glossary"][1]["target"] == "Durga Puja festival", gloss_again
    print("  cast sheet and glossary saved")

    # A screening link needs a finished export.
    expect_error("POST", f"/projects/{project_id}/screenings", {"expires_hours": 24}, 409, "not_exported")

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

    # QA dashboard: upload a reference SRT made from the lines, then score it.
    def srt_time(seconds):
        total_ms = max(0, int(round(seconds * 1000)))
        hours, rest = divmod(total_ms, 3_600_000)
        minutes, rest = divmod(rest, 60_000)
        secs, millis = divmod(rest, 1000)
        return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"

    srt = "\n".join(
        f"{index + 1}\n{srt_time(line['start'])} --> {srt_time(line['end'])}\n{line['translated_text']}\n"
        for index, line in enumerate(lines)
    )
    _, qa = call("GET", f"/projects/{project_id}/qa")
    assert qa["project"]["id"] == project_id and len(qa["languages"]) == 2, qa["project"]
    assert qa["ai"]["segments"] == len(listing["segments"]), qa["ai"]
    _, qa = call("POST", f"/projects/{project_id}/qa/reference", {
        "language": "en", "name": "en-reference.srt", "text": srt
    })
    en = next(item for item in qa["languages"] if item["code"] == "en")
    assert en["reference"] and en["reference"]["cues"] == len(lines), en["reference"]
    _, qa = call("POST", f"/projects/{project_id}/qa/evaluate", {"language": "en"})
    en = next(item for item in qa["languages"] if item["code"] == "en")
    evaluation = en["evaluation"]
    assert evaluation and evaluation["cues"] == len(lines), evaluation
    assert 0.0 <= evaluation["wer"], evaluation["wer"]
    assert 0.0 <= evaluation["bleu"] <= 100.0 and 0.0 <= evaluation["chrf"] <= 100.0, evaluation
    assert evaluation["timing"]["compared"] == min(len(lines), evaluation["lines"]), evaluation["timing"]
    assert evaluation["drift"] and evaluation["drift"]["lines"] == evaluation["lines"], evaluation["drift"]
    expect_error("POST", f"/projects/{project_id}/qa/evaluate", {"language": "hi"}, 400, None)
    print(f"  QA: WER {evaluation['wer']:.2%}, BLEU {evaluation['bleu']}, chrF {evaluation['chrf']}, "
          f"exact {evaluation['exact_lines']}/{evaluation['lines']}")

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

    # Export history and AI coverage on the export screen.
    _, live = call("GET", f"/projects/{project_id}/status")
    history = live["export"].get("history") or []
    assert history and history[0]["status"] == "ready", history[:1]
    assert history[0].get("languages") == ["en", "hi"], history[0]
    assert isinstance(history[0].get("audio"), dict) and set(history[0]["audio"]) == {"en", "hi"}, history[0]
    ai_live = live.get("ai") or {}
    assert ai_live.get("enabled") is True, ai_live
    coverage = ai_live.get("languages") or {}
    assert set(coverage) == {"en", "hi"} and all(
        info["segments"] == len(listing["segments"]) for info in coverage.values()
    ), coverage
    print(f"  export history: {len(history)} entry, audio {history[0].get('audio')}")

    # Screening Room: password lock, unlock key, gated public files, QR and close.
    _, created = call("POST", f"/projects/{project_id}/screenings", {
        "password": "curtain-call-42", "expires_hours": 24
    })
    screening = created["screening"]
    token, screening_id = screening["token"], screening["id"]
    assert screening["password_protected"] and not screening["revoked"], screening
    assert screening["local_url"].endswith(f"/#/screening/{token}"), screening["local_url"]
    assert screening["lan_url"] is None or screening["lan_url"].endswith(f"/#/screening/{token}"), screening

    _, locked = call("GET", f"/screening/{token}")
    assert locked["locked"] is True and locked["files"] == [], locked
    expect_error("POST", f"/screening/{token}/unlock", {"password": "wrong"}, 403, "bad_password")
    _, unlocked = call("POST", f"/screening/{token}/unlock", {"password": "curtain-call-42"})
    key = unlocked["key"]
    assert key and unlocked["expires_at"], unlocked

    _, viewer = call("GET", f"/screening/{token}?key={key}")
    assert viewer["locked"] is False and viewer["views"] >= 1, viewer
    assert viewer["title"] == "Backend smoke test", viewer["title"]
    kinds = {item["kind"] for item in viewer["files"]}
    assert kinds <= {"movie", "subtitles"} and "movie" in kinds, viewer["files"]
    assert all(not item["url"].startswith("/files/") for item in viewer["files"]), viewer["files"]

    movie = next(item for item in viewer["files"] if item["kind"] == "movie" and item["language"] == "en")
    expect_error("GET", f"/screening/{token}/file/{movie['id']}", None, 403, "password_required")
    status, _, public_bytes = fetch(movie["url"] + f"?key={key}")
    assert status == 200 and len(public_bytes) == movie["size_bytes"], (len(public_bytes), movie["size_bytes"])
    print(f"  screening unlocked: {len(viewer['files'])} public files, movie {len(public_bytes)} bytes")

    status, qr_headers, qr_body = fetch(f"/screening/{token}/qr.svg?target=local")
    assert status == 200 and "image/svg+xml" in qr_headers.get("Content-Type", ""), qr_headers
    assert b"<svg" in qr_body, qr_body[:80]

    _, listed = call("GET", f"/projects/{project_id}/screenings")
    assert any(item["id"] == screening_id for item in listed["screenings"]), listed
    assert "lan_ip" in listed and "port" in listed
    _, revoked = call("POST", f"/screenings/{screening_id}/revoke")
    assert revoked["screening"]["revoked"] is True, revoked
    expect_error("GET", f"/screening/{token}", None, 410, "revoked")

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

    print("PASS: upload, split, providers, cast/glossary, QA, edit, approve, export, "
          "download, screening, reopen and retry.")


if __name__ == "__main__":
    main()
