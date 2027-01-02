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


# Docker returns only these facts. Environment variables and commands can hold secrets, so they never leave it:
# only DATA_DIR is selected, and the command is only compared with the one of the relay.
FACTS = ('{"name":{{json .Name}},"running":{{json .State.Running}},"image":{{json .Config.Image}},'
         '"title":{{json (index .Config.Labels "org.opencontainers.image.title")}},'
         '"relay":{{eq (json .Config.Cmd) "[\\"node\\",\\"/relay.cjs\\"]"}},'
         '"data":[{{range .Config.Env}}{{if eq (index (split . "=") 0) "DATA_DIR"}}{{json .}},{{end}}{{end}}null],'
         '"mounts":[{{range .Mounts}}{"name":{{json .Name}},"source":{{json .Source}},"target":{{json .Destination}}},{{end}}null]}')
# Services often placed beside a PipoRouter. Their official images hold no PipoRouter.
AUXILIARY = re.compile(r"(docker\.io/)?(library/)?(nginx|caddy|traefik|haproxy|postgres|redis|cloudflare/cloudflared)(:[\w.-]+)?(@sha256:[0-9a-f]+)?")


def database_of(container):
    """(database path inside the container, where its data really is), or None for a container that surely is no conventional
    PipoRouter. The path is None when the database is unknown."""
    name, image = container["name"].lstrip("/"), container["image"]
    targets = {item["target"] for item in container["mounts"] if item}
    data = next((text[9:] for text in container["data"] if text), None)
    if container["title"] != "PipoRouter" and not NAME.search(f"{name} {image}"):
        return None
    if {"/code", "/state"} <= targets:
        return None  # A protected gateway, or one of its commands. Its ledgers are not conventional databases.
    if container["title"] != "PipoRouter" and not NAME.search(image) and not data and (
            AUXILIARY.fullmatch(image) or (container["relay"] and targets == {"/relay.cjs"})):
        return None
    if not data or not SAFE_PATH.fullmatch(data):
        return None, name
    path = os.path.normpath(data) + "/db/data.sqlite"
    mounts = [item for item in container["mounts"] if item and path.startswith(item["target"].rstrip("/") + "/")]
    if not mounts:
        return path, name
    mount = max(mounts, key=lambda item: len(item["target"]))
    return path, (mount["name"] or mount["source"], os.path.relpath(path, mount["target"]))


def candidate(entry, label, read, stopped=False):
    """One database. Its fingerprints are a set when it was checked, also an empty one, and None when it was not."""
    found = {"entry": entry, "label": label, "stopped": stopped, "fingerprints": None}
    if stopped:
        return {**found, "problem": "stopped"}
    try:
        return {**found, "fingerprints": read(), "problem": None}
    except (OSError, ValueError, TypeError, AttributeError, KeyError, subprocess.SubprocessError, sqlite3.Error):
        return {**found, "problem": "this user cannot read its database" if isinstance(entry, str) else "its database could not be read"}


def find():
    """(databases, names of installations whose database is unknown). This user's own database is not here: it is always included.

    Containers that share one database count once, the running one first.
    """
    start, found, seen, unknown = int(time.time()) // inventory.DAY * inventory.DAY, [], set(), []
    identifiers = docker("ps", "-aq", "--no-trunc").split()
    lines = docker("inspect", "--type", "container", "--format", FACTS, *identifiers).splitlines() if identifiers else []
    for container in sorted(map(json.loads, filter(None, lines)), key=lambda item: (not item["running"], item["name"])):
        known = database_of(container)
        if known is None:
            continue
        path, identity = known
        if identity in seen:
            continue
        seen.add(identity)
        name = container["name"].lstrip("/")
        if path is None:
            unknown.append(f"container {name}")
            continue
        found.append(candidate({"container": name, "path": path}, f"container {name}",
                               lambda: inventory.read_container(name, path, start)[0], not container["running"]))
    paths = {}
    for unit in sorted(UNITS.glob("*.service")):
        if not NAME.search(unit.name):
            continue
        try:
            folder = re.search(r"\bDATA_DIR=(/[\w./-]+)", unit.read_text())
        except (OSError, UnicodeDecodeError):
            folder = None
        if not folder:
            unknown.append(f"service {unit.stem}")
        else:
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


def describe(item):
    return f"{item['label']}: " + (f"not checked, {item['problem']}" if item["problem"] else f"checked, {len(item['fingerprints'])} key(s)")


def evidence(items, unknown):
    """(keys of the checked databases, names of the ones without evidence). No evidence never counts as no key."""
    return (set().union(*(item["fingerprints"] for item in items if item["fingerprints"] is not None)),
            [item["label"] for item in items if item["fingerprints"] is None] + unknown)


def undeclared(say, declared):
    """Evidence of what was found and is not declared. The declared list is fixed once the OpenAI resource exists."""
    known = {key_of(entry) for entry in declared}
    found, unknown = find()
    found = [item for item in found if key_of(item["entry"]) not in known]
    for text in [*map(describe, found), *(f"{name}: not checked, its database is unknown" for name in unknown)]:
        say(f"Not declared when the personal resource was set up: {text}.")
    return evidence(found, unknown)


def choose(ask, say, terminal, declared, refusal):
    """(stores to declare, evidence of everything that was found). The operator confirms with Enter, or chooses."""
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
        say("  Not checked, because the database is unknown: " + ", ".join(unknown) + ".")
    if not new and (own or declared):
        return declared, evidence(new, unknown)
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
    return declared + [item["entry"] for item in chosen], evidence(new, unknown)
