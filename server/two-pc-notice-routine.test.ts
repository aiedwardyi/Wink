import { afterEach, describe, expect, it } from "vitest";

import type { Message } from "./store.ts";
import { arrives, closeTwoPcs, deliver, HIGH, isNotice, LOW, texts, twoPc, visible } from "./testing/two-pcs.ts";
import type { TestArgs } from "./testing/thread-sync-v2-pc.ts";

const MIDDLE = "5b000000-0000-4000-8000-000000000000";

afterEach(closeTwoPcs);

/** Both PCs show the same chat, and B's ends with the notice an earlier version put there, that it also changed on another PC. */
async function chatEndingWithNotice(writerA: string, writerB: string) {
  const a = twoPc("pc-a", writerA);
  const b = twoPc("pc-b", writerB);
  await a.call("append", { text: "base", at: 1_000 });
  await deliver(a, b);
  // The person types on both PCs while neither hears the other.
  await b.call("append", { text: "typed on B", at: 2_000 });
  await a.call("append", { text: "typed on A", at: 3_000 });
  await a.call("append", { text: "answer on A", role: "bot", at: 4_000 });
  await deliver(a, b);
  await deliver(b, a);
  await deliver(a, b);
  await b.call("migrationNotice", { at: 4_100 });
  return { a, b };
}

describe.each([["A before B", LOW, HIGH], ["B before A", HIGH, LOW]])("a routine posts on a PC that slept under the notice (writer order: %s)", (_order, writerA, writerB) => {
  it("keeps what the person wrote on the other PC in the chat", { timeout: 60_000 }, async () => {
    const { a, b } = await chatEndingWithNotice(writerA, writerB);
    const before = await b.snapshot();
    expect(isNotice(visible(before).at(-1)!)).toBe(true);
    expect(texts(before)).toEqual(["base", "typed on B", "typed on A", "answer on A"]);

    // B sleeps; the person keeps chatting on A.
    await a.call("append", { text: "later on A", at: 5_000 });
    await a.call("append", { text: "later answer on A", role: "bot", at: 6_000 });
    await a.call("flush");
    // B wakes and a routine posts before B has read the folder.
    const posted = await b.call<Message>("append", { text: "routine on B", role: "bot", at: 7_000 });
    expect(posted.parentId).toBe(before.leaf);
    await deliver(a, b);

    const all = ["base", "typed on B", "typed on A", "answer on A", "later on A", "later answer on A", "routine on B"];
    const woken = texts(await b.snapshot());
    await deliver(b, a);
    const onA = texts(await a.snapshot());
    await deliver(a, b);
    expect({ woken, onA, afterA: texts(await b.snapshot()) }).toEqual({ woken: all, onA: all, afterA: all });
  });

  it.each<[string, TestArgs[]]>([
    ["a wake", [{ role: "user", patch: { origin: "wake" } }, { role: "bot" }]],
    ["a webhook", [{ role: "user", patch: { origin: "webhook" } }, { role: "bot" }]],
    ["a routine card", [{ role: "bot", patch: { kind: "routine.run", routineRun: { runId: "run", routineId: "routine", routineName: "Check", status: "running", runOn: "maus", scheduledFor: 7_000 } } }]],
  ])("does so when %s posts there", { timeout: 60_000 }, async (_name, posts) => {
    const { a, b } = await chatEndingWithNotice(writerA, writerB);
    await a.call("append", { text: "later on A", at: 5_000 });
    await a.call("append", { text: "later answer on A", role: "bot", at: 6_000 });
    await a.call("flush");
    const posted = posts.map((_post, i) => `posted ${i}`);
    for (const [i, post] of posts.entries()) await b.call("append", { text: posted[i], at: 7_000 + i, ...post });
    await deliver(a, b);
    await deliver(b, a);
    await deliver(a, b);
    const all = ["base", "typed on B", "typed on A", "answer on A", "later on A", "later answer on A", ...posted];
    expect({ a: texts(await a.snapshot()), b: texts(await b.snapshot()) }).toEqual({ a: all, b: all });
  });

  it("does so when a third PC slept too and posts as well", { timeout: 90_000 }, async () => {
    const { a, b } = await chatEndingWithNotice(writerA, writerB);
    const c = twoPc("pc-c", MIDDLE);
    const everyone = async () => {
      for (const from of [a, b, c]) await from.call("flush");
      for (const to of [a, b, c]) {
        for (const from of [a, b, c]) if (from !== to) arrives(from, to);
        await to.call("pull");
      }
    };
    await everyone();
    await everyone();
    const start = texts(await c.snapshot());
    expect(start).toEqual(["base", "typed on B", "typed on A", "answer on A"]);

    await a.call("append", { text: "later on A", at: 5_000 });
    await a.call("append", { text: "later answer on A", role: "bot", at: 6_000 });
    await a.call("flush");
    await b.call("append", { text: "routine on B", role: "bot", at: 7_000 });
    await c.call("append", { text: "routine on C", role: "bot", at: 8_000 });
    for (let round = 0; round < 3; round += 1) await everyone();

    const shown = [];
    for (const pc of [a, b, c]) shown.push(texts(await pc.snapshot()));
    for (const line of shown) expect([...line].sort()).toEqual([...start, "later on A", "later answer on A", "routine on B", "routine on C"].sort());
    expect(shown[1]).toEqual(shown[0]);
    expect(shown[2]).toEqual(shown[0]);
  });

  it("does so when B's chat does not end with the notice", { timeout: 60_000 }, async () => {
    const a = twoPc("pc-a", writerA);
    const b = twoPc("pc-b", writerB);
    await a.call("append", { text: "base", at: 1_000 });
    await deliver(a, b);
    await a.call("append", { text: "later on A", at: 5_000 });
    await a.call("append", { text: "later answer on A", role: "bot", at: 6_000 });
    await b.call("append", { text: "routine on B", role: "bot", at: 7_000 });
    await deliver(a, b);
    expect(texts(await b.snapshot())).toEqual(["base", "later on A", "later answer on A", "routine on B"]);
  });
});
