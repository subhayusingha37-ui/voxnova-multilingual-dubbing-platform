# backend/app.py
# ------------------------------------------------------------
# Start the Vox Nova server:
#
#   cd vox-nova/backend
#   python app.py
#
# Then open http://127.0.0.1:8080 in Chrome.
# This one process serves the website and the API, so there is no CORS.
# ------------------------------------------------------------

import subprocess
import sys
import traceback
from pathlib import Path

from flask import Flask, jsonify, request, send_from_directory

import config
import db
import pipeline
from api import bp, sock
from errors import ApiError


def create_app():
    app = Flask(__name__, static_folder=None)
    app.config["MAX_CONTENT_LENGTH"] = config.MAX_CHUNK_BYTES + 1024 * 1024
    app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0
    app.json.ensure_ascii = False
    app.json.sort_keys = False

    app.register_blueprint(bp)
    if sock is not None:
        sock.init_app(app)

    # ----- The website files -----
    @app.get("/")
    def home():
        return send_from_directory(config.ROOT_DIR, "index.html")

    @app.get("/css/<path:filename>")
    def css_file(filename):
        return send_from_directory(config.ROOT_DIR / "css", filename)

    @app.get("/js/<path:filename>")
    def js_file(filename):
        return send_from_directory(config.ROOT_DIR / "js", filename)

    @app.get("/favicon.ico")
    def favicon():
        return "", 204

    @app.after_request
    def no_stale_code(response):
        # During local development a cached app.js hides new changes.
        if request.path == "/" or request.path.startswith(("/js/", "/css/")):
            response.headers["Cache-Control"] = "no-store"
        return response

    # ----- Friendly JSON errors -----
    @app.errorhandler(ApiError)
    def api_error(error):
        return jsonify(error.to_dict()), error.status

    @app.errorhandler(404)
    def not_found(error):
        if request.path.startswith(("/projects", "/segments", "/files", "/health", "/ai", "/screening", "/screenings", "/ws")):
            return jsonify({"error": "Not found."}), 404
        return error

    @app.errorhandler(405)
    def bad_method(error):
        if request.path.startswith(("/projects", "/segments", "/files", "/health", "/ai", "/screening", "/screenings", "/ws")):
            return jsonify({"error": "That method is not allowed here."}), 405
        return error

    @app.errorhandler(413)
    def too_large(error):
        return jsonify({
            "error": "That upload piece was too large.",
            "code": "too_large"
        }), 413

    @app.errorhandler(Exception)
    def server_error(error):
        traceback.print_exc()
        return jsonify({
            "error": "The server hit an error. The terminal shows the details."
        }), 500

    db.init_db()
    pipeline.start()
    return app


def check_tools():
    for tool in (config.FFMPEG, config.FFPROBE):
        try:
            subprocess.run(
                [tool, "-version"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=True,
            )
        except (OSError, subprocess.CalledProcessError):
            print(f"  WARNING: {tool} was not found. Splitting and export will fail.")
            print("  Install ffmpeg and add it to PATH, then start the server again.")


app = create_app()


if __name__ == "__main__":
    print()
    print("  Vox Nova server")
    print(f"  Local website : http://127.0.0.1:{config.PORT}")
    lan = config.lan_ip()
    if config.HOST == "0.0.0.0" and lan:
        print(f"  Same Wi-Fi    : http://{lan}:{config.PORT}  (share links and QR codes)")
    print(f"  Storage       : {config.STORAGE_DIR}")
    print(f"  Pipeline      : {config.PIPELINE_MS / 1000:.0f}s per segment, "
          f"{config.WORKERS} at a time")
    print(f"  Real AI       : {'on (faster-whisper, Google translate, edge-tts)' if config.AI_ENABLED else 'off (simulated)'}")
    print("  Press Ctrl+C to stop.")
    print()
    check_tools()
    try:
        app.run(
            host=config.HOST,
            port=config.PORT,
            threaded=True,
            debug=False,
            use_reloader=False,
        )
    except OSError as error:
        print()
        print(f"  Could not start on port {config.PORT}: {error}")
        print("  Close the other server, or start with another port:")
        print(f'    set VOXNOVA_PORT=8090 && python app.py')
        sys.exit(1)
