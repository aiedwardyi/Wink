// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MOTION_MODERATE_MS } from "@/lib/motion";
import { PRESENCE_EXIT_MS } from "@/lib/use-presence";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

vi.mock("../shared/live-verify", async importOriginal => ({ ...await importOriginal<typeof import("../shared/live-verify")>(), LIVE_VERIFY_V0: true }));
vi.mock("pdfjs-dist", () => ({ GlobalWorkerOptions: {}, getDocument: () => ({ promise: new Promise(() => {}), destroy() {} }) }));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.min.mjs" }));

let App: typeof import("./App").default;
let pane: typeof import("@/lib/show-pane");
let watch: typeof import("@/lib/verify-watch");
let host: HTMLDivElement;
let root: Root;
const card = { v: 1, runId: "run", owner: "b1", site: "localhost:5173/pricing", status: "completed", mode: "auto", decisionNonce: "nonce", offeredAt: Date.now(), replay: ["run"] };
const chats = {
  bots: [
    { id: "b1", threadId: "t1", name: "Scout", messages: [{ id: "m1", role: "bot", kind: "note", text: "", at: 1, verify: card }], modelSelection: { instanceId: "inst", model: "m" } },
    { id: "b2", threadId: "t2", name: "Juno", messages: [{ id: "m2", role: "bot", kind: "text", text: "Seeds are in", at: 1 }], modelSelection: { instanceId: "inst", model: "m" } },
  ],
  groups: [{ id: "g1", threadId: "gt1", name: "Crew", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, messages: [] }],
};

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();

  constructor() {
    FakeEventSource.last = this;
  }
}

async function until<T>(found: () => T) {
  for (let tries = 0; tries < 100 && !found(); tries++) await act(() => new Promise<void>(done => setTimeout(done, 20)));
  return found();
}
const watchPanel = () => document.querySelector<HTMLElement>("aside[data-verify-watch]:not([data-closing])");
const onTab = (tab: string) => until(() => watchPanel()?.dataset.tab === tab ? watchPanel() : null);
const openTab = () => watchPanel()?.querySelector("[data-pane-tab][data-selected]")?.getAttribute("data-pane-tab");
const toolRows = () => [...watchPanel()?.querySelectorAll<HTMLButtonElement>("[data-pane-tools] [data-pane-tool]") ?? []];
const pick = (id: string) => act(async () => document.querySelector<HTMLElement>(`[data-sidebar-row-id="${id}"] [role=button]`)!.click());
const live = (frame: unknown) => act(async () => FakeEventSource.last!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }));

async function toggle() {
  const button = await until(() => document.querySelector<HTMLButtonElement>("button[data-show-pane-button]"));
  await act(async () => button!.click());
}

beforeEach(async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ ...chats, selectedId: "b1" }));
  vi.stubGlobal("innerWidth", 1440);
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation(query => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : matchMedia(query));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
  // The pane store keeps tabs and picks in memory too, so every test loads a fresh app.
  vi.resetModules();
  ({ default: App } = await import("./App"));
  pane = await import("@/lib/show-pane");
  watch = await import("@/lib/verify-watch");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  watch.closeVerifyWatch();
  pane.closeShow();
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("side pane", () => {
  it("stays open when Escape clears the sidebar search and closes on the next Escape", async () => {
    await act(async () => root.render(createElement(App)));
    const search = host.querySelector<HTMLInputElement>("[data-sidebar-search] input")!;
    const escape = () => act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    await act(async () => {
      search.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      search.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "Sc");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      search.dispatchEvent(new KeyboardEvent("keydown", { key: "p", code: "KeyP", altKey: true, bubbles: true, cancelable: true }));
      await vi.dynamicImportSettled();
    });
    await vi.waitFor(() => expect(openTab()).toBe("media"));
    expect(search.isConnected).toBe(true);
    await escape();
    expect(search.value).toBe("");
    expect(openTab()).toBe("media");
    await escape();
    expect(Boolean(watchPanel())).toBe(false);
  });

  it("stays open across a bot hop and shows that chat's own tabs", async () => {
    await act(async () => root.render(createElement(App)));
    await act(async () => pane.showMedia("t1"));
    expect(await onTab("media")).toBeTruthy();
    await pick("b2");
    expect(await until(() => watchPanel()?.querySelector("[data-pane-tools]"))).toBeTruthy();
    expect(watchPanel()?.querySelector("[data-pane-tab]")).toBeNull();
    await pick("b1");
    expect(await onTab("media")).toBeTruthy();
    expect(openTab()).toBe("media");
  });

  it.each([
    ["New group", "group-wizard-title", async () => {
      for (const button of ['[aria-label="New or share"]', "[data-new-menu] button:nth-child(2)"]) await act(async () => document.querySelector<HTMLElement>(button)!.click());
    }],
    ["Settings", "app-settings-title", async () => { await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "u", code: "KeyU", altKey: true, bubbles: true, cancelable: true })); }); }],
  ] as const)("stays open when Escape closes %s", async (_name, title, openIt) => {
    await act(async () => root.render(createElement(App)));
    await act(async () => pane.showMedia("t1"));
    expect(await onTab("media")).toBeTruthy();
    await openIt();
    const dialog = () => document.querySelector(`[aria-modal="true"][aria-labelledby="${title}"]`);
    expect(await until(() => dialog()?.contains(document.activeElement))).toBe(true);
    const escape = () => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await escape();
    expect(dialog()).toBeNull();
    expect(watchPanel()).toBeTruthy();
    await escape();
    expect(watchPanel()).toBeNull();
  });

  it.each([
    ["a bot's menu", '[data-sidebar-row-id="b1"] [role=button]', "Mark as Unread"],
    ["a message's menu", '[data-mid="m2"] p', "Reply"],
  ])("stays open when Escape closes %s", async (_name, on, item) => {
    await act(async () => root.render(createElement(App)));
    await pick("b2");
    await act(async () => pane.showMedia("t2"));
    expect(await onTab("media")).toBeTruthy();
    const menu = () => [...document.querySelectorAll("button")].some((each) => each.textContent === item && !each.closest("[data-closing]"));
    await act(async () => document.querySelector(on)!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    expect(await until(menu)).toBe(true);
    const escape = () => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    await escape();
    expect(menu()).toBe(false);
    expect(Boolean(watchPanel())).toBe(true);
    await escape();
    expect(Boolean(watchPanel())).toBe(false);
  });

  it("draws the pane again for its own chat only, not for a line in another one", async () => {
    let drawn = 0;
    vi.doMock("@/components/TimelinePane", () => ({ TimelinePane: () => { drawn++; return null; } }));
    try {
      vi.stubGlobal("EventSource", FakeEventSource);
      vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).startsWith("/api/bots") ? Response.json({ ...chats, computerControl: {} }) : new Promise<Response>(() => {})));
      vi.resetModules();
      ({ default: App } = await import("./App"));
      pane = await import("@/lib/show-pane");
      watch = await import("@/lib/verify-watch");
      await act(async () => root.render(createElement(App)));
      await until(() => FakeEventSource.last?.onmessage);
      await live({ kind: "hello", resumed: false, cursor: "s:0" });
      await act(async () => pane.showTimeline("t1"));
      expect(await onTab("timeline")).toBeTruthy();
      await until(() => drawn);
      await act(async () => vi.dynamicImportSettled());
      const say = (threadId: string, id: string) => live({ kind: "message", threadId, message: { id, at: 2, role: "bot", kind: "text", text: id } });
      drawn = 0;
      await say("t2", "elsewhere");
      expect(drawn).toBe(0);
      await say("t1", "here");
      expect(drawn).toBeGreaterThan(0);
    } finally {
      vi.doUnmock("@/components/TimelinePane");
    }
  });

  it("keeps each chat's last tab across hops, and the header toggle reopens a chat on it", async () => {
    await act(async () => root.render(createElement(App)));
    await act(async () => pane.showMap("t1"));
    expect(await onTab("map")).toBeTruthy();
    await pick("b2");
    expect(await onTab("tools")).toBeTruthy();
    await act(async () => pane.showTimeline("t2"));
    expect(await onTab("timeline")).toBeTruthy();
    await pick("b1");
    expect(await onTab("map")).toBeTruthy();
    expect(openTab()).toBe("map");
    await pick("b2");
    expect(await onTab("timeline")).toBeTruthy();
    expect(openTab()).toBe("timeline");
    await toggle();
    expect(await until(() => !watchPanel())).toBe(true);
    await toggle();
    expect(await onTab("timeline")).toBeTruthy();
    await toggle();
    expect(await until(() => !watchPanel())).toBe(true);
    await pick("b1");
    expect(watchPanel()).toBeNull();
    await toggle();
    expect(await onTab("map")).toBeTruthy();
    expect(openTab()).toBe("map");
  });

  it.each([["W", "workers"], ["P", "media"], ["K", "check"], ["C", "map"], ["L", "timeline"]] as const)("Alt+%s opens %s as the open tab", async (key, tool) => {
    await act(async () => root.render(createElement(App)));
    await until(() => document.querySelector("button[data-show-pane-button]"));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { code: `Key${key}`, altKey: true, bubbles: true, cancelable: true })); });
    expect(await onTab(tool)).toBeTruthy();
    expect(openTab()).toBe(tool);
  });

  it.each([["W", "workers"], ["P", "media"]] as const)("Alt+%s counts one pane.key for %s", async (key, tool) => {
    const usage = await import("@/lib/usage-stats");
    const track = vi.spyOn(usage, "trackFeature").mockImplementation(() => {});
    await act(async () => root.render(createElement(App)));
    await until(() => document.querySelector("button[data-show-pane-button]"));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { code: `Key${key}`, altKey: true, bubbles: true, cancelable: true })); });
    expect(track.mock.calls.filter(([name]) => name === "pane.key")).toEqual([["pane.key", { kind: tool }]]);
  });

  const altKey = (key: string) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { code: `Key${key}`, altKey: true, bubbles: true, cancelable: true })); });
  const shut = () => until(() => !watchPanel());
  const toggles = async (key: string, tool: "workers" | "media" | "check" | "map" | "timeline") => {
    const group = JSON.parse(localStorage.getItem(SNAPSHOT_CACHE_KEY)!).selectedId === "g1";
    const tab = (each: string) => (group && each === "workers" ? "people" : each);
    await until(() => document.querySelector("button[data-show-pane-button]"));
    await altKey(key);
    expect(await onTab(tab(tool))).toBeTruthy();
    await altKey(key);
    expect(await shut()).toBe(true);
    const thread = group ? "gt1" : "t1";
    await act(async () => { pane.closeTab(thread, tool, null); pane.closeShow(); });
    await act(async () => tool === "media" ? pane.showWorkers(thread) : pane.showMedia(thread));
    expect(await onTab(tab(tool === "media" ? "workers" : "media"))).toBeTruthy();
    expect(pane.paneTabs(thread)).not.toContain(tool);
    await altKey(key);
    expect(await onTab(tab(tool))).toBeTruthy();
    if (group && tool === "workers") expect(watchPanel()?.querySelector("[data-pane-people][data-selected]")).toBeTruthy();
    else expect(openTab()).toBe(tool);
    expect(pane.paneTabs(thread)).toContain(tool);
    await altKey(key);
    expect(await shut()).toBe(true);
  };

  it.each([["W", "workers"], ["P", "media"], ["K", "check"], ["C", "map"], ["L", "timeline"]] as const)("Alt+%s opens %s, switches to it and shuts the pane from it", async (key, tool) => {
    await act(async () => root.render(createElement(App)));
    await toggles(key, tool);
  });

  it.each([["W", "workers"], ["P", "media"], ["K", "check"]] as const)("Alt+%s toggles %s in a group", async (key, tool) => {
    const launch = { id: "l1", at: 1, role: "bot", kind: "launch", text: "Launched WORK\nLabel: WORK | Opus 5.5 | high\nWorking folder: C:\\repo\nSession: aaaaaaaa-1" };
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ ...chats, groups: [{ ...chats.groups[0], messages: [launch, ...chats.bots[0].messages] }], selectedId: "g1" }));
    await act(async () => root.render(createElement(App)));
    await toggles(key, tool);
  });

  it("a grayed Check's Alt+K does nothing, with the pane shut or on another tab", async () => {
    await act(async () => root.render(createElement(App)));
    await pick("b2");
    await altKey("K");
    expect(watchPanel()).toBeNull();
    await altKey("P");
    expect(await onTab("media")).toBeTruthy();
    await altKey("K");
    expect(openTab()).toBe("media");
    expect(pane.paneTabs("t2")).toEqual(["media"]);
  });

  it("Alt+K reopens a checker that shut itself instead of closing an unseen pane", async () => {
    await act(async () => root.render(createElement(App)));
    await until(() => document.querySelector("button[data-show-pane-button]"));
    await altKey("K");
    expect(await onTab("check")).toBeTruthy();
    await act(async () => watch.closeVerifyWatch());
    expect(await shut()).toBe(true);
    await altKey("K");
    expect(await onTab("check")).toBeTruthy();
  });

  it.each([["W", "workers"], ["P", "media"]] as const)("Alt+%s closing from inside the pane hands focus to the pane button", async (key, tool) => {
    await act(async () => root.render(createElement(App)));
    await until(() => document.querySelector("button[data-show-pane-button]"));
    await altKey(key);
    expect(await onTab(tool)).toBeTruthy();
    await act(async () => watchPanel()!.querySelector<HTMLButtonElement>("[data-pane-add]")!.focus());
    await altKey(key);
    expect(await shut()).toBe(true);
    expect(document.activeElement).toBe(document.querySelector("button[data-show-pane-button]"));
  });

  it("going back to a chat shows the tab left open there, not a file opened before it", async () => {
    await act(async () => root.render(createElement(App)));
    await act(async () => pane.showItem({ threadId: "t1", path: "C:\\work\\plan.pdf", kind: "pdf" }));
    await act(async () => pane.showMedia("t1"));
    expect(await onTab("media")).toBeTruthy();
    await pick("b2");
    expect(await onTab("tools")).toBeTruthy();
    await pick("b1");
    expect(await onTab("media")).toBeTruthy();
    expect(openTab()).toBe("media");
  });

  it("a pane with only Check open comes back to its chat on Check", async () => {
    await act(async () => root.render(createElement(App)));
    await until(() => document.querySelector("button[data-show-pane-button]"));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyK", altKey: true, bubbles: true, cancelable: true })); });
    expect(await onTab("check")).toBeTruthy();
    expect(pane.paneTabs("t1")).toEqual(["check"]);
    await pick("b2");
    expect(await onTab("tools")).toBeTruthy();
    await pick("b1");
    expect(await onTab("check")).toBeTruthy();
    expect(openTab()).toBe("check");
    expect(watchPanel()?.querySelector("[data-pane-tools]")).toBeNull();
  });

  const press = async (target: Element, key: string) => {
    const event = new KeyboardEvent("keydown", { code: `Key${key}`, altKey: true, bubbles: true, cancelable: true });
    await act(async () => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };

  it.each([["P", "media"], ["C", "map"], ["K", "check"], ["L", "timeline"]] as const)("Alt+%s opens and shuts %s from the chat box, as Alt+W does", async (key, tool) => {
    await act(async () => root.render(createElement(App)));
    const composer = (await until(() => document.querySelector<HTMLTextAreaElement>("textarea[data-orbit-composer]")))!;
    await act(async () => composer.focus());
    expect(await press(composer, key)).toBe(true);
    expect(await onTab(tool)).toBeTruthy();
    expect(document.activeElement).toBe(composer);
    expect(await press(composer, key)).toBe(true);
    expect(await shut()).toBe(true);
  });

  it("leaves Alt+P, C, K and L to a focused terminal", async () => {
    await act(async () => root.render(createElement(App)));
    await until(() => document.querySelector("textarea[data-orbit-composer]"));
    const terminal = document.body.appendChild(Object.assign(document.createElement("div"), { className: "xterm" }));
    terminal.innerHTML = '<textarea class="xterm-helper-textarea"></textarea>';
    const target = terminal.querySelector<HTMLElement>("textarea")!;
    await act(async () => target.focus());
    for (const key of ["P", "C", "K", "L"]) expect(await press(target, key)).toBe(false);
    expect(watchPanel()).toBeNull();
    expect(document.activeElement).toBe(target);
    terminal.remove();
  });

  it.each(["W", "P", "C", "K", "L"])("Alt+%s answers in every box Alt+W does: chat box, the Timeline search, the Code filter and any other field", async (key) => {
    const entry = { id: "2026-11-19 11:00", key: "Background", picked: "Blue", over: ["Purple"], overPictures: [], files: [], tweaks: [] };
    vi.stubGlobal("fetch", vi.fn((url: string) =>
      String(url).includes("/memory/topics/decisions.md") ? Promise.resolve(new Response(JSON.stringify({ entries: [entry] })))
        : String(url).includes("/tries") ? Promise.resolve(new Response(JSON.stringify({ problems: [] })))
        : new Promise<Response>(() => {})));
    await act(async () => root.render(createElement(App)));
    await until(() => document.querySelector("textarea[data-orbit-composer]"));
    await act(async () => pane.showTimeline("t1"));
    const search = (await until(() => watchPanel()?.querySelector<HTMLInputElement>(".timeline-search input")))!;
    const filter = document.body.appendChild(Object.assign(document.createElement("label"), { className: "code-filter" }));
    filter.innerHTML = '<input type="search">';
    const other = document.body.appendChild(document.createElement("input"));
    const places = { search, composer: document.querySelector<HTMLElement>("textarea[data-orbit-composer]")!, filter: filter.querySelector("input")!, other };
    for (const [place, target] of Object.entries(places)) {
      await act(async () => target.focus());
      expect([place, await press(target, key)]).toEqual([place, true]);
    }
    filter.remove();
    other.remove();
  });

  it("opens nothing on Alt+G or Alt+V", async () => {
    await act(async () => root.render(createElement(App)));
    await until(() => document.querySelector("button[data-show-pane-button]"));
    for (const key of ["G", "V"]) expect(await press(document.body, key)).toBe(false);
    expect(watchPanel()).toBeNull();
  });

  it("gives every tab one width, so switching to Check never resizes the pane", async () => {
    localStorage.setItem("omb-pane-width", "520");
    await act(async () => root.render(createElement(App)));
    await act(async () => pane.showMedia("t1"));
    const media = await onTab("media");
    expect(media?.dataset.wide).toBe("");
    const width = media?.style.getPropertyValue("--pane-width");
    await act(async () => (await until(() => document.querySelector<HTMLButtonElement>("button[data-verify-watch]")))!.click());
    const check = await onTab("check");
    expect(check?.dataset.wide).toBe("");
    expect(check?.style.getPropertyValue("--pane-width")).toBe(width);
    expect(width).toBe("520px");
  });

  it("closing the last tab leaves the pane open on the tool list", async () => {
    await act(async () => root.render(createElement(App)));
    await act(async () => pane.showMedia("t1"));
    expect(await onTab("media")).toBeTruthy();
    const close = watchPanel()?.querySelector<HTMLButtonElement>("[data-pane-tab] [data-tab-close]");
    expect(close).toBeTruthy();
    await act(async () => close!.click());
    expect(await onTab("tools")).toBeTruthy();
    expect(watchPanel()?.querySelector("[data-pane-tools]")?.textContent).toContain("Open a tool");
    expect(watchPanel()?.querySelector("[data-pane-tab]")).toBeNull();
  });

  it("shows a tool this chat can't open yet dim with the reason, and it opens nothing", async () => {
    await act(async () => root.render(createElement(App)));
    await pick("b2");
    await toggle();
    expect(await onTab("tools")).toBeTruthy();
    expect(toolRows().map(row => [row.dataset.paneTool, row.getAttribute("aria-disabled"), row.title])).toEqual([
      ["workers", null, ""],
      ["media", null, ""],
      ["check", "true", "Shows once this chat has a check"],
      ["map", null, ""],
      ["folders", null, ""],
      ["timeline", null, ""],
      ["terminal", null, ""],
    ]);
    await act(async () => watchPanel()!.querySelector<HTMLButtonElement>("[data-pane-tool=check]")!.click());
    expect(watchPanel()?.dataset.tab).toBe("tools");
    expect(watchPanel()?.querySelector("[data-pane-tab]")).toBeNull();
  });

  it("leaves out the tools a group never has, and dims the ones it has nothing for yet", async () => {
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ ...chats, selectedId: "g1" }));
    await act(async () => root.render(createElement(App)));
    await toggle();
    expect(await onTab("activity")).toBeTruthy();
    await act(async () => pane.showMedia("gt1"));
    expect(await onTab("media")).toBeTruthy();
    await act(async () => watchPanel()!.querySelector<HTMLButtonElement>("[data-pane-tab] [data-tab-close]")!.click());
    expect(await onTab("tools")).toBeTruthy();
    expect(toolRows().map(row => [row.dataset.paneTool, row.getAttribute("aria-disabled"), row.title])).toEqual([
      ["media", null, ""],
      ["check", "true", "Shows once this chat has a check"],
    ]);
  });

  it("shows your Members card with the Lead first and each bot's status until another tab takes over, and no Members tab in a 1:1 chat", async () => {
    localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ ...chats, groups: [{ ...chats.groups[0], memberIds: ["b1", "b2"], defaultResponder: { kind: "member", botId: "b2" }, busyBotId: "b1" }], selectedId: "g1" }));
    await act(async () => root.render(createElement(App)));
    await toggle();
    expect(await onTab("activity")).toBeTruthy();
    const people = watchPanel()!.querySelector<HTMLButtonElement>("[data-pane-people] > [role=tab]")!;
    expect(people.title).toBe("Members");
    await act(async () => people.click());
    const list = await until(() => watchPanel()?.querySelector("[data-people-list]"));
    const rows = [...list!.querySelectorAll<HTMLElement>("[data-member]")];
    expect(rows.map((row) => [row.dataset.member, row.querySelector(".member-name, .truncate.font-medium")?.textContent, row.querySelector<HTMLElement>('[role="img"][title]')?.title])).toEqual([["person", "Host", "Online"], ["bot", "Juno", undefined], ["bot", "Scout", "Working"]]);
    expect(rows.map((row) => row.textContent!.includes("Lead"))).toEqual([false, true, false]);
    const card = rows[0]!.closest("[data-member-card]")!;
    const toggleBots = rows[0]!.querySelector("[data-member-toggle]")!;
    const bots = card.querySelector("ul")!;
    expect(toggleBots.getAttribute("aria-controls")).toBe(bots.id);
    expect(toggleBots.getAttribute("aria-expanded")).toBe("true");
    expect([...bots.children]).toEqual(rows.slice(1));
    expect(rows.map((row) => row.children.length)).toEqual([2, 4, 4]);
    expect(rows.filter((row) => /(^|\s)(bg-|rounded|shadow)/.test(row.className))).toEqual([]);
    expect(people.getAttribute("aria-selected")).toBe("true");
    expect(watchPanel()!.querySelector(".pane-rail-title")?.textContent).toBe("Members");
    await act(async () => pane.showMedia("gt1"));
    expect(watchPanel()!.querySelector("[data-people-list]")).toBeNull();
    expect(openTab()).toBe("media");
    await pick("b2");
    expect(await until(() => watchPanel()?.querySelector(".pane-rail"))).toBeTruthy();
    expect(watchPanel()!.querySelector("[data-pane-people]")).toBeNull();
  });

  it("opens a file a bot hands over as a tab named after it, and leaves the keyboard in the chat box", async () => {
    vi.stubGlobal("EventSource", FakeEventSource);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url === "/api/bots?messages=200") return new Response(JSON.stringify(chats));
      if (String(url).includes("/linked-file?")) return new Response(null, { status: 206 });
      return new Promise<Response>(() => {});
    }));
    await act(async () => root.render(createElement(App)));
    await live({ kind: "hello", resumed: false, cursor: "c0" });
    const composer = await until(() => document.querySelector<HTMLTextAreaElement>("textarea[data-orbit-composer]"));
    await act(async () => composer!.focus());
    expect(document.activeElement).toBe(composer);
    await live({ kind: "message", threadId: "t1", message: { id: "deck", role: "bot", kind: "text", text: "Done: [launch-deck.pdf](C:\\work\\launch-deck.pdf)", at: 3 } });
    const tab = await until(() => watchPanel()?.querySelector<HTMLElement>("[data-pane-tab][data-selected]"));
    expect(tab?.textContent).toBe("launch-deck.pdf");
    for (const settled = Date.now() + PRESENCE_EXIT_MS + MOTION_MODERATE_MS + 100; Date.now() < settled;) {
      expect(document.activeElement).toBe(composer);
      await act(() => new Promise<void>(done => setTimeout(done, 20)));
    }
    expect(document.activeElement).toBe(composer);
  });
});

describe("terminal tab", () => {
  const backquote = () => act(async () => { (document.activeElement ?? window).dispatchEvent(new KeyboardEvent("keydown", { code: "Backquote", key: "`", ctrlKey: true, bubbles: true, cancelable: true })); });
  const shell = () => watchPanel()?.querySelector('main[aria-label="Terminal"]');
  const tabs = () => [...watchPanel()?.querySelectorAll<HTMLElement>("[data-pane-tab]") ?? []].map((tab) => tab.dataset.paneTab);
  const click = (selector: string) => act(async () => watchPanel()!.querySelector<HTMLButtonElement>(selector)!.click());
  const mount = async () => {
    await act(async () => root.render(createElement(App)));
    await until(() => document.querySelector("textarea[data-orbit-composer]"));
  };

  it("Ctrl+` opens the pane on a Terminal tab and hides it again", async () => {
    await mount();
    await backquote();
    expect(await onTab("terminal")).toBeTruthy();
    expect(openTab()).toBe("terminal");
    expect(await until(shell)).toBeTruthy();
    await backquote();
    expect(await until(() => !watchPanel())).toBe(true);
  });

  it("lists Terminal in + with Ctrl+` and opens it there", async () => {
    await mount();
    await act(async () => pane.showMap("t1"));
    expect(await onTab("map")).toBeTruthy();
    await click("[data-pane-add]");
    const row = document.querySelector<HTMLButtonElement>('[data-pane-tools-menu] [data-pane-tool="terminal"]');
    expect(row?.textContent).toBe("TerminalCtrl+`");
    expect(["check", "map"].map((tool) => document.querySelector(`[data-pane-tools-menu] [data-pane-tool="${tool}"]`)?.textContent)).toEqual(["CheckAlt+K", "CodeAlt+C"]);
    await act(async () => row!.click());
    expect(await onTab("terminal")).toBeTruthy();
    expect(tabs()).toEqual(["map", "terminal"]);
  });

  it("keeps the same shell through a tab switch and a closed tab", async () => {
    await mount();
    await backquote();
    const first = await until(shell);
    expect(first).toBeTruthy();
    await act(async () => pane.showMap("t1"));
    expect(await onTab("map")).toBeTruthy();
    expect(tabs()).toEqual(["terminal", "map"]);
    await click('[data-pane-tab="terminal"] [role=tab]');
    expect(await onTab("terminal")).toBeTruthy();
    expect(shell()).toBe(first);
    await click('[data-pane-tab="terminal"] [data-tab-close]');
    expect(await onTab("map")).toBeTruthy();
    expect(tabs()).toEqual(["map"]);
    await backquote();
    expect(await onTab("terminal")).toBeTruthy();
    expect(shell()).toBe(first);
  });

  it("lists no terminal row in the Workers tab, since the Terminal tab is there", async () => {
    await mount();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyW", altKey: true, bubbles: true, cancelable: true })); });
    expect(await onTab("workers")).toBeTruthy();
    expect(watchPanel()!.querySelector("[data-worker-list]")).not.toBeNull();
    expect(watchPanel()!.querySelector("[data-worker-terminal]")).toBeNull();
    await backquote();
    expect(await onTab("terminal")).toBeTruthy();
    expect(await until(shell)).toBeTruthy();
  });

  it("keeps the Terminal tab with its chat on a hop, as the docked terminal stayed with its bot, and never saves it", async () => {
    await mount();
    await backquote();
    expect(await onTab("terminal")).toBeTruthy();
    await pick("b2");
    expect(await until(() => !watchPanel())).toBe(true);
    await pick("b1");
    expect(await onTab("terminal")).toBeTruthy();
    expect(await until(shell)).toBeTruthy();
    await backquote();
    expect(await until(() => !watchPanel())).toBe(true);
    await pick("b2");
    await pick("b1");
    expect(watchPanel()).toBeNull();
    expect(`${localStorage.getItem(pane.PANE_TABS_KEY)}${localStorage.getItem(pane.PANE_TAB_KEY)}`).not.toContain("terminal");
  });

  it.each(["x", "esc"] as const)("brings the Terminal tab back at its width on the same shell when Bot Details closes by %s", async (how) => {
    localStorage.setItem("omb-pane-width", "520");
    const open = vi.fn(async (_input: { restart?: boolean }) => ({ id: "main", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }));
    Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: { readBot: vi.fn(async () => ({ panes: [] })), open, write: vi.fn(), resize: vi.fn(async () => {}), onData: () => () => {}, onExit: () => () => {} } } });
    const details = () => document.querySelector("[data-settings-panel]:not([data-closing])");
    try {
      await mount();
      await backquote();
      const first = await until(shell);
      const width = (await onTab("terminal"))!.style.getPropertyValue("--pane-width");
      await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
      await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Open Scout\'s profile"]')!.click());
      expect(await until(details)).toBeTruthy();
      expect(watchPanel()).toBeNull();
      await act(async () => {
        if (how === "x") document.querySelector<HTMLButtonElement>('button[aria-label="Close Bot Details"]')!.click();
        else window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      });
      expect(details()).toBeNull();
      expect(await onTab("terminal")).toBeTruthy();
      expect(shell()).toBe(first);
      expect(watchPanel()!.style.getPropertyValue("--pane-width")).toBe(width);
      // a reveal reattaches to the running shell; only restart would replace it
      expect(open.mock.calls.map(([input]) => input.restart ?? false)).toEqual([false, false]);
    } finally {
      Reflect.deleteProperty(window, "ogb");
    }
  });
});
