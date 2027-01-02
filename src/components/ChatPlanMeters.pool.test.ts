import "./ProfileFields.test-dom.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import type { UsageBoard } from "@/lib/usage-board";
import { DATA_DIR } from "../../server/config.ts";
import type { RateLimitsMap } from "../../server/rate-limits-store.ts";
import { createUsageBoard } from "../../server/usage-board.ts";
import { createUsageHistory } from "../../server/usage-history.ts";
import { createUsageRefresh } from "../../server/usage-refresh.ts";
import { modelLimitReached, modelWindows } from "../../shared/usage-limits.ts";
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

it("shows the selected Gemini model's remaining week when only Claude and GPT ran out", async () => {
  const now = Date.now();
  const model = "gemini-4-hydrogen-low";
  const weekly = (id: string, remaining: number) => ({
    id, name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: remaining,
    reset_time: new Date(now + 3_600_000).toISOString(),
  });
  const refresh = createUsageRefresh({ antigravity: async () => ({ groups: [
    { name: "Gemini Models", buckets: [weekly("gemini-weekly", 0.7)] },
    { name: "Claude and GPT models", buckets: [weekly("3p-weekly", 0)] },
  ] }) });
  const { report } = await refresh("antigravityAgent", { instanceId: "antigravity" });
  const usage = setup("antigravity", "antigravityAgent", model, new Map([["antigravity", report!]]));
  board = await usage.read();
  const account = board.engines[0].accounts[0];
  expect(modelWindows(account, model)).toMatchObject([{ usedPercent: 30 }]);
  expect(modelLimitReached(modelWindows(account, model), model, now)).toBe(false);
  expect(shown("antigravity")).toEqual(["70%"]);
});
