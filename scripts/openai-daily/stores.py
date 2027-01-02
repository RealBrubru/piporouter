"""Finds the conventional PipoRouter databases of this computer and asks the operator which ones are in use. Read-only.

The gateway must know their keys, so that it never shares one. Nothing found is left out without being shown.
"""
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import time

import inventory

NAME = re.compile(r"piporouter|9router", re.I)
SAFE_PATH = re.compile(r"/[\w./-]{1,500}")
UNITS = Path("/etc/systemd/system")
OWN = Path.home() / ".9router/db/data.sqlite"


def docker(*arguments):
    done = subprocess.run(["docker", *arguments], capture_output=True, text=True, timeout=20)
    if done.returncode:
        raise OSError("docker")
    return done.stdout


def database_of(container):
    """(database path inside the container, where its data really is), or None for anything but a conventional PipoRouter."""
    config, name = container["Config"], container["Name"].lstrip("/")
    labels = config.get("Labels") or {}
    if labels.get("org.opencontainers.image.title") != "PipoRouter" and not NAME.search(f"{name} {config.get('Image')}"):
        return None
    if any("/hermes-dogfood" in part for part in [container.get("Path") or "", *(container.get("Args") or [])]):
        return None  # A protected gateway has no conventional database.
    # Only this variable is looked at. The others can hold secrets.
    folder = next((text[9:] for text in config.get("Env") or [] if text.startswith("DATA_DIR=")), None)
    if not folder or not SAFE_PATH.fullmatch(folder):
        return None, name  # Shown by name, because its database is unknown.
    path = os.path.normpath(folder) + "/db/data.sqlite"
    mounts = [item for item in container.get("Mounts") or [] if (path + "/").startswith(item["Destination"].rstrip("/") + "/")]
    if not mounts:
        return path, name
    mount = max(mounts, key=lambda item: len(item["Destination"]))
    return path, (mount.get("Name") or mount.get("Source"), os.path.relpath(path, mount["Destination"]))


def candidate(entry, label, read, stopped=False):
    """One database: how many keys it has, or why it cannot be read."""
    found = {"entry": entry, "label": label, "keys": None, "stopped": stopped, "fingerprints": set()}
    if stopped:
        return {**found, "problem": "stopped"}
    try:
        found["fingerprints"] = read()
        return {**found, "keys": len(found["fingerprints"]), "problem": None}
    except (OSError, ValueError, TypeError, AttributeError, KeyError, subprocess.SubprocessError, sqlite3.Error):
        return {**found, "problem": "this user cannot read its database" if isinstance(entry, str) else "its database could not be read"}


def find():
    """(databases, names of containers whose database is unknown). This user's own database is not here: it is always included.

    Containers that share one database count once, the running one first.
    """
    start, found, seen, unknown = int(time.time()) // inventory.DAY * inventory.DAY, [], set(), []
    identifiers = docker("ps", "-aq", "--no-trunc").split()
    containers = json.loads(docker("inspect", *identifiers)) if identifiers else []
    for container in sorted(containers, key=lambda item: (not item["State"]["Running"], item["Name"])):
        known = database_of(container)
        if known is None:
            continue
        path, identity = known
        if identity in seen:
            continue
        seen.add(identity)
        name = container["Name"].lstrip("/")
        if path is None:
            unknown.append(name)
            continue
        found.append(candidate({"container": name, "path": path}, f"container {name}",
                               lambda: inventory.read_container(name, path, start)[0], not container["State"]["Running"]))
    paths = {}
    for unit in sorted(UNITS.glob("*.service")):
        try:
            folder = NAME.search(unit.name) and re.search(r"\bDATA_DIR=(/[\w./-]+)", unit.read_text())
        except (OSError, UnicodeDecodeError):
            continue
        if folder:
            paths[os.path.normpath(folder[1]) + "/db/data.sqlite"] = f"native installation {unit.stem}"
    for path, label in paths.items():
        if os.path.realpath(path) == os.path.realpath(OWN):
            continue
        try:
            os.stat(path)
        except FileNotFoundError:
            continue
        except OSError:
            pass  # It exists, or this user cannot tell. Shown as unreadable.
        found.append(candidate(os.path.realpath(path), f"{label} ({path})", lambda: inventory.read_store(path)))
    return found, unknown


def typed(text):
    """A database that was not found: an absolute path, or CONTAINER:/path."""
    container, separator, path = text.partition(":")
    entry = {"container": container, "path": path} if separator else text
    inventory.store_paths({"conventionalStores": [entry]})
    return entry


def key_of(entry):
    return os.path.realpath(entry) if isinstance(entry, str) else (entry["container"], entry["path"])


def undeclared(declared):
    """What was found and is not declared. The declared list is fixed once the OpenAI resource exists."""
    known = {key_of(entry) for entry in declared}
    return [item for item in find()[0] if key_of(item["entry"]) not in known]


def describe(item):
    return f"{item['label']}: " + (item["problem"] or f"{item['keys']} key(s)")


def choose(ask, say, terminal, declared, refusal):
    """The stores to declare. The operator confirms with Enter, or chooses."""
    say("Looking for the PipoRouter installations of this computer. The gateway reads their keys so that it never shares one.")
    try:
        found, unknown = find()
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        raise refusal("Docker did not answer, so the other PipoRouter installations could not be found.") from None
    declared, own = list(declared), OWN.exists()
    known = {key_of(entry) for entry in declared}
    new = [item for item in found if key_of(item["entry"]) not in known]
    if own:
        say(f"  Always included: {OWN}.")
    if declared:
        say(f"  Already declared: {len(declared)}.")
    if unknown:
        say("  Without a known database, and not checked: " + ", ".join(unknown) + ".")
    if not new and (own or declared):
        return declared
    for number, item in enumerate(new, 1):
        say(f"  {number}. {describe(item)}")
    readable = [item for item in new if not item["problem"]]
    stopped = [item for item in new if item["stopped"]]
    unreadable = [item for item in new if item["problem"] and not item["stopped"]]
    if not new:
        say("  None was found. At least one is required, also when it has no keys. Install the PipoRouter Dashboard first, or type where\n"
            "  the database of another installation is.")
    if stopped:
        say("  A stopped one cannot be read. To include it, start it and run this command again.")
    if unreadable:
        say("  One that cannot be read may share a key without this gateway knowing. Give this user read access to it and run this\n"
            "  command again, or type only the numbers of the others to leave it out.")
    ready = (readable or declared or own) and not unreadable
    question = ("Press Enter to use " + (", ".join(str(new.index(item) + 1) for item in readable) or "only those already included")
                + (", without the stopped ones" if stopped else "") + ", or type" if ready else "Type")
    answer = ask(terminal, f"{question} the numbers in use (1,2), a database path or CONTAINER:/path: ")
    if not answer and ready:
        chosen = readable
    elif re.fullmatch(r"[1-9][0-9]{0,2}(\s*,\s*[1-9][0-9]{0,2})*", answer):
        numbers = {int(part) for part in answer.split(",")}
        if max(numbers) > len(new):
            raise refusal("That number is not in the list.")
        chosen = [new[number - 1] for number in sorted(numbers)]
        if any(item["problem"] for item in chosen):
            raise refusal("A chosen installation cannot be read now: " + "; ".join(describe(item) for item in chosen if item["problem"]) + ".")
    elif answer:
        try:
            chosen = [*readable, {"entry": typed(answer), "label": answer}]
        except ValueError:
            raise refusal("Type an absolute path, or CONTAINER:/path.") from None
    else:
        raise refusal("No PipoRouter installation was chosen.")
    left = [item["label"] for item in new if item not in chosen]
    if left:
        say("Left out by your choice: " + "; ".join(left) + ". Do not use a key of this gateway there.")
    return declared + [item["entry"] for item in chosen]
