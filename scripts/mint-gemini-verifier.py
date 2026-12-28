#!/usr/bin/env python3
"""Mint a read-only verifier token using the operator's separate gcloud login."""
import json
import os
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

def mint(project, directory, gcloud):
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", project):
        raise ValueError("Invalid dedicated project ID")
    info = directory.lstat()
    if not directory.is_dir() or directory.is_symlink() or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Private destination required")
    address = f"piporouter-gemini-verifier@{project}.iam.gserviceaccount.com"
    bearer = subprocess.check_output([gcloud, "auth", "print-access-token"], text=True, timeout=20).strip()
    url = f"https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/{address}:generateAccessToken"
    payload = {"lifetime": "900s", "scope": [
        "https://www.googleapis.com/auth/cloud-platform.read-only",
        "https://www.googleapis.com/auth/cloud-billing.readonly",
        "https://www.googleapis.com/auth/iam",
    ]}
    request = urllib.request.Request(url, data=json.dumps(payload).encode(),
        headers={"Authorization": f"Bearer {bearer}", "Content-Type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=10) as response:
        result = json.load(response)
    expiry = datetime.fromisoformat(result["expireTime"].replace("Z", "+00:00"))
    if not 0 < (expiry - datetime.now(timezone.utc)).total_seconds() <= 960:
        raise ValueError("Invalid token lifetime")
    token = result["accessToken"]
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_.~+/=-]{8,4096}", token):
        raise ValueError("Invalid verifier token")
    fd, name = tempfile.mkstemp(dir=directory, prefix=".verifier.")
    temporary = Path(name)
    try:
        with os.fdopen(fd, "w") as stream:
            stream.write(token + "\n")
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(directory / "gemini-verifier-token")
    finally:
        temporary.unlink(missing_ok=True)
    print(json.dumps({"state": "renewed", "expiresAt": expiry.isoformat()}))

if __name__ == "__main__":
    if len(sys.argv) != 4:
        raise SystemExit("Usage: mint-gemini-verifier.py PROJECT_ID PRIVATE_DIRECTORY GCLOUD")
    try:
        mint(sys.argv[1], Path(sys.argv[2]), sys.argv[3])
    except urllib.error.HTTPError as error:
        raise SystemExit(f"Verifier renewal failed (HTTP {error.code}). No token was replaced.")
    except (OSError, KeyError, ValueError, TypeError, subprocess.SubprocessError):
        raise SystemExit("Verifier renewal failed. No token was replaced.")
