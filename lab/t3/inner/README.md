# Wink trial with the T3 web client

Arm B mounts the official T3 0.1.16 thread route in an isolated Chromium page. T3 owns the timeline, composer, streaming, progress, history, model selections and turn controls. Only the style sheet and the test harness are local. The release keeps its MIT license and bundled third-party notices.

## Shared mount

The guarded comparison uses one pinned host with two independent synthetic threads. Run from the repository root using the Orbit-cards directory in `$cards` and the local dependencies in [CHAT.md](../CHAT.md).

```powershell
node lab/t3/chat/verify.ts "$cards/ram-gate.mjs" types shared
node lab/t3/inner/verify.ts "$cards/ram-gate.mjs" --shared
```

In a gated test under `lab/t3/compare`, pass the entry directly to the existing host.

```ts
import { mountInner } from "../inner/mount.ts";
import { withShared } from "./shared.ts";

await withShared({
  mountInner,
  async drive({ wink, page, inner, threadId }) {
    await wink.locator("textarea[data-orbit-composer]").waitFor();
    await page.reload();
    await inner.showThread(threadId);
    await inner.root.getByTestId("composer-editor").waitFor();
  },
});
```

The shared host binds the supplied browser context to one frozen `{ origin, environmentId, url }` object. The mount checks its identity and the exact assigned thread before navigation. It applies `wink.css` on that page and its reloads. `showThread` accepts only that thread. Authentication, network routing and browser lifetime belong to `withShared`. No credential is provided to this mount. The two pages retain their own chat layouts. B hides T3's sidebar and header. The trial has no shared outer navigation.

## Standalone mount

```ts
import { mountInner } from "./inner/mount.ts";

const panel = await mountInner({ page, host, threadId });
try {
  const chat = panel.root;
  await chat.locator("[data-chat-column]").waitFor();
  await panel.showThread(otherThreadId);
} finally {
  await panel.dispose();
}
```

- Call from Node in `lab/t3`. Supply a fresh Playwright Page with its own disposable context. Block service workers, permissions and downloads. Use a hidden, muted Chromium process in a clean environment as in `proof.ts`.
- Pass the running isolated `startServer` host with `origin`, `cwd` and a dedicated, temporary, non-owner `browserToken`. Its only permissions are `orchestration:read` and `orchestration:operate`. Use native IDs of existing trial threads. The original MCP credential is restricted to MCP. The observer cannot send.
- T3 forbids framing. Keep the thread as the top-level document. The root locator points to the native React root. An outer layout can sit alongside it. T3 navigation, header and project controls are hidden by scoped CSS.
- `showThread(id)` uses T3's thread selection handler or an existing browser history entry. A thread absent from both opens directly through the official route. Reapply any outer layout on a new document. Await the desired message after switching to measure when content is visible.
- `dispose()` closes the dedicated browser context. The caller closes the browser, MCP session and host. Keep the whole trial disposable. T3's permissions reminder may appear in a fresh context. The proof dismisses it without changing grants.

## Standalone verification

Run from the repository root on Windows x64 using Node 24. Set `$cards` to the Orbit-cards directory and `$trial` to the prepared T3 trial root at `3525d325`. The inputs are the reviewed runtime files, `.omb-scratch/t3-0.1.16-win32-x64.zip` and the extracted release's `LICENSE`. Reuse arm A's private TypeScript and Playwright 1.66.0 dependencies and matching unpacked `.omb-scratch/chromium/chrome-headless-shell.exe`.

```powershell
node lab/t3/inner/verify.ts "$cards/ram-gate.mjs" "$trial"
```

The check gates memory, typechecks this directory, runs the request and permission tests and drives the official browser. It verifies the adapter sources, archive, executable and license, with no downloads. `stage.ts` uses a private copy of the adapter. That copy issues and revokes the separate browser session and also masks OS identity and network interfaces. The original network and process denials remain in force. Without the interface restriction, T3's remote target discovery can fail during configuration.

The session travels in an HttpOnly cookie. The browser can load the loopback client, its bootstrap resources, selected thread history and native WebSocket. Other requests, including observability posts, are blocked. The WebSocket grants apply to the whole disposable host. Use synthetic threads only.

Each run prints a private `.omb-scratch/T3-INNER-1214.evidence-*` directory with full-window captures, a picture manifest and the isolated server's fixture trace. The proof checks session revocation and fixture exits. It uses the host's scripted provider. Both models advertise Medium effort only. The tested provider failure has no Retry button and the fixture cannot roll back an edit. A later send exercises recovery with a new message. The switch and history checks verify visibility, with no performance comparison or production integration.
