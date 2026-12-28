#!/usr/bin/env python3
import json
import os
import re
import sys
import tempfile
import time
from decimal import Decimal
from pathlib import Path

ORGANIZATION_ID = re.compile(r"[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}")
WORKSPACE_ID = re.compile(r"wrkspc_[a-zA-Z0-9]{1,80}")
BALANCE = re.compile(r"[0-9]{1,18}(?:[.,][0-9]{1,9})?")
ROOT = Path(__file__).resolve().parent


def ask(source, tty, prompt):
    tty.write(prompt)
    tty.flush()
    answer = source.readline()
    if not answer:
        raise EOFError
    return answer.strip()


def confirm_identity(source, tty, label, suggested, pattern):
    if suggested and ask(source, tty, f"Use {label} {suggested}? [y/N] ").lower() == "y":
        return suggested
    entered = ask(source, tty, f"Enter {label}: ")
    if not pattern.fullmatch(entered):
        sys.exit(f"Invalid {label}. Funding was not confirmed.")
    return entered


def read_suggestions():
    path = ROOT / "funding-identity-suggestions.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None, None
    except (OSError, ValueError):
        sys.exit("Cannot read the private identity suggestions.")
    organization = data.get("organizationId") if isinstance(data, dict) else None
    workspace = data.get("workspaceId") if isinstance(data, dict) else None
    if not isinstance(organization, str) or not ORGANIZATION_ID.fullmatch(organization):
        sys.exit("Invalid organization in the private identity suggestions.")
    if workspace is not None and (not isinstance(workspace, str) or not WORKSPACE_ID.fullmatch(workspace)):
        sys.exit("Invalid workspace in the private identity suggestions.")
    return organization, workspace


def collect_confirmation():
    try:
        source = open("/dev/tty", encoding="utf-8")
        try:
            tty = open("/dev/tty", "w", encoding="utf-8")
        except OSError:
            source.close()
            raise
    except OSError:
        sys.exit("Open a private interactive terminal and run ./confirm-funding.")
    with source, tty:
        if not source.isatty() or not tty.isatty():
            sys.exit("Open a private interactive terminal and run ./confirm-funding.")
        organization_default, workspace_default = read_suggestions()
        organization = confirm_identity(source, tty, "Claude Console organization UUID",
                                        organization_default, ORGANIZATION_ID)
        workspace = confirm_identity(source, tty, "workspace ID", workspace_default, WORKSPACE_ID)
        amount = ask(source, tty, "Current prepaid Claude API balance in USD (e.g. 5 or 5,00): ")
        if not BALANCE.fullmatch(amount) or Decimal(amount.replace(",", ".")) < 5:
            sys.exit("The prepaid Claude API balance must be at least USD 5.")
        if ask(source, tty, "Confirm these are prepaid Claude API credits and Console auto-reload is OFF? [y/N] ").lower() != "y":
            sys.exit("Funding was not confirmed. Verify prepaid API credits and Console auto-reload in Billing.")
    return {
        "organizationId": organization,
        "workspaceId": workspace,
        "balanceNanoUsd": str(int(Decimal(amount.replace(",", ".")).scaleb(9))),
        "billingMode": "prepaid",
        "autoReload": False,
        "confirmedAt": time.time_ns() // 1_000_000,
        "source": "administrator_manual_console_billing_confirmation",
    }


def main():
    try:
        payload = collect_confirmation()
    except (EOFError, KeyboardInterrupt):
        sys.exit("\nFunding confirmation canceled.")
    except (OSError, UnicodeError):
        sys.exit("Could not read funding confirmation from the terminal.")
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=ROOT, mode="w", encoding="utf-8", delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(payload, handle, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, ROOT / "funding-confirmation.json")
    except OSError:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
        sys.exit("Could not save the private funding confirmation.")
    print("Private Console funding snapshot recorded for 15 minutes.")


if __name__ == "__main__":
    main()
