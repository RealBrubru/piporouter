"""Collect the second OpenAI organization's private inputs, or a new approval. The document goes only to the pipe.

[DAILY_USD MONTHLY_USD YYYY-MM-DD]  provision with a local budget. Without them, asks for the grant shown in Billing.
--renew [YYYY-MM-DD]                approve again, with the limits already stored.
"""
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
import urllib.parse
import urllib.request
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


def request(path, bearer, body=None):
    """Answer and the organization that OpenAI says it belongs to."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), provisioning().NoRedirect())
    headers = {"Authorization": "Bearer " + bearer, **({"Content-Type": "application/json"} if body is not None else {})}
    data = None if body is None else json.dumps(body).encode()
    with opener.open(urllib.request.Request(provisioning().ORIGIN + path, data=data, headers=headers), timeout=20) as response:
        return json.load(response), response.headers.get("openai-organization")


def every(path, bearer, organization=None, send=request):
    """All pages of a listing, all from one organization."""
    items, after = [], None
    for _ in range(50):
        query = {"limit": 100, **({"after": after} if after else {})}
        page, owner = send(path + "?" + urllib.parse.urlencode(query), bearer)
        organization = organization or owner
        if not organization or owner != organization or page.get("object") != "list" or not isinstance(page.get("data"), list):
            raise ValueError("listing")
        items += page["data"]
        if not page.get("has_more"):
            return items, organization
        if not page.get("last_id") or page["last_id"] == after:
            raise ValueError("paging")
        after = page["last_id"]
    raise ValueError("paging")


def inspect(admin_key, personal, send=request):
    """Organization and active projects of the Admin key. Refuses the personal organization."""
    projects, organization = every("/organization/projects", admin_key, send=send)
    if not IDENTIFIER.fullmatch(organization) or organization == personal["organization"]:
        raise PermissionError("personal")
    return organization, [item for item in projects if item.get("status") == "active"
                          and IDENTIFIER.fullmatch(str(item.get("id"))) and item["id"] != personal["project"]]


def keys_of(admin_key, organization, project, send=request):
    return every(f"/organization/projects/{project}/api_keys", admin_key, organization, send)[0]


def locate(admin_key, issued, personal, send=request):
    """The one active project whose key list has the issued key, as OpenAI reports it."""
    key_id = issued["api_key"]["id"]
    organization, projects = inspect(admin_key, personal, send)
    found = [item["id"] for item in projects if any(key.get("id") == key_id for key in keys_of(admin_key, organization, item["id"], send))]
    if len(found) != 1:
        raise ValueError("project")
    return organization, found[0]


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


def local_budget(end, monthly_limit, now=None):
    """Permission to spend, not a fact about the credit. It ends when the given UTC day starts."""
    now = int(time.time() * 1000) if now is None else now
    until = utc_date(end)
    if not now < until <= now + MAX_APPROVAL:
        raise ValueError("end date")
    # The ledger keeps an earlier start when usage must stay counted.
    return {"source": "local_budget", "budgetStartsAt": now, "limitNanoUsd": str(int(monthly_limit)), "acceptedAt": now,
            "validUntil": until, "riskAccepted": True}


def usd(nano):
    return f"{Decimal(nano).scaleb(-9).normalize():f}"


def confirm_tariff(ask, terminal, settings, model):
    rates = settings["usdPerMillionTokens"]
    if ask(terminal, f"Do the current standard prices of {model} match USD {rates['input']} input (cache write included) and "
                            f"USD {rates['output']} output per million tokens, or less? (type YES): ") != "YES":
        sys.exit("The tariff was not accepted. Nothing was stored.")


def approved_terms(settings):
    return {"acceptedAt": int(time.time() * 1000), "policyRevision": "credits-1", "tariffRevision": "credits-1",
            "approvedRates": settings["usdPerMillionTokens"], "approvedDailyNanoUsd": settings["dailyNanoUsd"],
            "approvedMonthlyNanoUsd": settings["monthlyNanoUsd"]}


def ask_local_budget(ask, terminal, settings, model, end):
    try:
        granted = local_budget(end, settings["monthlyNanoUsd"])
    except ValueError:
        sys.exit("The end date must be a future UTC day, as YYYY-MM-DD, at most 31 days away. Nothing was stored.")
    rates = settings["usdPerMillionTokens"]
    print(f"""
Local budget for {model}, in this gateway only:
  up to USD {usd(settings['dailyNanoUsd'])} a day, USD {usd(settings['monthlyNanoUsd'])} a month and USD {usd(granted['limitNanoUsd'])} in total
  ends at {end} 00:00 UTC and does not renew
  priced at USD {rates['input']} input and USD {rates['output']} output per million tokens
The credit's balance, dates and real charge stay unknown. Other use is not seen, and OpenAI may charge
after the credits run out. Approving again before the end keeps what was already used.
""", file=sys.stderr)
    if ask(terminal, "Are the current standard prices these or lower, and do you approve this budget? (type YES): ") != "YES":
        sys.exit("Cancelled. Nothing was stored.")
    return {**granted, **approved_terms(settings)}


def ask_authorization(ask, terminal, settings, model, end=None):
    if end is not None:
        return ask_local_budget(ask, terminal, settings, model, end)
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
    until = datetime.fromtimestamp(granted["validUntil"] / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M UTC")
    if ask(terminal, f"Approve a cumulative local cap of USD {usd(granted['limitNanoUsd'])} until {until}? External use is not seen, "
                     "and OpenAI may charge after the credits run out. (type YES): ") != "YES":
        sys.exit("Cancelled. Nothing was stored.")
    return {**granted, **approved_terms(settings)}


def issuance_file(ask, terminal, home):
    """The file saved by credits_key.py, when there is exactly one."""
    found = sorted(home.glob("piporouter-credits-issuance.*/service-account.json"))
    if len(found) == 1:
        print(f"Issuance file: {found[0]}", file=sys.stderr)
        return found[0]
    return Path(ask(terminal, "Private file with the original service-account issuance: ")).expanduser()


def main():
    root = Path(__file__).resolve().parent
    arguments = sys.argv[1:]
    renewing = arguments[:1] == ["--renew"]
    if len(arguments) not in ((1, 2) if renewing else (0, 3)):
        sys.exit("Usage: provision_credits.py [DAILY_USD MONTHLY_USD YYYY-MM-DD] | --renew [YYYY-MM-DD]")
    end = arguments[-1] if len(arguments) > 1 else None
    all_settings = json.loads((root / "runtime/settings.json").read_text())
    settings = all_settings["openaiCredits"]
    common = provisioning()
    model = settings["model"].removeprefix("openai-credits/")
    if renewing:
        with open("/dev/tty", "r") as terminal:
            json.dump(ask_authorization(common.ask, terminal, settings, model, end), sys.stdout)
        return

    if not common.MODEL.fullmatch(model):
        sys.exit("Invalid model.")
    if end is not None:
        try:
            daily, monthly = map(nano_usd, arguments[:2])
            if daily > monthly:
                raise ValueError("limits")
        except (ValueError, ArithmeticError):
            sys.exit("Enter the daily and monthly limits in USD, the daily one not above the monthly one. Nothing was stored.")
        settings = {**settings, "dailyNanoUsd": str(daily), "monthlyNanoUsd": str(monthly)}
    try:
        personal = personal_scope(root / "runtime/openai/db/data.sqlite")
    except (OSError, ValueError, sqlite3.Error):
        sys.exit("The personal OpenAI store could not be read, so the two organizations cannot be told apart. Nothing was stored.")
    rates = settings["usdPerMillionTokens"]
    if not personal:
        sys.exit("The personal OpenAI lane must be provisioned first. Nothing was stored.")
    try:
        with open("/dev/tty", "r") as terminal:
            path = issuance_file(common.ask, terminal, Path.home())
            if not path.is_file() or stat.S_IMODE(path.stat().st_mode) & 0o077:
                raise ValueError("private file required")
            issued = json.loads(path.read_text())
            with warnings.catch_warnings():
                warnings.simplefilter("error", getpass.GetPassWarning)
                admin_key = getpass.getpass("Admin API key of the second organization (read-only, not stored): ")
            if not admin_key or re.search(r"\s", admin_key):
                raise ValueError("admin key required")
            try:
                organization, project = locate(admin_key, issued, personal)
                key = verify_issued_key(issued, organization, project, admin_key, common.read_object, common.verify_project_key)
            finally:
                del admin_key
            print(f"Verified by OpenAI: organization {organization}, project {project}.", file=sys.stderr)
            granted = ask_authorization(common.ask, terminal, settings, model, end)
        credential = key["value"]
        common.read_object("/models", personal["credential"], expected_organization=personal["organization"])
        if credential == personal["credential"] or common.read_object(
                f"/models/{model}", credential, expected_organization=organization).get("id") != model:
            raise ValueError("model or credential scope unverified")
    except PermissionError:
        sys.exit("The issuance file is not readable, or this Admin key belongs to the personal organization. Nothing was stored.")
    except (OSError, ValueError, KeyError, AttributeError, TypeError, getpass.GetPassWarning):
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
