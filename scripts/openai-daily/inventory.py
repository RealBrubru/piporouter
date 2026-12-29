"""Credential fingerprints and today's reported OpenAI usage from conventional PipoRouter stores. Host side, read-only."""
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import sqlite3
import subprocess
import sys
import threading
import time

DAY = 86400
INTERVAL = 20
USAGE_SCOPE = json.dumps(["1d", ["api_key_id", "model", "project_id", "service_tier"], {}], separators=(",", ":"))
USAGE_QUERY = """SELECT o.externalId, b.data, b.collectedAt FROM quotaBuckets b JOIN quotaOrganizations o ON o.id=b.organizationId
  JOIN quotaCollectionState c ON c.organizationId=b.organizationId AND c.source=b.source AND c.scope=b.scope
  WHERE o.provider='openai' AND b.source='usage' AND b.scope=? AND b.bucketStart=?
  AND json_extract(c.lastSuccess,'$.collectionId')=b.collectionId
  AND json_extract(c.lastAttempt,'$.outcome')='success'"""
# Runs inside a container that owns its store. Only hashes and token counts leave it.
CONTAINER_READER = """
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
const [file, scope, start, query] = process.argv.slice(2);
const db = new DatabaseSync(file, { readOnly: true });
const hash = value => createHash("sha256").update(value).digest("hex");
const fingerprints = db.prepare("SELECT data FROM providerConnections").all().flatMap(row => {
  const data = JSON.parse(row.data);
  return [data.apiKey, data.accessToken].filter(value => typeof value === "string" && value.trim()).map(value => hash(value.trim()));
});
let usage = [];
try { usage = db.prepare(query).all(scope, Number(start)).map(row => [hash(row.externalId), row.data, row.collectedAt]); } catch {}
console.log(JSON.stringify({ fingerprints, usage }));
"""


def fingerprint(value):
    return hashlib.sha256(value.strip().encode()).hexdigest()


def store_paths(settings):
    """The declared stores, plus this user's default store when it exists."""
    declared = settings.get("conventionalStores")
    if not isinstance(declared, list):
        raise ValueError("conventionalStores must be a list.")
    paths, containers = set(), set()
    for item in declared:
        if isinstance(item, str) and os.path.isabs(item):
            paths.add(os.path.realpath(item))
        elif (isinstance(item, dict) and set(item) == {"container", "path"} and all(isinstance(value, str) for value in item.values())
                and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}", item["container"]) and os.path.isabs(item["path"])):
            containers.add((item["container"], item["path"]))
        else:
            raise ValueError("conventionalStores accepts absolute paths or {container, path} entries.")
    default = Path.home() / ".9router/db/data.sqlite"
    if default.exists():
        paths.add(os.path.realpath(default))
    return [*sorted(paths), *sorted(containers)]


def read_container(name, path, start):
    """Read a store through its own container, without changing host permissions."""
    done = subprocess.run(["docker", "exec", "-i", name, "node", "--no-warnings", "--input-type=module", "-", path, USAGE_SCOPE,
                           str(start), USAGE_QUERY], input=CONTAINER_READER, capture_output=True, text=True, timeout=10)
    if done.returncode:
        raise OSError("container store")
    result = json.loads(done.stdout)
    if not all(re.fullmatch(r"[a-f0-9]{64}", value) for value in result["fingerprints"]):
        raise ValueError("container store")
    return set(result["fingerprints"]), result["usage"]


def read_usage(database, start):
    try:
        return [[hashlib.sha256(row[0].encode()).hexdigest(), row[1], row[2]]
                for row in database.execute(USAGE_QUERY, (USAGE_SCOPE, start))]
    except sqlite3.OperationalError:  # a store without the Quota Collector
        return []


def reported_usage(rows, start):
    """Keep a disjoint breakdown by credential and project for admission."""
    found = []
    for organization, text, collected in rows:
        try:
            data = json.loads(text)
            window = data["window"]
            if window["start"] > start or window["end"] <= start:
                continue
            counts = {}
            for row in data["rows"]:
                quantity = (row["input_tokens"], row["output_tokens"])
                if any(type(count) is not int or count < 0 for count in quantity):
                    raise ValueError
                if not sum(quantity):
                    continue
                key, project = row["api_key_id"], row["project_id"]
                if not isinstance(key, str) or not key or not isinstance(project, str) or not project:
                    raise ValueError("unattributed usage")
                pair = hashlib.sha256(json.dumps([project, key], separators=(",", ":")).encode()).hexdigest()
                counts[pair] = counts.get(pair, 0) + sum(quantity)
            observed = min(collected, window["end"] * 1000)
        except (ValueError, KeyError, TypeError):
            continue  # Unattributed or incomplete observations cannot open admission.
        found.append({"organizationDigest": organization, "windowStart": start * 1000, "observedAt": observed,
                      "counts": {pair: str(tokens) for pair, tokens in counts.items()}})
    return found


def read_store(path, start=None):
    """Fingerprints of one host store, with its usage rows when a day is given."""
    database = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        found = set()
        for (text,) in database.execute("SELECT data FROM providerConnections"):
            data = json.loads(text)
            found.update(fingerprint(data[name]) for name in ("apiKey", "accessToken")
                         if isinstance(data.get(name), str) and data[name].strip())
        return found if start is None else (found, read_usage(database, start))
    finally:
        database.close()


def collect(settings):
    result = {"observedAt": int(time.time() * 1000), "complete": False, "stores": 0, "fingerprints": [], "usage": []}
    try:
        paths = store_paths(settings)
        if not paths:
            return {**result, "problem": "no conventional store is declared."}
        found, rows, start = set(), [], int(time.time()) // DAY * DAY
        for path in paths:
            for attempt in (1, 2, 3):
                try:
                    credentials, usage = read_store(path, start) if isinstance(path, str) else read_container(*path, start)
                    found |= credentials
                    rows += usage
                    break
                except sqlite3.OperationalError:  # busy or recovering after a writer stopped
                    if attempt == 3:
                        raise
                    time.sleep(0.5)
    except (OSError, ValueError, TypeError, AttributeError, KeyError, subprocess.SubprocessError, sqlite3.Error) as error:
        reason = getattr(error, "sqlite_errorname", type(error).__name__)
        return {**result, "problem": f"a conventional store could not be read ({reason})."}
    identities = [hashlib.sha256((path if isinstance(path, str) else "container:" + ":".join(path)).encode()).hexdigest()
                  for path in paths]
    return {**result, "complete": True, "stores": len(paths), "storeDigests": identities, "fingerprints": sorted(found),
            "usage": reported_usage(rows, start)}


def publish(settings_file, target):
    try:
        settings = json.loads(settings_file.read_text())
        settings = settings.get("openai", settings)
    except (OSError, ValueError):
        settings = {}
    collected = collect(settings)
    if not collected["complete"]:
        print("Conventional inventory unavailable: " + collected["problem"], file=sys.stderr, flush=True)
    temporary = target.with_suffix(".tmp")
    temporary.write_text(json.dumps(collected))
    os.chmod(temporary, 0o600)
    os.replace(temporary, target)


def supervise(settings_file, target, command):
    """Keep the inventory fresh while the gateway runs. A failure only lets the snapshot expire."""
    def refresh():
        while True:
            try:
                publish(settings_file, target)
            except Exception as error:  # the other provider must not stop because of this inventory
                print("Conventional inventory could not be published: " + type(error).__name__, file=sys.stderr, flush=True)
            time.sleep(INTERVAL)

    child = subprocess.Popen(command)
    for number in (signal.SIGTERM, signal.SIGINT):
        signal.signal(number, lambda received, _frame: child.send_signal(received))
    threading.Thread(target=refresh, daemon=True).start()
    return child.wait()


if __name__ == "__main__":
    if len(sys.argv) < 6 or sys.argv[1] != "supervise" or sys.argv[4] != "--":
        sys.exit("Usage: inventory.py supervise SETTINGS TARGET -- COMMAND")
    os.umask(0o077)
    sys.exit(supervise(Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[5:]))
