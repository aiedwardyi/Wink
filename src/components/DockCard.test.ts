// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { EASE_STANDARD, MOTION_LARGE_MS } from "@/lib/motion";
import { SWIPE_MOTION_MS, SWIPE_SPRING } from "@/lib/phone-swipe";

import { DockCard, useDockFold, type DockFold } from "./DockCard";
import { foldQuestion, PendingQuestionPanel } from "./PendingQuestion";

let host: HTMLDivElement;
let root: Root;

const screen = (phone: boolean, reduce = false) => vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: (phone && query.includes("max-width")) || (reduce && query.includes("reduce")), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
const render = (open: boolean, props: { id?: string } = {}) =>
  act(async () => root.render(createElement(DockCard, { open, ...props, children: open ? createElement("p", null, props.id ?? "Question") : null })));
function Folding({ start }: { start: DockFold }) {
  const [at, foldTo] = useState(start);
  useDockFold(at, foldTo);
  return createElement("p", { "data-at": at }, "Question");
}
const renderFold = (start: DockFold = "card", id?: string) => act(async () => root.render(createElement(DockCard, { open: true, id, children: createElement(Folding, { start }) })));
const foldedAt = () => host.querySelector("[data-at]")!.getAttribute("data-at");
const ask = (id: string): Message => ({ id, at: 1, role: "bot", kind: "options", card: { title: "Question", subtitle: "Ship to prod or staging?", options: ["Prod", "Staging"], askUser: true, staysOpen: true } });
const renderQuestion = (id: string) => act(async () => root.render(createElement(DockCard, { open: true, id, children: createElement(PendingQuestionPanel, { message: ask(id), askerName: "Ada", count: 1, onPick: vi.fn(), onDismiss: vi.fn() }) })));
const motionCss = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../motion.css"), "utf8");
const token = (name: string): string => {
  const value = motionCss.match(new RegExp(`--${name}: ([^;]+);`))![1]!;
  const alias = value.match(/^var\(--(.+)\)$/);
  return alias ? token(alias[1]!) : value;
};
// a CSS clock: the share of its way a motion of `ms` on `easing` has gone at t ms
const clock = (ms: number, easing: string) => {
  const [x1 = 0, y1 = 0, x2 = 1, y2 = 1] = easing.match(/[\d.]+/g)!.map(Number);
  const curve = (a: number, b: number, s: number) => 3 * a * s * (1 - s) ** 2 + 3 * b * s * s * (1 - s) + s ** 3;
  return (t: number) => {
    if (t >= ms) return 1;
    let [lo, hi] = [0, 1];
    for (let i = 0; i < 40; i++) [lo, hi] = curve(x1, x2, (lo + hi) / 2) < t / ms ? [(lo + hi) / 2, hi] : [lo, (lo + hi) / 2];
    return curve(y1, y2, (lo + hi) / 2);
  };
};
// the clock motion.css runs a fold on
const foldClock = (fold: Element) => {
  const soft = fold.hasAttribute("data-fold-soft");
  const ms = Number.parseFloat(token(soft ? "motion-large" : fold.getAttribute("data-fold") === "opening" ? "motion-moderate" : "motion-fast"));
  return clock(ms, token(soft ? "ease-soft" : "ease-standard"));
};
const dock = () => host.querySelector<HTMLElement>("[data-dock-card]");
const touch = (target: Element, type: string, y: number, at: number) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, {
    touches: { value: type === "touchend" ? [] : [{ clientX: 100, clientY: y }] },
    changedTouches: { value: [{ clientX: 100, clientY: y }] },
    timeStamp: { value: at },
  });
  target.dispatchEvent(event);
  return event;
};
// a finger pulled straight down (up when negative), lifting where it stopped unless it holds on
const pull = (target: Element, dy: number, ms = 200, hold = false) => act(async () => {
  for (const [type, y, at] of [["touchstart", 100, 0], ["touchmove", 100 + dy, ms / 2], ...hold ? [] : [["touchend", 100 + dy, ms] as const]] as const) touch(target, type, y, at);
});
// the spring is read back where the browser has it, which happy-dom never moves
const springAt = (translate: string) => {
  const computed = window.getComputedStyle;
  vi.spyOn(window, "getComputedStyle").mockImplementation((el) => el === dock() ? new Proxy(computed(el), { get: (style, key) => key === "translate" ? translate : style.getPropertyValue(String(key)) }) : computed(el));
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shows at once when open at mount and pops in when it opens later on a phone", async () => {
  screen(true);
  await render(true);
  expect(dock()!.className).not.toContain("animate-pop-in");
  await render(false);
  await vi.waitFor(() => expect(dock()).toBeNull());
  await render(true);
  expect(dock()!.className).toContain("animate-pop-in");
});

it("keeps its last card for the closing fade on a phone, then unmounts", async () => {
  screen(true);
  await render(true);
  await render(false);
  expect(dock()!.hasAttribute("data-closing")).toBe(true);
  expect(dock()!.hasAttribute("inert")).toBe(true);
  expect(dock()!.textContent).toBe("Question");
  await vi.waitFor(() => expect(dock()).toBeNull());
});

it("opens and closes at once on desktop", async () => {
  screen(false);
  await render(false);
  await render(true);
  expect(dock()!.className).toBe("");
  await render(false);
  expect(dock()).toBeNull();
});

it("closes at once with reduced motion", async () => {
  screen(true, true);
  await render(true);
  await render(false);
  expect(dock()).toBeNull();
});

it("rides the finger over the message box, out of the tray's clip, while it is dragged", async () => {
  screen(true);
  await renderFold();
  await pull(dock()!, 80, 200, true);
  expect(dock()!.style.translate).toBe("0 80px");
  expect(dock()!.hasAttribute("data-sheet-moving")).toBe(true);
  const motion = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../motion.css"), "utf8");
  expect(motion).toMatch(/\[data-composer-tray\]:has\(\[data-dock-card\]\[data-sheet-moving\]\) \{\s*overflow: visible;/);
  expect(motion).toMatch(/\[data-dock-card\]\[data-sheet-moving\] \{\s*position: relative;\s*z-index: 1;/);
});

it("folds on a swipe down and lands from where the finger let go on the large fold clock, still open", async () => {
  screen(true);
  await renderFold();
  await pull(dock()!, 200);
  expect(foldedAt()).toBe("row");
  expect(dock()!.hasAttribute("data-closing")).toBe(false);
  expect(dock()!.style.transition).toBe(`translate ${MOTION_LARGE_MS}ms ${EASE_STANDARD}`);
  expect(dock()!.style.translate).toBe("0 0");
  await vi.waitFor(() => expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false));
  expect(dock()!.style.translate).toBe("");
});

it("opens a folded card on a swipe up, riding the finger up, and a swipe down folds it again", async () => {
  screen(true);
  await renderFold("row");
  await pull(dock()!, 200);
  expect(foldedAt()).toBe("row");
  expect(dock()!.style.translate).toBe("");
  await pull(dock()!, -80, 200, true);
  expect(dock()!.style.translate).toBe("0 -80px");
  await pull(dock()!, -200);
  expect(foldedAt()).toBe("card");
  expect(dock()!.style.translate).toBe("0 0");
  await vi.waitFor(() => expect(dock()!.style.translate).toBe(""));
  await pull(dock()!, 200);
  expect(foldedAt()).toBe("row");
});

it("counts a fast flick", async () => {
  screen(true);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
  await renderFold();
  await pull(dock()!, 40, 40);
  expect(foldedAt()).toBe("row");
});

it("shows the next card at rest", async () => {
  screen(true);
  await renderFold("card", "a");
  await pull(dock()!, 80, 200, true);
  await renderFold("card", "b");
  expect(dock()!.style.translate).toBe("");
  expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false);
});

it("catches a spring back where it is when the finger comes down again", async () => {
  screen(true);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
  await renderFold();
  await pull(dock()!, 60, 600);
  expect(dock()!.style.translate).toBe("0 0");
  springAt("0px 30px");
  await pull(dock()!, 10, 200, true);
  expect(dock()!.style.transition).toBe("");
  expect(dock()!.style.translate).toBe("0 40px");
});

it("lets a tap on a card a swipe just opened click, and springs it home from where the tap caught it", async () => {
  screen(true);
  await renderFold("row");
  await pull(dock()!, -200);
  expect(foldedAt()).toBe("card");
  springAt("0px -1.7px");
  let end!: Event;
  await act(async () => {
    touch(dock()!, "touchstart", 300, 400);
    end = touch(dock()!, "touchend", 300, 450);
  });
  expect(end.defaultPrevented).toBe(false);
  expect(dock()!.style.transition).toBe(`translate ${SWIPE_MOTION_MS}ms ${SWIPE_SPRING}`);
  expect(dock()!.style.translate).toBe("0 0");
  await vi.waitFor(() => expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false));
  expect(foldedAt()).toBe("card");
});

it("puts a card held mid-drag at rest when the screen turns out of the phone layout", async () => {
  const media = screen(true);
  await renderFold();
  await pull(dock()!, 55, 200, true);
  screen(false);
  await act(async () => {
    for (const { value } of media.mock.results) for (const [type, flip] of value.addEventListener.mock.calls) if (type === "change") flip();
  });
  expect(dock()!.style.translate).toBe("");
  expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false);
  expect(foldedAt()).toBe("card");
});

it("puts a card at rest when reduced motion turns on before the finger lifts", async () => {
  screen(true);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
  await renderFold();
  await pull(dock()!, 24, 200, true);
  screen(true, true);
  await act(async () => { touch(dock()!, "touchend", 124, 300); });
  expect(dock()!.style.translate).toBe("");
  expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false);
  expect(foldedAt()).toBe("card");
});

it("springs back from a short slow pull, still open", async () => {
  screen(true);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
  await renderFold();
  await pull(dock()!, 60, 600);
  expect(foldedAt()).toBe("card");
  expect(dock()!.style.translate).toBe("0 0");
});

it("springs back to rest when a second finger comes down mid-drag", async () => {
  screen(true);
  await renderFold();
  await pull(dock()!, 80, 200, true);
  await act(async () => {
    const event = new Event("touchstart", { bubbles: true, cancelable: true });
    Object.defineProperties(event, { touches: { value: [{ clientX: 100, clientY: 180 }, { clientX: 200, clientY: 180 }] }, timeStamp: { value: 250 } });
    dock()!.dispatchEvent(event);
  });
  expect(dock()!.style.transition).toBe(`translate ${SWIPE_MOTION_MS}ms ${SWIPE_SPRING}`);
  expect(dock()!.style.translate).toBe("0 0");
  await vi.waitFor(() => expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false));
  expect(dock()!.style.translate).toBe("");
  expect(foldedAt()).toBe("card");
});

it("folds and opens at once with reduced motion", async () => {
  screen(true, true);
  await renderFold();
  await pull(dock()!, 200);
  expect(foldedAt()).toBe("row");
  expect(dock()!.style.translate).toBe("");
  await pull(dock()!, -200);
  expect(foldedAt()).toBe("card");
  expect(dock()!.style.translate).toBe("");
});

it("never swipes a card without a fold state", async () => {
  screen(true);
  await render(true);
  await pull(dock()!, 200);
  expect(dock()!.style.translate).toBe("");
  expect(dock()!.hasAttribute("data-closing")).toBe(false);
});

it("never swipes on desktop", async () => {
  screen(false);
  await renderFold();
  await pull(dock()!, 200);
  expect(foldedAt()).toBe("card");
  expect(dock()!.style.translate).toBe("");
});

it("opens a row on a swipe up, makes the card tall on the next, and folds a tall card to its row in one swipe down", async () => {
  screen(true);
  await renderFold("row");
  await pull(dock()!, -200);
  expect(foldedAt()).toBe("card");
  await pull(dock()!, -200);
  expect(foldedAt()).toBe("tall");
  await pull(dock()!, 200);
  expect(foldedAt()).toBe("row");
});

it("keeps a tall card tall on a swipe up, as its question scrolls there", async () => {
  screen(true);
  await renderFold("tall");
  await pull(dock()!, -200);
  expect(foldedAt()).toBe("tall");
  expect(dock()!.style.translate).toBe("");
});

it("goes from row to card to tall and back to the row at once with reduced motion", async () => {
  screen(true, true);
  await renderFold("row");
  for (const [dy, next] of [[-200, "card"], [-200, "tall"], [200, "row"]] as const) {
    await pull(dock()!, dy);
    expect(foldedAt()).toBe(next);
    expect(dock()!.style.translate).toBe("");
  }
});

// the dock rests on the message box: its top edge is the folds' height (card 250px, row 55px) above it plus the landing's offset
it.each([["card", 110], ["card", 200], ["row", -110]] as const)("lands a question %s let go %ipx along on one clock, never moving back toward where it started", async (start, dy) => {
  screen(true);
  const id = `land-${start}-${dy}`;
  await renderQuestion(id);
  if (start === "row") await act(async () => foldQuestion(id));
  await vi.waitFor(() => expect(dock()!.querySelectorAll("[data-fold]")).toHaveLength(1));
  await pull(dock()!, dy);
  const folds = [...dock()!.querySelectorAll("[data-fold]")];
  expect(folds.map((fold) => fold.getAttribute("data-fold")).sort()).toEqual(["closing", "opening"]);
  const [, ms, easing] = dock()!.style.transition.match(/^translate (\d+)ms (.+)$/)!;
  const land = clock(Number(ms), easing!);
  const top = (t: number) => dy * (1 - land(t)) - folds.reduce((sum, fold) => {
    const shown = foldClock(fold)(t);
    return sum + (fold.querySelector("[data-question-row]") ? 55 : 250) * (fold.getAttribute("data-fold") === "opening" ? shown : 1 - shown);
  }, 0);
  const path = Array.from({ length: 400 }, (_, t) => top(t));
  const way = Math.sign(path.at(-1)! - path[0]!);
  const back = path.reduce((sum, y, t) => sum + (t && Math.sign(y - path[t - 1]!) === -way ? Math.abs(y - path[t - 1]!) : 0), 0);
  expect(back).toBeLessThan(0.5);
});

it("grows a question card tall on the clock it lands on, and folds a tall one to its row in one swipe", async () => {
  screen(true);
  await renderQuestion("tall-question");
  await pull(dock()!, -110);
  expect(dock()!.querySelector("[role=region]")!.hasAttribute("data-tall")).toBe(true);
  const grow = motionCss.match(/\[data-dock-card\]\[data-sheet-moving\] \[data-tall\] \{\s*transition: max-height var\(--(.+?)\) var\(--(.+?)\);/)!;
  expect(`${token(grow[1]!)} ${token(grow[2]!)}`).toBe(`${MOTION_LARGE_MS}ms ${EASE_STANDARD}`);
  expect(dock()!.style.transition).toBe(`translate ${MOTION_LARGE_MS}ms ${EASE_STANDARD}`);
  await pull(dock()!, 200);
  expect(host.querySelector("[data-question-row]")).not.toBeNull();
  await vi.waitFor(() => expect(host.querySelector("[role=region]")).toBeNull());
});

it("caps a tall question at the room the composer's column gives its tray, and leaves that cap alone as the card grows into it", async () => {
  screen(true);
  // the composer's column (60dvh of an 844px phone) holds the tray, the card in it, and an 88px send row
  const column = document.createElement("div");
  column.style.maxHeight = "506.4px";
  const tray = document.createElement("div");
  tray.setAttribute("data-composer-tray", "");
  column.append(tray);
  document.body.append(column);
  tray.append(host);
  let card = 250;
  let noise = 0;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const height = this === column ? card + 88 + noise : this.matches("[role=region]") ? card : 0;
    return { top: 0, bottom: this === column || this === tray ? 752 : height, height, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) };
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-question-body]") ? 1000 : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-term-choices]") ? 120 : 0; });
  await renderQuestion("tall-long");
  await pull(dock()!, -110);
  const region = dock()!.querySelector<HTMLElement>("[role=region]")!;
  expect(region.hasAttribute("data-tall")).toBe(true);
  expect(region.style.maxHeight).toBe("418.4px");
  // a write of any cap restarts the card's max-height motion, so a refit off by float noise keeps the cap it has
  card = 330;
  noise = 1e-9;
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  expect(region.style.maxHeight).toBe("418.4px");
  column.remove();
});
