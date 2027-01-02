// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkAiUpdate, resetAiUpdates, runAiUpdates, useAiUpdates, type AiUpdate } from "@/lib/ai-updates";
import { applyLocale, I18nProvider } from "@/lib/i18n";
import { SWIPE_MOTION_MS, SWIPE_SPRING, swipeBlocked } from "@/lib/phone-swipe";
import type { StorageReport } from "@/lib/storage-report";
import type { UpdaterState } from "@/lib/updater";
import type { InstanceInfo } from "@/state/store";

import { StorageHeadsUp } from "./StorageHeadsUp";
import { UpdateBanner } from "./UpdateBanner";

const GB = 1024 ** 3;
const WIDTH = 300;
const CARD = ".animate-pop-in.fixed";

function ai(driverKind: string, displayName: string) {
  // SAFETY: the update check and card read only these fields.
  return { instanceId: driverKind, driverKind, displayName, snapshot: { state: "available", version: "2.1.200" } } as InstanceInfo;
}
const claude = ai("claudeAgent", "Claude");
const codex = ai("codex", "Codex");
const report: StorageReport = { measuring: false, cleaning: false, failed: false, at: 1, total: 42 * GB, bots: [], drive: { free: 200 * GB, total: 500 * GB }, cleaned: null };
const cleaned: NonNullable<StorageReport["cleaned"]> = { at: 2, freed: 38 * GB, removed: 112, kept: [] };

let storage = report;
let afterClean = report;
let answer: () => Promise<Response> = async () => Response.json({});
let install = vi.fn();
let known: AiUpdate[] = [];
let host: HTMLDivElement;
let root: Root;

const flush = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
const card = () => host.querySelector<HTMLElement>(CARD);
const closeButton = () => card()!.querySelector<HTMLButtonElement>("button:has(.lucide-x)");
const button = (label: string) => [...card()!.querySelectorAll("button")].find((each) => each.textContent?.trim() === label)!;

async function render(state: UpdaterState, component: ComponentType = UpdateBanner) {
  const updater = { check: async () => {}, download: async () => {}, install, onState: (cb: (s: UpdaterState) => void) => { cb(state); return () => {}; } };
  Object.defineProperty(window, "ogb", { value: { platform: "win32", updater }, configurable: true, writable: true });
  const Known = () => { known = useAiUpdates().updates; return null; };
  await act(async () => root.render(createElement(I18nProvider, null, createElement(component), createElement(Known))));
  await flush();
}

const idle: UpdaterState = { status: "idle", checked: true };
const failed = async () => Response.json({ update: { status: "failed", installed: "2.1.200", latest: "2.1.204" } });
const updated = async () => Response.json({ update: { status: "updated", installed: "2.1.204", latest: "2.1.204" } });
const never = () => new Promise<Response>(() => {});

async function clean(next: StorageReport) {
  afterClean = next;
  await render(idle, StorageHeadsUp);
  await act(async () => button("Clean up").click());
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button, [role="alertdialog"] button')].at(-1)!.click());
  await flush();
}
async function aiCard(ais: InstanceInfo[], post?: () => Promise<Response>, wink = idle) {
  for (const each of ais) await checkAiUpdate(each);
  await render(wink);
  if (!post) return;
  answer = post;
  await act(async () => { void runAiUpdates(known, "all"); });
  await flush();
}

const STATES = {
  "storage: big": () => render(idle, StorageHeadsUp),
  "storage: full": () => { storage = { ...report, drive: { free: 18 * GB, total: 500 * GB } }; return render(idle, StorageHeadsUp); },
  "storage: full, nothing to clean": () => { storage = { ...report, total: 0, drive: { free: 18 * GB, total: 500 * GB } }; return render(idle, StorageHeadsUp); },
  "storage: cleaning": () => clean({ ...report, cleaning: true }),
  "storage: done": () => clean({ ...report, total: 0, cleaned }),
  "storage: stayed": () => clean({ ...report, total: GB, cleaned: { ...cleaned, kept: [{ reason: "dirty", count: 3, names: ["a", "b", "c"] }] } }),
  "one AI: available": () => aiCard([claude]),
  "one AI: updating": () => aiCard([claude], never),
  "one AI: done": () => aiCard([claude], updated),
  "one AI: failed": () => aiCard([claude], failed),
  "list: waiting": () => aiCard([claude, codex]),
  "list: waiting with Wink": () => aiCard([claude], undefined, { status: "available", version: "1.0.353" }),
  "list: updating": () => aiCard([claude, codex], never),
  "end: done": () => aiCard([claude, codex], updated),
  "end: failed": () => aiCard([claude, codex], failed),
  "Wink: available": () => render({ status: "available", version: "1.0.353" }),
  "Wink: downloaded": () => render({ status: "downloaded", version: "1.0.353" }),
  "Wink: downloaded by itself": () => render({ status: "downloaded", version: "1.0.353", background: true }),
  "Wink: error": () => render({ status: "error", message: "net::ERR_FAILED" }),
};
const NO_CLOSE = {
  "Wink: downloading": () => render({ status: "downloading", version: "1.0.353", percent: 40 }),
  "Wink: installing": () => render({ status: "installing", version: "1.0.353" }),
};

let clock = 0;
type Point = [x: number, y: number];
async function pointer(type: string, target: Element | Document, [clientX, clientY]: Point, pointerType = "mouse", isPrimary = true, pointerId = 1) {
  const event = new PointerEvent(type, { bubbles: true, cancelable: true, clientX, clientY, pointerType, isPrimary, pointerId, button: 0 });
  Object.defineProperty(event, "timeStamp", { value: clock });
  await act(async () => { target.dispatchEvent(event); });
}
async function drag(from: Element, to: Point, { ms = 1000, steps = 10, type = "mouse", up = "pointerup" } = {}) {
  const start: Point = [150, 700];
  clock += 1000;
  await pointer("pointerdown", from, start, type);
  for (let i = 1; i <= steps; i++) {
    clock += ms / steps;
    await pointer("pointermove", document, [start[0] + (to[0] * i) / steps, start[1] + (to[1] * i) / steps], type);
  }
  if (up) await pointer(up, document, [start[0] + to[0], start[1] + to[1]], type);
}
async function wheel(deltaX: number, deltaY: number, count = 10) {
  const events = [];
  for (let i = 0; i < count && card(); i++) {
    clock += 16;
    const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX, deltaY });
    // happy-dom leaves ctrlKey off its WheelEvent
    Object.defineProperties(event, { timeStamp: { value: clock }, ctrlKey: { value: false } });
    await act(async () => { card()!.dispatchEvent(event); });
    events.push(event);
  }
  return events;
}
const rest = () => act(async () => { await vi.advanceTimersByTimeAsync(400); });
const title = () => card()!.querySelector(".font-semibold")!;
const outcome = () => ({ html: host.innerHTML, storage: { ...localStorage }, focus: document.activeElement?.tagName });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: new Date("2026-01-05T10:00:00Z") });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(WIDTH);
  // happy-dom's animation never ends
  Object.defineProperty(Element.prototype, "animate", { value: undefined, configurable: true, writable: true });
  localStorage.clear();
  applyLocale("en");
  resetAiUpdates();
  storage = afterClean = report;
  answer = never;
  install = vi.fn(async () => {});
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "/api/storage/clean") return Response.json(storage = afterClean);
    if (url === "/api/storage") return Response.json(storage);
    if (url === "/api/instances") return Response.json({ instances: [claude, codex] });
    if (init?.method === "POST") return answer();
    return Response.json({ update: { status: "available", installed: "2.1.200", latest: "2.1.204" } });
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resetAiUpdates();
  Reflect.deleteProperty(window, "ogb");
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(Object.entries(STATES))("%s", (_name, show) => {
  it("slides away to what its X does", async () => {
    await show();
    closeButton()!.focus();
    await act(async () => closeButton()!.click());
    await flush();
    const byClose = outcome();

    await act(async () => root.unmount());
    resetAiUpdates();
    localStorage.clear();
    storage = report;
    root = createRoot(host);
    await show();
    const before = host.innerHTML;
    closeButton()!.focus();
    await drag(title(), [-120, 0]);
    await flush();
    expect(host.innerHTML).not.toBe(before);
    expect(outcome()).toEqual(byClose);
  });
});

it.each(Object.entries(NO_CLOSE))("%s has no X and stays put", async (_name, show) => {
  await show();
  expect(closeButton()).toBeNull();
  await drag(title(), [200, 0], { up: "" });
  expect(card()!.style.translate).toBeFalsy();
  await pointer("pointerup", document, [350, 700]);
  await wheel(-40, 0);
  await rest();
  expect(card()).not.toBeNull();
});

describe("the drag", () => {
  beforeEach(() => STATES["storage: big"]());

  it.each(["mouse", "touch", "pen"])("follows a %s 1 to 1, goes past a quarter of its width and comes back before it", async (type) => {
    await drag(title(), [60, 4], { type, up: "" });
    expect(card()!.style.translate).toBe("60px");
    clock += 200;
    await pointer("pointerup", document, [210, 704], type);
    expect(card()!.style.translate).toBe("");
    await drag(title(), [80, 4], { type });
    expect(card()).toBeNull();
  });

  it.each([-1, 1])("goes on a quick flick, direction %i", async (sign) => {
    await drag(title(), [sign * 40, 0], { ms: 48, steps: 3 });
    expect(card()).toBeNull();
  });

  it("stays when a flick turns back", async () => {
    await drag(title(), [100, 0], { up: "" });
    clock += 16;
    await pointer("pointermove", document, [220, 700]);
    await pointer("pointerup", document, [220, 700]);
    expect(card()).not.toBeNull();
  });

  it("goes and comes back with two fingers on a touchpad", async () => {
    const [first, , , last] = await wheel(-5, 0, 4);
    expect(card()!.style.translate).toBe("20px");
    expect([first!.defaultPrevented, last!.defaultPrevented]).toEqual([false, true]);
    await wheel(1, 0, 1);
    await rest();
    expect(card()!.style.translate).toBe("");
    await wheel(10, 0, 9);
    expect(card()).not.toBeNull();
    await rest();
    expect(card()).toBeNull();
  });

  it("comes back from the touchpad when a button is pressed meanwhile", async () => {
    await wheel(-5, 0, 8);
    expect(card()!.style.translate).toBe("40px");
    await drag(button("Later"), [120, 0]);
    expect(card()!.style.translate).toBe("");
  });

  it("never moves up or down, nor sideways once it started that way", async () => {
    await drag(title(), [0, -200], { up: "" });
    await pointer("pointermove", document, [350, 500]);
    expect(card()!.style.translate).toBeFalsy();
    await pointer("pointerup", document, [350, 500]);
    expect((await wheel(0, 40)).some((event) => event.defaultPrevented)).toBe(false);
    await wheel(-40, 0);
    await rest();
    expect(card()).not.toBeNull();
  });

  it("keeps a click a click, and never presses a button a drag began on", async () => {
    const press = async (dx: number, dy: number) => {
      const target = button("Later");
      await drag(target, [dx, dy]);
      expect(card()!.style.translate).toBeFalsy();
      await act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })); });
    };
    await press(120, 0);
    await press(0, 30);
    expect(card()).not.toBeNull();
    await press(3, 2);
    expect(card()).toBeNull();
  });

  it("leaves a key press alone after a drag", async () => {
    await drag(button("Later"), [120, 0]);
    await act(async () => { button("Later").dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 })); });
    expect(card()).toBeNull();
  });

  it("comes back when the browser takes the touch or a second finger lands", async () => {
    await drag(title(), [150, 0], { type: "touch", up: "pointercancel" });
    expect(card()!.style.translate).toBe("");
    await drag(title(), [150, 0], { type: "touch", up: "" });
    await pointer("pointerdown", title(), [200, 700], "touch", false);
    expect(card()!.style.translate).toBe("");
    await pointer("pointerup", document, [300, 700], "touch");
    expect(card()).not.toBeNull();
  });

  it("belongs to the finger that began it: another one's moves and lift are nothing to it", async () => {
    await drag(title(), [60, 0], { type: "touch", up: "" });
    clock += 200;
    await pointer("pointermove", document, [20, 700], "touch", false, 2);
    expect(card()!.style.translate).toBe("60px");
    await pointer("pointerup", document, [20, 700], "touch", false, 2);
    await pointer("pointercancel", document, [20, 700], "touch", false, 2);
    expect(card()!.style.translate).toBe("60px");
    await pointer("pointerup", document, [210, 700], "touch");
    expect(card()!.style.translate).toBe("");
  });

  it.each([
    ["a second finger lands beside the card", () => pointer("pointerdown", document.body, [340, 20], "touch", false, 2)],
    ["the pointer is lost", () => pointer("lostpointercapture", card()!, [270, 700])],
    ["the window is left", () => act(async () => { window.dispatchEvent(new Event("blur")); })],
  ])("comes back and stops listening when %s", async (_what, lose) => {
    const listening = new Set<unknown>();
    for (const target of [document, window]) {
      const { addEventListener: add, removeEventListener: remove } = target;
      vi.spyOn(target, "addEventListener").mockImplementation((...args: Parameters<typeof add>) => { listening.add(args[1]); add.apply(target, args); });
      vi.spyOn(target, "removeEventListener").mockImplementation((...args: Parameters<typeof remove>) => { listening.delete(args[1]); remove.apply(target, args); });
    }
    await drag(title(), [120, 0], { type: "touch", up: "" });
    expect(listening.size).toBeGreaterThan(0);
    await lose();
    expect([card()!.style.translate, listening.size]).toEqual(["", 0]);
    await pointer("pointermove", document, [340, 700], "touch");
    await pointer("pointerup", document, [340, 700], "touch");
    expect(card()!.style.translate).toBe("");
  });

  it("holds on to its pointer, and leaves a pressed button its click", async () => {
    const held = vi.fn();
    Object.defineProperty(card()!, "setPointerCapture", { value: held });
    await drag(button("Later"), [2, 0], { up: "" });
    await pointer("pointerup", document, [152, 700]);
    expect(held).not.toHaveBeenCalled();
    await drag(title(), [60, 0], { up: "" });
    expect(held).toHaveBeenCalledWith(1);
  });

  it("settles on the app's spring, fading only on the way out, and the next card is at rest", async () => {
    const ends: (() => void)[] = [];
    const animate = vi.fn((_frames: Keyframe[], _options: KeyframeAnimationOptions) => ({ finished: new Promise<void>((resolve) => { ends.push(resolve); }), cancel() {} }));
    Object.defineProperty(card()!, "animate", { value: animate });
    const spring = expect.objectContaining({ duration: SWIPE_MOTION_MS, easing: SWIPE_SPRING });
    await drag(title(), [-60, 0]);
    expect(animate).toHaveBeenLastCalledWith([{ translate: "-60px", opacity: 1 }, { translate: "0px", opacity: 1 }], spring);
    await act(async () => ends[0]!());
    expect(card()!.style.translate).toBe("");
    await drag(title(), [-90, 0]);
    expect(animate).toHaveBeenLastCalledWith([{ translate: "-90px", opacity: 1 }, { translate: "-390px", opacity: 0 }], spring);
    expect(card()!.style.pointerEvents).toBe("none");
    await act(async () => ends[1]!());
    expect(card()).toBeNull();
  });

  it("with reduced motion goes without sliding", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} }));
    const animate = vi.fn();
    Object.defineProperty(card()!, "animate", { value: animate });
    await drag(title(), [120, 0], { up: "" });
    expect(card()!.style.translate).toBeFalsy();
    await pointer("pointerup", document, [270, 700]);
    expect(card()).toBeNull();
    expect(animate).not.toHaveBeenCalled();
  });

  it("keeps the phone's chat and sidebar swipes away", () => {
    expect(swipeBlocked(title(), 200)).toBe(true);
  });
});

describe("an update that fails under the drag", () => {
  let finish: (value: Response) => void;
  beforeEach(async () => {
    await aiCard([claude], () => new Promise<Response>((resolve) => { finish = resolve; }));
  });
  const fail = async () => {
    const answered = await failed();
    await act(async () => finish(answered));
    await flush();
    expect(card()!.dataset.aiUpdate).toBe("failed");
  };

  it("ends a pointer's drag and puts nothing away", async () => {
    await drag(title(), [120, 0], { up: "" });
    expect(card()!.style.translate).toBe("120px");
    await fail();
    expect(card()!.style.translate).toBe("");
    await pointer("pointermove", document, [300, 700]);
    await pointer("pointerup", document, [300, 700]);
    await flush();
    expect(card()?.dataset.aiUpdate).toBe("failed");
  });

  it("ends a touchpad's drag, whose last events move nothing", async () => {
    await wheel(-10, 0, 9);
    await fail();
    expect(card()!.style.translate).toBe("");
    await wheel(-10, 0, 9);
    await rest();
    expect(card()?.dataset.aiUpdate).toBe("failed");
    await wheel(-10, 0, 9);
    await rest();
    expect(card()).toBeNull();
  });
});

it("goes on with the drag while a card only counts up", async () => {
  const { UpdateCard } = await import("./UpdateCard");
  const close = vi.fn();
  const count = (percent: number) => act(async () => root.render(createElement(UpdateCard, { about: "one", close: () => close(percent), children: createElement("p", { className: "font-semibold" }, `${percent}%`) })));
  await count(10);
  await drag(title(), [120, 0], { up: "" });
  await count(20);
  expect(card()!.style.translate).toBe("120px");
  await pointer("pointerup", document, [270, 700]);
  expect(close).toHaveBeenCalledExactlyOnceWith(20);
});

it("is at rest again when its element stays for a next card", async () => {
  const { UpdateCard } = await import("./UpdateCard");
  const close = vi.fn();
  await act(async () => root.render(createElement(UpdateCard, { about: "next", close, children: createElement("p", { className: "font-semibold" }, "Next") })));
  await drag(title(), [120, 0]);
  expect(close).toHaveBeenCalledTimes(1);
  expect(card()!.getAttribute("style") ?? "").toBe("");
});

describe("a new lower left card", () => {
  // the frame lives in UpdateCard.tsx alone, and each use says what its X does
  const wrong = (source: string) => /UPDATE_CARD\b|fixed bottom-4 left-4 z-50 w-\[300px\]/.test(source)
    || source.split("<UpdateCard").slice(1).some((use) => !/^[^>]*?\sclose=\{(?!undefined\})/.test(use));

  it("slides", () => {
    const dir = join(process.cwd(), "src/components");
    const files = readdirSync(dir).filter((name) => name.endsWith(".tsx") && name !== "UpdateCard.tsx");
    expect(files.filter((name) => wrong(readFileSync(join(dir, name), "utf8")))).toEqual([]);
  });

  it.each([
    "<div className={UPDATE_CARD}><button onClick={close}><X size={14} /></button></div>",
    "<UpdateCard close={undefined}><button onClick={close}><X size={14} /></button></UpdateCard>",
    '<UpdateCard data-new=""><button onClick={close}><X size={14} /></button></UpdateCard>',
  ])("is caught without its slide: %s", (source) => {
    expect(wrong(source)).toBe(true);
  });
});
