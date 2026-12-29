"""Collect the owner's private inputs; write the provisioning document only to the pipe."""
import json
from pathlib import Path
import re
import secrets
import stat
import sys
import time
import urllib.error
import urllib.request

import inventory

root = Path(__file__).resolve().parent
settings = json.loads((root / "runtime/settings.json").read_text())
local_key = (root / "runtime/client.key").read_text().strip()
model = settings["model"].removeprefix("openai/")
identifier = re.compile(r"[A-Za-z0-9_-]{1,120}")


def ask(terminal, question):
    print(question, end="", file=sys.stderr, flush=True)
    return terminal.readline().strip()


with open("/dev/tty", "r") as terminal:
    for question in (
        "Does the data sharing page show this organization as eligible for complimentary daily tokens, "
        "and does this project share inputs and outputs with OpenAI? (type YES): ",
        f"Local cap {settings['localCap']} of {settings['nominalTokens']} nominal daily tokens. The cap is an estimate; "
        "OpenAI can still charge this account. Accept the residual risk and unknown external use? (type YES): ",
    ):
        if ask(terminal, question) != "YES":
            sys.exit("Provisioning cancelled.")
    organization = ask(terminal, "OpenAI organization ID: ")
    project = ask(terminal, "OpenAI project ID: ")
    path = Path(ask(terminal, "Path to the saved service account creation response: ")).expanduser()

if not identifier.fullmatch(organization) or not identifier.fullmatch(project):
    sys.exit("Invalid organization or project ID.")
if not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
    sys.exit("The response file must exist and be readable only by you (chmod 600).")
issued = json.loads(path.read_text())
key = issued.get("api_key") or {}
if issued.get("object") != "organization.project.service_account" or not key.get("value") or not key.get("id"):
    sys.exit("The file is not a service account creation response with its key.")

observed = inventory.collect(settings)
if not observed["complete"]:
    sys.exit("No complete conventional inventory: " + observed["problem"] + " Nothing was stored.")
if inventory.fingerprint(key["value"]) in observed["fingerprints"]:
    sys.exit("This credential is already registered in a conventional store. Nothing was stored.")


def read_model(organization_id, project_id):
    """Metadata only, no inference."""
    request = urllib.request.Request(f"https://api.openai.com/v1/models/{model}", headers={
        "Authorization": "Bearer " + key["value"], "OpenAI-Organization": organization_id, "OpenAI-Project": project_id})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.status, json.load(response).get("id")
    except urllib.error.HTTPError as error:
        return error.code, None
    except (OSError, ValueError):
        return None, None


if read_model(organization, project) != (200, model):
    sys.exit(f"This key cannot read {model} in that organization and project. Nothing was stored.")
# Acceptance proves the scope only if OpenAI refuses a wrong one.
for wrong in ((f"org-{secrets.token_hex(12)}", project), (organization, f"proj_{secrets.token_hex(12)}")):
    if read_model(*wrong)[0] not in (400, 401, 403, 404):
        sys.exit("OpenAI did not refuse a wrong organization or project, so the key's scope cannot be verified. "
                 "Nothing was stored.")
checked = {"method": "openai-scoped-model-read-v1", "organizationId": organization, "projectId": project,
           "checkedAt": int(time.time() * 1000)}

json.dump({
    "model": model, "localApiKey": local_key, "strategy": "priority_order", "allowColdStart": True,
    "conversation": True, "resumeAfterIdle": True, "reasoningEffort": settings["reasoningEffort"],
    "inputPaddingPercent": settings["inputPaddingPercent"], "maxBodyBytes": settings["bodyBytes"],
    "maxCompletionTokens": settings["maxCompletionTokens"],
    "credentialInventory": {"storeDigests": observed["storeDigests"]},
    "connections": [{
        "openAiOrganizationId": organization, "projectId": project, "issuance": {"object": issued["object"], "api_key": key},
        "nominalTokens": settings["nominalTokens"], "localCap": settings["localCap"],
        "safetyMargin": settings["safetyMargin"], "scopeCheck": checked, "acceptResidualRisk": True, "acceptUnknownExternalUse": True,
    }],
}, sys.stdout)
