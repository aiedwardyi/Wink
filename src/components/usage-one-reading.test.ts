import "./ProfileFields.test-dom.ts";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import type { UsageBoard } from "@/lib/usage-board";
import { AccountService } from "../../server/accounts.ts";
import { automaticSiblings } from "../../server/automatic-selection.ts";
import { DATA_DIR } from "../../server/config.ts";
import { claudeRateLimitWindows } from "../../server/drivers/rate-limits.ts";
import type { Login } from "../../server/limit-rotation.ts";
import { hasCapacity } from "../../server/limit-wait.ts";
import { liveRateLimits, loadRateLimits, saveRateLimits, type RateLimitsMap } from "../../server/rate-limits-store.ts";
import { createSpawnUsage } from "../../server/spawn-usage.ts";
import { createUsageBoard } from "../../server/usage-board.ts";
import { createUsageHistory } from "../../server/usage-history.ts";
import { createWorkerLaunch } from "../../server/worker-launch.ts";
import { createWorkerMove } from "../../server/worker-move.ts";
import { modelLimitReached, modelWindows, percentLeft } from "../../shared/usage-limits.ts";
import { ChatPlanMeters } from "./ChatPlanMeters";

let board: UsageBoard;
let instances: { instanceId: string; accountOf: string; accountMain: boolean; driverKind: string; models: { default: string } }[];
vi.mock("@/lib/use-usage-board", () => ({ useUsageBoard: () => ({ board, status: "ready" }) }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({ state: { instances, config: {} } }),
}));
vi.mock("../../server/env-path.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/env-path.ts")>()),
  augmentedPath: () => "", cliLauncher: () => null,
}));

const OPUS = "claude-opus-5-6";
const SONNET = "claude-sonnet-5-6";
const ALICE = "alice@example.test";
const BOB = "bob@example.test";

async function world(name: string) {
  const now = Date.now();
  const dir = join(DATA_DIR, "one-reading", name);
  const configs = { claude: { driver: "claudeAgent", environment: { CLAUDE_CONFIG_DIR: join(dir, "main") } } };
  const accounts = new AccountService(dir, () => configs);
  const spare = await accounts.identify((await accounts.add("claude")).id, "spare");
  const ids = ["claude", spare.id];
  instances = ids.map((instanceId) => ({ instanceId, accountOf: "claude", accountMain: instanceId === "claude", driverKind: "claudeAgent", models: { default: OPUS } }));
  let login: string | undefined = ALICE;
  let rates: RateLimitsMap = new Map();
  const start = () => createUsageBoard({
    accounts: {
      list: () => ids.map((id) => ({
        id, of: "claude", driverKind: "claudeAgent", generation: id === "claude" ? 0 : spare.generation, existing: id === "claude", state: "ready" as const,
        status: { state: "available" as const, authenticated: true, account: id === "claude" ? login : "spare@example.test" },
      })),
      defaultFor: () => undefined, drains: {},
    },
    rateLimits: { get: (id) => rates.get(id), delete: (id) => rates.delete(id) }, names: { get: () => null },
    history: createUsageHistory(dir, { schedule: vi.fn() }), runs: async () => ({ known: true, runs: [] }), bots: () => [{ id: "bot", name: "Atlas", base: "claude" }],
  });
  let usage = start();
  let step = 0;
  const report = (id: string, info: unknown) => {
    const next = liveRateLimits({ provider: "claudeAgent", windows: claudeRateLimitWindows(info) }, new Date(now - 60_000 + ++step).toISOString(), rates.get(id));
    usage.recordReport(id, next);
    rates.set(id, next);
  };
  const resetsAt = Math.floor(now / 1000) + 3600;
  const full = (id: string, opus: number, reset = resetsAt) => report(id, { unifiedWindows: {
    five_hour: { utilization: 0.05, resetsAt }, seven_day: { utilization: 0.4, resetsAt }, seven_day_opus: { utilization: opus, resetsAt: reset },
  } });
  full(spare.id, 0.2);
  return {
    full: (opus: number, reset?: number) => full("claude", opus, reset),
    partial: () => report("claude", { rateLimitType: "five_hour", utilization: 0.1, resetsAt }),
    signIn: (next: string | undefined) => { login = next; usage.sync(); },
    restart: (next = login) => { saveRateLimits(rates, dir); rates = loadRateLimits(dir); login = next; usage = start(); usage.sync(); },
    async read(model: string) {
      const slots: Login[] = ids.map((id) => ({
        id, engine: "claude", base: "claude", generation: id === "claude" ? 0 : spare.generation, identity: id === "claude" ? login ?? ALICE : id, loginKey: id,
      }));
      const rotation = { snapshot: () => slots, login: (id: string) => slots.find((slot) => slot.id === id), allowed: () => true, stored: (id: string) => rates.get(id) };
      const turn = { instanceId: "codex", driverKind: "codex" };
      const prepare = createWorkerMove(createWorkerLaunch({
        enabled: () => true, resolveWorkerTurn: () => turn, bases: () => configs, available: () => true,
        usage: createSpawnUsage({ rateLimits: rates, refresh: async () => ({}), save() {}, environment: () => ({}) }),
      }), {
        rotation: { ...rotation, verify: async () => true, main: () => "claude", label: (slot) => slot.id },
        usage: async (row) => ({ report: rates.get(row.selection.instanceId), retryAt: 0 }),
        account: (id) => id === spare.id ? spare : undefined, models: () => undefined,
      });
      const meter = () => {
        applyLocale("en");
        const host = document.createElement("div");
        const props = { identity: "bot:thread:claude", instanceId: "claude", driverKind: "claudeAgent", model, windows: undefined, onOpenUsage: () => {} };
        host.innerHTML = renderToStaticMarkup(createElement(ChatPlanMeters, props));
        return [...host.querySelectorAll("[data-usage-meter] [data-left]")].map((node) => node.textContent);
      };
      const shown = (id: string) => modelWindows(board.engines[0]!.accounts.find((account) => account.id === id)!, model)!;
      board = await usage.read();
      const main = shown("claude");
      const idle = meter();
      const chat = automaticSiblings("claude", model, rotation)[0]?.id ?? "claude";
      const helper = await prepare({ botId: "bot", command: `claude --model ${model} 'task'`, environment: {} });
      const started = { turnId: "turn", botId: "bot", threadId: "thread", accountId: chat, generation: chat === "claude" ? 0 : spare.generation };
      usage.turnStarted(started);
      board = await usage.read();
      const busy = meter();
      const answering = shown(chat);
      usage.turnSettled("turn");
      const name = (id?: string) => id === "claude" ? "Main" : "spare";
      return {
        limited: modelLimitReached(main, model, Date.now()), main: main.map((window) => `${percentLeft(window)}%`), idle,
        answering: answering.map((window) => `${percentLeft(window)}%`), busy,
        chat: name(chat), helper: name(helper && "account" in helper ? helper.account?.id : undefined), resumes: hasCapacity({ report: rates.get("claude"), retryAt: 0 }, model, Date.now()),
      };
    },
  };
}

type World = Awaited<ReturnType<typeof world>>;
const spent = { left: ["95%", "60%", "0%"], on: "spare", resumes: false };
const unread = { left: [], on: "Main", resumes: false };
const cases: [name: string, model: string, act: (it: World) => void, expected: { left: string[]; on: string; resumes: boolean }][] = [
  ["a full reading", OPUS, (it) => it.full(1), spent],
  ["a full reading, a model with room", SONNET, (it) => it.full(1), { ...spent, on: "Main", resumes: true }],
  ["a partial reading", OPUS, (it) => { it.full(1); it.partial(); }, { ...spent, left: ["90%", "60%", "0%"] }],
  ["a partial reading, a model with room", SONNET, (it) => { it.full(1); it.partial(); }, { left: ["90%", "60%", "0%"], on: "Main", resumes: true }],
  ["a partial reading after the week renewed", OPUS, (it) => { it.full(1, Math.floor(Date.now() / 1000) - 3600); it.partial(); }, { left: ["90%", "60%"], on: "Main", resumes: true }],
  ["a renewed sign-in without its name yet", OPUS, (it) => { it.full(1); it.signIn(undefined); it.signIn(ALICE); }, spent],
  ["another login", OPUS, (it) => { it.full(1); it.signIn(BOB); }, unread],
  ["another login, then a partial reading", OPUS, (it) => { it.full(1); it.signIn(BOB); it.partial(); }, { left: ["90%"], on: "Main", resumes: false }],
  ["a restart", OPUS, (it) => { it.full(1); it.partial(); it.restart(); }, { ...spent, left: ["90%", "60%", "0%"] }],
  ["a restart into another login", OPUS, (it) => { it.full(1); it.restart(BOB); }, unread],
];

it.each(cases)("shows and chooses from one reading: %s (%s)", async (name, model, act, expected) => {
  const it = await world(name.replace(/\W+/g, "-"));
  act(it);
  const read = await it.read(model);
  expect(read).toMatchObject({ main: expected.left, idle: expected.left, chat: expected.on, helper: expected.on, resumes: expected.resumes, limited: expected.on === "spare" });
  expect(read.busy).toEqual(read.answering);
});
