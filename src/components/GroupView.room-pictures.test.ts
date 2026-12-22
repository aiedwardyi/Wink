// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Group, Message } from "@/state/store";

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return { ...actual, useStore: () => ({ state: { bots: [], instances: [], config: {} }, dispatch: () => undefined }), useStoreDispatch: () => () => undefined };
});

import { I18nProvider } from "@/lib/i18n";
import { Transcript } from "./GroupView";

const CAT = { id: "c".repeat(24), name: "cat.png", type: "image/png", bytes: 9, sha256: "0".repeat(64) };
const group = { id: "room-1", name: "Room", threadId: "t1", memberIds: [], messages: [], hosted: { roomId: "r1" } } as unknown as Group;
const picture: Message = {
  id: "m1", role: "bot", kind: "text", at: 1, text: "A cat", roomEntryId: "e1", roomFiles: [CAT],
  author: { kind: "bot", id: "tb-1", name: "포키", owner: "jj" }, from: { botId: "tb-1", name: "포키", color: "teal" },
};

let root: ReturnType<typeof createRoot> | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  vi.stubGlobal("EventSource", class { onmessage = null; close() {} });
});

afterEach(async () => {
  await act(async () => root?.unmount());
  vi.unstubAllGlobals();
  root = null;
  document.body.innerHTML = "";
});

describe("a teammate bot's picture in the host's chat", () => {
  it("shows the picture, not just its caption", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(I18nProvider, null, createElement(Transcript, {
      group, members: [], messages: [picture], transcript: [picture], streamingMessage: null, dock: null, onReply: () => undefined, onMessageMenu: () => undefined, workers: [],
    }))));
    expect([...host.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toContain(`/api/rooms/r1/files/${CAT.id}/preview`);
    expect(host.textContent).toContain("A cat");
  });
});

describe("a bot's file links in the host's chat", () => {
  const text = "[song](C:\\w\\song.mp4)\n\n[report](C:\\w\\report.docx)";
  const own: Message = { id: "m1", role: "bot", kind: "text", at: 1, text, roomEntryId: "e1", from: { botId: "bot-1", name: "Bot", color: "teal" } };
  // a teammate's bot can carry a local bot's id and name
  const theirs: Message = { ...own, author: { kind: "bot", id: "bot-1", name: "Bot", owner: "p1" } };

  async function shown(message: Message, answer: () => Response) {
    vi.mocked(fetch).mockImplementation(async (url) => (String(url).includes("/linked-file?") ? answer() : new Response("{}", { status: 404 })));
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    await act(async () => root!.render(createElement(I18nProvider, null, createElement(Transcript, {
      group, members: [], messages: [message], transcript: [message], streamingMessage: null, dock: null, onReply: () => undefined, onMessageMenu: () => undefined, workers: [],
    }))));
    return host.querySelector("[data-orbit-message-content]")!;
  }
  const tapAll = async (body: Element) => {
    for (const button of body.querySelectorAll("button")) await act(async () => button.click());
  };

  it("plays this PC's own bot's clip in the message on a phone", async () => {
    const body = await shown(own, () => new Response("x", { status: 206 }));
    expect(body.querySelector("video")?.getAttribute("src")).toBe(`/api/threads/t1/linked-file?path=${encodeURIComponent("C:\\w\\song.mp4")}`);
  });

  it("says a file outside the bot's folder can't open on a phone, never that it is gone", async () => {
    const body = await shown(own, () => Response.json({ error: "not found", reason: "outside" }, { status: 404 }));
    await tapAll(body);
    expect(body.textContent).toContain("This file is outside the bot's folder, so it can't open here.");
    expect(body.textContent).not.toContain("no longer exists");
  });

  it("asks for nothing and claims nothing about a file a teammate's bot named, on a phone", async () => {
    const body = await shown(theirs, () => Response.json({ error: "not found" }, { status: 404 }));
    await tapAll(body);
    expect(body.textContent).toBe("song\nreport");
    expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("/linked-file?"))).toEqual([]);
  });

  it("opens nothing on this PC from a teammate's bot's link in the desktop app", async () => {
    const openFile = vi.fn(async () => undefined);
    vi.stubGlobal("ogb", { openFile });
    await tapAll(await shown(theirs, () => Response.json({ error: "not found" }, { status: 404 })));
    expect(openFile).not.toHaveBeenCalled();
    await act(async () => root?.unmount());
    await tapAll(await shown(own, () => Response.json({ error: "not found" }, { status: 404 })));
    expect(openFile).toHaveBeenCalledWith("C:\\w\\song.mp4", undefined);
  });
});

it("removes the host bot's inline preview when its room file is deleted", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  const screen: Message = { ...picture, kind: "screen", shown: true };
  const render = (message: Message) => act(async () => root!.render(createElement(I18nProvider, null, createElement(Transcript, {
    group, members: [], messages: [message], transcript: [message], streamingMessage: null, dock: null, onReply: () => undefined, onMessageMenu: () => undefined, workers: [],
  }))));
  await render(screen);
  expect(host.querySelector(`img[src="/api/rooms/r1/files/${CAT.id}/preview"]`)).toBeTruthy();
  await render({ ...screen, roomFiles: [{ ...CAT, deleted: true }] });
  expect(host.querySelector(`img[src="/api/rooms/r1/files/${CAT.id}/preview"]`)).toBeNull();
  expect(host.textContent).toContain("A cat");
});
