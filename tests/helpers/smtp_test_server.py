#!/usr/bin/env python3
"""Isolated loopback SMTP listener used by tests/smtp.test.ts.

It binds an ephemeral high port on 127.0.0.1, speaks just enough SMTP for the
adapter, records the command dialogue and what it received as JSON, and is
killed by the test runner.

The listener is deliberately strict: MAIL, RCPT, DATA and AUTH are refused
with 503 until the client has greeted it with EHLO or HELO.
"""

from __future__ import annotations

import argparse
import json
import os
import socket

BEHAVIORS = (
    "accept",
    "tempfail",
    "permfail",
    "drop-after-data",
    "accept-then-drop",
    "hang-after-data",
)

MAX_COMMANDS = 500


def write_capture(path: str, state: dict) -> None:
    temporary = f"{path}.tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(state, handle)
    os.replace(temporary, path)


def bare_address(value: str) -> str:
    return value.strip().strip("<>")


def handle(conn: socket.socket, behavior: str, capture_path: str, state: dict) -> None:
    conn.settimeout(20)
    reader = conn.makefile("rb")
    mail_from = ""
    recipients: list[str] = []
    greeted = False

    def send(line: str) -> None:
        conn.sendall(line.encode("utf-8"))

    def record(line: str) -> None:
        if len(state["commands"]) < MAX_COMMANDS:
            state["commands"].append(line[:200])

    try:
        send("220 smtp-test.local ESMTP Intake Relay test server\r\n")
        while True:
            raw = reader.readline()
            if not raw:
                break
            line = raw.decode("utf-8", "replace").rstrip("\r\n")
            upper = line.upper()
            record(line)
            if upper.startswith(("EHLO", "HELO")):
                greeted = True
                send(
                    "250-smtp-test.local\r\n"
                    "250-AUTH PLAIN LOGIN\r\n"
                    "250 SIZE 10485760\r\n"
                )
            elif upper.startswith("AUTH "):
                if not greeted:
                    send("503 5.5.1 Say hello first\r\n")
                    continue
                state["auth_attempted"] = True
                write_capture(capture_path, state)
                send("235 2.7.0 Authentication successful\r\n")
            elif upper.startswith("MAIL FROM:"):
                if not greeted:
                    send("503 5.5.1 Say hello first\r\n")
                    continue
                mail_from = bare_address(line[10:])
                send("250 2.1.0 OK\r\n")
            elif upper.startswith("RCPT TO:"):
                if not greeted:
                    send("503 5.5.1 Say hello first\r\n")
                    continue
                if behavior == "tempfail":
                    send("451 4.3.0 Temporary failure\r\n")
                elif behavior == "permfail":
                    send("550 5.1.1 Mailbox unavailable\r\n")
                else:
                    recipients.append(bare_address(line[8:]))
                    send("250 2.1.5 OK\r\n")
            elif upper == "DATA":
                if not greeted:
                    send("503 5.5.1 Say hello first\r\n")
                    continue
                if not recipients:
                    send("503 5.5.1 Need RCPT first\r\n")
                    continue
                send("354 End data with <CR><LF>.<CR><LF>\r\n")
                chunks = []
                while True:
                    part = reader.readline()
                    if not part:
                        raise ConnectionError("client closed during DATA")
                    if part in (b".\r\n", b".\n"):
                        break
                    if part.startswith(b".."):
                        part = part[1:]
                    chunks.append(part)
                state["messages"].append(
                    {
                        "mail_from": mail_from,
                        "rcpt_to": recipients,
                        "data": b"".join(chunks).decode("utf-8", "replace"),
                    }
                )
                write_capture(capture_path, state)
                if behavior == "drop-after-data":
                    return
                send("250 2.0.0 Message accepted\r\n")
                if behavior == "accept-then-drop":
                    return
            elif upper == "QUIT":
                if behavior == "hang-after-data":
                    # Never answer QUIT: the client must already have reported
                    # success and must give up on its own short timeout.
                    while reader.readline():
                        pass
                    break
                send("221 2.0.0 Bye\r\n")
                break
            else:
                send("250 2.0.0 OK\r\n")
    except (ConnectionError, OSError):
        pass
    finally:
        write_capture(capture_path, state)
        try:
            reader.close()
        except OSError:
            pass
        try:
            conn.close()
        except OSError:
            pass


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--capture", required=True)
    parser.add_argument("--behavior", choices=BEHAVIORS, default="accept")
    args = parser.parse_args()

    state = {"messages": [], "auth_attempted": False, "commands": []}
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    print(json.dumps({"port": listener.getsockname()[1]}), flush=True)
    try:
        while True:
            conn, _ = listener.accept()
            handle(conn, args.behavior, args.capture, state)
    except KeyboardInterrupt:
        pass
    finally:
        listener.close()


if __name__ == "__main__":
    main()
