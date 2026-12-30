"""Host side of the network-less gateway: loopback ingress and one fixed OpenAI destination."""
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import threading
import time

import inventory

DESTINATION = ("api.openai.com", 443)
OPENROUTER_DESTINATION = ("openrouter.ai", 443)
CONNECT_TIMEOUT = 10
# Longest silence from OpenAI. The gateway's 90 s total deadline must expire first.
IDLE_TIMEOUT = 150
INVENTORY_INTERVAL = 10


def pump(source, target):
    try:
        while data := source.recv(65536):
            target.sendall(data)
    except OSError:
        pass
    try:
        target.shutdown(socket.SHUT_WR)
    except OSError:
        pass


def forward(client, connect):
    with client:
        try:
            upstream = connect()
        except OSError:
            return
        with upstream:
            back = threading.Thread(target=pump, args=(upstream, client), daemon=True)
            back.start()
            pump(client, upstream)
            back.join()


def serve(listener, connect):
    listener.listen(16)

    def accept():
        while True:
            client, _ = listener.accept()
            threading.Thread(target=forward, args=(client, connect), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()


def connect_provider(destination):
    upstream = socket.create_connection(destination, timeout=CONNECT_TIMEOUT)
    upstream.settimeout(IDLE_TIMEOUT)
    return upstream


def local_gateway():
    peer = socket.socket(socket.AF_UNIX)
    peer.connect("ingress.sock")
    return peer


def listen_private(name, start):
    Path(name).unlink(missing_ok=True)
    listener = socket.socket(socket.AF_UNIX)
    listener.bind(name)
    start(listener)
    return listener


def answer_summary(client, busy=threading.Lock()):
    """One request: a UTC day. The answer has the Collector rows that ./manage summary reads."""
    import json
    import summary
    with client:
        try:
            client.settimeout(5)
            text = b""
            while not text.endswith(b"\n") and len(text) < 16 and (data := client.recv(16)):
                text += data
            start = summary.day_start(text.decode("ascii").strip() or "missing", time.time())
            with busy:
                openai = json.loads(Path("settings.json").read_text()).get("openai") or {}
                rows = summary.collect({"conventionalStores": openai.get("conventionalStores") or []}, start)
            client.settimeout(30)
            client.sendall(json.dumps(rows).encode())
        except (OSError, ValueError):
            pass  # The gateway reports an answer that is not complete JSON as unavailable.


def serve_summary(listener):
    listener.listen(4)

    def accept():
        while True:
            client, _ = listener.accept()
            threading.Thread(target=answer_summary, args=(client,), daemon=True).start()

    threading.Thread(target=accept, daemon=True).start()


def main():
    args = sys.argv[1:]
    dogfood = args[0] == "--dogfood"
    if dogfood:
        args = args[1:]
    port, separator, *command = args
    if separator != "--" or not command:
        sys.exit("Usage: relay.py [--dogfood] PORT -- COMMAND")
    os.umask(0o077)
    # Relative socket names fit even when the runtime directory has a long name.
    os.chdir(Path(__file__).resolve().parent / "runtime")
    settings_file = Path("settings.json")
    inventory_enabled = not dogfood or any(
        Path(store, "db/data.sqlite").is_file() for store in ("openai", "openai-credits"))

    def publish():
        inventory.publish(settings_file, Path("conventional-inventory.json"))

    def refresh():
        while True:
            try:
                publish()
            except OSError:
                print("Conventional inventory could not be published; the previous snapshot will expire.",
                      file=sys.stderr, flush=True)
            time.sleep(INVENTORY_INTERVAL if not dogfood else inventory.INTERVAL)

    if inventory_enabled:
        if not dogfood:
            publish()
        else:
            Path("conventional-inventory.json").unlink(missing_ok=True)
        threading.Thread(target=refresh, daemon=True).start()
    Path("ingress.sock").unlink(missing_ok=True)
    sockets = [listen_private("egress.sock", lambda listener: serve(listener, lambda: connect_provider(DESTINATION)))]
    if dogfood:
        sockets.append(listen_private("openrouter-egress.sock", lambda listener: serve(listener, lambda: connect_provider(OPENROUTER_DESTINATION))))
        sockets.append(listen_private("summary.sock", serve_summary))
    ingress = socket.socket()
    ingress.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    ingress.bind(("127.0.0.1", int(port)))
    serve(ingress, local_gateway)
    child = subprocess.Popen(command)
    for number in (signal.SIGTERM, signal.SIGINT):
        # The gateway drains first; egress stays up until it exits.
        signal.signal(number, lambda received, _frame: child.send_signal(received))
    try:
        sys.exit(child.wait())
    finally:
        for listener in [ingress, *sockets]:
            listener.close()


if __name__ == "__main__":
    main()
