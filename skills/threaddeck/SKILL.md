---
name: threaddeck
description: Pair BB with the ThreadDeck iOS Live Activities app, inspect active board status, force sync, or reset channel credentials. Use when the user asks to connect their iPhone, show a pairing link/code/QR, check ThreadDeck sync status, or troubleshoot Lock Screen / Dynamic Island notifications.
---

# ThreadDeck (iOS Live Activities)

Companion iOS app (iOS 18+, Free): https://apps.apple.com/app/id6849858433

Use the `bb threaddeck` CLI commands to manage iPhone Live Activities pairing and sync:

- Pair a new iPhone (or add a second device): `bb threaddeck pair` (pass `--no-qr` on mobile)
  - Prints a 1-tap HTTPS pairing link (`https://relay.vladisdoing.uk/pair?...`, no camera needed), a 6-digit code, a `threaddeck://pair?secret=...` deep link, and a terminal QR code (valid for 10 minutes).
- Inspect plugin status, privacy mode, heartbeat time, sidebar bridge, and tracked threads: `bb threaddeck status` (or `--json`).
- Reconcile BB state and force an immediate board push to the relay: `bb threaddeck sync`.
- Reset local channel credentials and start a fresh channel: `bb threaddeck reset`.

Configuration lives in BB plugin settings (`enabled`, `privacyMode`: `titles` | `masked`, `hostLabel`, `relayUrl`, `appBaseUrl`, `includeChildThreads`, `includeHiddenThreads`, `keepDoneSeconds`, `staleReadAlertSeconds`).
