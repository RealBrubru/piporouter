"""Guided setup of one OpenAI resource. It asks for the keys here and writes the provisioning document only to the pipe.

openai                                            the personal organization, under its daily allowance
openai-credits DAILY_USD MONTHLY_USD YYYY-MM-DD   the API credits of a second organization, under a local budget

OpenAI names the organization, the project and the key. The approval is the last question when the key
exists. When a key must be created, the same approval covers it, and it is created only after that.
"""
import getpass
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import warnings

import inventory
import provision_credits as credits

common = credits.provisioning()
LISTING = "openai-project-key-listing-v1"
NAMES = {"openai": "piporouter-daily", "openai-credits": "piporouter-credits"}
Refusal = credits.Refusal


def say(text):
    print(text, file=sys.stderr, flush=True)


def secret(question, optional=False):
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            value = getpass.getpass(question).strip()
    except getpass.GetPassWarning:
        raise Refusal("Keys can only be typed in an interactive terminal.") from None
    if (not value and not optional) or re.search(r"\s", value):
        raise Refusal("The key is empty or has spaces.")
    return value


def organization_of(admin_key, ask_id):
    """The organization of the Admin key. What is typed is only a suggestion: OpenAI must accept the key for it."""
    try:
        found = credits.request("/organization", admin_key, doing="reading the organization with the Admin key").get("id")
    except credits.ProviderRefusal as refusal:
        # A restricted Admin key can lack this permission and still read projects.
        if refusal.status not in (403, 404):
            raise
        found = ask_id()
    if not re.fullmatch(r"org-[A-Za-z0-9]{1,100}", str(found)):
        raise Refusal("The organization ID starts with org-. It is in the OpenAI organization settings.")
    return found


def matches(masked, value):
    """Whether a masked key, such as sk-abc...wxyz, can be this one."""
    parts = re.fullmatch(r"([A-Za-z0-9_-]{3,})(?:[.*]{2,}|\u2026)([A-Za-z0-9_-]{3,})", str(masked))
    return bool(parts) and len(value) > len(parts[1]) + len(parts[2]) and value.startswith(parts[1]) and value.endswith(parts[2])


def from_listing(value, listed):
    """The issuance fields of an existing key, from the only record of the organization that matches it."""
    found = [(project, key) for project, key in listed if matches(key.get("redacted_value"), value)]
    if len(found) != 1:
        raise Refusal("This key could not be tied to exactly one key of this organization's active projects. Run the command "
                      "again and press Enter at this question to create a dedicated one.")
    project, key = found[0]
    owner = key.get("owner") or {}
    if owner.get("type") != "service_account":
        raise Refusal("This key belongs to a person, not to a service account, so it can stop working with that person's "
                      "access. Run the command again and press Enter at this question to create a dedicated one.")
    return project, {"object": "organization.project.service_account", "id": (owner.get("service_account") or {}).get("id"),
                     "api_key": {"object": "organization.project.service_account.api_key", "id": key.get("id"),
                                 "created_at": key.get("created_at"), "value": value}}


def saved_key(files, listed):
    """An earlier creation response whose key this organization still lists. The newest one."""
    known, found = {key.get("id"): project for project, key in listed if key.get("status", "active") == "active"}, []
    for path in files:
        try:
            issued = credits.read_issuance(path)
        except Refusal:
            continue
        if issued["api_key"]["id"] in known:
            found.append((issued["api_key"]["created_at"], path, issued))
    if not found:
        return None
    _created, path, issued = max(found, key=lambda item: item[0])
    say(f"Using the key already created in {path}.")
    return known[issued["api_key"]["id"]], issued


def choose_project(terminal, projects):
    if not projects:
        raise Refusal("This organization has no active project that can be used. Create one at OpenAI first.")
    if len(projects) == 1:
        return projects[0]
    for number, item in enumerate(projects, 1):
        say(f"  {number}. {str(item.get('name'))[:80]!r}")
    answer = common.ask(terminal, "Number of the project for the new key: ")
    if not re.fullmatch(r"[1-9][0-9]{0,3}", answer) or int(answer) > len(projects):
        raise Refusal("No project was chosen.")
    return projects[int(answer) - 1]


def create_key(admin_key, organization, project, name, target):
    """One creation request. Its answer is private and on disk before anything else can fail."""
    with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as output:
        try:
            issued = credits.request(f"/organization/projects/{project}/service_accounts", admin_key, doing="creating the dedicated key",
                                     organization=organization, body={"name": name})
        except credits.ProviderRefusal as refusal:
            target.unlink()
            if refusal.status is not None and refusal.status < 500:
                raise
            raise Refusal(f"{refusal} The creation could not be confirmed. Run the same command again later: it says whether {name} "
                          "already exists there.") from None
        json.dump(issued, output)
        output.flush()
        os.fsync(output.fileno())
    return credits.read_issuance(target)


def verify(issued, organization, project, admin_key, model):
    key = credits.verify_issued_key(issued, organization, project, admin_key)
    credits.verify_model(key["value"], organization, model)
    return key


def approve_daily(terminal, settings, model):
    cap, margin = settings["localCap"], settings["safetyMargin"]
    say(f"""
Daily allowance for {model}, in this gateway only:
  up to {cap:,} tokens a UTC day, less a safety margin of {margin:.0%}
  nominal allowance of the organization: {settings['nominalTokens']:,} tokens a day
By approving, you confirm that:
  - the OpenAI data sharing page shows this organization as eligible for complimentary daily tokens, and this
    project shares its inputs and outputs with OpenAI
  - the cap is an estimate. It is not OpenAI's balance, and OpenAI can still charge this account
  - usage by other keys that OpenAI has not reported yet is not seen
""")
    if common.ask(terminal, "Do you approve? (type YES): ") != "YES":
        sys.exit("Cancelled. Nothing was created or stored.")


def main():
    resource, *arguments = sys.argv[1:] or [""]
    if resource not in NAMES or len(arguments) != (3 if resource == "openai-credits" else 0):
        sys.exit("Usage: setup_resource.py openai | openai-credits DAILY_USD MONTHLY_USD YYYY-MM-DD")
    root, paid = Path(__file__).resolve().parent, resource == "openai-credits"
    everything = json.loads((root / "runtime/settings.json").read_text())
    settings, target = everything["openaiCredits" if paid else "openai"], root / f"runtime/.issued-{resource}.json"
    model = settings["model"].removeprefix(resource + "/")
    if not common.MODEL.fullmatch(model):
        sys.exit("Invalid model. Nothing was stored.")
    personal, creating = None, False
    try:
        if paid:
            settings = credits.with_limits(settings, *arguments)
            try:
                personal = credits.personal_scope(root / "runtime/openai/db/data.sqlite")
            except (OSError, ValueError, sqlite3.Error):
                raise Refusal("The personal OpenAI resource could not be read, so the two organizations cannot be told apart.") from None
            if personal and not credits.belongs("/models", personal["credential"], personal["organization"], doing="checking the key of the personal resource"):
                raise Refusal("The key of the personal resource does not belong to its registered organization.")
            if not personal:
                raise Refusal("Set up the personal OpenAI resource first: ./manage setup openai.")
        observed = inventory.collect(everything["openai"])
        if not observed["complete"]:
            raise Refusal("The list of keys used by your other PipoRouter could not be read: " + observed["problem"])

        with open("/dev/tty", "r") as terminal:
            say("You need an Admin key of the " + ("second" if paid else "personal") + " organization. An owner creates it at\n"
                "https://platform.openai.com/settings/organization/admin-keys. It is used now and never stored.")
            admin_key = secret("Admin key (not shown while you type): ")
            organization = organization_of(admin_key, lambda: common.ask(terminal, "Organization ID (org-...), from the OpenAI organization settings: "))
            if paid and organization == personal["organization"]:
                raise Refusal("This Admin key belongs to the personal organization. Use one of the second organization.")
            projects = credits.inspect(admin_key, personal or {"project": None}, organization)
            listed = [(item["id"], key) for item in projects for key in credits.keys_of(admin_key, item["id"], organization)]
            say(f"Organization confirmed by OpenAI: {organization}, with {len(projects)} active project(s).")

            method = credits.ISSUANCE if paid else common.SCOPE_CHECK
            found = saved_key([target, *Path.home().glob("piporouter-*issuance.*/service-account.json")], listed)
            if not found:
                typed = secret("Paste an existing key that only this gateway uses, or press Enter to create one: ", optional=True)
                if typed:
                    found, method = from_listing(typed, listed), LISTING
            if found:
                project, issued = found
                if inventory.fingerprint(issued["api_key"]["value"]) in observed["fingerprints"]:
                    raise Refusal("This key is also registered in another PipoRouter. Remove it there, or create a dedicated one.")
                key = verify(issued, organization, project, admin_key, model)
                say(f"Key confirmed by OpenAI in project {project}.")
            else:
                chosen = choose_project(terminal, projects)
                project, name, creating = chosen["id"], NAMES[resource], True
                if any(((item.get("owner") or {}).get("service_account") or {}).get("name") == name
                       for owner, item in listed if owner == project):
                    say(f"\nA service account named {name} already exists there. Its key cannot be read again, so a new one is needed.\n"
                        "You can remove the earlier one at OpenAI if nothing uses it.")
                say(f"\nYour approval below also creates one service account, {name}, with its key, in the existing project\n"
                    f"{str(chosen.get('name'))[:80]!r} ({project}). Nothing is created without it.")

            if paid:
                granted = credits.ask_local_budget(common.ask, terminal, settings, model, arguments[2])
            else:
                approve_daily(terminal, settings, model)
            if creating:
                issued = create_key(admin_key, organization, project, name, target)
                say("Dedicated key created. Checking it.")
                key = verify(issued, organization, project, admin_key, model)
            del admin_key

        local_key = (root / "runtime/client.key").read_text().strip()
        if paid:
            result = credits.document(settings, local_key, model, organization, project, issued["id"], key, observed, granted, method)
        else:
            start = int(time.time()) // 86400 * 86400000
            try:
                # A key created now has no earlier use.
                used = 0 if creating else sum(map(int, common.earlier_usage(settings, key["value"], start).values()))
            except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
                raise Refusal("An earlier protected store in previousStores does not match this key, is in use or has unresolved submissions.") from None
            result = common.document(settings, local_key, model, organization, project, issued["id"], key, observed, start, used, method)
    except Refusal as refusal:
        sys.exit(f"{refusal} The resource was not set up." + (
            " A dedicated key may exist at OpenAI. Run the same command again: it finds the key if it was saved." if creating and target.exists() else ""))
    except OSError:
        sys.exit("Run this command in an interactive terminal. The resource was not set up.")
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    main()
