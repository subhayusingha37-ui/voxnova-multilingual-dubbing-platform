@echo off
title Vox Nova server
cd /d "%~dp0backend"
echo.
echo  Installing what the server needs (only the first time takes a moment)...
python -m pip install -r requirements.txt
echo.
echo  Starting Vox Nova. Open http://127.0.0.1:8080 in Chrome.
echo  Keep this window open while you use the app. Press Ctrl+C to stop.
echo.
python app.py
echo.
echo  The server stopped.
pause
