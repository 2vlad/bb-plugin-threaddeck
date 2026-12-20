# bb-plugin-threaddeck

BB plugin for **ThreadDeck** — mirror active threads onto your iPhone Lock Screen and Dynamic Island (iOS 18+) with 4-color urgency alerts and tap-to-open links.

## Quick start

1. Install this plugin in BB.
2. Run `bb threaddeck pair` and scan the QR code in the ThreadDeck iOS app.
3. Optional: switch `privacyMode` to `masked` in plugin settings to hide thread titles and host URLs.

## CLI

- `bb threaddeck pair` — create/re-pair channel and display QR, deep link, and 6-digit code
- `bb threaddeck status [--json]` — inspect sync status and tracked threads
- `bb threaddeck sync` — push current board state immediately
- `bb threaddeck reset` — clear local channel token

## Development

```bash
npm install
./verify
```
