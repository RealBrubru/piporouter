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


def openai():
    upstream = socket.create_connection(DESTINATION, timeout=CONNECT_TIMEOUT)
    upstream.settimeout(IDLE_TIMEOUT)
    return upstream


def gateway():
    peer = socket.socket(socket.AF_UNIX)
    peer.connect("ingress.sock")
    return peer


def main():
    port, separator, command = int(sys.argv[1]), sys.argv[2], sys.argv[3:]
    if separator != "--" or not command:
        sys.exit("Usage: relay.py PORT -- COMMAND")
    os.umask(0o077)
    # Short relative names keep the Unix socket paths within the system limit.
    root = Path(__file__).resolve().parent
    os.chdir(root / "runtime")

    def publish():
        inventory.publish(Path("settings.json"), Path("conventional-inventory.json"))

    def refresh():
        while True:
            time.sleep(INVENTORY_INTERVAL)
            try:
                publish()
            except OSError:
                print("Conventional inventory could not be published; the previous snapshot will expire.",
                      file=sys.stderr, flush=True)

    publish()
    threading.Thread(target=refresh, daemon=True).start()
    for name in ("egress.sock", "ingress.sock"):
        Path(name).unlink(missing_ok=True)
    egress = socket.socket(socket.AF_UNIX)
    egress.bind("egress.sock")
    serve(egress, openai)
    ingress = socket.socket()
    ingress.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    ingress.bind(("127.0.0.1", port))
    serve(ingress, gateway)
    child = subprocess.Popen(command)
    for number in (signal.SIGTERM, signal.SIGINT):
        # The gateway drains first; egress stays up until it exits.
        signal.signal(number, lambda received, _frame: child.send_signal(received))
    sys.exit(child.wait())


if __name__ == "__main__":
    main()
