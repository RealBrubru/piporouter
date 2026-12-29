"""Collect the second OpenAI organization's private inputs, or a new grant approval. The document goes only to the pipe."""
from datetime import datetime, timezone
from decimal import Decimal
import getpass
import json
from pathlib import Path
import re
import sqlite3
import sys
import time
import urllib.error
import warnings

import inventory

DAY = 86_400_000
MAX_APPROVAL = 31 * DAY
SCOPE = "openai-credits"
IDENTIFIER = re.compile(r"[A-Za-z0-9_-]{1,120}")
REDACTED = re.compile(r"([A-Za-z0-9_-]{3,})(?:\*+|\.{3,}|…)([A-Za-z0-9_-]{3,})")


def provisioning():
    """Loaded only when needed: the installed name of the personal provisioning module differs from the repository's."""
    here = Path(__file__).resolve().parent
    name = "provision-openai.py" if (here / "provision-openai.py").exists() else "provision.py"
    import importlib.util
    spec = importlib.util.spec_from_file_location("openai_provisioning", here / name)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def match_project_key(credential, project, admin_key, read, now=None):
    """Find the one active key of the project whose masked value fits this credential."""
    now = int(time.time()) if now is None else now
    found, after, base = [], "", f"/organization/projects/{project}/api_keys?status=active&limit=100"
    for _ in range(50):
        page = read(base + after, admin_key)
        if page.get("object") != "list" or not isinstance(page.get("data"), list):
            raise ValueError("unexpected key list")
        for item in page["data"]:
            masked = REDACTED.fullmatch(str(item.get("redacted_value")))
            if masked and credential.startswith(masked[1]) and credential.endswith(masked[2]) and len(credential) > len(masked[1] + masked[2]):
                found.append(item)
        if page.get("has_more") is False:
            break
        if page.get("has_more") is not True or not IDENTIFIER.fullmatch(str(page.get("last_id"))):
            raise ValueError("unexpected page")
        after = "&after=" + page["last_id"]
    else:
        raise ValueError("too many keys")
    if len(found) != 1:
        raise ValueError("no unique key")
    [key] = found
    expires = key.get("expires_at")
    if (key.get("object") != "organization.project.api_key" or key.get("status") != "active"
            or key.get("owner_project_access") != "active" or not IDENTIFIER.fullmatch(str(key.get("id")))
            or (expires is not None and (type(expires) is not int or expires <= now))):
        raise ValueError("inactive key")
    return key["id"]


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


def assert_other_organization(personal, admin_key, read):
    """The second organization's Admin key must not reach the personal project."""
    try:
        read(f"/organization/projects/{personal['project']}", admin_key)
    except urllib.error.HTTPError as error:
        if error.code in (403, 404):
            return
        raise
    raise ValueError("same organization")


def nano_usd(text):
    if not re.fullmatch(r"[0-9]{1,9}(?:[.,][0-9]{1,9})?", text):
        raise ValueError("amount")
    amount = int(Decimal(text.replace(",", ".")).scaleb(9))
    if amount < 1:
        raise ValueError("amount")
    return amount


def authorization(kind, balance, expiry, renewal, monthly_limit, now=None):
    """One approval for one grant. Unknown expiry never becomes an open-ended approval."""
    now = int(time.time() * 1000) if now is None else now
    if kind not in ("promotional", "purchased", "unknown") or renewal not in ("monthly", "none", "unknown"):
        raise ValueError("kind")
    declared = None
    if expiry != "unknown":
        # The hour is not known, so the approval ends when the expiry date starts in UTC.
        declared = int(datetime.strptime(expiry, "%Y-%m-%d").replace(tzinfo=timezone.utc).timestamp()) * 1000
    until = min(now + MAX_APPROVAL, declared if declared is not None else now + MAX_APPROVAL)
    if until <= now:
        raise ValueError("expired")
    observed = nano_usd(balance)
    return {"kind": kind, "observedBalanceNanoUsd": str(observed), "limitNanoUsd": str(min(observed, int(monthly_limit))),
            "declaredRenewal": renewal, "declaredExpiresAt": declared, "acceptedAt": now, "validUntil": until,
            "source": "owner_declaration", "riskAccepted": True}


def ask_authorization(ask, terminal, settings):
    print("Copy these from the second organization: Billing, Credit grants. PipoRouter cannot verify them.", file=sys.stderr)
    try:
        granted = authorization(
            ask(terminal, "Kind of credit (promotional, purchased or unknown): "),
            ask(terminal, "Balance shown now, in USD: "),
            ask(terminal, "Expiry date shown, as YYYY-MM-DD, or unknown: "),
            ask(terminal, "Renewal shown (monthly, none or unknown): "), settings["monthlyNanoUsd"])
    except (ValueError, ArithmeticError):
        sys.exit("Invalid or expired credit information. Nothing was stored.")
    limit = Decimal(granted["limitNanoUsd"]).scaleb(-9).normalize()
    until = datetime.fromtimestamp(granted["validUntil"] / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    if ask(terminal, f"Approve up to USD {limit:f} until {until}? Costs are local estimates. Other use of this organization is not seen, "
                     "and OpenAI can charge purchased credits or Auto Recharge when the grant ends. (type YES): ") != "YES":
        sys.exit("Cancelled. Nothing was stored.")
    return {**granted, "acceptedAt": int(time.time() * 1000)}


def main():
    root = Path(__file__).resolve().parent
    renewing = sys.argv[1:] == ["--renew"]
    all_settings = json.loads((root / "runtime/settings.json").read_text())
    settings = all_settings["openaiCredits"]
    common = provisioning()
    if renewing:
        with open("/dev/tty", "r") as terminal:
            json.dump(ask_authorization(common.ask, terminal, settings), sys.stdout)
        return

    model = settings["model"].removeprefix("openai-credits/")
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
        if personal and (organization == personal["organization"] or project == personal["project"]):
            sys.exit("This is the personal organization or project. The credits need their own scope. Nothing was stored.")
        if common.ask(terminal, f"Do the current standard prices of {model} match USD {rates['input']} input (cache write included) and "
                                f"USD {rates['output']} output per million tokens, or less? (type YES): ") != "YES":
            sys.exit("Update usdPerMillionTokens in runtime/settings.json first. Nothing was stored.")
        granted = ask_authorization(common.ask, terminal, settings)

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            credential = getpass.getpass("Existing project API key (stored only in this private instance): ")
            admin_key = getpass.getpass("Admin API key of the same organization (read-only verification, not stored): ")
    except getpass.GetPassWarning:
        sys.exit("The keys cannot be typed without being shown. Nothing was stored.")
    if not credential or not admin_key or any(re.search(r"\s", value) for value in (credential, admin_key)) or credential == admin_key:
        sys.exit("One project API key and one Admin API key are required. Nothing was stored.")
    if personal and credential == personal["credential"]:
        sys.exit("This is the personal lane's key. Nothing was stored.")
    observed = inventory.collect(all_settings["openai"])
    if not observed["complete"]:
        sys.exit("No complete conventional inventory: " + observed["problem"] + " Nothing was stored.")
    if inventory.fingerprint(credential) in observed["fingerprints"]:
        sys.exit("This key is also registered in a conventional store. Remove it there first. Nothing was stored.")
    try:
        key_id = match_project_key(credential, project, admin_key, common.read_object)
        if personal:
            assert_other_organization(personal, admin_key, common.read_object)
    except (OSError, ValueError, AttributeError):
        sys.exit("OpenAI did not confirm an active key of this project in a separate organization. Nothing was stored.")
    finally:
        del admin_key
    try:
        if common.read_object(f"/models/{model}", credential).get("id") != model:
            raise ValueError
    except (OSError, ValueError):
        sys.exit("The key could not read the approved model. Nothing was stored.")
    if not personal:
        print("No personal OpenAI lane exists here, so separation from it was not checked.", file=sys.stderr)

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
                    "identity": {"method": "openai-project-key-redacted-match-v1", "organizationId": organization, "projectId": project,
                                 "apiKeyId": key_id, "checkedAt": int(time.time() * 1000)}},
    }, sys.stdout)


if __name__ == "__main__":
    main()
