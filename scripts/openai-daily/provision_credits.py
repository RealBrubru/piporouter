"""Collect the second OpenAI organization's private inputs, or a new grant approval. The document goes only to the pipe."""
from datetime import datetime, timezone
from decimal import Decimal
import getpass
import json
from pathlib import Path
import re
import sqlite3
import stat
import sys
import time
import warnings

import inventory

DAY = 86_400_000
MAX_APPROVAL = 31 * DAY
SCOPE = "openai-credits"
IDENTIFIER = re.compile(r"[A-Za-z0-9_-]{1,120}")


def provisioning():
    """Loaded only when needed: the installed name of the personal provisioning module differs from the repository's."""
    here = Path(__file__).resolve().parent
    name = "provision-openai.py" if (here / "provision-openai.py").exists() else "provision.py"
    import importlib.util
    spec = importlib.util.spec_from_file_location("openai_provisioning", here / name)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def verify_issued_key(issued, organization, project, admin_key, read, verify_project_key):
    """Use the unredacted issuance and independently check the active key and provider organization."""
    if not isinstance(issued, dict) or issued.get("object") != "organization.project.service_account":
        raise ValueError("original issuance required")
    key = issued.get("api_key")
    ids = (issued.get("id"), key.get("id")) if isinstance(key, dict) else ()
    if (len(ids) != 2 or not all(isinstance(value, str) and IDENTIFIER.fullmatch(value) for value in ids)
            or key.get("object") != "organization.project.service_account.api_key"
            or type(key.get("created_at")) is not int or not isinstance(key.get("value"), str)
            or not key["value"] or re.search(r"\s", key["value"])):
        raise ValueError("unusable issuance")
    return verify_project_key(issued, project, admin_key,
        read=lambda path, bearer: read(path, bearer, expected_organization=organization))


def personal_scope(store):
    """Identity and credential of the personal lane, read-only. None when it was never provisioned."""
    if not store.is_file():
        return None
    database = sqlite3.connect(store.as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        rows = database.execute("""SELECT o.externalId, b.projectId, json_extract(c.data,'$.apiKey') FROM quotaConnectionBindings b
            JOIN quotaOrganizations o ON o.id=b.organizationId JOIN providerConnections c ON c.id=b.connectionId""").fetchall()
    finally:
        database.close()
    if len(rows) != 1 or not all(isinstance(value, str) and value for value in rows[0]):
        raise ValueError("personal scope")
    return dict(zip(("organization", "project", "credential"), rows[0]))


def nano_usd(text):
    if not re.fullmatch(r"[0-9]{1,9}(?:[.,][0-9]{1,9})?", text):
        raise ValueError("amount")
    amount = int(Decimal(text.replace(",", ".")).scaleb(9))
    if amount < 1:
        raise ValueError("amount")
    return amount


def utc_date(value):
    return int(datetime.strptime(value, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()) * 1000


def authorization(reference, kind, balance, start, expiry, renewal, monthly_limit, now=None):
    """The funding window and reference survive a change of approval."""
    now = int(time.time() * 1000) if now is None else now
    if (not IDENTIFIER.fullmatch(reference) or kind not in ("promotional", "purchased", "unknown")
            or renewal not in ("monthly", "none", "unknown")):
        raise ValueError("grant")
    starts = utc_date(start)
    declared = None if expiry == "unknown" else utc_date(expiry)
    until = min(now + MAX_APPROVAL, declared if declared is not None else now + MAX_APPROVAL)
    if starts > now or until <= now:
        raise ValueError("grant not active")
    observed = nano_usd(balance)
    return {"grantRef": reference, "grantStartsAt": starts, "kind": kind, "observedBalanceNanoUsd": str(observed),
            "limitNanoUsd": str(min(observed, int(monthly_limit))), "declaredRenewal": renewal, "declaredExpiresAt": declared,
            "acceptedAt": now, "validUntil": until, "source": "owner_declaration", "riskAccepted": True}


def confirm_tariff(ask, terminal, settings, model):
    rates = settings["usdPerMillionTokens"]
    if ask(terminal, f"Do the current standard prices of {model} match USD {rates['input']} input (cache write included) and "
                            f"USD {rates['output']} output per million tokens, or less? (type YES): ") != "YES":
        sys.exit("The tariff was not accepted. Nothing was stored.")


def ask_authorization(ask, terminal, settings, model):
    confirm_tariff(ask, terminal, settings, model)
    print("Use the same reference and dates for the same grant. A new grant needs a distinct, non-overlapping window.", file=sys.stderr)
    try:
        granted = authorization(
            ask(terminal, "Stable grant reference from Billing (letters, numbers, dash or underscore): "),
            ask(terminal, "Kind of credit (promotional, purchased or unknown): "),
            ask(terminal, "Balance shown now, in USD: "),
            ask(terminal, "Grant start date shown, as YYYY-MM-DD: "),
            ask(terminal, "Expiry date shown, as YYYY-MM-DD, or unknown: "),
            ask(terminal, "Renewal shown (monthly, none or unknown): "), settings["monthlyNanoUsd"])
    except (ValueError, ArithmeticError):
        sys.exit("Invalid or expired credit information. Nothing was stored.")
    limit = Decimal(granted["limitNanoUsd"]).scaleb(-9).normalize()
    until = datetime.fromtimestamp(granted["validUntil"] / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    if ask(terminal, f"Approve a cumulative local cap of USD {limit:f} until {until}? External use is not seen, "
                     "and OpenAI may charge after the credits run out. (type YES): ") != "YES":
        sys.exit("Cancelled. Nothing was stored.")
    return {**granted, "acceptedAt": int(time.time() * 1000), "policyRevision": "credits-1", "tariffRevision": "credits-1",
            "approvedRates": settings["usdPerMillionTokens"], "approvedDailyNanoUsd": settings["dailyNanoUsd"],
            "approvedMonthlyNanoUsd": settings["monthlyNanoUsd"]}


def main():
    root = Path(__file__).resolve().parent
    renewing = sys.argv[1:] == ["--renew"]
    all_settings = json.loads((root / "runtime/settings.json").read_text())
    settings = all_settings["openaiCredits"]
    common = provisioning()
    model = settings["model"].removeprefix("openai-credits/")
    if renewing:
        with open("/dev/tty", "r") as terminal:
            json.dump(ask_authorization(common.ask, terminal, settings, model), sys.stdout)
        return

    if not common.MODEL.fullmatch(model):
        sys.exit("Invalid model.")
    try:
        personal = personal_scope(root / "runtime/openai/db/data.sqlite")
    except (OSError, ValueError, sqlite3.Error):
        sys.exit("The personal OpenAI store could not be read, so the two organizations cannot be told apart. Nothing was stored.")
    rates = settings["usdPerMillionTokens"]
    with open("/dev/tty", "r") as terminal:
        organization = common.ask(terminal, "ID of the second OpenAI organization: ")
        project = common.ask(terminal, "ID of the project that owns the existing key: ")
        if not IDENTIFIER.fullmatch(organization) or not IDENTIFIER.fullmatch(project):
            sys.exit("Invalid organization or project ID.")
        if not personal or organization == personal["organization"] or project == personal["project"]:
            sys.exit("The existing personal lane and a distinct organization and project are required.")
        path = Path(common.ask(terminal, "Private file with the original service-account issuance: ")).expanduser()
        granted = ask_authorization(common.ask, terminal, settings, model)

    try:
        if not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
            raise ValueError("private file required")
        issued = json.loads(path.read_text())
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            admin_key = getpass.getpass("Admin API key of the second organization (read-only, not stored): ")
        if not admin_key or re.search(r"\s", admin_key):
            raise ValueError("admin key required")
        try:
            key = verify_issued_key(issued, organization, project, admin_key, common.read_object, common.verify_project_key)
        finally:
            del admin_key
        credential = key["value"]
        common.read_object("/models", personal["credential"], expected_organization=personal["organization"])
        if credential == personal["credential"] or common.read_object(
                f"/models/{model}", credential, expected_organization=organization).get("id") != model:
            raise ValueError("model or credential scope unverified")
    except (OSError, ValueError, AttributeError, TypeError, getpass.GetPassWarning):
        sys.exit("OpenAI did not verify the original issuance, active project key and model in the second organization. Nothing was stored.")
    observed = inventory.collect(all_settings["openai"])
    if not observed["complete"]:
        sys.exit("No complete conventional inventory: " + observed["problem"] + " Nothing was stored.")
    if inventory.fingerprint(credential) in observed["fingerprints"]:
        sys.exit("This key is also registered in a conventional store. Remove it there first. Nothing was stored.")
    json.dump({
        "model": model, "localApiKey": (root / "runtime/client.key").read_text().strip(), "provider": "openai",
        "strategy": "priority_order", "allowColdStart": True,
        "policy": {"scopeId": SCOPE, "mode": "fixed_daily", "revision": "credits-1", "currency": "USD",
                   "monthlyLimit": settings["monthlyNanoUsd"], "dailyLimit": settings["dailyNanoUsd"], "timeZone": "UTC",
                   "eligibleWeekdays": list(range(7)), "zeroAdditionalChargesRequired": False},
        # Usage does not report cache writes. One input rate keeps every measured cost complete and never below the real price.
        "tariff": {"revision": "credits-1", "currency": "USD", "priceKind": "standard",
                   "rates": {"input": rates["input"], "cachedInput": rates["input"], "cacheWrite": rates["input"],
                             "output": rates["output"], "reasoning": rates["output"]}},
        "connections": [{"providerApiKey": credential, "acceptLiveSpend": True, "acceptanceVersion": "estimated-spend-live-v1",
                         "profile": {"conversation": True, "reasoningEffort": settings["reasoningEffort"],
                                     "inputPaddingPercent": settings["inputPaddingPercent"], "maxBodyBytes": settings["bodyBytes"],
                                     "maxCompletionTokens": settings["maxCompletionTokens"]}}],
        "credits": {"authorization": granted, "credentialInventory": {"storeDigests": observed["storeDigests"]},
                    "identity": {"method": "openai-project-service-account-issuance-v1", "organizationId": organization, "projectId": project,
                                 "apiKeyId": key["id"], "serviceAccountId": issued["id"], "model": model,
                                 "credentialExpiresAt": None if key["expires_at"] is None else key["expires_at"] * 1000,
                                 "checkedAt": int(time.time() * 1000)}},
    }, sys.stdout)


if __name__ == "__main__":
    main()
