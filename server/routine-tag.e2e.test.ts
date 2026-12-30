import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { boot, home, listed, on, seed } from "./testing/start-recovery.ts";

it("a routine that names a teammate bot still points its bot at that teammate", async () => {
  const receipts = join(home, "receipts");
  rmSync(receipts, { force: true });
  const bot = seed(store => {
    store.createBot({ name: "Ben", modelSelection: on("codex") }, { seedMessages: false });
    return store.createBot({ name: "Gate", modelSelection: on("codex") }, { seedMessages: false });
  }, { FAKE_TEAM_HOME: home, FAKE_ENGINE: "codex" });
  writeFileSync(listed("codex"), "");
  writeFileSync(listed("slower"), "");
  const app = await boot();
  const made = await app.call("POST", "routines", {
    name: "Forecast", prompt: "Ask @Ben for the forecast, then create notes/team-check.txt with the word ok ticket-1",
    botId: bot.id, runOn: "maus", enabled: false, schedule: { type: "once", at: Date.now() + 3_600_000 },
  });
  expect(made.status).toBe(201);
  expect((await app.call("POST", "routines/" + made.body.routine.id + "/run")).status).toBe(201);
  await vi.waitFor(() => expect(existsSync(receipts)).toBe(true), { timeout: 60_000, interval: 100 });
  const { system, prompt } = JSON.parse(readFileSync(receipts, "utf8").split("\n")[0]!);
  expect(prompt).toContain("Ask @Ben for the forecast");
  expect((system + prompt).match(/The user tagged @Ben \(ask_bot/)?.[0] ?? "no word about Ben").toBe("The user tagged @Ben (ask_bot");
}, 150_000);
