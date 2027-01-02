"""Guided setup of one OpenAI resource. It asks for the keys here and writes the provisioning document only to the pipe.

openai                                            the personal organization, under its daily allowance
openai-credits DAILY_USD MONTHLY_USD YYYY-MM-DD   the API credits of a second organization, under a local budget

OpenAI names the organization, the project and the key. A key is accepted only with its original creation
response: one already on this host, or the answer to a creation that the same single approval covers.
"""
import getpass
import json
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import subprocess
import sys
import time
import warnings

import inventory
import provision_credits as credits
import stores

common = credits.provisioning()
PENDING = "piporouter.pending_service_account"
# How long a creation without an answer may take to appear in the listing. OpenAI documents no limit.
SETTLING = 900
NAMES = {"openai": "piporouter-daily", "openai-credits": "piporouter-credits"}
Refusal = credits.Refusal


def say(text):
    print(text, file=sys.stderr, flush=True)


def secret(question):
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            value = getpass.getpass(question).strip()
    except getpass.GetPassWarning:
        raise Refusal("Keys can only be typed in an interactive terminal.") from None
    if not value or re.search(r"\s", value):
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


def own_file(path):
    """A private JSON file of this user, never through a link. None when nothing is there."""
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    except OSError:
        raise Refusal(f"{path} is not a private file of this setup. Move it away and run the command again.") from None
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077 or info.st_nlink != 1:
            raise ValueError("not private")
        value = json.loads(os.read(descriptor, 1_000_000))
        return value if isinstance(value, dict) and value.get("object") == PENDING else credits.checked_issuance(value)
    except (OSError, ValueError):
        raise Refusal(f"{path} is not a private file with a key created by this setup. Nothing was overwritten. Move it away "
                      "and run the command again.") from None
    finally:
        os.close(descriptor)


def check_pending(pending, admin_key, organization, target):
    """An earlier creation request without an answer. Another one is allowed only when that one surely left nothing."""
    if pending.get("organization") != organization:
        raise Refusal(f"An earlier setup may have created a key in organization {pending.get('organization')}. Use its Admin key, or move "
                      f"{target} away after you check that organization.")
    project, name = pending.get("project"), pending.get("name")
    accounts = credits.every(f"/organization/projects/{project}/service_accounts", admin_key,
                             doing="checking the earlier creation of a key", organization=organization)
    if any(item.get("name") == name for item in accounts):
        raise Refusal(f"An earlier setup created the service account {name} in project {project}, but its key never arrived here and "
                      "cannot be read again. Delete that service account at OpenAI, then run the command again.")
    wait = pending.get("requestedAt", 0) + SETTLING - int(time.time())
    if wait > 0:
        raise Refusal(f"OpenAI did not confirm the earlier creation of {name}, and it may still appear. Run the command again in "
                      f"{wait // 60 + 1} minutes. No other key was requested.")
    target.unlink()


def holds(path, credential):
    """The OpenAI keys of an earlier protected store: only this one when the store has it."""
    database = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True, timeout=2)
    try:
        keys = {json.loads(text).get("apiKey") for (text,) in database.execute("SELECT data FROM providerConnections WHERE provider='openai'")}
    finally:
        database.close()
    return {credential} if credential in keys else keys


def earlier_records(settings, credential, start):
    """Tokens of this UTC day in the declared earlier stores, and whether one of them has this key.

    Every store must be closed, with all submissions measured, also when a new key is created: a new key never
    replaces the review of an earlier result.
    """
    used, known = {}, False
    try:
        for path in settings.get("previousStores", []):
            keys = holds(path, credential)
            if not keys:
                raise ValueError("no key")
            known = known or credential in keys
            for key in keys:
                for attempt, tokens in common.earlier_usage({"previousStores": [path]}, key, start).items():
                    if used.setdefault(attempt, tokens) != tokens:
                        raise ValueError("conflicting usage")
    except (OSError, ValueError, KeyError, TypeError, AttributeError, sqlite3.Error):
        raise Refusal("An earlier protected store in previousStores is unreadable, in use or has a submission without a measured "
                      "result. Review it there first.") from None
    return sum(map(int, used.values())), known


def saved_key(mine, target, folder, listed, settings, start, unchecked):
    """A key whose original creation response is on this host, as (project, issuance), when its earlier use is known.

    With an unchecked installation nothing shows that an earlier key is not registered there, so a new one is created.
    """
    active = {key.get("id"): (project, key) for project, key in listed if key.get("status", "active") == "active"}
    if mine:
        # The new dedicated key itself, from a setup that stopped before its last step. Its only copy is this private
        # file, never shown or published, so no ledger has used it and no installation could have received it.
        if mine["api_key"]["id"] not in active:
            raise Refusal(f"OpenAI does not list the key saved in {target} as active in this organization. If it was just created, run "
                          "the command again in a few minutes. If it was revoked or is from another organization, move the file away.")
        say("Using the key that an earlier setup created.")
        return active[mine["api_key"]["id"]][0], mine
    found = []
    for path in folder.glob("piporouter-*issuance.*/service-account.json"):
        try:
            issued = own_file(path)
        except Refusal:
            continue
        if issued and issued["api_key"]["id"] in active:
            found.append((issued["api_key"]["created_at"], path, issued))
    for _created, path, issued in sorted(found, key=lambda item: item[0], reverse=True):
        project, key = active[issued["api_key"]["id"]]
        # Absent is not the same as never used.
        if key.get("last_used_at", 0) is None or earlier_records(settings, issued["api_key"]["value"], start)[1]:
            if unchecked:
                say(f"The key created earlier, in {path}, is not reused: it may also be registered in an installation that was not\n"
                    f"checked ({', '.join(unchecked)}). A new dedicated key replaces it here.")
                return None
            say(f"Using the key created earlier, in {path}.")
            return project, issued
    if found:
        raise Refusal(f"The key in {found[0][1]} was already used, and the record of that use is not declared. Declare the database of "
                      "that installation in openai.previousStores. If that installation no longer exists, move the file away to "
                      "create a dedicated key.")
    return None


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


def write_private(descriptor, value):
    """Always the same size, so the space for the key is already reserved when it is requested."""
    data = json.dumps(value).encode().ljust(16_384)
    if os.pwrite(descriptor, data, 0) != len(data):
        raise OSError("incomplete write")
    os.fsync(descriptor)


def create_key(admin_key, organization, project, name, target):
    """One creation request. Its record is on disk before it is sent, and becomes the answer."""
    try:
        descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except OSError:
        raise Refusal(f"{target} could not be created as a new private file. No key was requested.") from None
    unsure = Refusal(f"OpenAI did not confirm the creation of the service account {name}. It may exist. Run the same command again later: "
                     "it checks that before it requests another key.")
    try:
        try:
            write_private(descriptor, {"object": PENDING, "organization": organization, "project": project, "name": name,
                                       "requestedAt": int(time.time())})
            folder = os.open(target.parent, os.O_RDONLY)
            try:
                os.fsync(folder)
            finally:
                os.close(folder)
        except OSError:
            target.unlink()
            raise Refusal(f"{target} could not be written. No key was requested.") from None
        try:
            issued = credits.request(f"/organization/projects/{project}/service_accounts", admin_key, doing="creating the dedicated key",
                                     organization=organization, body={"name": name})
        except credits.ProviderRefusal as refusal:
            # Only these answers say that nothing was created.
            if refusal.status in (400, 401, 403, 404, 422, 429):
                target.unlink()
                raise
            raise unsure from None
        try:
            credits.checked_issuance(issued)
            write_private(descriptor, issued)
        except (Refusal, OSError):
            raise unsure from None
        return issued
    finally:
        os.close(descriptor)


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
    personal, creating, issued = None, False, None
    try:
        mine = own_file(target)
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

        with open("/dev/tty", "r") as terminal:
            declared = everything["openai"].get("conventionalStores") or []
            if paid:
                # The list was fixed with the personal resource. The others are still checked for this key.
                try:
                    elsewhere, unchecked = stores.undeclared(say, declared)
                except (OSError, ValueError, KeyError, subprocess.SubprocessError):
                    raise Refusal("Docker did not answer, so the other PipoRouter installations could not be checked.") from None
            else:
                declared, (elsewhere, unchecked) = stores.choose(common.ask, say, terminal, declared, Refusal)
            observed = inventory.collect({**everything["openai"], "conventionalStores": declared})
            if not observed["complete"]:
                raise Refusal("The list of keys used by your other PipoRouter could not be read: " + observed["problem"])
            say("You need an Admin key of the " + ("second" if paid else "personal") + " organization. An owner creates it at\n"
                "https://platform.openai.com/settings/organization/admin-keys. It is used now and never stored.")
            admin_key = secret("Admin key (not shown while you type): ")
            organization = organization_of(admin_key, lambda: common.ask(terminal, "Organization ID (org-...), from the OpenAI organization settings: "))
            if paid and organization == personal["organization"]:
                raise Refusal("This Admin key belongs to the personal organization. Use one of the second organization.")
            projects = credits.inspect(admin_key, personal or {"project": None}, organization)
            listed = [(item["id"], key) for item in projects for key in credits.keys_of(admin_key, item["id"], organization)]
            say(f"Organization confirmed by OpenAI: {organization}, with {len(projects)} active project(s).")

            if mine and mine["object"] == PENDING:
                check_pending(mine, admin_key, organization, target)
                mine = None
            start = int(time.time()) // 86400 * 86400000
            # The declared earlier stores belong to the personal organization.
            records = {} if paid else settings
            found = saved_key(mine, target, Path.home(), listed, records, start, unchecked)
            used = earlier_records(records, found[1]["api_key"]["value"] if found else None, start)[0]
            if found:
                project, issued = found
                if inventory.fingerprint(issued["api_key"]["value"]) in {*observed["fingerprints"], *elsewhere}:
                    raise Refusal("This key is also registered in another PipoRouter. Remove it there, or move its file away to create a dedicated key.")
                key = verify(issued, organization, project, admin_key, model)
                say(f"Key confirmed by OpenAI in project {project}.")
            else:
                chosen = choose_project(terminal, projects)
                # A name of its own tells this request apart from any other one if its answer is lost.
                project, name, creating = chosen["id"], f"{NAMES[resource]}-{secrets.token_hex(3)}", True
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
            result = credits.document(settings, local_key, model, organization, project, issued["id"], key, observed, granted)
        else:
            result = common.document(settings, local_key, model, organization, project, issued["id"], key, observed, start, used)
            # The launcher moves this list to the settings together with the store.
            result["conventionalStores"] = declared
            if not any(row["organizationDigest"] == inventory.fingerprint(organization) for row in observed["usage"]):
                say("No usage report of this organization was found for today. Without one, the resource opens at the next UTC day.\n"
                    "The Quota Collector of one of these installations can report it before that.")
    except Refusal as refusal:
        sys.exit(f"{refusal} The resource was not set up." + (
            " The dedicated key was created and is kept. Run the same command again to use it." if creating and issued else ""))
    except OSError:
        sys.exit("Run this command in an interactive terminal. The resource was not set up.")
    json.dump(result, sys.stdout)


if __name__ == "__main__":
    main()
