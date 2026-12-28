import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";

import { stageList } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import type { JsonValue } from "./schema.ts";
import { boot, seed } from "./testing/start-recovery.ts";

it("keeps the name of an AI that is switched off through a start", async () => {
  seed(() => {});
  const config = join(DATA_DIR, "config.json");
  const { instances } = JSON.parse(readFileSync(config, "utf8"));
  writeFileSync(config, JSON.stringify({ instances: { ...instances, codex: { ...instances.codex, enabled: false } } }));
  const file = join(DATA_DIR, "account-names.json");
  const studio = { engine: "codex", number: 1, generation: 0, nickname: "Studio" };
  writeFileSync(file, JSON.stringify({ version: 1, accounts: { codex: studio } }));
  await boot();
  await vi.waitFor(() => expect(JSON.parse(readFileSync(file, "utf8")).accounts).toEqual({ codex: studio, slower: { engine: "codex", number: 2, generation: 0 } }), { timeout: 30_000 });
});

it.runIf(process.platform === "win32")("answers with both pending lists while startup saves are read-only", async () => {
  const { id, room } = seed((store) => {
    const bot = store.createBot({ name: "First" }, { seedMessages: false });
    const group = store.createGroup("First", [bot.id]);
    const task = store.createTask(bot.id, "Next", false)!;
    store.appendMessage(task.threadId, { role: "user", kind: "text", text: "newest" });
    return { id: bot.id, room: group.id };
  });
  const held: string[] = [];
  function hold(name: string, data?: JsonValue) {
    const file = join(DATA_DIR, name);
    mkdirSync(dirname(file), { recursive: true });
    if (data) writeFileSync(file, JSON.stringify(data));
    else stageList(file, readFileSync(file, "utf8").replace("First", "Saved"));
    chmodSync(file, 0o444);
    held.push(file);
  }
  try {
    hold("bots.json");
    hold("groups.json");
    hold("account-names.json", { version: 1, accounts: {} });
    hold("queued-sends.json", [{ botId: "", threadId: "", items: [], cancelled: ["cancelled-send-id"] }]);
    hold("side-chat/live.json", [{ pid: 0, tempDir: join(DATA_DIR, "closed") }]);
    const app = await boot();
    expect((await app.find(id)).name).toBe("Saved");
    expect((await app.find(room)).name).toBe("Saved");
  } finally {
    for (const file of held) chmodSync(file, 0o600);
  }
});
