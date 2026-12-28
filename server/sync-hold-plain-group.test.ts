import { expect, it } from "vitest";

import { boot } from "./testing/sync-hold.ts";

// A sync folder another app brings (OneDrive, Dropbox, Drive for desktop): no Google sign-in in Wink.
// The other PC's newest part is here, the part before it lands a moment later.
it("a group line in a plain sync folder waits for the other PC's lines that are on the way", async () => {
  const h = await boot();
  const { syncHold } = await import("./sync-hold.ts");
  h.deliverHead();
  // what syncSettled in server/index.ts does before a group line is saved: one pull, then settle
  await h.sync.pull("thread");
  const chatWhenTheLineGoes = syncHold.settle("thread").then(() => h.store.activePath("thread").map((row) => row.text));
  await new Promise((done) => setImmediate(done));
  h.deliverSegment();
  await h.sync.pull("thread");
  expect(await chatWhenTheLineGoes).toEqual(["local", "peer first", "peer tip"]);
});
