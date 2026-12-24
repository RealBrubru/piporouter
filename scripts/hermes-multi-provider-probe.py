#!/usr/bin/env python3
"""Exercise a pinned local Hermes checkout against the disposable test fixture."""
import json
import os
from pathlib import Path
import socket
import socketserver
import sys
import threading

if len(sys.argv) not in (3, 5) or (len(sys.argv) == 5 and sys.argv[3] not in ("gemini", "openrouter")):
    raise SystemExit("Usage: probe HERMES_SOURCE FIXTURE_DIRECTORY [gemini|openrouter PRIVATE_KEY_FILE]")
source, fixture = map(lambda value: Path(value).resolve(), sys.argv[1:3])
live = len(sys.argv) == 5
trial = sys.argv[3] if live else None
key = Path(sys.argv[4]).read_text().strip() if live else "pr-protected-" + "a" * 64
tools_enabled = trial != "openrouter"
os.umask(0o077)
profile = fixture / "profile"
profile.mkdir(mode=0o700)
os.environ.clear()
os.environ.update(PATH="/usr/bin:/bin", TERM="dumb", HOME=str(profile), HERMES_HOME=str(profile), HERMES_DISABLE_LAZY_INSTALLS="1", HERMES_DISABLE_TELEMETRY="1",
                  HERMES_NO_BROWSER="1")
(profile / "config.yaml").write_text("""agent:
  api_max_retries: 1
  auto_recovery_cycles: 0
compression:
  enabled: false
auxiliary:
  title_generation:
    enabled: false
  background_review:
    enabled: false
memory:
  memory_enabled: false
display:
  streaming: false
model:
  streaming: false
fallback_providers: []
platform_toolsets:
  local: []
  cli: []
toolsets: []
tools:
  tool_search:
    enabled: "off"
""")

class Relay(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.socket(socket.AF_UNIX) as upstream:
            upstream.connect(str(fixture / "gateway.sock"))
            def copy(left, right):
                try:
                    while data := left.recv(65536):
                        right.sendall(data)
                except OSError:
                    pass
                finally:
                    try:
                        right.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
            worker = threading.Thread(target=copy, args=(self.request, upstream), daemon=True)
            worker.start()
            copy(upstream, self.request)
            worker.join(timeout=5)

with socketserver.ThreadingTCPServer(("127.0.0.1", 0), Relay) as relay:
    relay.daemon_threads = True
    threading.Thread(target=relay.serve_forever, daemon=True).start()
    port = relay.server_address[1]
    original_connect = socket.socket.connect
    original_connect_ex = socket.socket.connect_ex

    def check_address(sock, address):
        if sock.family == socket.AF_UNIX:
            allowed = address == str(fixture / "gateway.sock")
        else:
            allowed = address[:2] == ("127.0.0.1", port)
        if not allowed:
            raise PermissionError("Only the synthetic PipoRouter listener is available")

    def only_fixture(sock, address):
        check_address(sock, address)
        return original_connect(sock, address)

    def only_fixture_ex(sock, address):
        check_address(sock, address)
        return original_connect_ex(sock, address)

    socket.socket.connect = only_fixture
    socket.socket.connect_ex = only_fixture_ex

    sys.path.insert(0, str(source))
    from run_agent import AIAgent
    from agent import message_sanitization, turn_truncation
    from tools.registry import registry
    from tools.toolsets import create_custom_toolset

    sum_calls = 0

    def local_sum(args, **_kwargs):
        global sum_calls
        if sum_calls:
            return json.dumps({"error": "The trial allows one local sum"})
        sum_calls += 1
        if set(args) != {"a", "b"} or any(type(value) is not int or abs(value) > 10**12 for value in args.values()):
            return json.dumps({"error": "Expected two bounded integers"})
        return json.dumps({"sum": args["a"] + args["b"]})

    tool = {"name": "local_sum", "description": "Add two integers locally.", "parameters": {
        "type": "object", "properties": {"a": {"type": "integer"}, "b": {"type": "integer"}},
        "required": ["a", "b"], "additionalProperties": False}}
    if tools_enabled:
        registry.register("local_sum", "piporouter_fixture", tool, local_sum)
        create_custom_toolset("piporouter_fixture", "Synthetic local sum", ["local_sum"])

    if live:
        def stop_truncation(state, *_args):
            return state.end_turn("Output truncated. The trial stopped.", failure=("truncated", True))
        turn_truncation._continue_text = stop_truncation
        turn_truncation._retry_truncated_tool_call = stop_truncation
    endpoint = f"http://127.0.0.1:{port}/v1"
    carriers = message_sanitization.route_reasoning_carriers
    message_sanitization.route_reasoning_carriers = lambda provider, url: carriers(
        "openrouter" if provider == "custom" and url == endpoint else provider, url)
    agent = AIAgent(model="piporouter/free-text", provider="custom", api_mode="chat_completions",
                    base_url=endpoint, api_key=key, max_iterations=3, max_tokens=1024,
                    run_budget_seconds=45, reasoning_config=None,
                    enabled_toolsets=["piporouter_fixture"] if tools_enabled else [], disabled_toolsets=[], platform="cli",
                    skip_context_files=True, skip_memory=True, skip_background_review=True,
                    quiet_mode=True, fallback_model=None, save_trajectories=False)
    agent._disable_streaming = agent._disable_streaming_seed = True
    agent._api_max_retries = 1
    agent._auto_recovery_cycles = 0
    agent._dump_api_request_debug = lambda *_args, **_kwargs: None
    if (not agent._disable_streaming or agent._api_max_retries != 1 or agent._auto_recovery_cycles != 0 or
            [item["function"]["name"] for item in agent.tools] != (["local_sum"] if tools_enabled else [])):
        raise SystemExit(f"Unexpected tool inventory: {[item['function']['name'] for item in agent.tools]}")
    history = []
    try:
        prompts = [("Reply with only OK.", "OK")] if trial == "openrouter" else [
            ("Remember BYFRANGOS-42 and return only OK.", "OK"),
            ("Use local_sum exactly once to add 17 and 25. Reply with only the number.", "42"),
        ]
        for prompt, expected in prompts:
            result = agent.run_conversation(prompt, conversation_history=history)
            if not result.get("completed") or result.get("failed") or (result.get("final_response") or "").strip().rstrip(".") != expected:
                raise SystemExit(f"Hermes failed the expected synthetic {expected} turn")
            history = result["messages"]
            print(f"Hermes received {expected}", flush=True)
        if tools_enabled and sum_calls != 1:
            raise SystemExit("The trial did not execute exactly one local sum")
    finally:
        (fixture / "done").touch()
        relay.shutdown()
