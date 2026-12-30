"""Collector rows of one UTC day from the declared conventional stores, for ./manage summary. Host side, read-only."""
from datetime import datetime, timezone
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time

sys.dont_write_bytecode = True
from inventory import DAY, USAGE_SCOPE, store_paths  # noqa: E402

COSTS_SCOPE = json.dumps(["1d", ["line_item"], {}], separators=(",", ":"))
# The configuration also holds reader identities. Only the groups are read.
QUERY = """SELECT o.id, o.externalId, json_extract(o.config,'$.groups') AS groups, c.source, c.lastAttempt, c.lastSuccess,
  b.data, b.collectedAt, b.collectionId, b.bucketEnd FROM quotaOrganizations o
  LEFT JOIN quotaCollectionState c ON c.organizationId=o.id AND ((c.source='usage' AND c.scope=:usage) OR (c.source='costs' AND c.scope=:costs))
  LEFT JOIN quotaBuckets b ON b.organizationId=o.id AND b.source=c.source AND b.scope=c.scope AND b.bucketStart=:start
    AND b.bucketEnd>:start AND b.bucketEnd<=:start+86400
  WHERE o.provider='openai' AND o.enabled=1"""
READER = """
import { DatabaseSync } from "node:sqlite";
const [file, usage, costs, start, query] = process.argv.slice(2);
const db = new DatabaseSync(file, { readOnly: true });
const present = db.prepare("SELECT 1 FROM sqlite_master WHERE name='quotaOrganizations'").get();
console.log(JSON.stringify(present ? db.prepare(query).all({ usage, costs, start: Number(start) }) : []));
"""


def rows_of(path, start):
    if not isinstance(path, str):
        name, file = path
        done = subprocess.run(["docker", "exec", "-i", name, "node", "--no-warnings", "--input-type=module", "-", file, USAGE_SCOPE,
                               COSTS_SCOPE, str(start), QUERY], input=READER, capture_output=True, text=True, timeout=15)
        if done.returncode:
            raise OSError("container store")
        return json.loads(done.stdout)
    database = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        if not database.execute("SELECT 1 FROM sqlite_master WHERE name='quotaOrganizations'").fetchone():
            return []
        database.row_factory = sqlite3.Row
        return [dict(row) for row in database.execute(QUERY, {"usage": USAGE_SCOPE, "costs": COSTS_SCOPE, "start": start})]
    finally:
        database.close()


def collect(settings, start):
    organizations, unavailable = [], 0
    try:
        paths = store_paths(settings)
    except ValueError:
        paths, unavailable = [], 1
    for path in paths:
        try:
            found = {}
            for row in rows_of(path, start):
                item = found.setdefault(row["id"], {"id": row["id"], "externalId": row["externalId"], "groups": json.loads(row["groups"] or "[]")})
                if row["source"]:
                    item[row["source"]] = {"data": row["data"], "collectedAt": row["collectedAt"], "collectionId": row["collectionId"], "bucketEnd": row["bucketEnd"],
                                           "lastAttempt": json.loads(row["lastAttempt"]), "lastSuccess": json.loads(row["lastSuccess"] or "null")}
            organizations += found.values()
        except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError, sqlite3.Error):
            unavailable += 1  # Reported in the summary. The other stores are still read.
    return {"dayStart": start * 1000, "organizations": organizations, "unavailableStores": unavailable}


def day_start(text, now):
    """The last closed UTC day by default, `today`, or a date that is not in the future."""
    today = int(now) // DAY * DAY
    if text in ("", "today"):
        return today if text else today - DAY
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        raise ValueError
    start = int(datetime.strptime(text, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp())
    if not 0 <= start <= today:
        raise ValueError
    return start


if __name__ == "__main__":
    try:
        chosen = day_start(sys.argv[2] if len(sys.argv) > 2 else "", time.time())
    except ValueError:
        sys.exit("Use ./manage summary [YYYY-MM-DD|today], with a UTC day that is not in the future.")
    settings = json.loads(Path(sys.argv[1]).read_text())
    openai = settings.get("openai") or {}
    json.dump(collect({"conventionalStores": openai.get("conventionalStores") or []}, chosen), sys.stdout)
