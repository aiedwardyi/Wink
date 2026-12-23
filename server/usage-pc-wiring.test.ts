import { mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it, vi } from "vitest";

import { isVoiceLine } from "../shared/live-call.ts";
import { listDevices, writeDeviceRecord } from "./device-sync.ts";
import { LimitWaits } from "./limit-wait.ts";
import { withoutTaker } from "./line-taker.ts";
import { redactBotAuthored, Store, type Message } from "./store.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";
import { testHome } from "./testing/test-home.ts";

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const section = (from: string, to: string) => sliceBetween(source, from, to, "server/index.ts");

it("names the relay-only PC in client messages and keeps it out of the phone picker", async () => {
  const { usagePc } = await import("./usage-pc.ts");
  const folder = mkdtempSync(join(testHome(), "devices-"));
  for (const [deviceId, name] of [["desk", "Desk PC"], ["laptop", "Laptop"]] as const) {
    writeDeviceRecord(folder, {
      deviceId, name, host: "", syncWriter: deviceId, syncKey: deviceId[0]!.repeat(43),
      syncRelayHost: deviceId.padEnd(16, "a") + ".relay.test",
    }, Date.now());
  }
  const body = section("const syncedDevices =", "const remoteRetry =") + section("function clientMessage(", "function slimMessage(");
  const js = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  const { clientMessage, syncedDevices } = evalSlice<{ clientMessage(row: Message): Message; syncedDevices(): unknown[] }>({
    syncedDeviceFolder: () => folder, profileSyncSettings: { deviceId: "laptop" }, googleSync: {}, listDevices,
    usagePc, withoutTaker, redactBotAuthored,
  }, js + "return { clientMessage, syncedDevices };", "usage projection");
  const message = clientMessage({
    id: "limit", at: 1, role: "bot", kind: "activity",
    tool: { name: "error: Plan spent", ok: false, usageLimit: { ownerDeviceId: "desk", resetsAt: null } },
  });
  expect(syncedDevices()).toEqual([]);
  expect(message.tool?.otherPc).toEqual({ name: "Desk PC" });
});

it("keeps a turn's usage wait through another task's import until a local message cancels it", () => {
  const selection = { instanceId: "claude", model: "opus" };
  const store = new Store(() => selection);
  const bot = store.createBot({}, { seedMessages: false });
  const { threadId } = bot;
  const limitWaits = new LimitWaits({
    file: join(testHome(), "waits.json"), deviceId: () => "desk",
    current: () => ({ threadId: bot.threadId, controlKey: "turn", busy: false }), usage: vi.fn(), dispatch: vi.fn(),
  });
  evalSlice({ store, limitWaits, isVoiceLine, onRoomLane: () => false, isPrivateWait: () => true },
    section("store.onChange((change) => {", "switch (change.type)") + "});", "usage listener");
  limitWaits.track(bot.id, threadId, selection);
  limitWaits.bind(threadId, "turn");
  store.adoptSyncedTask(bot.id, { threadId: "other", title: "Other", createdAt: 1 },
    [{ id: "remote", at: 2, role: "user", kind: "text", text: "From laptop" }], "remote", false);
  limitWaits.failed(threadId, "turn", { resetsAt: Date.now() + 60_000 }, "limit", []);
  limitWaits.settled(threadId, "turn", false);
  expect(limitWaits.store.all()).toMatchObject([{ threadId, state: "waiting" }]);
  store.appendMessage(threadId, { role: "user", kind: "text", text: "New local request" });
  expect(limitWaits.store.all()).toEqual([]);
});
