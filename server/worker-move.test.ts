import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";

import type { AccountContext } from "./account-policy.ts";
import { DATA_DIR } from "./config.ts";
import type { Login } from "./limit-rotation.ts";
import { createWorkerMove } from "./worker-move.ts";
import type { WorkerMove } from "./worker-panes.ts";
import type { WorkerResume } from "./worker-resume.ts";

const ID = "00000000-0000-4000-8000-000000000001";
const NOW = Date.UTC(2026, 9, 4);
const MINUTE = 60_000;
let serial = 0;

function fixture(offers?: (id: string, model: string) => boolean) {
  const root = join(DATA_DIR, `move-${++serial}`);
  const slots: Login[] = [1, 2, 3, 4].map((n) => ({ id: `claude${n}`, base: "claude1", engine: "claude", generation: 0, identity: `login${n}`, loginKey: `key${n}` }));
  const file = (id: string) => join(root, id, "projects", "work", `${ID}.jsonl`);
  const put = (id: string, text: string) => {
    mkdirSync(dirname(file(id)), { recursive: true });
    writeFileSync(file(id), text);
  };
  put("claude1", "first");
  const launch = vi.fn(async ({ resume }: { resume: WorkerResume }, _spare?: (main: AccountContext) => Promise<AccountContext | undefined>) => ({ kind: "managed", session: { model: "opus" }, resume }));
  const full = new Set<string>();
  const usage = vi.fn(async ({ selection }: { selection: { instanceId: string } }) => ({ retryAt: 0, report: { observedAt: new Date(NOW).toISOString(),
    windows: ["five_hour", "seven_day"].map((id) => ({ id, usedPercent: full.has(selection.instanceId) ? 100 : 10, resetsAt: null })) } }));
  const models = vi.fn((_id: string) => ({ default: "opus", options: [] }));
  const unpaid = new Set<string>();
  // SAFETY: a move passes the launch on and reads only an account's id, home and generation.
  const run = createWorkerMove(launch as never, { usage, models, now: () => NOW, account: (id) => ({ id, home: join(root, id), generation: 0 }) as never, rotation: {
    offers, snapshot: refused => structuredClone(slots.filter(slot => slot.id === refused || !unpaid.has(slot.id))),
    login: (id, refused) => slots.find(slot => slot.id === id && (refused || !unpaid.has(id))), allowed: () => true, verify: async () => true, main: (base) => base, label: (slot) => slot.id } });
  const move = async (worker: Partial<WorkerMove> = {}) => {
    await run({ botId: "bot", command: "claude", environment: {}, move: { engine: "claude", accountId: "claude1", accountGeneration: 0, nativeId: ID, model: "opus", template: { executable: "claude", args: [] }, ...worker } });
    return launch.mock.lastCall![0].resume;
  };
  return { file, put, launch, usage, models, move, run, full, unpaid };
}

it("goes past a sign-in that cannot be checked or started", async () => {
  const f = fixture();
  f.usage.mockRejectedValueOnce(new Error("offline"));
  f.launch.mockRejectedValueOnce(new Error("Conflicting worker account selector"));
  expect((await f.move()).accountId).toBe("claude4");
  expect(f.launch.mock.calls.map(([{ resume }]) => resume.accountId)).toEqual(["claude3", "claude4"]);
});

it("moves a spent pane by its short name, skipping an unpaid account", async () => {
  const f = fixture(() => false);
  f.unpaid.add("claude2");
  f.models.mockReturnValue({ default: "claude-opus-5-6", options: [] });
  expect((await f.move()).accountId).toBe("claude3");
});

it("goes past a sign-in without the worker's model", async () => {
  const f = fixture();
  f.models.mockImplementation((id) => ({ default: id === "claude2" ? "haiku" : "opus", options: [] }));
  expect((await f.move()).accountId).toBe("claude3");
});

it("keeps the sign-ins it left out of one search only", async () => {
  const f = fixture();
  expect(await f.move({ accountId: "claude2", left: { at: NOW - MINUTE, ids: ["claude1"] } })).toMatchObject({ accountId: "claude3", left: { at: NOW, ids: ["claude1", "claude2"] } });
  expect(await f.move({ accountId: "claude2", left: { at: NOW - 11 * MINUTE, ids: ["claude1"] } })).toMatchObject({ accountId: "claude1", left: { at: NOW, ids: ["claude2"] } });
});

it("never writes over a conversation the next sign-in already has", async () => {
  const f = fixture();
  f.put("claude2", "another one");
  expect(await f.move()).toMatchObject({ accountId: "claude2", fresh: true });
  expect(readFileSync(f.file("claude2"), "utf8")).toBe("another one");
});

it("starts nothing for a worker whose own sign-in changed", async () => {
  const f = fixture();
  await expect(f.move({ accountGeneration: 1 })).rejects.toThrow("Worker account is unavailable or signed out");
  expect(f.launch).not.toHaveBeenCalled();
});

it.each([false, true])("finds the next sign-in for a helper when Main is spent or unpaid (past due %s)", async pastDue => {
  const f = fixture();
  if (pastDue) f.unpaid.add("claude1");
  f.full.add("claude2");
  await f.run({ botId: "bot", command: "claude 'go'", environment: {} });
  const spare = f.launch.mock.lastCall![1]!;
  // SAFETY: the search reads only a Main's id and generation.
  const main = { id: "claude1", of: "claude1", generation: 0, home: "" } as AccountContext;
  expect(await spare(main)).toMatchObject({ id: "claude3" });
  expect(f.usage.mock.calls.map(([{ selection }]) => selection.instanceId)).toEqual(["claude2", "claude3"]);
  for (const id of ["claude3", "claude4"]) f.full.add(id);
  expect(await spare(main)).toBeUndefined();
});

it("finds the ready spare for a helper when Main is signed out", async () => {
  const f = fixture();
  const signedOutMain: Login = { id: "claude1", base: "claude1", engine: "claude", generation: 0, identity: "login1", loginKey: "key1" };
  f.unpaid.add("claude1");
  const launch = vi.fn(async (_input: unknown, findSpare?: (main: AccountContext, model?: string) => Promise<AccountContext | undefined>) => ({ findSpare }));
  const run = createWorkerMove(launch as never, {
    usage: f.usage, models: f.models, now: () => NOW,
    account: (id) => ({ id, of: "claude1", home: "", generation: 0 }) as never,
    rotation: {
      signedOut: (id) => id === "claude1" ? signedOutMain : undefined,
      snapshot: (_refused, source) => [
        ...(source ? [source] : []),
        { id: "claude2", base: "claude1", engine: "claude", generation: 0, identity: "login2", loginKey: "key2" },
      ],
      login: (id) => id === "claude2" ? { id: "claude2", base: "claude1", engine: "claude", generation: 0, identity: "login2", loginKey: "key2" } : undefined,
      allowed: () => true, verify: async () => true, main: () => "claude1", label: (slot) => slot.id,
    },
  });
  await run({ botId: "bot", command: "claude 'go'", environment: {} });
  const spare = launch.mock.lastCall![1]!;
  expect(await spare({ id: "claude1", of: "claude1", generation: 0, home: "" } as AccountContext)).toMatchObject({ id: "claude2" });
});
