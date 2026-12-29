"""Fingerprints of the credentials registered in conventional PipoRouter stores. Runs on the host, read-only."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys
import time


def fingerprint(value):
    return hashlib.sha256(value.strip().encode()).hexdigest()


def store_paths(settings):
    """The declared stores, plus this user's default store when it exists."""
    declared = settings.get("conventionalStores")
    if not isinstance(declared, list) or not all(isinstance(item, str) and os.path.isabs(item) for item in declared):
        raise ValueError("conventionalStores must list absolute database paths.")
    default = Path.home() / ".9router/db/data.sqlite"
    return sorted({os.path.realpath(item) for item in [*declared, *([str(default)] if default.exists() else [])]})


def read_store(path):
    database = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        found = set()
        for (text,) in database.execute("SELECT data FROM providerConnections"):
            data = json.loads(text)
            found.update(fingerprint(data[name]) for name in ("apiKey", "accessToken")
                         if isinstance(data.get(name), str) and data[name].strip())
        return found
    finally:
        database.close()


def collect(settings):
    result = {"observedAt": int(time.time() * 1000), "complete": False, "stores": 0, "fingerprints": []}
    try:
        paths = store_paths(settings)
        if not paths:
            return {**result, "problem": "no conventional store is declared."}
        found = set()
        for path in paths:
            for attempt in (1, 2, 3):
                try:
                    found |= read_store(path)
                    break
                except sqlite3.OperationalError:  # busy or recovering after a writer stopped
                    if attempt == 3:
                        raise
                    time.sleep(0.5)
    except (OSError, ValueError, TypeError, AttributeError, sqlite3.Error) as error:
        reason = getattr(error, "sqlite_errorname", type(error).__name__)
        return {**result, "problem": f"a conventional store could not be read ({reason})."}
    identities = [hashlib.sha256(path.encode()).hexdigest() for path in paths]
    return {**result, "complete": True, "stores": len(paths), "storeDigests": identities, "fingerprints": sorted(found)}


def publish(settings_file, target):
    try:
        settings = json.loads(settings_file.read_text())
    except (OSError, ValueError):
        settings = {}
    collected = collect(settings)
    if not collected["complete"]:
        print("Conventional inventory unavailable: " + collected["problem"], file=sys.stderr, flush=True)
    temporary = target.with_suffix(".tmp")
    temporary.write_text(json.dumps(collected))
    os.chmod(temporary, 0o600)
    os.replace(temporary, target)
