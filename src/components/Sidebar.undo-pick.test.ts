// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { StoreProvider, useStore, type Bot } from "@/state/store";

import { Sidebar } from "./Sidebar";

class Source {
  static last: Source;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close() {}
  constructor() { Source.last = this; }
}

const bots = Array.from({ length: 5 }, (_, i): Bot => ({
  id: "b" + i, threadId: "t" + i, name: "Bot " + i, title: "", description: "", notifications: false, color: "blue", unread: false,
  modelSelection: { instanceId: "inst", model: "m" }, messages: [],
}));

let root: Root;
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

it.each([
  ["another bot was deleted", "b0", "never", "b0"],
  ["the open chat was deleted", "b1", "never", "b1"],
  ["the open chat was deleted and another one opened since", "b1", "before", "b2"],
  ["another chat is opened while it comes back", "b1", "meanwhile", "b2"],
  ["the only bot was deleted", "b1", "alone", "b1"],
  ["the mouse is on the list when the bot comes back", "b0", "hover", "b0"],
  ["the mouse is on the list and the bot's own news comes before the answer", "b0", "news", "b0"],
])("Undo gives the bot back and leaves the open chat open: %s", async (_name, open, picks, stays) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Source);
  let restore: (() => void) | undefined;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: picks === "alone" ? [bots[1]] : bots, groups: [], computerControl: {} });
    if (url === "/api/profile-sync") return Response.json({ configured: false });
    if (url === "/api/bots/b1" && init?.method === "DELETE") return Response.json({ ok: true });
    if (url === "/api/bot-trash/b1/restore" && init?.method === "POST") {
      return new Promise<Response>(resolve => { restore = () => resolve(Response.json({ bot: bots[1] })); });
    }
    return new Promise<Response>(() => {});
  }));
  let selected = "";
  function Probe() {
    selected = useStore().state.selectedId;
    return null;
  }
  root = createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Sidebar, { open: false, onClose: () => {} }), createElement(Probe))));
  await act(async () => Source.last.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c0" }), lastEventId: "" }));
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-sidebar-row-id="${id}"] [data-list-press]`)!;
  const press = (selector: string, label: string) => act(async () => {
    [...document.querySelectorAll<HTMLButtonElement>(selector)].find(button => button.textContent?.trim() === label)!.click();
  });
  const pick = async () => {
    await act(async () => row("b2").click());
    expect(selected).toBe("b2");
  };
  await act(async () => row(open).click());
  expect(selected).toBe(open);
  await act(async () => row("b1").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 40, clientY: 40 })));
  await press("[data-bot-menu] button", "Delete");
  await press('[role="dialog"] button', "Delete");
  expect(row("b1")).toBeNull();
  if (picks === "before") await pick();
  await press("button", "Undo");
  expect(restore).toBeDefined();
  if (picks === "meanwhile") await pick();
  if (picks === "hover" || picks === "news") await act(async () => row("b2").dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" })));
  if (picks === "news") await act(async () => Source.last.onmessage!({ data: JSON.stringify({ kind: "bot", bot: bots[1] }), lastEventId: "" }));
  await act(async () => restore!());
  expect(row("b1")).not.toBeNull();
  expect(selected).toBe(stays);
});
