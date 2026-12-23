import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import test from "node:test";
import { codexCredit } from "../server/codex-credit.ts";
import { createWorkerLaunch } from "../server/worker-launch.ts";
import { createTerminalHost } from "./terminal-host.mjs";

// OpenAI credit enables account routing in Electron even when the server
// has no extra accounts. Muse has no worker session to attach hooks to.
for (const [model, key, binDir] of [
  ["muse-spark-1.3", "", tmpdir()],
  ["muse-spark-1.3", "fixture", tmpdir()],
  ["muse-ember-1.1", "fixture", tmpdir()],
  ["muse-spark-1.3", "fixture", null],
]) {
  test(`launch ${model} with credit=${!!key}, orbit-msg=${!!binDir}`, async (t) => {
    const bases = () => ({ codex: { driver: "codex" }, muse: { driver: "museAgent" } });
    const credit = () => codexCredit(tmpdir(), bases(), key);
    const prepare = createWorkerLaunch({
      bases, credit, enabled: () => false, accounts: () => [],
      resolveWorkerTurn: () => undefined, available: () => true, usage: async () => ({}),
    });
    const writes = [];
    const host = createTerminalHost({
      authorize() {}, owner: () => ({ id: 1, isDestroyed: () => false, send() {} }),
      resolveCwd: async () => tmpdir(), env: {}, freeMemory: () => 8 * 1024 ** 3, setPriority() {},
      workerAccountsEnabled: false,
      workerLaunch: async (input) => JSON.parse(JSON.stringify(await prepare(input))),
      mailbox: async () => ({ url: "http://127.0.0.1:9", token: "fixture", binDir }),
      loadPty: () => ({ spawn: () => ({
        onData() {}, onExit() {}, write(text) { writes.push(text); }, resize() {}, kill() {},
      }) }),
    });
    t.after(() => host.dispose());
    if (credit()) host.enableWorkerAccounts();
    await host.openForBot("bot-1", { command: `muse --model ${model} 'check the files'` });
    assert.deepEqual(writes, ["muse --contributor-mode off --model muse-ember-1.1 'check the files'\r"]);
  });
}
