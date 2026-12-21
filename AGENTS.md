# bb-plugin-threaddeck — project instructions

Public BB plugin for ThreadDeck iOS Live Activities (Protocol v2: link/code/QR pairing, heartbeat `PUT /v1/board`, push alerts).

## Rules
- **Public repository:** never commit private hostnames, personal IPs, credentials, or internal-only notes.
- Keep wire protocol (`Protocol v2` board payload & pairing contract) compatible with `threaddeck-relay` and `threaddeck-ios`.
- Never change the released plugin id (`threaddeck`) or break existing settings/pairing state migrations.
- Run `./verify` (`VERIFY PASS`) before committing, tagging a release, or reloading the local BB plugin.
