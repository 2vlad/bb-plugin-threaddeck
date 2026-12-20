## What you get

ThreadDeck mirrors your active coding threads onto an iPhone Lock Screen card and Dynamic Island using a 4-color urgency grid:

- **Alert (coral)** for failed runs, CI/verify failures, blockers, or pending deploys.
- **Waiting (amber)** when an agent asks a question, requests a choice, or pauses for approval.
- **Done (emerald)** for recently completed unread threads.
- **Working (steel)** for actively running turns and background subagents.

Every tile on the Lock Screen links straight back to that thread in BB, and the companion iOS app shows the full list of active threads across all paired machines.

## How it works

1. Install the **ThreadDeck** companion app on your iPhone (iOS 18+).
2. Run `bb threaddeck pair` in BB to generate a one-time QR code, `threaddeck://pair` link, and 6-digit fallback code.
3. Scan the QR code on your iPhone. The plugin pushes board state snapshots and 2-minute heartbeats over outbound HTTPS to the ThreadDeck Relay — no inbound ports, tunnels, or Apple Developer keys required.

Multiple BB machines can pair with the same iPhone, and one machine can broadcast to several devices. When your machine sleeps, the relay detects missed heartbeats after 6 minutes and freezes timers with an offline indicator.

## Privacy and requirements

- Choose **Titles** mode (thread titles and tap-to-open links) or **Masked** mode (generic `Thread 1` labels, no titles or host URLs leave your machine) in plugin settings.
- Requires BB `>=0.52` and the ThreadDeck iOS app on iOS 18 or later.
- You can point `relayUrl` to your own self-hosted relay at any time.
