// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, vi } from "vitest";

import { deferred, expectBehavior, fragile } from "../server/testing/fragile.ts";
import { terminalPaneCountsResponse } from "../server/terminal-snapshot.ts";
import { getDraft, getRoomHolds, setRoomHolds } from "@/lib/drafts";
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
    { id: "b2", threadId: "t2", name: "Juno", messages: [], modelSelection: { instanceId: "inst", model: "m" } },
  ],
  groups: [{ id: "g1", threadId: "gt1", name: "Crew", memberIds: ["b1"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [] }],
};

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();

  constructor() {
    FakeEventSource.last = this;
  }
}

function until<T>(label: string, find: () => T | null | undefined) {
  return vi.waitFor(() => {
    const value = find();
    if (!value) throw new Error(`Missing ${label}`);
    return value;
  }, { timeout: 5000 });
}
const watchPanel = () => document.querySelector<HTMLElement>("aside[data-verify-watch]:not([data-closing])");
const pick = (id: string) => act(async () => document.querySelector<HTMLElement>(`[data-sidebar-row-id="${id}"] [role=button]`)!.click());
const live = (frame: unknown) => act(async () => FakeEventSource.last!.onmessage?.({ data: JSON.stringify(frame), lastEventId: "" }));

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
async function walk(fixture: unknown, route: (url: string, init?: RequestInit) => Promise<Response> | undefined) {
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify(fixture));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json(fixture);
    return route(String(url), init) ?? new Promise<Response>(() => {});
  }));
  await act(async () => root.render(createElement(App)));
  await live({ kind: "hello", resumed: false, cursor: "c0" });
  await until("composer", () => document.querySelector("textarea[data-orbit-composer]"));
}

function pressKey(key: string) {
  return act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "Key" + key, key: key.toLowerCase(), altKey: true, bubbles: true, cancelable: true })));
}

fragile("A5 leaves the pane closed when another chat's folder listing arrives", async () => {
  const folder = "C:\\work\\weekly";
  const bots = [{ ...chats.bots[0], messages: [{ id: "folder1", role: "bot", kind: "text", at: 1, text: `[Weekly folder](${folder})` }] }, chats.bots[1]];
  const listing = deferred<Response>();
  let requested = false;
  await walk({ ...chats, bots, selectedId: "b1" }, (url) => {
    if (url.includes("/linked-file?")) return Promise.resolve(Response.json({ error: "no file" }, { status: 404 }));
    if (!url.includes("/linked-folder?")) return;
    requested = true;
    return listing.promise;
  });
  const link = await until("folder link", () => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.title === folder));
  await act(async () => link.click());
  await until("folder request", () => requested);
  for (const id of ["b2", "g1", "b1", "g1", "b2"]) {
    if (id === "g1") await act(async () => document.querySelector<HTMLButtonElement>('[data-sidebar-row-id="g1"] > button')!.click());
    else await pick(id);
  }
  await pressKey("P");
  await until("Media pane", () => watchPanel()?.dataset.tab === "media");
  await pressKey("P");
  await until("pane closure", () => !watchPanel());

  await act(async () => listing.resolve(Response.json({ files: [], more: 0 })));
  expectBehavior("A5", watchPanel()?.dataset.tab ?? null, null, "media");
});

async function holdRoomSend(stopInDirectChat: boolean) {
  const text = "wait for my review";
  const bots = [{ ...chats.bots[0], busy: true, workingThreadId: "gt1", activity: "working" }, chats.bots[1]];
  const group = { ...chats.groups[0], busyBotId: "b1", working: true };
  const posts: Array<{ url: string; text?: string }> = [];
  await walk({ ...chats, bots, groups: [group], selectedId: "g1" }, (url, init) => {
    if (init?.method !== "POST") return;
    posts.push({ url, text: JSON.parse(String(init.body ?? "{}")).text });
    return Promise.resolve(Response.json({ ok: true, threadId: "gt1", idle: true, returned: [] }));
  });
  const box = document.querySelector<HTMLTextAreaElement>("textarea[data-orbit-composer]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, ctrlKey: true, bubbles: true, cancelable: true })));
  const id = "group:g1:gt1";
  expect(getRoomHolds(localStorage, id).map((line) => line.text)).toEqual([text]);
  expect(posts.some((post) => post.url.endsWith("/messages"))).toBe(false);
  await pick("b2");
  await pick("b1");
  if (stopInDirectChat) {
    const stop = await until("Stop button", () => document.querySelector<HTMLButtonElement>('button[aria-label="Stop this turn"]'));
    await act(async () => stop.click());
    expect(posts.some((post) => post.url === "/api/bots/b1/interrupt")).toBe(true);
  }
  await live({ kind: "group", group: { ...group, working: false, busyBotId: null } });
  const sent = () => posts.filter((post) => post.url === "/api/groups/g1/messages").map((post) => post.text);
  return { sent, text, id };
}

fragile("A3 does not send a held room line when Stop comes from a 1:1", async () => {
  const { sent, text, id } = await holdRoomSend(true);
  await act(async () => document.querySelector<HTMLButtonElement>('[data-sidebar-row-id="g1"] > button')!.click());
  const box = document.querySelector<HTMLTextAreaElement>("textarea[data-orbit-composer]")!;
  const restored = box.value === text || getDraft(localStorage, id) === text;
  expectBehavior("A3", { posted: sent(), restored }, { posted: [], restored: true }, { posted: [text], restored: false });
});

fragile("K7 releases a closed room's held line once on natural finish", async () => {
  const { sent, text } = await holdRoomSend(false);
  await vi.waitFor(() => expect(sent()).toEqual([text]));
});

fragile("K22 legacy room holds wait for the whole group to become idle", async () => {
  const group = { ...chats.groups[0], busyBotId: "b1", working: true };
  const id = "group:g1:gt1";
  const posts: string[] = [];
  const events = ["Natural finish", "Provider failure", "Room deadline"];
  const saveLegacyHold = (text: string, index: number) => setRoomHolds(localStorage, id, [{
    text, requestText: text, sendId: `legacy-room-hold-${index}`, threadId: "gt1", attachments: [], revision: 1,
  }]);
  saveLegacyHold(events[0], 0);
  await walk({ ...chats, groups: [group], selectedId: "b2" }, (url, init) => {
    if (url !== "/api/groups/g1/messages" || init?.method !== "POST") return;
    posts.push(JSON.parse(String(init.body)).text);
    return Promise.resolve(Response.json({ ok: true, threadId: "gt1", idle: true }));
  });
  for (const [index, text] of events.entries()) {
    if (index > 0) saveLegacyHold(text, index);
    await live({ kind: "group", group });
    await live({ kind: "group", group: { ...group, busyBotId: null } });
    expect(posts).toHaveLength(index);
    expect(getRoomHolds(localStorage, id).map((line) => line.text)).toEqual([text]);
    await live({ kind: "group", group });
    if (index > 0) await live({ kind: "message", threadId: "gt1", message: {
      id: `failure-${index}`, role: "bot", kind: "tool", at: index,
      tool: { name: text, ok: false },
    } });
    expect(posts).toHaveLength(index);
    await live({ kind: "group", group: { ...group, working: false, busyBotId: null } });
    await vi.waitFor(() => expect(posts).toEqual(events.slice(0, index + 1)));
    expect(getRoomHolds(localStorage, id)).toEqual([]);
  }
});

fragile("K25a folder links open before and after the desktop pane follows a chat", async () => {
  const folders = ["C:\\work\\weekly", "C:\\work\\archive"];
  const bots = chats.bots.map((bot, index) => ({ ...bot, messages: [{
    id: `folder-${index}`, role: "bot", kind: "text", at: 1, text: `[Folder](${folders[index]})`,
  }] }));
  const folderLink = (folder: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.title === folder);
  const show = async (folder: string) => {
    const link = await until("folder link", () => folderLink(folder));
    await act(async () => link.click());
    await until("folder in the Media pane", () => [...document.querySelectorAll<HTMLElement>('[data-kind="folder"] .show-frame-name')]
      .find((name) => name.title === folder));
  };
  const requests: string[] = [];
  await walk({ ...chats, bots, selectedId: "b1" }, (url) => {
    if (url.includes("/linked-file?")) return Promise.resolve(Response.json({ error: "no file" }, { status: 404 }));
    if (!url.includes("/linked-folder?")) return;
    const parsed = new URL(url, "http://localhost");
    requests.push(parsed.searchParams.get("path") ?? "");
    return Promise.resolve(Response.json({ files: [], more: 0 }));
  });
  await show(folders[0]);
  await pick("b2");
  await until("pane followed the second chat", () => watchPanel() && folderLink(folders[1]));
  await show(folders[1]);
  expect(requests).toEqual(folders);
});

fragile("B6 Ctrl+F does not open group Find behind Themes", async () => {
  await walk({ ...chats, selectedId: "g1" }, () => undefined);
  await pressKey("T");
  await until("Themes dialog", () => document.querySelector('[role="dialog"][aria-modal="true"]'));
  expect(document.querySelector("[data-chat-find]")).toBeNull();
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyF", key: "f", ctrlKey: true, bubbles: true, cancelable: true })));
  expectBehavior("B6", Boolean(document.querySelector("[data-chat-find]")), false, true);
});

fragile("Ctrl+F focuses group Find beside desktop Group details", async () => {
  await walk({ ...chats, selectedId: "g1" }, () => undefined);
  const button = await until("room details button", () => document.querySelector<HTMLButtonElement>('button[aria-label="Crew, Open group details"]'));
  await act(async () => button.click());
  await until("nonmodal details panel", () => document.querySelector("aside[data-room-details]"));
  const box = document.querySelector<HTMLTextAreaElement>("main textarea[data-orbit-composer]")!;
  box.focus();

  const key = new KeyboardEvent("keydown", { code: "KeyF", key: "f", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => box.dispatchEvent(key));
  expect(key.defaultPrevented).toBe(true);
  expect(document.querySelector("[data-chat-find] input")).toBe(document.activeElement);
  expect(document.querySelector("aside[data-room-details]")).not.toBeNull();
});

fragile("B7c does not poll an unavailable terminal host in a web chat", async () => {
  const failures: number[] = [];
  await walk({ ...chats, selectedId: "b1" }, (url) => {
    if (url === "/api/config") return Promise.resolve(Response.json({ features: { terminalHost: false } }));
    if (url !== "/api/terminal/pane-counts") return;
    return terminalPaneCountsResponse(null).then(({ body, status }) => {
      if (status >= 400) failures.push(status);
      return Response.json(body, { status });
    });
  });
  await act(async () => window.dispatchEvent(new Event("focus")));
  expectBehavior("B7c", [...new Set(failures)], [], [503]);
});

fragile("shows workers in an open web chat after the terminal host registers", async () => {
  let registered = false;
  let configReads = 0;
  await walk({ ...chats, selectedId: "b2" }, (url) => {
    if (url === "/api/config") {
      configReads++;
      return Promise.resolve(Response.json({ features: { terminalHost: false } }));
    }
    if (url === "/api/terminal/pane-counts") {
      return Promise.resolve(registered
        ? Response.json({ panes: { b1: ["w1"] } })
        : Response.json({ error: "terminal bridge unavailable" }, { status: 503 }));
    }
  });
  const workerStatus = () => document.querySelector('[data-sidebar-row-id="b1"] [data-sidebar-worker-status]')?.textContent ?? null;
  await until("initial config", () => configReads);
  expect(workerStatus()).toBeNull();

  registered = true;
  await live({ kind: "config", features: { terminalHost: true } });
  await pick("b1");
  await pick("b2");
  expect(workerStatus()).toBe("1 worker");
  expect(configReads).toBe(1);
});

fragile("opens Find in a 1:1 chat", async () => {
  await walk({ ...chats, selectedId: "b1" }, () => undefined);
  const key = new KeyboardEvent("keydown", { code: "KeyF", key: "f", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => window.dispatchEvent(key));
  expect(key.defaultPrevented).toBe(true);
  expect(document.querySelector("[data-chat-find] input")).toBe(document.activeElement);
});
