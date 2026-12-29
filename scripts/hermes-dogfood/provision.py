"""Read the dedicated credential from the owner's terminal; write only to the provisioning pipe."""
import getpass
import json
from pathlib import Path
import re
import sys

root = Path(__file__).resolve().parent
with open("/dev/tty", "r") as terminal:
    print("Confirm a dedicated OpenRouter key for permanent use and the approved exact free route (type YES): ",
          end="", file=sys.stderr, flush=True)
    if terminal.readline().strip() != "YES":
        sys.exit("Provisioning cancelled.")
    credential = getpass.getpass("Dedicated OpenRouter API key: ").strip()
if not re.fullmatch(r"sk-or-v1-[A-Za-z0-9_-]+", credential):
    sys.exit("An OpenRouter API key is required.")
settings = json.loads((root / "runtime/settings.json").read_text())
local_key = (root / "runtime/client.key").read_text().strip()
daily_limit = settings.get("dailySubmissionLimit")
if type(daily_limit) is not int or not 1 <= daily_limit <= 100000:
    sys.exit("Set dailySubmissionLimit (1 to 100000) in runtime/settings.json before provisioning.")
rates = {category: "0" for category in ("input", "cachedInput", "cacheWrite", "output", "reasoning")}
json.dump({
    "provider": "openrouter", "model": "nvidia/nemotron-3.5-lightning:free", "localApiKey": local_key,
    "allowColdStart": True, "strategy": "priority_order", "dailySubmissionLimit": daily_limit,
    "policy": {"name": "Hermes dogfood", "scopeId": "hermes-dogfood", "revision": "v1", "mode": "fixed_daily",
               "timeZone": "UTC", "currency": "USD", "dailyLimit": settings["dailyNanoUsd"],
               "monthlyLimit": settings["monthlyNanoUsd"], "eligibleWeekdays": list(range(7)),
               "zeroAdditionalChargesRequired": False},
    "tariff": {"revision": "nvidia-zero-v1", "currency": "USD", "priceKind": "standard", "rates": rates},
    "connections": [{"providerApiKey": credential, "acceptLiveSpend": True, "acceptanceVersion": "estimated-spend-live-v1",
                     "profile": {"inputPaddingPercent": 120, "maxBodyBytes": settings["bodyBytes"],
                                 "maxCompletionTokens": settings["maxCompletionTokens"]},
                     "route": {"endpoint": "nvidia/nvfp4", "noByok": True, "noPrivateRouting": True, "revision": "nvidia-nvfp4-v1"}}]
}, sys.stdout)
