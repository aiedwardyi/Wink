// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchOnePress } from "./one-press";

const did = vi.fn();
let stop: () => void;

beforeEach(() => {
  document.body.innerHTML = '<div data-one-press><button id="install"><i>Install</i></button><p id="words">Words</p><input id="name"></div><button id="tab">Tab</button>';
  for (const id of ["install", "words", "name", "tab"]) for (const type of ["mousedown", "click", "dblclick"]) {
    document.getElementById(id)!.addEventListener(type, () => did(`${id} ${type}`));
  }
  stop = watchOnePress();
});
afterEach(() => { stop(); did.mockClear(); });

function press(selector: string, detail: number) {
  const events = ["mousedown", "click", ...(detail === 2 ? ["dblclick"] : [])].map((type) => new MouseEvent(type, { bubbles: true, cancelable: true, detail }));
  for (const event of events) document.querySelector(selector)!.dispatchEvent(event);
  return events;
}
const calls = () => did.mock.calls.flat();

it("ends a double click at its first press, also on what stands there by then", () => {
  press("#install i", 1);
  expect(calls()).toEqual(["install mousedown", "install click"]);
  for (const [on, detail] of [["#install", 2], ["#tab", 2], ["#name", 3]] as const) {
    expect(press(on, detail).every((event) => event.defaultPrevented)).toBe(true);
  }
  expect(calls()).toHaveLength(2);
});

function tap(selector: string, at: number, { x = 50, detail = 1, held = 0 } = {}) {
  const on = document.querySelector(selector)!;
  for (const type of ["pointerdown", "pointerup"]) {
    const event = new PointerEvent(type, { bubbles: true, pointerType: "touch", clientX: x, clientY: 50 });
    Object.defineProperty(event, "timeStamp", { value: type === "pointerup" ? at + held : at });
    on.dispatchEvent(event);
  }
  press(selector, detail);
}
const clicks = () => calls().filter((call) => call.endsWith(" click"));

it.each([[80, 1], [200, 2], [400, 1]])("takes two taps %i ms apart as one, whatever the browser counts (%i)", (gap, detail) => {
  tap("#install", 1000);
  tap("#tab", 1000 + gap, { x: 58, detail });
  expect(clicks()).toEqual(["install click"]);
});

it.each([["a second later", 2000, 50], ["just after the double tap's time", 1401, 50], ["beside it at once", 1100, 80]])("lets a tap %s through, also when the browser counts two", (_when, at, x) => {
  tap("#install", 1000);
  tap("#tab", at, { x, detail: 2 });
  expect(clicks()).toEqual(["install click", "tab click"]);
});

it.each([[200, 1], [250, 2], [270, 1], [270, 2]])("lets a tap %i ms after a brief one through from 270 ms on, however long the finger stays (%i)", (gap, detail) => {
  document.querySelector("[data-one-press]")!.setAttribute("data-one-press", "brief");
  tap("#install", 1000, { held: 120 });
  tap("#tab", 1000 + gap, { detail });
  expect(clicks()).toEqual(gap < 270 ? ["install click"] : ["install click", "tab click"]);
});

it("forgets a tap that became a scroll", () => {
  tap("#install", 1000);
  document.body.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerType: "touch" }));
  tap("#tab", 1100);
  expect(clicks()).toEqual(["install click", "tab click"]);
});

it("lets a new press through at once", () => {
  press("#install", 1);
  press("#tab", 1);
  press("#install", 1);
  expect(calls().filter((call) => call.endsWith("click"))).toEqual(["install click", "tab click", "install click"]);
});

it("keeps double clicks that start elsewhere, on words or in a field", () => {
  for (const id of ["tab", "words", "name"]) {
    did.mockClear();
    press(`#${id}`, 1);
    press(`#${id}`, 2);
    expect(calls()).toEqual(["mousedown", "click", "mousedown", "click", "dblclick"].map((type) => `${id} ${type}`));
  }
});

it("counts neither the keyboard nor a click by code", () => {
  press("#install", 1);
  press("#tab", 0);
  press("#tab", 0);
  expect(calls().filter((call) => call === "tab click")).toHaveLength(2);
  did.mockClear();
  press("#install", 2);
  expect(calls()).toEqual([]);
});
