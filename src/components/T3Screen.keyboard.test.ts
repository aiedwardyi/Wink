// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { BotChat } from "@/App";
import { StoreProvider, useStore, type Bot } from "@/state/store";

vi.hoisted(() => { document.documentElement.dataset.winkChat = "new"; });
afterAll(() => { delete document.documentElement.dataset.winkChat; });
afterEach(() => vi.unstubAllGlobals());

const one: Bot = {
  id: "one", threadId: "first", name: "Notebook", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "codex", model: "first" }, messages: [],
};
const two = { ...one, id: "two", threadId: "second", name: "Studio" };
const others = ["three", "four", "five", "six"].map(id => ({ ...one, id, threadId: id, name: id }));

it("lets only the chat on screen take the keyboard and puts the cursor in its message box", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ogb", { platform: "win32" });
  let idle: (() => void) | undefined;
  vi.stubGlobal("requestIdleCallback", (callback: () => void) => { idle = callback; return 1; });
  vi.stubGlobal("cancelIdleCallback", () => { idle = undefined; });
  vi.stubGlobal("EventSource", undefined);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const id = path.split("/api/t3/screen?botId=")[1]?.split("&")[0];
    return Response.json(id ? { url: `/api/t3/screen/${id}/native%3A${id}/`, threadId: "native:" + id } : {});
  }));
  function Chat({ selected }: { selected: Bot }) {
    const { dispatch } = useStore();
    useLayoutEffect(() => {
      dispatch({ type: "hydrate", bots: [one, two, ...others], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
    }, [dispatch]);
    return createElement(BotChat, { bot: selected });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const select = async (selected: Bot) => {
    await act(async () => root.render(createElement(StoreProvider, null, createElement(Chat, { selected }))));
    await act(async () => vi.dynamicImportSettled());
  };
  const pages = new Map([one, two, ...others].map(bot => [bot.id, document.implementation.createHTMLDocument(bot.name)]));
  const page = (id: string) => pages.get(id)!;
  async function open(id: string) {
    const frame = host.querySelector(`iframe[data-t3-screen="${id}"]`)!;
    const doc = page(id);
    doc.documentElement.dataset.winkScreen = frame.getAttribute("src")!;
    doc.body.innerHTML = '<div id="root"></div>';
    Object.defineProperty(doc, "location", { value: new URL("/lab/native%3A" + id, location.href) });
    Object.defineProperty(frame, "contentDocument", { value: page(id) });
    await act(async () => { frame.dispatchEvent(new Event("load")); });
    // The page may not touch the keyboard while it still loads.
    expect(page(id).documentElement.inert).toBe(true);
    await act(async () => {
      page(id).body.innerHTML = '<div data-chat-composer-main-surface><div data-testid="composer-editor" contenteditable="true" tabindex="0"></div></div>';
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(page(id).documentElement.inert).toBe(false);
      expect(page(id).activeElement?.getAttribute("data-testid")).toBe("composer-editor");
    });
  }
  try {
    await select(one);
    expect(host.querySelectorAll("iframe")).toHaveLength(1);
    await open("one");
    const first = host.querySelector("iframe");
    page("one").activeElement!.textContent = "draft";
    await act(async () => idle?.());
    const prepared = host.querySelector('iframe[data-t3-screen="two"][inert]');
    expect(prepared).toBeTruthy();
    expect(host.querySelectorAll("iframe")).toHaveLength(2);
    await select(two);
    expect(host.querySelector("iframe:not([inert])")).toBe(prepared);
    expect(page("one").documentElement.inert).toBe(true);
    await open("two");
    for (const bot of others) {
      await select(bot);
      await open(bot.id);
    }
    await select(one);
    expect(host.querySelector("iframe:not([inert])")).toBe(first);
    expect(host.querySelectorAll("iframe[inert]")).toHaveLength(5);
    for (const [id, doc] of pages) {
      expect(doc.querySelectorAll("[data-orbit-rainbow]")).toHaveLength(id === "one" ? 1 : 0);
      expect(doc.documentElement.dataset.orbitIdle).toBe(id === "one" ? undefined : "hidden");
    }
    expect(page("one").querySelector("[data-testid=composer-editor]")?.textContent).toBe("draft");
    expect([page("one"), page("two")].map(doc => doc.documentElement.inert)).toEqual([false, true]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
