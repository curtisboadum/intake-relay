# Tier B staging status

**Status: verified on a free temporary staging path, 22 December 2026.**

See [tier-b-evidence.md](tier-b-evidence.md) for the controlled journey, received-message hash, DKIM/SPF/DMARC checks, replay result and limits.

## Verified

- Separate workspace pinned to `staging`, never reused from capture mode.
- Public HTTPS customer form through a free Serveo SSH tunnel, with synthetic-test notice and noindex.
- Staff sign-in and approval through the public HTTPS route.
- One real Gmail SMTP reply accepted and received in an external disposable test mailbox.
- DKIM cryptographically verified from the received message; SPF sender IP checked against Gmail's published range; DMARC alignment checked against the published Gmail record.
- Replay and identical duplicate returned the original receipt; delivery count remained 1.

## Limits

The disposable receiving service does not emit a receiver `Authentication-Results` header, so the three checks were performed independently from the received source and live DNS. The tunnel URL was temporary and had no edge bot service. A live provider timeout was not forced; timeout quarantine is covered by tests. No durable public host, paid account, custom domain or DNS change was used. No publication occurred.
