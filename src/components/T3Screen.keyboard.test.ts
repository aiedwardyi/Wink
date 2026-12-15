// @vitest-environment happy-dom
import { act, createElement, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { BotChat } from "@/App";
import { StoreProvider, useStore, type Bot } from "@/state/store";

vi.hoisted(() => { document.documentElement.dataset.winkChat = "new"; });
vi.mock("@/lib/t3-screen", async original => ({
  ...await original<typeof import("@/lib/t3-screen")>(), mountScreen: async () => () => {},
}));
afterAll(() => { delete document.documentElement.dataset.winkChat; });
afterEach(() => vi.unstubAllGlobals());

const one: Bot = {
  id: "one", threadId: "first", name: "Notebook", title: "", description: "", notifications: false,
  color: "blue", unread: false, modelSelection: { instanceId: "codex", model: "first" }, messages: [],
};
const two = { ...one, id: "two", threadId: "second", name: "Studio" };

it("lets only the chat on screen take the keyboard and puts the cursor in its message box", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", undefined);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    const id = path.split("/api/t3/screen?botId=")[1];
    return Response.json(id ? { url: `/api/t3/screen/${id}/native%3A${id}/`, threadId: "native:" + id } : {});
  }));
  function Chat({ selected }: { selected: Bot }) {
    const { dispatch } = useStore();
    useLayoutEffect(() => {
      dispatch({ type: "hydrate", bots: [one, two], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } });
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
  const pages = new Map([one, two].map(bot => [bot.id, document.implementation.createHTMLDocument(bot.name)]));
  const page = (id: string) => pages.get(id)!;
  async function open(id: string) {
    const frame = host.querySelector(`iframe[data-t3-screen="${id}"]`)!;
    Object.defineProperty(frame, "contentDocument", { value: page(id) });
    await act(async () => { frame.dispatchEvent(new Event("load")); });
    // The page may not touch the keyboard while it still loads.
    expect(page(id).documentElement.inert).toBe(true);
    await act(async () => {
      page(id).body.innerHTML = '<div data-testid="composer-editor" contenteditable="true" tabindex="0"></div>';
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(page(id).documentElement.inert).toBe(false);
      expect(page(id).activeElement?.getAttribute("data-testid")).toBe("composer-editor");
    });
  }
  try {
    await select(one);
    await open("one");
    await select(two);
    expect(page("one").documentElement.inert).toBe(true);
    await open("two");
    await select(one);
    expect([page("one"), page("two")].map(doc => doc.documentElement.inert)).toEqual([false, true]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
