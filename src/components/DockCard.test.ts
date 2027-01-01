// @vitest-environment happy-dom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { EASE_SOFT, EASE_STANDARD, MOTION_LARGE_MS } from "@/lib/motion";
import { SWIPE_MOTION_MS, SWIPE_SPRING } from "@/lib/phone-swipe";

import { DockCard, useDockFold, type DockFold } from "./DockCard";
import { foldQuestion, PendingQuestionPanel } from "./PendingQuestion";

let host: HTMLDivElement;
let root: Root;

const screen = (phone: boolean, reduce = false) => vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: (phone && query.includes("max-width")) || (reduce && query.includes("reduce")), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
const render = (open: boolean, props: { id?: string } = {}) =>
  act(async () => root.render(createElement(DockCard, { open, ...props, children: open ? createElement("p", null, props.id ?? "Question") : null })));
function Folding({ start }: { start: boolean }) {
  const [at, foldTo] = useState<DockFold>(start ? "row" : "card");
  useDockFold(at, foldTo);
  return createElement("p", { "data-folded": String(at === "row"), "data-at": at }, "Question");
}
const renderFold = (start = false, id?: string) => act(async () => root.render(createElement(DockCard, { open: true, id, children: createElement(Folding, { start }) })));
const folded = () => host.querySelector("[data-folded]")!.getAttribute("data-folded");
const at = () => host.querySelector("[data-at]")!.getAttribute("data-at");
const ask = (id: string, options = ["Prod", "Staging"]): Message => ({ id, at: 1, role: "bot", kind: "options", card: { title: "Question", subtitle: "Ship to prod or staging?", options, askUser: true, staysOpen: true } });
const renderQuestion = (id: string, options?: string[]) => act(async () => root.render(createElement(DockCard, { open: true, id, children: createElement(PendingQuestionPanel, { message: ask(id, options), askerName: "Ada", count: 1, onPick: vi.fn(), onDismiss: vi.fn() }) })));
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
  expect(motion).toMatch(/\[data-dock-card\]\[data-sheet-moving\] \{\s*position: relative;\s*z-index: 20;/);
});

it("takes the chat down with it and gives a reader near its end their place back", async () => {
  screen(true);
  const chat = document.createElement("div"), main = document.createElement("main");
  chat.setAttribute("data-orbit-transcript", "");
  host.before(main);
  main.append(chat, host);
  await renderFold();
  Object.defineProperty(dock()!, "offsetHeight", { value: 200 });
  Object.defineProperties(chat, { scrollHeight: { value: 900 }, clientHeight: { get: () => 300 - (Number.parseFloat(chat.style.marginBottom) || 0) } });
  chat.scrollTop = 560;
  springAt("0px 80px");
  await pull(dock()!, 80, 200, true);
  await vi.waitFor(() => expect(chat.style.marginBottom).toBe("-80px"));
  chat.scrollTop = 520;
  await act(async () => { touch(dock()!, "touchend", 180, 400); });
  await vi.waitFor(() => expect([chat.style.marginBottom, chat.scrollTop]).toEqual(["", 560]));
  main.replaceWith(host);
});

it("grows a question without measuring the chat on every frame of the pull up", async () => {
  screen(true);
  const chat = document.createElement("div"), main = document.createElement("main");
  chat.setAttribute("data-orbit-transcript", "");
  host.before(main);
  main.append(chat, host);
  await renderQuestion("grow-up");
  const height = vi.spyOn(chat, "clientHeight", "get").mockReturnValue(300);
  vi.useFakeTimers();
  try {
    await pull(dock()!, -160);
    expect(Boolean(dock()!.querySelector("[data-tall]"))).toBe(true);
    for (let i = 0; i < 8; i++) vi.advanceTimersToNextFrame();
    expect(chat.style.marginBottom).toBe("");
    expect(height.mock.calls.length).toBeLessThanOrEqual(1);
  } finally {
    vi.useRealTimers();
    main.replaceWith(host);
  }
});

it("folds on a swipe down and lands from where the finger let go on the large fold clock, still open", async () => {
  screen(true);
  await renderFold();
  await pull(dock()!, 200);
  expect(folded()).toBe("true");
  expect(dock()!.hasAttribute("data-closing")).toBe(false);
  expect(dock()!.style.transition).toBe(`translate ${MOTION_LARGE_MS}ms ${EASE_STANDARD}`);
  expect(dock()!.style.translate).toBe("0 0");
  await vi.waitFor(() => expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false));
  expect(dock()!.style.translate).toBe("");
});

it("opens a folded card on a swipe up, riding the finger up, and a swipe down folds it again", async () => {
  screen(true);
  await renderFold(true);
  await pull(dock()!, 200);
  expect(folded()).toBe("true");
  expect(dock()!.style.translate).toBe("");
  await pull(dock()!, -80, 200, true);
  expect(dock()!.style.translate).toBe("0 -80px");
  await pull(dock()!, -200);
  expect(folded()).toBe("false");
  expect(dock()!.style.translate).toBe("0 0");
  await vi.waitFor(() => expect(dock()!.style.translate).toBe(""));
  await pull(dock()!, 200);
  expect(folded()).toBe("true");
});

it("makes an open card tall on a swipe up, keeps it tall on another, and folds it to its row in one swipe down", async () => {
  screen(true);
  await renderFold(true);
  await pull(dock()!, -200);
  expect(at()).toBe("card");
  await vi.waitFor(() => expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false));
  await pull(dock()!, -200);
  expect(at()).toBe("tall");
  expect(dock()!.style.transition).toBe(`translate ${MOTION_LARGE_MS}ms ${EASE_STANDARD}`);
  await vi.waitFor(() => expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false));
  await pull(dock()!, -80, 200, true);
  expect(dock()!.style.translate).toBe("");
  await act(async () => { touch(dock()!, "touchend", 20, 200); });
  expect(at()).toBe("tall");
  await pull(dock()!, 200);
  expect(at()).toBe("row");
});

it("goes row, card, tall and back to the row with reduced motion, never moving", async () => {
  screen(true, true);
  await renderFold(true);
  for (const [dy, next] of [[-200, "card"], [-200, "tall"], [200, "row"]] as const) {
    await pull(dock()!, dy);
    expect(at()).toBe(next);
    expect(dock()!.style.translate).toBe("");
  }
});

it("lifts a tall question off the measured fit: no cap of its own, the composer's column gives the room", async () => {
  screen(true);
  await renderQuestion("tall");
  const region = () => dock()!.querySelector<HTMLElement>("[role=region]")!;
  expect(region().style.maxHeight).not.toBe("");
  await pull(dock()!, -200);
  expect(region().hasAttribute("data-tall")).toBe(true);
  expect(region().style.maxHeight).toBe("");
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  expect(region().style.maxHeight).toBe("");
  expect(region().querySelector<HTMLElement>("[data-question-body]")!.style.minHeight).toBe("");
  await pull(dock()!, 200);
  await vi.waitFor(() => expect(dock()!.querySelector("[role=region]")).toBeNull());
  await act(async () => foldQuestion("tall", false));
  expect(region().hasAttribute("data-tall")).toBe(false);
});

it.each([[22, 22, false], [132, 197, true]])("takes a swipe up to tall only when its text is cut (%ipx of %ipx shown)", async (shown, whole, tall) => {
  screen(true);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-question-body]") ? whole : 0; });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-question-body]") ? shown : 0; });
  await renderQuestion(`cut-${tall}`);
  await pull(dock()!, -200);
  expect(Boolean(dock()!.querySelector("[data-tall]"))).toBe(tall);
  await vi.waitFor(() => expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false));
  await pull(dock()!, -80, 200, true);
  expect(dock()!.style.translate).toBe(tall ? "" : "0 -80px");
});

it.each(["keyboard hides", "phone turns", "keyboard appears", "list grows", "labels shorten", "notice leaves"])("follows the next pull up after a tall question's fit changes: %s", async (change) => {
  screen(true);
  const observers = new Map<() => void, Set<Element>>();
  vi.stubGlobal("ResizeObserver", class {
    targets = new Set<Element>();
    constructor(private report: () => void) {}
    observe(el: Element) { observers.set(this.report, this.targets.add(el)); }
    disconnect() { observers.delete(this.report); }
  });
  const layout = (el: Element) => act(async () => {
    for (const [report, targets] of [...observers]) if (targets.has(el)) report();
  });
  const viewport = (width: number, height: number) => {
    vi.stubGlobal("innerWidth", width);
    vi.stubGlobal("innerHeight", height);
  };
  viewport(390, change === "keyboard appears" ? 844 : ["labels shorten", "notice leaves"].includes(change) ? 534 : 442);
  host.setAttribute("data-composer-tray", "");
  const options = ["Prod", "Staging", "Local"];
  if (change === "keyboard appears") options.push("Preview", "Test", "Other", "None");
  const long = "Production after the next team review";
  const whole = (el: HTMLElement) => el.matches("[data-choice-rows]") ? 48 * el.childElementCount + (el.textContent!.includes(long) ? 20 : 0) : el.matches("[data-question-body]") ? 22 : 0;
  const shown = (el: HTMLElement) => Math.min(whole(el), parseFloat(el.style.maxHeight) || Infinity);
  const rows = () => dock()!.querySelector<HTMLElement>("[data-choice-rows]")!;
  const natural = () => 62 + 22 + whole(rows());
  const notice = document.createElement("p");
  notice.setAttribute("data-catching-up", "");
  const content = () => natural() + (notice.isConnected ? 24 : 0);
  const tray = () => dock()!.querySelector("[data-tall]") ? content() : Math.min(content(), Math.round(window.innerHeight * 0.45));
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this === host) return tray();
    if (this === notice) return 24;
    return this.matches("[role=region], [data-dock-card]") ? natural() : shown(this);
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this === host ? content() : whole(this); });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this === host ? tray() : shown(this); });
  await renderQuestion(change, change === "labels shorten" ? [long, ...options.slice(1)] : options);
  if (change === "notice leaves") host.prepend(notice);
  await layout(host);
  expect(rows().clientHeight).toBeLessThan(rows().scrollHeight);
  await pull(dock()!, -200);
  await vi.waitFor(() => expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false));
  await layout(host);
  expect(rows().clientHeight).toBe(rows().scrollHeight);
  expect(Boolean(dock()!.querySelector("[data-tall]"))).toBe(true);
  if (change === "list grows") await renderQuestion(change, [...options, "Other"]);
  else if (change === "labels shorten") await renderQuestion(change, options);
  else if (change === "notice leaves") notice.remove();
  else {
    if (change === "phone turns") viewport(442, 390);
    else viewport(390, change === "keyboard appears" ? 442 : 844);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
  }
  await layout(change === "labels shorten" ? rows() : host);
  await pull(dock()!, -97, 200, true);
  expect(dock()!.style.translate).toBe("0 -97px");
});

it("measures a question again as its fold lands only when something changed", async () => {
  screen(true);
  await renderQuestion("same-fit");
  await act(async () => foldQuestion("same-fit"));
  await act(async () => foldQuestion("same-fit", false));
  const region = dock()!.querySelector<HTMLElement>("[role=region]")!;
  const fit = region.style.maxHeight;
  const land = () => act(async () => { region.closest("[data-fold]")!.dispatchEvent(new AnimationEvent("animationend", { animationName: "fold-open" })); });
  region.style.maxHeight = "123px";
  await land();
  expect(region.style.maxHeight).toBe("123px");
  vi.stubGlobal("innerHeight", window.innerHeight - 1);
  await land();
  expect(region.style.maxHeight).toBe(fit);
});

it("drops a lifted card's fade from its rows once they all fit", async () => {
  screen(true);
  // squeezed at rest the rows scroll; lifted they all fit
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-choice-rows]") && !this.closest("[data-tall]") ? 300 : 0; });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[data-choice-rows]") && !this.closest("[data-tall]") ? 100 : 0; });
  await renderQuestion("lift");
  const rows = () => dock()!.querySelector<HTMLElement>("[data-choice-rows]")!;
  expect(rows().hasAttribute("data-cut")).toBe(true);
  await pull(dock()!, -200);
  expect(dock()!.querySelector("[data-tall]")).not.toBeNull();
  expect(rows().hasAttribute("data-cut")).toBe(false);
});

it("keeps a question's fit while it is dragged and its arrival glow ends", async () => {
  screen(true);
  await renderQuestion("glow");
  const region = dock()!.querySelector<HTMLElement>("[role=region]")!;
  region.style.maxHeight = "123px";
  await pull(dock()!, -60, 200, true);
  await act(async () => { region.dispatchEvent(new AnimationEvent("animationend", { animationName: "arrival-glow-once", bubbles: true })); });
  expect(region.style.maxHeight).toBe("123px");
});

it("counts a fast flick", async () => {
  screen(true);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
  await renderFold();
  await pull(dock()!, 40, 40);
  expect(folded()).toBe("true");
});

it("shows the next card at rest", async () => {
  screen(true);
  await renderFold(false, "a");
  await pull(dock()!, 80, 200, true);
  await renderFold(false, "b");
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
  await renderFold(true);
  await pull(dock()!, -200);
  expect(folded()).toBe("false");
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
  expect(folded()).toBe("false");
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
  expect(folded()).toBe("false");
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
  expect(folded()).toBe("false");
});

it("springs back from a short slow pull, still open", async () => {
  screen(true);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(300);
  await renderFold();
  await pull(dock()!, 60, 600);
  expect(folded()).toBe("false");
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
  expect(folded()).toBe("false");
});

it("folds and opens at once with reduced motion", async () => {
  screen(true, true);
  await renderFold();
  await pull(dock()!, 200);
  expect(folded()).toBe("true");
  expect(dock()!.style.translate).toBe("");
  await pull(dock()!, -200);
  expect(folded()).toBe("false");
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
  expect(folded()).toBe("false");
  expect(dock()!.style.translate).toBe("");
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

it("squeezes a question a swipe opened into the room the composer has once it is at rest, though its fold landed while it moved", async () => {
  screen(true);
  // the tray is 200px short of the room the card's choices ask for
  const tray = document.createElement("div");
  tray.setAttribute("data-composer-tray", "");
  document.body.append(tray);
  tray.append(host);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this === tray ? 600 : 0; });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this === tray ? 400 : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.matches("[role=region]") ? 300 : 0; });
  await renderQuestion("refit");
  await act(async () => foldQuestion("refit"));
  await vi.waitFor(() => expect(dock()!.querySelectorAll("[data-fold]")).toHaveLength(1));
  await pull(dock()!, -110);
  const region = dock()!.querySelector<HTMLElement>("[role=region]")!;
  await act(async () => { region.closest("[data-fold]")!.dispatchEvent(new AnimationEvent("animationend", { animationName: "fold-open" })); });
  expect(dock()!.hasAttribute("data-sheet-moving")).toBe(true);
  await vi.waitFor(() => expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false));
  expect(region.style.maxHeight).toBe("106px");
  tray.remove();
});

it("opens a question a swipe brings up already squeezed into the room the composer's column gives, so its landing has nothing to pull back", async () => {
  screen(true);
  // the column caps at 400px and keeps 88px for the send row, so the tray has 312px; 100px of it is other notices
  const column = document.createElement("div");
  column.style.maxHeight = "400px";
  const tray = document.createElement("div");
  tray.setAttribute("data-composer-tray", "");
  column.append(tray);
  document.body.append(column);
  tray.append(host);
  const folds = () => [...dock()!.querySelectorAll<HTMLElement>("[data-fold]")];
  const foldHeight = (fold: Element) => fold.querySelector("[data-question-row]") ? 55 : fold.getAttribute("data-fold") === "opening" ? 0 : 300;
  const content = () => 100 + (dock() ? folds().reduce((sum, fold) => sum + foldHeight(fold), 0) : 0);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) { return this === tray ? content() : 0; });
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this === tray ? Math.min(content(), 312) : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    if (this === tray) return Math.min(content(), 312);
    if (this === column) return Math.min(content(), 312) + 88;
    return this.matches("[data-fold]") ? foldHeight(this) : this.matches("[role=region]") ? 300 : 0;
  });
  await renderQuestion("squeezed-open");
  await act(async () => foldQuestion("squeezed-open"));
  await vi.waitFor(() => expect(folds()).toHaveLength(1));
  await pull(dock()!, -110);
  expect(dock()!.hasAttribute("data-sheet-moving")).toBe(true);
  // the finger already opened the card's fold under the row, so only the row's is still on its way
  expect(folds().map((fold) => fold.getAttribute("data-fold")).sort()).toEqual(["closing", "open"]);
  // 300px of card in 212px of room, measured as it lands, not once it is at rest
  expect(dock()!.querySelector<HTMLElement>("[role=region]")!.style.maxHeight).toBe("212px");
  column.remove();
});

// the row's fold is 55px and the card's 250px, so a pull opens the card over 195px
const foldSizes = () => vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
  return this.matches("[data-fold]") ? (this.querySelector("[data-question-row]") ? 55 : 250) : 0;
});
const rowFold = () => dock()!.querySelector("[data-question-row]")!.closest<HTMLElement>("[data-fold]")!;
const cardFold = () => dock()!.querySelector("[role=region]")?.closest<HTMLElement>("[data-fold]") ?? null;
const renderRow = async (id: string) => {
  await renderQuestion(id);
  await act(async () => foldQuestion(id));
  await vi.waitFor(() => expect(dock()!.querySelectorAll("[data-fold]")).toHaveLength(1));
};

it("shows a folded question's card under the finger as it is pulled up, growing as the row gives way, and moves it only past its whole height", async () => {
  screen(true);
  foldSizes();
  await renderRow("reveal");
  await pull(dock()!, -78, 200, true);
  expect(cardFold()!.querySelector("[data-question-body]")!.textContent).toBe("Ship to prod or staging?");
  expect(cardFold()!.getAttribute("data-fold")).toBe("open");
  expect([rowFold(), cardFold()!].map((fold) => fold.style.gridTemplateRows)).toEqual(["0.6fr", "0.4fr"]);
  expect([rowFold(), cardFold()!].map((fold) => fold.style.overflow)).toEqual(["clip", "clip"]);
  expect(dock()!.style.translate).toBe("0 0px");
  await act(async () => { touch(dock()!, "touchmove", -200, 150); });
  expect([rowFold(), cardFold()!].map((fold) => fold.style.gridTemplateRows)).toEqual(["0fr", "1fr"]);
  expect(dock()!.style.translate).toBe("0 -105px");
});

it.each([[-117, "card"], [-40, "row"]] as const)("lets go of a question pulled %ipx up from its row where the finger left it, landing as the %s", async (dy, lands) => {
  screen(true);
  foldSizes();
  const animate = vi.spyOn(HTMLElement.prototype, "animate");
  await renderRow(`let-go-${lands}`);
  await pull(dock()!, dy, 600);
  const shown = -dy / 195;
  if (lands === "card") {
    // the row's fold-close (motion.css) runs on from the row's last size, the card's fold on the same clock from its own
    expect(rowFold().getAttribute("data-fold")).toBe("closing");
    expect(rowFold().style.gridTemplateRows).toBe("0.4fr");
    expect(cardFold()!.getAttribute("data-fold")).toBe("open");
    expect(animate).toHaveBeenCalledWith({ gridTemplateRows: ["0.6fr", "1fr"] }, { duration: MOTION_LARGE_MS, easing: EASE_SOFT });
    return;
  }
  expect(animate).toHaveBeenCalledWith({ gridTemplateRows: [`${1 - shown}fr`, "1fr"], opacity: [Math.max(0, 1 - 3 * shown), 1] }, { duration: SWIPE_MOTION_MS, easing: SWIPE_SPRING });
  expect(animate).toHaveBeenCalledWith({ gridTemplateRows: [`${shown}fr`, "0fr"] }, { duration: SWIPE_MOTION_MS, easing: SWIPE_SPRING });
  await vi.waitFor(() => expect(cardFold()).toBeNull());
  expect(rowFold().style.gridTemplateRows).toBe("");
  expect(dock()!.querySelector("[data-question-row]")!.closest<HTMLElement>("[data-fold]")!.style.overflow).toBe("");
});

it("opens a question folded from tall on the same short pull as any other", async () => {
  screen(true);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.matches("[data-fold]") ? (this.querySelector("[data-question-row]") ? 55 : this.querySelector("[data-tall]") ? 600 : 250) : 0;
  });
  await renderQuestion("from-tall");
  await pull(dock()!, -200);
  expect(Boolean(dock()!.querySelector("[data-tall]"))).toBe(true);
  await vi.waitFor(() => expect(dock()!.hasAttribute("data-sheet-moving")).toBe(false));
  await pull(dock()!, 200);
  await vi.waitFor(() => expect(dock()!.querySelectorAll("[data-fold]")).toHaveLength(1));
  await pull(dock()!, -117, 600);
  expect(rowFold().getAttribute("data-fold")).toBe("closing");
  expect(Boolean(dock()!.querySelector("[data-tall]"))).toBe(false);
});

// happy-dom runs an animation on its own timers, out of vi.useFakeTimers' reach, so a test moves each one by hand
const motions = () => {
  const started: Animation[] = [];
  const animate = HTMLElement.prototype.animate;
  vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(function (this: HTMLElement, ...args: Parameters<HTMLElement["animate"]>) {
    const motion = animate.apply(this, args);
    started.push(motion);
    return motion;
  });
  return started;
};
const finishMotions = (started: Animation[]) => act(async () => { for (const motion of started) if (motion.playState === "running") motion.finish(); });

it.each([0, 80, 155, 350])("opens a question its row is tapped on %ims after a short pull lets it back", async (ms) => {
  screen(true);
  foldSizes();
  const started = motions();
  await renderRow(`tap-back-${ms}`);
  await pull(dock()!, -40, 600);
  if (ms < SWIPE_MOTION_MS) for (const motion of started) motion.currentTime = ms;
  else await finishMotions(started);
  await act(async () => dock()!.querySelector<HTMLElement>("[data-question-row] button[aria-label$='Ship to prod or staging?']")!.click());
  // past the settle's own end, so nothing it left behind can still close the card
  await finishMotions(started);
  expect(cardFold()!.querySelector("[data-question-body]")!.textContent).toBe("Ship to prod or staging?");
  expect([cardFold()!.style.gridTemplateRows, cardFold()!.style.overflow]).toEqual(["", ""]);
});

it("opens a question its row's button opens under a finger still pulling it up, with nothing of the pull left on the card", async () => {
  screen(true);
  foldSizes();
  const started = motions();
  await renderRow("held-open");
  await pull(dock()!, -78, 200, true);
  await act(async () => dock()!.querySelector<HTMLElement>("[data-question-row] button[aria-label$='Ship to prod or staging?']")!.click());
  await finishMotions(started);
  expect(cardFold()!.querySelector("[data-question-body]")!.textContent).toBe("Ship to prod or staging?");
  expect([cardFold()!.style.gridTemplateRows, cardFold()!.style.overflow]).toEqual(["", ""]);
});
