// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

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

const member = (id: string, instanceId: string): Bot => ({
  id, threadId: `thread-${id}`, name: "Mira", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: false, activity: "idle",
  modelSelection: { instanceId, model: "m" },
});

const textOnly = member("mira-text", "text");
const vision = member("mira-vision", "vision");

const room = (members: Bot[]): Group => ({
  id: "room-p", threadId: "room-thread-p", name: "Launch", memberIds: members.map((m) => m.id), bulletin: "",
  defaultResponder: { kind: "mentions" }, unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
});

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(members: Bot[]) {
  const group = room(members);
  const posts: Array<Record<string, unknown>> = [];
  localStorage.setItem("omb-draft-attachments", JSON.stringify({
    [`group:${group.id}:${group.threadId}`]: [{ kind: "image", id: "img", path: "/tmp/shot.png", name: "shot.png", size: 3, mime: "image/png" }],
  }));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: members, groups: [group], computerControl: {} });
    if (path === "/api/instances") {
      return Response.json({ instances: [
        { instanceId: "text", capabilities: { images: false }, models: { options: [] } },
        { instanceId: "vision", capabilities: { images: true }, models: { options: [] } },
      ] });
    }
    if (init?.method !== "POST") return Response.json({ error: "not in this test" }, { status: 404 });
    posts.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, threadId: group.threadId }, { status: 202 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let store!: ReturnType<typeof useStore>;
  function Probe() {
    store = useStore();
    return createElement(Composer, { group, members });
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
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.setSelectionRange(value.length, value.length);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const pickRow = async (row: number) => {
    await type("@Mi");
    const rows = [...host.querySelectorAll<HTMLElement>('[role="option"]')];
    await act(async () => rows[row]!.click());
  };
  const send = () => act(async () =>
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })));
  const alert = () => host.querySelector("[role='alert']")?.textContent ?? null;
  return { posts, pickRow, send, alert, type };
}

const refused = "This AI can't take pictures directly. You can switch this bot to an AI that can.";

describe("picture to one of two bots with one name", () => {
  it("checks the image against the pick on the first of two tags", async () => {
    const ui = await mount([vision, { ...textOnly, name: "Mira Lee" }]);
    await ui.pickRow(0);
    await ui.type("@Mira Lee has it, @Mira agrees");
    await ui.send();
    expect(ui.posts).toMatchObject([{ mentionIds: [vision.id], mentionAt: [0] }]);
  });

  it.each([
    ["text-only first, picture-capable picked", [textOnly, vision], 1, true],
    ["text-only first, text-only picked", [textOnly, vision], 0, false],
    ["picture-capable first, text-only picked", [vision, textOnly], 1, false],
    ["picture-capable first, picture-capable picked", [vision, textOnly], 0, true],
  ])("%s", async (_name, members, row, allowed) => {
    const ui = await mount(members as Bot[]);
    await ui.pickRow(row as number);
    await ui.send();
    const picked = (members as Bot[])[row as number]!;
    if (allowed) {
      expect(ui.alert()).toBeNull();
      expect(ui.posts).toEqual([expect.objectContaining({ mentionIds: [picked.id] })]);
    } else {
      expect(ui.alert()).toBe(refused);
      expect(ui.posts).toEqual([]);
    }
  });
});
