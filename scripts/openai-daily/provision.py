"""Collect private inputs and write the provisioning document only to the pipe."""
import getpass
import json
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time
import urllib.request
import warnings

import inventory

IDENTIFIER = re.compile(r"[A-Za-z0-9_-]{1,120}")
MODEL = re.compile(r"[a-z0-9][a-z0-9_.:-]{0,100}", re.I)
SCOPE_CHECK = "openai-project-key-metadata-v1"
ORIGIN = "https://api.openai.com/v1"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):
        return None


def read_object(path, bearer):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(ORIGIN + path, headers={"Authorization": "Bearer " + bearer})
    with opener.open(request, timeout=20) as response:
        result = json.load(response)
    if not isinstance(result, dict):
        raise ValueError("Expected an API object.")
    return result


def verify_project_key(issued, project_id, admin_key, read=read_object):
    """Match the original private issuance to official metadata for this project."""
    key = issued["api_key"]
    metadata = read(f"/organization/projects/{project_id}/api_keys/{key['id']}", admin_key)
    owner = metadata.get("owner")
    service_account = owner.get("service_account") if isinstance(owner, dict) else None
    if (metadata.get("object") != "organization.project.api_key" or metadata.get("id") != key["id"]
            or metadata.get("created_at") != key["created_at"] or metadata.get("status") != "active"
            or metadata.get("owner_project_access") != "active" or not isinstance(service_account, dict)
            or owner.get("type") != "service_account" or service_account.get("id") != issued["id"]):
        raise ValueError("Project key metadata does not match active service-account issuance.")
    expires_at = metadata.get("expires_at")
    if ((expires_at is not None and (type(expires_at) is not int or expires_at <= int(time.time())))
            or (key.get("expires_at") is not None and key["expires_at"] != expires_at)):
        raise ValueError("Project key expiry does not match active issuance.")
    return {**key, "expires_at": expires_at}


def check_previous_store(path, credential, start=None):
    """An earlier ledger of the same credential must be closed, with every submission measured."""
    if not Path(path).is_absolute() or (Path(path).parent / ".quota-guard-owner").exists():
        raise ValueError("in use")
    database = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        keys = [json.loads(row[0]).get("apiKey") for row in database.execute("SELECT data FROM providerConnections")]
        if (credential not in keys
                or database.execute("SELECT 1 FROM inferenceCoverageEpochs WHERE closedAt IS NULL").fetchone()
                or database.execute("SELECT 1 FROM quotaEnforcementDecisions WHERE state NOT IN ('measured','released','denied')").fetchone()
                or database.execute("""SELECT 1 FROM inferenceAttempts a LEFT JOIN quotaEnforcementDecisions d ON d.attemptId=a.id
                    WHERE a.dispatchAt IS NOT NULL AND (d.state IS NOT 'measured' OR d.usageEventId IS NOT (
                        SELECT eventId FROM inferenceAttemptEvents e WHERE e.attemptId=a.id AND e.kind='usage'
                        ORDER BY e.version DESC LIMIT 1))""").fetchone()):
            raise ValueError("unresolved")
        if start is None:
            return []
        return database.execute("""SELECT d.attemptId, d.measured FROM quotaEnforcementDecisions d
            JOIN inferenceAttempts a ON a.id=d.attemptId JOIN providerConnections c ON c.id=a.connectionId
            WHERE c.provider='openai' AND json_extract(c.data,'$.apiKey')=? AND d.state='measured' AND d.windowStart=?""",
                                (credential, start)).fetchall()
    finally:
        database.close()


def earlier_usage(settings, credential, start):
    """Tokens of this UTC day in every declared earlier store of the credential, by attempt."""
    stores, earlier = settings.get("previousStores", []), {}
    if not isinstance(stores, list):
        raise ValueError("previous stores")
    for previous in stores:
        for attempt, tokens in check_previous_store(previous, credential, start):
            if not isinstance(tokens, str) or not re.fullmatch(r"(?:0|[1-9][0-9]{0,18})", tokens):
                raise ValueError("unmeasured usage")
            if earlier.setdefault(attempt, tokens) != tokens:
                raise ValueError("conflicting usage")
    return earlier


def document(settings, local_key, model, organization, project, service_account, key, observed, start, used, method=SCOPE_CHECK):
    """What quota-guard-pilot.mjs stores. `key` has the value and the metadata confirmed by OpenAI."""
    same_day = settings.get("sameDayAdmission", False) is True
    return {
        "model": model, "localApiKey": local_key, "strategy": "priority_order", "allowColdStart": True,
        "conversation": True, "resumeAfterIdle": True,
        **({"sameDayAdmission": True, "previousUsage": {"windowStart": start, "tokens": str(used)}} if same_day else {}),
        "reasoningEffort": settings["reasoningEffort"],
        "inputPaddingPercent": settings["inputPaddingPercent"], "maxBodyBytes": settings["bodyBytes"],
        "maxCompletionTokens": settings["maxCompletionTokens"],
        "credentialInventory": {"storeDigests": observed["storeDigests"]},
        "connections": [{
            "openAiOrganizationId": organization, "projectId": project,
            "issuance": {"object": "organization.project.service_account", "api_key": key},
            "nominalTokens": settings["nominalTokens"], "localCap": settings["localCap"],
            "safetyMargin": settings["safetyMargin"],
            "scopeCheck": {"method": method, "organizationId": organization, "projectId": project,
                           "serviceAccountId": service_account, "checkedAt": int(time.time() * 1000)},
            "acceptResidualRisk": True, "acceptUnknownExternalUse": True,
        }],
    }


def ask(terminal, question):
    print(question, end="", file=sys.stderr, flush=True)
    return terminal.readline().strip()


def main():
    root = Path(__file__).resolve().parent
    settings = json.loads((root / "runtime/settings.json").read_text())
    settings = settings.get("openai", settings)
    same_day = settings.get("sameDayAdmission", False) is True
    local_key = (root / "runtime/client.key").read_text().strip()
    model = settings["model"].removeprefix("openai/")
    if not MODEL.fullmatch(model):
        sys.exit("Invalid model.")

    with open("/dev/tty", "r") as terminal:
        for question in (
            "Does the data sharing page show this organization as eligible for complimentary daily tokens, "
            "and does this project share inputs and outputs with OpenAI? (type YES): ",
            f"Local cap {settings['localCap']} of {settings['nominalTokens']} nominal daily tokens. The cap is an estimate; "
            "OpenAI can still charge this account. Accept the residual risk and unknown external use? (type YES): ",
            *(["Allow use inside the current UTC day? Usage already reported by OpenAI for the whole organization counts against "
               "the local cap, but usage not yet reported does not. Accept that risk? (type YES): "] if same_day else []),
        ):
            if ask(terminal, question) != "YES":
                sys.exit("Provisioning cancelled.")
        path = Path(ask(terminal, "Path to the saved service account creation response, or to an earlier pilot's "
                                  "provisioning document: ")).expanduser()
        if not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
            sys.exit("The response file must exist and be readable only by you (chmod 600).")
        issued = json.loads(path.read_text())
        reused = isinstance(issued, dict) and isinstance(issued.get("issuance"), dict)
        if reused:
            organization, project, issued = str(issued.get("openAiOrganizationId")), str(issued.get("projectId")), issued["issuance"]
        else:
            organization = ask(terminal, "OpenAI organization ID: ")
            project = ask(terminal, "OpenAI project ID: ")

    if not IDENTIFIER.fullmatch(organization) or not IDENTIFIER.fullmatch(project):
        sys.exit("Invalid organization or project ID.")
    key = issued.get("api_key") if isinstance(issued, dict) else None
    if (not isinstance(key, dict) or issued.get("object") != "organization.project.service_account"
            or key.get("object") != "organization.project.service_account.api_key"
            or not IDENTIFIER.fullmatch(str(issued.get("id") or ""))
            or not IDENTIFIER.fullmatch(str(key.get("id") or ""))
            or type(key.get("created_at")) is not int
            or not isinstance(key.get("value"), str) or not key["value"] or key["value"].strip() != key["value"]):
        sys.exit("The file is not a service account creation response with its key.")

    start = int(time.time()) // 86400 * 86400000
    try:
        if same_day and reused and not settings.get("previousStores"):
            raise ValueError("previous stores required for reuse")
        earlier = earlier_usage(settings, key["value"], start)
    except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
        sys.exit("An earlier protected store of this credential is unreadable, in use or has unresolved submissions. Nothing was stored.")

    observed = inventory.collect(settings)
    if not observed["complete"]:
        sys.exit("No complete conventional inventory: " + observed["problem"] + " Nothing was stored.")
    if inventory.fingerprint(key["value"]) in observed["fingerprints"]:
        sys.exit("This credential is already registered in a conventional store. Nothing was stored.")

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            admin_key = getpass.getpass("Admin API key for the selected organization (read-only verification, not stored): ")
        if not admin_key or admin_key.strip() != admin_key:
            sys.exit("An Admin API key is required for project key verification.")
        try:
            key = verify_project_key(issued, project, admin_key)
        finally:
            del admin_key
    except (OSError, ValueError, getpass.GetPassWarning):
        sys.exit("OpenAI did not confirm an active project key matching the service account issuance. Nothing was stored.")

    try:
        if read_object(f"/models/{model}", key["value"]).get("id") != model:
            raise ValueError
    except (OSError, ValueError):
        sys.exit("The issued key could not read the approved model. Nothing was stored.")

    json.dump(document(settings, local_key, model, organization, project, issued["id"], key, observed, start,
                       sum(map(int, earlier.values()))), sys.stdout)


if __name__ == "__main__":
    main()
