import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";

import type { Message } from "./store.ts";
import { boot, conflicts, expectHeld, googlePC } from "./testing/sync-hold.ts";
import type { SyncHead } from "./thread-sync-v2.ts";

describe("sends while a chat catches up", () => {
  // The primary folder keeps the applied head, so only the copy's segment lands there.
  const rooted = [...conflicts.filter(({ seq }) => seq === 2), { position: "head", seq: 2, cut: 1, first: 1, last: 1 }]
    .flatMap((layout) => [layout, { ...layout, seq: 0 }])
    .flatMap((layout) => (["own folder", "other dup folder", "primary"] as const).flatMap((root) => (["listed", "unlisted"] as const)
      .flatMap((listing) => (["before", "after"] as const).map((restart) => ({ ...layout, root, listing, restart, differs: layout.seq ? `differs at ${layout.seq}` : "matches" })))));
  it.each(rooted)("holds a send $restart a restart beside a copy ($listing) sealed at $cut with seg-$first-$last in the $root that $differs only while a correction is due", async ({ seq, cut, first, last, root, listing, restart }) => {
    let h = await boot(true);
    h.deliverSegment();
    const doc: SyncHead = { ...JSON.parse(h.head), generation: 111 };
    writeFileSync(join(h.folder, h.headPath), JSON.stringify(doc));
    await h.sync.pull("thread");
    // SAFETY: the fixture's rows carry a message.
    const changed = h.versions.map((packet) => packet.seq !== seq ? packet : { ...packet, value: packet.kind === "row" ? { ...packet.value as Message, text: "different bytes" } : packet.value === "peer-first" ? h.local : "peer-first" });
    const part = (generation: number, from: number, to: number, packets = h.versions): SyncHead =>
      ({ ...doc, generation, sealedThrough: from, firstSeq: from + 1, lastSeq: to, seen: { ...doc.seen, peer: to }, versions: packets.slice(from, to) });
    const folder = { "own folder": "threads-v2 (1)", "other dup folder": "threads-v2 (2)", "primary": "threads-v2" }[root];
    const copy = `${folder}/bot/thread/peer/head.json`;
    const heads = new Map([[h.headPath, JSON.stringify(doc)], ["threads-v2 (1)/bot/thread/peer/head.json", JSON.stringify(part(5, cut, 4))]]);
    if (root !== "primary") heads.set(copy, JSON.stringify(part(5, cut, 4, changed)));
    const put = (path: string, data: string | Buffer) => {
      mkdirSync(dirname(join(h.folder, path)), { recursive: true });
      writeFileSync(join(h.folder, path), data);
    };
    for (const [path, data] of heads) put(path, data);
    put(`${folder}/bot/thread/peer/seg-${first}-${last}.json.gz`, gzipSync(JSON.stringify(part(1, first - 1, last, changed))));
    await h.sync.pull("thread");
    if (restart === "after") h = await boot(true);
    const { syncHold } = await import("./sync-hold.ts");
    const ids = { profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) };
    const listed = () => [...heads].filter(([path]) => listing === "listed" || path !== copy);
    const list = () => syncHold.feed(h.folder, new Map(listed().map(([path, data]) => [path, [{
      id: path, name: "head.json", md5Checksum: createHash("md5").update(data).digest("hex"),
      createdTime: "2026-11-17T00:00:00Z", modifiedTime: "2026-11-17T00:00:00Z", trashed: false,
    }]])), ids);
    list();
    const receipt = await h.send();
    // An unlisted copy in its own folder leaves nothing older listed, so base starts too.
    const due = (first <= seq && seq <= last || seq > cut && root !== "primary") && (root !== "own folder" || listing === "listed");
    if (!due) {
      expect(receipt.body.queued).not.toBe(true);
      expect(h.store.messagesFor("thread").find((row) => row.sendId === "sync-hold-send-0001")?.parentId).toBe("peer-tip");
      return;
    }
    expectHeld(receipt);
    const corrected = JSON.stringify({ ...doc, generation: 113, lastSeq: 6, seen: { ...doc.seen, peer: 6 }, versions: [...doc.versions,
      { seq: 5, seen: { ...doc.seen, peer: 4 }, kind: "row", rowId: "peer-six", origin: "peer", baseStamp: null, value: { id: "peer-six", parentId: "peer-tip", at: 4, role: "user", kind: "text", text: "peer correction" } },
      { seq: 6, seen: { ...doc.seen, peer: 5 }, kind: "head", rowId: "", baseStamp: "4:peer", value: "peer-six" },
    ] });
    for (const [path] of listed()) if (path !== h.headPath) {
      heads.set(path, corrected);
      put(path, corrected);
    }
    list();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-six");
  });

  // Drive keeps the stale copy in its own folder, so these files land beside it.
  const beside = async () => {
    const h = await boot(true);
    h.deliverSegment();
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
    const copy = JSON.stringify({ ...doc, generation: 5 });
    put(copyPath, copy);
    // SAFETY: the fixture's first packet is a text row.
    const differing = (text: string) => gzipSync(JSON.stringify({ ...JSON.parse(gunzipSync(readFileSync(join(h.folder, "threads-v2/bot/thread/peer/seg-1-2.json.gz"))).toString()),
      versions: h.versions.slice(0, 2).map((packet) => packet.seq === 1 ? { ...packet, value: { ...packet.value as Message, text } } : packet) }), { level: 0 });
    const correct = () => {
      const corrected = JSON.stringify({ ...doc, generation: 113, lastSeq: 6, seen: { ...doc.seen, peer: 6 }, versions: [...doc.versions,
        { seq: 5, seen: { ...doc.seen, peer: 4 }, kind: "row", rowId: "peer-six", origin: "peer", baseStamp: null, value: { id: "peer-six", parentId: "peer-tip", at: 4, role: "user", kind: "text", text: "peer correction" } },
        { seq: 6, seen: { ...doc.seen, peer: 5 }, kind: "head", rowId: "", baseStamp: "4:peer", value: "peer-six" },
      ] });
      list(corrected);
      put(copyPath, corrected);
    };
    return { h, syncHold, list, put, copy, differing, correct };
  };

  it("holds a send beside a matched segment restored with other bytes at the same size and time", async () => {
    const { h, syncHold, list, put, copy, differing, correct } = await beside();
    const segment = join(h.folder, "threads-v2 (8)/bot/thread/peer/seg-1-2.json.gz");
    put("threads-v2 (8)/bot/thread/peer/seg-1-2.json.gz", differing("peer first"));
    utimesSync(segment, 1767225600, 1767225600);
    list(copy);
    await h.sync.pull("thread");
    expect(syncHold.until("thread")).toBeUndefined();
    const before = statSync(segment);
    writeFileSync(segment, differing("peer other"));
    utimesSync(segment, 1767225600, 1767225600);
    expect([statSync(segment).size, statSync(segment).mtimeMs]).toEqual([before.size, before.mtimeMs]);
    list(copy);
    expectHeld(await h.send());
    correct();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-six");
  });

  it("keeps holding a send after the folder with a differing segment leaves the mirror", async () => {
    const { h, list, put, copy, differing, correct } = await beside();
    put("threads-v2 (2)/bot/thread/peer/seg-1-2.json.gz", differing("different bytes"));
    list(copy);
    expectHeld(await h.send());
    rmSync(join(h.folder, "threads-v2 (2)"), { recursive: true, maxRetries: 5 });
    await h.sync.pull("thread");
    await new Promise((done) => setImmediate(done));
    expect(h.run).not.toHaveBeenCalled();
    correct();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-six");
  });

  it("drops a stale listed hash once the listing matches the applied head", async () => {
    const h = await boot(true);
    const { syncHold } = await import("./sync-hold.ts");
    const ids = { profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) };
    const listing = (md5Checksum: string) => new Map([[h.headPath, [{
      id: "head", name: "head.json", md5Checksum, createdTime: "2026-10-25T00:00:00Z", modifiedTime: "2026-10-25T00:00:00Z", trashed: false,
    }]]]);
    syncHold.feed(h.folder, listing("a".repeat(32)), ids);
    syncHold.pulled(h.folder, { botSyncId: "bot", threadId: "thread" }, [{ path: h.headPath, hash: "b".repeat(32), writer: "peer", lastSeq: 0, seen: {} }]);
    syncHold.feed(h.folder, listing("b".repeat(32)), ids);
    expect((await h.send()).body.queued).not.toBe(true);
  });

  it("starts a held send as soon as a listing drops its stale hash", async () => {
    const h = await boot(true);
    const { syncHold } = await import("./sync-hold.ts");
    const ids = { profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) };
    const listing = (md5Checksum: string) => new Map([[h.headPath, [{
      id: "head", name: "head.json", md5Checksum, createdTime: "2026-10-25T00:00:00Z", modifiedTime: "2026-10-25T00:00:00Z", trashed: false,
    }]]]);
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    syncHold.feed(h.folder, listing("a".repeat(32)), ids);
    syncHold.pulled(h.folder, { botSyncId: "bot", threadId: "thread" }, [{ path: h.headPath, hash: "b".repeat(32), writer: "peer", lastSeq: 0, seen: {} }]);
    expectHeld(await h.send());
    syncHold.feed(h.folder, listing("b".repeat(32)), ids);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.run).toHaveBeenCalledTimes(1);
  });

  it("holds an unlisted recovery hash once and does not re-arm its later listing", async () => {
    const h = await googlePC();
    const first = await h.listed();
    first.release();
    await first.pass;
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    await h.sync.pull("thread");
    const held = await h.send();
    expectHeld(held);
    await h.send("new send", "sync-hold-send-0001", held.body.queueId);
    h.store.patchBot(h.bot.id, { busy: false });
    const head: SyncHead = JSON.parse(h.head);
    head.generation++;
    const fetch = h.drive.fetch;
    let edited = false;
    vi.spyOn(h.drive, "fetch").mockImplementation(async (input, init) => {
      const response = await fetch(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!edited && url.pathname === "/drive/v3/changes") {
        edited = true;
        h.drive.edit(first.file.id, Buffer.from(JSON.stringify(head)));
      }
      return response;
    });
    rmSync(join(h.folder, h.headPath));
    await h.google.kick();
    await h.sync.pull("thread");
    expect(edited).toBe(true);
    const recovered = await h.send("recovered head", "sync-hold-recovered-0001");
    expectHeld(recovered);
    await h.send("recovered head", "sync-hold-recovered-0001", recovered.body.queueId);
    h.store.patchBot(h.bot.id, { busy: false });
    await h.google.kick();
    expect((await h.send("listed recovery", "sync-hold-recovery-listed-0001")).body.queued).not.toBe(true);
  });

  it.each(["feed-md5", "head-hash", "last-seq"])("holds again only after a new %s for the chat", async (state) => {
    const google = state === "feed-md5" ? await googlePC() : null;
    const h = google ?? await boot();
    let change = async () => {};
    if (google) {
      const pending = await google.listed("rejected head");
      pending.release();
      await pending.pass;
      change = async () => { google.drive.edit(pending.file.id, Buffer.from("another rejected head")); await google.google.kick(); };
    } else {
      h.deliverHead();
      change = async () => {
        const head: SyncHead = JSON.parse(h.head);
        head.generation++;
        if (state === "last-seq") {
          head.versions.push({ seq: 5, seen: { ...head.seen }, kind: "head", rowId: "", baseStamp: "4:peer", value: "peer-tip" });
          head.lastSeq = 5;
          head.seen.peer = 5;
        }
        writeFileSync(join(h.folder, h.headPath), `${JSON.stringify(head)}\n`);
      };
    }
    const held = await h.send();
    expectHeld(held);
    await h.send("new send", "sync-hold-send-0001", held.body.queueId);
    h.store.patchBot(h.bot.id, { busy: false });
    expect((await h.send("same peer state", "sync-hold-same-state-0001")).body.queued).not.toBe(true);
    h.store.patchBot(h.bot.id, { busy: false });
    await change();
    expectHeld(await h.send("new peer state", "sync-hold-new-state-0001"));
    expect(h.startTurn).toHaveBeenCalledTimes(2);
  });

  it("keeps waiting for a changed peer across a busy turn", async () => {
    const h = await boot();
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    h.deliverHead();
    expectHeld(await h.send());
    h.store.patchBot(h.bot.id, { busy: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.run).not.toHaveBeenCalled();
    const { syncHold } = await import("./sync-hold.ts");
    expect(syncHold.until("thread")).toBe("caught-up");
    const head: SyncHead = JSON.parse(h.head);
    head.generation++;
    writeFileSync(join(h.folder, h.headPath), JSON.stringify(head));
    h.store.patchBot(h.bot.id, { busy: false });
    await h.sync.pull("thread");
    expect(h.run).not.toHaveBeenCalled();
    vi.useRealTimers();
    h.deliverSegment();
    await h.sync.pull("thread");
    await vi.waitFor(() => expect(h.run).toHaveBeenCalledTimes(1));
    expect(h.run.mock.calls[0]![3]?.parentId).toBe("peer-tip");
  });
});
