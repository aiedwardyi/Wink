// @vitest-environment happy-dom
import { expect, it, vi } from "vitest";

import { holdUnderStrip, rememberReadingPlace } from "./hold-under-strip";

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

it("keeps the original row through five turns even when it starts below the sideways pane", () => {
  const el = document.createElement("div");
  const row = el.appendChild(document.createElement("div"));
  row.dataset.mid = "next";
  let wide = false;
  el.getBoundingClientRect = () => new DOMRect(0, 0, wide ? 844 : 390, wide ? 208 : 600);
  row.getBoundingClientRect = () => new DOMRect(0, (wide ? 800 : 1100) - el.scrollTop, 300, 140);
  el.scrollTop = 700;
  holdUnderStrip(el, true);
  for (let i = 0; i < 5; i++) {
    wide = true;
    holdUnderStrip(el, true);
    rememberReadingPlace(el);
    el.dispatchEvent(new Event("scrollend"));
    holdUnderStrip(el, true);
    wide = false;
    holdUnderStrip(el, true);
    expect(row.getBoundingClientRect().top).toBe(400);
  }
  wide = true;
  holdUnderStrip(el, true);
  el.scrollTop = 730;
  rememberReadingPlace(el);
  el.dispatchEvent(new Event("scrollend"));
  wide = false;
  holdUnderStrip(el, true);
  expect(row.getBoundingClientRect().top).toBe(70);
});

it("reads the rows once when the scroll comes to rest", () => {
  const { el } = pane();
  Object.defineProperty(el, "onscrollend", { value: null });
  const rows = vi.spyOn(el, "querySelectorAll");
  for (let i = 0; i < 20; i++) {
    el.scrollTop -= 8;
    rememberReadingPlace(el);
  }
  expect(rows).not.toHaveBeenCalled();
  el.dispatchEvent(new Event("scrollend"));
  expect(rows).toHaveBeenCalledTimes(1);
});

it("keeps the first whole line of a post taller than the phone on screen sideways", () => {
  const el = document.createElement("div");
  const row = el.appendChild(document.createElement("div"));
  row.dataset.mid = "long";
  row.setAttribute("data-orbit-message-content", "");
  row.textContent = "above reading";
  let wide = false;
  el.getBoundingClientRect = () => new DOMRect(0, 0, wide ? 844 : 390, wide ? 208 : 600);
  row.getBoundingClientRect = () => new DOMRect(0, -el.scrollTop, 300, 1800);
  let added = 0;
  const line = () => (wide ? 310 : 810) + added - el.scrollTop;
  const boxes = vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    return [new DOMRect(0, line() - (wide || this.startOffset ? 0 : 24), 80, 20)] as unknown as DOMRectList;
  });
  el.scrollTop = 800;
  holdUnderStrip(el, true);
  wide = true;
  holdUnderStrip(el, true);
  expect(line()).toBe(10);
  added = 120;
  el.scrollTop += added;
  holdUnderStrip(el, true);
  rememberReadingPlace(el);
  el.dispatchEvent(new Event("scrollend"));
  wide = false;
  holdUnderStrip(el, true);
  boxes.mockRestore();
  expect(line()).toBe(10);
});

it("uses the post on screen after older rows get their real heights at the same scroll position", () => {
  const el = document.createElement("div");
  const row = el.appendChild(document.createElement("div"));
  row.dataset.mid = "next";
  let top = 600;
  let wide = false;
  el.getBoundingClientRect = () => new DOMRect(0, 0, wide ? 844 : 390, wide ? 208 : 600);
  row.getBoundingClientRect = () => new DOMRect(0, (wide ? 950 : top) - el.scrollTop, 300, 140);
  holdUnderStrip(el, false);
  el.scrollTop = 500;
  rememberReadingPlace(el);
  el.dispatchEvent(new Event("scrollend"));
  top += 200;
  holdUnderStrip(el, true);
  wide = true;
  holdUnderStrip(el, true);
  expect(row.getBoundingClientRect().top).toBe(300);
});

it.each([
  ["the message box grows", 60, 640, true],
  ["the whole chat slides", 160, 800, true],
  ["the chat follows its end", 101, 700, false],
] as const)("leaves the scroll alone when %s", (_, top, bottom, reading) => {
  expect(pane().to(top, bottom, reading)).toBe(500);
});
