// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { BotChat } from "@/App";
import { stayInThread, themeScreen } from "@/lib/t3-screen";
import { StoreProvider, useStore, type Bot } from "@/state/store";
import { watchThread, type ThreadPicker } from "../../lab/t3/chat/shell-thread";

vi.hoisted(() => { document.documentElement.dataset.winkChat = "new"; });
afterAll(() => { delete document.documentElement.dataset.winkChat; });

const bot: Bot = {
  id: "one", threadId: "wink", name: "Notebook", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "codex", model: "first" }, messages: [],
};

afterEach(() => vi.unstubAllGlobals());

it("tracks the active background across light, dark and plain themes in the same frame", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  const root = document.documentElement;
  const original = root.dataset.skin;
  try {
    const doc = frame.contentDocument!;
    for (const skin of ["astra", "astra-dark", "wink"]) {
      root.dataset.skin = skin;
      themeScreen(doc);
      expect(doc.documentElement.dataset.skin).toBe(skin);
    }
  } finally {
    if (original) root.dataset.skin = original;
    else delete root.dataset.skin;
    frame.remove();
  }
});

const PLAYWRIGHT = process.env.PLAYWRIGHT;
it.skipIf(!PLAYWRIGHT)("keeps the silk outside the scroll area and gives status labels a halo without a box", async () => {
  const { chromium } = createRequire(import.meta.url)(PLAYWRIGHT!);
  const browser = await chromium.launch({ headless: true, args: ["--mute-audio"] });
  try {
    const page = await browser.newPage();
    const css = readFileSync("src/components/T3Screen.css", "utf8");
    await page.setContent(`<style>${css}</style><div data-assistant-citation-viewport>
      <div class="messages-timeline-scroll">
        <div data-timeline-row-kind="work"><button data-work-entry-id>Memory saved</button></div>
        <div data-timeline-row-kind="event"><span data-v2-item-type="subagent">Helper</span></div>
        <div data-message-role="assistant"><div class="text-xs tabular-nums">Time<svg></svg></div></div>
      </div></div>`);
    for (const skin of ["astra", "astra-dark", "wink"]) {
      const result = await page.evaluate((id: string) => {
        document.documentElement.dataset.skin = id;
        document.documentElement.style.setProperty("--background", "#101010");
        const silk = getComputedStyle(document.querySelector("[data-assistant-citation-viewport]")!, "::before");
        const labels = document.querySelectorAll("[data-work-entry-id], [data-v2-item-type], .tabular-nums");
        return {
          image: silk.backgroundImage, opacity: silk.opacity,
          halo: [...labels].every(el => getComputedStyle(el).textShadow !== "none"),
          clear: [...labels].every(el => getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)"),
          icons: getComputedStyle(document.querySelector("svg")!).filter.includes("drop-shadow"),
        };
      }, skin);
      const astra = skin !== "wink";
      expect(result.image.includes("dial-silk.jpg")).toBe(astra);
      expect(result.opacity).toBe(skin === "astra-dark" ? "0.68" : "1");
      expect(result.clear && result.halo && result.icons).toBe(astra);
    }
  } finally { await browser.close(); }
});

it("keeps the assigned clients mounted and leaves the transcript and composer to them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", undefined);
  const other = { ...bot, id: "two", threadId: "second", name: "Studio" };
  function Chat({ selected }: { selected: Bot }) {
    const { dispatch } = useStore();
    useLayoutEffect(() => {
      dispatch({ type: "hydrate", bots: [bot, other], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    }, [dispatch]);
    return createElement(BotChat, { bot: selected });
  }
  const fetch = vi.fn(async (path: string) => {
    const id = path.split("/api/t3/screen?botId=")[1];
    return Response.json(id ? { url: `/api/t3/screen/${id}/native%3A${id}/`, threadId: "native:" + id } : {});
  });
  vi.stubGlobal("fetch", fetch);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    const select = (selected: Bot) => act(async () => root.render(createElement(StoreProvider, null, createElement(Chat, { selected }))));
    await select(bot);
    await act(async () => vi.dynamicImportSettled());
    const frame = host.querySelector("iframe");
    expect(frame?.getAttribute("src")).toBe("/api/t3/screen/one/native%3Aone/");
    expect(host.querySelector("[data-orbit-transcript], [data-orbit-composer], [role=log], textarea")).toBeNull();
    await select(other);
    expect(host.querySelector("iframe:not([inert])")?.getAttribute("src")).toBe("/api/t3/screen/two/native%3Atwo/");
    await select(bot);
    expect(host.querySelector("iframe:not([inert])")).toBe(frame);
    expect(fetch.mock.calls.filter(([path]) => path.startsWith("/api/t3/screen"))).toHaveLength(2);
    expect(fetch.mock.calls.some(([path]) => path.startsWith("/api/t3/bots"))).toBe(false);
  } finally {
    await act(async () => root.unmount());
  }
});

it("keeps links, new windows and client-side routing in the assigned thread", () => {
  const frame = document.createElement("iframe");
  document.body.append(frame);
  try {
    const doc = frame.contentDocument!;
    const navigation = new EventTarget();
    Object.defineProperty(doc.defaultView, "navigation", { value: navigation });
    stayInThread(doc);
    doc.body.innerHTML = '<a href="/other" target="_blank"><span>Other thread</span></a>';
    for (const type of ["click", "auxclick"]) {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true });
      expect(doc.querySelector("span")!.dispatchEvent(event)).toBe(false);
    }
    const navigate = (url: string) => navigation.dispatchEvent(Object.assign(new Event("navigate", { cancelable: true }),
      { destination: { url } }));
    expect(navigate("/settings")).toBe(false);
    expect(navigate("/lab/other")).toBe(false);
    expect(navigate(doc.location.href)).toBe(true);
  } finally {
    frame.remove();
  }
});

it("routes a new access pick to the bot setting only for an authorized thread and clears stale picks", async () => {
  const target = { environmentId: "lab", threadId: "native" };
  let authorized = true;
  let runtimeMode: string | null = "full-access";
  let change = () => {};
  const store = {
    getComposerDraft: () => ({ runtimeMode, prompt: "keep this" }),
    setRuntimeMode: (_: typeof target, mode: string | null) => { runtimeMode = mode; change(); },
  };
  const modules = {
    bw: { get: (atom: unknown) => atom, subscribe: () => () => {} },
    Di: { configValueAtom: () => ({}) }, Ai: { sessionStateAtom: () => "session" }, Pi: () => authorized,
    Fo: { getState: () => store, subscribe: (fn: () => void) => { change = fn; return () => {}; } },
    KS: { threadShellAtom: () => ({ id: "native" }) },
    XS: { setModelSelection: { label: "environment-data:commands:thread:set-model-selection" } },
  };
  const setAuto = vi.fn();
  const off = await watchThread(target, document.location.href, () => {},
    { document, load: async () => modules, setAuto });
  try {
    expect(runtimeMode).toBeNull();
    expect(setAuto).not.toHaveBeenCalled();
    store.setRuntimeMode(target, "full-access");
    store.setRuntimeMode(target, "approval-required");
    store.setRuntimeMode(target, "auto");
    expect(setAuto.mock.calls).toEqual([[true], [false]]);
    authorized = false;
    store.setRuntimeMode(target, "full-access");
    expect(setAuto).toHaveBeenCalledTimes(2);
    expect(runtimeMode).toBeNull();
  } finally {
    off();
  }
});

it("mirrors an explicit draft, applies a header pick to this thread, and follows later native changes", async () => {
  const target = { environmentId: "lab", threadId: "native" };
  const instanceId = "codex";
  const selection = (model: string) => ({ instanceId, model });
  const thread = { id: target.threadId, modelSelection: selection("first") };
  const config = { providers: [{ instanceId, driver: "codex", enabled: true, installed: true, status: "ready",
    auth: { status: "authenticated" }, models: ["first", "second"].map(slug => ({ slug, name: slug, isCustom: false, capabilities: {} })) }] };
  let draft: ReturnType<typeof selection> | undefined = selection("second");
  const changed = new Set<() => void>();
  const notify = () => changed.forEach(callback => callback());
  function subscribe(callback: () => void) {
    changed.add(callback);
    callback();
    return () => changed.delete(callback);
  }
  const store = {
    getComposerDraft: () => draft && { modelSelectionExplicit: true, activeProvider: instanceId, modelSelectionByProvider: { codex: draft } },
    setModelSelection: (_: typeof target, pick: typeof thread.modelSelection) => { draft = pick; notify(); },
    releaseModelSelection: (_: typeof target, pick: typeof thread.modelSelection) => {
      if (pick === draft) draft = undefined;
      notify();
    },
  };
  const command = { label: "environment-data:commands:thread:set-model-selection" };
  const run = vi.fn(async (_registry, _command, { input }) => { thread.modelSelection = input.modelSelection; notify(); });
  type Atom = typeof config | typeof thread | "session";
  const modules = {
    bw: { get: (atom: Atom) => atom, subscribe: (_atom: Atom, callback: () => void) => subscribe(callback) },
    Di: { configValueAtom: () => config }, Ai: { sessionStateAtom: () => "session" }, Pi: () => true,
    Fo: { getState: () => store, subscribe }, wE: run,
    KS: { threadShellAtom: () => thread }, XS: { setModelSelection: command },
  };
  const shown: (ThreadPicker | undefined)[] = [];
  const off = await watchThread(target, document.location.href, picker => shown.push(picker),
    { document, load: async () => modules });
  expect(shown.at(-1)?.selection).toEqual(selection("second"));
  await shown.at(-1)!.choose(selection("first"));
  expect(run).toHaveBeenCalledWith(modules.bw, command, { environmentId: "lab", input: {
    threadId: "native", modelSelection: selection("first"),
  } });
  expect(shown.at(-1)?.selection).toEqual(thread.modelSelection);
  thread.modelSelection = selection("second");
  notify();
  expect(shown.at(-1)?.selection).toEqual(thread.modelSelection);
  off();
  expect(changed.size).toBe(0);
});
