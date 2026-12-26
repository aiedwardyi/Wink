import { expect } from "vitest";

import { copy, edits, HIGH, LOW, meet, MIDDLE, says, texts, twoPc, types, type TwoPc } from "./two-pcs.ts";

const T = Date.parse("2026-12-24T10:00:00Z");

/** Every way to mix the steps of two PCs, each in its own order. */
const mixesOf = (home: number, laptop: number): string[] => home && laptop
  ? [...mixesOf(home - 1, laptop).map((rest) => "H" + rest), ...mixesOf(home, laptop - 1).map((rest) => "L" + rest)] : ["H".repeat(home) + "L".repeat(laptop)];
export const MIXES = mixesOf(2, 2);

/** One order of a correction on the laptop and a question on the home PC: `sent` has a bit for each step that reaches the other PC at once. */
export async function life(steps: string, sent: number, arrival: number[]): Promise<void> {
  const pcs = [twoPc("home", LOW), twoPc("laptop", HIGH), twoPc("third", MIDDLE)].slice(0, arrival.length);
  const [home, laptop] = pcs as [TwoPc, TwoPc];
  await Promise.all(pcs.map((pc) => pc.call("still").then(() => pc.call("poll"))));
  await types(home, "Start", T);
  await meet(...pcs);
  const old = await types(laptop, "Old ticket", T + 10);
  await says(laptop, "Old answer", T + 20);
  await meet(...pcs);
  const todo = {
    H: [() => types(home, "Keep ticket", Date.now()), () => says(home, "Kept", Date.now())],
    L: [() => edits(laptop, old, "New ticket"), () => says(laptop, "New answer", Date.now())],
  };
  // the laptop left it for the edit after it had seen all of it
  let dropped = false;
  for (const [at, who] of [...steps].entries()) {
    const [pc, other] = who === "H" ? [home, laptop] : [laptop, home];
    const step = todo[who as "H" | "L"].shift()!;
    if (who === "L" && todo.L.length) dropped = texts(await laptop.snapshot()).includes("Kept");
    if (todo[who as "H" | "L"].length) await pc.call("live", { value: true });
    await step();
    if (!todo[who as "H" | "L"].length) {
      await pc.call("live", { value: false });
      await pc.call("settle");
    }
    if (sent & (1 << at)) await copy(pc, other);
  }
  for (const from of arrival) for (const to of [...arrival].reverse()) if (from !== to) await copy(pcs[from]!, pcs[to]!);
  await meet(...pcs);
  for (const pc of pcs) {
    const rows = texts(await pc.snapshot());
    const place = ["Old ticket", "Old answer", "New ticket", "New answer", "Keep ticket", "Kept"].map((text) => rows.indexOf(text));
    const story = [steps, sent, arrival.join(""), rows.join(", ")].join(" | ");
    expect(place.slice(0, 2), story).toEqual([-1, -1]);
    expect([place[2]! > 0, place[3]! - place[2]!], story).toEqual([true, 1]);
    if (!dropped) expect([place[4]! > 0, place[5]! - place[4]!], story).toEqual([true, 1]);
    expect(rows, story).toEqual(texts(await home.snapshot()));
  }
  await Promise.all(pcs.map((pc) => pc.close()));
}
