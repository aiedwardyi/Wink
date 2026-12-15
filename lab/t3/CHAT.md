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
node lab/t3/chat/verify.ts "$cards/ram-gate.mjs" types contracts runtime chat compare shared baseline
```

The runner checks memory before each suite. Use any subset of those names for a focused run. All provider replies are scripted. These checks measure delivery only.

- `contracts` sends the first message through real T3. It also injects stale deltas, late completions and Stop races into the chat consumer. These negative controls are marked simulated.
- `runtime` checks the guarded server and projection. `chat` checks the bridge and the manual browser fixture.
- `compare` runs Wink against T3 with scripted Codex and ACP. Its new `.omb-scratch/T3-COMPARE-1214-ui-*` directory holds the screenshots and JSONL. Each file records receipts, native events, the bridge partial after every delta, selected DOM observations and provider operations at shutdown. Chromium can keep an existing event stream open while offline, so the test also cuts just the phone's event stream. It checks for a failed request and missed updates before reconnecting.
- `baseline` runs the selected original Wink tests in server/model-churn.e2e.test.ts, server/steer-queue-stop.test.ts and src/lib/drafts.test.ts using fake engines. Their Stop case queues two texts, switches the model, interrupts a partial answer and resends both texts explicitly. This control uses the original Wink server. Model names, prompts and timings differ from the browser runs.
- `compare` also includes the same two-text scenario with T3 behind the Wink composer. Use `queue` to run only that case. Check the corresponding `.omb-scratch/t3-two-drafts-*` folder for a screenshot after reload and the provider trace.
- `shared` checks scoped sessions and drives the stock native client and Wink on separate threads. Run the styled client check below for the same host with Wink styling on T3.

The picker lists `gpt-5.4` and `gpt-5.5` under **Use a local model**. Both are literal fixture IDs. The trace distinguishes requested effort from the scripted default of medium. ACP has a separate single-model profile, `scripted`. It has no effort setting.

In the Wink trial, Stop interrupts the active run with `holdQueue: true`. A dedicated Node session can issue only the bridge's two Stop commands through this adapter. The session is revoked on shutdown. The bridge waits for the held queue projection, then cancels each matching queued run by ID. It returns text in queue order only after a successful command and its matching cancelled state. A promotion to a steer also produces a cancelled state, so that state alone cannot restore a draft. Queued Cancel never falls back to interrupting a running turn.

The stopping tab keeps the first returned text in the composer and additional texts in Wink's unsent rows. Each needs its own explicit Send or Retry. Only the synthetic draft and unsent records persist across reload in that tab. No chat history is read from browser storage. A switch made during a run changes the next selection. Trying to steer a running model with a different one is unsupported. Run the `stop` suite for the focused command and bridge checks. The standalone runtime's MCP interrupt remains available for the comparison control.

## Shared host

Run the shared checks locally with the same pinned files and RAM gate.

```powershell
node lab/t3/chat/verify.ts "$cards/ram-gate.mjs" types shared
node lab/t3/chat/view-verify.ts "$cards/ram-gate.mjs"
node lab/t3/inner/verify.ts "$cards/ram-gate.mjs" --shared
```

The first command checks types and runs the original grant, access and stock client tests. The second checks the trial dividers, Steer, reloading and both a direct tap and a swipe to older history. Only the lab build suppresses the jump to the bottom when a finger lifts on Show earlier messages. The last command checks the inner types and mount contracts, then runs `compare/shared-styled.test.ts`. Each styled run prints its own `.omb-scratch/T3-SHARED-1214-ui-*` directory. It contains full-window captures, a picture manifest and `events.jsonl` with synthetic browser observations, allowed and denied RPC names, provider actions and teardown checks.

Use `withShared({ mountInner, drive })` from `compare/shared.ts` with `mountInner` from `inner/mount.ts`. The host supplies a fresh guarded page, frozen route metadata and one existing native thread ID. The callback `drive({ wink, page, host, threadId, inner, openInner })` receives Wink's ChatView and the styled T3 page. Call `await openInner(392)` for another touch context on the same native thread. The helper closes its browser contexts and revokes sessions on exit.

Wink (A) keeps the existing trial layout and controls. B is the official top-level T3 timeline and composer with the scoped inner stylesheet. Both run on one server in separate pages. No framing, full application shell or production navigation is mounted. The shared mount rejects switching threads. See [the inner entry](inner/README.md) for the standalone alternative.

Browser access requires explicit `browser: true` on the isolated runtime. A third CLI session has only orchestration read and operate permissions. Node authenticates the session check and WebSocket handshake. No browser bearer or ticket is passed to the page. The test guard permits chat writes only for the assigned thread. The native shell shares the synthetic project. The host requests uncompressed shell rows and filters current, archived and older thread rows to the assigned thread. Unrelated shell updates advance the cursor without forwarding the other thread ID. This is a two-thread test boundary, not general tenant isolation. Auxiliary RPCs outside the trial are refused. This requires synthetic data throughout the disposable host.

The 0.1.16 web client batches four stream acknowledgments. The authenticated Node socket expects them individually. The guard expands only those acknowledgments and requests the full assigned thread snapshot on its existing subscription. This lets the native timeline scroll back after reload without opening an authenticated history HTTP route. This small synthetic trial does not test paged loading or latency.

Both scripted models request Medium effort. The fixture offers no other effort. A native Stop leaves the queued follow-up available through Send now. A scripted failure has no native Retry button. The check dismisses the error and sends a new message. Wink's separate Stop behavior above is unchanged.

## Runtime boundary

The integration entry is `withChat(openT3, drive)` in `chat/browser.ts`. Inject a verified adapter from the integration harness in a disposable environment. The callback receives `openPage(contextOptions, observe)`, which installs the supplied page observer before navigation. Each call starts a fresh context on the same trial conversation. The browser build has no adapter import. Only the tests import the event fixture.

The server opens one empty workspace per session. It binds to an ephemeral IPv4 loopback port. The browser harness attaches a random session header only for that origin. The bridge checks the host, origin and session and serves a fixed set of in-memory assets and Wink routes. It has no proxy or generic runtime endpoint. Reload reconstructs the transcript and partial stream from session memory. Closing the session discards them.

- The Wink trial labels an in-place correction Steer only after the same input on the active attempt moves from pending to completed. The initial item can already say completed before the adapter processes it. A command receipt alone is ambiguous. In the scripted Codex test that withholds confirmation, Stop leaves the correction visible without a Steer label, a returned draft or a repeat send. The trial has no separate recovery notice for this case.
- A normal send starts with `queue`. During a run it requests `steer`. Ctrl+Enter requests `queue`. T3 decides delivery. The bridge only tracks receipts and rows for display.
- A steer on the same attempt retains the stream. A newer attempt resets the partial and takes ownership even when T3 returns `steered` on the same run. Stop checks the displayed message and saves the partial with Wink's stopped marker. A failed interrupt still delivers any racing completion.
- A waiting event keeps the active turn open. A delta resumes it. The final text replaces the partial reply. Retry forks only the latest user line with a fresh ID.

## Scope

One text conversation per Wink bridge. Prewarming, arbitrary edits, promoting a queued send, branch navigation, attachments, setup, group actions and unrelated Wink routes are unavailable. Reload uses the open session. Server restart recovery, live model quality and performance are untested. The session credentials last one hour. Losing the runtime event connection ends the disposable host. An explicit replay with a missing receipt is refused if its context changed. A dropped acknowledgement can still leave delivery uncertain. The chat uses a scripted provider and the MCP sender context may differ from direct user input. The comparison does not measure model quality, recall, speed or cost. No production startup code changes.
