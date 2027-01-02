// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { getRoomHolds } from "@/lib/drafts";
import { StoreProvider, useStore, type Bot, type Group } from "@/state/store";

import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const member = (id: string, name: string, instanceId: string, busy = false): Bot => ({
  id, threadId: `thread-${id}`, name, title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy, activity: busy ? "working" : "idle",
  modelSelection: { instanceId, model: "m" },
});

const lead = member("lead", "Lead", "vision", true);
const pixel = member("pixel", "Pixel", "text");
const room: Group = {
  id: "room-h", threadId: "room-thread-h", name: "Launch", memberIds: [lead.id, pixel.id], bulletin: "",
  defaultResponder: { kind: "member", botId: lead.id }, unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
  working: true, busyBotId: lead.id,
};
const draftId = `group:${room.id}:${room.threadId}`;

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(fileName: string, failures = 0) {
  const posts: string[] = [];
  let failing = failures;
  localStorage.setItem("omb-draft-attachments", JSON.stringify({
    [draftId]: [
      { kind: "image", id: "img", path: "/tmp/shot.png", name: "shot.png", size: 3, mime: "image/png" },
      { kind: "file", id: "doc", path: `/tmp/${fileName}`, name: fileName, size: 9, type: "application/pdf" },
    ],
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [lead, pixel], groups: [room], computerControl: {} });
    if (path === "/api/instances") {
      return Response.json({ instances: [
        { instanceId: "text", capabilities: { images: false } },
        { instanceId: "vision", capabilities: { images: true } },
      ] });
    }
    if (init?.method !== "POST") return Response.json({ error: "not in this test" }, { status: 404 });
    if (path.endsWith("/messages")) posts.push(JSON.parse(String(init.body)).text);
    if (path.endsWith("/messages") && failing-- > 0) return Response.json({ error: "offline" }, { status: 500 });
    return Response.json({ ok: true, threadId: room.threadId }, { status: 202 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return createElement(Composer, { group: store.state.groups.find((group) => group.id === room.id) ?? room, members: [lead, pixel] });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(store.state.instances).toHaveLength(2));
  const box = host.querySelector("textarea")!;
  const hold = async (value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, ctrlKey: true, bubbles: true, cancelable: true })));
  };
  const settle = () => act(async () => store.dispatch({ type: "groupPatched", group: { ...room, working: false, busyBotId: null } }));
  const retry = () => act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === "Retry")!.click());
  return { host, posts, hold, settle, retry };
}

describe("held room line with a picture", () => {
  it.each(["Minutes plain.pdf", "Minutes with @Pixel.pdf"])("posts once when the turn ends, with %s attached", async (fileName) => {
    const ui = await mount(fileName);
    await ui.hold("Review this.");
    expect(getRoomHolds(localStorage, draftId)).toHaveLength(1);
    expect(ui.posts).toEqual([]);
    await ui.settle();
    await vi.waitFor(() => expect(ui.posts).toHaveLength(1));
    expect(ui.posts[0]).toContain("Review this.");
    expect(ui.posts[0]).toContain('<attached-image path="/tmp/shot.png"');
    expect(ui.posts[0]).toContain(`name="${fileName}"`);
    expect(ui.host.textContent).not.toContain("Not sent");
  });

  it("sends again from Not sent with a file named for a text-only member", async () => {
    const ui = await mount("Minutes with @Pixel.pdf", 1);
    await ui.hold("Review this.");
    await ui.settle();
    await vi.waitFor(() => expect(ui.host.textContent).toContain("Not sent"));
    await ui.retry();
    await vi.waitFor(() => expect(ui.posts).toHaveLength(2));
    expect(ui.posts[1]).toBe(ui.posts[0]);
  });
});
