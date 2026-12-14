# Wink chat trial

## Headless proof

From the Wink repository root, pass the local RAM gate path to Node 24.

```powershell
node lab/t3/chat/verify.ts "$cards/ram-gate.mjs"
```

Set `$cards` to the Orbit-cards directory. The worktree needs its locked Wink UI and TypeScript dependencies, plus a private copy of Playwright 1.66.0 in `node_modules/playwright`. Use the matching Chromium headless shell under `.omb-scratch/browsers` in Playwright's normal layout, or the unpacked Windows shell directory at `.omb-scratch/chromium`. The command downloads nothing.

The default command checks types, runs the bridge tests, then drives the actual Wink composer and model picker in muted Chromium. The test supplies manual events in Node. Each run prints a new `.omb-scratch/chat-shots-*` directory with desktop, 360 px, 392 px and Verdana captures and a manifest.

## Isolated server checks

Use Windows x64 with the complete pinned T3 0.1.16 release already extracted at `.omb-scratch/t3-0.1.16-win32-x64`. Keep its client, dependencies and license together. The runtime checks the executable before each launch. From the checkout root, run these suites in order.

```powershell
node lab/t3/chat/verify.ts "$cards/ram-gate.mjs" types contracts runtime chat compare shared
```

The runner checks memory before each suite. Use any subset of those names for a focused run. All provider replies are scripted. These checks measure delivery only.

- `contracts` sends the first message through real T3. It also injects stale deltas, late completions and Stop races into the chat consumer. These negative controls are marked simulated.
- `runtime` checks the guarded server and projection. `chat` checks the bridge and the manual browser fixture.
- `compare` runs Wink against T3 with scripted Codex and ACP. Its new `.omb-scratch/T3-COMPARE-1214-ui-*` directory holds the screenshots and JSONL. Each file records receipts, native events, the bridge partial after every delta, selected DOM observations and provider operations at shutdown. Chromium can keep an existing event stream open while offline, so the test also cuts just the phone's event stream. It checks for a failed request and missed updates before reconnecting.
- `shared` checks scoped sessions and drives two separate threads on the same host. It opens the stock native client at the top level. The styled inner client is a separate input.

The picker lists `gpt-5.4` and `gpt-5.5` under **Use a local model**. Both are literal fixture IDs. The trace distinguishes requested effort from the scripted default of medium. ACP has a separate single-model profile, `scripted`. It has no effort setting.

In this trial Stop interrupts the active run. An unread follow-up can still run under the model selected when queued. Stop does not put that line back in the composer. The stopping view can temporarily hide a new partial and the Stop button while another view shows both. Explicit queue cancellation before pickup prevents the send. Resending requires entering the text again. A switch made during a run changes the next selection. Trying to steer a running model with a different one is unsupported.

## Shared host

Import `withShared` from `compare/shared.ts` in a gated test. Pass `{ mountInner, drive }`. The helper opens the Wink page, provisions an independent T3 thread, then calls `await mountInner({ page, host, threadId })`. Navigate the supplied page to `host.url`. The host contains only `origin`, `environmentId` and the official top-level thread URL. The helper calls `await drive({ wink, page, host, threadId, inner })` with both Playwright pages and the mount result. It closes both contexts and revokes the sessions on exit.

Browser access requires explicit `browser: true` on the isolated runtime. A third CLI session has only orchestration read and operate permissions. Node authenticates the session check and WebSocket handshake. No browser bearer or ticket is passed to the page. The test guard permits chat writes only for the assigned thread. The native shell can see shared project metadata. Auxiliary RPCs outside the trial are refused. This requires synthetic data throughout the disposable host.

## Runtime boundary

The integration entry is `withChat(openT3, drive)` in `chat/browser.ts`. Inject a verified adapter from the integration harness in a disposable environment. The callback receives `openPage(contextOptions, observe)`, which installs the supplied page observer before navigation. Each call starts a fresh context on the same trial conversation. The browser build has no adapter import. Only the tests import the event fixture.

The server opens one empty workspace per session. It binds to an ephemeral IPv4 loopback port. The browser harness attaches a random session header only for that origin. The bridge checks the host, origin and session and serves a fixed set of in-memory assets and Wink routes. It has no proxy or generic runtime endpoint. Reload reconstructs the transcript and partial stream from session memory. Closing the session discards them.

- A normal send starts with `queue`. During a run it requests `steer`. Ctrl+Enter requests `queue`. T3 decides delivery. The bridge only tracks receipts and rows for display.
- A steer on the same attempt retains the stream. A newer attempt resets the partial and takes ownership even when T3 returns `steered` on the same run. Stop checks the displayed message and saves the partial with Wink's stopped marker. A failed interrupt still delivers any racing completion.
- A waiting event keeps the active turn open. A delta resumes it. The final text replaces the partial reply. Retry forks only the latest user line with a fresh ID.

## Scope

One text conversation per Wink bridge. Prewarming, arbitrary edits, promoting a queued send, branch navigation, attachments, setup, group actions and unrelated Wink routes are unavailable. Reload uses the open session. Server restart recovery, live model quality and performance are untested. There is no production startup change.
