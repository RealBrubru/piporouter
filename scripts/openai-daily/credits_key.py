"""Prepare the second OpenAI organization for provision-openai-credits.

check: read-only. Names the organization and its active projects, and proves that the Admin key can read project keys.
issue: creates ONE service account, with its key, in an existing project. Never creates a project. Needs the owner's approval.
The Admin key is typed without echo and never stored. No request here is an inference.
"""
import getpass
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import warnings

import provision_credits as credits

NAME = "piporouter-credits"
common = credits.provisioning()


def issue(admin_key, organization, project, folder, send=credits.request, read=None):
    """One creation request. The answer is stored privately before anything else can fail."""
    directory = Path(tempfile.mkdtemp(prefix="piporouter-credits-issuance.", dir=folder))
    target = directory / "service-account.json"
    # Opened first: a full disk or a wrong folder must fail before a key exists.
    with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as output:
        issued, owner = send(f"/organization/projects/{project}/service_accounts", admin_key, {"name": NAME})
        json.dump(issued, output)
        output.flush()
        os.fsync(output.fileno())
    print("Private issuance file: " + str(target), file=sys.stderr)
    if owner != organization:
        raise ValueError("organization")
    credits.verify_issued_key(issued, organization, project, admin_key, read or common.read_object, common.verify_project_key)
    return target


def choose(terminal, projects):
    for number, item in enumerate(projects, 1):
        print(f"  {number}. {str(item.get('name'))[:80]!r}  {item['id']}", file=sys.stderr)
    answer = common.ask(terminal, "Number of the existing project to use: ")
    if not re.fullmatch(r"[1-9][0-9]{0,3}", answer) or int(answer) > len(projects):
        sys.exit("No project chosen. Nothing was created.")
    return projects[int(answer) - 1]["id"]


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ("check", "issue"):
        sys.exit("Usage: credits_key.py {check|issue} INSTANCE")
    issuing = sys.argv[1] == "issue"
    try:
        personal = credits.personal_scope(Path(sys.argv[2]).resolve() / "runtime/openai/db/data.sqlite")
    except (OSError, ValueError, sqlite3.Error):
        personal = None
    if not personal:
        sys.exit("The personal OpenAI store could not be read, so the two organizations cannot be told apart. Nothing was sent.")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            admin_key = getpass.getpass("Admin API key of the second organization (not stored): ")
    except getpass.GetPassWarning:
        admin_key = ""
    if not admin_key or re.search(r"\s", admin_key):
        sys.exit("An Admin API key is required. Nothing was sent.")
    try:
        organization, projects = credits.inspect(admin_key, personal)
        if not projects:
            sys.exit("This organization has no other active project. Nothing was created.")
        print("Organization ID: " + organization, file=sys.stderr)
        with open("/dev/tty", "r") as terminal:
            project = choose(terminal, projects)
            keys = credits.keys_of(admin_key, organization, project)
            service = sum((key.get("owner") or {}).get("type") == "service_account" for key in keys)
            print(f"Project ID: {project}\nKeys in this project: {len(keys)}, {service} of service accounts. "
                  "The Admin key can read them.", file=sys.stderr)
            if any(((key.get("owner") or {}).get("service_account") or {}).get("name") == NAME for key in keys):
                print(f"A service account named {NAME} already exists here. Look for its private issuance file first.", file=sys.stderr)
                if issuing:
                    sys.exit("Nothing was created.")
            if not issuing:
                return
            if common.ask(terminal, f"Create the service account {NAME} and its key in this project? (type CREATE): ") != "CREATE":
                sys.exit("Cancelled. Nothing was created.")
    except PermissionError:
        sys.exit("This Admin key belongs to the personal organization. Nothing was created.")
    except (OSError, ValueError, AttributeError, TypeError):
        sys.exit("OpenAI did not confirm the organization, its projects or read access to project keys. Nothing was created.")
    try:
        issue(admin_key, organization, project, Path.home())
    except (OSError, ValueError, AttributeError, TypeError):
        sys.exit("The creation could not be confirmed. A service account may exist. Do not run this again: check the project in the "
                 f"OpenAI dashboard for {NAME} and keep any private issuance file.")
    print("Created and verified. ./manage provision-openai-credits finds the file above.", file=sys.stderr)


if __name__ == "__main__":
    main()
