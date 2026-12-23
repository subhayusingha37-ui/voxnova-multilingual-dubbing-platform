# backend/db.py
# Small helpers around SQLite. One connection per request, so the threaded
# Flask server and the background pipeline never share a connection.

import json
import sqlite3
from contextlib import contextmanager

import config


def connect():
    """Open the database. Rows behave like dicts."""
    conn = sqlite3.connect(config.DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")   # readers and the pipeline can work together
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


@contextmanager
def cursor():
    """with db.cursor() as c: ... commits on success, closes always."""
    conn = connect()
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def init_db():
    """Create the storage folder and the tables on first run."""
    config.STORAGE_DIR.mkdir(parents=True, exist_ok=True)
    (config.STORAGE_DIR / "uploads").mkdir(parents=True, exist_ok=True)
    (config.STORAGE_DIR / "projects").mkdir(parents=True, exist_ok=True)
    (config.STORAGE_DIR / "exports").mkdir(parents=True, exist_ok=True)
    schema = (config.BASE_DIR / "schema.sql").read_text(encoding="utf-8")
    with cursor() as c:
        c.executescript(schema)
        _add_missing_columns(c)


def _add_missing_columns(conn):
    """Add columns that were introduced after the first version of the database.

    This keeps an existing storage/voxnova.sqlite3 usable when the code is updated.
    """
    wanted = {
        "projects": {
            "source_name": "TEXT",
            "split_mode": "TEXT",
            "characters": "TEXT NOT NULL DEFAULT '[]'",
            "glossary": "TEXT NOT NULL DEFAULT '[]'",
            "qa": "TEXT NOT NULL DEFAULT '{}'",
        },
        "uploads": {
            "filename": "TEXT",
        },
        "segments": {
            "ai": "TEXT NOT NULL DEFAULT '{}'",
        },
    }
    for table, columns in wanted.items():
        present = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
        for name, kind in columns.items():
            if name not in present:
                conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} {kind}")


def loads(text, default):
    """Read a JSON column without crashing on old or empty values."""
    if text is None:
        return default
    try:
        return json.loads(text)
    except (TypeError, ValueError):
        return default


def dumps(value):
    """Write a JSON column. Unicode stays readable in the database."""
    return json.dumps(value, ensure_ascii=False)
