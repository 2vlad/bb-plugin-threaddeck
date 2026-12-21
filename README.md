# bb-plugin-threaddeck

BB plugin for **ThreadDeck** — mirror active coding threads onto your iPhone Lock Screen and Dynamic Island (iOS 18+) with 4-color urgency alerts and tap-to-open links.

## Quick start

1. Install the **ThreadDeck** companion iOS app (iOS 18+) via [TestFlight Public Beta](https://testflight.apple.com/join/McCzgcs3).
2. Install this plugin in BB (from the BB Marketplace or `bb plugin install github:2vlad/bb-plugin-threaddeck`).
3. Run `bb threaddeck pair` — tap the 1-tap iPhone link (no camera needed), paste the 6-digit code, or scan the QR code from another screen.
4. Optional: switch `privacyMode` to `masked` in plugin settings to hide thread titles and host URLs.

## CLI

- `bb threaddeck pair [--no-qr] [--json]` — create or re-pair channel and print 1-tap link, 6-digit code, and QR
- `bb threaddeck status [--json]` — inspect sync status, privacy mode, and tracked threads
- `bb threaddeck sync [--json]` — reconcile BB state and push current board immediately
- `bb threaddeck reset` — clear local channel token to pair a fresh channel

## Links

- [TestFlight Public Beta](https://testflight.apple.com/join/McCzgcs3)
- [Privacy Policy](https://relay.vladisdoing.uk/privacy)
- [Support](https://relay.vladisdoing.uk/support)

## Development

```bash
npm install
./verify
```
