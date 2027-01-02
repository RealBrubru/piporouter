"""Exercise the installed preview through its real loopback port."""
from http.cookiejar import CookieJar
import json
import os
from pathlib import Path
import sys
from urllib.error import HTTPError
from urllib.request import HTTPCookieProcessor, ProxyHandler, Request, build_opener

install_dir, port, phase = sys.argv[1:]
base = f"http://127.0.0.1:{port}"
client = build_opener(ProxyHandler({}), HTTPCookieProcessor(CookieJar()))
password = next(line.partition("=")[2] for line in (Path(install_dir) / "runtime.env").read_text().splitlines()
                if line.startswith("INITIAL_PASSWORD="))


def call(path, expected, data=None, key=None, protected_mode=None):
    payload = json.dumps(data).encode() if data is not None else None
    headers = {"Content-Type": "application/json"} if payload is not None else {}
    if key is not None:
        headers["Authorization"] = f"Bearer {key}"
    try:
        response = client.open(Request(base + path, data=payload, headers=headers), timeout=10)
    except HTTPError as error:
        response = error
    with response:
        if response.status != expected:
            raise SystemExit(f"{phase}: {path} returned HTTP {response.status}, expected {expected}.")
        assert response.headers.get("X-PipoRouter-Protected-Mode") == protected_mode
        return json.load(response)


assert call("/api/health", 200)["ok"]
call("/api/quota/organizations", 401)
call("/api/auth/login", 200, {"password": password})
call("/api/quota/organizations", 200)
call("/api/v1/chat/completions", 401, {"model": "openai/gpt-5.4-nano", "messages": []})
if phase == "initial":
    call("/api/keys", 201, {"name": "CI persistence fixture",
                            "connectionPolicy": {"mode": "restricted", "connectionIds": []}})
keys = call("/api/keys", 200)["keys"]
assert sum(key["name"] == "CI persistence fixture" for key in keys) == 1
if os.environ.get("PREVIEW_RELEASE") in {"0.1.0-preview.4", "0.1.0-preview.5", "0.1.0-preview.7"}:
    ordinary = next(key["key"] for key in keys if key["name"] == "CI persistence fixture")
    request = {"model": "openai/gpt-5.4-nano", "messages": [{"role": "user", "content": "fixture"}],
               "max_completion_tokens": 32}
    call("/api/v1/models", 200, key=ordinary)
    # The conventional fixture has no permitted connection or provider credential.
    call("/api/v1/chat/completions", 403, request, key=ordinary)
    protected = "pr-protected-" + "a" * 64
    call("/api/v1/chat/completions", 503, request, key=protected, protected_mode="unavailable")
    call("/api/v1/responses", 403, request, key=protected, protected_mode="unavailable")
print(f"{phase}: host loopback health, administrative login, inference authentication, and fixture passed.")
