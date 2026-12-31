// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { closeShow, paneHop, showPane, usePaneOpen } from "@/lib/show-pane";
import { startFlow, tickStartFlow, useStartFlow, type StartLine } from "@/lib/start-flow";
import { StoreProvider, useStoreSelect, type Bot, type Group, type InstanceInfo, type Message } from "@/state/store";

/** The way in ends when a test lets it. */
const way = vi.hoisted(() => ({ held: undefined as Promise<void> | undefined }));
vi.mock("@/scenes/start-page/stage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/scenes/start-page/stage")>();
  return { ...actual, createStage: (made: Parameters<typeof actual.createStage>[0]) => {
    const stage = actual.createStage(made);
    return { ...stage, leave: async (room: number) => { await stage.leave(room); await way.held; } };
  } };
});
import { ChatView } from "./ChatView";
import { ShowPane } from "./ShowPane";
import StartBar from "./StartBar";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const claude: InstanceInfo = {
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "available", authenticated: true, authChecked: true },
  models: { default: "claude-model", options: [{ id: "claude-model", label: "Claude" }] },
};
const nova: Bot = {
  id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", notifications: false, color: "blue",
  unread: false, busy: false, activity: "idle", modelSelection: { mode: "automatic", instanceId: "claude", model: "claude-model" }, messages: [],
};
const roomOf = (id: string): Group => ({ id, threadId: `thread-${id}`, name: id, memberIds: [nova.id], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages: [] });

function Room({ room }: { room: Group }) {
  const flow = useStartFlow(room.threadId);
  const pane = usePaneOpen(room.threadId);
  return createElement("div", { "data-room": room.id },
    flow?.bot && createElement(StartBar, { threadId: room.threadId, flow, botId: flow.bot, rows: [] }),
    pane && createElement(ShowPane, { source: { threadId: room.threadId, messages: [] }, hidden: false }));
}
function Open() {
  const bot = useStoreSelect((state) => state.bots.find(({ id }) => id === nova.id)) ?? nova;
  const room = useStoreSelect((state) => state.groups.find(({ id }) => id === state.selectedId));
  return room ? createElement(Room, { room }) : createElement(ChatView, { bot });
}

let host: HTMLElement;
let unmount: () => Promise<void>;
/** Every room that was asked for: a duo or not. */
let made: boolean[];
let links: boolean;

let events = 1;
const event = (frame: object) => act(async () => FakeEventSource.last?.onmessage?.({ data: JSON.stringify(frame), lastEventId: `s:${++events}` }));
const press = (line: StartLine) => act(async () => host.querySelector<HTMLButtonElement>(`[data-start-line="${line}"]`)!.click());
const inRoom = (id: string) => vi.waitFor(() => expect(host.querySelector<HTMLElement>("[data-room]")?.dataset.room).toBe(id));
const tried = async (line: StartLine) => {
  await press(line);
  await inRoom("room-1");
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(host.querySelector("[data-start-card]")).not.toBeNull();
};
/** "Make me something." stands in the chat. */
const asked = async () => {
  await press("build");
  const sent = () => vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/messages"));
  await vi.waitFor(() => expect(sent()).toBeDefined());
  const { sendId } = JSON.parse(String(sent()?.[1]?.body));
  await event({ kind: "message", threadId: nova.threadId, message: { id: "said", at: Date.now(), role: "user", kind: "text", text: "Make me something.", sendId } satisfies Message });
  await act(async () => { await vi.dynamicImportSettled(); });
};

beforeEach(async () => {
  localStorage.clear();
  made = [];
  links = true;
  vi.stubGlobal("ogb", { platform: "win32" });
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let clock = performance.now();
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => setTimeout(() => run(clock += 50)));
  vi.stubGlobal("cancelAnimationFrame", clearTimeout);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url.startsWith("/api/bots?")) return Response.json({ bots: [nova], groups: [], computerControl: {} });
    if (url.startsWith("/api/instances")) return Response.json({ instances: [claude] });
    if (url.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "show" });
    if (url === "/api/phone-relay/status") return Response.json({ available: true, configured: true, base: "wink.test", enabled: true, state: "connected", host: "pc.wink.test", relayRttMs: 12, certNotAfter: null, lastError: null, nextRetryAt: null, problem: null });
    if (url === "/api/google-account") return Response.json({ connected: false });
    if (url === "/api/phone/devices") return Response.json({ phones: [], paired: null });
    if (url === "/api/phone/pairing") return Response.json({ id: "code", url: "https://pc.wink.test/pair#k=1", code: "123451", expiresAt: Date.now() + 120_000, remainingMs: 120_000 });
    if (url === "/api/groups") {
      made.push(JSON.parse(String(init?.body)).duo);
      return Response.json({ group: roomOf(`room-${made.length}`) });
    }
    if (url.endsWith("/share")) return Response.json({ code: "k7", group: { ...roomOf(url.split("/")[3]), hosted: { roomId: "host" } } });
    if (url.endsWith("/guest-link")) return links ? Response.json({ on: true, open: true, url: "https://wink.test/r/1", madeAt: 1, guests: [] }) : Response.json({}, { status: 500 });
    return Response.json({ ok: true, threadId: nova.threadId });
  }));
  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Open)))));
  unmount = () => act(async () => root.unmount());
  await act(async () => FakeEventSource.last?.onopen?.());
  await event({ kind: "hello", resumed: false, cursor: "s:1" });
  await act(async () => { await vi.dynamicImportSettled(); });
});
afterEach(async () => {
  await unmount();
  closeShow();
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shows the code after two bots played, not their room", async () => {
  await tried("duo");
  await press("phone");
  await vi.waitFor(() => expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123451"));
  expect(host.querySelector("[data-room]")).toBeNull();
});

it.each([["duo", "friend"], ["friend", "duo"]] as const)("after %s, %s opens a room of its own", async (first, second) => {
  await tried(first);
  await press(second);
  await inRoom("room-2");
  expect(made).toEqual([first === "duo", second === "duo"]);
  expect(startFlow("thread-room-2")).toMatchObject({ line: second, done: startFlow(nova.threadId)?.done });
  expect(startFlow(nova.threadId)?.open).toBeFalsy();
});

it("goes on in the room of the line that was left", async () => {
  await tried("duo");
  await press("duo");
  await inRoom("room-1");
  expect(made).toEqual([true]);
});

/** Pressed, and still on the way in. */
const onTheWay = async (line: StartLine) => {
  let land = () => {};
  way.held = new Promise((resolve) => { land = resolve; });
  await press(line);
  await vi.waitFor(() => expect(host.querySelector("[data-start-bar]")).not.toBeNull());
  expect(host.querySelector("[data-start-card]")?.hasAttribute("data-leaving")).toBe(true);
  return () => act(async () => {
    land();
    way.held = undefined;
    await new Promise((resolve) => { setTimeout(resolve); });
  });
};

it("opens the six for whoever asks on the way in", async () => {
  const land = await onTheWay("build");
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  await land();
  const page = () => host.querySelector("[data-start-card]");
  await vi.waitFor(() => expect(page()?.hasAttribute("data-leaving")).toBe(false));
  expect(page()?.querySelector('[data-start-line="build"]')?.hasAttribute("data-on")).toBe(true);
  await press("model");
  expect(startFlow(nova.threadId)?.line).toBe("model");
  await vi.waitFor(() => expect(page()).toBeNull());
});

it.each(["goes on", "asks for the six again", "leaves the chat"])("opens the dial only for whoever goes in: %s", async (then) => {
  const dial = vi.fn();
  window.addEventListener("orbit:open-model-picker", dial);
  const land = await onTheWay("model");
  if (then === "asks for the six again") await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  if (then === "leaves the chat") await unmount();
  await land();
  await vi.waitFor(() => expect(host.querySelector("[data-leaving]")).toBeNull());
  expect(dial).toHaveBeenCalledTimes(then === "goes on" ? 1 : 0);
  window.removeEventListener("orbit:open-model-picker", dial);
});

it("starts a finished line again", async () => {
  await asked();
  await act(async () => tickStartFlow(nova.threadId, "build"));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  const line = () => host.querySelector('[data-start-line="build"]');
  await vi.waitFor(() => expect(line()?.querySelector(".start-go")?.textContent).toBe("Start"));
  expect(line()?.querySelector(".start-did")).not.toBeNull();
  // Until the first one is in, a press does nothing.
  await vi.waitFor(async () => {
    if (startFlow(nova.threadId)?.done.length) await press("build");
    expect(startFlow(nova.threadId)?.done).toEqual([]);
  });
});

it("leads a finished line back into its room, not into a second one", async () => {
  await tried("friend");
  await act(async () => tickStartFlow(nova.threadId, "friend"));
  await press("friend");
  await inRoom("room-1");
  expect(made).toEqual([false]);
});

it("starts the left line again when its room was deleted", async () => {
  await tried("duo");
  await event({ kind: "group.deleted", groupId: "room-1" });
  await press("duo");
  await inRoom("room-2");
});

it("makes a new room from the card whose room was deleted", async () => {
  links = false;
  await press("friend");
  const go = () => host.querySelector<HTMLButtonElement>("[data-start-step] .start-btns button");
  await vi.waitFor(() => expect(go()?.textContent).toBe("Open the room"));
  await event({ kind: "group.deleted", groupId: "room-1" });
  expect(go()?.textContent).toBe("Make an invite link");
  links = true;
  await act(async () => go()!.click());
  await inRoom("room-2");
});

it("asks in the card alone, never for a moment above the message box", async () => {
  const boxes: string[] = [];
  const docked = (node: Node) => node instanceof Element ? [...(node.matches("[data-dock-card]") ? [node] : []), ...node.querySelectorAll("[data-dock-card]")] : [];
  const watch = new MutationObserver((changes) => changes.forEach(({ addedNodes }) => addedNodes.forEach((node) => boxes.push(...docked(node).map((box) => box.textContent ?? "")))));
  watch.observe(host, { childList: true, subtree: true });
  await press("build");
  await vi.waitFor(() => expect(startFlow(nova.threadId)?.line).toBe("build"));
  const sent = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/messages"));
  const said: Message = { id: "said", at: Date.now(), role: "user", kind: "text", text: "Make me something.", sendId: JSON.parse(String(sent?.[1]?.body)).sendId };
  await event({ kind: "message", threadId: nova.threadId, message: said });
  const card = { title: "Nova asks", subtitle: "May I look at your file names?\nI open nothing.", options: ["Look at the names", "Ideas without files"], askUser: true as const };
  await event({ kind: "message", threadId: nova.threadId, message: { id: "asks", parentId: "said", at: Date.now(), role: "bot", kind: "options", card } satisfies Message });
  await vi.waitFor(() => expect(host.querySelector("[data-start-step]")?.textContent).toContain("I open nothing."));
  watch.disconnect();
  expect(boxes).toEqual([]);
});

it("shuts the friend's side pane on the way back to all six and opens it again on the way in", async () => {
  await press("friend");
  await vi.waitFor(() => expect(paneHop("thread-room-1")).not.toBeNull());
  await act(async () => { await vi.dynamicImportSettled(); });
  await act(async () => host.querySelector<HTMLButtonElement>("[data-room] > [data-start-bar] button")!.click());
  expect(paneHop("thread-room-1")).toBeNull();
  await act(async () => { await vi.dynamicImportSettled(); });
  await press("friend");
  await inRoom("room-1");
  expect(paneHop("thread-room-1")).not.toBeNull();
});

it.each([[420, true], [620, false]])("shuts the side pane only where it leaves the six no room, chat %i px wide", async (width, shut) => {
  await asked();
  await act(async () => showPane(nova.threadId));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(width);
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  expect(paneHop(nova.threadId) === null).toBe(shut);
});

it("says when the friend is in", async () => {
  await tried("friend");
  await press("friend");
  await inRoom("room-1");
  await event({ kind: "group", group: { ...roomOf("room-1"), hosted: { roomId: "host" }, visitors: { since: 1, here: 1 } } });
  await vi.waitFor(() => expect(host.querySelector("[data-room] > [data-start-bar]")?.textContent).toContain("Your friend is here"));
});

it.each(["friend", "duo"] as const)("keeps the way back on the full page a phone shows over the chat of %s", async (line) => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} }));
  await press(line);
  await inRoom("room-1");
  await act(async () => showPane("thread-room-1"));
  await act(async () => { await vi.dynamicImportSettled(); });
  await act(async () => document.querySelector<HTMLButtonElement>(".show-pane [data-start-bar] button")!.click());
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(document.querySelector(".show-pane")).toBeNull();
  expect(host.querySelector("[data-start-card]")).not.toBeNull();
});

it("names the player that will come, and the one of a pair that stands", async () => {
  const promised = () => host.querySelector('[data-start-line="duo"]')?.getAttribute("aria-description");
  expect(promised()).toBe("Lyra plays, I repair the game live.");
  await event({ kind: "bot", bot: { ...nova, id: "lyra", threadId: "thread-lyra", name: "Lyra" } });
  await vi.waitFor(() => expect(promised()).toBe("Lyra 2 plays, I repair the game live."));
  await event({ kind: "group", group: { ...roomOf("pair"), memberIds: [nova.id, "lyra"], duo: { lead: nova.id, threadId: "thread-pair" } } });
  await vi.waitFor(() => expect(promised()).toBe("Lyra plays, I repair the game live."));
});

it("lets the last line's card go once the picture is sent", async () => {
  vi.stubGlobal("ogb", { platform: "win32", pointAt: vi.fn() });
  await press("point");
  await vi.waitFor(() => expect(host.querySelector("[data-start-step]")).not.toBeNull());
  await event({ kind: "message", threadId: nova.threadId, message: { id: "photo", at: Date.now(), role: "user", kind: "text", text: "What is this?" } satisfies Message });
  expect(host.querySelector("[data-start-step]")).toBeNull();
});
