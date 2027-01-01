// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { closeShow, closeTab, endPaneHop, moveTab, onTab, PANE_TAB_KEY, PANE_TABS_KEY, paneHop, paneTabs, showFolders, showItem, showMap, showMedia, showTerminal, showTimeline, tabKey, togglePane, useAutoShow, useMapThread, useMediaThread, useShowItem, useTimelineThread, useToolsThread, useWorkersThread, type ShowItem } from "./show-pane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const user = (id: string): Message => ({ id, role: "user", kind: "text", text: "make it", at: 1 });
const handOver: Message = { id: "b1", role: "bot", kind: "text", text: "Done: [launch-deck.pdf](C:\\work\\launch-deck.pdf)", at: 2 };
const deck = (threadId: string): ShowItem => ({ threadId, path: "C:\\work\\launch-deck.pdf", kind: "pdf" });

let host: HTMLDivElement;
let root: Root;
let open: unknown[] = [];

function Probe({ thread, messages }: { thread: string; messages: Message[] }) {
  useAutoShow(thread, messages, true);
  open = [useShowItem(), useMediaThread(), useMapThread(), useTimelineThread(), useToolsThread()];
  return null;
}

const render = (thread: string, messages: Message[] = []) => act(async () => root.render(createElement(Probe, { thread, messages })));

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 206 })));
  host = document.createElement("div");
  root = createRoot(host);
  open = [];
});
afterEach(() => { act(() => root.unmount()); act(() => closeShow()); localStorage.clear(); vi.unstubAllGlobals(); });

it("keeps each chat's tabs, their order and its open tab across a reload", async () => {
  await act(async () => {
    showMedia("t1");
    showItem(deck("t1"));
    showMap("t1");
    moveTab("t1", "map", "media");
    showItem(deck("t1"));
    showTimeline("t2");
    showMedia("t2");
    moveTab("t2", "timeline", null);
    showTimeline("t2");
    closeShow();
  });
  vi.resetModules();
  const restarted = await import("./show-pane");
  expect(restarted.paneTabs("t1")).toEqual(["map", "media", deck("t1")]);
  expect(restarted.paneTabs("t2")).toEqual(["media", "timeline"]);
  let seen: unknown[] = [];
  const After = () => { seen = [restarted.useShowItem(), restarted.useTimelineThread()]; return null; };
  await act(async () => root.render(createElement(After)));
  await act(async () => restarted.togglePane("t1", "idle"));
  expect(seen).toEqual([deck("t1"), null]);
  await act(async () => restarted.togglePane("t1", "idle"));
  await act(async () => restarted.togglePane("t2", "idle"));
  expect(seen).toEqual([null, "t2"]);
});

it.each(["terminal", "folders"] as const)("comes back on %s in its place after a restart, with nothing an older build can't read", async (tab) => {
  const thread = tab === "terminal" ? "t10" : "t13";
  await act(async () => {
    showMedia(thread);
    if (tab === "terminal") showTerminal(thread);
    else showFolders(thread);
    showMap(thread);
    moveTab(thread, "map", null);
    if (tab === "terminal") showTerminal(thread);
    else showFolders(thread);
    showMedia("t11");
    closeShow();
  });
  expect(`${localStorage.getItem(PANE_TABS_KEY)}${localStorage.getItem(PANE_TAB_KEY)}`).not.toContain(tab);
  vi.resetModules();
  const restarted = await import("./show-pane");
  expect(restarted.paneTabs(thread)).toEqual(["media", tab, "map"]);
  await act(async () => restarted.togglePane(thread, "idle"));
  expect(restarted.onTab(thread)).toBe(tab);
  await act(async () => { restarted.closeShow(); restarted.togglePane("t11", "idle"); });
  expect(restarted.onTab("t11")).toBe("media");
});

it("a visit to the terminal by key leaves the pane's last tab as it was", async () => {
  await act(async () => { showMedia("t12"); showMap("t12"); });
  const hop = paneHop("t12")!;
  await act(async () => { showTerminal("t12"); endPaneHop(hop); closeShow(); togglePane("t12", "idle"); });
  expect(onTab("t12")).toBe("map");
});

it("closing the open tab makes its neighbour the chat's last tab, and closing the last one shows the tool list", async () => {
  await act(async () => { showTimeline("t3"); showMedia("t3"); showMap("t3"); closeTab("t3", "map", "media"); });
  await render("t3");
  expect(open).toEqual([null, "t3", null, null, null]);
  await act(async () => closeShow());
  await act(async () => togglePane("t3", "idle"));
  expect(open).toEqual([null, "t3", null, null, null]);
  await act(async () => closeTab("t3", "timeline", null));
  expect(open).toEqual([null, "t3", null, null, null]);
  await act(async () => closeTab("t3", "media", null));
  expect(open).toEqual([null, null, null, null, "t3"]);
  expect(paneTabs("t3")).toEqual([]);
});

it("a file that opens on its own becomes a tab but not the chat's last tab, and a click makes it one", async () => {
  await act(async () => { showMap("t4"); closeShow(); });
  expect(paneTabs("t4")).toEqual(["map"]);
  await render("t4", [user("u1")]);
  await render("t4", [user("u1"), handOver]);
  expect(open[0]).toEqual(deck("t4"));
  expect(paneTabs("t4")).toEqual(["map", deck("t4")]);
  await act(async () => closeShow());
  await act(async () => togglePane("t4", "idle"));
  expect(open).toEqual([null, null, "t4", null, null]);
  await act(async () => closeShow());
  await act(async () => showItem(deck("t4")));
  await act(async () => closeShow());
  await act(async () => togglePane("t4", "idle"));
  expect(open).toEqual([deck("t4"), null, null, null, null]);
});

it("going back from the terminal skips a tab closed meanwhile for another tab, else the tool list", async () => {
  await act(async () => { showMedia("t5"); showItem(deck("t5")); });
  const hop = paneHop("t5")!;
  await act(async () => { showTerminal("t5"); closeTab("t5", tabKey(deck("t5")), null); });
  await act(async () => endPaneHop(hop));
  await render("t5");
  expect(open).toEqual([null, "t5", null, null, null]);
  await act(async () => { showItem(deck("t6")); });
  const only = paneHop("t6")!;
  await act(async () => { showTerminal("t6"); closeTab("t6", tabKey(deck("t6")), null); });
  await act(async () => endPaneHop(only));
  await render("t6");
  expect(open).toEqual([null, null, null, null, "t6"]);
});

it("a joined group opens on Activity like its host, then offers the tools when its last tab closes", async () => {
  const joined = "joined:r1";
  let working: string | null = null;
  const Working = () => { working = useWorkersThread(); return null; };
  await act(async () => root.render(createElement("div", null, createElement(Working), createElement(Probe, { thread: joined, messages: [] }))));
  await act(async () => togglePane(joined, undefined, "activity"));
  expect([working, open[4]]).toEqual([joined, null]);
  await act(async () => closeShow());
  await act(async () => { showMedia(joined); closeTab(joined, "media", null); });
  expect([working, open[4]]).toEqual([null, joined]);
  await act(async () => { closeShow(); togglePane("t9"); });
  expect([working, open[4]]).toEqual([null, "t9"]);
});
