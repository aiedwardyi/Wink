import { afterEach, expect, it, vi } from "vitest";

import { closeLivePcs, ends, livePair, rowNamed, rowTexts, saves, through, types } from "./testing/two-live-pcs.ts";

afterEach(closeLivePcs);

it.each([8, 300, 1_200])("shows one page and sends after the last of %i missed lines", { timeout: 60_000 }, async count => {
  const { a, b, connected } = await livePair();
  for (const pc of [a, b]) await pc.call("cut", { running: true });
  await vi.waitFor(async () => expect((await b.snapshot()).wirePeers[0]?.state).not.toBe("connected"));
  await a.call("appendMany", { text: "Missed", count });
  await b.call("hold");
  for (const pc of [a, b]) await pc.call("cut", { running: false });
  await connected();
  await vi.waitFor(async () => expect(await b.call("behind")).toBe(true), { timeout: 5_000 });
  const ready = b.call("beforeSend");
  expect(await b.call("count")).toBe(1);
  await b.call("release");
  await vi.waitFor(async () => expect(await b.call("count")).toBe(count + 1), { timeout: 10_000 });
  expect.soft(await ready).toBe(count + 1);
  expect(await b.call("pages")).toEqual([count + 1]);
});

it("sends at once when the PC that has the missing lines cannot be asked for them", { timeout: 60_000 }, async () => {
  const { a, b, copyFolder } = await livePair();
  for (const pc of [a, b]) await pc.call("cut", { running: true });
  await vi.waitFor(async () => expect((await b.snapshot()).wirePeers[0]?.state).not.toBe("connected"));
  await a.call("setAutoBroadcast", { autoBroadcastCommits: false });
  await a.call("appendMany", { count: 80, text: "Night" });
  await a.call("setAutoBroadcast", { autoBroadcastCommits: true });
  await a.call("cut", { running: false });
  await vi.waitFor(async () => expect(await b.call("behind")).toBe(true), { timeout: 5_000 });
  expect(await b.call("beforeSend")).toBe(1);
  expect(await b.call("behind")).toBe(true);
  await a.call("flush");
  copyFolder();
  await b.call("pull");
  expect(await b.call("count")).toBe(81);
  expect.soft(await b.call("pages")).toEqual([81]);
  expect.soft(await b.call("behind")).toBe(false);
  await b.call("cut", { running: false });
  expect(await b.call("beforeSend")).toBe(81);
  expect(await b.call("pages")).toEqual([81]);
});

it("shows even a short page that landed during a turn with no typing preview", { timeout: 60_000 }, async () => {
  const { a, b } = await livePair();
  await b.call("setRunning", { running: true });
  await a.call("append", { role: "user", text: "Next" });
  await a.call("append", { role: "bot", text: "Done" });
  await through(a, b);
  expect(rowTexts(await b.snapshot())).toEqual(["Asked on A"]);
  await b.call("setRunning", { running: false });
  expect(await b.call("settleCue")).toBe(true);
  expect(await b.call("piles")).toEqual(["thread-shared"]);
  expect(await b.call("behind")).toBe(false);
  expect(rowTexts(await b.snapshot())).toEqual(["Asked on A", "Next", "Done"]);
  expect(await b.call("pages")).toEqual([3]);
});

it("waits for the question on C when only A's answer has arrived", { timeout: 60_000 }, async () => {
  const { a, b, third } = await livePair();
  const c = await third();
  await b.call("hold", { writerId: (await c.snapshot()).writerId });
  await a.call("cut", { running: true });
  await vi.waitFor(async () => expect((await b.snapshot()).wirePeers.find(peer => peer.deviceId === "pc-a")?.state).not.toBe("connected"));
  await c.call("append", { text: "Question on C" });
  await vi.waitFor(async () => expect(await a.call("count")).toBe(2));
  await a.call("appendMany", { count: 6, text: "Answer" });
  await a.call("cut", { running: false });
  await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBe(12), { timeout: 5_000 });
  await b.call("pull");
  const ready = b.call("beforeSend");
  expect.soft(await b.call("behind")).toBe(true);
  await b.call("release");
  await vi.waitFor(async () => expect(await b.call("count")).toBe(8));
  expect(await ready).toBe(8);
  expect(await b.call("pages")).toEqual([8]);
});

it("includes a second PC that reports more lines while a send waits", { timeout: 60_000 }, async () => {
  const { a, b, third } = await livePair();
  const c = await third();
  for (const pc of [a, b, c]) await pc.call("cut", { running: true });
  await vi.waitFor(async () => expect((await b.snapshot()).wirePeers.every(peer => peer.state !== "connected")).toBe(true));
  await b.call("hold");
  for (const pc of [a, c]) {
    await pc.call("setAutoBroadcast", { autoBroadcastCommits: false });
    await pc.call("appendMany", { count: 6, text: (await pc.snapshot()).deviceId });
    await pc.call("setAutoBroadcast", { autoBroadcastCommits: true });
  }
  for (const pc of [a, b]) await pc.call("cut", { running: false });
  await vi.waitFor(async () => expect((await a.snapshot()).wirePeers.find(peer => peer.deviceId === "pc-b")?.state).toBe("connected"), { timeout: 10_000 });
  await vi.waitFor(async () => expect(await b.call("behind")).toBe(true), { timeout: 10_000 });
  const ready = b.call("beforeSend");
  await c.call("cut", { running: false });
  await vi.waitFor(async () => expect(await b.call("piles")).toHaveLength(2), { timeout: 10_000 });
  expect(await b.call("count")).toBe(1);
  await b.call("release");
  await vi.waitFor(async () => expect(await b.call("count")).toBe(13));
  expect(await ready).toBe(13);
});

it("keeps an edit off the running path without hiding the answer that follows it", { timeout: 60_000 }, async () => {
  const { a, b } = await livePair();
  const first = await rowNamed(a, "Asked on A");
  await b.call("setRunning", { running: true });
  await a.call("patch", { id: first.id, text: "Edited" });
  await types(a, "Answer");
  await saves(a, "Answer");
  await ends(a);
  await through(a, b);
  const answer = await rowNamed(a, "Answer");
  const busy = await b.snapshot();
  expect(rowTexts(busy)).toEqual(["Asked on A"]);
  expect(busy.replay).toContainEqual(expect.objectContaining({ delta: expect.objectContaining({ row: answer.id, ended: true }) }));
  expect(await rowNamed(b, "Answer")).toMatchObject({ id: answer.id });
  await b.call("setRunning", { running: false });
  await b.call("settle");
  expect(rowTexts(await b.snapshot())).toEqual(["Edited", "Answer"]);
});
