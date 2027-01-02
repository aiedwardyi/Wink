// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { newestBelowView, spaceAfterNewestRow, STOP_FOLLOW_EVENT } from "@/lib/bottom-follow";
import { findRowSelector } from "@/lib/chat-find";
import { I18nProvider } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";

import { GroupView } from "./GroupView";

class FakeEventSource {
  static last: FakeEventSource;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot = (id: string, name: string): Bot => ({
  id, threadId: `t-${id}`, name, title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: false, modelSelection: { instanceId: "inst", model: "m" }, messages: [],
});
const bots: Bot[] = [bot("a", "Atlas"), bot("b", "Bolt"), bot("c", "Cleo")];
const seats = bots.map(({ id, name }) => ({ botId: id, name, engine: "codex" }));
const question: Message = { id: "q", at: 1, role: "user", kind: "text", text: "@everyone train or bus?", council: { seats } };
const answer = (id: string, from: Bot, choice: string, extra: Partial<Message> = {}): Message => ({
  id, at: 2, role: "bot", kind: "text", text: `**${choice}**\n\nBecause ${from.name} says so.`, from: { botId: from.id, name: from.name, color: from.color },
  turnLineId: "q", vote: { pick: choice.toLowerCase(), decision: choice, reason: `Because ${from.name} says so.` }, ...extra,
});
const all = [answer("r1", bots[0]!, "Train"), answer("r2", bots[1]!, "Train"), answer("r3", bots[2]!, "Bus")];
const asked = (...ids: string[]) => [{ id: "q", seats: Object.fromEntries(ids.map((id) => [id, "asked" as const])) }];

let store: ReturnType<typeof useStore>;
let host: HTMLDivElement;
let unmount: (() => Promise<void>) | undefined;
const frame = (value: object) => act(async () => FakeEventSource.last.onmessage?.({ data: JSON.stringify(value), lastEventId: "" }));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(async () => {
  await unmount?.();
  unmount = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(group: Partial<Group>) {
  const room = {
    id: "g1", threadId: "gt", name: "Room", memberIds: ["a", "b", "c"], defaultResponder: { kind: "everyone" }, bulletin: "",
    unread: false, createdAt: 1, setupCompletedAt: 1, busyBotId: null, messages: [], ...group,
  } as Group;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url) === "/api/bots?messages=200"
    ? Response.json({ bots, groups: [room], computerControl: {} })
    : String(url).includes("/messages") ? new Promise<Response>(() => {}) : Response.json({}, { status: 404 })));
  function Probe() {
    store = useStore();
    const current = store.state.groups.find((candidate) => candidate.id === store.state.selectedId);
    return current ? createElement(GroupView, { group: current }) : null;
  }
  host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(Probe)))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await frame({ kind: "hello", resumed: false, cursor: "s:0" });
  await act(async () => store.dispatch({ type: "select", id: "g1" }));
}


const card = () => host.querySelector<HTMLElement>("[data-council]");
const seat = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("[data-seat]")].find((el) => el.textContent?.includes(name))!;
const press = (el: HTMLElement) => act(async () => el.click());

it("keeps a join after an answer that sits inside the question", async () => {
  await mount({
    hosted: { roomId: "r" },
    room: { name: "Room", people: [], joins: [{ personId: "p", name: "Mina", at: 3, afterId: "answer" }] },
    messages: [{ ...question, roomEntryId: "ask" }, answer("r1", bots[0]!, "Train", { roomEntryId: "answer" })],
  });
  expect(host.querySelector("[data-join-text]")?.textContent).toBe("Mina joined");
  expect(card()?.querySelector("[data-room-join]")).toBeNull();
});

it("shows one card and no separate answers, and opens and closes one in place", async () => {
  await mount({ messages: [question, ...all] });
  expect(host.querySelectorAll("[data-council]")).toHaveLength(1);
  expect(card()?.textContent).toContain("2 of 3 AIs agree");
  for (const id of ["r1", "r2", "r3"]) expect(host.querySelector(`[data-mid="${id}"]`)).toBeNull();

  await press(seat("Bolt"));
  expect(card()?.querySelector('[data-mid="r2"]')?.textContent).toContain("Because Bolt says so.");
  expect(host.querySelectorAll("[data-council]")).toHaveLength(1);
  await press(seat("Cleo"));
  expect(card()?.querySelector('[data-mid="r2"]')).toBeNull();
  expect(card()?.querySelector('[data-mid="r3"]')).not.toBeNull();
  await press(seat("Cleo"));
  expect(host.querySelector('[data-mid="r3"]')).toBeNull();
});

it("counts the vote below its question when deciding whether to show Jump to latest", async () => {
  await mount({ messages: [question, ...all] });
  const questionRow = host.querySelector<HTMLElement>('[data-mid="q"]')!;
  const content = questionRow.parentElement!;
  vi.spyOn(content, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 390, 800));
  for (const child of questionRow.children) {
    const box = child.contains(card()) ? new DOMRect(0, 440, 390, 360) : new DOMRect(0, 400, 390, 40);
    vi.spyOn(child, "getBoundingClientRect").mockReturnValue(box);
  }
  expect(newestBelowView({ scrollHeight: 800, scrollTop: 0, clientHeight: 600 }, spaceAfterNewestRow(content))).toBe(true);
});

it("stops following the latest message when reading a vote in place", async () => {
  await mount({ messages: [question, ...all] });
  const stop = vi.fn();
  host.addEventListener(STOP_FOLLOW_EVENT, stop);
  await press(seat("Bolt"));
  expect(stop).toHaveBeenCalledOnce();
});

it("opens the seat a search hit, a quote or a link points at", async () => {
  await mount({ messages: [question, ...all] });
  await act(async () => store.dispatch({ type: "focusMessage", threadId: "gt", messageId: "r3" }));
  await vi.waitFor(() => expect(card()?.querySelector('[data-mid="r3"]')?.textContent).toContain("Because Cleo says so."));
  expect(seat("Cleo").getAttribute("aria-expanded")).toBe("true");
  expect(card()?.querySelector('[data-mid="r2"]')).toBeNull();
});

it("shows the seats alone while they think, then fills them live", async () => {
  await mount({ messages: [question], working: true, councils: asked("a", "b", "c"), replying: ["a", "b", "c"].map((id) => ({ id, since: 2, slot: `s-${id}`, lineId: "q" })) });
  expect(card()?.textContent).toContain("Asking 3 AIs");
  expect(host.textContent).not.toMatch(/is working|Preparing/);
  await frame({ kind: "message", threadId: "gt", message: all[1] });
  expect(card()?.textContent).toContain("1 of 3 answered");
  expect(card()?.textContent).toContain("Bolt: Train");
  expect(host.querySelector('[data-mid="r2"]')).toBeNull();
});

it("keeps answers as plain rows when their question is not on the page", async () => {
  await mount({ messages: all });
  expect(card()).toBeNull();
  expect(host.querySelector('[data-mid="r2"]')?.textContent).toContain("Because Bolt says so.");
});

it("keeps the answer of a bot without a seat as a plain row that counts for nobody", async () => {
  await mount({ messages: [{ ...question, council: { seats: seats.slice(0, 2) } }, all[0]!, answer("r2", bots[1]!, "Bus"), answer("r3", bots[2]!, "Train")] });
  expect(host.querySelector('[data-mid="r3"]')?.closest("[data-council]")).toBeNull();
  expect(host.querySelector('[data-mid="r3"]')?.textContent).toContain("Because Cleo says so.");
  expect(host.querySelector('[data-mid="r2"]')).toBeNull();
  expect(card()?.textContent).not.toContain("2 of");
});

it("takes a hit in the written verdict to the card under its question", async () => {
  await mount({ messages: [{ ...question, council: { seats, verdict: { decision: "Go by sunbowl", reason: "Calm.", agree: ["a", "b"] } } }, ...all] });
  const rows = [...host.querySelectorAll(findRowSelector("q"))];
  expect(rows).toHaveLength(2);
  expect(rows[1]).toBe(card());
  expect(card()?.textContent).toContain("Go by sunbowl");
});

it("lets a full answer stand below the card and counts it", async () => {
  await mount({ messages: [question, all[0]!, all[1]!, answer("r3", bots[2]!, "Bus", { vote: { pick: "bus", decision: "Bus", reason: "Because.", full: true } })] });
  expect(card()?.textContent).toContain("2 of 3 AIs agree");
  expect(host.querySelector('[data-mid="r3"]')?.closest("[data-council]")).toBeNull();
  expect(host.querySelector('[data-mid="r3"]')).not.toBeNull();
});

it("keeps a seat's answer in the card and shows a later one of the same bot as a message", async () => {
  await mount({ messages: [question, all[0]!, all[1]!, answer("r4", bots[0]!, "Bus")] });
  expect(host.querySelector('[data-mid="r1"]')).toBeNull();
  expect(host.querySelector('[data-mid="r4"]')?.textContent).toContain("Because Atlas says so.");
  expect(card()?.textContent).toContain("Train");
});

it("goes back to plain rows when the question turns out to be work", async () => {
  await mount({ messages: [question] , working: true, councils: asked("a", "b", "c") });
  const { council: _, ...plain } = question;
  await frame({ kind: "message.patch", threadId: "gt", message: plain });
  await frame({ kind: "message", threadId: "gt", message: answer("r1", bots[0]!, "Done", { vote: undefined }) });
  expect(host.querySelector('[data-mid="r1"]')?.textContent).toContain("Because Atlas says so.");
});
