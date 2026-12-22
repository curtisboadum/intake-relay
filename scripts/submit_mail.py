#!/usr/bin/env python3
"""Submit one bounded SMTP message for the Intake Relay SMTP adapter.

Configuration arrives as JSON on stdin and only one status line is written to
stdout. Secrets are never placed in argv or the child environment.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import smtplib
import socket
import ssl
import sys
from collections.abc import Mapping
from email.message import EmailMessage
from email.policy import SMTP
from email.utils import formatdate

MAX_INPUT_BYTES = 128 * 1024
MAX_BODY_BYTES = 64 * 1024
MAX_SUBJECT_CHARS = 200
MAX_ADDRESS_CHARS = 254
MAX_LOCAL_PART_CHARS = 64

ADDRESS_PATTERN = re.compile(
    r"^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+"
    r"(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*"
    r"@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)

HOSTNAME_PATTERN = re.compile(
    r"^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+"
    r"[A-Za-z](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$"
)

RESERVED_DOMAIN_SUFFIXES = (
    ".test",
    ".localhost",
    ".local",
    ".internal",
    ".invalid",
    ".example",
)

RESERVED_DOMAIN_NAMES = {
    "test",
    "localhost",
    "local",
    "internal",
    "invalid",
    "example",
}

_emitted = False


def emit(status: str) -> None:
    global _emitted
    if _emitted:
        return
    _emitted = True
    print(json.dumps({"status": status}), flush=True)


def clean_address(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    if not value or len(value) > MAX_ADDRESS_CHARS:
        return None
    if any(character.isspace() for character in value):
        return None
    if any(ord(character) < 32 or ord(character) == 127 for character in value):
        return None
    if not ADDRESS_PATTERN.fullmatch(value):
        return None
    local, _, domain = value.rpartition("@")
    if not local or not domain or len(local) > MAX_LOCAL_PART_CHARS:
        return None
    return value


def clean_header(value: object, limit: int) -> str | None:
    if not isinstance(value, str) or not value or len(value) > limit:
        return None
    # Allow printable UTF-8; refuse C0/C1 controls and header breaks.
    if any(
        ord(character) < 32 or 0x7F <= ord(character) <= 0x9F
        for character in value
    ):
        return None
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return None
    return value


def reserved_domain(domain: str) -> bool:
    name = domain.lower()
    if name in RESERVED_DOMAIN_NAMES:
        return True
    return any(name.endswith(suffix) for suffix in RESERVED_DOMAIN_SUFFIXES)


def safe_host(host: str) -> bool:
    if not host or len(host) > 253 or host != host.strip():
        return False
    if any(character.isspace() or character in "/:[]" for character in host):
        return False
    if re.fullmatch(r"[0-9.]+", host):
        return False
    if host.lower() == "localhost":
        return False
    if reserved_domain(host):
        return False
    return HOSTNAME_PATTERN.fullmatch(host) is not None


def ci_enabled(environment: Mapping[str, str]) -> bool:
    value = environment.get("CI")
    if not value:
        return False
    return value != "0" and value.lower() != "false"


def environment_allows(environment: Mapping[str, str], host: str) -> bool:
    """Pure production gate, exercised by tests with inert dictionaries."""
    return (
        environment.get("TEST_MODE") == "0"
        and environment.get("DRY_RUN") == "0"
        and environment.get("ALLOW_LIVE_SEND") == "1"
        and environment.get("SMTP_ALLOWED_HOST") == host
        and not ci_enabled(environment)
    )


def classify_code(code: int) -> str:
    return "retryable" if 400 <= code < 500 else "fatal"


def exchange(command, argument) -> str | None:
    """Run one pre-acceptance command; return a status or None to continue."""
    try:
        code, _ = command(argument)
    except (socket.timeout, TimeoutError):
        # Nothing after the body has been sent yet, so a resend is safe.
        return "retryable"
    except smtplib.SMTPResponseException as exc:
        return classify_code(exc.smtp_code)
    except smtplib.SMTPException:
        return "retryable"
    except OSError:
        return "retryable"
    if 200 <= code < 300:
        return None
    return classify_code(code)


def main() -> None:
    raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        emit("fatal")
        return
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        emit("fatal")
        return
    if not isinstance(data, dict):
        emit("fatal")
        return

    mode = data.get("mode")
    host = data.get("host")
    port = data.get("port")
    sender = clean_address(data.get("from"))
    recipient = clean_address(data.get("to"))
    subject = clean_header(data.get("subject"), MAX_SUBJECT_CHARS)
    body = data.get("body")
    outbox_id = data.get("outbox_id")
    username = data.get("username")
    password = data.get("password")
    timeout = data.get("timeout_seconds", 10)

    if mode not in ("capture", "smtp"):
        emit("fatal")
        return
    if not isinstance(host, str) or not host or len(host) > 253:
        emit("fatal")
        return
    if (
        not isinstance(port, int)
        or isinstance(port, bool)
        or not 1 <= port <= 65535
    ):
        emit("fatal")
        return
    if sender is None or recipient is None or subject is None:
        emit("fatal")
        return
    if not isinstance(body, str) or len(body.encode("utf-8")) > MAX_BODY_BYTES:
        emit("fatal")
        return
    if (
        not isinstance(outbox_id, str)
        or not outbox_id
        or len(outbox_id) > 200
        or any(character in outbox_id for character in "\r\n\x00")
    ):
        emit("fatal")
        return
    if (
        not isinstance(timeout, (int, float))
        or isinstance(timeout, bool)
        or not 0 < timeout <= 60
    ):
        emit("fatal")
        return

    sender_domain = sender.rsplit("@", 1)[1].lower()
    recipient_domain = recipient.rsplit("@", 1)[1].lower()

    if mode == "capture":
        # Capture is a test-only path: literal loopback, high port, .test names.
        if host != "127.0.0.1" or port < 1024:
            emit("fatal")
            return
        if not sender_domain.endswith(".test") or not recipient_domain.endswith(
            ".test"
        ):
            emit("fatal")
            return
        if username is not None or password is not None:
            emit("fatal")
            return
    else:
        # Live submission: exact admin host, non-reserved, implicit TLS only,
        # and every production gate present in the real environment.
        if not safe_host(host) or port != 465:
            emit("fatal")
            return
        if not environment_allows(os.environ, host):
            emit("fatal")
            return
        if reserved_domain(sender_domain) or reserved_domain(recipient_domain):
            emit("fatal")
            return
        if (
            not isinstance(username, str)
            or not username
            or not isinstance(password, str)
            or not password
        ):
            emit("fatal")
            return

    digest = hashlib.sha256(outbox_id.encode("utf-8")).hexdigest()[:32]
    message_id = f"<intake-relay.{digest}@{sender_domain}>"

    message = EmailMessage()
    message["From"] = sender
    message["To"] = recipient
    message["Subject"] = subject
    message["Message-ID"] = message_id
    message["Date"] = formatdate(localtime=False)
    message.set_content(body, subtype="plain", charset="utf-8")
    wire = message.as_bytes(policy=SMTP)
    if len(wire) > MAX_INPUT_BYTES:
        emit("fatal")
        return

    try:
        if mode == "capture":
            client = smtplib.SMTP(
                host,
                port,
                timeout=float(timeout),
                local_hostname="localhost",
            )
        else:
            client = smtplib.SMTP_SSL(
                host,
                port,
                timeout=float(timeout),
                local_hostname="localhost",
                context=ssl.create_default_context(),
            )
    except (socket.timeout, TimeoutError):
        # No body has been sent: a retry is safe.
        emit("retryable")
        return
    except ssl.SSLError:
        emit("fatal")
        return
    except smtplib.SMTPConnectError as exc:
        emit(classify_code(exc.smtp_code))
        return
    except ConnectionRefusedError:
        emit("retryable")
        return
    except smtplib.SMTPException:
        emit("retryable")
        return
    except OSError:
        emit("retryable")
        return

    try:
        # Greet explicitly before any MAIL/AUTH command. local_hostname above
        # keeps EHLO from doing a reverse-DNS lookup.
        try:
            client.ehlo_or_helo_if_needed()
        except smtplib.SMTPHeloError:
            emit("fatal")
            return
        except (socket.timeout, TimeoutError):
            emit("retryable")
            return
        except smtplib.SMTPException:
            emit("retryable")
            return
        except OSError:
            emit("retryable")
            return

        if mode == "smtp":
            try:
                client.login(username, password)
            except smtplib.SMTPAuthenticationError as exc:
                emit(classify_code(exc.smtp_code))
                return
            except (socket.timeout, TimeoutError):
                # Still before DATA: the message was not sent.
                emit("retryable")
                return
            except smtplib.SMTPException:
                emit("retryable")
                return
            except OSError:
                emit("retryable")
                return

        status = exchange(client.mail, sender)
        if status is not None:
            emit(status)
            return
        status = exchange(client.rcpt, recipient)
        if status is not None:
            emit(status)
            return

        try:
            code, _ = client.data(wire)
        except smtplib.SMTPDataError as exc:
            # DATA itself was refused, so the body is rejected.
            emit(classify_code(exc.smtp_code))
            return
        except (socket.timeout, TimeoutError):
            emit("timeout")
            return
        except (smtplib.SMTPException, OSError):
            # The body may already have been transmitted: never resend.
            emit("timeout")
            return

        if 200 <= code < 300:
            # 250 DATA already accepted the message: report success first,
            # then give QUIT only a short best-effort wait.
            emit("success")
            try:
                if client.sock is not None:
                    client.sock.settimeout(2.0)
                client.quit()
            except Exception:
                pass
            return
        if 400 <= code < 500:
            emit("retryable")
        else:
            emit("fatal")
    finally:
        try:
            client.close()
        except Exception:
            pass


if __name__ == "__main__":
    try:
        main()
    except Exception:
        emit("timeout")
