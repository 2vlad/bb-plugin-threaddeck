---
name: threaddeck
description: Pair BB with the ThreadDeck iOS Live Activities app, inspect active board status, force sync, or reset channel credentials. Use when the user asks to connect their iPhone, show a pairing QR code, check ThreadDeck sync status, or troubleshoot Lock Screen / Dynamic Island notifications.
---

# ThreadDeck (iOS Live Activities)

Use the `bb threaddeck` CLI commands to manage iPhone Live Activities pairing and sync:

- Pair a new iPhone (or add a second device): `bb threaddeck pair`
  - Prints a terminal QR code, a `threaddeck://pair?secret=...` deep link, and a 6-digit fallback code (valid for 10 minutes).
- Inspect plugin status, privacy mode, heartbeat time, and tracked threads: `bb threaddeck status` (or `--json`).
- Force an immediate board push to the relay: `bb threaddeck sync`.
- Reset local channel credentials and start a fresh channel: `bb threaddeck reset`.

Configuration lives in BB plugin settings (`enabled`, `privacyMode`: `titles` | `masked`, `hostLabel`, `relayUrl`, `includeChildThreads`, `keepDoneSeconds`, `staleReadAlertSeconds`).
