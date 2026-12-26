import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

import { afterEach, expect, it } from "vitest";

import { askStates } from "../shared/open-question.ts";
import type { Message } from "./store.ts";
import { CONFLICT_NOTICE, CONFLICT_NOTICE_V2 } from "./thread-sync.ts";
import { removeTestData, testHome } from "./testing/test-home.ts";
import type { Snapshot, TestArgs, TestResult } from "./testing/thread-sync-v2-pc.ts";

const LOW = "1a000000-0000-4000-8000-000000000000";
const HIGH = "fc000000-0000-4000-8000-000000000000";
const isConflictNotice = (message: { tool?: { name?: string } }) =>
  [CONFLICT_NOTICE, CONFLICT_NOTICE_V2].some((notice) => message.tool?.name === `error: ${notice}`);

const roots: string[] = [];
const syncPeers: Array<{ close(): Promise<void> }> = [];

const temp = (prefix = "branch-merge-") => {
  const dir = mkdtempSync(join(testHome(), prefix));
  roots.push(dir);
  return dir;
};

function pc(folder: string, deviceId: string, writer?: string) {
  const dataDir = temp(`pc-${deviceId}-`);
  const worker = new Worker(new URL("./testing/thread-sync-v2-pc.ts", import.meta.url), {
    workerData: { folder, dataDir, deviceId, enabled: true, legacy: false, auto: false, writer },
    env: { ...process.env, OMB_DATA_DIR: dataDir, OMB_THREAD_SYNC_V2: "1" },
    execArgv: ["--experimental-strip-types"],
  });
  let seq = 0;
  const pending = new Map<number, { resolve(value: TestResult): void; reject(error: Error): void }>();
  let gone: Error | undefined;
  worker.on("message", ({ id, value, error }: { id: number; value: TestResult; error?: string }) => {
    const req = pending.get(id);
    pending.delete(id);
    if (error) req?.reject(new Error(error));
    else req?.resolve(value);
  });
  worker.on("error", (error) => {
    gone = error instanceof Error ? error : new Error(String(error));
    for (const req of pending.values()) req.reject(gone);
    pending.clear();
  });
  const exited = new Promise<void>((resolve) => worker.on("exit", (code) => {
    gone = new Error(`worker exited (${code})`);
    for (const req of pending.values()) req.reject(gone);
    pending.clear();
    resolve();
  }));
  function call<T extends TestResult = TestResult>(method: string, args: TestArgs = {}): Promise<T> {
    if (gone) return Promise.reject(gone);
    return new Promise((resolve, reject) => {
      const id = ++seq;
      // SAFETY: Test callers match each fixture method with its response type.
      pending.set(id, { resolve: (value) => resolve(value as T), reject });
      worker.postMessage({ id, method, args });
    });
  }
  const handle = {
    call,
    dataDir,
    snapshot: () => call<Snapshot>("snapshot"),
    async close() {
      const timer = setTimeout(() => void worker.terminate(), 10_000);
      try {
        await call("close").catch(() => {});
        await exited;
      } finally {
        clearTimeout(timer);
      }
    },
  };
  syncPeers.push(handle);
  return handle;
}

function activeRows(snapshot: Snapshot): Message[] {
  const byId = new Map(snapshot.rows.map((row) => [row.id, row]));
  const chain: Message[] = [];
  const seen = new Set<string>();
  for (let id = snapshot.leaf; id && !seen.has(id); ) {
    seen.add(id);
    const row = byId.get(id);
    if (!row) break;
    chain.unshift(row);
    id = row.parentId ?? null;
  }
  return chain;
}

afterEach(async () => {
  await Promise.all(syncPeers.splice(0).map((peer) => peer.close()));
  for (const dir of roots.splice(0)) removeTestData(dir);
});

type Pc = ReturnType<typeof pc>;
const send = (p: Pc, text: string, at: number, role: Message["role"] = "bot", patch?: Partial<Message>) =>
  p.call<Message>("append", { role, text, at, patch });
const path = async (p: Pc) => activeRows(await p.snapshot()).filter((row) => !isConflictNotice(row)).map((m) => m.text);

async function pair() {
  const folder = temp();
  const a = pc(folder, "a", HIGH);
  const b = pc(folder, "b", LOW);
  const t = Date.now() - 86_400_000;
  const base = await send(a, "start", t);
  await a.call("flush");
  await b.call("pull");
  return { a, b, t, base };
}

async function exchange(a: Pc, b: Pc) {
  await b.call("flush");
  await a.call("pull");
  await a.call("flush");
  await b.call("pull");
}

it("keeps the selected edit of the first unsynced prompt alongside a concurrent routine", async () => {
  const { a, b, t } = await pair();
  const original = await send(a, "draft", t + 1, "user");
  await send(a, "first reply", t + 2);
  const edit = await a.call<Message>("branch", { id: original.id, text: "edited prompt" });
  await send(a, "new reply", edit.at + 1);
  await send(b, "routine", t + 3, "bot", { kind: "routine.run" });
  await send(b, "tool", t + 4, "bot", { kind: "activity", tool: { name: "Read", ok: true } });
  await send(b, "question", t + 5, "bot", { kind: "options", card: { askUser: true, title: "Pick", subtitle: "Which one?", options: ["A", "B"] } });
  await exchange(a, b);
  await exchange(a, b);
  await a.call("restart");
  expect((await a.snapshot()).rows.map((r) => r.id)).toContain(edit.id);
  expect(await path(a)).toEqual(["start", "routine", "tool", "question", "edited prompt", "new reply"]);
  await a.call("head", { id: original.id });
  expect(await path(a)).toEqual(["start", "routine", "tool", "question", "draft", "first reply"]);
});

it("keeps the routine after a Drive peer publishes the old resolving head first", async () => {
  const { a, b, t } = await pair();
  await send(a, "question", t + 1, "user");
  const reply = await send(a, "reply", t + 3);
  await send(b, "routine", t + 2, "bot", { kind: "routine.run", routineRun: { runId: "run", routineId: "routine", routineName: "Check", status: "running", runOn: "maus", scheduledFor: t + 2 } });
  await a.call("flush");
  await b.call("consumeForkByWriter");
  await b.call("head", { id: reply.id });
  await exchange(a, b);
  await exchange(a, b);
  await a.call("restart");
  expect((await a.snapshot()).rows.map((r) => r.text)).toContain("routine");
  expect(await path(a)).toEqual(["start", "question", "routine", "reply"]);
});

const question = (subtitle: string): Partial<Message> => ({
  kind: "options",
  card: { title: "Question", subtitle, options: ["Yes", "No"], askUser: true, staysOpen: true },
});

it("keeps a question open when the other PC typed Yes without seeing it", async () => {
  const { a, b, t, base } = await pair();
  const card = await send(a, "Publish?", t + 1, "bot", question("Publish?"));
  const reply = await send(b, "Yes", t + 2, "user");
  await a.call("flush");
  await b.call("flush");
  await a.call("pull");
  await b.call("pull");
  await exchange(a, b);
  for (const peer of [a, b]) {
    await peer.call("restart");
    const snapshot = await peer.snapshot();
    const rows = activeRows(snapshot);
    expect(rows.map((row) => row.id)).toEqual([base.id, card.id, reply.id]);
    expect(snapshot.rows).toHaveLength(3);
    expect([...askStates(rows).values()]).toEqual([{ state: "waiting" }]);
  }
});

it("keeps the other PC label local when a usage notice merges back to its owner", async () => {
  const { a, b, t } = await pair();
  await send(b, "concurrent", t + 1, "user");
  const notice = await send(a, "limit", t + 2, "bot", {
    kind: "activity", tool: { name: "limit", usageLimit: { resetsAt: null, ownerDeviceId: "a" } },
  });
  await exchange(b, a);
  const { usagePc } = await import("./usage-pc.ts");
  for (const peer of [a, b]) {
    const rows = activeRows(await peer.snapshot());
    expect(rows.map((row) => row.text)).toEqual(["start", "limit", "concurrent"]);
    const row = rows.find((entry) => entry.id === notice.id)!;
    expect(row.tool?.otherPc).toBeUndefined();
    const label = usagePc(row, peer === a ? "a" : "b", () => [{ deviceId: "a", current: peer === a, name: "Desk PC" }], () => true);
    expect(label).toEqual(peer === a ? undefined : { name: "Desk PC" });
  }
});

it("preserves which question a typed answer settled before the merge", async () => {
  const { a, b, t } = await pair();
  await send(a, "save changes?", t + 1, "bot", question("save changes?"));
  await send(b, "routine", t + 2, "bot", { kind: "routine.run" });
  await send(b, "cancel job?", t + 3, "bot", question("cancel job?"));
  await send(a, "Yes", t + 4, "user");
  const answered = async () => [...askStates(activeRows(await a.snapshot()))]
    .filter(([, status]) => status.state === "answered").map(([row]) => row.text);
  expect(await answered()).toEqual(["save changes?"]);
  await exchange(a, b);
  await a.call("restart");
  expect(await path(a)).toEqual(["start", "save changes?", "routine", "cancel job?", "Yes"]);
  expect(await answered()).toEqual(["save changes?"]);
  const remote = activeRows(await b.snapshot());
  expect(remote.at(-1)?.answersCard).toBe(remote.find((row) => row.text === "save changes?")!.id);
});

it("resumes a large interrupted merge without hiding either follow-up", async () => {
  const { a, b, t } = await pair();
  for (let i = 0; i < 60; i++) {
    await send(a, "local " + i, t + i * 2 + 1);
    await send(b, "remote " + i, t + i * 2 + 2);
  }
  await send(a, "local follow-up", t + 121, "user");
  await send(b, "remote follow-up", t + 122, "user");
  await b.call("flush");
  const db = new DatabaseSync(join(a.dataDir, "messages.db"));
  try {
    db.exec(`CREATE TRIGGER interrupt_merge BEFORE INSERT ON sync_v2_merges
      WHEN (SELECT COUNT(*) FROM sync_v2_merges) = 120
      BEGIN SELECT RAISE(ABORT, 'interrupt second chunk'); END`);
    await expect(a.call("pull")).rejects.toThrow("interrupt second chunk");
    db.exec("DROP TRIGGER interrupt_merge");
    expect(db.prepare("SELECT COUNT(*) AS n FROM sync_v2_merges").get()?.n).toBe(120);
  } finally {
    db.close();
  }
  await a.call("restart");
  await a.call("pull");
  await exchange(a, b);
  await exchange(a, b);
  await a.call("restart");
  expect((await path(a)).filter((text) => text?.endsWith("follow-up"))).toEqual(["local follow-up", "remote follow-up"]);
  expect(await path(b)).toEqual(await path(a));
  expect(await path(a)).toHaveLength(123);
});

it("keeps version navigation if the edit is sent before the first merge arrives", async () => {
  const { a, b, t } = await pair();
  await send(a, "routine", t + 1, "bot", { kind: "routine.run" });
  const original = await send(b, "first prompt", t + 2, "user");
  await send(b, "first reply", t + 3);
  await b.call("flush");
  await a.call("pull");
  expect(await path(a)).toEqual(["start", "routine", "first prompt", "first reply"]);
  const edit = await b.call<Message>("branch", { id: original.id, text: "revised prompt" });
  await send(b, "revised reply", edit.at + 1);
  await exchange(a, b);
  await exchange(a, b);
  await b.call("restart");
  const rows = (await b.snapshot()).rows;
  const versions = rows.filter((row) => row.role === "user" && row.parentId === rows.find((r) => r.id === original.id)?.parentId);
  expect(versions.map((row) => row.text)).toEqual(["first prompt", "revised prompt"]);
  for (const peer of [a, b]) {
    expect(await path(peer)).toEqual(["start", "routine", "revised prompt", "revised reply"]);
    await peer.call("head", { id: original.id });
    expect(await path(peer)).toEqual(["start", "routine", "first prompt", "first reply"]);
  }
});

it("shows an interleaved group turn in merged order on the receiving PC", async () => {
  const { DATA_DIR } = await import("./config.ts");
  const { createRoomThreads } = await import("./room-thread-sync.ts");
  const { Store } = await import("./store.ts");
  const { createThreadSyncV2Store } = await import("./thread-sync-v2-store.ts");
  const { ThreadSyncV2 } = await import("./thread-sync-v2.ts");
  const { testBootReads } = await import("./testing/boot-rows.ts");
  const client = "../src/lib/send-accept.ts";
  const { inSendOrder }: { inSendOrder(rows: Message[]): Message[] } = await import(client);
  const folder = temp();
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.createBot({}, { seedMessages: false });
  const group = store.createGroup("Room", [bot.id]);
  const rooms = createRoomThreads({ store, botMap: () => ({ [bot.id]: "remote-bot" }), syncId: () => "remote-bot" });
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, bootReads: testBootReads(DATA_DIR), deviceId: "local", folder: () => folder, enabled: () => true,
    target: rooms.target, bots: () => [], running: () => false, project: (message) => message, imported: () => {}, maintenance: () => {}, rooms,
  })!;
  const peer = new ThreadSyncV2({ dataDir: temp(), folder, deviceId: "other" });
  const { threadId } = group;
  const scope = { threadId, botSyncId: "room-" + group.id };
  const t = Date.now() - 86_400_000;
  try {
    const root = store.appendMessage(threadId, { role: "user", kind: "text", text: "start", at: t });
    await sync.flush(threadId);
    await peer.pull(scope);
    const from = { name: "Helper", color: "blue", botId: bot.id };
    store.appendMessage(threadId, { role: "bot", from, kind: "text", text: "first", at: t + 1 });
    store.appendMessage(threadId, { role: "bot", from, kind: "text", text: "last", at: t + 3 });
    const remote: Message = { role: "bot", from: { ...from, botId: "remote-bot" }, id: "middle", parentId: root.id, at: t + 2, kind: "text", text: "middle" };
    await peer.commit(scope, [{ kind: "row", value: remote }, { kind: "head", value: remote.id }]);
    await peer.flush(scope);
    await sync.pull(threadId);
    const expected = ["start", "first", "middle", "last"];
    expect(store.activePath(threadId).map((m) => m.text)).toEqual(expected);
    const shown = inSendOrder(store.messagesFor(threadId));
    expect(shown.map((row) => row.text)).toEqual(expected);
    rooms.apply(group.id, threadId, [{
      cursor: 0, kind: "row", rowId: "side", conflict: false,
      value: { ...remote, id: "side", text: "side", at: t + 4 },
    }]);
    expect(store.messagesFor(threadId).map((row) => row.text)).toEqual([...expected, "side"]);
  } finally {
    await peer.close();
    sync.stop();
    await sync.close();
  }
});

it("keeps two distinct card replies when the second PC answers after the first merge but before it pulls", async () => {
  const { a, b, t } = await pair();
  const local = await send(a, "save?", t + 1, "bot", question("save?"));
  const remote = await send(b, "publish?", t + 2, "bot", question("publish?"));
  await send(a, "Yes", t + 3, "user", { answersCard: local.id, steered: true });
  await a.call("patch", { id: local.id, patch: { card: { ...local.card!, answered: "Yes" } } });
  await b.call("flush");
  await a.call("pull");
  expect(await path(a)).toEqual(["start", "save?", "publish?", "Yes"]);
  await send(b, "No", t + 4, "user", { answersCard: remote.id, steered: true });
  await b.call("patch", { id: remote.id, patch: { card: { ...remote.card!, answered: "No" } } });
  await exchange(a, b);
  await exchange(a, b);
  await a.call("restart");
  const { rows } = await a.snapshot();
  expect(rows.filter((m) => m.answersCard)).toHaveLength(2);
  expect((await path(a)).filter((text) => ["Yes", "No"].includes(text!))).toEqual(["Yes", "No"]);
});
