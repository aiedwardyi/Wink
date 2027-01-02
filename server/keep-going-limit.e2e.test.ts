import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, assert, beforeAll, expect, it, vi } from "vitest";

import { chat, read, stop, until } from "./testing/limit-wait-chat.ts";

const models = ["gpt-6.3-astra", "gpt-6.2-astra"];
const bridge = createServer((_req, res) => { res.setHeader("content-type", "application/json").end(JSON.stringify({ counts: {}, panes: {}, sessions: {} })); });

beforeAll(async () => {
  await new Promise<void>(resolve => bridge.listen(0, "127.0.0.1", resolve));
  vi.stubEnv("OMB_TERMINAL_URL", "http://127.0.0.1:" + (bridge.address() as AddressInfo).port);
  vi.stubEnv("OMB_TERMINAL_TOKEN", "fixture");
});
afterAll(() => { vi.unstubAllEnvs(); bridge.close(); });

it("an Agentic Mode turn that hits the ChatGPT limit goes on with the second account", async () => {
  const h = await chat("codex", { astra: true, rejectAstra: false, codexLimit: true, availableCodex: true, codexModels: models, codexSlotModels: models });
  assert(h.codexSlot);
  await until(async () => expect((await h.rows()).some(row => row.text === "done from fake codex")).toBe(true));
  await until(async () => expect((await h.current()).busy).toBeFalsy());
  const { id, threadId } = await h.current();
  await stop();

  const step = "Tag the last flower bed";
  mkdirSync(join(h.dir, "task-state"), { recursive: true });
  writeFileSync(join(h.dir, "task-state", threadId + ".json"), JSON.stringify({
    v: 1, botId: id, threadId, goal: "Tag the flower beds", plan: [{ step, status: "pending" }], nextAction: step,
    completed: [], evidence: [], artifacts: [], blockers: [], updatedAt: Date.now(), updatedBy: "bot", flushReason: "turn-end", turnsAtWrite: 1,
  }));
  const fixture = join(h.codex, "fixture.json");
  writeFileSync(fixture, JSON.stringify({ ...JSON.parse(read(fixture)), FAKE_CODEX_THREAD_GATE: h.codex }));
  await h.boot();
  await h.api("bots/" + id + "/keep-going", "POST", { on: true });
  rmSync(join(h.codex, "ready"), { force: true });
  h.advance(31 * 60_000);
  await vi.waitFor(() => expect(existsSync(join(h.codex, "ready"))).toBe(true), { timeout: 90_000, interval: 100 });
  h.usage(100);
  await h.api("usage/refresh/deskCodex?fresh=1", "POST");
  writeFileSync(join(h.codex, "release"), "");
  const second = () => read(join(h.codexSlot!.home, "plan.json.turns"));
  await vi.waitFor(async () => expect(["finished", "manual"]).toContain(await h.wait()), { timeout: 60_000, interval: 200 });
  await vi.waitFor(() => expect(second() || read(join(h.dir, "limit-waits.json")).includes('"manual"')).toBeTruthy(), { timeout: 60_000, interval: 200 });
  expect({ first: h.turns().at(-1)?.includes("[Agentic Mode]"), wait: await h.wait(), secondAccountWorks: second().includes("The previous turn was interrupted. Continue") })
    .toEqual({ first: true, wait: "finished", secondAccountWorks: true });
}, 240_000);
