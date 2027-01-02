import "./ProfileFields.test-dom.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import type { UsageBoard } from "@/lib/usage-board";
import { automaticSiblings } from "../../server/automatic-selection.ts";
import { DATA_DIR } from "../../server/config.ts";
import type { Login } from "../../server/limit-rotation.ts";
import type { RateLimitsMap } from "../../server/rate-limits-store.ts";
import { createUsageBoard } from "../../server/usage-board.ts";
import { createUsageHistory } from "../../server/usage-history.ts";
import { ChatPlanMeters } from "./ChatPlanMeters";

let board: UsageBoard;
let instances: { instanceId: string; accountOf: string; accountMain: boolean; driverKind: string; models: { default: string } }[];
vi.mock("@/lib/use-usage-board", () => ({ useUsageBoard: () => ({ board, status: "ready" }) }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({ state: { instances, config: {} } }),
}));

function setup(base: string, driverKind: string, model: string, rateLimits: RateLimitsMap) {
  instances = [...rateLimits.keys()].map(instanceId => ({
    instanceId, accountOf: base, accountMain: instanceId === base, driverKind, models: { default: model },
  }));
  return createUsageBoard({
    accounts: {
      list: () => instances.map(({ instanceId: id }, generation) => ({
        id, of: base, existing: !generation, driverKind, generation, state: "ready" as const,
        status: { state: "available" as const, authenticated: true, account: id + "@example.test" },
      })),
      defaultFor: () => undefined, drains: {},
    },
    rateLimits, names: { get: () => null }, history: createUsageHistory(DATA_DIR, { schedule: vi.fn() }),
    runs: async () => ({ known: true, runs: [] }), bots: () => [{ id: "bot", name: "Atlas", base }],
  });
}

function shown(base: string) {
  applyLocale("en");
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(ChatPlanMeters, {
    identity: "bot:thread:" + base, instanceId: base, driverKind: instances[0].driverKind,
    windows: board.engines[0].accounts[0].windows.map(({ id, usedPercent, resetsAt }) => ({ id, usedPercent, resetsAt })),
    now: board.at, onOpenUsage: () => {},
  }));
  return [...host.querySelectorAll("[data-usage-meter] [data-left]")].map(node => node.textContent);
}

it("shows the quota of the account answering a fresh automatic chat", async () => {
  const now = Date.now();
  const model = "claude-opus-5-6";
  const slots: Login[] = ["claude", "second"].map((id, generation) => ({
    id, engine: "claude", base: "claude", generation, identity: id, loginKey: id,
  }));
  const rates: RateLimitsMap = new Map(slots.map(slot => [slot.id, {
    observedAt: new Date(now).toISOString(), singleWindow: true,
    windows: [{ id: "seven_day", usedPercent: slot.generation ? 20 : 100, resetsAt: now + 3_600_000 }],
  }]));
  const usage = setup("claude", "claudeAgent", model, rates);
  const [answering] = automaticSiblings("claude", model, {
    snapshot: () => slots, login: id => slots.find(slot => slot.id === id),
    allowed: () => true, stored: id => rates.get(id),
  });
  expect(answering.id).toBe("second");
  usage.turnStarted({ turnId: "turn", botId: "bot", threadId: "thread", accountId: answering.id, generation: answering.generation });
  board = await usage.read();
  expect(board.engines[0].accounts.find(a => a.bots.some(b => b.busy))?.id).toBe("second");
  expect(shown("claude")).toEqual(["80%"]);
});

it("keeps the bot's other chat on Main while one chat runs on the spare", async () => {
  const now = Date.now();
  const rates: RateLimitsMap = new Map([["claude", 100], ["second", 20]].map(([id, usedPercent]) => [String(id), {
    observedAt: new Date(now).toISOString(), windows: [{ id: "seven_day", usedPercent: Number(usedPercent), resetsAt: now + 3_600_000 }],
  }]));
  const usage = setup("claude", "claudeAgent", "claude-opus-5-6", rates);
  usage.turnStarted({ turnId: "elsewhere", botId: "bot", threadId: "other", accountId: "second", generation: 1 });
  board = await usage.read();
  expect(shown("claude")).toEqual(["0%"]);
  usage.turnStarted({ turnId: "here", botId: "bot", threadId: "thread", accountId: "second", generation: 1 });
  board = await usage.read();
  expect(shown("claude")).toEqual(["80%"]);
  usage.turnSettled("here", true);
  board = await usage.read();
  expect(shown("claude")).toEqual(["0%"]);
});
