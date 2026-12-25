import { afterEach, expect, it, vi } from "vitest";

import { closeLivePcs, ends, livePair, rowTexts, saves, through, types } from "./testing/two-live-pcs.ts";

afterEach(closeLivePcs);

it("a question from A comes with its answer to B while B is busy, and only as saved rows after that", { timeout: 60_000 }, async () => {
  const { a, b } = await livePair();
  const lines = async () => (await b.snapshot()).replay.flatMap((frame) => "delta" in frame ? [[frame.delta.asked?.text, frame.delta.text]] : []);
  await b.call("setRunning", { running: true });
  await a.call("append", { role: "user", text: "Which platform?" });
  await types(a, "Platform nine");
  await vi.waitFor(async () => expect(await lines()).toEqual([["Which platform?", "Platform nine"]]));
  await saves(a, "Platform nine");
  await ends(a);
  await through(a, b);
  expect(await lines()).toEqual([["Which platform?", "Platform nine"]]);
  await b.call("setRunning", { running: false });
  await b.call("settle");
  expect(rowTexts(await b.snapshot())).toEqual(["Asked on A", "Which platform?", "Platform nine"]);
  expect(await lines()).toEqual([]);
  await a.call("append", { role: "user", text: "And when?" });
  await types(a, "At noon", "text-2");
  await vi.waitFor(async () => expect(await lines()).toEqual([[undefined, "At noon"]]));
});
