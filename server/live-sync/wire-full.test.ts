import { mkdtempSync } from "node:fs";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import type { DeviceListItem } from "../device-sync.ts";
import { seatKey } from "../rooms/seat-key.ts";
import { Store, type Message } from "../store.ts";
import { removeTestData, testHome } from "../testing/test-home.ts";
import type { LiveSyncReceiver, LiveSyncReceiverOptions } from "./receiver.ts";
import { createLiveSyncWire, type LiveSyncWire } from "./wire.ts";

const WRITER_A = "1a000000-0000-4000-8000-000000000000";
const WRITER_B = "fc000000-0000-4000-8000-000000000000";
const SCOPE = { botSyncId: "bot-1", threadId: "chat" };

const { receivers, disk } = vi.hoisted(() => ({ receivers: [] as LiveSyncReceiverOptions[], disk: { full: false } }));
vi.mock("./receiver.ts", () => ({
  createLiveSyncReceiver: (options: LiveSyncReceiverOptions): LiveSyncReceiver => {
    receivers.push(options);
    return {
      start() {}, written() {}, full: () => disk.full, importedText() {}, landed: () => true, deleted() {}, stop: async () => {},
      cursor: () => null, state: () => "connected", url: () => "",
    };
  },
}));

const roots: string[] = [];
const wires: LiveSyncWire[] = [];
afterEach(async () => {
  await Promise.all(wires.splice(0).map((wire) => wire.close()));
  for (const dir of roots.splice(0)) removeTestData(dir);
  receivers.splice(0);
  disk.full = false;
});

function key(): { dir: string; syncKey: string } {
  const dir = mkdtempSync(join(testHome(), "wire-full-"));
  roots.push(dir);
  return { dir, syncKey: seatKey(dir) };
}

function device(deviceId: string, extra: Partial<DeviceListItem>): DeviceListItem {
  return { deviceId, name: deviceId, host: `${deviceId}.test-net.ts.net`, lastSeen: Date.now(), current: false, offline: false, ...extra };
}

/** B while A replays two lines of one chat, and what B's window is told. */
function catchingUp() {
  const [a, b] = [key(), key()];
  const store = new Store(() => ({ instanceId: "test", model: "test" }));
  const shown: string[] = [];
  store.onChange((change) => { if (change.type === "message") shown.push(change.message.id); }, () => { shown.push("page"); });
  let saved = 0;
  const wire = createLiveSyncWire({
    store, dataDir: b.dir, deviceId: () => "pc-b", ownerSub: () => "owner-1", workspaceId: () => "ws-1",
    devices: () => [device("pc-b", { current: true, syncWriter: WRITER_B, syncKey: b.syncKey }), device("pc-a", { syncWriter: WRITER_A, syncKey: a.syncKey })],
    sync: () => ({
      writerId: WRITER_B, localPackets: () => null, progress: () => [],
      missingPackets: (_scope, after, through) => Math.max(after, saved) < through ? { first: Math.max(after, saved) + 1, last: through } : null,
      ingestLivePackets: async () => { throw new Error("the receiver here saves nothing"); },
    }),
    isThreadEligible: () => true, pull: () => {}, preview: () => {},
    peerUrls: () => ["http://127.0.0.1:1"],
  });
  wires.push(wire);
  wire.recheck();
  const receiver = receivers[0]!;
  receiver.onHello?.({
    v: 1, kind: "hello", streamId: "stream", cursor: "stream:2", resumed: true, source: "pc-a", writerId: WRITER_A, workspaceId: "ws-1", now: 0,
    progress: [{ ...SCOPE, seen: { [WRITER_A]: 2 } }],
  });
  const save = (seq: number) => {
    const message: Message = { id: "line-" + seq, role: "bot", kind: "text", text: "Line " + seq, at: seq, parentId: null };
    saved = seq;
    store.emitPage([{ type: "message", threadId: SCOPE.threadId, message, imported: true }]);
    receiver.onPackets!(
      { v: 1, kind: "packets", ...SCOPE, source: "pc-a", writerId: WRITER_A, firstSeq: seq, lastSeq: seq, packets: [{ seq, hash: "0".repeat(64), bytes: "" }] },
      { applied: 1, rowsTouched: 1, sqlRowsTouched: 1, conflicts: 0, quarantined: 0, rejected: 0, staged: 0, duplicates: 0, deferred: false }, false,
    );
  };
  return { shown, save, fail: (error: Error) => receiver.onError?.(error) };
}

it("shows the saved lines of a catch-up when the disk fills up before the rest", () => {
  const { shown, save, fail } = catchingUp();
  save(1);
  disk.full = true;
  fail(Object.assign(new Error("database or disk is full"), { errcode: 13 }));
  expect(shown).toHaveLength(1);
  disk.full = false;
  save(2);
  expect(shown.slice(1)).toEqual(["line-2"]);
});

it("keeps a catch-up in one step through an error that is no full disk", () => {
  const { shown, save, fail } = catchingUp();
  save(1);
  fail(new Error("bad frame"));
  expect(shown).toEqual([]);
  save(2);
  expect(shown).toEqual(["page"]);
});
