// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { createStage, type Stage } from "./stage";

const { drawn } = vi.hoisted(() => ({ drawn: [] as string[] }));
vi.mock("./flat", () => ({ createFlat: () => ({ begin() {}, rim() {}, load: async () => {}, room: (name: string) => drawn.push(name) }) }));
vi.mock("./skin", () => ({ skinOf: () => ({ day: false }) }));

let stage: Stage;
let frames: FrameRequestCallback[] = [];
let now = 0;

/** One picture, 1/60 s later: the rooms on it. */
async function picture() {
  now += 1000 / 60;
  drawn.length = 0;
  for (const run of frames.splice(0)) run(now);
  await Promise.resolve();
  return [...drawn];
}
async function pass(ms: number) {
  for (const end = now + ms; now < end;) await picture();
}

beforeEach(() => {
  frames = [];
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => (frames = []));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1100);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(760);
  stage = createStage({ layer: document.createElement("div"), chat: document.createElement("main"), handheld: [], marks: [], words: {} as never, onRoom() {} });
});

afterEach(() => {
  stage.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("lets go whoever waits for the way in when the chat is left on it", async () => {
  stage.stand(4);
  await pass(100);
  let over = false;
  const way = stage.leave(4).then(() => { over = true; });
  await pass(50);
  expect(over).toBe(false);
  stage.stop();
  await way;
  expect(over).toBe(true);
});

it.each([200, 600, 860])("goes in through the pressed line's own picture, pressed %i ms after it was shown", async (ms) => {
  stage.stand(4);
  await pass(100);
  stage.show(0);
  await pass(ms);
  let inside = false;
  const seen: string[][] = [];
  void stage.leave(0).then(() => { inside = true; });
  while (!inside && seen.length < 60) seen.push(await picture());
  expect(inside).toBe(true);
  expect(seen.at(-1)).toEqual(["dark-make"]);
  const first = seen.findIndex((rooms) => rooms.includes("dark-make"));
  expect(seen.slice(first).filter((rooms) => !rooms.includes("dark-make"))).toEqual([]);
});
