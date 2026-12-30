// @vitest-environment happy-dom
// A teammate's question whose answer is in my 1:1 with my bot, above the group's message box.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { translate } from "@/lib/i18n";
import { answerOwnerAsk } from "@/lib/team-rooms";
import { StoreProvider, useStore, type Bot, type Group } from "@/state/store";
import type { Message, OwnerAsk } from "@/state/store-types";

import { Composer } from "./Composer";
import { useOwnerAsks } from "./OwnerAsk";

const bot: Bot = {
  id: "nbs", threadId: "nbs-thread", name: "NBS", title: "", description: "", notifications: false, color: "blue", unread: false, messages: [], autoApprove: true,
  modelSelection: { instanceId: "claude", model: "claude" },
};
const group = { id: "crew", threadId: "crew-thread", name: "TK", memberIds: [bot.id], defaultResponder: { kind: "member", botId: bot.id }, messages: [], hosted: { roomId: "room" }, room: { name: "TK", people: [{ id: "mina", name: "Mina" }], joins: [] } } as unknown as Group;
let count = 0;
let asks: OwnerAsk[];
let lessons: OwnerAsk[] = [];
let messages: Message[] = [];
let refuse: false | [status: number, error: string] = false;
let canShare = true;
let shared: string[] = [];
let store: ReturnType<typeof useStore>;
const posts: Array<{ path: string; body: unknown }> = [];
let error: string | null = null;
let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLElement;

const question = (text: string, botId = bot.id): OwnerAsk => ({ id: `owner-ask-${++count}`, botId, person: { id: "mina", name: "Mina" }, text });
function Probe() {
  store = useStore();
  error = store.state.error ?? null;
  return null;
}
function View() {
  const { pins, dialog } = useOwnerAsks({ asks, lessons, group: group.name, shared, photo: () => undefined, bots: [bot], localBot: (id) => id, canShare, answer: (id, answer) => answerOwnerAsk("/api/rooms/room", id, answer) });
  return createElement("div", null, createElement(Composer, { group: { ...group, messages }, members: [bot], ownerAsks: pins }), dialog);
}
const draw = () => act(async () => root!.render(createElement(StoreProvider, null, createElement(Probe), createElement(View))));
const card = () => host.querySelector<HTMLElement>('[role="region"][data-pending-question]');
const row = () => host.querySelector<HTMLElement>("[data-question-row]");
const buttons = (within: Element | null) => [...(within?.querySelectorAll("button") ?? [])];
const press = (name: string, within: Element | null = document.body) => act(async () => {
  const found = buttons(within).find((button) => button.textContent === name || button.getAttribute("aria-label") === name);
  if (!found) throw new Error(`no ${name} button`);
  found.click();
});
const type = (value: string) => act(async () => {
  const input = host.querySelector("textarea")!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });
const send = () => act(async () => { host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
const until = (check: () => void) => vi.waitFor(async () => {
  await act(async () => {});
  check();
});

beforeEach(async () => {
  vi.useFakeTimers();
  lessons = [];
  messages = [];
  asks = [question("When is the TK dinner?\nAnd where?")];
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (init?.method === "POST") posts.push({ path, body: init.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(refuse ? { error: refuse[1] } : { ok: true, instances: [] }), { status: refuse ? refuse[0] : 200 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await draw();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  host.remove();
  root = null;
  refuse = false;
  canShare = true;
  shared = [];
  posts.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
const answers = () => posts.filter(({ path }) => path.includes("/owner-asks/"));
const answered = (id: string, answer: string) => [{ path: `/api/rooms/room/owner-asks/${id}`, body: { answer } }];

it("shows the group, who asks which bot, the words and why, with three choices and no x", () => {
  expect(card()!.getAttribute("aria-label")).toBe("Mina asks NBS");
  expect(card()!.textContent).toContain("TK");
  expect(card()!.querySelector("[data-question-body]")!.textContent).toBe("When is the TK dinner?\nAnd where?");
  expect(card()!.textContent).toContain("The answer is in your chat with NBS.");
  expect(buttons(card()).map((button) => button.textContent || button.getAttribute("aria-label"))).toEqual(["Fold question", "Allow once", "Share with everyone", "Don't allow"]);
});

it("has its Korean words", () => {
  const names = { person: "미나", bot: "NBS" };
  expect([translate("ko", "ownerAsk.asks", names), translate("ko", "ownerAsk.why", names), translate("ko", "ownerAsk.deny")])
    .toEqual(["미나 님이 NBS 봇에게 물었어요", "답이 NBS 봇과 나눈 채팅에 있어요.", "허용 안 함"]);
});

it.each([["Allow once", "allow"], ["Don't allow", "deny"]])("%s answers and takes the card away at once", async (label, answer) => {
  await press(label, card());
  expect(answers()).toEqual(answered(asks[0]!.id, answer));
  await until(() => expect(card()).toBeNull());
});

it("offers no share beside a host too old for it, and the other two still answer", async () => {
  canShare = false;
  await draw();
  expect(buttons(card()).map((button) => button.textContent).filter(Boolean)).toEqual(["Allow once", "Don't allow"]);
  await press("Don't allow", card());
  expect(answers()).toEqual(answered(asks[0]!.id, "deny"));
});

it.each<[number, string]>([[500, "no"], [503, "unavailable"]])("comes back with a word when the answer did not go through: %i %s", async (...answer) => {
  refuse = answer;
  await press("Allow once", card());
  await until(() => expect(error).toBeTruthy());
  expect(card()).not.toBeNull();
});

it("asks today's question before it shares, and stays on Not now", async () => {
  await press("Share with everyone", card());
  expect(document.body.textContent).toContain(translate("en", "teamRoom.shareTitle", { name: "NBS", group: "TK" }));
  await press("Not now");
  await until(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  expect([answers(), card() !== null]).toEqual([[], true]);
  await press("Share with everyone", card());
  await press("Share");
  await until(() => expect(answers()).toEqual(answered(asks[0]!.id, "share")));
  await until(() => expect(card()).toBeNull());
});

it("closes the share question when another screen answered first", async () => {
  await press("Share with everyone", card());
  const open = () => document.querySelector('[role="dialog"]') !== null;
  expect(open()).toBe(true);
  asks = [];
  await draw();
  expect(open()).toBe(false);
  expect(answers()).toEqual([]);
});

it("folds to its row on a typed line, which never answers it", async () => {
  await type("I'll look it up");
  await until(() => expect(row()).not.toBeNull());
  expect(row()!.textContent).toContain("Mina asks NBS");
  expect(row()!.textContent).toContain("When is the TK dinner?");
  expect(buttons(row()).some((button) => button.getAttribute("aria-label") === "Dismiss question")).toBe(false);
  await send();
  await until(() => expect(posts.some(({ path }) => path.endsWith("/messages"))).toBe(true));
  expect(answers()).toEqual([]);
  expect(row()).not.toBeNull();
});

it("goes when another screen answered, and steps between two", async () => {
  const [first] = asks;
  asks = [first!, question("Who books the room?")];
  await draw();
  expect(card()!.textContent).toContain("Who books the room?");
  await press("Previous question", card());
  expect(card()!.textContent).toContain("When is the TK dinner?");
  asks = [];
  await draw();
  await until(() => expect([card(), row()]).toEqual([null, null]));
});

it("leaves a bot on Ask when its sharing was taken back on another screen while the Auto question stands", async () => {
  await act(async () => store.dispatch({ type: "hydrate", bots: [{ ...bot, autoApprove: false }], groups: [], sidebarOrder: { sectionOrder: [], itemOrder: {} } }));
  await press("Share with everyone", card());
  await press("Share");
  shared = [bot.id];
  await draw();
  shared = [];
  await draw();
  await press("Set to Auto");
  await settle();
  expect(store.state.bots[0]!.autoApprove).toBe(false);
});

describe("what a teammate taught my bot", () => {
  const DATES = "Write dates the Korean way, like 2026년 12월 26일.";
  const body = () => card()?.querySelector("[data-question-body]")?.textContent;
  beforeEach(async () => {
    asks = [];
    lessons = [question(DATES), question("Keep it short.")];
    await draw();
    await settle();
  });

  it("shows the group, who taught which bot, the line and one question, with two choices and no x", () => {
    expect(card()!.getAttribute("aria-label")).toBe("Mina taught NBS");
    expect(card()!.textContent).toContain("TK");
    expect(body()).toBe(DATES);
    expect(card()!.textContent).toContain("Should NBS do this in your other chats too?");
    expect(buttons(card()).map((button) => button.textContent || button.getAttribute("aria-label"))).toEqual(["Fold question", "Yes, everywhere", "No, just here"]);
  });

  it("has its Korean words", () => {
    const names = { person: "미나", bot: "주노" };
    expect((["lesson.taught", "lesson.why", "lesson.everywhere", "lesson.here"] as const).map((key) => translate("ko", key, names)))
      .toEqual(["미나 님이 주노에게 알려 줬어요", "주노 봇이 다른 채팅에서도 이렇게 할까요?", "네, 어디서나", "아니요, 여기서만"]);
  });

  it.each([["Yes, everywhere", "everywhere"], ["No, just here", "here"]])("%s answers it, and the next one comes", async (label, answer) => {
    await press(label, card());
    expect(answers()).toEqual(answered(lessons[0]!.id, answer));
    await settle();
    expect(body()).toBe("Keep it short.");
  });

  it("comes back with a word when the answer did not go through", async () => {
    refuse = [500, "no"];
    await press("Yes, everywhere", card());
    await settle();
    expect([body(), Boolean(error)]).toEqual([DATES, true]);
  });

  it("the next message counts as only here, for the one on screen alone", async () => {
    await type("Thanks!");
    expect(answers()).toEqual([]);
    await send();
    await settle();
    expect(answers()).toEqual(answered(lessons[0]!.id, "here"));
  });

  it("a card that came while I was writing is not answered by that message, only by the next", async () => {
    lessons = [];
    await draw();
    await settle();
    await type("Thanks!");
    lessons = [question(DATES)];
    await draw();
    await settle();
    expect(row()!.textContent).toContain(DATES);
    await send();
    await settle();
    expect(answers()).toEqual([]);
    expect((card() ?? row())!.textContent).toContain(DATES);
    await type("See you.");
    await send();
    await settle();
    expect(answers()).toEqual(answered(lessons[0]!.id, "here"));
  });

  it("says in a quiet line which kept line a yes takes out, and only then", async () => {
    const under = () => card()!.querySelector("[data-question-body]")!.nextElementSibling!;
    expect(under().textContent).toBe("Should NBS do this in your other chats too?");
    lessons = [{ ...lessons[0]!, over: "Write prices with $& in front." }];
    await draw();
    await settle();
    expect(body()).toBe(DATES);
    expect(under().textContent).toBe("Yes replaces: “Write prices with $& in front.”");
    expect(under().className).toContain("text-ink-secondary");
    expect(under().nextElementSibling!.textContent).toBe("Should NBS do this in your other chats too?");
    expect(translate("ko", "lesson.over", { line: "짧게 써요." })).toBe("‘네’를 누르면 빠져요: “짧게 써요.”");
  });

  it("waits behind a teammate's question and behind a bot's, and a message sent then does not answer it", async () => {
    asks = [question("When is the TK dinner?")];
    await draw();
    await settle();
    expect(body()).toBe("When is the TK dinner?");
    asks = [];
    // SAFETY: the pinned question reads only these fields.
    messages = [{ id: "pick", role: "bot", kind: "options", at: Date.now(), from: { botId: bot.id, name: bot.name, color: bot.color }, card: { askUser: true, staysOpen: true, title: bot.name, subtitle: "Which hall?", options: ["Town hall", "Library"] } } as Message];
    await draw();
    await settle();
    expect(body()).toBe("Which hall?");
    await type("Wait.");
    await send();
    await settle();
    expect(answers()).toEqual([]);
    messages = [];
    await draw();
    await settle();
    expect(card()?.textContent ?? row()?.textContent).toContain(DATES);
  });
});
