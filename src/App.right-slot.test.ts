// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import { closeShow, closeTab, paneTabs, showItem, showMap, showMedia, showTerminal, showTimeline, showWorkers, tabKey, takeTurn } from "@/lib/show-pane";
import { closeVerifyWatch } from "@/lib/verify-watch";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { SIDEBAR_COLLAPSED_KEY, SIDEBAR_WIDTH_KEY } from "@/lib/sidebar-preferences";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

vi.mock("../shared/live-verify", async importOriginal => ({ ...await importOriginal<typeof import("../shared/live-verify")>(), LIVE_VERIFY_V0: true }));

let host: HTMLDivElement;
let root: Root;
const card = { v: 1, runId: "run", owner: "b1", site: "localhost:5173/pricing", status: "completed", mode: "auto", decisionNonce: "nonce", offeredAt: Date.now(), replay: ["run"] };

const wait = (ms: number) => act(() => new Promise<void>(done => setTimeout(done, ms)));
async function until(found: () => Element | null | undefined) {
  for (let tries = 0; tries < 100 && !found(); tries++) await wait(20);
  return found();
}
const watchPanel = () => document.querySelector("aside[data-verify-watch]:not([data-closing])");
const detailsPanel = () => document.querySelector("[data-settings-panel]:not([data-closing])");
const inspectorPanel = () => [...document.querySelectorAll("aside[data-side-panel]:not([data-closing])")].find(aside => aside.textContent?.includes("Inspector"));
const botList = () => document.querySelector<HTMLElement>("aside[data-phone-drawer]")!;
const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!;
const pick = (id: string) => act(async () => document.querySelector<HTMLElement>(`[data-sidebar-row-id="${id}"] [role=button]`)!.click());

async function openWatch() {
  await act(async () => (await until(() => button("button[data-verify-watch]")) as HTMLButtonElement).click());
  expect(await until(watchPanel)).toBeTruthy();
}
async function openDetails() {
  await act(async () => button('button[aria-label="Open Scout\'s profile"]').click());
  expect(await until(detailsPanel)).toBeTruthy();
}
const closeDetails = (how: "x" | "esc") => act(async () => {
  if (how === "x") button('button[aria-label="Close Bot Details"]').click();
  else window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
});
async function openInspector() {
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true })));
  const option = await until(() => [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find(each => each.textContent?.includes("Open Inspector")));
  await act(async () => (option as HTMLButtonElement).click());
  expect(await until(inspectorPanel)).toBeTruthy();
}

beforeEach(() => {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({
    bots: [
      { id: "b1", threadId: "t1", name: "Scout", messages: [{ id: "m1", role: "bot", kind: "note", text: "", at: 1, verify: card }], modelSelection: { instanceId: "inst", model: "m" } },
      { id: "b2", threadId: "t2", name: "Juno", messages: [], modelSelection: { instanceId: "inst", model: "m" } },
    ],
    groups: [{ id: "g1", threadId: "gt1", name: "Crew", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, messages: [] }],
    selectedId: "b1",
  }));
  vi.stubGlobal("innerWidth", 1440);
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation(query => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : matchMedia(query));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  closeVerifyWatch();
  closeShow();
  for (const thread of ["t1", "t2", "gt1"]) for (const tab of paneTabs(thread)) closeTab(thread, tabKey(tab), null);
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mountNotice(signIn: boolean, busy = false) {
  class Events {
    static last: Events;
    onopen?: () => void;
    onmessage?: (event: MessageEvent) => void;
    constructor() { Events.last = this; }
    close() {}
  }
  vi.stubGlobal("EventSource", Events);
  const question = { id: "q", at: 1, role: "user", kind: "text", text: "Hi" };
  const tool = { name: "error: Provider detail", engineId: "claude", ok: false, ...(signIn ? { signIn } : { usageLimit: { resetsAt: null } }) };
  const error = { id: "error", at: 2, parentId: "q", role: "bot", kind: "activity", tool };
  const modelSelection = { instanceId: "claude", model: "opus" };
  const bot = { id: "b1", threadId: "t1", name: "Scout", modelSelection, messages: [question, error], activeLeafId: error.id, busy: false, activity: "idle" };
  const frame = <T extends { kind: string }>(data: T) => act(async () => Events.last.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) })));
  const cursor = () => busy ? "stream00:0" : "stream00:9";
  const snapshot = () => frame({ kind: "hello", resumed: false, cursor: cursor() });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/bots?messages=200"
    ? Response.json({ bots: [busy ? { ...bot, busy, activity: "working", messages: [question], activeLeafId: "q" } : bot], groups: [], cursor: cursor() })
    : new Promise<Response>(() => {})));
  await act(async () => root.render(createElement(App)));
  await act(async () => Events.last.onopen?.());
  await snapshot();
  await frame({ kind: "instances", instances: [{
    instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
    models: { default: "opus", options: [{ id: "opus", label: "Opus" }] },
    snapshot: { state: "available", authenticated: !signIn, authChecked: true },
  }] });
  const actions = () => [...host.querySelectorAll("button")].filter(b => signIn ? b.hasAttribute("data-sign-in") : b.textContent === "Retry");
  const check = () => {
    expect(host.querySelectorAll("[data-chat-notice]")).toHaveLength(1);
    expect(actions()).toHaveLength(1);
    expect(actions()[0].disabled).toBe(false);
  };
  const runtime = (type: string) => frame({ kind: "runtime", event: { type, threadId: "t1", turnId: "turn", createdAt: new Date().toISOString() } });
  return { actions, check, runtime, idle: () => { busy = false; return snapshot(); } };
}

describe.each(["Retry", "Sign in"])("chat notice for %s", (name) => {
  it("stays available beside Bot Details and Inspector", async () => {
    const { check, actions } = await mountNotice(name === "Sign in");
    check();
    await openDetails();
    expect.soft(actions()).toHaveLength(1);
    await openInspector();
    check();
    const writes = () => vi.mocked(fetch).mock.calls.filter(([url, init]) => init?.method === "POST" && /sign-in|messages/.test(String(url)));
    expect(writes()).toHaveLength(0);
    await act(async () => actions()[0].click());
    expect(writes().map(([url]) => url)).toEqual([name === "Retry" ? "/api/bots/b1/messages/q/edit" : "/api/instances/claude/sign-in"]);
  });

  it("returns once when an idle snapshot replaces a missed completion", async () => {
    const { actions, check, runtime, idle } = await mountNotice(name === "Sign in", true);
    await runtime("turn.started");
    expect(actions()).toHaveLength(0);
    await idle();
    check();
    await runtime("turn.started");
    expect(actions()).toHaveLength(0);
    await runtime("turn.completed");
    check();
    await act(async () => button('[data-chat-notice] [aria-label="Dismiss"]').click());
    await idle();
    expect(host.querySelector("[data-chat-notice]")).toBeNull();
    expect(actions()).toHaveLength(name === "Retry" ? 1 : 0);
  });
});

describe("right slot", () => {
  it("swipes through both Bot Details pages before reaching the first open phone tab", async () => {
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") || query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} }));
    showItem({ threadId: "t1", path: "notes.txt", kind: "text" });
    closeShow();
    await act(async () => root.render(createElement(App)));
    await openDetails();
    const swipe = async (target: Element, from: number, to: number) => {
      for (const [type, x] of [["touchstart", from], ["touchmove", to], ["touchend", to]] as const) {
        const event = new Event(type, { bubbles: true, cancelable: true });
        Object.defineProperty(event, "touches", { value: type === "touchend" ? [] : [{ clientX: x, clientY: 300 }] });
        await act(async () => { target.dispatchEvent(event); });
      }
    };
    const inner = () => detailsPanel()?.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
    await swipe(detailsPanel()!, 310, 80);
    expect(inner()).toBe("Memory");
    expect(watchPanel()?.querySelector(".show-frame[data-kept]")?.getAttribute("data-kept")).toBe("1");
    await swipe(detailsPanel()!, 310, 80);
    expect(watchPanel()?.querySelector('.show-pane-tabs [aria-selected="true"]')?.textContent).toBe("notes.txt");
    await swipe(watchPanel()!.querySelector(".show-frame")!, 80, 310);
    expect(detailsPanel()).toBeNull();
    expect(watchPanel()).toBeNull();
    await openDetails();
    await swipe(detailsPanel()!, 310, 80);
    expect(inner()).toBe("Memory");
    await swipe(detailsPanel()!, 80, 310);
    expect(inner()).toBe("Settings");
    await swipe(detailsPanel()!, 80, 310);
    expect(detailsPanel()).toBeNull();
    expect(watchPanel()).toBeNull();
    expect(paneTabs("t1")).toHaveLength(1);
  });

  it.each([false, true])("keeps the unsaved project folder while turning the phone, earlier save pending %s", async (saving) => {
    const screen = Object.assign(new EventTarget(), { matches: true });
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("matchMedia", (query: string) => query.includes("max-width") ? screen : { matches: query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} });
    showItem({ threadId: "t1", path: "notes.txt", kind: "text" });
    closeShow();
    await act(async () => root.render(createElement(App)));
    await openDetails();
    const folder = () => detailsPanel()?.querySelector<HTMLInputElement>('input[aria-label="Project Folder"]');
    const type = async (value: string) => {
      const input = folder()!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      expect(folder()?.value).toBe(value);
    };
    const turn = async (phone: boolean) => {
      vi.stubGlobal("innerWidth", phone ? 390 : 844);
      screen.matches = phone;
      await act(async () => { screen.dispatchEvent(new Event("change")); });
      await until(folder);
      expect(Boolean(watchPanel())).toBe(phone);
    };
    await until(folder);
    await type("C:/draft");
    let finish!: (response: Response) => void;
    if (saving) {
      vi.mocked(fetch).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await act(async () => { folder()!.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    }
    await turn(false);
    expect(folder()?.value).toBe("C:/draft");
    await type("C:/draft/edit");
    await turn(true);
    expect(folder()?.value).toBe("C:/draft/edit");
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(saving ? 1 : 0);
    if (saving) {
      await act(async () => finish(Response.json({})));
      expect(folder()?.value).toBe("C:/draft/edit");
    }
  });

  it("opening one panel closes whichever is open", async () => {
    await act(async () => root.render(createElement(App)));
    await openWatch();
    await openDetails();
    expect(watchPanel()).toBeNull();
    await openWatch();
    expect(detailsPanel()).toBeNull();
    await openInspector();
    expect(watchPanel()).toBeNull();
    await openDetails();
    expect(inspectorPanel()).toBeUndefined();
  });

  it.each(["show", "details", "room"] as const)("the header's pane toggle still opens and closes the pane with %s open", async (open) => {
    if (open === "room") localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(SNAPSHOT_CACHE_KEY)!), selectedId: "g1" }));
    await act(async () => root.render(createElement(App)));
    const toggle = () => button("button[data-show-pane-button]");
    const press = async () => { await act(async () => toggle().click()); await wait(PRESENCE_EXIT_MS + 40); };
    if (open === "show") await press();
    else if (open === "room") {
      await until(() => button('button[aria-label="Crew, Open group details"]'));
      await act(async () => button('button[aria-label="Crew, Open group details"]').click());
    }
    else await openDetails();
    expect(await until(() => document.querySelector("aside[data-side-panel]:not([data-closing])"))).toBeTruthy();
    if (open !== "show") {
      expect(toggle().getAttribute("aria-pressed")).toBe("false");
      await press();
      expect(document.querySelector("[data-settings-panel], [data-room-details]")).toBeNull();
      expect(watchPanel()).toBeTruthy();
    }
    expect(toggle().getAttribute("aria-pressed")).toBe("true");
    await press();
    expect(watchPanel()).toBeNull();
    expect(document.querySelector("aside[data-side-panel]")).toBeNull();
    expect(toggle().getAttribute("aria-pressed")).toBe("false");
    await press();
    expect(watchPanel()).toBeTruthy();
  });

  it("ends a waiting tap's turn in the desktop app when Bot Details, the Inspector or another chat opens", async () => {
    vi.stubGlobal("ogb", {});
    await act(async () => root.render(createElement(App)));
    await until(() => button("button[data-show-pane-button]"));
    for (const goOn of [openDetails, openInspector, () => pick("b2")]) {
      const here = takeTurn();
      await wait(0);
      expect(here()).toBe(true);
      await goOn();
      expect(here()).toBe(false);
    }
  });

  it("the checker docks as the pane's Check tab, and Show keeps its file", async () => {
    await act(async () => root.render(createElement(App)));
    await act(async () => showItem({ threadId: "t1", path: "C:\\w\\a.png", kind: "image" }));
    await openWatch();
    const tabs = () => [...document.querySelectorAll("[data-pane-tab] [role=tab]")].map(tab => `${tab.textContent}${tab.getAttribute("aria-selected") === "true" ? "*" : ""}`);
    expect(tabs()).toEqual(["a.png", "Check*"]);
    const img = document.querySelector(".show-pane img");
    expect(img).toBeTruthy();
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("[data-pane-tab] [role=tab]")].find((tab) => tab.textContent === "a.png")!.click());
    expect(tabs()).toEqual(["a.png*", "Check"]);
    expect(document.querySelector(".show-pane img")).toBe(img);
    expect(document.querySelector(".show-pane .verify-watch-url")).toBeTruthy();
  });

  it("has no Check tab in a chat with no check", async () => {
    await act(async () => root.render(createElement(App)));
    await pick("b2");
    await act(async () => (await until(() => button("button[data-show-pane-button]")) as HTMLButtonElement).click());
    await until(watchPanel);
    expect([...document.querySelectorAll("[data-pane-tab] [role=tab]")].map(tab => tab.textContent)).toEqual([]);
    expect(document.querySelector('[data-pane-tools] [data-pane-tool="check"]')?.getAttribute("aria-disabled")).toBe("true");
  });

  it("picking another bot closes the slot but the pane follows, and the same bot again keeps it", async () => {
    await act(async () => root.render(createElement(App)));
    await openDetails();
    await pick("b1");
    expect(detailsPanel()).toBeTruthy();
    await pick("b2");
    await wait(PRESENCE_EXIT_MS + 40);
    expect(detailsPanel()).toBeNull();
    await pick("b1");
    await openInspector();
    await pick("b2");
    await wait(PRESENCE_EXIT_MS + 40);
    expect(inspectorPanel()).toBeUndefined();
    await pick("b1");
    await openWatch();
    await pick("b2");
    await pick("b1");
    await wait(PRESENCE_EXIT_MS + 40);
    expect(watchPanel()).toBeTruthy();
  });

  it.each([
    ["workers", () => showWorkers("t1"), "x"],
    ["map", () => showMap("t1"), "esc"],
    ["timeline", () => showTimeline("t1"), "x"],
    ["media", () => showMedia("t1"), "esc"],
    ["check", openWatch, "x"],
    ["show", () => showItem({ threadId: "t1", path: "C:\\w\\a.png", kind: "image" }), "esc"],
  ] as const)("closing Bot Details brings the pane back on %s at its width", async (tab, open, how) => {
    localStorage.setItem("omb-pane-width", "520");
    await act(async () => root.render(createElement(App)));
    await until(() => button("button[data-show-pane-button]"));
    await act(async () => open());
    expect(await until(() => document.querySelector(`aside[data-verify-watch][data-tab="${tab}"]`))).toBeTruthy();
    await openDetails();
    expect(watchPanel()).toBeNull();
    await closeDetails(how);
    expect(detailsPanel()).toBeNull();
    expect(watchPanel()?.getAttribute("data-tab")).toBe(tab);
    expect((watchPanel() as HTMLElement).style.getPropertyValue("--pane-width")).toBe("520px");
  });

  it.each([["workers", showWorkers], ["terminal", showTerminal]] as const)("closing Bot Details brings nothing back on %s after the chat changed, another panel took the slot, or the pane was shut first", async (_tab, open) => {
    await act(async () => root.render(createElement(App)));
    await until(() => button("button[data-show-pane-button]"));
    await act(async () => open("t1"));
    await openDetails();
    await pick("b2");
    await wait(PRESENCE_EXIT_MS + 40);
    expect([detailsPanel(), watchPanel()]).toEqual([null, null]);
    await pick("b1");
    expect(watchPanel()).toBeNull();

    await act(async () => open("t1"));
    await openDetails();
    await openInspector();
    await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await wait(PRESENCE_EXIT_MS + 40);
    expect(inspectorPanel()).toBeUndefined();
    await openDetails();
    await closeDetails("x");
    expect(watchPanel()).toBeNull();

    await act(async () => open("t1"));
    await openDetails();
    await act(async () => showMap("t1"));
    expect(detailsPanel()).toBeNull();
    await act(async () => closeShow());
    await openDetails();
    await closeDetails("esc");
    expect(watchPanel()).toBeNull();

    await act(async () => open("t1"));
    await openDetails();
    await act(async () => button('button[aria-label="Search bots and messages"]').click());
    await wait(PRESENCE_EXIT_MS + 40);
    expect([detailsPanel(), watchPanel()]).toEqual([null, null]);
  });

  it("folds the bot list to faces while open and restores its width on close", async () => {
    localStorage.setItem(SIDEBAR_WIDTH_KEY, "300");
    await act(async () => root.render(createElement(App)));
    expect(botList().style.width).toBe("300px");
    await openWatch();
    expect(botList().style.width).toBe("64px");
    await openDetails();
    expect(botList().style.width).toBe("64px");
    await act(async () => button('button[aria-label="Close Bot Details"]').click());
    await wait(PRESENCE_EXIT_MS + 40);
    expect(watchPanel()).toBeTruthy();
    expect(botList().style.width).toBe("64px");
    await act(async () => button("button[data-show-pane-button]").click());
    await wait(PRESENCE_EXIT_MS + 40);
    expect(botList().style.width).toBe("300px");
    expect(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBeNull();
  });

  it("search on the folded list closes the slot and opens search", async () => {
    await act(async () => root.render(createElement(App)));
    await openDetails();
    await act(async () => button('button[aria-label="Search bots and messages"]').click());
    await wait(PRESENCE_EXIT_MS + 40);
    expect(detailsPanel()).toBeNull();
    expect(document.querySelector('input[aria-label="Search bots and messages"]')).toBeTruthy();
  });

  it("keeps a bot list the user collapsed collapsed after the slot closes", async () => {
    localStorage.setItem(SIDEBAR_COLLAPSED_KEY, "1");
    await act(async () => root.render(createElement(App)));
    expect(botList().style.width).toBe("64px");
    await openDetails();
    await act(async () => button('button[aria-label="Close Bot Details"]').click());
    await wait(PRESENCE_EXIT_MS + 40);
    expect(botList().style.width).toBe("64px");
    expect(localStorage.getItem(SIDEBAR_COLLAPSED_KEY)).toBe("1");
  });
});
