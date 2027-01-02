import { expect, it, vi } from "vitest";

import { googlePC } from "./testing/sync-hold.ts";

/** Each case ends with the Drive pass over: nothing is on its way any more. */
const cases = {
  "the other PC's chat file cannot be read here": async (h: any) => {
    const pending = await h.listed("rejected head");
    pending.release();
    await pending.pass;
  },
  "the other PC came back from a backup, so its chat file went back in time": async (h: any) => {
    const file = JSON.parse(h.head);
    const all = { ...file, sealedThrough: 0, firstSeq: 1, versions: h.versions };
    const pending = await h.listed(JSON.stringify(all));
    pending.release();
    await pending.pass;
    await vi.waitFor(() => expect(h.store.messagesFor("thread").map((row: any) => row.id)).toContain("peer-tip"));
    await h.sync.pull("thread");
    // one line fewer than this PC already has from it, under a newer number
    h.drive.onDownload = undefined;
    const head = [...h.drive.records.values()].find(({ file }: any) => decodeURIComponent(file.name).endsWith("/head.json"));
    h.drive.edit(head.file.id, Buffer.from(JSON.stringify({ ...all, generation: 2, lastSeq: 3, versions: h.versions.slice(0, 3), seen: { ...file.seen, peer: 3 } })));
    await h.google.kick();
  },
  "the chat still has a file under the bot's former sync id": async (h: any, upload: (path: string, bytes: string | Buffer) => void) => {
    upload("threads-v2/oldbot/thread/peer/head.json", h.head);
    await h.google.kick();
  },
  "every import of this chat fails": async (h: any) => {
    const { ThreadSyncV2 } = await import("./thread-sync-v2.ts");
    vi.spyOn(ThreadSyncV2.prototype, "pull").mockRejectedValue(new Error("database disk image is malformed"));
    h.pull.mockImplementation(() => h.sync.pull("thread").catch(() => {}));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    process.on("unhandledRejection", () => {});
    const pending = await h.listed();
    pending.release();
    await pending.pass;
  },
};

it.each(Object.keys(cases) as Array<keyof typeof cases>)("a typed line goes out once nothing is on its way: %s", async (state) => {
  const h: any = await googlePC();
  h.wire?.();
  const { drivePathHash, encodeDrivePath } = await import("./drive-mirror.ts");
  await cases[state](h, (path, bytes) => h.drive.add(encodeDrivePath(path), { ph: drivePathHash(path) }, Buffer.from(bytes), [h.drive.root().id]));
  await h.google.idle();
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  const sent = await h.send();
  const at = sent.body.queued ? "held" : "sent";
  let after = -1;
  for (let second = 0; second <= 3600 && after < 0; second += 5) {
    if (h.run.mock.calls.length + h.startTurn.mock.calls.length) after = second;
    else await vi.advanceTimersByTimeAsync(5_000);
    // the look at every chat that runs each 30 s changes nothing
    if (second === 30) await h.sync.poll().catch(() => {});
  }
  console.log(JSON.stringify({ state, at, goesOutAfterSeconds: after, arriving: h.google.arriving?.(h.folder, "thread"), catchingUp: h.google.catchingUp("thread"), status: h.google.status().state }));
  expect(after).toBeGreaterThanOrEqual(0);
});
