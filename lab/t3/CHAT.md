# Wink chat trial

## Headless proof

From the Wink repository root, pass the local RAM gate path to Node 24.

```powershell
node lab/t3/chat/verify.ts "$cards/ram-gate.mjs"
```

Set `$cards` to the Orbit-cards directory. The worktree needs its locked Wink UI and TypeScript dependencies, plus a private copy of Playwright 1.66.0 in `node_modules/playwright`. Use the matching Chromium headless shell under `.omb-scratch/browsers` in Playwright's normal layout, or the unpacked Windows shell directory at `.omb-scratch/chromium`. The command downloads nothing.

The command checks types, runs the bridge tests, then drives the actual Wink composer and model picker in muted Chromium. The test supplies manual events in Node. The screenshots show synthetic text. Each run prints a new `.omb-scratch/chat-shots-*` directory with desktop, 360 px, 392 px and Verdana captures and a manifest. It closes its own browser, server and session.

## Runtime boundary

The integration entry is `withChat(openT3, drive)` in `chat/browser.ts`. Inject a verified adapter from the integration harness in a disposable environment. The callback receives `openPage(contextOptions, observe)`, which installs the supplied page observer before navigation. Each call starts a fresh context on the same trial conversation. The browser build has no adapter import. Only the tests import the event fixture.

The server opens one empty workspace per session. It binds to an ephemeral IPv4 loopback port. The browser harness attaches a random session header only for that origin. The bridge checks the host, origin and session and serves a fixed set of in-memory assets and Wink routes. It has no proxy or generic runtime endpoint. Reload reconstructs the transcript and partial stream from session memory. Closing the session discards them.

- A normal send starts with `queue`. During a run it requests `steer`. Ctrl+Enter requests `queue`. T3 decides delivery. The bridge only tracks receipts and rows for display.
- A steer on the same run retains the stream. A restart replaces the set of accepted message IDs even when the run ID stays the same. Stop verifies the displayed message before sending the thread and run IDs to the adapter.
- A waiting event keeps the active turn open. A delta resumes it. The final text replaces the partial reply. Retry forks only the latest user line with a fresh ID.

## Scope

One text conversation, one synthetic Codex instance and two picker choices. The picker records the requested model for the next send. Capability and delivery still depend on the injected adapter. The proof covers the consumer only. Prewarming, arbitrary edits, promoting a queued send, branch navigation, attachments, setup, group actions and unrelated Wink routes are unavailable. There is no production startup change.
