# T3 server trial

This Windows x64 lab runs the T3 Code 0.1.16 server against scripted local providers. It has no Wink startup hook, UI or production dependency. Use synthetic prompts only.

## Run

From the worktree root in PowerShell 7 with Node 24.22 or later, run the following commands. Setup needs the public npm registry and upstream release on first use. A populated worktree can verify and run offline.

```powershell
node lab/t3/runtime/setup.mjs
$cards = Join-Path $HOME 'Desktop/Projects/Orbit-extras/Orbit-cards'
node "$cards/ram-gate.mjs" && node --test --test-concurrency=1 lab/t3/runtime/*.test.mjs
```

The official `t3@0.1.16` package is a downloader. Setup checks its repository, SHA-512 and launcher digest. It stages the launcher's Windows archive under `.omb-scratch`, verifies SHA-256 and keeps the MIT license with the release. The adapter runs the verified executable directly. It never runs an installer or updates the runtime.

## Call from a test

```js
import { mkdtemp } from "node:fs/promises";
import { resolve } from "node:path";
import { openT3 } from "./lab/t3/runtime.mjs";

const root = await mkdtemp(resolve(".omb-scratch/wink-"));
const answer = Promise.withResolvers();
const server = await openT3({
  root,
  onEvent(event) {
    if (event.type === "done") answer.resolve(event.text);
    if (event.type === "error") answer.reject(new Error(event.text));
  },
});
try {
  await server.send({
    threadId: "thread 1", messageId: "message 1", text: "first",
    engine: "codex", model: "gpt-5.4", mode: "queue",
  });
  console.log(await answer.promise);
} finally {
  await server.close();
}
```

Use a fresh, absolute, empty local directory per session. The parent must exist. The caller owns the directory and its contents after close.

| Engine | Model | Scripted behavior |
| --- | --- | --- |
| `codex` | `gpt-5.4`, `gpt-5.5` | Codex app-server over stdio. Send `hold` for a partial answer, `question` for input that replies `Answered <text>.` or `failure` for a provider error. |
| `acp` | `scripted` | Local ACP command. Send `trial-park` then steer with `trial-continue` to exercise a restart. |

Other selections reject. The fixtures implement only the protocol paths exercised here. The Wink layout shows an input request as Wink's question card and sends its one answer, or the dismissal text, to T3. Live accounts, model quality and real provider compatibility are outside this trial.

## Delivery and events

- `send` takes opaque Wink IDs and `queue` or `steer`. It returns T3's `{runId, delivery}`. T3 owns the queue. Only short launch, configure and send calls are serialized per thread. An idle steer or a selection change during a steer rejects.
- `stop({threadId, runId})` interrupts that run or cancels it while queued. It never asks T3 to stop the whole thread.
- `onEvent` receives `{threadId, messageId, runId, type, text}`. Append `delta` text. Use `done` as the full final answer. A `waiting` event exposes the prompt. Other terminal types are `interrupted` and `error`.
- The live subscription tracks T3 sequences, message IDs, attempt IDs and root nodes. After steering, subsequent output belongs to the latest accepted message. T3 can report `steered` even when it starts a second attempt on the same run. Superseded attempts cannot complete the replacement.
- Replaying the same message in one session returns the previous receipt without sending twice. Conflicting reuse of an ID rejects. A lost subscription fails active runs. The trial does not reconnect or reopen old workspaces.
- `close()` is idempotent. It closes the transports, signals this child, waits for exit and revokes the two short-lived local sessions.

## Isolation and evidence

T3 starts hidden with `--no-browser` and a new project under `work`. The adapter checks its PID, version and ephemeral loopback origin before connecting. The CLI issues a scoped MCP session for thread tools and a read-only session for orchestration v2 events. T3 adds its normal sender note to MCP prompts.

Home, app data, provider paths, temp files and T3 state live under the disposable root. The release performs its standard read-only Windows machine policy check. Node permissions limit filesystem access. The preload blocks outbound sockets, fetch, DNS, other listeners and non-fixture commands. It redirects the two configured executable paths to hidden Node fixtures with restricted file permissions. Telemetry and port discovery are off. The preload applies to the pinned Node runtime. It provides no OS-level containment.

Node 26 disables `fsync` in permission mode. The preload skips that operation only for tracked temporary files under the trial root. Crash durability is untested. Inspect `isolation.log`, `fixture.ndjson` and the closed `t3/userdata/statev2.sqlite` for evidence. Keep the home private because T3 creates local signing material in `t3/userdata/secrets`.
