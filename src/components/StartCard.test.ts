// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { I18nProvider } from "@/lib/i18n";
import { translate } from "@/lib/i18n";
import { closeShow, closeTab, onTab, paneHop, showPane, usePaneOpen } from "@/lib/show-pane";
import { pressStart, startFlow, tickStartFlow, useStartFlow, wroteHere, type StartLine } from "@/lib/start-flow";
import { duoLine } from "../../shared/start-cards";
import { StoreProvider, useStoreDispatch, useStoreSelect, type Bot, type Group, type InstanceInfo, type Message } from "@/state/store";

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
let go: ReturnType<typeof useStoreDispatch>;
function Open() {
  go = useStoreDispatch();
  const bot = useStoreSelect((state) => state.bots.find(({ id }) => id === nova.id)) ?? nova;
  const room = useStoreSelect((state) => state.groups.find(({ id }) => id === state.selectedId));
  return room ? createElement(Room, { room }) : createElement(ChatView, { bot });
}

let host: HTMLElement;
let unmount: () => Promise<void>;
/** Every room that was asked for: a duo or not. */
let made: boolean[];
let links: boolean;
/** "Let my devices use this PC". */
let reach: boolean;
let google: object;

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
  reach = true;
  google = { connected: false };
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
    if (url === "/api/phone-relay") reach = JSON.parse(String(init?.body)).enabled;
    if (url.startsWith("/api/phone-relay")) return Response.json({ available: true, configured: true, base: "wink.test", enabled: reach, state: reach ? "connected" : "off", host: "pc.wink.test", relayRttMs: 12, certNotAfter: null, lastError: null, nextRetryAt: null, problem: null });
    if (url === "/api/google-account") return Response.json(google);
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
  await vi.waitFor(() => expect(startFlow(nova.threadId)?.room).toBe("room-1"));
  await event({ kind: "group.deleted", groupId: "room-1" });
  await vi.waitFor(() => expect(go()?.disabled).toBe(false));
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

it.each([["phone", () => host.querySelector("[data-pairing-code]")?.textContent, "123451"], ["friend", () => host.querySelector<HTMLElement>("[data-room]")?.dataset.room, "room-1"]] as const)("takes %s as the yes to let devices in", async (line, there, expected) => {
  reach = false;
  await press(line);
  await vi.waitFor(() => expect(there()).toBe(expected));
  expect(reach).toBe(true);
});

const allSix = async () => {
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]:not([data-leaving])")).not.toBeNull());
};
const onCard = () => [...host.querySelectorAll<HTMLButtonElement>("[data-start-step] button")];
/** A PC that is signed out. Each login is answered by the test, or never: its browser was closed. */
const signedOut = () => {
  reach = false;
  google = { state: "signed-out" };
  const answers: (() => void)[] = [];
  const signIn = vi.fn(() => new Promise((resolve) => {
    answers.push(() => {
      google = { state: "signed-in", email: "alex@example.com" };
      resolve({ ok: true, email: "alex@example.com" });
    });
  }));
  const account = { signIn, cancel: vi.fn(async () => {}), finish: vi.fn(async () => {}) };
  vi.stubGlobal("ogb", { platform: "win32", googleAccount: account });
  return { ...account, answers };
};
const waits = () => vi.waitFor(() => expect(onCard().map((each) => each.textContent)).toEqual(["Open Again", "Cancel"]));
const waiting = async (line: "phone" | "friend") => {
  const account = signedOut();
  await press(line);
  await waits();
  return account;
};
const accountReads = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/google-account").length;
/** The account is read once the test lets it. */
const holdAccount = () => {
  const answer = vi.mocked(fetch).getMockImplementation()!;
  let open = () => {};
  const held = new Promise<void>((resolve) => { open = resolve; });
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === "/api/google-account") await held;
    return answer(url, init);
  });
  return () => act(async () => open());
};
const toModel = async () => {
  await allSix();
  await press("model");
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
};

it.each([["phone", "Show the code"], ["friend", "Make an invite link"]] as const)("says it waits for Google's login on the card of %s, and Cancel brings its button back", async (line, go) => {
  const account = await waiting(line);
  await vi.waitFor(() => expect(host.querySelector("[data-start-step] h3")?.textContent).toBe("Waiting for Google…"));
  expect(host.querySelector("[data-start-bar]")?.textContent).toContain("Your turn: finish signing in");
  await act(async () => onCard()[1]!.click());
  await vi.waitFor(() => expect(onCard().map((each) => each.textContent)).toEqual([go]));
  expect(host.querySelector("[data-start-bar]")?.textContent).not.toContain("signing in");
  expect(account.cancel).toHaveBeenCalledOnce();
});

it("ends the wait for Google with another line", async () => {
  const account = await waiting("phone");
  await allSix();
  await press("model");
  await vi.waitFor(() => expect(account.cancel).toHaveBeenCalledOnce());
  expect(account.signIn).toHaveBeenCalledOnce();
});

it("goes back to the code that stands, not to a new one", async () => {
  await press("phone");
  await vi.waitFor(() => expect(host.querySelector("[data-pairing-code]")).not.toBeNull());
  await allSix();
  await press("phone");
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === "/api/phone/pairing")).toHaveLength(1);
});

it("makes one room for whoever presses the friend's line again meanwhile", async () => {
  const answer = vi.mocked(fetch).getMockImplementation()!;
  let open = () => {};
  const held = new Promise<void>((resolve) => { open = resolve; });
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (url === "/api/groups") await held;
    return answer(url, init);
  });
  await press("friend");
  await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/groups")).toBe(true));
  await allSix();
  await press("friend");
  await act(async () => open());
  await inRoom("room-1");
  expect(made).toEqual([false]);
});

it("goes from the line to three ideas with no press between, and says what it looks at", async () => {
  await asked();
  const card = () => host.querySelector("[data-start-step]");
  await vi.waitFor(() => expect(card()?.textContent).toContain("Desktop and Downloads. I open nothing."));
  expect(card()?.textContent).toContain("Nova is reading the names");
  expect(card()?.querySelectorAll("button")).toHaveLength(0);
  const options = ["A menu page", "A quiz", "A timer"];
  await event({ kind: "message", threadId: nova.threadId, message: { id: "ideas", parentId: "said", at: Date.now(), role: "bot", kind: "options", card: { title: "Nova asks", subtitle: "Which one?", options, askUser: true } } satisfies Message });
  await vi.waitFor(() => expect([...card()!.querySelectorAll("button b")].map((each) => each.textContent)).toEqual(options));
  expect(card()?.querySelector(".start-strip")).toBeNull();
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await event({ kind: "bot", bot: { id: nova.id, threadId: nova.threadId, busy: false, activity: "idle" } });
  await vi.waitFor(() => expect(bar()).toContain("pick an idea"));
  await allSix();
  await press("build");
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  expect([...card()!.querySelectorAll("button b")].map((each) => each.textContent)).toEqual(options);
  expect(posts("/messages")).toHaveLength(1);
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

it.each(['<attached-image path="C:/cat.png" />', '<attached-file path="C:/cat.png" name="cat.png" size="9" />'])("lets the last line's card go once the picture is sent: %s", async (tag) => {
  vi.stubGlobal("ogb", { platform: "win32", pointAt: vi.fn() });
  await press("point");
  await vi.waitFor(() => expect(host.querySelector("[data-start-step]")).not.toBeNull());
  await event({ kind: "message", threadId: nova.threadId, message: { id: "photo", at: Date.now(), role: "user", kind: "text", text: `${tag}\nWhat is this?` } satisfies Message });
  expect(host.querySelector("[data-start-step]")).toBeNull();
});

it("closes the page for nobody who only typed on", async () => {
  await asked();
  for (const [parentId, id] of [["said", "one"], ["one", "two"], ["two", "three"]]) {
    await act(async () => wroteHere(nova.threadId, id));
    await event({ kind: "message", threadId: nova.threadId, message: { id, parentId, sendId: id, at: Date.now(), role: "user", kind: "text", text: id } satisfies Message });
  }
  await vi.waitFor(() => expect(host.querySelector("[data-start-bar]")).toBeNull());
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).startsWith("/api/about-you/start-card"))).toEqual([]);
});

it("shows the phone code in a browser on another computer, and makes no room", async () => {
  vi.stubGlobal("ogb", undefined);
  vi.spyOn(location, "hostname", "get").mockReturnValue("192.168.0.5");
  await press("phone");
  await vi.waitFor(() => expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123451"));
  expect(made).toEqual([]);
});

it.each(["phone", "friend"] as const)("opens Google's login once for whoever comes to %s from another line", async (line) => {
  const account = signedOut();
  await press("model");
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await allSix();
  const land = await onTheWay(line);
  await act(async () => { await vi.dynamicImportSettled(); });
  await land();
  await waits();
  expect(account.signIn).toHaveBeenCalledOnce();
  expect(account.cancel).not.toHaveBeenCalled();
});

it.each(["phone", "friend"] as const)("opens no login for whoever asks for the six again on the way to %s", async (line) => {
  const account = signedOut();
  const land = await onTheWay(line);
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  await land();
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]:not([data-leaving])")).not.toBeNull());
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(account.signIn).not.toHaveBeenCalled();
  await press(line);
  await waits();
  expect(account.signIn).toHaveBeenCalledOnce();
});

it.each(["in one go", "as a double click"])("opens one new login for two quick presses on Open Again: %s", async (how) => {
  const account = await waiting("phone");
  const again = onCard()[0]!;
  const click = (detail: number) => again.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
  if (how === "in one go") await act(async () => { again.click(); again.click(); });
  else for (const detail of [1, 2]) await act(async () => { click(detail); });
  await waits();
  expect(account.signIn).toHaveBeenCalledTimes(2);
  await act(async () => account.answers[1]!());
  await vi.waitFor(() => expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123451"));
});

it.each(["phone", "friend"] as const)("lets no device in for whoever left %s before the account was read", async (line) => {
  signedOut();
  google = { state: "signed-in", email: "alex@example.com" };
  const read = holdAccount();
  await press(line);
  await vi.waitFor(() => expect(accountReads()).toBeGreaterThan(0));
  await toModel();
  await read();
  expect(reach).toBe(false);
});

it.each(["signed-out", "signed-in"])("neither asks Google nor lets devices in behind the six opened before the account was read: %s", async (state) => {
  const account = signedOut();
  google = { state };
  const read = holdAccount();
  await press("phone");
  await vi.waitFor(() => expect(accountReads()).toBeGreaterThan(0));
  await allSix();
  await read();
  expect(account.signIn).not.toHaveBeenCalled();
  expect(reach).toBe(false);
  await press("phone");
  if (state === "signed-out") {
    await waits();
    await act(async () => account.answers[0]!());
  }
  await vi.waitFor(() => expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123451"));
  expect(account.signIn).toHaveBeenCalledTimes(state === "signed-out" ? 1 : 0);
});

it.each(["phone", "friend"] as const)("lets no device in for whoever left %s right after the login, and lets Google's tab go", async (line) => {
  const account = await waiting(line);
  const before = accountReads();
  const read = holdAccount();
  await act(async () => account.answers[0]!());
  await vi.waitFor(() => expect(accountReads()).toBeGreaterThan(before));
  await toModel();
  await read();
  await vi.waitFor(() => expect(account.finish).toHaveBeenCalledExactlyOnceWith(null));
  expect(reach).toBe(false);
});

it.each([[false, "What is this?"], [true, ""]])("puts the photo line's words only to the photo it asked for, picker cancelled: %s", async (cancelled, words) => {
  const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
  vi.spyOn(input, "click").mockImplementation(() => {});
  await act(async () => window.dispatchEvent(new CustomEvent("orbit:pick-photo", { detail: { threadId: nova.threadId, ask: "What is this?", wanted: () => true } })));
  if (cancelled) await act(async () => input.dispatchEvent(new Event("cancel", { bubbles: true })));
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], "menu.png", { type: "image/png" })] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  expect(host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!.value).toBe(words);
});

it("puts a photo that comes after the change to another line into the box without the words of the first", async () => {
  vi.stubGlobal("ogb", undefined);
  await event({ kind: "bot", bot: nova });
  const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
  const picker = vi.spyOn(input, "click").mockImplementation(() => {});
  await press("point");
  await vi.waitFor(() => expect(picker).toHaveBeenCalledOnce());
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await toModel();
  Object.defineProperty(input, "files", { configurable: true, value: [new File(["x"], "cat.png", { type: "image/png" })] });
  await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
  expect(host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!.value).toBe("");
  expect(host.querySelector("[data-start-bar]")?.textContent).toContain("Your turn: pick an AI");
});

const bar = () => host.querySelector("[data-start-bar]")?.textContent;
const posts = (end: string) => vi.mocked(fetch).mock.calls.filter(([url, init]) => String(url).endsWith(end) && init?.method === "POST");
/** Answers the first call to `end` with `answer` once the test lets it, the later ones as ever. */
const hold = (end: string, answer?: () => Response, method = "POST") => {
  const before = vi.mocked(fetch).getMockImplementation()!;
  let open = () => {};
  const held = new Promise<void>((resolve) => { open = resolve; });
  let first = true;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (!first || !String(url).endsWith(end) || init?.method !== method) return before(url, init);
    first = false;
    await held;
    return answer?.() ?? before(url, init);
  });
  return () => act(async () => {
    open();
    await new Promise((resolve) => { setTimeout(resolve); });
  });
};

it.each([[409, "before"], [403, "before"], [409, "after"], [403, "after"]] as const)("reads no names when the line was not sent: HTTP %i %s the card stands", async (status, when) => {
  const fail = hold("/messages", () => Response.json({ error: "refused here" }, { status }));
  const land = await onTheWay("build");
  if (when === "before") await fail();
  await land();
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  if (when === "after") await fail();
  await vi.waitFor(() => expect(host.querySelector("[data-start-step]")).toBeNull());
  expect(bar()).toContain("It stopped. Try once more");
  expect(startFlow(nova.threadId)?.done).toEqual([]);
  await allSix();
  const again = hold("/messages", () => Response.json({ error: "refused here" }, { status }));
  await press("build");
  await again();
  expect(posts("/messages")).toHaveLength(2);
  await vi.waitFor(() => expect(bar()).toContain("It stopped. Try once more"));
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  expect(host.querySelector("[data-start-step]")).toBeNull();
  await allSix();
  await press("build");
  await vi.waitFor(() => expect(host.querySelector("[data-start-step]")?.textContent).toContain("Nova is reading the names"));
  expect(posts("/messages")).toHaveLength(3);
});

/** The one link of the group, and what was put on the clipboard. */
const sharing = () => {
  const before = vi.mocked(fetch).getMockImplementation()!;
  const copied: string[] = [];
  const link: { on: boolean; press?: string } = { on: false };
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(async (text) => { copied.push(text); });
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const [, left] = String(url).split("/guest-link/");
    if (String(url).endsWith("/guest-link") && init?.method !== "DELETE") link.press = init?.body ? JSON.parse(String(init.body)).press : undefined;
    const answer = await before(left ? String(url).replace(`/${left}`, "") : url, init);
    if (String(url).endsWith("/guest-link") && answer.ok && init?.method === "POST") link.on = true;
    if (left && left === link.press) link.on = false;
    return answer;
  });
  return { copied, link };
};
const ways = {
  "the six": allSix,
  "another line": async () => { await allSix(); await press("model"); await vi.waitFor(() => expect(startFlow(nova.threadId)?.line).toBe("model")); await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull()); },
  "another chat": async () => { await event({ kind: "group", group: roomOf("elsewhere") }); await act(async () => go({ type: "select", id: "elsewhere" })); },
};
type Way = keyof typeof ways;
const cases = (["the six", "another line", "another chat"] as const).flatMap((way) => (["/api/groups", "/share", "/guest-link"] as const).map((end) => [way, end] as const));

it.each(cases)("brings nobody into the group and leaves no link for whoever went to %s before %s was answered", async (way: Way, end) => {
  const { copied, link } = sharing();
  const release = hold(end);
  await press("friend");
  await vi.waitFor(() => expect(posts(end)).toHaveLength(1));
  await ways[way]();
  await release();
  await vi.waitFor(() => expect(link.on).toBe(false));
  expect(posts("/guest-link")).toHaveLength(end === "/guest-link" ? 1 : 0);
  expect(host.querySelector<HTMLElement>("[data-room]")?.dataset.room).toBe(way === "another chat" ? "elsewhere" : undefined);
  expect(Boolean(host.querySelector("[data-start-card]"))).toBe(way === "the six");
  expect(copied).toEqual([]);
  expect(startFlow(nova.threadId)?.room).toBe(way === "another line" ? undefined : "room-1");

  if (way === "another chat") await act(async () => go({ type: "select", id: nova.id }));
  else if (way === "another line") await allSix();
  await act(async () => { await vi.dynamicImportSettled(); });
  await press("friend");
  await inRoom("room-1");
  expect(made).toEqual([false]);
  expect(link.on).toBe(true);
  await vi.waitFor(() => expect(copied).toEqual(["https://wink.test/r/1"]));
});

it("keeps the link of a new press when the one left behind ends", async () => {
  const { copied, link } = sharing();
  const release = hold("/guest-link");
  await press("friend");
  await vi.waitFor(() => expect(posts("/guest-link")).toHaveLength(1));
  await ways["another chat"]();
  await act(async () => go({ type: "select", id: nova.id }));
  await act(async () => { await vi.dynamicImportSettled(); });
  await allSix();
  await press("friend");
  await inRoom("room-1");
  await vi.waitFor(() => expect(copied).toHaveLength(1));
  await release();
  expect(posts("/guest-link")).toHaveLength(2);
  expect(link.on).toBe(true);
  expect(copied).toHaveLength(1);
});

it.each(["the same line", "another line", "the list of chats"])("keeps the guest of whoever is back in the group before the link was answered: %s", async (by) => {
  const { copied, link } = sharing();
  const release = hold("/guest-link");
  await press("friend");
  await vi.waitFor(() => expect(posts("/guest-link")).toHaveLength(1));
  await ways[by === "another line" ? by : "the six"]();
  await event({ kind: "group", group: { ...roomOf("room-1"), hosted: { roomId: "host" }, visitors: { since: 1, here: 1 } } });
  if (by === "the list of chats") await act(async () => go({ type: "select", id: "room-1" }));
  else {
    if (by === "another line") await allSix();
    await press("friend");
  }
  await inRoom("room-1");
  await release();
  expect(link.on).toBe(true);
  expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "DELETE")).toEqual([]);
  expect(host.querySelector<HTMLElement>("[data-room]")?.dataset.room).toBe("room-1");
  expect(copied).toEqual([]);
  expect(made).toEqual([false]);
});

it.each(["the same line", "the list of chats"])("leaves no link for whoever only looked into the group before it was answered: %s", async (by) => {
  const { copied, link } = sharing();
  const release = hold("/guest-link");
  await press("friend");
  await vi.waitFor(() => expect(posts("/guest-link")).toHaveLength(1));
  await ways["the six"]();
  await event({ kind: "group", group: { ...roomOf("room-1"), hosted: { roomId: "host" }, visitors: { since: 1, here: 0 } } });
  if (by === "the list of chats") await act(async () => go({ type: "select", id: "room-1" }));
  else await press("friend");
  await inRoom("room-1");
  await ways["another chat"]();
  await release();
  await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1));
  expect(link.on).toBe(false);
  expect(copied).toEqual([]);
});

it.each([["there", 1, []], ["away for a moment", 0, [{ id: "visitor-finch", name: "Finch", joinedAt: 2, here: false }]]] as const)("keeps the link a guest came in by when it is answered in another chat: %s", async (_, here, guests) => {
  const release = hold("/guest-link", () => Response.json({ on: true, open: true, url: "https://wink.test/r/1", madeAt: 1, guests }));
  await press("friend");
  await vi.waitFor(() => expect(posts("/guest-link")).toHaveLength(1));
  await ways["another chat"]();
  await event({ kind: "group", group: { ...roomOf("room-1"), hosted: { roomId: "host" }, visitors: { since: 1, here } } });
  await release();
  expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === "DELETE")).toEqual([]);
});

it.each(["phone", "friend"] as const)("lets no device in behind the six opened while Google's login for %s was open", async (line) => {
  const account = await waiting(line);
  await allSix();
  await act(async () => account.answers[0]!());
  await vi.waitFor(() => expect(account.finish).toHaveBeenCalledExactlyOnceWith(null));
  expect(reach).toBe(false);
  expect(host.querySelector("[data-start-card]:not([data-leaving])")).not.toBeNull();
  await press(line);
  if (line === "friend") await inRoom("room-1");
  else await vi.waitFor(() => expect(host.querySelector("[data-pairing-code]")?.textContent).toBe("123451"));
  expect(reach).toBe(true);
  expect(account.signIn).toHaveBeenCalledOnce();
});

const signedIn = (authenticated: boolean) => event({ kind: "instances", instances: [{ ...claude, snapshot: { ...claude.snapshot, authenticated } }] });

it("sends nothing for whoever went back to the six from the sign-in, until the line is pressed again", async () => {
  await signedIn(false);
  await press("build");
  await vi.waitFor(() => expect(host.querySelector(".start-coins")).not.toBeNull());
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await allSix();
  await signedIn(true);
  expect(posts("/messages")).toEqual([]);
  expect(host.querySelector("[data-start-card]:not([data-leaving])")).not.toBeNull();
  await press("build");
  await vi.waitFor(() => expect(posts("/messages")).toHaveLength(1));
});

it("keeps what was typed before the sign-in for whoever went back to the six", async () => {
  const typed = vi.fn();
  window.addEventListener("orbit:send-typed", typed);
  await signedIn(false);
  await act(async () => pressStart(nova.threadId, { text: "Plan my week" }));
  await vi.waitFor(() => expect(host.querySelector(".start-coins")).not.toBeNull());
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await allSix();
  await signedIn(true);
  const dial = vi.fn();
  window.addEventListener("orbit:open-model-picker", dial);
  await press("model");
  await vi.waitFor(() => expect(dial).toHaveBeenCalledOnce());
  expect(typed).not.toHaveBeenCalled();
  window.removeEventListener("orbit:open-model-picker", dial);
  window.removeEventListener("orbit:send-typed", typed);
});

it.each([["at the card", true], ["at the card", false], ["pressed again meanwhile", false]] as const)("is done with the other AI once the PC took it: %s, taken %s", async (where, taken) => {
  const other = { instanceId: "codex", model: "gpt" };
  const release = hold("/api/bots/nova", () => taken ? Response.json({ bot: { ...nova, modelSelection: other } }) : Response.json({ error: "refused here" }, { status: 403 }), "PATCH");
  await press("model");
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await act(async () => go({ type: "setModel", botId: nova.id, selection: other }));
  expect(bar()).toContain("Your turn: pick an AI");
  if (where !== "at the card") {
    await allSix();
    await press("point");
    await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
    await toModel();
  }
  await release();
  await vi.waitFor(() => expect(bar()).toContain(taken ? "Done. What comes next?" : "Your turn: pick an AI"));
  expect(startFlow(nova.threadId)?.done).toEqual(taken ? ["model"] : []);
});

it("goes back into the friend's group with its link after another line", async () => {
  const { copied } = sharing();
  await tried("friend");
  await toModel();
  await allSix();
  await press("friend");
  await inRoom("room-1");
  expect(made).toEqual([false]);
  expect(posts("/guest-link")).toHaveLength(1);
  expect(copied).toHaveLength(1);
});

it("makes one group for whoever is back from another line before it stood", async () => {
  const { copied } = sharing();
  const release = hold("/api/groups");
  await press("friend");
  await vi.waitFor(() => expect(posts("/api/groups")).toHaveLength(1));
  await toModel();
  await allSix();
  await press("friend");
  await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
  await release();
  await inRoom("room-1");
  expect(made).toEqual([false]);
  await vi.waitFor(() => expect(copied).toHaveLength(1));
});

it("makes no group behind the six opened before the PC was reached", async () => {
  const before = vi.mocked(fetch).getMockImplementation()!;
  let open = () => {};
  const held = new Promise<void>((resolve) => { open = resolve; });
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).startsWith("/api/phone-relay")) await held;
    return before(url, init);
  });
  await press("friend");
  await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).startsWith("/api/phone-relay"))).toBe(true));
  await allSix();
  await act(async () => open());
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(made).toEqual([]);
  await press("friend");
  await inRoom("room-1");
});

it("makes the link in the same group when sharing failed, and asks to send none before", async () => {
  const { copied } = sharing();
  links = false;
  await press("friend");
  await vi.waitFor(() => expect(bar()).toContain("It stopped. Try once more"));
  expect(onCard().map((each) => each.textContent)).toEqual(["Make an invite link"]);
  links = true;
  await allSix();
  await press("friend");
  await inRoom("room-1");
  expect(made).toEqual([false]);
  expect(bar()).toContain("Your turn: send the link");
  expect(copied).toEqual(["https://wink.test/r/1"]);
});

it("asks again when the group appeared before its invite address failed", async () => {
  const { copied } = sharing();
  const release = hold("/guest-link", () => Response.json({ on: true, open: true, guests: [] }));
  await press("friend");
  await vi.waitFor(() => expect(posts("/guest-link")).toHaveLength(1));
  const room = roomOf("room-1");
  await event({ kind: "group", group: { ...room, friend: { lead: nova.id, threadId: room.threadId, locale: "en" }, hosted: { roomId: "host" }, visitors: { since: 1, here: 0 } } });
  await release();
  await vi.waitFor(() => expect(bar()).toContain("It stopped. Try once more"));
  await allSix();
  await press("friend");
  await inRoom("room-1");
  expect(posts("/guest-link")).toHaveLength(2);
  expect(copied).toEqual(["https://wink.test/r/1"]);
});

it("makes a new link in the same group after End link", async () => {
  const { copied } = sharing();
  await press("friend");
  await inRoom("room-1");
  await event({ kind: "group", group: { ...roomOf("room-1"), hosted: { roomId: "host" } } });
  await vi.waitFor(() => expect(bar()).not.toContain("send the link"));
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  await act(async () => { await vi.dynamicImportSettled(); });
  await press("friend");
  await vi.waitFor(() => expect(copied).toHaveLength(2));
  await inRoom("room-1");
  expect(bar()).toContain("send the link");
  expect(made).toEqual([false]);
});

const game = "C:/work/star-hop.html";
/** As the server: the first line and the game only while nobody has written in the pair's chat. */
const pair = () => {
  const before = vi.mocked(fetch).getMockImplementation()!;
  let begun = false;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (String(url).endsWith("/api/groups/room-1/messages")) begun = true;
    if (url !== "/api/groups" || !JSON.parse(String(init?.body)).duo) return before(url, init);
    made.push(true);
    return Response.json({ group: { ...roomOf("room-1"), ...(begun && { messages: undefined }) }, ...(!begun && { scout: "Lyra", lead: "Nova", game, sendId: "first" }) });
  });
};
const played = () => onTab("thread-room-1");

it.each(["the same line", "another line first"])("opens the game again after its tab was closed: %s", async (then) => {
  pair();
  await press("duo");
  await inRoom("room-1");
  expect(played()).toBe(`file:${game}`);
  await act(async () => closeTab("thread-room-1", `file:${game}`, null));
  expect(played()).toBeNull();
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  await act(async () => { await vi.dynamicImportSettled(); });
  if (then === "another line first") {
    await press("model");
    await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
    await allSix();
  }
  await press("duo");
  await inRoom("room-1");
  await vi.waitFor(() => expect(played()).toBe(`file:${game}`));
});

it.each(["the six", "another line", "another chat"] as const)("starts no bots for whoever went to %s before the pair stood", async (way) => {
  pair();
  const release = hold("/api/groups");
  await press("duo");
  await vi.waitFor(() => expect(posts("/api/groups")).toHaveLength(1));
  await ways[way]();
  await release();
  expect(host.querySelector<HTMLElement>("[data-room]")?.dataset.room).toBe(way === "another chat" ? "elsewhere" : undefined);
  expect(posts("/room-1/messages")).toHaveLength(0);
  if (way === "another chat") await act(async () => go({ type: "select", id: nova.id }));
  else if (way === "another line") await allSix();
  await act(async () => { await vi.dynamicImportSettled(); });
  await press("duo");
  await inRoom("room-1");
  expect(played()).toBe(`file:${game}`);
  await vi.waitFor(() => expect(posts("/room-1/messages")).toHaveLength(1));
});

it("starts the two bots again, once, when their first line was refused", async () => {
  pair();
  const refuse = hold("/room-1/messages", () => Response.json({ error: "refused here" }, { status: 403 }));
  await press("duo");
  await inRoom("room-1");
  await refuse();
  await vi.waitFor(() => expect(bar()).toContain("It stopped. Try once more"));
  for (const _ of ["again", "and back"]) {
    await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
    await act(async () => { await vi.dynamicImportSettled(); });
    await press("duo");
    await inRoom("room-1");
    await vi.waitFor(() => expect(posts("/room-1/messages")).toHaveLength(2));
    expect(bar()).not.toContain("It stopped");
  }
  expect(played()).toBe(`file:${game}`);
});

const broke = (id: string, parentId: string): Message => ({ id, parentId, at: Date.now(), role: "bot", kind: "activity", tool: { name: "error: Request failed", ok: false } });

it("tries the chosen checklist again on Continue after an error", async () => {
  await asked();
  const said = (message: Message) => event({ kind: "message", threadId: nova.threadId, message });
  await said({ id: "ideas", parentId: "said", at: 2, role: "bot", kind: "options", card: { title: "Nova asks", subtitle: "Which one?", options: ["Daily checklist", "Timer"], askUser: true } });
  await said({ id: "picked", parentId: "ideas", at: 3, role: "user", kind: "text", text: "Daily checklist", answersCard: "ideas" });
  await said(broke("broke", "picked"));
  await vi.waitFor(() => expect(bar()).toContain("It stopped. Try once more"));
  await allSix();
  await press("build");
  await vi.waitFor(() => expect(posts("/messages/picked/edit")).toHaveLength(1));
  expect(JSON.parse(String(posts("/messages/picked/edit")[0]![1]?.body)).text).toBe("Daily checklist");
  expect(posts("/messages")).toHaveLength(1);
});

it("sends the line again, once, after the bot broke off", async () => {
  await asked();
  await event({ kind: "message", threadId: nova.threadId, message: broke("broke", "said") });
  await vi.waitFor(() => expect(bar()).toContain("It stopped. Try once more"));
  for (const _ of ["again", "and back"]) {
    await allSix();
    await press("build");
    await vi.waitFor(() => expect(host.querySelector("[data-start-card]")).toBeNull());
    expect(posts("/messages")).toHaveLength(2);
    expect(bar()).not.toContain("It stopped");
  }
});

it.each(["the same line", "another line first"])("lets the two bots play again, once, after one broke off: %s", async (then) => {
  pair();
  await press("duo");
  await inRoom("room-1");
  await vi.waitFor(() => expect(posts("/room-1/messages")).toHaveLength(1));
  await event({ kind: "message", threadId: "thread-room-1", message: { id: "play", at: Date.now(), role: "user", kind: "text", text: "Play.", pasted: [[0, 0]], sendId: "first" } satisfies Message });
  await event({ kind: "message", threadId: "thread-room-1", message: broke("broke", "play") });
  for (const round of [0, 1]) {
    await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
    await act(async () => { await vi.dynamicImportSettled(); });
    if (then === "another line first" && !round) {
      await toModel();
      await allSix();
    }
    await press("duo");
    await inRoom("room-1");
    await vi.waitFor(() => expect(posts("/room-1/messages")).toHaveLength(2));
  }
  expect(JSON.parse(String(posts("/room-1/messages")[1]?.[1]?.body)).text).toBe(duoLine("en", "Nova", "Lyra"));
});

const inPair = (message: Partial<Message> & { id: string }) => event({ kind: "message", threadId: "thread-room-1", message: { at: Date.now(), role: "bot", kind: "text", ...message } satisfies Message });
const toSix = async () => {
  await act(async () => host.querySelector<HTMLButtonElement>("[data-start-bar] button")!.click());
  await act(async () => { await vi.dynamicImportSettled(); });
};
const playing = async () => {
  pair();
  await press("duo");
  await inRoom("room-1");
  await vi.waitFor(() => expect(posts("/room-1/messages")).toHaveLength(1));
  await inPair({ id: "play", role: "user", text: "Play.", pasted: [[0, 0]], sendId: "first" });
};
/** The game's newest request stands in the chat. */
const delivered = (id: string, parentId: string) => inPair({ id, parentId, role: "user", text: "Play.", pasted: [[0, 0]], sendId: JSON.parse(String(posts("/room-1/messages").at(-1)?.[1]?.body)).sendId });
const detours = { "another line": toModel, "another chat": async () => { await ways["another chat"](); await act(async () => go({ type: "select", id: nova.id })); }, "nothing": async () => {} };
const back = async (way: keyof typeof detours) => {
  await toSix();
  await detours[way]();
  if (!host.querySelector("[data-start-card]:not([data-leaving])")) await allSix();
  await press("duo");
  await inRoom("room-1");
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve); }); });
};

it.each(["another line", "another chat", "nothing"] as const)("asks for the game once more, not twice, while that request waits: %s in between", async (way) => {
  await playing();
  await inPair({ ...broke("broke", "play") });
  const release = hold("/room-1/messages");
  await toSix();
  await press("duo");
  await inRoom("room-1");
  await vi.waitFor(() => expect(posts("/room-1/messages")).toHaveLength(2));
  await back(way);
  await back(way);
  expect(posts("/room-1/messages")).toHaveLength(2);
  await release();
});

it.each(["another line", "nothing"] as const)("asks for the game again when the second request was refused: %s in between", async (way) => {
  await playing();
  await inPair({ ...broke("broke", "play") });
  const refuse = hold("/room-1/messages", () => Response.json({ error: "refused here" }, { status: 403 }));
  await toSix();
  await press("duo");
  await inRoom("room-1");
  await refuse();
  await vi.waitFor(() => expect(bar()).toContain("It stopped. Try once more"));
  await back(way);
  expect(posts("/room-1/messages")).toHaveLength(3);
});

it.each([
  ["finished", { text: "Fixed the jump." }, { text: "What is the star?" }],
  ["finished, by a tap", { text: "Fixed the jump." }, { text: "1", pasted: [[0, 0]] }],
  ["stopped", { text: "I was", stopped: true }, { text: "What is the star?" }],
] satisfies [string, Partial<Message>, Partial<Message>][])("orders no game that was %s when a later answer fails", async (_, end, more) => {
  await playing();
  await inPair({ id: "end", parentId: "play", ...end });
  await inPair({ id: "more", parentId: "end", role: "user", ...more });
  await inPair({ ...broke("broke", "more") });
  await back("another line");
  await back("nothing");
  expect(posts("/room-1/messages")).toHaveLength(1);
});

it("asks for the game a third time, once, when the second one broke off too", async () => {
  await playing();
  await inPair({ ...broke("broke", "play") });
  await back("nothing");
  await delivered("again", "broke");
  await back("another line");
  expect(posts("/room-1/messages")).toHaveLength(2);
  await inPair({ ...broke("broke-2", "again") });
  await back("another line");
  await back("nothing");
  expect(posts("/room-1/messages")).toHaveLength(3);
});

it("lets an old error go once the person wrote something of their own, also while that is on its way", async () => {
  await playing();
  await inPair({ ...broke("broke", "play") });
  const release = hold("/room-1/messages");
  await act(async () => go({ type: "sendGroup", groupId: "room-1", threadId: "thread-room-1", text: "Please stop playing." }));
  await vi.waitFor(() => expect(posts("/room-1/messages")).toHaveLength(2));
  await back("another line");
  await back("nothing");
  expect(posts("/room-1/messages")).toHaveLength(2);
  await release();
  await inPair({ id: "stop", parentId: "broke", role: "user", text: "Please stop playing.", sendId: JSON.parse(String(posts("/room-1/messages").at(-1)?.[1]?.body)).sendId });
  await inPair({ ...broke("broke-2", "stop") });
  await back("another line");
  expect(posts("/room-1/messages")).toHaveLength(2);
});

it("orders no finished game again after a numbered answer was tapped and failed", async () => {
  await playing();
  await inPair({ id: "end", parentId: "play", text: "Next: 1. a boss 2. a star" });
  await inPair({ id: "more", parentId: "end", role: "user", text: "1", pasted: [[0, 0]], answersCard: "end" });
  await inPair({ ...broke("broke", "more") });
  await back("another line");
  await back("nothing");
  expect(posts("/room-1/messages")).toHaveLength(1);
});

it("does not hand out a refused game again while newer words are on their way", async () => {
  pair();
  const refuse = hold("/room-1/messages", () => Response.json({ error: "refused here" }, { status: 403 }));
  await press("duo");
  await inRoom("room-1");
  await refuse();
  await vi.waitFor(() => expect(bar()).toContain("It stopped. Try once more"));
  const release = hold("/room-1/messages");
  await act(async () => go({ type: "sendGroup", groupId: "room-1", threadId: "thread-room-1", text: "Please stop playing." }));
  await vi.waitFor(() => expect(posts("/room-1/messages")).toHaveLength(2));
  await back("another line");
  await back("nothing");
  expect(posts("/room-1/messages")).toHaveLength(2);
  await release();
});

const newer = "Just give me an idea for now.";
it.each(["failed", "refused"] as const)("makes nothing again whose first request %s once newer words are on their way", async (how) => {
  if (how === "failed") {
    await asked();
    await event({ kind: "message", threadId: nova.threadId, message: broke("broke", "said") });
  } else {
    const refuse = hold("/messages", () => Response.json({ error: "refused here" }, { status: 403 }));
    await press("build");
    await refuse();
  }
  await vi.waitFor(() => expect(bar()).toContain("It stopped. Try once more"));
  const release = hold("/messages");
  await act(async () => go({ type: "send", botId: nova.id, threadId: nova.threadId, text: newer }));
  await vi.waitFor(() => expect(posts("/messages")).toHaveLength(2));
  await allSix();
  await press("build");
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve); }); });
  expect(posts("/messages")).toHaveLength(2);
  await release();
  await event({ kind: "message", threadId: nova.threadId, message: { id: "newer", at: Date.now(), role: "user", kind: "text", text: newer, sendId: JSON.parse(String(posts("/messages")[1]?.[1]?.body)).sendId } satisfies Message });
  await event({ kind: "message", threadId: nova.threadId, message: broke("broke-2", "newer") });
  if (!host.querySelector("[data-start-card]:not([data-leaving])")) await allSix();
  await press("build");
  await act(async () => { await new Promise((resolve) => { setTimeout(resolve); }); });
  expect(posts("/messages")).toHaveLength(2);
});

it("orders no stopped game again whose first try had failed", async () => {
  await playing();
  await inPair({ ...broke("broke", "play") });
  await back("nothing");
  await delivered("again", "broke");
  await inPair({ id: "end", parentId: "again", text: "I was", stopped: true });
  await back("another line");
  expect(posts("/room-1/messages")).toHaveLength(2);
});

it("keeps the photo card while the bar still asks for the photo", async () => {
  vi.stubGlobal("ogb", undefined);
  await event({ kind: "bot", bot: nova });
  await press("point");
  await vi.waitFor(() => expect(host.querySelector("[data-start-step]")).not.toBeNull());
  await event({ kind: "message", threadId: nova.threadId, message: { id: "words", at: Date.now(), role: "user", kind: "text", text: "What is this?" } satisfies Message });
  await event({ kind: "message", threadId: nova.threadId, message: { id: "what", parentId: "words", at: Date.now(), role: "bot", kind: "text", text: "What is what?" } satisfies Message });
  expect(bar()).toContain("Your turn: choose a photo");
  expect(onCard().map((each) => each.textContent)).toEqual(["Choose a photo"]);
});

it.each([["en", "Link copied. Send it to a friend."], ["ko", "링크를 복사했어요. 친구에게 보내세요."]] as const)("sends the copied link to a friend, not to anyone (%s)", (locale, words) => {
  expect(translate(locale, "startCard.copied")).toBe(words);
});

// Last: the X holds for every test after it.
it("ends the wait for Google with the X", async () => {
  const account = await waiting("phone");
  await allSix();
  await act(async () => host.querySelector<HTMLButtonElement>(".start-x")!.click());
  await vi.waitFor(() => expect(account.cancel).toHaveBeenCalledOnce());
  expect(host.querySelector("[data-start-step]")).toBeNull();
});
