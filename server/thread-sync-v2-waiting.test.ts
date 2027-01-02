import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { gzipSync } from "node:zlib";

import { beforeEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { closeMessageDb, messageDatabase, messageDbFile, withMessageTransaction } from "./message-db.ts";
import { openSearchIndex, searchIndexFile } from "./search-index.ts";
import { Store, type Message } from "./store.ts";
import { removeTestData } from "./testing/test-home.ts";
import { createSyncEngine } from "./thread-sync-v2-engine.ts";
import { createThreadSyncV2Store } from "./thread-sync-v2-store.ts";
import { ThreadSyncV2, type SyncVersion } from "./thread-sync-v2.ts";

const scope = { botSyncId: "bot", threadId: "chat" };
const row = (id: string, parentId: string | null): Message => ({ id, parentId, at: 1, role: "bot", kind: "text", text: id });

beforeEach(() => {
  closeMessageDb();
  removeTestData(DATA_DIR);
});

/** One step in a chat with two ends while `waiting` lines of the other PC are here: how many saved updates it opened. */
function opened(waiting: number): number {
  closeMessageDb();
  removeTestData(DATA_DIR);
  const engine = createSyncEngine({ dataDir: DATA_DIR, folder: join(DATA_DIR, "mirror"), deviceId: "here" });
  engine.commit(scope, [{ kind: "row", value: row("start", null) }, { kind: "row", value: row("mine", "start") }, { kind: "head", value: "mine" }]);
  const db = messageDatabase();
  const put = db.prepare("INSERT INTO sync_v2_packets VALUES (?, 'peer', ?, ?, ?, 0)");
  let seq = 0;
  // the other PC wrote all of it without having seen this PC's line
  const send = (version: object) => {
    const json = JSON.stringify({ seq: ++seq, seen: { peer: seq - 1 }, baseStamp: null, ...version });
    put.run(scope.threadId, seq, json, createHash("sha256").update(json).digest("hex"));
  };
  db.exec("BEGIN");
  for (let i = 0; i < waiting; i++) {
    send({ kind: "row", rowId: `theirs-${i}`, origin: "there", value: row(`theirs-${i}`, i ? `theirs-${i - 1}` : null) });
    send({ kind: "head", rowId: "", value: `theirs-${i}` });
  }
  db.exec("COMMIT");
  const reads = countReads();
  expect(engine.pendingDeletion(scope)).toBeUndefined();
  expect(engine.applyPending(scope).applied).toBe(128);
  expect(engine.variants(scope, "head")).toHaveLength(2);
  return reads();
}

/** Counts each saved update SQLite opens, by the statements prepared from here on. */
function countReads(): () => number {
  const plain = new DatabaseSync(":memory:").prepare("SELECT json_extract(?, ?) AS value");
  let reads = 0;
  messageDatabase().function("json_extract", { deterministic: true }, (json, path) => {
    reads++;
    return plain.get(json, path)!.value;
  });
  return () => reads;
}

const headIn = (version: Partial<SyncVersion>) => ({ kind: "head", rowId: "", baseStamp: null, ...version });
const start = () => createSyncEngine({ dataDir: DATA_DIR, folder: join(DATA_DIR, "mirror"), deviceId: "here" });
const ends = (engine: ReturnType<typeof start>) => engine.choiceHeads(scope, engine.variants(scope, "head")).map((item) => `${item.version.seq}:${item.writerId}`);

/** What another PC's updates look like when they arrive: whole, and not taken in yet. */
function arrive(writer: string, versions: object[], first = 1): void {
  const db = messageDatabase();
  const put = db.prepare("INSERT INTO sync_v2_packets VALUES (?, ?, ?, ?, ?, 0)");
  db.exec("BEGIN");
  versions.forEach((version, index) => {
    const seq = first + index;
    const json = JSON.stringify({ seen: { [writer]: seq - 1 }, ...version, seq });
    put.run(scope.threadId, writer, seq, json, createHash("sha256").update(json).digest("hex"));
  });
  db.exec("COMMIT");
}

it("checks the folder before loading the store and room code for old chats", async () => {
  const tracer = `
    import { registerHooks } from "node:module";
    import { parentPort } from "node:worker_threads";
    registerHooks({ load(url, context, next) {
      if (url.endsWith("/store.ts") || url.endsWith("/room-thread-sync.ts")) parentPort.postMessage({ loaded: url });
      return next(url, context);
    } });
  `;
  const worker = new Worker(new URL("./thread-sync-v2-worker.ts", import.meta.url), {
    workerData: { dataDir: DATA_DIR, folder: join(DATA_DIR, "mirror"), deviceId: "here", staged: true },
    env: { ...process.env, OMB_DATA_DIR: DATA_DIR },
    execArgv: ["--experimental-strip-types", "--import", "data:text/javascript," + encodeURIComponent(tracer)],
  });
  const replies: Array<{ id?: number; error?: string; loaded?: string }> = [];
  worker.on("message", (reply) => replies.push(reply));
  worker.postMessage({ id: 1, method: "pull", args: [scope] });
  worker.postMessage({ id: 2, method: "close", args: [] });
  expect(await once(worker, "exit")).toEqual([0]);
  expect(replies.map((reply) => reply.error ?? reply.loaded ?? reply.id)).toEqual([1, 2]);
});

it("puts only incoming updates on the waiting list", () => {
  const engine = start();
  const db = messageDatabase();
  db.exec(`CREATE TEMP TABLE queued (writer TEXT);
    CREATE TEMP TRIGGER queue_packet AFTER INSERT ON sync_v2_packets WHEN NEW.applied = 0
    BEGIN INSERT INTO queued VALUES (NEW.writer); END;`);
  engine.commit(scope, [{ kind: "row", value: row("a", null) }, { kind: "head", value: "a" }]);
  arrive("peer", [headIn({ value: "a" })]);
  expect(db.prepare("SELECT writer FROM queued").all()).toEqual([{ writer: "peer" }]);
  expect(engine.applyPending(scope).applied).toBe(1);
  expect(db.prepare("SELECT writer FROM sync_v2_packets WHERE applied = 0").all()).toEqual([]);
});

/** One step in a chat with two ends after the other PC said `run` times more where its own end is: how many saved updates it opened. */
function openedAfter(run: number): number {
  closeMessageDb();
  removeTestData(DATA_DIR);
  const engine = start();
  const reads = countReads();
  engine.commit(scope, [{ kind: "row", value: row("start", null) }, { kind: "row", value: row("mine", "start") }, { kind: "head", value: "mine" }]);
  arrive("peer", [
    { kind: "row", rowId: "theirs", origin: "there", baseStamp: null, value: row("theirs", null) },
    headIn({ value: "theirs" }),
    ...Array.from({ length: run + 128 }, (_, index) => headIn({ value: "theirs", baseStamp: `${index + 2}:peer` })),
  ]);
  for (let taken = 0; taken < run; taken += 128) engine.applyPending(scope);
  const before = reads();
  expect(engine.applyPending(scope).applied).toBe(128);
  expect(engine.variants(scope, "head")).toHaveLength(2);
  return reads() - before;
}

it("a step costs the same however many of the other PC's lines still wait", () => {
  expect(opened(2_000)).toBe(opened(200));
});

it("finds the next writer without walking the rest of a long chat", () => {
  const engine = start();
  arrive("away", [headIn({ value: "missing" })], 2);
  arrive("peer", Array.from({ length: 2_000 }, () => headIn({ value: "here" })));
  const db = messageDatabase();
  let later = 0;
  db.function("visit", (seq) => { if (Number(seq) > 256) later++; return 1; });
  db.exec("CREATE TEMP VIEW sync_v2_packets AS SELECT * FROM main.sync_v2_packets WHERE visit(seq)");
  expect(engine.piled(scope, 0)).toBe(true);
  expect(later).toBe(0);
});

it("a step costs the same however often the other PC said again where its end is", () => {
  expect(openedAfter(512)).toBe(openedAfter(128));
});

function afterRestart(repeats: number, fork: "none" | "open" | "changed") {
  closeMessageDb();
  removeTestData(DATA_DIR);
  const engine = start();
  arrive("peer", [
    headIn({ value: "a" }),
    ...Array.from({ length: repeats }, (_, index) => headIn({ value: "a", baseStamp: `${index + 1}:peer` })),
  ]);
  while (engine.applyPending(scope).applied) {}
  if (fork !== "none") {
    arrive("third", [headIn({ value: "b" })]);
    engine.applyPending(scope);
  }
  if (fork === "changed") {
    arrive("peer", [headIn({ value: "c", baseStamp: `${repeats + 1}:peer` })], repeats + 2);
    engine.applyPending(scope);
  }
  closeMessageDb();
  const reads = countReads();
  const steps = (["get", "all", "iterate", "run"] as const).map((method) => vi.spyOn(StatementSync.prototype, method));
  try {
    const again = start();
    if (fork === "changed") again.lookHeads(scope);
    const peer = fork === "changed" ? `${repeats + 2}:peer` : "1:peer";
    expect(ends(again).sort()).toEqual(fork === "none" ? [peer] : [peer, "1:third"].sort());
    return { reads: reads(), steps: steps.map((spy) => spy.mock.calls.length) };
  } finally {
    for (const spy of steps) spy.mockRestore();
  }
}

it("after a restart the first look costs the same even if the PC repeated its end before any fork", () => {
  expect(afterRestart(1_500, "none")).toEqual(afterRestart(150, "none"));
});

it("after a restart neither the choice nor the join walks back through repeated ends", () => {
  expect(afterRestart(1_500, "open")).toEqual(afterRestart(150, "open"));
});

it("a new choice at a fork keeps the record of earlier joins across a restart", () => {
  expect(afterRestart(1_500, "changed")).toEqual(afterRestart(150, "changed"));
});

it("checks a chat's sync record without taking the write lock", async () => {
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const bot = store.createBot({}, { seedMessages: false });
  const target = { botId: bot.id, botSyncId: scope.botSyncId };
  const sync = createThreadSyncV2Store({
    store, dataDir: DATA_DIR, deviceId: "here", folder: () => join(DATA_DIR, "mirror"), enabled: () => true,
    target: () => target, bots: () => [target], running: () => false,
    project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  const exec = vi.spyOn(messageDatabase(), "exec");
  try {
    expect(sync.holds(bot.threadId)).toBe(false);
    expect(exec).not.toHaveBeenCalledWith("BEGIN IMMEDIATE");
  } finally {
    exec.mockRestore();
    await sync.close();
  }
});

async function upgrade(repeats: number, action: "open" | "fork" | "beside" | "send" | "queued" | "live" | "during" | "folder" | "download" | "downloaded" | "page" | "segment" = "open") {
  closeMessageDb();
  removeTestData(DATA_DIR);
  const load = () => new Store(() => ({ instanceId: "test", model: "test" }));
  let store = load();
  const bot = store.createBot({}, { seedMessages: false });
  store.adoptSyncedTask(bot.id, { threadId: scope.threadId, title: "Chat", createdAt: 1 }, [], null);
  const target = { botId: bot.id, botSyncId: scope.botSyncId };
  mkdirSync(join(DATA_DIR, "mirror"), { recursive: true });
  let download: (() => Promise<void>) | undefined;
  const open = () => createThreadSyncV2Store({
    fetchChat: (_id, _bot, background) => background ? undefined : download?.(),
    store, dataDir: DATA_DIR, deviceId: "here", folder: () => join(DATA_DIR, "mirror"), enabled: () => true,
    target: (id) => id === scope.threadId || action === "beside" && id === bot.threadId ? target : null, bots: () => [target], running: () => false,
    project: (message) => message, imported: () => {}, maintenance: () => {},
  })!;
  const first = open();
  const engine = start();
  arrive("peer", [
    { kind: "row", rowId: "a", origin: "peer", baseStamp: null, value: row("a", null) },
    headIn({ value: "a" }),
    ...Array.from({ length: repeats }, (_, index) => headIn({ value: "a", baseStamp: `${index + 2}:peer` })),
  ]);
  while (engine.applyPending(scope).applied) {}
  await first.close();
  store.flushSaves();
  messageDatabase().exec(`UPDATE sync_v2_store SET cursor = (SELECT MAX(cursor) FROM sync_v2_changes);
    DROP TABLE IF EXISTS main.sync_v2_looked`);
  if (action === "fork") arrive("third", [headIn({ value: null })]);
  else arrive("peer", [headIn({ value: "a", baseStamp: `${repeats + 2}:peer` })], repeats + 3);
  closeMessageDb();
  store = load();
  const reads = countReads();
  const look = ThreadSyncV2.prototype.lookHeads;
  const pull = vi.spyOn(ThreadSyncV2.prototype, "pull");
  const order: string[] = [];
  const versions = [
    { kind: "row", rowId: "b", origin: "peer", baseStamp: null, value: row("b", "a") },
    headIn({ value: "b", baseStamp: String(repeats + 3) + ":peer" }),
  ].map((version, i) => ({ seen: { peer: repeats + 3 + i }, ...version, seq: repeats + 4 + i }));
  const publish = () => {
    const folder = join(DATA_DIR, "mirror", "threads-v2", scope.botSyncId, scope.threadId, "peer");
    mkdirSync(folder, { recursive: true });
    const bytes = JSON.stringify({
      v: 2, threadId: scope.threadId, writerId: "peer", generation: 2,
      sealedThrough: repeats + 3, firstSeq: repeats + 4, lastSeq: versions.at(-1)!.seq, seen: { peer: versions.at(-1)!.seq }, versions,
    });
    if (action === "segment") writeFileSync(join(folder, `seg-${repeats + 4}-${versions.at(-1)!.seq}.json.gz`), gzipSync(bytes));
    else writeFileSync(join(folder, "head.json"), bytes);
  };
  if (action === "folder") publish();
  if (action === "download") download = async () => publish();
  if (action === "page" || action === "segment") {
    versions.push(
      { kind: "row", rowId: "c", origin: "peer", baseStamp: null, value: row("c", "b"), seq: repeats + 6, seen: { peer: repeats + 5 } },
      { ...headIn({ value: "c", baseStamp: String(repeats + 5) + ":peer" }), seq: repeats + 7, seen: { peer: repeats + 6 } },
      ...Array.from({ length: 128 }, (_, i) => {
        const peer = repeats + 7 + i;
        return { ...headIn({ value: "c", baseStamp: `${peer}:peer` }), seq: peer + 1, seen: { peer } };
      }),
    );
    publish();
  }
  const parentAfterPeer = async () => {
    const packets = versions.map((version) => {
      const { seq } = version;
      const bytes = Buffer.from(JSON.stringify(version));
      return { seq, hash: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.toString("base64") };
    });
    const live = sync.ingestLivePackets({ ...scope, writerId: "peer", packets });
    await sync.pull(scope.threadId);
    const parent = store.activeLeaf(scope.threadId);
    expect(await live).toMatchObject({ staged: 2, rejected: 0 });
    return parent;
  };
  let during: Promise<string | null> | undefined;
  const history = vi.spyOn(ThreadSyncV2.prototype, "lookHeads").mockImplementation(async function (this: ThreadSyncV2, task) {
    if (action === "beside") await sync.pull(bot.threadId);
    if (action === "during") during ??= parentAfterPeer();
    if (action === "downloaded" && !during) {
      publish();
      void sync.downloaded(scope.threadId);
    }
    if (action === "download" || action === "downloaded") during ??= sync.pull(scope.threadId).then(() => store.activeLeaf(scope.threadId));
    const result = await look.call(this, task);
    order.push("read");
    return result;
  });
  const sync = open();
  try {
    let leaf = "a";
    if (action === "page" || action === "segment") {
      store.onChange(() => {}, () => { order.push("page"); });
      await sync.pull(scope.threadId);
      leaf = store.activeLeaf(scope.threadId)!;
      expect(leaf).toBe("c");
      expect(order).toContain("page");
    }
    if (action === "queued" || action === "live" || action === "folder") await new Promise<void>((resolve) => setImmediate(resolve));
    if (action === "live") leaf = (await parentAfterPeer())!;
    if (action === "folder") {
      await sync.pull(scope.threadId);
      leaf = store.activeLeaf(scope.threadId)!;
      expect(leaf).toBe("b");
    }
    if (action === "send" || action === "queued") {
      await sync.pull(scope.threadId);
      const line = store.appendMessage(scope.threadId, { role: "user", kind: "text", text: "here" });
      expect(line.parentId).toBe("a");
      leaf = line.id;
      order.push("sent");
    }
    await sync.poll();
    if (action === "during" || action === "download" || action === "downloaded") leaf = (await during)!;
    if (action === "live" || during) expect(leaf).toBe("b");
    expect(store.activeLeaf(scope.threadId)).toBe(leaf);
    if (action === "send" || action === "queued") {
      expect(history).toHaveBeenCalledTimes(1);
      await history.mock.results[0]!.value;
      expect(order).toEqual(["sent", "read"]);
    }
    if (action === "beside" || action === "send" || action === "queued") {
      expect(pull).toHaveBeenCalled();
      expect(pull.mock.contexts[0] === history.mock.contexts[0]).toBe(false);
    }
    return reads();
  } finally {
    history.mockRestore();
    pull.mockRestore();
    await sync.close();
  }
}

it("leaves the first look through an older build's packets off the server thread", async () => {
  expect(await upgrade(1_500)).toBe(await upgrade(150));
});

it("also leaves that look off the server thread when a waiting packet opens a fork", async () => {
  expect(await upgrade(1_500, "fork")).toBe(await upgrade(150, "fork"));
});

it("a send beside the first look uses a worker free to pull that chat", async () => {
  await upgrade(150, "beside");
});

it("a send that starts the first look lands on the agreed end before the worker finishes", async () => {
  await upgrade(150, "send");
});

it("lets a send queued during startup use the agreed end as soon as it is known", async () => {
  await upgrade(150, "queued");
});

it("takes a newer line from the shared folder before releasing a queued send", async () => {
  await upgrade(150, "folder");
});

it.each(["download", "downloaded"] as const)("includes newly downloaded lines during the first history read (%s)", async (action) => {
  await upgrade(150, action);
});

it.each(["page", "segment"] as const)("shows the page of new parents before releasing the first send at a repeated end (%s)", async (action) => {
  await upgrade(150, action);
});

it.each(["live", "during"] as const)("keeps a peer's queued line ahead of a send before or during a history read (%s)", async (action) => {
  await upgrade(150, action);
});

it("ends the history reader on a PC with a search index", async () => {
  messageDatabase();
  openSearchIndex(searchIndexFile(messageDbFile())).close();
  const reader = new ThreadSyncV2({ dataDir: DATA_DIR, folder: join(DATA_DIR, "mirror"), deviceId: "here", staged: true });
  await reader.lookHeads(scope);
  await expect(reader.close()).resolves.toBeUndefined();
});

it("picks the same ends as a start that remembers nothing, whatever three PCs did", () => {
  let picks = 0;
  // few histories send the search back below what it knows: 32, 39, 144 and 145 do
  for (const history of [1, 2, 3, 4, 5, 6, 7, 8, 32, 39, 144, 145]) {
    closeMessageDb();
    removeTestData(DATA_DIR);
    let state = history;
    const random = (below: number) => (state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0, (state >>> 0) % below);
    const engine = start();
    const lines = ["a", "b", "c", "d"];
    engine.commit(scope, [...lines.map((id, index) => ({ kind: "row" as const, value: row(id, lines[index - 1] ?? null) })), { kind: "head", value: "b" }]);
    const written = new Map<string, Array<Pick<SyncVersion, "seen" | "kind" | "rowId" | "baseStamp" | "value"> & { origin?: string }>>([["peer", []], ["third", []]]);
    const seen = new Map([...written.keys()].map((name) => [name, { [engine.writerId]: engine.seen(scope.threadId)[engine.writerId]! } as Record<string, number>]));
    const here = () => messageDatabase().prepare("SELECT writer, json FROM sync_v2_packets WHERE thread = ? AND writer = ?").all(scope.threadId, engine.writerId).map((item) => JSON.parse(String(item.json)) as SyncVersion);
    /** Everything a PC has taken in, oldest first. */
    const known = (name: string) => [[engine.writerId, here()] as const, ...written].flatMap(([writer, all]) => all.slice(0, seen.get(name)![writer] ?? 0).map((version, index) => ({ stamp: `${index + 1}:${writer}`, version })));
    const afresh = () => {
      let found: string[] = [];
      expect(() => withMessageTransaction((db) => {
        db.exec("DELETE FROM sync_v2_looked");
        found = ends(engine);
        throw new Error("the notes stay");
      })).toThrow("the notes stay");
      return found;
    };
    for (let step = 0; step < 40; step++) {
      const name = ["peer", "third"][random(2)]!;
      const [mine, view] = [written.get(name)!, seen.get(name)!];
      const act = random(10);
      if (act < 2) {
        const from = [engine.writerId, "peer", "third"].filter((writer) => writer !== name)[random(2)]!;
        const all = from === engine.writerId ? here() : written.get(from)!;
        const through = (view[from] ?? 0) + random(all.length - (view[from] ?? 0) + 1);
        if (through) for (const [writer, seq] of Object.entries({ ...all[through - 1]!.seen, [from]: through })) view[writer] = Math.max(view[writer] ?? 0, seq);
      } else if (act < 7) {
        const all = known(name);
        const heads = all.filter(({ version }) => version.kind === "head");
        const base = heads[Math.max(0, heads.length - 1 - random(3))]!;
        const add = (version: object) => {
          mine.push({ ...version, seen: { ...view } } as never);
          view[name] = mine.length;
        };
        if (act === 6) {
          const id = lines[1 + random(3)]!;
          const versions = all.filter(({ version }) => version.kind === "row" && version.rowId === id);
          add({ kind: "row", rowId: id, origin: name, baseStamp: versions.at(-1)!.stamp, value: row(id, lines[random(4)]!) });
        }
        add(headIn({ value: act < 5 ? base.version.value : lines[random(4)], baseStamp: base.stamp }));
      } else if (act < 9) {
        const first = messageDatabase().prepare("SELECT COUNT(*) AS n FROM sync_v2_packets WHERE thread = ? AND writer = ?").get(scope.threadId, name)!.n as number;
        arrive(name, mine.slice(first, first + 1 + random(6)), first + 1);
        engine.applyPending(scope);
      } else {
        engine.commit(scope, [{ kind: "head", value: lines[random(4)]! }]);
      }
      const now = ends(engine);
      expect(now, `history ${history}, step ${step}`).toEqual(afresh());
      if (now.length > 1) picks++;
    }
  }
  expect(picks).toBeGreaterThan(50);
});

it("forgets what it looked at in a batch that failed", () => {
  const engine = start();
  engine.commit(scope, [{ kind: "row", value: row("a", null) }, ...["b", "c", "d"].map((id) => ({ kind: "row" as const, value: row(id, "a") })), { kind: "head", value: "b" }]);
  arrive("peer", [headIn({ value: "d" })]);
  const twice = (value: string) => {
    engine.commit(scope, [{ kind: "head", value }, { kind: "head", value }]);
    engine.applyPending(scope);
  };
  expect(() => withMessageTransaction(() => {
    twice("c");
    throw new Error("no room");
  })).toThrow("no room");
  twice("b");
  const picked = ends(engine);
  expect(picked).toHaveLength(2);
  closeMessageDb();
  expect(picked).toEqual(ends(start()));
});

it("skips only missing updates across gaps and stops at the next saved update", () => {
  const engine = createSyncEngine({ dataDir: DATA_DIR, folder: join(DATA_DIR, "mirror"), deviceId: "here" });
  const put = messageDatabase().prepare("INSERT INTO sync_v2_packets VALUES (?, 'peer', ?, '{}', '', 0)");
  const after = 2 ** 32;
  for (const seq of [1, 3, 4, 132, 135]) put.run(scope.threadId, after + seq);
  const gap = (skip: number) => engine.missingPackets(scope.threadId, "peer", after, after + 136, skip);
  expect(gap(0)).toEqual({ first: after + 2, last: after + 2 });
  expect(gap(128)).toEqual({ first: after + 133, last: after + 134 });
  expect(gap(130)).toEqual({ first: after + 136, last: after + 136 });
  expect(gap(131)).toBeNull();
  expect(gap(128)).toEqual({ first: after + 133, last: after + 134 });
  put.run(scope.threadId, after + 2);
  expect(gap(128)).toEqual({ first: after + 134, last: after + 134 });
  const other = new DatabaseSync(join(DATA_DIR, "messages.db"));
  try {
    other.prepare("INSERT INTO sync_v2_packets VALUES (?, 'peer', ?, '{}', '', 0)").run(scope.threadId, after + 133);
    expect(gap(128)).toEqual({ first: after + 136, last: after + 136 });
  } finally {
    other.close();
  }
});
