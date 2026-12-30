"""Run the dedicated Hermes profile against its isolated PipoRouter route."""
import fcntl
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import urllib.error
import urllib.request

root = Path(__file__).resolve().parent
sys.path.insert(0, (root / "hermes-source").readlink().as_posix())
from run_agent import AIAgent
from agent import chat_completion_helpers, message_sanitization, turn_recovery, turn_truncation
from tools.registry import registry
from tools.toolsets import create_custom_toolset

port_file = root / "runtime/port"
port = int(port_file.read_text()) if port_file.exists() else 24146
production = f"http://127.0.0.1:{port}/v1"
endpoint = os.environ.get("DOGFOOD_TEST_URL", production)
settings_path = root / "runtime/settings.json"
if endpoint != production:
    settings_path = Path(os.environ.get("DOGFOOD_TEST_SETTINGS", settings_path))
settings = json.loads(settings_path.read_text())
arguments = sys.argv[1:]
# One gateway, port and key. The model selects the provider; each keeps its own conversation,
# so text written for one provider is never sent to the other.
lanes = {"--openai": ("openai", "conversation-openai.json", "openai"),
         "--openai-credits": ("openaiCredits", "conversation-openai-credits.json", "openai-credits")}
# In automatic mode the gateway names the resource for the first message of a conversation.
AUTOMATIC = "piporouter/auto"
automatic = "--auto" in arguments
chosen = [option for option in (*lanes, "--auto") if option in arguments]
if len(chosen) > 1:
    raise SystemExit("Choose one provider or --auto.")
conversation_name, provider = "conversation.json", "openrouter"
approved = {}
if automatic:
    arguments.remove("--auto")
    chosen = []
    conversation_name, provider = "conversation-auto.json", "piporouter"
    policy = settings.get("automatic") or {}
    approved = {name: policy.get("models", {}).get(name) for name in policy.get("order", [])}
    if not approved and arguments != ["--check"]:
        raise SystemExit("Automatic selection is not approved. See ./manage automatic openrouter,openai")
    sections = [settings if name == "openrouter" else settings.get("openaiCredits" if name == "openai-credits" else name) or {}
                for name in approved]
    # The strictest limits of the approved resources fit whichever is chosen.
    settings = {"model": AUTOMATIC, "maxCompletionTokens": min((item.get("maxCompletionTokens", 0) for item in sections), default=1),
                "maxTextContinuations": 0}
for option in chosen:
    arguments.remove(option)
    section, conversation_name, provider = lanes[option]
    if not isinstance(settings.get(section), dict):
        raise SystemExit("This instance has no settings for that provider.")
    settings = settings[section]
output_limit = settings["maxCompletionTokens"]
if type(output_limit) is int:
    output_limit = min(output_limit, 1024)  # agent access may approve more for a full Hermes
continuation_limit = settings.get("maxTextContinuations", 0)
model = settings.get("model", "openrouter/nvidia/nemotron-3.5-lightning:free" if provider == "openrouter" else None)
# The gateway routes by this prefix, so a wrong one would spend another organization's resources.
if not isinstance(model, str) or not re.fullmatch(re.escape(provider) + r"/[A-Za-z0-9][A-Za-z0-9_.:/-]{0,148}", model):
    raise SystemExit("The configured model does not belong to the selected provider. Nothing was sent.")
# The OpenAI daily profile is text only; its reasoning effort is set by the gateway.
text_only = provider != "openrouter"
if type(output_limit) is not int or not 1 <= output_limit <= 1024:
    raise SystemExit("Invalid dogfood output limit.")
if type(continuation_limit) is not int or not 0 <= continuation_limit <= 3:
    raise SystemExit("Invalid dogfood continuation limit.")

original = message_sanitization.route_reasoning_carriers

def allowed_reasoning_carriers(provider, url):
    if provider == "custom" and url == endpoint:
        return original("openrouter", url)
    return original(provider, url)

message_sanitization.route_reasoning_carriers = allowed_reasoning_carriers

original_auth_guidance = turn_recovery._print_nonretryable_auth_guidance
refusal_guidance = {
    "unsupported_direct_request": "PipoRouter rejected the request format or conversation history. The request was not sent upstream.",
    "budget_manager_unsupported_body": "PipoRouter rejected the request body. The request was not sent upstream.",
    "openrouter_context_unavailable": "The request exceeds the context or body limit for the approved route.",
    "openrouter_route_or_pricing_unavailable": "The approved route or its zero-price evidence is currently unavailable.",
    "openrouter_endpoint_unavailable": "The approved provider endpoint is unavailable.",
    "openrouter_evidence_missing": "Execution evidence is missing. Check discovery status.",
    "openrouter_evidence_expired": "Execution evidence has expired. Wait for discovery to refresh it.",
    "price_evidence_expired": "Execution evidence expired before dispatch. Wait for discovery to refresh it.",
    "openrouter_evidence_refresh_failed": "Execution evidence refresh failed. Check discovery status.",
    "openrouter_rate_limited": "OpenRouter rate-limited evidence refresh. Wait for discovery backoff.",
    "openrouter_tariff_unverified": "The endpoint tariff could not be verified for this request.",
    "openrouter_tariff_changed": "The published tariff differs from the approved tariff.",
    "openrouter_route_not_approved": "No approved route or credential matches this request.",
    "openrouter_output_limit_exceeded": "The requested output exceeds the approved output limit.",
    "openrouter_parameters_unsupported": "The approved endpoint does not support the requested parameters.",
    "unresolved_submission": (
        "This provider is paused because the result of an earlier submission is unknown. Nothing was sent now. "
        "For OpenAI, review it with ./manage resolve openai or ./manage resolve openai-credits."),
    "daily_submission_limit_reached": "The local UTC daily submission limit has been reached.",
    "insufficient_capacity": "The local USD budget cannot cover this request. Check Budgets before sending again.",
    "protected_inventory_unavailable": "The protected route is unavailable. Check the dogfood service status.",
    "budget_manager_unavailable": "PipoRouter could not complete this turn. Inspect Budgets before sending again.",
    "dogfood_recovery_or_configuration_required": (
        "PipoRouter kept protected execution closed; nothing was sent upstream. Run ./manage status and read the "
        "service journal. See Recovery in the dogfood runbook before running ./manage recover."),
    "dogfood_provisioning_required": "PipoRouter is not provisioned yet. Run ./manage stop, provision and start.",
    "local_key_policy_unavailable": "The dedicated local key does not have the required route and model permissions.",
    "protected_utc_admission_unavailable": (
        "OpenAI admission is not open now, so nothing was sent. Run ./manage status to see the reason or the opening time."),
    "openai_daily_provisioning_required": "PipoRouter is not provisioned yet. Run ./manage stop, provision and start.",
    "openai_daily_admission_closed": (
        "Admission is closed and nothing was sent. Run ./manage status and see the OpenAI daily use runbook."),
    "no_eligible_candidate": (
        "PipoRouter refused this turn before sending it: local cap, request size, an earlier failure or unresolved "
        "submission, or the closed window. Run ./manage status; if the cap has room, try /new for a shorter history."),
    "quota_guard_denied": "The estimated local token cap cannot cover this turn. Nothing was sent. See ./manage status.",
    "quota_guard_unavailable": (
        "The submission may have reached OpenAI and its usage is unknown. It stays recorded as unresolved, is not "
        "retried and pauses this resource. Run ./manage status, then ./manage resolve openai to review it."),
    "guard_admission_invalidated": "The sealed admission is no longer valid. Nothing was sent. Run ./manage status.",
    "openai_credits_provisioning_required": "The credits lane is not provisioned. Run ./manage stop, provision-openai-credits and start.",
    "openai_credits_admission_closed": "The credits lane is closed and nothing was sent. Run ./manage status to see the reason.",
    "credit_authorization_required": "The API credits have no valid approval. Nothing was sent. Run ./manage renew-openai-credits.",
    "credit_authorization_expired": (
        "The approval to spend these credits ended, so nothing was sent. It never renews by itself. To approve more use, "
        "stop the service and run ./manage renew-openai-credits."),
    "credit_identity_unverified": "The project key's verified binding is unavailable or expired. Nothing was sent.",
    "credit_terms_changed": "The approved tariff or budget limits changed. Nothing was sent.",
    "credit_grant_limit_reached": "The approved local limit for these credits is used up. Nothing was sent.",
    "daily_limit_reached": "The local USD daily limit is used up. Nothing was sent.",
    "monthly_limit_reached": "The local USD monthly limit is used up. Nothing was sent.",
    "exceeds_daily_capacity": "This turn does not fit the rest of the local USD daily limit. Nothing was sent. Try /new for a shorter history.",
    "exceeds_monthly_capacity": "This turn does not fit the rest of the local USD monthly limit. Nothing was sent. Try /new for a shorter history.",
    "lane_body_limit_invalid": "bodyBytes for this provider is invalid in runtime/settings.json. Nothing was sent.",
    "credit_day_closing": "The UTC day is about to end. Nothing was sent. Try again in two minutes.",
    "quota_exhausted": "The estimated local token cap cannot cover this turn. Nothing was sent. See ./manage status.",
    "shared_allowance_exhausted": (
        "The organization's estimated daily allowance, with usage by other keys, cannot cover this turn. Nothing was sent."),
    "shared_usage_unavailable": (
        "There is no recent usage report for the organization today. Nothing was sent. Try again in a few minutes."),
    "automatic_routing_not_approved": "Automatic selection is not approved. Nothing was sent. See ./manage automatic.",
    "guard_pilot_body_too_large": "The conversation is larger than the approved request size. Use /new.",
}

def gateway_auth_guidance(agent, classified, *, status_code, provider, base_url, model, api_error=None):
    body = getattr(api_error, "body", None)
    if isinstance(body, dict):
        error = body.get("error", body)
        code = error.get("code") if isinstance(error, dict) else None
        if str(base_url).rstrip("/") == endpoint and status_code in (400, 403, 413, 429, 502, 503) and isinstance(code, str) and code in refusal_guidance:
            print(refusal_guidance[code])
            return
    original_auth_guidance(agent, classified, status_code=status_code, provider=provider, base_url=base_url,
                           model=model, api_error=api_error)

turn_recovery._print_nonretryable_auth_guidance = gateway_auth_guidance

original_text_continuation = turn_truncation._continue_text
original_kwargs = chat_completion_helpers._build_api_kwargs_for_mode

def continue_text(state, retry, assistant):
    if state.length_continue_retries < continuation_limit:
        return original_text_continuation(state, retry, assistant)
    visible = getattr(assistant, "content", None)
    if visible:
        state.truncated_response_parts.append((visible, state.is_stub))
    partial = turn_truncation.collapse_continuation_trail(
        state.agent, state.messages, state.current_turn_user_idx, finish_reason="length",
        parts=state.truncated_response_parts,
    )
    state.agent._ephemeral_reasoning_off = False
    notice = f"Output truncated. Automatic text continuation limit: {continuation_limit}."
    print(f"{partial}\n{notice}" if partial else notice)
    return state.end_turn(partial or notice, notice)

def stop_incomplete_tool(state, _kwargs):
    notice = "Incomplete tool call. No tool or automatic repeat was submitted."
    print(notice)
    turn_truncation.close_interrupted_tool_sequence(state.messages, notice)
    return state.end_turn(notice, failure=("truncated", True))

class NothingSelected(BaseException):
    """Ends the turn before any request. Hermes handles Exception itself and could repeat the call."""


binding = None
bound = None  # the model that owns this automatic conversation


def select_resource(kwargs):
    """Ask the gateway which approved resource takes this request. Nothing is sent to a provider."""
    body = {"model": AUTOMATIC, "messages": kwargs["messages"], "max_completion_tokens": kwargs["max_completion_tokens"]}
    request = urllib.request.Request(endpoint + "/routing/select", data=json.dumps(body).encode(),
                                     headers={"Content-Type": "application/json", "Authorization": "Bearer " + client_key})
    try:
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(request, timeout=20) as response:
            answer = json.load(response)
    except urllib.error.HTTPError as error:
        try:
            refusal = json.load(error)["error"]
        except (ValueError, KeyError, TypeError):
            refusal = {}
        lines = ["No approved resource can take this message now. Nothing was sent."
                 if refusal.get("code") == "no_automatic_resource" else refusal_guidance.get(refusal.get("code"), "The gateway refused the selection. Nothing was sent.")]
        for item in refusal.get("refusals", []):
            lines.append(f"- {item['model']}: {refusal_guidance.get(item['reason'], item['reason'])}")
        raise NothingSelected("\n".join(lines)) from None
    except (OSError, ValueError):
        raise NothingSelected("The gateway did not answer the selection. Nothing was sent. Run ./manage status.") from None
    if (approved.get(answer.get("resource")) != answer.get("model") or
            not isinstance(answer.get("binding"), str) or not re.fullmatch(r"[a-f0-9]{64}", answer["binding"])):
        raise NothingSelected("The gateway chose a resource that is not approved here. Nothing was sent.")
    for item in answer.get("refusals", []):
        print(f"Not available: {item['model']} ({item['reason']}).")
    print(f"Selected: {answer['model']}. This conversation stays with it.")
    return answer["model"], answer["binding"]


def limit_output(agent, messages, tools=None):
    global bound, binding
    kwargs = original_kwargs(agent, messages, tools)
    for name in ("max_tokens", "max_completion_tokens"):
        if kwargs.get(name, 0) > output_limit:
            kwargs[name] = output_limit
    if text_only:
        # The gateway contract accepts system, user and assistant text and owns the reasoning effort.
        kwargs.pop("reasoning_effort", None)
        kwargs["messages"] = [{**message, "role": "system"} if message.get("role") == "developer" else message
                              for message in kwargs["messages"]]
    if automatic:
        # The same request must be valid for every approved resource.
        kwargs["max_completion_tokens"] = min(kwargs.pop("max_tokens", output_limit), kwargs.get("max_completion_tokens", output_limit))
        if not bound:
            bound, binding = select_resource(kwargs)
        kwargs["model"] = bound
        kwargs["extra_headers"] = {**(kwargs.get("extra_headers") or {}), "x-piporouter-automatic-binding": binding}
    return kwargs

turn_truncation._continue_text = continue_text
turn_truncation._retry_truncated_tool_call = stop_incomplete_tool
chat_completion_helpers._build_api_kwargs_for_mode = limit_output

def local_sum(args, **_kwargs):
    if set(args) != {"a","b"} or any(type(value) is not int or abs(value) > 10**12 for value in args.values()):
        return json.dumps({"error":"Supply two integers between -1000000000000 and 1000000000000."})
    return json.dumps({"sum":args["a"] + args["b"]})

schema = {
    "name":"local_sum","description":"Add two integers locally.",
    "parameters":{"type":"object","properties":{"a":{"type":"integer"},"b":{"type":"integer"}},
                  "required":["a","b"],"additionalProperties":False},
}
if not text_only:
    registry.register("local_sum","piporouter_local",schema,local_sum)
tool_names = [] if text_only else ["local_sum"]
create_custom_toolset("piporouter_local","Deterministic tools for the isolated PipoRouter profile",tool_names)
key_file=Path(os.environ.get("DOGFOOD_TEST_KEY_FILE") or root/"runtime/client.key")
client_key = key_file.read_text().strip()
agent=AIAgent(model=model,provider="custom",api_mode="chat_completions",
    base_url=endpoint,api_key=client_key,max_iterations=3,max_tokens=output_limit,run_budget_seconds=180 if text_only else 45,
    reasoning_config={"enabled":False} if text_only else {"enabled":True,"effort":"low"},enabled_toolsets=["piporouter_local"],disabled_toolsets=[],
    platform="cli",skip_context_files=True,skip_memory=True,skip_background_review=True,quiet_mode=True,
    fallback_model=None,save_trajectories=False)
agent._dump_api_request_debug=lambda *_args, **_kwargs: None
if ([tool["function"]["name"] for tool in agent.tools or []]!=tool_names or not agent._disable_streaming or
    agent._api_max_retries!=1 or agent._auto_recovery_cycles!=0):
    raise SystemExit("The isolated Hermes safety settings did not load.")
original_summary = agent._summarize_api_error

def summarize_error(error):
    body = getattr(error, "body", None)
    if isinstance(body, dict):
        envelope = body.get("error", body)
        if isinstance(envelope, dict) and envelope.get("code") in refusal_guidance:
            return refusal_guidance[envelope["code"]]
    return original_summary(error)

agent._summarize_api_error = summarize_error
if arguments == ["--check"]:
    print("Hermes profile ready: JSON, no retry, " + ("text only." if text_only else "local_sum only."))
    raise SystemExit(0)

def private_file(path, flags):
    descriptor = os.open(path, flags | os.O_NOFOLLOW, 0o600)
    info = os.fstat(descriptor)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
        os.close(descriptor)
        raise ValueError("The conversation storage must be a private regular file.")
    return descriptor


def load_history(path):
    try:
        with os.fdopen(private_file(path, os.O_RDONLY), encoding="utf-8") as stored:
            payload = json.load(stored)
    except FileNotFoundError:
        return []
    owner = payload.get("model") if isinstance(payload, dict) else None
    if ((owner not in approved.values() if automatic else owner != model) or
        not isinstance(payload.get("messages"), list) or not all(isinstance(row, dict) for row in payload["messages"])):
        raise ValueError("The saved conversation does not match the approved route.")
    if automatic and payload["messages"]:
        global bound, binding
        binding = payload.get("binding")
        if not isinstance(binding, str) or not re.fullmatch(r"[a-f0-9]{64}", binding):
            raise ValueError("The saved automatic conversation has no current approval binding. Use --new.")
        bound = owner
    return payload["messages"]


def save_history(path, messages):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stored:
            temporary = Path(stored.name)
            json.dump({"model": bound if automatic else model, "messages": messages,
                       **({"binding": binding} if automatic else {})}, stored, ensure_ascii=False)
            stored.flush()
            os.fsync(stored.fileno())
        os.replace(temporary, path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


history_path = (root if endpoint == production else settings_path.parent) / conversation_name
try:
    lock = private_file(history_path.with_suffix(".lock"), os.O_CREAT | os.O_RDWR)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except (OSError, ValueError):
    raise SystemExit("Close the other dogfood chat or check the private conversation directory.")

if arguments == ["--new"]:
    history_path.unlink(missing_ok=True)
elif arguments:
    raise SystemExit("Usage: ./chat [--openai|--openai-credits|--auto] [--check|--new]")

try:
    history = load_history(history_path)
except (OSError, ValueError):
    raise SystemExit("Could not resume the private conversation. Use ./chat --new to start over.")

if history:
    print("Resumed your saved conversation.")
label = model if not automatic else f"automatic selection, continuing with {bound}" if bound else "automatic selection from " + ", ".join(approved)
print(f"Hermes via PipoRouter, {label}. /quit keeps this conversation. /new clears it.")
while True:
    try:
        prompt = input("You> ").strip()
    except (EOFError, KeyboardInterrupt):
        print()
        break
    if prompt == "/quit":
        break
    if prompt == "/new":
        try:
            history_path.unlink(missing_ok=True)
        except OSError:
            print("Could not clear the saved conversation. No change was made.")
            continue
        history = []
        bound = binding = None
        print("Started a new conversation.")
        continue
    if not prompt:
        continue
    try:
        result = agent.run_conversation(prompt, conversation_history=history)
    except NothingSelected as refusal:
        print(refusal)
        continue
    answer = result.get("final_response")
    if result.get("completed") and not result.get("failed") and answer:
        history = result.get("messages", history)
        try:
            save_history(history_path, history)
        except (OSError, TypeError, ValueError):
            print("Could not save this turn locally. It is available until this session closes.")
        print("Hermes> " + answer)
    else:
        print("Turn ended. Inspect the service and budget status before submitting another request.")
        if automatic and bound:
            print(f"This conversation stays with {bound}. Use /new to choose again.")
