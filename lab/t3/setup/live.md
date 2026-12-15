# Isolated setup and host

Use a Windows x64 parent in the test build. Create a new direct child of the checkout's `.omb-scratch` for each session. Keep the approved lowercase SHA-256 in the parent. Derive the path from that pin. The only staged file is `tools/<sha256>/codex.exe`.

```js
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { scratch } from "./lab/t3/runtime/release.mjs";
import { startLiveSetup } from "./lab/t3/setup/live.mjs";
import { startLiveServer } from "./lab/t3/runtime/host.mjs";

async function boot({ sha256, model, stage, page }) {
  const root = await mkdtemp(join(scratch, "t3-live-"));
  const provider = { binaryPath: join(root, "tools", sha256, "codex.exe"), model };
  const setup = await startLiveSetup(root, { provider, sha256, stage });
  try {
    await setup.open(page);
    if (!await setup.finished) throw new Error("Setup closed");
  } finally {
    await setup.close();
  }
  return startLiveServer(root, { provider: setup.profile });
}
```

Supply a fresh isolated blank page. Install invokes the parent's optional `stage({ binaryPath, model }, signal)` callback. It must honor cancellation and place the approved file at that exact path. Alternatively, stage before setup and omit the callback. The lab never searches PATH or downloads a provider. Setup owns `setup/` and shares only `home/codex/` with the host. Both use the same restricted config and private SQLite state directory.

After the owning client finishes and a fresh account read succeeds, pass the exact frozen `setup.profile` once in the same process. Copies, cancelled sessions and replays cannot reopen the home. Close the returned host with `await server.close()`. For one-step startup, pre-stage the file in a fresh root and call `startLiveServer(root, { provider })` directly. This creates a clean home without setup.

For the chat adapter, replace the direct host call with `openT3({ root, onEvent, live: { startServer: startLiveServer, provider: setup.profile, select, receipts } })` from `lab/t3/runtime.mjs`. The parent supplies selection and receipt handling. Use separate fresh sibling directories under `.omb-scratch` for receipts, drafts, resume data, browser storage and evidence. The host root cannot contain integration data. Browser access defaults to off.

The focused proof in `runtime/live-host.test.mjs` uses synthetic files and process, HTTP and page doubles. It does not establish real provider compatibility.
