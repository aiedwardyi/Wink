import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const dispatch = vi.fn();

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    api: vi.fn(async () => ({})),
    useStoreSelect: (select: (state: unknown) => unknown) => select({ bots: [], groups: [] }),
    useStore: () => ({
      state: {
        acceptedSends: {},
        bots: [],
        composerFocusBotId: null,
        instances: [],
        pendingQueued: {},
      },
      dispatch,
    }),
  };
});

import { Composer } from "./Composer";
import { SoundPill } from "./LiveCallBar";
import type { Bot, Group } from "@/state/store";
import { applyLocale } from "@/lib/i18n";

const bot: Bot = {
  id: "stopper", threadId: "stopper-thread", name: "Stopper", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: true, activity: "working",
  modelSelection: { instanceId: "claude", model: "claude" },
};

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.clearAllMocks();
});

async function mount(subject: Bot, extra?: { onCall?: () => void }) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(Composer, { bot: subject, ...extra })));
}

const stopButton = () => {
  const button = host!.querySelector('button[aria-label="Stop this turn"]');
  if (!(button instanceof HTMLElement)) throw new Error("stop button did not render");
  return button;
};

const interrupts = () => dispatch.mock.calls.filter(([action]) => action.type === "interrupt");

/** What a finger hits of a 32px button, and how far that reaches past each side. */
const touchArea = (selector: string) => {
  const { className } = host!.querySelector(selector)!;
  const past = (...sides: string[]) => 4 * Number(sides.map((side) => className.match(new RegExp(`pointer-coarse:after:-${side}-([\\d.]+)`))?.[1]).find(Boolean) ?? 0);
  const [left, right, up, down] = [past("left", "inset-x", "inset"), past("right", "inset-x", "inset"), past("top", "inset"), past("bottom", "inset")];
  return { left, right, up, width: 32 + left + right, height: 32 + up + down };
};

const type = async (text: string) => {
  const input = host!.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("composer stop", () => {
  it("looks like a filled stop button", async () => {
    await mount(bot);
    expect(stopButton().className).toEqual(expect.stringContaining("bg-ink text-app"));
  });

  it("keeps Call after Stop in the empty corner while busy", async () => {
    const onCall = vi.fn();
    await mount(bot, { onCall });
    const call = host!.querySelector('button[aria-label="Call Stopper"]');
    if (!(call instanceof HTMLElement)) throw new Error("call button did not render");
    expect(stopButton().compareDocumentPosition(call) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => call.click());
    expect(onCall).toHaveBeenCalledTimes(1);
    expect(interrupts()).toHaveLength(0);
  });

  it("hides Call once there is text while busy", async () => {
    await mount(bot, { onCall: vi.fn() });
    const input = host!.querySelector("textarea")!;
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(input, "hi");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(stopButton()).not.toBeNull();
    expect(host!.querySelector('button[aria-label="Call Stopper"]')).toBeNull();
  });

  it("gives Attach, Stop and Send 44px for a finger, none of it over the draft, and parts Stop from Send in the middle of their gap", async () => {
    await mount(bot);
    await type("hi");
    const [attach, stop, send] = [".col-start-1 button", "[data-orbit-composer-stop]", "button.bg-accent"].map(touchArea);
    for (const { up, width, height } of [attach, stop, send]) expect([up, width, height]).toEqual([0, 44, 44]);
    expect(stopButton().parentElement!.className).toMatch(/\bmt-1\b.*\bgap-1\b/);
    expect([stop.right, send.left]).toEqual([2, 2]);
    expect(host!.querySelector("button.bg-accent")!.classList).not.toContain("relative");
  });

  it("marks Stop for skin styling without changing its size or labels", async () => {
    await mount(bot);
    expect(stopButton().getAttribute("data-orbit-composer-stop")).toBe("");
    expect(stopButton().className).toContain("size-8");
    expect(stopButton().getAttribute("title")).toBe("Stop");
    expect(stopButton().querySelector("svg")?.classList.contains("fill-current")).toBe(true);
  });

  it("shows stopping at once and sends one interrupt for repeat clicks", async () => {
    await mount(bot);
    for (let i = 0; i < 5; i++) await act(async () => stopButton().click());
    expect(interrupts()).toHaveLength(1);
    expect(stopButton().getAttribute("aria-busy")).toBe("true");
  });

  it("keeps Stop live when the turn is still running after the interrupt settles", async () => {
    await mount(bot);
    await act(async () => stopButton().click());
    await act(async () => interrupts()[0]![0].onSettled());
    expect(stopButton().getAttribute("aria-busy")).toBe("false");
    await act(async () => stopButton().click());
    expect(interrupts()).toHaveLength(2);
  });
});

describe("a quick second press on Send", () => {
  const sendButton = () => host!.querySelector<HTMLElement>('button.bg-accent:not([aria-label^="Call"])')!;
  const callButton = () => host!.querySelector<HTMLElement>('button[aria-label="Call Stopper"]')!;
  const fire = async (el: Element, event: Event, at: number, more = {}) => {
    for (const [key, value] of Object.entries({ timeStamp: at, ...more })) Object.defineProperty(event, key, { value });
    await act(async () => { el.dispatchEvent(event); });
  };
  const click = (el: Element, at: number, detail = 1, x = 350) => fire(el, new MouseEvent("click", { bubbles: true, cancelable: true, detail, clientX: x, clientY: 780 }), at);
  /** An iPhone's tap: whatever came before, its click counts as a first one. */
  const tap = async (el: Element, at: number, x = 350) => {
    await fire(el, new Event("touchstart", { bubbles: true }), at, { touches: [{ clientX: x, clientY: 780 }] });
    await fire(el, new Event("touchend", { bubbles: true }), at + 60, { touches: [] });
    await click(el, at + 60, 1, x);
  };

  it("leaves the turn running on the phone, and a Stop that is meant still stops it", async () => {
    await mount(bot);
    await type("hi");
    await tap(sendButton(), 1000);
    await tap(stopButton(), 1250);
    await tap(stopButton(), 1700, 360);
    expect(interrupts()).toHaveLength(0);
    await tap(stopButton(), 2300);
    expect(interrupts()).toHaveLength(1);
  });

  it("starts no call on the phone, and a Call that is meant still calls", async () => {
    const onCall = vi.fn();
    await mount({ ...bot, busy: false, activity: "idle" }, { onCall });
    await type("hi");
    await tap(sendButton(), 1000);
    await tap(callButton(), 1250);
    expect(onCall).not.toHaveBeenCalled();
    await tap(callButton(), 1900);
    expect(onCall).toHaveBeenCalledTimes(1);
  });

  it("starts no call from a double click with the mouse", async () => {
    const onCall = vi.fn();
    await mount({ ...bot, busy: false, activity: "idle" }, { onCall });
    await type("hi");
    await click(sendButton(), 1000);
    await click(callButton(), 1150, 2);
    expect(onCall).not.toHaveBeenCalled();
    await click(callButton(), 1200);
    expect(onCall).toHaveBeenCalledTimes(1);
  });

  it("takes a quick tap beside the spot, and one on a Send that is back", async () => {
    await mount(bot);
    await type("hi");
    await tap(sendButton(), 1000);
    await type("more");
    const before = dispatch.mock.calls.length;
    await tap(sendButton(), 1250);
    expect(dispatch.mock.calls.length).toBeGreaterThan(before);
    await tap(stopButton(), 1500, 60);
    expect(interrupts()).toHaveLength(1);
  });
});

describe("composer stop on a call", () => {
  it("keeps Stop reachable on the far side from End while a call is on", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(Composer, { bot, call: () => createElement("div", { className: "col-start-2 row-start-3" }, createElement("button", { "aria-label": "End call" })) })));
    const end = host.querySelector('button[aria-label="End call"]')!;
    expect(end).not.toBeNull();
    expect(stopButton().className).toEqual(expect.stringContaining("bg-ink text-app"));
    expect(stopButton().parentElement!.className).toContain("col-start-1");
    expect(stopButton().compareDocumentPosition(end) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await type("hi");
    const [attach, stop, send] = [".col-start-1 button", "[data-orbit-composer-stop]", "button.bg-accent"].map(touchArea);
    expect(send.left, "End stands 2px from Send on a 320px phone").toBe(2);
    expect([attach.right, stop.left, stop.right, stop.width, stop.height]).toEqual([2, 2, 10, 44, 44]);
    await act(async () => stopButton().click());
    expect(interrupts()).toHaveLength(1);
  });

  it.each([true, false])("gives Stop no finger area past its own 32px beside the sound pill, and only there: pill %s", async (blocked) => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(Composer, { bot, call: () => blocked ? createElement(SoundPill, { bot, live: {} as never }) : createElement("p") })));
    const beside = [...stopButton().className.matchAll(/in-\[(\S+)\]:pointer-coarse:(\S+)/g)];
    expect(beside.map(([, , rule]) => rule)).toEqual(["static", "after:hidden"]);
    expect(beside.map(([, within]) => Boolean(stopButton().closest(within!)))).toEqual([blocked, blocked]);
  });

  it("shows no Stop on a call once the bot is idle", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(Composer, { bot: { ...bot, busy: false, activity: "idle" }, call: () => createElement("button", { "aria-label": "End call" }) })));
    expect(host.querySelector('button[aria-label="Stop this turn"]')).toBeNull();
  });
});

describe("composer stop on a bot handoff", () => {
  const room = { id: "g1", threadId: "g1-thread", name: "Team", memberIds: [], messages: [], hosted: { roomId: "r1" }, working: false } as unknown as Group;

  async function mountRoom(group: Group) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(Composer, { group, members: [] })));
  }

  afterEach(() => applyLocale("en"));

  it.each([
    ["en", "Bots are working it out · turn 3"],
    ["ko", "봇끼리 맞추는 중 · 3턴"],
  ] as const)("shows the %s strip with a room Stop while no host bot works", async (locale, text) => {
    applyLocale(locale);
    await mountRoom({ ...room, botChain: 3 });
    const strip = host!.querySelector<HTMLElement>("[data-bot-chain]")!;
    expect(strip.textContent).toBe(text);
    expect(strip.className).toContain("text-[12px]");
    await act(async () => host!.querySelector<HTMLElement>("[data-orbit-composer-stop]")!.click());
    expect(dispatch.mock.calls.map(([action]) => action)).toContainEqual({ type: "interruptGroup", groupId: "g1" });
  });

  it("keeps a room Stop, and Send, while a turn only waits for its bot", async () => {
    await mountRoom({ ...room, stoppable: true });
    await act(async () => host!.querySelector<HTMLElement>("[data-orbit-composer-stop]")!.click());
    expect(dispatch.mock.calls.map(([action]) => action)).toContainEqual({ type: "interruptGroup", groupId: "g1" });
  });

  it("shows no strip or Stop once the handoff ends", async () => {
    await mountRoom(room);
    expect(host!.querySelector("[data-bot-chain]")).toBeNull();
    expect(host!.querySelector("[data-orbit-composer-stop]")).toBeNull();
  });
});
