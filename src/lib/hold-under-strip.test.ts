// @vitest-environment happy-dom
import { expect, it } from "vitest";

import { holdUnderStrip } from "./hold-under-strip";

function pane() {
  const el = document.createElement("div");
  let edges = { top: 60, bottom: 700 };
  el.getBoundingClientRect = () => new DOMRect(0, edges.top, 400, edges.bottom - edges.top);
  el.scrollTop = 500;
  holdUnderStrip(el, true);
  return { el, to: (top: number, bottom: number, reading = true) => { edges = { top, bottom }; holdUnderStrip(el, reading); return el.scrollTop; } };
}

it("keeps the line being read where it is when a strip above the chat comes and goes", () => {
  const { to } = pane();
  expect(to(101, 700)).toBe(541);
  expect(to(0, 0)).toBe(541);
  // the message box may grow in the same frame
  expect(to(60, 676)).toBe(500);
});

it.each([
  ["the message box grows", 60, 640, true],
  ["the whole chat slides", 160, 800, true],
  ["the chat follows its end", 101, 700, false],
] as const)("leaves the scroll alone when %s", (_, top, bottom, reading) => {
  expect(pane().to(top, bottom, reading)).toBe(500);
});
