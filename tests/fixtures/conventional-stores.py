"""The OpenAI setup finds a real new installation: a readable container, or a native service that only its own user can read."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/openai-daily"))
import stores

kind, name = sys.argv[1:]
found, unknown = stores.find()
if kind == "docker":
    item, = [item for item in found if isinstance(item["entry"], dict) and item["entry"]["container"] == name.lstrip("/")]
    assert item["problem"] is None and item["fingerprints"] == set() and item["entry"]["path"] == "/app/data/db/data.sqlite", stores.describe(item)
    said = []
    chosen, (_keys, unchecked) = stores.choose(lambda _terminal, _question: "", said.append, None, [], ValueError)
    assert item["entry"] in chosen and not unchecked, said
    assert stores.inventory.collect({"conventionalStores": [item["entry"]]})["complete"]
else:
    item, = [item for item in found if item["entry"] == name]
    assert item["problem"] == "this user cannot read its database" and item["fingerprints"] is None, stores.describe(item)
    try:
        stores.choose(lambda _terminal, _question: "", lambda _text: None, None, [], ValueError)
        raise SystemExit("An unreadable installation was left out without a choice.")
    except ValueError:
        pass
print("The setup found the new", kind, "installation:", stores.describe(item))
