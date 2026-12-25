import { afterEach, describe, expect, it, vi } from "vitest";

import { closeLivePcs, ends, livePair, rowTexts, saves, types, typing } from "./testing/two-live-pcs.ts";

afterEach(closeLivePcs);

const answer = "Finished on A";

/** A's answer is saved while B's own turn runs, so B holds the saved row and shows the typing in its place. */
async function heldOnB() {
  const pair = await livePair();
  const { a, b } = pair;
  await b.call("setRunning", { running: true });
  await types(a, answer);
  await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^Finished on/)]));
  return pair;
}

describe("A's finished answer stays readable on B while B's own turn runs", () => {
  it("when the link holds", { timeout: 60_000 }, async () => {
    const { a, b } = await heldOnB();
    await saves(a, answer);
    await ends(a);
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(0));
    const busy = await b.snapshot();
    expect([...rowTexts(busy), ...typing(busy)]).toEqual(["Asked on A", expect.stringMatching(/^Finished on/)]);
  });

  it.each(["after the answer is saved", "while it is still being typed"])("when the link drops and comes back %s", { timeout: 60_000 }, async (when) => {
    const { a, b, cut, connected } = await heldOnB();
    const saved = when === "after the answer is saved";
    if (saved) {
      await saves(a, answer);
      await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(0));
    }
    await cut();
    await connected();
    if (!saved) await saves(a, answer);
    await ends(a);
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(0));
    const busy = await b.snapshot();
    // Nothing is lost: the answer is there once B's turn ends.
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const settled = await b.snapshot();
    expect(rowTexts(settled)).toEqual(["Asked on A", answer]);
    expect(typing(settled)).toEqual([]);
    expect([...rowTexts(busy), ...typing(busy)]).toEqual(["Asked on A", expect.stringMatching(/^Finished on/)]);
  });
});
