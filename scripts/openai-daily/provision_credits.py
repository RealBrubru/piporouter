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
import urllib.error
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


class Refusal(ValueError):
    """A cause the operator can act on. Its text never holds a key."""


class ProviderRefusal(Refusal):
    def __init__(self, doing, status=None, code=None):
        self.status, self.code = status, code if re.fullmatch(r"[a-z_]{1,60}", str(code)) else None
        hint = {400: "", 401: " The key was not accepted: it may be mistyped, expired or revoked.",
                403: " The key does not have permission for this.", 404: " It was not found."}.get(status, " Try again in a few minutes.")
        super().__init__((f"OpenAI answered HTTP {status}{f' ({self.code})' if self.code else ''}" if status
                          else "OpenAI could not be reached or gave an unreadable answer") + f" while {doing}." + hint)


def request(path, bearer, *, doing, organization=None, project=None, body=None):
    """One JSON object from OpenAI.

    `organization` and `project` are checked by OpenAI itself, which refuses a key of any other one. The
    `openai-organization` header of an answer is not used: it carries a short name, not the organization ID.
    """
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), provisioning().NoRedirect())
    headers = {"Authorization": "Bearer " + bearer}
    if organization is not None:
        headers["OpenAI-Organization"] = organization
    if project is not None:
        headers["OpenAI-Project"] = project
    if body is not None:
        headers["Content-Type"] = "application/json"
    data = None if body is None else json.dumps(body).encode()
    try:
        with opener.open(urllib.request.Request(provisioning().ORIGIN + path, data=data, headers=headers), timeout=20) as response:
            result = json.load(response)
    except urllib.error.HTTPError as error:
        try:
            code = json.load(error)["error"]["code"]
        except (OSError, ValueError, KeyError, TypeError):
            code = None
        raise ProviderRefusal(doing, error.code, code) from None
    except (OSError, ValueError):
        raise ProviderRefusal(doing) from None
    if not isinstance(result, dict):
        raise ProviderRefusal(doing)
    return result


def every(path, bearer, *, doing, organization=None):
    """All pages of a listing."""
    items, after = [], None
    for _ in range(50):
        query = {"limit": 100, **({"after": after} if after else {})}
        page = request(path + "?" + urllib.parse.urlencode(query), bearer, doing=doing, organization=organization)
        if page.get("object") != "list" or not isinstance(page.get("data"), list):
            raise ProviderRefusal(doing)
        items += page["data"]
        if not page.get("has_more"):
            return items
        if not page.get("last_id") or page["last_id"] == after:
            break
        after = page["last_id"]
    raise ProviderRefusal(doing)


def belongs(path, key, organization, *, doing):
    """Whether OpenAI accepts the key for this organization ID. Any other refusal is not an answer."""
    try:
        request(path, key, doing=doing, organization=organization)
        return True
    except ProviderRefusal as refusal:
        if refusal.code == "mismatched_organization":
            return False
        raise


def organization_of(credential, personal, ask_id):
    """The organization ID of the dedicated key, confirmed by OpenAI and different from the personal one."""
    doing = "checking the organization of the dedicated key"
    if belongs("/models", credential, personal["organization"], doing=doing):
        raise Refusal("The dedicated key belongs to the personal organization. Use a key of the second one.")
    try:
        # Only a suggestion: what counts is the confirmation below.
        found = set(re.findall(r'"(org-[A-Za-z0-9]{1,100})"', json.dumps(request("/me", credential, doing=doing))))
    except ProviderRefusal:
        found = set()
    organization = found.pop() if len(found) == 1 else ask_id()
    if not re.fullmatch(r"org-[A-Za-z0-9]{1,100}", organization):
        raise Refusal("The organization ID starts with org-. It is in the OpenAI organization settings.")
    if not belongs("/models", credential, organization, doing=doing):
        raise Refusal(f"The dedicated key does not belong to organization {organization}.")
    return organization


def inspect(admin_key, personal, organization=None):
    """Active projects that the Admin key can read. Refuses a key of another organization than the expected one."""
    doing = "reading the projects with the Admin key"
    path = "/organization/projects"
    if organization is None:
        if belongs(path + "?limit=1", admin_key, personal["organization"], doing=doing):
            raise Refusal("This Admin key belongs to the personal organization. Use one of the second organization.")
    elif not belongs(path + "?limit=1", admin_key, organization, doing=doing):
        raise Refusal(f"This Admin key does not belong to organization {organization}, which owns the dedicated key.")
    return [item for item in every(path, admin_key, doing=doing, organization=organization) if item.get("status") == "active"
            and IDENTIFIER.fullmatch(str(item.get("id"))) and item["id"] != personal["project"]]


def keys_of(admin_key, project, organization=None):
    return every(f"/organization/projects/{project}/api_keys", admin_key, doing="reading the project keys with the Admin key", organization=organization)


def locate(admin_key, issued, personal, organization):
    """The one active project whose key list has the issued key, as OpenAI reports it."""
    key_id = issued["api_key"]["id"]
    found = [item["id"] for item in inspect(admin_key, personal, organization)
             if any(key.get("id") == key_id for key in keys_of(admin_key, item["id"], organization))]
    if len(found) != 1:
        raise Refusal("No active project of this organization lists the dedicated key. It may have been revoked, or its project archived.")
    return found[0]


def read_issuance(path):
    try:
        private = path.is_file() and not stat.S_IMODE(path.stat().st_mode) & 0o077
        issued = json.loads(path.read_text()) if private else None
    except (OSError, ValueError):
        private = issued = None
    if not private:
        raise Refusal(f"The issuance file {path} must exist, be JSON and be readable only by you (chmod 600).")
    return checked_issuance(issued)


def checked_issuance(issued):
    key = issued.get("api_key") if isinstance(issued, dict) else None
    ids = (issued.get("id"), key.get("id")) if isinstance(key, dict) else ()
    if (len(ids) != 2 or issued.get("object") != "organization.project.service_account"
            or not all(isinstance(value, str) and IDENTIFIER.fullmatch(value) for value in ids)
            or key.get("object") != "organization.project.service_account.api_key"
            or type(key.get("created_at")) is not int or not isinstance(key.get("value"), str)
            or not key["value"] or re.search(r"\s", key["value"])):
        raise Refusal("The issuance file is not the original response to the creation of a service account with its key.")
    return issued


def verify_issued_key(issued, organization, project, admin_key):
    """Active key metadata of the project, and the key itself accepted for that organization and project."""
    doing = "reading the dedicated key's metadata with the Admin key"
    try:
        key = provisioning().verify_project_key(issued, project, admin_key,
            read=lambda path, bearer: request(path, bearer, doing=doing, organization=organization))
    except Refusal:
        raise
    except (ValueError, KeyError, TypeError, AttributeError):
        raise Refusal("The project's record of the dedicated key does not match the issuance file, or the key is inactive or expired.") from None
    request("/models", key["value"], doing="confirming the project of the dedicated key", organization=organization, project=project)
    return key


def verify_model(credential, organization, model):
    try:
        found = request(f"/models/{model}", credential, doing=f"looking for the model {model}", organization=organization)
    except ProviderRefusal as refusal:
        if refusal.status not in (403, 404):
            raise
        found = {}
    if found.get("id") != model:
        raise Refusal(f"The dedicated key cannot use the model {model}. Allow it in the limits of its OpenAI project.")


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


def with_limits(settings, daily, monthly, end):
    """The settings with the limits typed by the owner. Checked before any key is asked for."""
    try:
        daily, monthly = nano_usd(daily), nano_usd(monthly)
        if daily > monthly:
            raise ValueError("limits")
    except (ValueError, ArithmeticError):
        raise Refusal("Enter the daily and monthly limits in USD, the daily one not above the monthly one.") from None
    try:
        local_budget(end, monthly)
    except ValueError:
        raise Refusal("The end date must be a future UTC day, as YYYY-MM-DD, at most 31 days away.") from None
    return {**settings, "dailyNanoUsd": str(daily), "monthlyNanoUsd": str(monthly)}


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


def ask_admin_key(question):
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            admin_key = getpass.getpass(question)
    except getpass.GetPassWarning:
        raise Refusal("The Admin key can only be typed in an interactive terminal.") from None
    if not admin_key or re.search(r"\s", admin_key):
        raise Refusal("The Admin key is empty or has spaces.")
    return admin_key


def issuance_file(ask, terminal, home):
    """The file saved by credits_key.py, when there is exactly one."""
    found = sorted(home.glob("piporouter-credits-issuance.*/service-account.json"))
    if len(found) == 1:
        print(f"Issuance file: {found[0]}", file=sys.stderr)
        return found[0]
    return Path(ask(terminal, "Private file with the original service-account issuance: ")).expanduser()


def document(settings, local_key, model, organization, project, service_account, key, observed, granted):
    """What budget-manager-pilot.mjs stores. `key` has the value and the metadata confirmed by OpenAI."""
    rates = settings["usdPerMillionTokens"]
    return {
        "model": model, "localApiKey": local_key, "provider": "openai",
        "strategy": "priority_order", "allowColdStart": True,
        "policy": {"scopeId": SCOPE, "mode": "fixed_daily", "revision": "credits-1", "currency": "USD",
                   "monthlyLimit": settings["monthlyNanoUsd"], "dailyLimit": settings["dailyNanoUsd"], "timeZone": "UTC",
                   "eligibleWeekdays": list(range(7)), "zeroAdditionalChargesRequired": False},
        # Usage does not report cache writes. One input rate keeps every measured cost complete and never below the real price.
        "tariff": {"revision": "credits-1", "currency": "USD", "priceKind": "standard",
                   "rates": {"input": rates["input"], "cachedInput": rates["input"], "cacheWrite": rates["input"],
                             "output": rates["output"], "reasoning": rates["output"]}},
        "connections": [{"providerApiKey": key["value"], "acceptLiveSpend": True, "acceptanceVersion": "estimated-spend-live-v1",
                         "profile": {"conversation": True, "reasoningEffort": settings["reasoningEffort"],
                                     "inputPaddingPercent": settings["inputPaddingPercent"], "maxBodyBytes": settings["bodyBytes"],
                                     "maxCompletionTokens": settings["maxCompletionTokens"]}}],
        "credits": {"authorization": granted, "credentialInventory": {"storeDigests": observed["storeDigests"]},
                    "identity": {"method": "openai-project-service-account-issuance-v1", "organizationId": organization, "projectId": project,
                                 "apiKeyId": key["id"], "serviceAccountId": service_account, "model": model,
                                 "credentialExpiresAt": None if key["expires_at"] is None else key["expires_at"] * 1000,
                                 "checkedAt": int(time.time() * 1000)}},
    }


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
            settings = with_limits(settings, *arguments)
        except Refusal as refusal:
            sys.exit(f"{refusal} Nothing was stored.")
    try:
        personal = personal_scope(root / "runtime/openai/db/data.sqlite")
    except (OSError, ValueError, sqlite3.Error):
        sys.exit("The personal OpenAI store could not be read, so the two organizations cannot be told apart. Nothing was stored.")
    if not personal:
        sys.exit("The personal OpenAI lane must be provisioned first. Nothing was stored.")
    try:
        with open("/dev/tty", "r") as terminal:
            issued = read_issuance(issuance_file(common.ask, terminal, Path.home()))
            credential = issued["api_key"]["value"]
            if not belongs("/models", personal["credential"], personal["organization"], doing="checking the key of the personal lane"):
                raise Refusal("The key of the personal lane does not belong to its registered organization.")
            organization = organization_of(credential, personal, lambda: common.ask(terminal, "ID of the second OpenAI organization (org-...): "))
            verify_model(credential, organization, model)
            observed = inventory.collect(all_settings["openai"])
            if not observed["complete"]:
                raise Refusal("No complete conventional inventory: " + observed["problem"])
            if inventory.fingerprint(credential) in observed["fingerprints"]:
                raise Refusal("The dedicated key is also registered in a conventional store. Remove it there first.")
            print(f"Dedicated key confirmed by OpenAI: organization {organization}, model {model}.", file=sys.stderr)
            admin_key = ask_admin_key("Admin API key of the second organization (read-only, not stored): ")
            try:
                project = locate(admin_key, issued, personal, organization)
                key = verify_issued_key(issued, organization, project, admin_key)
            finally:
                del admin_key
            print(f"Project confirmed by OpenAI: {project}.", file=sys.stderr)
            # Last question: after this answer only the store is written.
            granted = ask_authorization(common.ask, terminal, settings, model, end)
    except Refusal as refusal:
        sys.exit(f"{refusal} Nothing was stored.")
    except OSError:
        sys.exit("Run this command in an interactive terminal. Nothing was stored.")
    json.dump(document(settings, (root / "runtime/client.key").read_text().strip(), model, organization, project, issued["id"],
                       key, observed, granted), sys.stdout)


if __name__ == "__main__":
    main()
