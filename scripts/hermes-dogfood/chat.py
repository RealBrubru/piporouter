"""Run the dedicated Hermes profile with its exact OpenRouter reasoning wire contract."""
import fcntl
import json
import os
from pathlib import Path
import stat
import sys
import tempfile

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
output_limit = settings["maxCompletionTokens"]
continuation_limit = settings.get("maxTextContinuations", 0)
model = "openrouter/nvidia/nemotron-3.5-lightning:free"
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
    "daily_submission_limit_reached": "The local UTC daily submission limit has been reached.",
    "insufficient_capacity": "The local USD budget cannot cover this request. Check Budgets before sending again.",
    "protected_inventory_unavailable": "The protected route is unavailable. Check the dogfood service status.",
    "budget_manager_unavailable": "PipoRouter could not complete this turn. Inspect Budgets before sending again.",
    "dogfood_recovery_or_configuration_required": (
        "PipoRouter kept protected execution closed; nothing was sent upstream. Run ./manage status and read the "
        "service journal. See Recovery in the dogfood runbook before running ./manage recover."),
    "dogfood_provisioning_required": "PipoRouter is not provisioned yet. Run ./manage stop, provision and start.",
    "local_key_policy_unavailable": "The dedicated local key does not have the required route and model permissions.",
}

def gateway_auth_guidance(agent, classified, *, status_code, provider, base_url, model, api_error=None):
    body = getattr(api_error, "body", None)
    if isinstance(body, dict):
        error = body.get("error", body)
        code = error.get("code") if isinstance(error, dict) else None
        if str(base_url).rstrip("/") == endpoint and status_code in (400, 403, 429, 502, 503) and isinstance(code, str) and code in refusal_guidance:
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

def limit_output(agent, messages, tools=None):
    kwargs = original_kwargs(agent, messages, tools)
    for name in ("max_tokens", "max_completion_tokens"):
        if kwargs.get(name, 0) > output_limit:
            kwargs[name] = output_limit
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
registry.register("local_sum","piporouter_local",schema,local_sum)
create_custom_toolset("piporouter_local","Deterministic tools for the isolated PipoRouter profile",["local_sum"])
key_file=Path(os.environ.get("DOGFOOD_TEST_KEY_FILE") or root/"runtime/client.key")
agent=AIAgent(model=model,provider="custom",api_mode="chat_completions",
    base_url=endpoint,api_key=key_file.read_text().strip(),max_iterations=3,max_tokens=output_limit,run_budget_seconds=45,
    reasoning_config={"enabled":True,"effort":"low"},enabled_toolsets=["piporouter_local"],disabled_toolsets=[],
    platform="cli",skip_context_files=True,skip_memory=True,skip_background_review=True,quiet_mode=True,
    fallback_model=None,save_trajectories=False)
agent._dump_api_request_debug=lambda *_args, **_kwargs: None
if ([tool["function"]["name"] for tool in agent.tools]!=["local_sum"] or not agent._disable_streaming or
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
if sys.argv[1:] == ["--check"]:
    print("Hermes profile ready: JSON, no retry, local_sum only.")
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
    if (not isinstance(payload, dict) or payload.get("model") != model or
        not isinstance(payload.get("messages"), list) or not all(isinstance(row, dict) for row in payload["messages"])):
        raise ValueError("The saved conversation does not match the approved route.")
    return payload["messages"]


def save_history(path, messages):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stored:
            temporary = Path(stored.name)
            json.dump({"model": model, "messages": messages}, stored, ensure_ascii=False)
            stored.flush()
            os.fsync(stored.fileno())
        os.replace(temporary, path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


history_path = (root if endpoint == production else settings_path.parent) / "conversation.json"
try:
    lock = private_file(history_path.with_suffix(".lock"), os.O_CREAT | os.O_RDWR)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
except (OSError, ValueError):
    raise SystemExit("Close the other dogfood chat or check the private conversation directory.")

if sys.argv[1:] == ["--new"]:
    history_path.unlink(missing_ok=True)
elif sys.argv[1:]:
    raise SystemExit("Usage: ./chat [--check|--new]")

try:
    history = load_history(history_path)
except (OSError, ValueError):
    raise SystemExit("Could not resume the private conversation. Use ./chat --new to start over.")

if history:
    print("Resumed your saved conversation.")
print("Hermes via PipoRouter. /quit keeps this conversation. /new clears it.")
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
        print("Started a new conversation.")
        continue
    if not prompt:
        continue
    result = agent.run_conversation(prompt, conversation_history=history)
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
