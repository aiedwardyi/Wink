import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { boot, expectHeld, googlePC } from "./testing/sync-hold.ts";

type Way = "direct chat" | "group";
const ways: Way[] = ["direct chat", "group"];
const all = ["local", "peer first", "peer tip"];

const googleFolder = async () => {
  const h = await googlePC();
  h.wire();
  return h;
};

/** Settings > Sync > a plain folder: Wink's Google sync runs without an account. */
async function plainFolder() {
  const h = await boot();
  const { createGoogleSync } = await import("./google-sync.ts");
  const { GoogleAccount } = await import("./google-account.ts");
  const { syncHold } = await import("./sync-hold.ts");
  const google = createGoogleSync({
    dataDir: h.dataDir, account: new GoogleAccount({ id: "test", secret: "test" }, null, { log: () => {} }),
    folder: () => h.folder, prepare: () => {}, unusedBots: () => [], activate: () => "workspace",
    ownIds: () => ({ profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) }), log: () => {},
  });
  syncHold.initialize(h.drain, () => google.canWait(h.folder), (folder, threadId) => google.arriving(folder, threadId));
  return h;
}

async function type(h: Awaited<ReturnType<typeof boot>>, way: Way) {
  const { routineBotState } = await import("./routines.ts");
  const { syncHold } = await import("./sync-hold.ts");
  let lines: string[] | undefined;
  const chat = () => h.store.activePath("thread").map((row) => row.text ?? "").filter((text) => text !== "new send");
  if (way === "group") {
    await h.pull().catch(() => {});
    void syncHold.settle("thread").then(() => { lines = chat(); });
  } else await h.send();
  const gone = () => {
    if (way === "direct chat" && h.run.mock.calls.length + h.startTurn.mock.calls.length) lines ??= chat();
    return lines;
  };
  return {
    gone,
    alarm: () => routineBotState({ exists: true, activeTurn: false, queuedSends: h.queue.hasQueuedPrivateSends(h.bot.id) }),
    async secondsUntilGone() {
      for (let second = 0; second <= 3600; second++) {
        await new Promise((done) => setImmediate(done));
        if (gone()) return second;
        await vi.advanceTimersByTimeAsync(1_000);
      }
      return Infinity;
    },
  };
}

const fakeClock = () => vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
const failImports = async () => {
  const { ThreadSyncV2 } = await import("./thread-sync-v2.ts");
  vi.spyOn(ThreadSyncV2.prototype, "pull").mockRejectedValue(new Error("database disk image is malformed"));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  process.on("unhandledRejection", () => {});
};

describe.each(ways)("a line in a %s", (way) => {
  it.each(["head.json", "the lines before it"])("Google: never goes while %s is on its way, then goes by itself", async (missing) => {
    const h = await googleFolder();
    const segment = h.upload(h.segmentPath, h.segment);
    const head = h.upload(h.headPath, h.head);
    const late = missing === "head.json" ? head : segment;
    let land!: () => void;
    const landed = new Promise<void>((done) => { land = done; });
    const started: string[] = [];
    h.drive.onDownload = async ({ id }) => { started.push(id); if (id === late.id) await landed; };
    const pass = h.google.kick();
    try {
      await vi.waitFor(() => expect(started).toContain(late.id));
      fakeClock();
      const line = await type(h, way);
      for (let minute = 0; minute < 60; minute++) await vi.advanceTimersByTimeAsync(60_000);
      expect(line.gone()).toBeUndefined();
      expect(h.google.catchingUp("thread")).toBe(true);
      vi.useRealTimers();
      land();
      await pass;
      await vi.waitFor(() => expect(line.gone()).toEqual(all));
      expect(line.alarm()).toBe("ready");
    } finally {
      land();
    }
  });

  it.each(["cannot be read", "is refused", "fails each import", "lacks its updates"])("Google: goes at once when the file %s and nothing else comes", async (missing) => {
    const h = await googleFolder();
    if (missing === "fails each import") {
      await failImports();
      h.pull.mockImplementation(() => h.sync.pull("thread").catch(() => {}));
    }
    h.upload(h.headPath, missing === "cannot be read" ? "rejected head" : h.head);
    if (missing === "is refused") h.drive.onDownload = async () => { throw new Error("refused"); };
    await h.google.kick();
    await h.google.idle();
    fakeClock();
    const line = await type(h, way);
    expect(await line.secondsUntilGone()).toBe(0);
    expect(line.alarm()).toBe("ready");
  });

  it("plain folder: waits for lines that land within ten seconds", async () => {
    const h = await plainFolder();
    h.deliverHead();
    fakeClock();
    const line = await type(h, way);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(line.gone()).toBeUndefined();
    vi.useRealTimers();
    h.deliverSegment();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(line.gone()).toEqual(all));
    expect(line.alarm()).toBe("ready");
  });

  it.each([["lacks its updates", 10], ["cannot be read", 0], ["fails each import", 0]])("plain folder: a file that %s holds it %i seconds", async (missing, seconds) => {
    const h = await plainFolder();
    if (missing === "cannot be read") {
      mkdirSync(dirname(join(h.folder, h.headPath)), { recursive: true });
      writeFileSync(join(h.folder, h.headPath), "rejected head");
    } else h.deliverHead();
    if (missing === "fails each import") {
      await failImports();
      h.pull.mockImplementation(() => h.sync.pull("thread").catch(() => {}));
    }
    fakeClock();
    const line = await type(h, way);
    expect(await line.secondsUntilGone()).toBe(seconds);
    expect(line.alarm()).toBe("ready");
    h.store.patchBot(h.bot.id, { busy: false });
    // the same gap holds no second line
    expect((await h.send("next", "sync-hold-table-0002")).body.queued).not.toBe(true);
  });
});

it("a group line waits for the gap a pull found before Drive listed the chat", async () => {
  const h = await googlePC();
  const { syncHold } = await import("./sync-hold.ts");
  await h.google.kick();
  h.deliverHead();
  await h.sync.pull("thread");
  const sent = vi.fn();
  void syncHold.settle("thread").then(sent);
  await new Promise((done) => setImmediate(done));
  expect(sent).not.toHaveBeenCalled();
  h.deliverSegment();
  await h.sync.pull("thread");
  await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
});

it("a line held over a restart in the middle of an answer goes on the other PC's lines", async () => {
  let h = await boot();
  h.deliverHead();
  await h.sync.pull("thread");
  expectHeld(await h.send());
  h.store.patchBot(h.bot.id, { busy: true });
  h.deliverSegment();
  await h.sync.pull("thread");
  h = await boot();
  h.store.patchBot(h.bot.id, { busy: false });
  h.drain();
  expect(h.run).not.toHaveBeenCalled();
  await h.sync.pull("thread");
  await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
  expect(h.contexts[0]!.map((row) => row.text)).toEqual([...all, "new send"]);
});

it("a held line goes on the other PC's lines when they land during a turn", async () => {
  const h = await googleFolder();
  h.upload(h.segmentPath, h.segment);
  const pending = await h.listed();
  await h.send();
  h.store.patchBot(h.bot.id, { busy: true });
  // server/index.ts hands a file Drive brought to downloaded()
  vi.spyOn(h.sync, "pull").mockImplementationOnce(async (threadId) => h.sync.downloaded(threadId));
  pending.release();
  await pending.pass;
  await h.google.idle();
  h.store.patchBot(h.bot.id, { busy: false });
  h.drain();
  expect(h.run).not.toHaveBeenCalled();
  await h.sync.settle("thread");
  await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
  expect(h.contexts[0]!.map((row) => row.text)).toEqual([...all, "new send"]);
});
