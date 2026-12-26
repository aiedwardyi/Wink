import { afterEach, describe, expect, it, vi } from "vitest";

import type { LocalPacketRange } from "./live-sync/feed.ts";
import { closeLivePcs, ends, livePair, rowNamed, rowTexts, saves, through, types, typing } from "./testing/two-live-pcs.ts";

afterEach(closeLivePcs);

describe("an answer from A that is saved on B stops showing as being typed there", () => {
  it("when B is idle", { timeout: 60_000 }, async () => {
    const { a, b } = await livePair();
    await types(a, "Finished on A");
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^Finished on/)]));
    await saves(a, "Finished on A");
    await ends(a);
    await vi.waitFor(async () => expect(rowTexts(await b.snapshot())).toEqual(["Asked on A", "Finished on A"]));
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([]));
  });

  it("when B's own turn starts in the moment the answer lands", { timeout: 60_000 }, async () => {
    const { a, b } = await livePair();
    await types(a, "Finished on A");
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^Finished on/)]));
    await b.call("busyWhen", { text: "Finished on A" });
    await saves(a, "Finished on A");
    await ends(a);
    await vi.waitFor(async () => expect(rowTexts(await b.snapshot())).toEqual(["Asked on A", "Finished on A"]));
    // B's turn ends and everything it held back has landed.
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const settled = await b.snapshot();
    expect(settled.pendingCount).toBe(0);
    expect(rowTexts(settled)).toEqual(["Asked on A", "Finished on A"]);
    expect(typing(settled)).toEqual([]);
  });

  it("when A's turn ends by marking an earlier line B already showed", { timeout: 60_000 }, async () => {
    const { a, b } = await livePair();
    await types(a, "First line", "text-1");
    await saves(a, "First line", "text-1");
    await vi.waitFor(async () => expect(rowTexts(await b.snapshot())).toEqual(["Asked on A", "First line"]));
    // B's own turn runs while A finishes.
    await b.call("setRunning", { running: true });
    await types(a, "Final answer", "text-2");
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^Final/)]));
    await saves(a, "Final answer", "text-2");
    const first = await rowNamed(a, "First line");
    await a.call("patch", { id: first.id, text: "First line, restated" });
    await ends(a);
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThanOrEqual(3));
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const settled = await b.snapshot();
    expect(settled.pendingCount).toBe(0);
    expect(rowTexts(settled)).toEqual(["Asked on A", "First line, restated", "Final answer"]);
    expect(typing(settled)).toEqual([]);
  });
});

describe("a chat that is deleted takes A's typing on B with it", () => {
  it("when the finished answer waited for B's own turn", { timeout: 60_000 }, async () => {
    const { a, b } = await livePair();
    await b.call("setRunning", { running: true });
    await types(a, "Finished on A");
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^Finished on/)]));
    await saves(a, "Finished on A");
    await ends(a);
    await through(a, b);
    const { pendingCount } = await b.snapshot();
    await a.call("deleteTask");
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(pendingCount));
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const settled = await b.snapshot();
    expect(settled.pendingCount).toBe(0);
    expect(rowTexts(settled)).toEqual([]);
    expect(typing(settled)).toEqual([]);
  });

  it("when B deletes it while A types", { timeout: 60_000 }, async () => {
    const { a, b } = await livePair();
    await types(a, "Still being typed ");
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^Still being/)]));
    await b.call("deleteTask");
    expect(typing(await b.snapshot())).toEqual([]);
  });
});

describe("a change of an earlier line from A leaves the answer A is still typing alone on B", () => {
  /** A's first line shows on B, and A types the next one. */
  async function secondLineTyping(busy: boolean) {
    const pair = await livePair();
    const { a, b } = pair;
    await types(a, "First line", "text-1");
    await saves(a, "First line", "text-1");
    await vi.waitFor(async () => expect(rowTexts(await b.snapshot())).toEqual(["Asked on A", "First line"]));
    const first = await rowNamed(a, "First line");
    if (busy) await b.call("setRunning", { running: true });
    await types(a, "Still being typed ", "text-2");
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^Still being/)]));
    await a.call("patch", { id: first.id, text: "First line, restated" });
    return pair;
  }

  it("so it does not stay on screen when the line drops while B is busy", { timeout: 60_000 }, async () => {
    const { b, cut, connected } = await secondLineTyping(true);
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(0));
    await cut();
    await connected();
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const settled = await b.snapshot();
    expect(settled.pendingCount).toBe(0);
    expect(rowTexts(settled)).toEqual(["Asked on A", "First line, restated"]);
    expect(typing(settled)).toEqual([]);
  });

  it("so it stops with B's turn when nothing of it is saved", { timeout: 60_000 }, async () => {
    const { a, b } = await secondLineTyping(true);
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(0));
    await ends(a);
    await through(a, b);
    expect(typing(await b.snapshot())).toEqual(["Still being typed "]);
    await b.call("setRunning", { running: false });
    await b.call("settle");
    expect(typing(await b.snapshot())).toEqual([]);
  });

  it("so it stays on screen when the change lands", { timeout: 60_000 }, async () => {
    const { a, b } = await secondLineTyping(false);
    await vi.waitFor(async () => expect(rowTexts(await b.snapshot())).toEqual(["Asked on A", "First line, restated"]));
    await b.call("settle");
    expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^Still being/)]);
    await saves(a, "Still being typed ", "text-2");
    await ends(a);
    await vi.waitFor(async () => expect(rowTexts(await b.snapshot())).toEqual(["Asked on A", "First line, restated", "Still being typed "]));
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([]));
  });
});

describe("a row from A so long that it comes in pieces, while B is busy and the line drops", () => {
  it("leaves no half-typed answer on B when it is the person's next question", { timeout: 60_000 }, async () => {
    const { a, b, cut, connected } = await livePair();
    await b.call("setRunning", { running: true });
    await types(a, "Never saved ");
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^Never/)]));
    const question = "A long line of the question.\n".repeat(10_000);
    await a.call("append", { role: "user", text: question });
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThanOrEqual(4), { timeout: 6_000 });
    await cut();
    await connected();
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const settled = await b.snapshot();
    expect(settled.pendingCount).toBe(0);
    expect(rowTexts(settled)).toEqual(["Asked on A", question]);
    expect(typing(settled)).toEqual([]);
  });

  it("stays readable on B when it is the finished answer, until its row is there", { timeout: 60_000 }, async () => {
    const { a, b, cut, connected } = await livePair();
    await b.call("setRunning", { running: true });
    const answer = "A long line of the answer.\n".repeat(10_000);
    await types(a, "A long line of the answer.\n");
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^A long line/)]));
    await saves(a, answer);
    await ends(a);
    await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThanOrEqual(4), { timeout: 6_000 });
    await cut();
    await connected();
    expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^A long line/)]);
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const settled = await b.snapshot();
    expect(rowTexts(settled)).toEqual(["Asked on A", answer]);
    expect(typing(settled)).toEqual([]);
  });
});

describe.each([
  ["so long that it comes in pieces", "A long line of the answer.\n".repeat(10_000)],
  ["in one piece", "A long line of the answer.\n"],
])("a finished answer from A %s, which the folder brought to B before the line did", (_size, answer) => {
  /** Everything A saved is in B's store, and the line brings the same once more. */
  async function broughtTwice(busy: boolean, ok = true) {
    const pair = await livePair();
    const { a, b } = pair;
    if (busy) await b.call("setRunning", { running: true });
    await types(a, "A long line of the answer.\n");
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([expect.stringMatching(/^A long line/)]));
    await b.call("hold");
    await saves(a, answer);
    await ends(a, ok);
    const { writerId, packets } = await a.call<LocalPacketRange>("localPackets");
    for (const packet of packets) await b.call("ingest", { writerId, packets: [packet] });
    expect(typing(await b.snapshot())).toHaveLength(busy ? 1 : 0);
    await b.call("release");
    return pair;
  }

  it("stays readable while B is busy, until its row is there", { timeout: 60_000 }, async () => {
    const { a, b } = await broughtTwice(true);
    // A's next change comes on the same line, after everything that was sent twice.
    await a.call("patch", { id: (await rowNamed(a, answer)).id, text: "Revised" });
    const { packetCount } = await a.snapshot();
    await vi.waitFor(async () => expect((await b.snapshot()).packetCount).toBe(packetCount));
    const waiting = await b.snapshot();
    expect(rowTexts(waiting)).toEqual(["Asked on A"]);
    expect(typing(waiting)).toEqual([expect.stringMatching(/^A long line/)]);
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const settled = await b.snapshot();
    expect(settled.pendingCount).toBe(0);
    expect(rowTexts(settled)).toEqual(["Asked on A", "Revised"]);
    expect(typing(settled)).toEqual([]);
  });

  it.each(["ends", "is stopped", "ends and A's app closes and opens again"])("stays readable while B is busy when A's turn %s and nothing comes after it", { timeout: 60_000 }, async (end) => {
    const { a, b, reopened } = await broughtTwice(true, end !== "is stopped");
    await through(end.includes("opens again") ? await reopened() : a, b);
    const waiting = await b.snapshot();
    expect(rowTexts(waiting)).toEqual(["Asked on A"]);
    expect(typing(waiting)).toEqual([expect.stringMatching(/^A long line/)]);
    await b.call("setRunning", { running: false });
    await b.call("settle");
    const settled = await b.snapshot();
    expect(rowTexts(settled)).toEqual(["Asked on A", answer]);
    expect(typing(settled)).toEqual([]);
  });

  it("is not shown as being typed again when its row is there already", { timeout: 60_000 }, async () => {
    const { b } = await broughtTwice(false);
    await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual([]));
    expect(rowTexts(await b.snapshot())).toEqual(["Asked on A", answer]);
  });
});

it("an answer from A that is stopped before it is saved stays on B's screen with an earlier one that waits there, until B's turn is over", { timeout: 60_000 }, async () => {
  const { a, b } = await livePair();
  await b.call("setRunning", { running: true });
  await types(a, "First line\n", "text-1");
  await saves(a, "First line\n", "text-1");
  await vi.waitFor(async () => expect((await b.snapshot()).pendingCount).toBeGreaterThan(0));
  await types(a, "Never saved\n", "text-2");
  await vi.waitFor(async () => expect(typing(await b.snapshot())).toEqual(["First line\n", "Never saved\n"]));
  await ends(a, false);
  await through(a, b);
  expect(typing(await b.snapshot())).toEqual(["First line\n", "Never saved\n"]);
  await b.call("setRunning", { running: false });
  await b.call("settle");
  const settled = await b.snapshot();
  expect(rowTexts(settled)).toEqual(["Asked on A", "First line\n"]);
  expect(typing(settled)).toEqual([]);
});
