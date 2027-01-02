import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

import type { Message } from "./store.ts";
import { boot, conflicts, expectHeld, googlePC, root } from "./testing/sync-hold.ts";
import type { SyncHead, ThreadSyncV2 } from "./thread-sync-v2.ts";

describe("sends while a chat catches up", () => {
  it("holds a delivered peer head after the route pull, then appends on its tip and starts once", async () => {
    const h = await boot();
    h.deliverHead();
    expectHeld(await h.send());
    expect(h.startTurn).not.toHaveBeenCalled();
    expect(h.store.activeLeaf("thread")).toBe(h.local);
    h.drain();
    expect(h.run).not.toHaveBeenCalled();
    h.deliverSegment();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    h.drain();
    expect(h.run.mock.calls[0]![3]).toMatchObject({ parentId: "peer-tip", sendId: "sync-hold-send-0001" });
    expect(h.contexts[0]!.map((m) => m.text)).toEqual(["local", "peer first", "peer tip", "new send"]);
    expect(h.store.messagesFor("thread").filter((m) => m.sendId === "sync-hold-send-0001")).toHaveLength(1);
  });

  it("holds a peer head listed by the feed before it is delivered", async () => {
    const h = await googlePC();
    const pending = await h.listed();
    expectHeld(await h.send());
    expect(h.startTurn).not.toHaveBeenCalled();
    pending.release();
    await pending.pass;
    h.deliverSegment();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-tip");
  });

  it("releases a group send when Drive stops between the first listing and the first pull", async () => {
    const h = await googlePC();
    const pending = await h.listed();
    const { syncHold } = await import("./sync-hold.ts");
    const until = syncHold.until("thread");
    expect(until).toBe("caught-up");
    const settled = syncHold.settle("thread");
    h.google.stop();
    expect(syncHold.waiting("thread", until)).toBe(false);
    await settled;
    pending.release();
    await pending.pass;
  });

  it("releases a listed Google head on stop when the data folder uses a junction", async () => {
    const early = await boot(true);
    const dataDir = join(root, "linked-data");
    symlinkSync(early.dataDir, dataDir, "junction");
    const h = await googlePC({ ...early, dataDir, folder: realpathSync(early.folder) });
    const pending = await h.listed();
    const { syncHold } = await import("./sync-hold.ts");
    expect(syncHold.until("thread")).toBe("caught-up");
    h.google.stop();
    expect((await h.send("after stop", "sync-hold-junction-stop-0001")).body.queued).not.toBe(true);
    pending.release();
    await pending.pass;
  });

  it("keeps a listed peer head held when it arrives as the transport pull finishes", async () => {
    const h = await googlePC();
    const pending = await h.listed();
    const { ThreadSyncV2 } = await import("./thread-sync-v2.ts");
    const pull = ThreadSyncV2.prototype.pull;
    vi.spyOn(ThreadSyncV2.prototype, "pull").mockImplementationOnce(function (this: ThreadSyncV2, scope) {
      return pull.call(this, scope).then((result) => { h.deliverHead(); return result; });
    });
    expectHeld(await h.send());
    expect(h.startTurn).not.toHaveBeenCalled();
    pending.release();
    await pending.pass;
    h.deliverSegment();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-tip");
  });

  it("keeps a send on hold through a jump in the PC clock", async () => {
    const h = await boot();
    h.deliverHead();
    expectHeld(await h.send());
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 86_400_000);
    try {
      h.drain();
      expect(h.run).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps a send on hold for as long as the listed chat is missing lines", async () => {
    const h = await boot();
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    h.deliverHead();
    expectHeld(await h.send());
    await vi.advanceTimersByTimeAsync(8 * 60 * 60 * 1000);
    h.drain();
    expect(h.run).not.toHaveBeenCalled();
    vi.useRealTimers();
    h.deliverSegment();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-tip");
  });

  it("releases only the chat that caught up while another bot is busy", async () => {
    const h = await boot();
    const { syncHold } = await import("./sync-hold.ts");
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    h.deliverHead();
    expectHeld(await h.send());
    h.store.patchBot(h.bot.id, { busy: true });
    await vi.advanceTimersByTimeAsync(1_000);
    const later = h.store.createBot({}, { seedMessages: false });
    h.store.adoptSyncedTask(later.id, { threadId: "later", title: "Later", createdAt: 1 }, [], null, true);
    syncHold.pulled(h.folder, { botSyncId: "later-bot", threadId: "later" }, [{
      path: "threads-v2/later-bot/later/peer/head.json", hash: "later-head", writer: "peer", lastSeq: 4, seen: {},
    }]);
    h.queue.queueSteeredMessage(later.id, "later", "later send", { syncUntil: syncHold.until("later") });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.run).not.toHaveBeenCalled();
    syncHold.pulled(h.folder, { botSyncId: "later-bot", threadId: "later" });
    await Promise.resolve();
    expect(h.run).toHaveBeenCalledTimes(1);
    expect(h.run.mock.calls[0]!.slice(0, 3)).toEqual([later.id, "later", "later send"]);
    h.store.patchBot(h.bot.id, { busy: false });
    h.drain();
    expect(h.run).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
    h.deliverSegment();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(2));
    expect(h.run.mock.calls[1]![1]).toBe("thread");
  });

  it.each(["off", "signed-out", "failed-feed"])("keeps a known gap only while Google is connected (%s)", async (state) => {
    const h = await googlePC();
    const pending = await h.listed();
    expectHeld(await h.send());
    pending.release();
    await pending.pass;
    await h.sync.pull("thread");
    h.queue.cancelQueuedSends(h.bot.id);
    if (state === "off") { h.disable(); h.google.stop(); }
    if (state === "signed-out") h.account.setSession(null);
    if (state === "failed-feed") { h.fail(); await h.google.kick(); }
    const receipt = await h.send("offline send", "sync-hold-offline-0001");
    if (state === "failed-feed") {
      expectHeld(receipt);
      expect(h.startTurn).not.toHaveBeenCalled();
      return;
    }
    expect(receipt.body.queued).not.toBe(true);
    expect(h.startTurn).toHaveBeenCalledTimes(1);
    expect(receipt.body.message.parentId).toBe(h.local);
  });

  it("restores the durable hold after restart and drains it on the caught-up leaf", async () => {
    const h = await boot();
    h.deliverHead();
    const receipt = await h.send();
    expectHeld(receipt);
    expect(JSON.parse(readFileSync(join(h.dataDir, "queued-sends.json"), "utf8"))[0].items[0]).toMatchObject({ syncUntil: "caught-up", sendId: "sync-hold-send-0001" });
    const restarted = await boot();
    restarted.drain();
    expect(restarted.run).not.toHaveBeenCalled();
    restarted.deliverSegment();
    await restarted.sync.pull("thread");
    await vi.waitFor(() => expect(restarted.run).toHaveBeenCalledTimes(1));
    expect(restarted.run.mock.calls[0]![3]).toMatchObject({ queueId: receipt.body.queueId, parentId: "peer-tip" });
    expect(JSON.parse(readFileSync(join(h.dataDir, "queued-sends.json"), "utf8"))).toEqual([]);
  });

  it("Send now releases an idle held send immediately and retries cannot duplicate it", async () => {
    const h = await boot();
    h.deliverHead();
    const held = await h.send();
    expectHeld(held);
    const receipt = await h.send("new send", "sync-hold-send-0001", held.body.queueId);
    expect(receipt.body.message).toMatchObject({ parentId: h.local, sendId: "sync-hold-send-0001" });
    await h.send("new send", "sync-hold-send-0001", held.body.queueId);
    h.drain();
    expect(h.startTurn).toHaveBeenCalledTimes(1);
    expect(h.queue._queuedCount("thread")).toBe(0);
  });

  it("Stop returns the held send and later sync cannot dispatch it", async () => {
    const h = await boot();
    h.deliverHead();
    const held = await h.send();
    expectHeld(held);
    const stopped = await h.post({}, true);
    expect(stopped.body.returned).toEqual([{ threadId: "thread", queueId: held.body.queueId, sendId: "sync-hold-send-0001", text: "new send" }]);
    h.deliverSegment();
    await h.sync.pull("thread");
    h.drain();
    expect(h.run).not.toHaveBeenCalled();
    expect((await h.send()).body.cancelled).toBe(true);
  });

  it("coalesces the same sendId into one durable hold", async () => {
    const h = await boot();
    h.deliverHead();
    const [first, second] = await Promise.all([h.send(), h.send()]);
    expectHeld(first);
    expectHeld(second);
    expect(second.body.queueId).toBe(first.body.queueId);
    expect((await h.send()).body.queueId).toBe(first.body.queueId);
    expect(h.queue._queuedCount("thread")).toBe(1);
    h.deliverSegment();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
  });

  it("sends immediately once caught up without saving another queue receipt", async () => {
    const h = await boot();
    h.deliverHead();
    expectHeld(await h.send());
    h.queue.cancelQueuedSends(h.bot.id);
    h.deliverSegment();
    await h.sync.pull("thread");
    const queued = readFileSync(join(h.dataDir, "queued-sends.json"), "utf8");
    const receipt = await h.send("caught up", "sync-hold-caught-up-0001");
    expect(receipt.body.queued).not.toBe(true);
    expect(receipt.body.message.parentId).toBe("peer-tip");
    expect(h.startTurn).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(h.dataDir, "queued-sends.json"), "utf8")).toBe(queued);
  });

  it("steers a working bot immediately while the next turn still needs a segment", async () => {
    const h = await boot();
    h.deliverHead();
    expectHeld(await h.send());
    h.queue.cancelQueuedSends(h.bot.id);
    h.store.patchBot(h.bot.id, { busy: true });
    h.steer.mockResolvedValue(true);
    h.pull.mockClear();
    const receipt = await h.send("while busy", "sync-hold-busy-0001");
    expect(h.steer).toHaveBeenCalledOnce();
    expect(receipt.body.queued).not.toBe(true);
    expect(h.pull).not.toHaveBeenCalled();
    h.store.patchBot(h.bot.id, { busy: false });
    expectHeld(await h.send("next turn", "sync-hold-next-0001"));
  });

  it("lets Send now bypass a download without losing the original receipt", async () => {
    const h = await googlePC();
    const pending = await h.listed();
    const held = await h.send();
    expectHeld(held);
    h.pull.mockClear();
    await h.send("new send", "sync-hold-send-0001", held.body.queueId);
    expect(h.pull).not.toHaveBeenCalled();
    pending.release();
    await pending.pass;
    await h.send();
    expect(h.startTurn).toHaveBeenCalledOnce();
  });

  it("ends a group wait once Drive has no more files to give it", async () => {
    const h = await googlePC();
    h.wire();
    const pending = await h.listed();
    const { syncHold } = await import("./sync-hold.ts");
    const sent = vi.fn();
    void syncHold.settle("thread").then(sent);
    pending.release();
    await pending.pass;
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
  });

  it("sends a group line only after the listed lines are in the chat", async () => {
    const h = await googlePC();
    h.wire();
    h.upload(h.segmentPath, h.segment);
    const pending = await h.listed();
    const { syncHold } = await import("./sync-hold.ts");
    const chat = syncHold.settle("thread").then(() => h.store.activePath("thread").map((m) => m.text));
    pending.release();
    await pending.pass;
    expect(await chat).toEqual(["local", "peer first", "peer tip"]);
  });

  it("sends once Drive refuses the listed file, though another chat still downloads", async () => {
    const h = await googlePC();
    h.wire();
    const head = h.upload(h.headPath, h.head);
    h.upload("threads-v2/bot/other/peer/head.json", "other");
    let hang!: () => void;
    const other = new Promise<void>((resolve) => { hang = resolve; });
    let refuse!: () => void;
    const refused = new Promise<void>((resolve) => { refuse = resolve; });
    const started: string[] = [];
    h.drive.onDownload = async ({ id }) => {
      started.push(id);
      if (id !== head.id) return other;
      await refused;
      throw new Error("refused");
    };
    const pass = h.google.kick();
    try {
      await vi.waitFor(() => expect(started).toHaveLength(2));
      expectHeld(await h.send());
      refuse();
      await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    } finally {
      refuse();
      hang();
      await pass;
    }
  });

  it("keeps a send held through its import when Drive refuses another chat's file with 403", async () => {
    const h = await googlePC();
    h.wire();
    h.upload(h.segmentPath, h.segment);
    const other = h.upload("threads-v2/bot/other/peer/head.json", "other");
    let reached!: () => void;
    const importing = new Promise<void>((done) => { reached = done; });
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    const fetch = h.drive.fetch;
    const refuse = vi.fn(() => new Response(null, { status: 403 }));
    h.drive.fetch = async (input, init) => {
      const { pathname, searchParams } = new URL(new Request(input, init).url);
      if (!pathname.endsWith(`/${other.id}`) || searchParams.get("alt") !== "media") return fetch(input, init);
      await importing;
      return refuse();
    };
    const pending = await h.listed();
    try {
      expectHeld(await h.send());
      const { ThreadSyncV2 } = await import("./thread-sync-v2.ts");
      const pull = ThreadSyncV2.prototype.pull;
      vi.spyOn(ThreadSyncV2.prototype, "pull").mockImplementationOnce(async function (this: ThreadSyncV2, scope) {
        const result = await pull.call(this, scope);
        reached();
        await held;
        return result;
      });
      pending.release();
      await pending.pass;
      expect(refuse).toHaveBeenCalledOnce();
      expect(h.run).not.toHaveBeenCalled();
    } finally {
      reached();
      pending.release();
      release();
    }
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.contexts[0]!.map((m) => m.text)).toEqual(["local", "peer first", "peer tip", "new send"]);
  });

  it("sends when a head builds on lines that are nowhere on Drive", async () => {
    const h = await googlePC();
    h.wire();
    const pending = await h.listed();
    expectHeld(await h.send());
    pending.release();
    await pending.pass;
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.store.messagesFor("thread").filter((m) => m.sendId === "sync-hold-send-0001")).toHaveLength(1);
    h.store.patchBot(h.bot.id, { busy: false });
    expect((await h.send("next", "sync-hold-send-0002")).body.queued).not.toBe(true);
  });

  it("holds a send until the lines a head builds on are down and imported", async () => {
    const h = await googlePC();
    h.wire();
    h.upload(h.segmentPath, h.segment);
    const pending = await h.listed();
    expectHeld(await h.send());
    expect(h.run).not.toHaveBeenCalled();
    pending.release();
    await pending.pass;
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-tip");
  });

  it.each(["missing-segments", "rejected-head"])("keeps the queue behind %s even after the former deadline", async (state) => {
    const google = state === "rejected-head" ? await googlePC() : null;
    const h = google ?? await boot();
    if (google) {
      const pending = await google.listed("rejected head");
      pending.release();
      await pending.pass;
    } else h.deliverHead();
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    expectHeld(await h.send());
    await vi.advanceTimersByTimeAsync(30_000);
    h.drain();
    expect(h.run).not.toHaveBeenCalled();
    expect(h.queue._queuedCount("thread")).toBe(1);
  });

  it.each(["missing-segments", "rejected-head"])("Send now spends the hold with %s", async (state) => {
    const google = state === "rejected-head" ? await googlePC() : null;
    const h = google ?? await boot();
    if (google) {
      const pending = await google.listed("rejected head");
      pending.release();
      await pending.pass;
    } else h.deliverHead();
    const held = await h.send();
    expectHeld(held);
    await h.send("new send", "sync-hold-send-0001", held.body.queueId);
    h.store.patchBot(h.bot.id, { busy: false });
    const next = await h.send("later send", "sync-hold-later-0001");
    expect(next.body.queued).not.toBe(true);
    expect(h.startTurn).toHaveBeenCalledTimes(2);
  });

  it("does not re-arm a listed head on its first pull after Send now", async () => {
    const h = await googlePC();
    const pending = await h.listed();
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const held = await h.send();
    expectHeld(held);
    await h.send("new send", "sync-hold-send-0001", held.body.queueId);
    h.store.patchBot(h.bot.id, { busy: false });
    pending.release();
    await pending.pass;
    await h.sync.pull("thread");
    expect((await h.send("same listed head", "sync-hold-listed-same-0001")).body.queued).not.toBe(true);
  });

  it("holds a new listed hash once after the previous hold is spent", async () => {
    const h = await googlePC();
    const first = await h.listed();
    first.release();
    await first.pass;
    await h.sync.pull("thread");
    const held = await h.send();
    expectHeld(held);
    await h.send("new send", "sync-hold-send-0001", held.body.queueId);
    h.store.patchBot(h.bot.id, { busy: false });
    const head: SyncHead = JSON.parse(h.head);
    head.generation++;
    await h.listed(JSON.stringify(head));
    const next = await h.send("new listed head", "sync-hold-listed-new-0001");
    expectHeld(next);
    await h.send("new listed head", "sync-hold-listed-new-0001", next.body.queueId);
    h.store.patchBot(h.bot.id, { busy: false });
    expect((await h.send("same new head", "sync-hold-listed-once-0001")).body.queued).not.toBe(true);
  });

  it("does not re-arm an older pull after spending a newer listed hash", async () => {
    const h = await googlePC();
    const first = await h.listed();
    first.release();
    await first.pass;
    await h.sync.pull("thread");
    const head: SyncHead = JSON.parse(h.head);
    head.generation++;
    await h.listed(JSON.stringify(head));
    const held = await h.send();
    expectHeld(held);
    await h.send("new send", "sync-hold-send-0001", held.body.queueId);
    h.store.patchBot(h.bot.id, { busy: false });
    await h.sync.pull("thread");
    expect((await h.send("older local head", "sync-hold-older-pull-0001")).body.queued).not.toBe(true);
  });

  it("does not re-arm the first listing of a hash pulled before Google started", async () => {
    const early = await boot(true);
    early.deliverHead();
    const held = await early.send();
    expectHeld(held);
    await early.send("new send", "sync-hold-send-0001", held.body.queueId);
    early.store.patchBot(early.bot.id, { busy: false });
    const h = await googlePC(early);
    const { drivePathHash, encodeDrivePath } = await import("./drive-mirror.ts");
    h.drive.add(encodeDrivePath(h.headPath), { ph: drivePathHash(h.headPath) }, Buffer.from(h.head), [h.drive.root().id]);
    await h.google.kick();
    expect((await h.send("first listing", "sync-hold-first-listing-0001")).body.queued).not.toBe(true);
  });

  it("starts at once after a restart when an idle chat lists only this PC's head", async () => {
    await boot(true);
    const h = await boot(true);
    const { syncHold } = await import("./sync-hold.ts");
    const ids = { profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) };
    syncHold.feed(h.folder, new Map([[`threads-v2/bot/thread/${h.own}/head.json`, [{
      id: "own", name: "head.json", md5Checksum: "a".repeat(32), createdTime: "2026-11-17T00:00:00Z", modifiedTime: "2026-11-17T00:00:00Z", trashed: false,
    }]]]), ids);
    expect((await h.send()).body.queued).not.toBe(true);
    expect(h.startTurn).toHaveBeenCalledTimes(1);
  });

  it("starts at once after a restart when Drive still lists an older copy of an applied peer head", async () => {
    const first = await boot(true);
    first.deliverSegment();
    const current = JSON.stringify({ ...JSON.parse(first.head), generation: 111 });
    writeFileSync(join(first.folder, first.headPath), current);
    await first.sync.pull("thread");
    const stalePath = "threads-v2 (1)/bot/thread/peer/head.json";
    const stale = JSON.stringify({ ...JSON.parse(gunzipSync(readFileSync(join(first.folder, "threads-v2/bot/thread/peer/seg-1-2.json.gz"))).toString()), generation: 5 });
    mkdirSync(dirname(join(first.folder, stalePath)), { recursive: true });
    writeFileSync(join(first.folder, stalePath), stale);
    const h = await boot(true);
    const { syncHold } = await import("./sync-hold.ts");
    const ids = { profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) };
    const listed = (id: string, bytes: string | Buffer) => [{
      id, name: "head.json", md5Checksum: createHash("md5").update(bytes).digest("hex"),
      createdTime: "2026-11-17T00:00:00Z", modifiedTime: "2026-11-17T00:00:00Z", trashed: false,
    }];
    syncHold.feed(h.folder, new Map([[h.headPath, listed("head", current)], [stalePath, listed("stale", stale)]]), ids);
    expect((await h.send()).body.queued).not.toBe(true);
    expect(h.startTurn).toHaveBeenCalledTimes(1);
  });

  it.each(["changed bytes", "a conflicting sequence"])("holds a rejected head with %s and appends on the corrected peer row", async (kind) => {
    const h = await boot(true);
    h.deliverSegment();
    h.deliverHead();
    await h.sync.pull("thread");
    const { syncHold } = await import("./sync-hold.ts");
    const ids = { profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) };
    const list = (bytes: string) => syncHold.feed(h.folder, new Map([[h.headPath, [{
      id: "head", name: "head.json", md5Checksum: createHash("md5").update(bytes).digest("hex"),
      createdTime: "2026-11-17T00:00:00Z", modifiedTime: "2026-11-17T00:00:00Z", trashed: false,
    }]]]), ids);
    let bad = h.head.replace('"peer tip"', '"conflicting bytes"');
    if (kind !== "changed bytes") bad = bad.replace('"generation":1', '"generation":2');
    writeFileSync(join(h.folder, h.headPath), bad);
    list(bad);
    expectHeld(await h.send());
    const doc: SyncHead = JSON.parse(h.head);
    const corrected = JSON.stringify({ ...doc, generation: 3, lastSeq: 6, seen: { ...doc.seen, peer: 6 }, versions: [...doc.versions,
      { seq: 5, seen: { ...doc.seen, peer: 4 }, kind: "row", rowId: "peer-six", origin: "peer", baseStamp: null, value: { id: "peer-six", parentId: "peer-tip", at: 4, role: "user", kind: "text", text: "peer correction" } },
      { seq: 6, seen: { ...doc.seen, peer: 5 }, kind: "head", rowId: "", baseStamp: "4:peer", value: "peer-six" },
    ] });
    list(corrected);
    writeFileSync(join(h.folder, h.headPath), corrected);
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-six");
  });

  it.each(["matching", "different"])("checks an older copy with %s stored packets before it clears the hold", async (kind) => {
    const h = await boot(true);
    h.deliverSegment();
    const doc: SyncHead = { ...JSON.parse(h.head), generation: 111 };
    writeFileSync(join(h.folder, h.headPath), JSON.stringify(doc));
    await h.sync.pull("thread");
    const { syncHold } = await import("./sync-hold.ts");
    const ids = { profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) };
    const copyPath = "threads-v2 (1)/bot/thread/peer/head.json";
    const list = (bytes: string) => syncHold.feed(h.folder, new Map([[h.headPath, JSON.stringify(doc)], [copyPath, bytes]].map(([path, data]) => [path, [{
      id: path, name: "head.json", md5Checksum: createHash("md5").update(data).digest("hex"),
      createdTime: "2026-11-17T00:00:00Z", modifiedTime: "2026-11-17T00:00:00Z", trashed: false,
    }]])), ids);
    const older: SyncHead = structuredClone({ ...doc, generation: 110, lastSeq: 3, seen: { ...doc.seen, peer: 3 }, versions: doc.versions.slice(0, 1) });
    if (kind === "different") (older.versions[0]!.value as Message).text = "different sequence three";
    mkdirSync(dirname(join(h.folder, copyPath)), { recursive: true });
    writeFileSync(join(h.folder, copyPath), JSON.stringify(older));
    await h.sync.pull("thread");
    list(JSON.stringify(older));
    const receipt = await h.send();
    if (kind === "matching") {
      expect(receipt.body.queued).not.toBe(true);
      expect(h.startTurn).toHaveBeenCalledTimes(1);
      return;
    }
    expectHeld(receipt);
    const corrected = JSON.stringify({ ...doc, generation: 113, lastSeq: 6, seen: { ...doc.seen, peer: 6 }, versions: [...doc.versions,
      { seq: 5, seen: { ...doc.seen, peer: 4 }, kind: "row", rowId: "peer-six", origin: "peer", baseStamp: null, value: { id: "peer-six", parentId: "peer-tip", at: 4, role: "user", kind: "text", text: "peer correction" } },
      { seq: 6, seen: { ...doc.seen, peer: 5 }, kind: "head", rowId: "", baseStamp: "4:peer", value: "peer-six" },
    ] });
    list(corrected);
    writeFileSync(join(h.folder, copyPath), corrected);
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-six");
  });

  const copies = (["lower", "equal", "higher"] as const).flatMap((generation) => (["same", "different"] as const)
    .flatMap((bytes) => (["stored", "later", "next", "sealed", "spanning"] as const).map((packets) => ({ generation, bytes, packets }))));
  it.each(copies)("holds a $generation generation copy with $bytes $packets packets only while a correction is due", async ({ generation, bytes, packets }) => {
    const h = await boot(true);
    h.deliverSegment();
    const segmentPath = "threads-v2/bot/thread/peer/seg-1-2.json.gz";
    const sealed: SyncHead = JSON.parse(gunzipSync(readFileSync(join(h.folder, segmentPath))).toString());
    if (packets === "later") rmSync(join(h.folder, segmentPath));
    const doc: SyncHead = { ...JSON.parse(h.head), generation: 111 };
    writeFileSync(join(h.folder, h.headPath), JSON.stringify(doc));
    await h.sync.pull("thread");
    const { syncHold } = await import("./sync-hold.ts");
    const ids = { profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) };
    const copyPath = "threads-v2 (1)/bot/thread/peer/head.json";
    const list = (listed: string) => syncHold.feed(h.folder, new Map([[h.headPath, JSON.stringify(doc)], [copyPath, listed]].map(([path, data]) => [path, [{
      id: path, name: "head.json", md5Checksum: createHash("md5").update(data).digest("hex"),
      createdTime: "2026-11-17T00:00:00Z", modifiedTime: "2026-11-17T00:00:00Z", trashed: false,
    }]])), ids);
    const put = (path: string, data: string | Buffer) => {
      mkdirSync(dirname(join(h.folder, path)), { recursive: true });
      writeFileSync(join(h.folder, path), data);
    };
    // An equal or newer head cannot shrink its sealed prefix, so only an older copy carries the packets a later root supplies.
    const unsealed = packets === "later" && generation === "lower" ? { sealedThrough: 0, firstSeq: 1, versions: [...sealed.versions, ...doc.versions] } : {};
    const copy: SyncHead = structuredClone({ ...doc, generation: { lower: 110, equal: 111, higher: 112 }[generation], ...unsealed });
    // The copy's folder seals 1-2 before the first pull or after it, or in one segment that runs past its cut.
    const own: SyncHead = structuredClone(packets === "spanning" ? { ...sealed, lastSeq: 3, seen: { ...sealed.seen, peer: 3 }, versions: [...sealed.versions, doc.versions[0]!] } : sealed);
    const segment = packets === "next" || packets === "sealed" || packets === "spanning";
    // SAFETY: the first version each copy carries is a text row.
    const first = (segment ? own : copy).versions[0]!.value as Message;
    if (bytes === "different") first.text = "different bytes";
    const seal = () => put(`threads-v2 (1)/bot/thread/peer/seg-1-${own.lastSeq}.json.gz`, gzipSync(JSON.stringify(own)));
    if (packets === "later") put("threads-v2 (2)/bot/thread/peer/seg-1-2.json.gz", gzipSync(JSON.stringify(sealed)));
    if (packets === "sealed" || packets === "spanning") seal();
    put(copyPath, JSON.stringify(copy));
    list(JSON.stringify(copy));
    if (packets === "next") {
      await h.sync.pull("thread");
      expect(syncHold.until("thread")).toBeUndefined();
      seal();
    }
    const receipt = await h.send();
    // Equal and newer copies keep base, where a segment beside an applied head never holds a send.
    if (bytes === "same" || (generation !== "lower" && segment)) {
      expect(receipt.body.queued).not.toBe(true);
      expect(h.store.messagesFor("thread").find((row) => row.sendId === "sync-hold-send-0001")?.parentId).toBe("peer-tip");
      return;
    }
    expectHeld(receipt);
    const corrected = JSON.stringify({ ...doc, generation: 113, lastSeq: 6, seen: { ...doc.seen, peer: 6 }, versions: [...doc.versions,
      { seq: 5, seen: { ...doc.seen, peer: 4 }, kind: "row", rowId: "peer-six", origin: "peer", baseStamp: null, value: { id: "peer-six", parentId: "peer-tip", at: 4, role: "user", kind: "text", text: "peer correction" } },
      { seq: 6, seen: { ...doc.seen, peer: 5 }, kind: "head", rowId: "", baseStamp: "4:peer", value: "peer-six" },
    ] });
    list(corrected);
    put(copyPath, corrected);
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-six");
  });

  const matching = [...new Map(conflicts.map((layout) => [`${layout.cut}:${layout.first}-${layout.last}`, { ...layout, seq: 0 }])).values()];
  const fuzz = [...conflicts, ...matching].flatMap((layout) => (["stored", "same pull", "next pull", "after a matching segment"] as const)
    .map((arrival) => ({ ...layout, arrival, differs: layout.seq ? `differs at ${layout.seq}, ${layout.position} the seal` : "matches" })));
  it.each(fuzz)("holds a send beside a copy sealed at $cut whose seg-$first-$last $differs ($arrival) only while a correction is due", async ({ seq, cut, first, last, arrival }) => {
    const h = await boot(true);
    h.deliverSegment();
    const doc: SyncHead = { ...JSON.parse(h.head), generation: 111 };
    writeFileSync(join(h.folder, h.headPath), JSON.stringify(doc));
    await h.sync.pull("thread");
    const { syncHold } = await import("./sync-hold.ts");
    const ids = { profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) };
    const list = (listed: string) => syncHold.feed(h.folder, new Map([[h.headPath, JSON.stringify(doc)], ["threads-v2 (1)/bot/thread/peer/head.json", listed]].map(([path, data]) => [path, [{
      id: path, name: "head.json", md5Checksum: createHash("md5").update(data).digest("hex"),
      createdTime: "2026-11-17T00:00:00Z", modifiedTime: "2026-11-17T00:00:00Z", trashed: false,
    }]])), ids);
    const dir = join(h.folder, "threads-v2 (1)/bot/thread/peer");
    mkdirSync(dir, { recursive: true });
    // SAFETY: the fixture's rows carry a message.
    const changed = h.versions.map((packet) => packet.seq !== seq ? packet : { ...packet, value: packet.kind === "row" ? { ...packet.value as Message, text: "different bytes" } : packet.value === "peer-first" ? h.local : "peer-first" });
    const part = (generation: number, from: number, to: number, packets = h.versions): SyncHead =>
      ({ ...doc, generation, sealedThrough: from, firstSeq: from + 1, lastSeq: to, seen: { ...doc.seen, peer: to }, versions: packets.slice(from, to) });
    const segment = (from: number, to: number, packets = h.versions) => () => writeFileSync(join(dir, `seg-${from}-${to}.json.gz`), gzipSync(JSON.stringify(part(1, from - 1, to, packets))));
    const copy = JSON.stringify(part(5, cut, 4));
    const head = () => {
      writeFileSync(join(dir, "head.json"), copy);
      list(copy);
    };
    const conflict = segment(first, last, changed);
    // What lands before each pull; the send runs the last one.
    const steps = { "stored": [[conflict], [head]], "same pull": [[conflict, head]], "next pull": [[head], [conflict]], "after a matching segment": [[segment(1, 1), head], [conflict]] }[arrival];
    for (const [index, step] of steps.entries()) {
      if (index) {
        await h.sync.pull("thread");
        expect(syncHold.until("thread")).toBeUndefined();
      }
      for (const land of step) land();
    }
    const receipt = await h.send();
    if (!seq) {
      expect(receipt.body.queued).not.toBe(true);
      expect(h.store.messagesFor("thread").find((row) => row.sendId === "sync-hold-send-0001")?.parentId).toBe("peer-tip");
      return;
    }
    expectHeld(receipt);
    const corrected = JSON.stringify({ ...doc, generation: 113, lastSeq: 6, seen: { ...doc.seen, peer: 6 }, versions: [...doc.versions,
      { seq: 5, seen: { ...doc.seen, peer: 4 }, kind: "row", rowId: "peer-six", origin: "peer", baseStamp: null, value: { id: "peer-six", parentId: "peer-tip", at: 4, role: "user", kind: "text", text: "peer correction" } },
      { seq: 6, seen: { ...doc.seen, peer: 5 }, kind: "head", rowId: "", baseStamp: "4:peer", value: "peer-six" },
    ] });
    list(corrected);
    writeFileSync(join(dir, "head.json"), corrected);
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-six");
  });
});
