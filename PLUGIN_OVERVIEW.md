## What you get

ThreadDeck mirrors your active coding threads onto an iPhone Lock Screen Live Activity and Dynamic Island as a 4-color urgency grid or compact list:

- **Alert (coral)** for failed runs, CI/verify failures, blockers, or pending deploys.
- **Waiting (amber)** when an agent asks a question, requests a choice, or pauses for approval.
- **Done (emerald)** for recently completed unread threads.
- **Working (steel)** for actively running turns and background subagents.

Every tile on the Lock Screen links straight back to that thread in BB, and the companion iOS app shows the full list of active threads across all paired machines. On-device iOS 18+ timers tick locally without per-minute push churn.

## How it works

1. Install the free **ThreadDeck** companion app on your iPhone (iOS 18+) from the [App Store](https://apps.apple.com/app/id6849858433).
2. Install this plugin (`bb plugin install threaddeck`) and run `bb threaddeck pair` in BB to generate a 1-tap iPhone pairing link, a 6-digit code, and a QR code.
3. Tap the link on your iPhone (no camera required), paste the 6-digit code, or scan the QR code from another screen. The plugin pushes board state snapshots and 2-minute heartbeats over outbound HTTPS to the ThreadDeck Push Relay — no inbound ports, tunnels, or Apple Developer keys required.

Multiple BB machines can pair with the same iPhone, and one machine can broadcast to several devices. When your machine sleeps, the relay detects missed heartbeats after 6 minutes and freezes timers with an offline indicator.

## Privacy and requirements

- Choose **Titles** mode (thread titles and tap-to-open links) or **Masked** mode (generic `Thread 1` labels, no titles or host URLs leave your machine) in plugin settings.
- Requires BB `>=0.52`, the free ThreadDeck iOS app on iOS 18 or later, and outbound HTTPS access to the ThreadDeck Push Relay (`https://relay.vladisdoing.uk`).
- Read the [Privacy Policy](https://relay.vladisdoing.uk/privacy) and [Support guide](https://relay.vladisdoing.uk/support).
