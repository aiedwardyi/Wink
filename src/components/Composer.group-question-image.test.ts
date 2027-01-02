// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { groupPresenceResponder } from "@/lib/group-routing";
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
  id, threadId: `thread-${id}`, name: instanceId, title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: false, activity: "idle",
  modelSelection: { instanceId, model: "m" },
});

const textOnly = member("b-text", "text");
const vision = member("b-vision", "vision");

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
  group.defaultResponder = { kind: "member", botId: members[0]!.id };
  group.messages = [{
    id: "ask", role: "bot", kind: "options", at: 1, from: { botId: members[1]!.id, name: members[1]!.name, color: "blue" },
    card: { askUser: true, staysOpen: true, title: "Question", subtitle: "What did the screen show?", options: [] }
  }];
  const posts: Array<Record<string, unknown>> = [];
  localStorage.setItem("omb-draft-attachments", JSON.stringify({
    [`group:${group.id}:${group.threadId}`]: [{ kind: "image", id: "img", path: "/tmp/shot.png", name: "shot.png", size: 3, mime: "image/png" }],
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() { }, removeEventListener() { } }));
  vi.stubGlobal("EventSource", FakeEventSource);
  const instances = [
    { instanceId: "text", capabilities: { images: false }, models: { options: [] } },
    { instanceId: "vision", capabilities: { images: true }, models: { options: [] } },
  ];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: members, groups: [group], computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances });
    if (init?.method !== "POST") return Response.json({ error: "not in this test" }, { status: 404 });
    posts.push(JSON.parse(String(init.body)));
    return Response.json({ ok: true, threadId: group.threadId }, { status: 202 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => { });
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
  // Route capability data through a real store frame inside React act.
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "instances", instances }), lastEventId: "c2" });
  });
  expect(store.state.instances).toHaveLength(2);
  const box = host.querySelector("textarea")!;
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
    box.setSelectionRange(value.length, value.length);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const send = () => act(async () =>
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })));
  const alert = () => host.querySelector("[role='alert']")?.textContent ?? null;
  return { posts, type, send, alert, group };
}

const refused = "This AI can't take pictures directly. You can switch this bot to an AI that can.";

it.each([
  { lead: textOnly, asker: vision, allow: true },
  { lead: vision, asker: textOnly, allow: false },
])("P1 image check follows the asking bot ($asker.name) over the lead ($lead.name)", async ({ lead, asker, allow }) => {
  const members = [lead, asker];
  const ui = await mount(members);
  await ui.type("The screen is attached");
  const target = groupPresenceResponder({ sendId: "s", text: "The screen is attached" }, ui.group, members);
  expect(target?.id).toEqual(asker.id);
  await ui.send();
  const result = { lead: lead.name, target: target?.name, imagePosts: ui.posts.filter(x => String(x.text).includes("<attached-image")).length, alert: ui.alert() };
  expect(result).toMatchObject({ imagePosts: allow ? 1 : 0, alert: allow ? null : refused });
});
it("C1 explicit vision tag permits this same attachment", async () => {
  const ui = await mount([textOnly, vision]);
  await ui.type("@vision please check");
  await ui.send();
  expect(ui.posts.some(x => String(x.text).includes("<attached-image"))).toBe(true);
});
