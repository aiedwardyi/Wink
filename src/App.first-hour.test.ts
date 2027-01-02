// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import type { InstanceInfo, useStore } from "@/state/store";

const store = vi.hoisted(() => ({ dispatch: null as ReturnType<typeof useStore>["dispatch"] | null }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return { ...actual, useStore: () => {
    const value = actual.useStore();
    store.dispatch = value.dispatch;
    return value;
  } };
});

import App from "./App";
import "./components/CreateBotSheet";
import "./components/GroupWizard";
import "./components/SettingsModal";

let host: HTMLDivElement;
let root: Root;
const installer = "main [data-engine-connect] button:not([disabled])";
const claude: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude",
  snapshot: { state: "unavailable", cliMissing: true }, models: { default: "", options: [] },
  install: { command: { win32: "install-claude", linux: "install-claude" }, signInCommand: "claude login", docsUrl: "https://example.invalid/claude" },
};
const group = {
  id: "garden", threadId: "thread-garden", name: "Garden club", memberIds: [], messages: [], defaultResponder: { kind: "everyone" as const }, bulletin: "", unread: false, createdAt: 1,
  hosted: { roomId: "r1" }, room: { name: "Garden club", people: [], joins: [] },
};
const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click());

beforeEach(async () => {
  localStorage.setItem("omb-onboarding-done", "true");
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("ogb", { platform: "win32", openEngineInstall: vi.fn() });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (url.includes("/api/board")) return Promise.resolve(Response.json({ posts: [] }));
    if (url === "/api/groups" && init?.method === "POST") return Promise.resolve(Response.json({ group }));
    if (url === "/api/rooms/r1/send") return Promise.resolve(Response.json({ ok: true }));
    return new Promise<Response>(() => {});
  }));
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root.render(createElement(App)));
  await act(async () => {
    store.dispatch!({ type: "instances", instances: [claude] });
    store.dispatch!({ type: "connected", value: true });
    store.dispatch!({ type: "hydrate", bots: [], groups: [], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
  });
  await vi.waitFor(() => expect(document.querySelector(installer)?.textContent).toContain("Install"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

const signedOut: InstanceInfo = {
  ...claude, snapshot: { state: "available", authenticated: false },
  install: { ...claude.install!, login: { args: ["auth", "login"], deviceArgs: ["auth", "login", "--claudeai"] } },
};
const ready: InstanceInfo = { ...claude, snapshot: { state: "available", authenticated: true }, models: { default: "sonnet", options: [] } };
const answer = (...instances: InstanceInfo[]) => act(async () => store.dispatch!({ type: "instances", instances }));
const nameBox = () => document.querySelector<HTMLInputElement>('[role="dialog"] #create-bot-name');
const asPhone = () => {
  const match = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => match(query === PHONE_QUERY ? "all" : query));
};

describe("with one AI installed and signed out", () => {
  it.each([["Mac", { platform: "darwin", openEngineInstall: vi.fn() }], ["browser", undefined], ["phone", undefined]])("opens the sign-in, Forum, Settings and New group on a %s", async (device, bridge) => {
    vi.stubGlobal("ogb", bridge);
    if (device === "phone") asPhone();
    await answer(signedOut);
    expect(document.querySelector("#create-bot-title")).toBeNull();
    if (device === "phone") {
      await act(async () => store.dispatch!({ type: "newBot" }));
      await vi.waitFor(() => expect([...document.querySelectorAll('[data-engine-row="claude"] button')].map((button) => button.textContent)).toContain("Sign In"));
    } else {
      expect(document.querySelector("main [data-engine-connect] [data-sign-in]")).not.toBeNull();
      await act(async () => store.dispatch!({ type: "toggleAppSettings", open: true, section: "connections" }));
      await vi.waitFor(() => expect(document.querySelector('[data-engine-row="claude"]')).not.toBeNull());
    }
    await act(async () => store.dispatch!({ type: "toggleAppSettings", open: false }));
    await click("[data-board-button]");
    await vi.waitFor(() => expect(document.querySelector("[data-board-view]")).not.toBeNull());
    await click('[aria-label="New or share"]');
    await click("[data-new-menu] button:nth-child(2)");
    await vi.waitFor(() => expect(document.querySelector("#group-wizard-title")).not.toBeNull());
    expect(document.querySelector("#create-bot-title")).toBeNull();
  });
});

describe("with a sign-in for another AI left open", () => {
  const grok: InstanceInfo = { ...signedOut, instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", loginState: "pending" };
  const connect = () => document.querySelector("main [data-engine-connect], main h1");

  it.each(["PC", "phone"])("asks for the first bot's name once Claude is ready on a %s", async (device) => {
    if (device === "phone") { vi.stubGlobal("ogb", undefined); asPhone(); }
    await answer(signedOut, grok);
    expect(nameBox()).toBeNull();
    expect(connect()).not.toBeNull();
    await answer(ready, grok);
    await vi.waitFor(() => expect(nameBox()).not.toBeNull());
    expect(connect()).toBeNull();
  });

  it("asks for it after a reload too", async () => {
    await act(async () => root.unmount());
    localStorage.clear();
    localStorage.setItem("omb-onboarding-done", "true");
    root = createRoot(host);
    await act(async () => root.render(createElement(App)));
    await act(async () => {
      store.dispatch!({ type: "instances", instances: [ready, grok] });
      store.dispatch!({ type: "connected", value: true });
      store.dispatch!({ type: "hydrate", bots: [], groups: [], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    });
    await vi.waitFor(() => expect(nameBox()).not.toBeNull());
  });

  it("keeps the code of one started after Claude was ready on screen", async () => {
    await answer({ ...claude, snapshot: { state: "checking" } });
    await click("[data-board-button]");
    await answer(ready);
    for (let time = 0; time < 2; time++) {
      await answer(ready, grok);
      expect(nameBox()).toBeNull();
      expect(document.querySelector('main [data-engine-connect="grok"]')).not.toBeNull();
    }
  });
});

describe("while this PC is still finding its AIs", () => {
  const typeName = () => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(nameBox(), "Scout");
    nameBox()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const escape = () => act(async () => nameBox()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));

  it("asks for a name only once an AI answered", async () => {
    await answer();
    expect(document.querySelector("#create-bot-title")).toBeNull();
    await answer({ ...claude, snapshot: { state: "checking" } });
    expect(document.querySelector("#create-bot-title")).toBeNull();
    await answer(ready);
    await vi.waitFor(() => expect(nameBox()).not.toBeNull());
  });

  it.each([["missing", claude], ["signed out", signedOut]])("keeps the typed name when the only AI turns out %s", async (_state, late) => {
    await answer(ready);
    await vi.waitFor(() => expect(nameBox()).not.toBeNull());
    await typeName();
    const folder = document.querySelector<HTMLInputElement>("#create-bot-folder")!;
    folder.focus();
    await answer(late);
    expect(nameBox()?.value).toBe("Scout");
    expect(document.activeElement === folder).toBe(true);
    await act(async () => store.dispatch!({ type: "connected", value: false }));
    await act(async () => store.dispatch!({ type: "connected", value: true }));
    expect(nameBox()?.value).toBe("Scout");
    await escape();
    expect(nameBox()).toBeNull();
    expect(document.querySelector("main [data-engine-connect]")).not.toBeNull();
  });

  it.each([["missing", claude], ["signed out", signedOut]])("keeps New bot and the open group when the only AI turns out %s", async (_state, late) => {
    await act(async () => {
      store.dispatch!({ type: "instances", instances: [] });
      store.dispatch!({ type: "hydrate", bots: [], groups: [group], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
      store.dispatch!({ type: "select", id: group.id });
    });
    await act(async () => store.dispatch!({ type: "newBot" }));
    await vi.waitFor(() => expect(nameBox()).not.toBeNull());
    await typeName();
    await answer(late);
    expect(nameBox()?.value).toBe("Scout");
    await escape();
    expect(nameBox()).toBeNull();
    expect(document.querySelector('[data-team-room="host"]')).not.toBeNull();
  });
});

describe("when an AI gets ready while something else is open", () => {
  const checking: InstanceInfo = { ...claude, snapshot: { state: "checking" } };
  const modal = () => document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')!;
  const press = (key: string) => act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
  const fromPlus = (item: string) => async () => {
    await click('[aria-label="New or share"]');
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>("[data-new-menu] button")].find((button) => button.textContent === item)!.click());
  };
  const asked = async () => {
    await vi.waitFor(() => expect(document.activeElement).toBe(nameBox()));
    expect(document.querySelectorAll("#create-bot-title")).toHaveLength(1);
  };

  it.each([
    ["New group", checking, fromPlus("New group")],
    ["Join group", checking, fromPlus("Join group")],
    ["Settings", signedOut, () => act(async () => store.dispatch!({ type: "toggleAppSettings", open: true, section: "connections" }))],
  ])("leaves %s in front with its words and keys, then asks for the name", async (_window, before, open) => {
    await answer(before);
    await open();
    await vi.waitFor(() => expect(modal().contains(document.activeElement)).toBe(true));
    const front = modal();
    const field = front.querySelector<HTMLInputElement>("input:not([type=checkbox])");
    if (field) await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Ada");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const typed = field?.value;
    await answer(ready);
    expect(nameBox()).toBeNull();
    expect(field?.value).toBe(typed);
    await press("Tab");
    expect(front.contains(document.activeElement)).toBe(true);
    await press("Escape");
    expect(front.getAttribute("aria-modal")).toBeNull();
    await asked();
  });

  it("leaves the Forum open, then asks for the name", async () => {
    await answer(checking);
    await click("[data-board-button]");
    await vi.waitFor(() => expect(document.querySelector("[data-board-view]")).not.toBeNull());
    await answer(ready);
    expect(nameBox()).toBeNull();
    await click("[data-board-button]");
    await asked();
  });

  it("leaves a people group open, lets New bot be cancelled there, then asks for the name", async () => {
    await answer(checking);
    await act(async () => {
      store.dispatch!({ type: "hydrate", bots: [], groups: [group], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
      store.dispatch!({ type: "select", id: group.id });
    });
    await answer(ready);
    expect(nameBox()).toBeNull();
    await act(async () => store.dispatch!({ type: "newBot" }));
    await asked();
    await press("Escape");
    expect(nameBox()).toBeNull();
    expect(document.querySelector('[data-team-room="host"]')).not.toBeNull();
    await act(async () => store.dispatch!({ type: "select", id: "" }));
    await asked();
  });
});

describe("after Skip for now with nothing installed", () => {
  it("shows Forum when the sidebar marks it as the current page", async () => {
    const button = document.querySelector<HTMLButtonElement>("[data-board-button]")!;
    await act(async () => button.click());
    expect(button.getAttribute("aria-current")).toBe("page");
    await vi.waitFor(() => expect(document.querySelector("[data-board-view]")).toBeTruthy());
    expect(document.querySelector(installer)).toBeNull();
    await click("[data-board-button]");
    expect(document.querySelector(installer)).not.toBeNull();
  });

  it("keeps an unfinished sign-in and unreadable chats ahead of Forum", async () => {
    await act(async () => store.dispatch!({ type: "instances", instances: [{
      ...claude, loginState: "pending", snapshot: { state: "available", authenticated: false },
    }] }));
    await click("[data-board-button]");
    expect(document.querySelector("[data-board-view]")).toBeNull();
    expect(document.querySelector("[data-engine-connect]")).not.toBeNull();
    await act(async () => {
      store.dispatch!({ type: "instances", instances: [claude] });
      store.dispatch!({ type: "hydrate", bots: [], groups: [], botsUnreadable: true, computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    });
    expect(document.querySelector("[data-board-view]")).toBeNull();
    expect(document.querySelector('main[role="alert"]')).not.toBeNull();
  });

  it.each(["setup", "Forum"])("takes New bot from %s to the first installer", async (from) => {
    if (from === "Forum") await click("[data-board-button]");
    await act(async () => store.dispatch!({ type: "newBot" }));
    await vi.waitFor(() => expect(document.querySelector("#create-bot-title") || document.activeElement?.matches(installer)).toBeTruthy());
    expect(document.querySelector("#create-bot-title")).toBeNull();
    expect(document.activeElement).toBe(document.querySelector(installer));
    expect(document.querySelector("[data-board-view]:not([data-closing])")).toBeNull();
  });

  it("opens Connections for New bot on a phone without desktop installers", async () => {
    vi.stubGlobal("ogb", undefined);
    asPhone();
    await act(async () => store.dispatch!({ type: "newBot" }));
    await vi.waitFor(() => expect(document.querySelector('[data-engine-row="claude"]')).not.toBeNull());
    expect(document.querySelector("#create-bot-title")).toBeNull();
  });

  it.each([
    ["group", '[data-team-room="host"]'], ["Forum", "[data-board-view]"],
  ])("keeps the open %s on a phone when Connections closes", async (from, page) => {
    vi.stubGlobal("ogb", undefined);
    asPhone();
    await act(async () => {
      store.dispatch!({ type: "hydrate", bots: [], groups: [group], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
      store.dispatch!({ type: "select", id: group.id });
    });
    if (from === "Forum") await click("[data-board-button]");
    await vi.waitFor(() => expect(document.querySelector(page)).not.toBeNull());
    await act(async () => store.dispatch!({ type: "newBot" }));
    await vi.waitFor(() => expect(document.querySelector('[data-settings-page="connections"]')).not.toBeNull());
    await act(async () => store.dispatch!({ type: "toggleAppSettings", open: false }));
    expect(document.querySelector(page)).not.toBeNull();
    expect(document.querySelector("#create-bot-title")).toBeNull();
  });

  it("takes New bot from Forum to Sign In after installation", async () => {
    await act(async () => store.dispatch!({ type: "instances", instances: [{ ...claude, snapshot: { state: "available", authenticated: false } }] }));
    await click("[data-board-button]");
    expect(document.querySelector("[data-board-view]")).not.toBeNull();
    await click('[aria-label="New or share"]');
    await click("[data-new-menu] button");
    expect(document.activeElement?.matches("[data-engine-connect] [data-sign-in]")).toBe(true);
    expect(document.querySelector("#create-bot-title")).toBeNull();
  });

  it("creates a group without bots, opens it and sends a message to the room", async () => {
    await click('[aria-label="New or share"]');
    await click("[data-new-menu] button:nth-child(2)");
    const create = await vi.waitFor(() => {
      const button = [...document.querySelectorAll("button")].find((node) => node.textContent === "Create");
      expect(button).toBeDefined();
      return button!;
    });
    expect(create.disabled).toBe(false);
    await act(async () => create.click());
    const box = document.querySelector<HTMLTextAreaElement>('[data-team-room="host"] textarea');
    expect(box).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "hello");
      box!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      box!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/rooms/r1/send", expect.objectContaining({ body: expect.stringContaining('"text":"hello"') })));
    await act(async () => store.dispatch!({ type: "newBot" }));
    expect(document.activeElement?.matches(installer)).toBe(true);
  });
});

it("closes the first sheet as it stood: no Cancel, Start chatting keeps its width", async () => {
  await answer(ready);
  await vi.waitFor(() => expect(nameBox()).not.toBeNull());
  const buttons = () => [...document.querySelector("#create-bot-name")!.closest("form")!.querySelectorAll("button")].map((button) => button.textContent);
  const before = buttons();
  await act(async () => store.dispatch!({ type: "botAdded", bot: { id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", color: "green", notifications: false, unread: false, messages: [], modelSelection: { instanceId: "claude", model: "sonnet", mode: "pinned" } }, focusComposer: true }));
  expect(document.querySelector("[data-closing] #create-bot-name")).not.toBeNull();
  expect(buttons()).toEqual(before);
});
