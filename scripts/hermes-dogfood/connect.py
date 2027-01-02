"""Add or remove PipoRouter as one provider of an existing Hermes. Usage: connect.py on|off|refresh [HERMES_HOME]

Only one marked block of config.yaml changes. The default model, the other providers, profiles, sessions
and credentials stay as they are: the block names a command that reads the local key, never the key.
"""
import fcntl
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import stat
import sys
import tempfile

import yaml

root = Path(__file__).resolve().parent
NAME = "piporouter"
BEGIN, END = "# BEGIN PipoRouter (./manage hermes off removes this block)", "# END PipoRouter"
STORES = {"openrouter": "protected", "openai": "openai", "openai-credits": "openai-credits"}
# Hermes shortens a conversation near this size, before it reaches the approved 256 KB.
CONTEXT = 64_000


def entry(settings, port):
    models = {"openrouter": "openrouter/nvidia/nemotron-3.5-lightning:free",
              "openai": (settings.get("openai") or {}).get("model"), "openai-credits": (settings.get("openaiCredits") or {}).get("model")}
    labels = json.loads((root / "source/src/lib/routing/modelLabels.json").read_text(encoding="utf-8"))
    names = ["piporouter/auto", *(labels.get(model, model) for name, model in models.items() if model and (root / "runtime" / STORES[name] / "db/data.sqlite").is_file())]
    return {NAME: {"name": "PipoRouter", "base_url": f"http://127.0.0.1:{port}/agent/v1", "api_mode": "chat_completions",
                   "key_cmd": "cat " + shlex.quote(str(root / "runtime/client.key")),
                   "session_affinity_header": "x-piporouter-conversation", "discover_models": False,
                   # The gateway's own 90 s deadline ends first, also for a request that waits for another one.
                   "request_timeout_seconds": 600, "stale_timeout_seconds": 600,
                   "context_length": CONTEXT, "models": {name: {"context_length": CONTEXT} for name in names}}}


def add(text, value):
    lines = text.splitlines()
    body = yaml.safe_dump(value, sort_keys=False, width=1000, allow_unicode=True).splitlines()
    existing = [index for index, line in enumerate(lines) if re.match(r"providers\s*:", line)]
    if not existing:
        return "\n".join([*lines, BEGIN, "providers:", *("  " + line for line in body), END]) + "\n"
    if len(existing) != 1 or not re.fullmatch(r"providers\s*:\s*(#.*)?", lines[existing[0]]):
        sys.exit("The providers section of config.yaml has an unexpected form. Nothing was changed.")
    at = existing[0] + 1
    following = next((line for line in lines[at:] if line.strip() and not line.lstrip().startswith("#")), "")
    indent = re.match(r" *", following).group() or "  "
    return "\n".join([*lines[:at], indent + BEGIN, *(indent + line for line in body), indent + END, *lines[at:]]) + "\n"


def rewrite(text, value=None):
    """Replaces the provider's own lines in the marked block, or removes them with the marks.

    Hermes can write other settings between the marks. Those lines are kept.
    """
    lines = text.splitlines()
    begin, end = ([index for index, line in enumerate(lines) if line.strip() == mark] for mark in (BEGIN, END))
    unmarked = f"The marked block is not in config.yaml. If PipoRouter is still listed, run: hermes config unset providers.{NAME}"
    if len(begin) != 1 or len(end) != 1 or begin[0] > end[0]:
        sys.exit(unmarked)
    block = lines[begin[0] + 1:end[0]]
    found = [index for index, line in enumerate(block) if re.fullmatch(rf"\s+{NAME}:\s*", line)]
    if len(found) != 1:
        sys.exit(unmarked)
    indent = re.match(r" *", block[found[0]]).group()
    last = next((index for index in range(found[0] + 1, len(block))
                 if block[index].strip() and len(re.match(r" *", block[index]).group()) <= len(indent)), len(block))
    before, after = block[:found[0]], block[last:]
    if value is not None:
        new = [indent + line for line in yaml.safe_dump(value, sort_keys=False, width=1000, allow_unicode=True).splitlines()]
        block = [lines[begin[0]], *before, *new, *after, lines[end[0]]]
    else:
        # The "providers:" line is ours when nothing else is left under it.
        if before[-1:] == ["providers:"] and not next((line for line in after if line.strip()), "").startswith(" "):
            before.pop()
        block = [*before, *after]
    return "\n".join(lines[:begin[0]] + block + lines[end[0] + 1:]) + "\n"


def without(config):
    providers = {name: value for name, value in (config.get("providers") or {}).items() if name != NAME}
    return {**{key: value for key, value in config.items() if key != "providers"}, **({"providers": providers} if providers else {})}


def main():
    if len(sys.argv) not in (2, 3) or sys.argv[1] not in ("on", "off", "refresh"):
        sys.exit("Usage: ./manage hermes on|off|refresh [HERMES_HOME]")
    action = sys.argv[1]
    turning_on, leaving = action == "on", action == "off"
    file = (Path(sys.argv[2]) if len(sys.argv) == 3 else Path.home() / ".hermes").resolve() / "config.yaml"
    file = file.resolve()
    if not file.is_file() or file.stat().st_uid != os.getuid():
        sys.exit(f"{file} is not your Hermes configuration. Nothing was changed.")
    settings = json.loads((root / "runtime/settings.json").read_text())
    if not leaving and not settings.get("agent"):
        sys.exit("Approve agent access first: ./manage agent on --approve")
    port_file = root / "runtime/port"
    port = int(port_file.read_text(encoding="utf-8")) if port_file.exists() else 24146
    with open(str(file) + ".lock", "a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            sys.exit("Hermes is writing its configuration. Repeat the command.")
        text = file.read_text(encoding="utf-8")
        before = yaml.safe_load(text) or {}
        if turning_on and NAME in (before.get("providers") or {}):
            sys.exit("PipoRouter is already a provider of this Hermes. Use ./manage hermes refresh to update it.")
        value = entry(settings, port)
        changed = add(text, value) if turning_on else rewrite(text, None if leaving else value)
        after = yaml.safe_load(changed) or {}
        if without(after) != without(before) or (after.get("providers") or {}).get(NAME) != (None if leaving else value[NAME]):
            sys.exit("The change would alter other settings. Nothing was changed.")
        if changed == text:
            print(f"{file} is already up to date.")
            return
        if turning_on:
            shutil.copy2(file, str(file) + ".before-piporouter")
        descriptor, temporary = tempfile.mkstemp(dir=file.parent, prefix=".config.yaml.")
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as output:
                output.write(changed)
                output.flush()
                os.fsync(output.fileno())
            os.chmod(temporary, stat.S_IMODE(file.stat().st_mode))
            os.replace(temporary, file)
        finally:
            Path(temporary).unlink(missing_ok=True)
    if not leaving:
        print(f"{'Added to' if turning_on else 'Updated in'} {file}. The default model did not change. In Hermes, choose a PipoRouter model with /model:")
        print("\n".join("  " + name for name in value[NAME]["models"]))
    else:
        print(f"Removed from {file}.")


if __name__ == "__main__":
    main()
