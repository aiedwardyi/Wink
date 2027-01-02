// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetFirstInstalls } from "@/lib/first-install";
import type { Bot, InstanceInfo, useStore } from "@/state/store";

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
import "./components/NoEngines";
import "./components/Onboarding";
import "./components/SettingsModal";
import "./components/ShowPane";

const ai = (instanceId: string, driverKind: string, displayName: string): InstanceInfo => ({
  instanceId, driverKind, displayName, snapshot: { state: "unavailable", cliMissing: true }, models: { default: "sonnet", options: [] },
  install: { command: { win32: `install-${instanceId}` }, signInCommand: `${instanceId} login`, login: { args: ["login"] }, docsUrl: "https://example.invalid" },
});
const missing = [ai("claude", "claudeAgent", "Claude"), ai("muse", "museAgent", "Meta Muse")];
const claude = (authenticated: boolean): InstanceInfo => ({ ...missing[0]!, snapshot: { state: "available", authenticated } });
const group = {
  id: "garden", threadId: "thread-garden", name: "Garden club", memberIds: [], messages: [], defaultResponder: { kind: "everyone" as const }, bulletin: "", unread: false, createdAt: 1,
  hosted: { roomId: "r1" }, room: { name: "Garden club", people: [], joins: [] },
};
const bot = { id: "scout", threadId: "thread-scout", name: "Scout", messages: [], modelSelection: { instanceId: "claude", model: "sonnet" } } as unknown as Bot;
let host: HTMLDivElement;
let root: Root;
let instances: InstanceInfo[];
let asked: string[];

beforeEach(() => {
  localStorage.clear();
  resetFirstInstalls();
  asked = [];
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("ogb", { platform: "win32", openEngineInstall: vi.fn() });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
    if (/\/(install|sign-in)$/.test(url) && init?.method) {
      asked.push(`${init.method} ${url.replace("/api/instances/", "")}`);
      const installs = init.method === "POST" ? { claudeAgent: { status: "installing", lines: [] } } : {};
      return Promise.resolve(Response.json(url.endsWith("install") ? { installs } : {}));
    }
    if (url.startsWith("/api/instances")) return Promise.resolve(Response.json({ instances }));
    return new Promise<Response>(() => {});
  }));
  vi.stubGlobal("EventSource", class { onmessage = null; close = vi.fn(); });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  localStorage.clear();
});

async function open(rows: InstanceInfo[], setup = false) {
  instances = rows;
  if (!setup) localStorage.setItem("omb-onboarding-done", "true");
  await act(async () => root.render(createElement(App)));
  await act(async () => {
    store.dispatch!({ type: "instances", instances });
    store.dispatch!({ type: "connected", value: true });
    store.dispatch!({ type: "hydrate", bots: [], groups: [], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
  });
}
const button = (words: string) => [...document.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")].find((each) => each.textContent!.includes(words));
const shown = (words: string) => vi.waitFor(() => {
  expect(button(words)).toBeDefined();
  return button(words)!;
});
const press = (on: Element, detail = 1) => act(async () => {
  for (const type of ["mousedown", "click"]) on.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, detail }));
});
/** A finger that stays down for 60 ms. */
const tap = async (on: Element, at: number) => {
  for (const [type, timeStamp] of [["pointerdown", at], ["pointerup", at + 60]] as const) {
    on.dispatchEvent(Object.defineProperty(new PointerEvent(type, { bubbles: true, pointerType: "touch", clientX: 50, clientY: 50 }), "timeStamp", { value: timeStamp }));
  }
  await press(on);
};
/** The second press meets whatever the first one put on that spot. */
async function twice(on: Element, then: () => Element | Promise<Element>) {
  await press(on);
  await press(await then(), 2);
}

describe("a double click in the first steps", () => {
  it("opens the AIs from Welcome and installs none", async () => {
    await open(missing, true);
    await twice(await shown("Connect an AI"), () => shown("Install Meta Muse"));
    expect(asked).toEqual([]);
  });

  it("installs Claude, and one press on Cancel ends it", async () => {
    await open(missing, true);
    await press(await shown("Connect an AI"));
    await twice(await shown("Claude"), () => shown("Cancel"));
    expect(asked).toEqual(["POST claude/install"]);
    await press(await shown("Cancel"));
    await vi.waitFor(() => expect(asked).toEqual(["POST claude/install", "DELETE claude/install"]));
  });

  it("skips the AIs and installs none on the page behind", async () => {
    await open(missing, true);
    await press(await shown("Connect an AI"));
    await twice(await shown("Skip for now"), () => vi.waitFor(() => {
      expect(document.querySelector("main [data-engine-connect] button")).not.toBeNull();
      return document.querySelector("main [data-engine-connect] button")!;
    }));
    expect(asked).toEqual([]);
  });

  it("signs in, and one press on Cancel ends it", async () => {
    await open([claude(false)]);
    await twice(await vi.waitFor(() => {
      expect(document.querySelector("[data-sign-in]")).not.toBeNull();
      return document.querySelector("[data-sign-in]")!;
    }), () => shown("Cancel"));
    expect(asked).toEqual(["POST claude/sign-in"]);
    await press(await shown("Cancel"));
    expect(asked).toEqual(["POST claude/sign-in", "DELETE claude/sign-in"]);
  });

  it.each([["New bot", "create-bot-title"], ["New group", "group-wizard-title"]])("leaves %s open", async (words, title) => {
    await open([claude(true)]);
    await act(async () => {
      store.dispatch!({ type: "hydrate", bots: [], groups: [group], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
      store.dispatch!({ type: "select", id: group.id });
    });
    const backdrop = () => document.querySelector(`[role="dialog"][aria-labelledby="${title}"]`)?.parentElement;
    await twice(document.querySelector('[aria-label="New or share"]')!, () => document.querySelector("[data-new-menu]")!.previousElementSibling!);
    await twice(await shown(words), () => vi.waitFor(() => {
      expect(backdrop()).toBeDefined();
      return backdrop()!;
    }));
    expect(backdrop()).toBeDefined();
  });
});

describe("a double click on what opens a window", () => {
  const settings = () => document.querySelector('[aria-labelledby="app-settings-title"]')?.parentElement;
  const picker = () => document.querySelector("[data-model-picker-content]");
  const model = "main [aria-haspopup=dialog]:has([data-model-label])";
  const paneButton = () => document.querySelector("aside [data-show-pane-button]");
  it.each([
    ["App settings", '[aria-label="App settings"]', settings, settings],
    ["the model button", model, picker, () => document.querySelector(model)],
    ["the side pane button", "main [data-show-pane-button]", paneButton, paneButton],
  ] as const)("leaves what %s opened open, and a tap after it closes it", async (_name, trigger, opened, under) => {
    await open([claude(true)]);
    await act(async () => {
      store.dispatch!({ type: "hydrate", bots: [bot], groups: [], computerControl: {}, sidebarOrder: { sectionOrder: [], itemOrder: {} } });
      store.dispatch!({ type: "select", id: bot.id });
    });
    const shownUnder = () => vi.waitFor(() => {
      expect(opened()).toBeTruthy();
      return under()!;
    });
    const isOpen = () => opened()?.closest("[data-closing]") === null;
    await twice(document.querySelector(trigger)!, shownUnder);
    expect(isOpen()).toBe(true);
    await press(under()!);
    await vi.waitFor(() => expect(opened()).toBeFalsy());
    for (const [start, gap, open] of [[10_000, 250, true], [20_000, 270, false]] as const) {
      await tap(document.querySelector(trigger)!, start);
      await tap(await shownUnder(), start + gap);
      expect(isOpen(), `${gap} ms after the first`).toBe(open);
      if (open) await tap(under()!, start + 5_000);
      await vi.waitFor(() => expect(opened()).toBeFalsy());
    }
  });
});

it("points New bot at the card that connects an AI, on every press", async () => {
  await open(missing);
  const glow = () => document.querySelector("main [data-connect-glow].arrival-glow");
  await shown("Claude");
  expect(glow()).toBeNull();
  let before: Element | null = null;
  for (let time = 0; time < 2; time++) {
    await press(document.querySelector('[aria-label="New or share"]')!);
    await press(await shown("New bot"));
    expect(glow()).not.toBeNull();
    expect(glow()).not.toBe(before);
    before = glow();
  }
});
