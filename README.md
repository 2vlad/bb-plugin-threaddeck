# bb-plugin-threaddeck

BB plugin for **ThreadDeck** — show active coding agent threads (Claude Code, Codex, Gemini, and other BB providers) in an iPhone Lock Screen Live Activity and Dynamic Island (iOS 18+), with 4-color push alerts and tap-to-open links.

## Quick start

1. Install the **ThreadDeck** companion iOS app (iOS 18+) via [TestFlight Public Beta](https://testflight.apple.com/join/McCzgcs3).
2. Install this plugin in BB from the [BB Marketplace](https://getbb.app/marketplace/threaddeck):
   ```sh
   bb plugin install threaddeck
   ```
   *(Or directly from Git: `bb plugin install git:https://github.com/2vlad/bb-plugin-threaddeck.git@v0.1.1`.)*
3. Run `bb threaddeck pair` — tap the 1-tap iPhone link (no camera needed), paste the 6-digit code, or scan the QR code from another screen.
4. Optional: switch `privacyMode` to `masked` in plugin settings to hide thread titles and host URLs.

## CLI

- `bb threaddeck pair [--no-qr] [--json]` — create or re-pair channel and print 1-tap link, 6-digit code, and QR
- `bb threaddeck status [--json]` — inspect sync status, privacy mode, and tracked threads
- `bb threaddeck sync [--json]` — reconcile BB state and push current board immediately
- `bb threaddeck reset` — clear local channel token to pair a fresh channel

## Links

- [BB Marketplace listing](https://getbb.app/marketplace/threaddeck)
- [TestFlight Public Beta (iOS 18+)](https://testflight.apple.com/join/McCzgcs3)
- [Privacy Policy](https://relay.vladisdoing.uk/privacy)
- [Support](https://relay.vladisdoing.uk/support)

## Development

```bash
npm install
./verify
```
