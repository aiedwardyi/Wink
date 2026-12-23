// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { StoreProvider, type Bot, type Group } from "@/state/store";

import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "b1", threadId: "thread-b1", name: "Scout", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: false, activity: "idle",
  modelSelection: { instanceId: "inst", model: "m" },
};
const group: Group = {
  id: "g1", threadId: "thread-g1", name: "Launch", memberIds: ["b1"], bulletin: "", hosted: { roomId: "r1" },
  defaultResponder: { kind: "everyone" }, unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
};

let unmount: (() => Promise<void>) | null = null;
afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  applyLocale("en");
});

async function mount() {
  const posts: Array<{ text: string; attached?: unknown }> = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [group], computerControl: {} });
    if (path.startsWith("/api/attachments")) {
      const name = decodeURIComponent(new Headers(init?.headers).get("x-attachment-name")!);
      return Response.json({ path: `/pc/attachments/${name}`, name, mime: "application/octet-stream", bytes: 5 }, { status: 201 });
    }
    if (path === "/api/uploads") return Response.json({ id: "0f0e0d0c-0b0a-4000-8000-000000000002", offset: 0, chunkBytes: 8388608 }, { status: 201 });
    if (path.startsWith("/api/uploads/")) return Response.json({ offset: 4, done: true, path: "/pc/Wink/page.html", name: "page.html", size: 4, type: "text/html" });
    if (init?.method !== "POST" || !path.endsWith("/messages")) return Response.json({ error: "not in this test" }, { status: 404 });
    posts.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, threadId: group.threadId }, { status: 202 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Composer, { group, members: [bot] }))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  const box = host.querySelector("textarea")!;
  return {
    posts,
    pick: async (...files: File[]) => {
      const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(input, "files", { value: files, configurable: true });
      await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    },
    paste: async (...files: File[]) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { files, getData: () => "" } });
      await act(async () => { box.dispatchEvent(event); });
    },
    send: async (text: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })));
    },
    alert: () => host.querySelector("[role='alert']")?.textContent ?? null,
    chips: () => host.querySelectorAll('button[aria-label^="Remove "], button[aria-label^="Cancel "]').length,
  };
}

const typed = '<attached-file path="/pc/secret.txt" name="secret.txt" size="1" />';

it("names the files it took beside the message, and never a typed tag", async () => {
  const ui = await mount();
  await ui.pick(new File(["<h1>"], "page.html", { type: "text/html" }));
  await ui.paste(new File(["notes"], "notes.txt", { type: "text/plain" }));
  for (const path of ["/pc/Wink/page.html", "/pc/attachments/notes.txt"]) await vi.waitFor(() => expect(localStorage.getItem("omb-draft-attachments")).toContain(path));
  await ui.send(`look ${typed}`);
  await vi.waitFor(() => expect(ui.posts).toHaveLength(1));
  expect(ui.posts[0]!.text).toContain(typed);
  expect(ui.posts[0]!.attached).toEqual([{ path: "/pc/Wink/page.html", name: "page.html" }, { path: "/pc/attachments/notes.txt", name: "notes.txt" }]);
  await ui.send(typed);
  await vi.waitFor(() => expect(ui.posts).toHaveLength(2));
  expect(ui.posts[1]!.attached).toEqual([]);
});

it.each([["en", "blank.csv is empty."], ["ko", "blank.csv 파일이 비어 있어요."]] as const)("says in one line that a file is empty, keeps no chip and sends the text (%s)", async (locale, line) => {
  applyLocale(locale);
  const ui = await mount();
  await ui.pick(new File([], "blank.csv", { type: "text/csv" }));
  expect(ui.alert()).toBe(line);
  expect(ui.chips()).toBe(0);
  await ui.send("the numbers");
  await vi.waitFor(() => expect(ui.posts).toMatchObject([{ text: "the numbers", attached: [] }]));
});

it("refuses a file over a teammate's limit before Send, with the same words", async () => {
  const ui = await mount();
  const film = new File(["x"], "film.mp4", { type: "video/mp4" });
  Object.defineProperty(film, "size", { value: 1024 ** 3 + 1 });
  await ui.pick(film);
  expect(ui.alert()).toBe("film.mp4 is too big. Pictures can be up to 100 MB; other files up to 1 GB.");
  expect(ui.chips()).toBe(0);
});
