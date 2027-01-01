// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, useStore, type Bot, type Group, type Message } from "@/state/store";
import { I18nProvider } from "@/lib/i18n";
import { applySkin } from "@/lib/skins";
import { TRANSCRIPT_TAIL_SIZE, TRANSCRIPT_WINDOW_SIZE } from "@/lib/transcript-window";
import * as workerRows from "@/lib/worker-runs";
import { withoutTaker } from "../../server/line-taker";
import { teamSnagNote, type ClaimedSnag } from "../../server/team-snags-owner";
import { evalSlice, sliceBetween } from "../../server/testing/source-slice";

import { ChatView, stampedReplyComm } from "./ChatView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const comm: NonNullable<Message["comm"]> = { groupId: "pair", withBotId: "atlas", withName: "Atlas", withColor: "pink" };
const pair: Group = { id: "pair", threadId: "thread-pair", name: "Helper and Atlas", dm: true, memberIds: ["helper", "atlas"], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0, messages: [] };
const inbound: Message = {
  id: "inbound", at: 1, role: "user", kind: "text", text: "Check the release.",
  from: { botId: "atlas", name: "Atlas", color: "pink" }, comm,
};
const text = (id: string, role: Message["role"] = "bot"): Message => ({ id, at: 2, role, kind: "text", text: id });
const exchange = (): Message[] => [
  { id: "received", at: 1, role: "bot", kind: "activity", tool: { name: "Message from @Atlas" }, comm },
  { ...inbound },
  { id: "read", at: 1, role: "bot", kind: "activity", tool: { name: "Read", ok: true } },
  text("first reply"),
  text("second reply"),
];
const bot = (messages: Message[], busy = false): Bot => ({
  id: "helper", threadId: "thread-helper", name: "Helper", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy, activity: busy ? "working" : "idle", modelSelection: { instanceId: "inst", model: "m" }, messages,
});

let unmount: (() => Promise<void>) | null = null;
let selected = "";
let held: Bot[] = [];
function Selection() {
  const { state } = useStore();
  selected = state.selectedId;
  held = state.bots;
  return null;
}

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  applySkin("precision");
});

async function mount(current: Bot, others: Bot[] = []) {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/bots?messages=200"
    ? Response.json({ bots: [current, ...others], groups: [pair], computerControl: {} })
    : new Response("{}", { status: 404 })));
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = async (next: Bot) => {
    await act(async () => root.render(createElement(I18nProvider, null,
      createElement(StoreProvider, null, createElement(ChatView, { bot: next }), createElement(Selection)),
    )));
  };
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await render(current);
  await act(async () => {
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "qa:1" }), lastEventId: "qa:1" });
  });
  return { host, render };
}

const label = (chip: HTMLButtonElement) => chip.querySelector("span.truncate")?.textContent;
const chips = (host: HTMLElement) => Array.from(host.querySelectorAll("button")).filter((button) => label(button)?.startsWith("Reply to @"));

const fullLines = new Map<string, number>();

// happy-dom has no layout: a clipped box is 3 lines tall, an open one shows all of its lines
beforeEach(() => {
  fullLines.clear();
  const lineOf = (el: HTMLElement) => fullLines.get(el.closest("[data-mid]")?.getAttribute("data-mid") ?? "") ?? 1;
  Object.defineProperty(HTMLElement.prototype, "scrollHeight", { configurable: true, get(this: HTMLElement) { return this.hasAttribute("data-fold-clip") ? lineOf(this) * 20 : 0; } });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get(this: HTMLElement) {
      if (!this.hasAttribute("data-fold-clip")) return 0;
      return Math.min(lineOf(this), this.className.includes("max-h-[3lh]") ? 3 : Infinity) * 20;
    },
  });
});
afterEach(() => {
  Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
  Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
});

describe("ChatView note titles", () => {
  const note: Message = { id: "note", at: 1, role: "bot", kind: "note", text: "Team report fixture. Export stopped." };
  const title = (host: HTMLElement) => host.querySelector('[data-mid="note"] button[aria-expanded]')?.textContent;

  it.each([
    ["en", "A worker on Peter's PC (Studio) looks stuck (RACE-R2, 102 min)."],
    ["ko", "Peter님의 PC(Studio)에서 작업자가 멈춘 것 같아요 (RACE-R2, 102분)."],
  ])("shows a plain team snag title and folded details in %s", async (locale, expected) => {
    localStorage.setItem("omb-locale", locale);
    const snag: ClaimedSnag = {
      id: "a".repeat(32), at: Date.now(), event: "stalled", build: "1.0.252", os: "win32", teacher: "teacher", worker: "worker",
      pane8: "abcdef12", label: "RACE-R2 | Worker | high", minutes: 102, notes: [], detail: "3 STALLED notes unanswered",
      pc: { label: "a".repeat(16), name: "Studio", person: "Peter" }, tail: "<img src=x onerror=alert(1)>\nraw worker output",
    };
    const stored = teamSnagNote([snag], "snags.jsonl");
    const { host } = await mount(bot([{ ...note, text: stored }]));
    expect(title(host)).toBe(expected);
    const toggle = host.querySelector<HTMLButtonElement>('[data-mid="note"] button[aria-expanded]')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    const details = host.querySelector("[data-orbit-note]")!;
    expect(details.textContent?.split("\n")[0]).toBe(expected);
    expect(details.textContent).toContain(snag.tail);
    expect(details.querySelector("img")).toBeNull();
    expect(details.textContent).not.toContain("untrusted peer data");
    expect(stored).toContain("untrusted peer data");
  });

  it.each([["en", "Bug Report"], ["ko", "버그 리포트"]])("labels a marked team report in %s", async (locale, expected) => {
    localStorage.setItem("omb-locale", locale);
    const marked = { ...note, noteType: "team-report" as const };
    const { host } = await mount(bot([marked]));
    expect(title(host)).toBe(expected);
    const toggle = host.querySelector<HTMLButtonElement>('[data-mid="note"] button[aria-expanded]')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await act(async () => toggle.click());
    expect(host.querySelector("[data-orbit-note]")?.textContent).toBe(note.text);
  });

  it.each([["en", "Note", "Note from a worker", "Note from BUILD"], ["ko", "메모", "작업자의 메모", "BUILD의 메모"]])("preserves unmarked note titles in %s", async (locale, plain, worker, named) => {
    vi.spyOn(workerRows, "workerAnchors").mockReturnValue(new Map());
    localStorage.setItem("omb-locale", locale);
    const legacy = { ...note, reportIds: ["fixture"] };
    const { host, render } = await mount(bot([legacy]));
    expect(title(host)).toBe(plain);
    await render(bot([{ ...note, text: "An ordinary note." }]));
    expect(title(host)).toBe(plain);
    await render(bot([{ ...note, text: "[pane abcdef12] Worker finished." }]));
    expect(title(host)).toBe(worker);
    await render(bot([{ ...note, text: "[pane abcdef12] [BUILD] Worker finished." }]));
    expect(title(host)).toBe(named);
  });
});

describe("ChatView peer reply labels", () => {
  it("labels the answer once, not the working note above it", async () => {
    const answer: Message = { ...text("answer"), replySource: "final_answer", comm };
    const { host } = await mount(bot([{ ...inbound }, { ...text("note"), replySource: "commentary" }, answer]));
    expect(chips(host)).toHaveLength(1);
    expect(host.querySelector('[data-mid="answer"]')?.contains(chips(host)[0]!)).toBe(true);
  });

  it.each(["legacy", "linked"])("labels the first bubble of a saved %s exchange without changing its data", async (format) => {
    const messages = exchange();
    if (format === "linked") {
      messages.forEach((message, i) => { message.parentId = messages[i - 1]?.id ?? null; });
    }
    const saved = JSON.stringify(messages);
    const { host } = await mount({ ...bot(messages), activeLeafId: format === "linked" ? messages.at(-1)?.id : undefined });
    const chip = chips(host)[0];

    expect(chips(host)).toHaveLength(1);
    expect(label(chip)).toBe("Reply to @Atlas");
    expect(chip.closest("[data-mid]")?.getAttribute("data-mid")).toBe("first reply");
    expect(chip.closest("[data-mid]")?.lastElementChild?.getAttribute("data-orbit-message")).toBe("bot");
    expect(host.querySelector('[data-mid="second reply"]')?.textContent).not.toContain("Reply to @");
    expect(host.textContent).toContain("Message from @Atlas");
    expect(JSON.stringify(messages)).toBe(saved);
  });

  it.each(["ordinary", "takeover"])("does not label a reply after a %s user message", async (kind) => {
    const human = text("Edward's question", "user");
    const { host } = await mount(bot(kind === "ordinary" ? [human, text("answer")] : [inbound, human, text("answer")]));
    expect(chips(host)).toHaveLength(0);
  });

  it("opens the pair channel when the reply chip is clicked", async () => {
    const { host } = await mount(bot(exchange()));
    expect(chips(host)).toHaveLength(1);
    expect(selected).toBe("helper");
    await act(async () => { chips(host)[0].click(); });
    expect(selected).toBe("pair");
  });

  it("keeps the comm chip in the Terminal skin", async () => {
    applySkin("terminal");
    const { host } = await mount(bot(exchange()));
    expect(chips(host)).toHaveLength(1);
    expect(chips(host)[0].querySelector("svg")).not.toBeNull();
    expect(chips(host)[0].className).toBe(host.querySelector('[data-mid="received"] button')?.className);
  });

  it.each(["en", "ko"])("shows the creator's own avatar on a reply synced from its other PC (%s)", async (locale) => {
    localStorage.setItem("omb-locale", locale);
    const shield = "/api/attachments/commander-shield.png";
    const commander = { ...bot([]), id: "commander-here", threadId: "thread-commander", name: "커맨더", color: "yellow" as const, avatarUrl: shield, avatarCrop: "rounded" as const, chiefOfStaff: true };
    const elsewhere = { ...comm, withBotId: "commander-on-home-pc", withName: "커맨더", withColor: "yellow" as const };
    const synced = exchange().map((message) => message.comm ? { ...message, comm: elsewhere } : message);
    const { host } = await mount(bot(synced), [commander]);
    const avatar = host.querySelector('[data-mid="first reply"] button img');
    expect(avatar?.getAttribute("src")).toBe(shield);
    expect(host.querySelector('[data-mid="first reply"] .mascot-avatar')).toBeNull();
  });

  it("draws a gone peer as the Wink logo, not the old mascot", async () => {
    const { host } = await mount(bot(exchange().map((message) => message.comm ? { ...message, comm: { ...comm, withBotId: "gone", withName: "Gone" } } : message)));
    expect(host.querySelector('[data-mid="first reply"] button img')?.getAttribute("src")).toBe("/avatars/icon-34-wink-peach.png");
    expect(host.querySelector('[data-mid="first reply"] .mascot-avatar')).toBeNull();
  });

  it("draws the Wink logo, not either bot's avatar, when two bots share the synced peer's name", async () => {
    const twin = (id: string, avatarUrl: string) => ({ ...bot([]), id, threadId: `thread-${id}`, name: "커맨더", color: "yellow" as const, avatarUrl, avatarCrop: "rounded" as const });
    const elsewhere = { ...comm, withBotId: "commander-on-home-pc", withName: "커맨더", withColor: "yellow" as const };
    const synced = exchange().map((message) => message.comm ? { ...message, comm: elsewhere } : message);
    const { host } = await mount(bot(synced), [twin("one", "/api/attachments/one.png"), twin("two", "/api/attachments/two.png")]);
    expect(host.querySelector('[data-mid="first reply"] button img')?.getAttribute("src")).toBe("/avatars/icon-34-wink-peach.png");
    expect(host.querySelector('[data-mid="first reply"] .mascot-avatar')).toBeNull();
  });

  it("translates the reply label into Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    const { host } = await mount(bot(exchange()));
    expect(host.querySelector('[data-mid="first reply"] button span.truncate')?.textContent).toBe("@Atlas에게 답장");
  });

  it("labels each peer turn once and skips hidden summaries", async () => {
    const nextComm = { ...comm, withBotId: "bounty", withName: "Bounty" };
    const { host } = await mount(bot([
      inbound,
      { ...text("summary"), summarized: true },
      text("first reply"), text("second reply"),
      { ...inbound, id: "next inbound", from: { botId: "bounty", name: "Bounty", color: "pink" }, comm: nextComm },
      text("next reply"), text("next second reply"),
    ]));
    expect(chips(host).map(label)).toEqual(["Reply to @Atlas", "Reply to @Bounty"]);
    expect(chips(host).map((chip) => chip.closest("[data-mid]")?.getAttribute("data-mid"))).toEqual(["first reply", "next reply"]);
  });

  it("skips blank bot text and labels the real reply", async () => {
    const { host } = await mount(bot([inbound, { ...text("blank"), text: " \n" }, text("answer")]));
    expect(chips(host).map((chip) => chip.closest("[data-mid]")?.getAttribute("data-mid"))).toEqual(["answer"]);
  });

  it("labels a stamped reply past a user row between ask and answer", async () => {
    const stamped = { ...text("first reply"), comm: { ...comm } };
    expect(stampedReplyComm(stamped)).toEqual(comm);
    const { host } = await mount(bot([inbound, text("Edward's question", "user"), stamped, text("second reply")]));
    expect(chips(host)).toHaveLength(1);
    expect(label(chips(host)[0])).toBe("Reply to @Atlas");
    expect(chips(host)[0].closest("[data-mid]")?.getAttribute("data-mid")).toBe("first reply");
    expect(host.querySelector('[data-mid="second reply"]')?.textContent).not.toContain("Reply to @");
  });

  it("labels an unstamped reply by inference and leaves the stamp path empty", async () => {
    const reply = text("first reply");
    expect(stampedReplyComm(reply)).toBeUndefined();
    const { host } = await mount(bot([inbound, reply]));
    expect(chips(host)).toHaveLength(1);
    expect(chips(host)[0].closest("[data-mid]")?.getAttribute("data-mid")).toBe("first reply");
  });

  it("gives a stamped reply with a matching ask exactly one chip", async () => {
    const stamped = { ...text("first reply"), comm: { ...comm } };
    expect(stampedReplyComm(stamped)).toEqual(comm);
    const { host } = await mount(bot([inbound, stamped, text("second reply")]));
    expect(chips(host)).toHaveLength(1);
    expect(chips(host)[0].closest("[data-mid]")?.getAttribute("data-mid")).toBe("first reply");
    expect(host.querySelector('[data-mid="second reply"]')?.textContent).not.toContain("Reply to @");
  });

  it("keeps the label and bubble when a streamed peer reply settles", async () => {
    const current = bot([inbound], true);
    const { host, render } = await mount(current);
    await act(async () => {
      for (const event of [
        { type: "turn.started", threadId: current.threadId, turnId: "peer", createdAt: 3 },
        { type: "content.delta", threadId: current.threadId, turnId: "peer", streamKind: "assistant_text", delta: "Answer", createdAt: 4 },
      ]) {
        FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "runtime", event }), lastEventId: "" });
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    const chip = chips(host)[0];
    const bubble = host.querySelector('[data-orbit-message="bot"]');
    expect(chips(host)).toHaveLength(1);
    const reply = { ...text("Answer"), parentId: inbound.id };
    await render(bot([inbound, reply]));
    await act(async () => {
      FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "message", threadId: current.threadId, message: reply }), lastEventId: "" });
    });
    expect(chips(host)).toHaveLength(1);
    expect(chips(host)[0]).toBe(chip);
    expect(host.querySelector('[data-orbit-message="bot"]')).toBe(bubble);
  });

  it("does not relabel later bubbles when the first reply is outside the mounted window", async () => {
    const messages = [inbound, ...Array.from({ length: TRANSCRIPT_TAIL_SIZE + TRANSCRIPT_WINDOW_SIZE }, (_, i) => text(`reply ${i}`))];
    const { host } = await mount(bot(messages));
    expect(host.querySelector('[data-mid="reply 0"]')).toBeNull();
    expect(chips(host)).toHaveLength(0);
    const earlier = Array.from(host.querySelectorAll("button")).find((button) => button.textContent?.startsWith("Show earlier messages"));
    expect(earlier).toBeTruthy();
    await act(async () => { earlier?.click(); });
    expect(chips(host)).toHaveLength(1);
    expect(chips(host)[0].closest("[data-mid]")?.getAttribute("data-mid")).toBe("reply 0");
  });
});

describe("ChatView asker-side peer rows", () => {
  const sent: Message = { id: "sent", at: 1, role: "bot", kind: "activity", tool: { name: "Message to @Atlas" }, comm: { ...comm, peer: "message" }, text: "Check the release." };
  const reply: Message = { id: "reply", at: 2, role: "bot", kind: "activity", tool: { name: "Reply from @Atlas" }, comm: { ...comm, peer: "reply" }, text: "Release is green." };
  const rowLabel = (host: HTMLElement, id: string) => host.querySelector(`[data-mid="${id}"] button span.truncate`)?.textContent;
  const body = (host: HTMLElement, id: string) => host.querySelector(`[data-mid="${id}"] [data-peer-body]`);

  it("shows the sent message, then the reply, then the bot's own take, and an older chip as today", async () => {
    const old: Message = { id: "old", at: 1, role: "bot", kind: "activity", tool: { name: "@Atlas replied" }, comm };
    const { host } = await mount(bot([old, sent, reply, text("My take")]));
    const ids = Array.from(host.querySelectorAll("[data-mid]")).map((row) => row.getAttribute("data-mid"));
    expect(ids).toEqual(["old", "sent", "reply", "My take"]);
    expect(rowLabel(host, "old")).toBe("@Atlas replied");
    expect(body(host, "old")).toBeNull();
    expect(host.querySelector('[data-mid="old"]')?.lastElementChild?.className).toBe("flex justify-start");
    expect(rowLabel(host, "sent")).toBe("Message to @Atlas");
    expect(rowLabel(host, "reply")).toBe("Reply from @Atlas");
    expect(body(host, "sent")?.textContent).toBe("Check the release.");
    expect(body(host, "reply")?.textContent).toBe("Release is green.");
    expect(chips(host)).toHaveLength(0);
  });

  it.each(["sent", "reply"])("opens the pair channel from the %s row", async (id) => {
    const { host } = await mount(bot([sent, reply, text("My take")]));
    expect(selected).toBe("helper");
    await act(async () => { host.querySelector<HTMLButtonElement>(`[data-mid="${id}"] button`)?.click(); });
    expect(selected).toBe("pair");
  });

  it("clips a long sent message and reply at 3 lines, and shows a short one whole", async () => {
    const long = Array.from({ length: 12 }, (_, i) => `step ${i}`).join("\n");
    fullLines.set("sent", 12);
    fullLines.set("reply", 12);
    const { host } = await mount(bot([{ ...sent, text: long }, { ...reply, text: long }]));
    for (const id of ["sent", "reply"]) {
      const fold = () => body(host, id)?.querySelector("[data-fold-clip]")?.className ?? "";
      const toggle = () => body(host, id)?.querySelector<HTMLButtonElement>("[data-fold-clip] + button");
      expect(fold()).toContain("max-h-[3lh]");
      expect(fold()).not.toContain("max-h-40");
      expect(toggle()?.textContent).toBe("Show full message");
      await act(async () => { toggle()?.click(); });
      expect(fold()).not.toContain("max-h-");
      expect(toggle()?.textContent).toBe("Show less");
      await act(async () => { toggle()?.click(); });
      expect(fold()).toContain("max-h-[3lh]");
    }
  });

  it("shows a 3 line sent message whole, with no button", async () => {
    fullLines.set("sent", 3);
    const { host } = await mount(bot([{ ...sent, text: "a\nb\nc" }]));
    expect(body(host, "sent")?.querySelector("[data-fold-clip]")?.className).not.toContain("mask-image");
    expect(body(host, "sent")?.querySelector("button")).toBeNull();
  });

  it("keeps a handoff chip's status label over its message", async () => {
    const { host } = await mount(bot([{ ...sent, tool: { name: "Delivered to @Atlas" }, comm }]));
    expect(rowLabel(host, "sent")).toBe("Delivered to @Atlas");
    expect(body(host, "sent")?.textContent).toBe("Check the release.");
  });

  it("translates both labels into Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    const { host } = await mount(bot([sent, reply]));
    expect(rowLabel(host, "sent")).toBe("@Atlas에게 보낸 메시지");
    expect(rowLabel(host, "reply")).toBe("@Atlas의 답장");
  });

  it("translates the fold labels of a long peer message into Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    const long = Array.from({ length: 12 }, (_, i) => `step ${i}`).join("\n");
    fullLines.set("reply", 12);
    const { host } = await mount(bot([{ ...reply, text: long }]));
    const toggle = () => body(host, "reply")?.querySelector("button");
    expect(toggle()?.textContent).toBe("전체 메시지 보기");
    await act(async () => { toggle()?.click(); });
    expect(toggle()?.textContent).toBe("접기");
  });
});

describe("ChatView target-side peer chips", () => {
  const received: Message = { id: "received", at: 1, role: "bot", kind: "activity", tool: { name: "Message from @Atlas" }, comm: { ...comm, peer: "from" } };
  const old: Message = { ...received, id: "old", comm };
  const rowLabel = (host: HTMLElement, id: string) => host.querySelector(`[data-mid="${id}"] button span.truncate`)?.textContent;

  it("shows the English label as before", async () => {
    const { host } = await mount(bot([received, old]));
    expect(rowLabel(host, "received")).toBe("Message from @Atlas");
    expect(rowLabel(host, "old")).toBe("Message from @Atlas");
  });

  it("shows the bot's reply once, in its bubble, under the Reply to chip", async () => {
    const { host } = await mount(bot([received, inbound, text("first reply")]));
    expect(host.textContent?.split("first reply")).toHaveLength(2);
    expect(host.querySelector('[data-mid="first reply"] [data-peer-body]')).toBeNull();
    expect(rowLabel(host, "first reply")).toBe("Reply to @Atlas");
  });

  it("shows the peer's message on the left like the asker side, with no edit control", async () => {
    const { host } = await mount(bot([received, inbound]));
    const row = host.querySelector<HTMLElement>('[data-mid="inbound"] [data-orbit-message]');
    expect(row?.className).not.toMatch(/items-end|animate-msg-in/);
    expect(row?.getAttribute("data-orbit-message")).toBe("peer");
    expect(row?.querySelector("[data-peer-body]")?.textContent).toBe("Check the release.");
    expect(row?.querySelector(".bg-bubble-user, [data-message-hover-actions], [aria-label='Edit message']")).toBeNull();
    await act(async () => { row?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); });
    expect(document.querySelector("[data-message-menu]")?.textContent).toContain("Copy");
  });

  it("keeps the local user's own message on the right with its edit control", async () => {
    const { host } = await mount(bot([received, inbound, text("my question", "user")]));
    const row = host.querySelector('[data-mid="my question"] [data-orbit-message]');
    expect(row?.getAttribute("data-orbit-message")).toBe("user");
    expect(row?.className).toContain("items-end");
    expect(row?.querySelector("[aria-label='Edit message']")).not.toBeNull();
  });

  it("gives a peer message the bot menu with reactions and pin", async () => {
    const { host } = await mount(bot([received, inbound]));
    const row = host.querySelector('[data-mid="inbound"] [data-orbit-message]')!;
    await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); });
    const menu = document.querySelector("[data-message-menu]");
    expect(menu?.querySelectorAll("[data-menu-reaction]")).toHaveLength(6);
    expect(menu?.querySelector("[data-menu-pin]")?.textContent).toBe("Pin message");
  });

  it("makes the peer body selectable after the touch menu's Select text", async () => {
    const { host } = await mount(bot([received, inbound]));
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(pointer: coarse)" }));
    const row = host.querySelector('[data-mid="inbound"] [data-orbit-message]')!;
    const body = row.querySelector("[data-peer-body]")!;
    const hold = new Event("touchstart", { bubbles: true, cancelable: true });
    Object.defineProperty(hold, "touches", { value: [{ clientX: 10, clientY: 10 }] });
    await act(async () => { body.dispatchEvent(hold); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 520)); });
    await act(async () => { body.dispatchEvent(new Event("touchend", { bubbles: true, cancelable: true })); });
    await act(async () => { document.querySelector<HTMLButtonElement>("[data-menu-select]")!.click(); });
    expect(row.hasAttribute("data-select-mode")).toBe(true);
    expect(body.closest("[data-orbit-message-content]")).not.toBeNull();
    expect(window.getSelection()?.toString()).toBe(inbound.text);
    await act(async () => { document.body.dispatchEvent(new Event("touchstart", { bubbles: true })); });
  });

  it("makes a short peer message keyboard reachable for copy, reply and pin", async () => {
    const { host } = await mount(bot([received, inbound]));
    const row = host.querySelector<HTMLElement>('[data-mid="inbound"] [data-orbit-message]')!;
    expect(row.tabIndex).toBe(0);
    row.focus();
    for (const key of [{ key: "ContextMenu" }, { key: "F10", shiftKey: true }]) {
      await act(async () => { row.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...key })); });
      const menu = document.querySelector("[data-message-menu]");
      for (const action of ["copy", "reply", "pin"]) expect(menu?.querySelector(`[data-menu-${action}]`)).not.toBeNull();
      expect(document.activeElement).toBe(menu?.querySelector("button"));
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" })); });
      expect(document.activeElement).toBe(row);
    }
  });

  it("renders stored bot reactions on a peer message", async () => {
    const { host } = await mount(bot([received, { ...inbound, reactions: [{ emoji: "👍", by: "helper" }] }]));
    const reaction = host.querySelector('[data-mid="inbound"] [data-message-reactions] button');
    expect(reaction?.querySelector("[data-emoji]")?.getAttribute("data-emoji")).toBe("👍");
    expect(reaction?.getAttribute("title")).toBe("Helper");
  });

  it("renders peer image and file attachments without exposing their markup", async () => {
    const attached = { ...inbound, text: 'Check the release.\n<attached-image path="/uploads/12345678-1234-1234-1234-123456789abc.png" />\n<attached-file path="/uploads/release.pdf" name="release.pdf" size="1024" />' };
    const { host } = await mount(bot([received, attached]));
    const row = host.querySelector('[data-mid="inbound"] [data-orbit-message]')!;
    expect(row.querySelector("img")).not.toBeNull();
    expect(row.querySelector("[data-file-row]")?.textContent).toContain("release.pdf");
    expect(row.querySelector("[data-peer-body]")?.textContent).toBe("Check the release.");
    expect(row.textContent).not.toMatch(/<attached-(image|file)/);
  });

  it.each([["en", "Open the conversation with Atlas"], ["ko", "Atlas 대화 열기"]])("titles the chip in %s", async (locale, title) => {
    localStorage.setItem("omb-locale", locale);
    const { host } = await mount(bot([received]));
    expect(host.querySelector('[data-mid="received"] button')?.getAttribute("title")).toBe(title);
  });

  it("translates a marked chip and an old one into Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    const { host } = await mount(bot([received, old]));
    expect(rowLabel(host, "received")).toBe("@Atlas에게서 온 메시지");
    expect(rowLabel(host, "old")).toBe("@Atlas에게서 온 메시지");
  });
});

describe("ChatView handoff status lines", () => {
  const rowLabel = (host: HTMLElement, id: string) => host.querySelector(`[data-mid="${id}"] button span.truncate`)?.textContent;
  const delivered: Message = { id: "delivered", at: 1, role: "bot", kind: "activity", tool: { name: "Delivered to @Atlas" }, comm };
  const failed: Message = { id: "failed", at: 2, role: "bot", kind: "activity", tool: { name: "error: delegation failed \u2014 Atlas is offline", ok: false } };
  // the server's own projection for a window, so the hint needs what a window really gets
  const same = <T,>(row: T) => row;
  const clientMessage = evalSlice<(row: object) => Message>({
    profileSyncSettings: {}, usagePc: () => undefined, withoutTaker, redactBotAuthored: same, windowRow: same,
  }, ts.transpile(sliceBetween(readFileSync("server/index.ts", "utf8"), "function clientMessage(", "function slimMessage(", "server/index.ts"), { target: ts.ScriptTarget.ES2022 }) + "\nreturn clientMessage;", "clientMessage");
  const line = { id: "steered", at: 3, role: "user", kind: "text", text: "Use the staging key.", steered: true, takenBy: "helper" };
  const steered = clientMessage({ ...line, steerRead: true });
  const midTitle = (host: HTMLElement, label: string, id = "steered") =>
    Array.from(host.querySelectorAll(`[data-mid="${id}"] [title]`)).find((el) => el.textContent === label)?.getAttribute("title");

  it("says a line was read only once the bot read it, and never on a stopped one", async () => {
    const unread = clientMessage({ ...line, id: "unread" });
    const { host, render } = await mount(bot([unread, clientMessage({ ...line, id: "stopped", steerRead: true, stopped: true })]));
    const hint = "Sent while the bot worked. The bot read it before its next step.";
    for (const id of ["unread", "stopped"]) {
      expect(host.querySelector(`[data-mid="${id}"]`)?.textContent).toContain("sent mid-turn");
      expect(midTitle(host, "sent mid-turn", id)).toBeUndefined();
    }
    const live = { kind: "message.patch", threadId: "thread-helper", message: clientMessage({ ...line, id: "unread", steerRead: true }) };
    await act(async () => FakeEventSource.last?.onmessage?.({ data: JSON.stringify(live), lastEventId: "qa:2" }));
    await render(held.find((each) => each.id === "helper")!);
    expect(midTitle(host, "sent mid-turn", "unread")).toBe(hint);
    expect(midTitle(host, "sent mid-turn", "stopped")).toBeUndefined();
  });

  it("shows plain error copy and the server status lines in English", async () => {
    const { host } = await mount(bot([delivered, failed, steered]));
    expect(rowLabel(host, "delivered")).toBe("Delivered to @Atlas");
    const error = host.querySelector('[data-mid="failed"]')!;
    expect(error.querySelector(".break-words")?.textContent).toBe("Helper stopped before finishing. You can send it again.");
    expect(error.querySelector("details")?.open).toBe(false);
    expect(error.querySelector("details div")?.textContent).toBe("delegation failed \u2014 Atlas is offline");
    expect(host.querySelector('[data-mid="steered"]')?.textContent).toContain("sent mid-turn");
    expect(midTitle(host, "sent mid-turn")).toBe("Sent while the bot worked. The bot read it before its next step.");
  });

  it("shows the chip, the error row and the mid-turn note in Korean", async () => {
    localStorage.setItem("omb-locale", "ko");
    const { host } = await mount(bot([delivered, failed, steered]));
    expect(rowLabel(host, "delivered")).toBe("@Atlas에게 전달됨");
    const error = host.querySelector('[data-mid="failed"]')!;
    expect(error.querySelector(".break-words")?.textContent).toBe("Helper의 답장이 중간에 멈췄어요. 다시 보내 볼 수 있어요.");
    expect(error.querySelector("summary")?.textContent).toBe("자세히");
    expect(error.querySelector("details")?.open).toBe(false);
    expect(error.querySelector("details div")?.textContent).toBe("delegation failed \u2014 Atlas is offline");
    expect(host.querySelector('[data-mid="steered"]')?.textContent).toContain("작업 중에 전송됨");
    expect(midTitle(host, "작업 중에 전송됨")).toBe("봇이 작업하는 동안 보냄. 봇이 다음 단계 전에 읽었습니다.");
  });

  it("translates a non-chip line inside a Terminal skin run", async () => {
    localStorage.setItem("omb-locale", "ko");
    applySkin("terminal");
    const denied: Message = { id: "denied", at: 1, role: "bot", kind: "activity", tool: { name: "Delegation to @Atlas denied by user", ok: false } };
    const { host } = await mount(bot([denied, { ...denied, id: "denied2", at: 2 }]));
    expect(host.textContent).toContain("@Atlas 봇에게 넘기는 것을 거절했어요.");
    expect(host.textContent).not.toContain("denied by user");
  });
});

describe("ChatView long user message fold", () => {
  const long: Message = { id: "long", at: 1, role: "user", kind: "text", text: Array.from({ length: 12 }, (_, i) => `line ${i}`).join("\n") };
  const toggle = (host: HTMLElement) => Array.from(host.querySelectorAll("button")).find((button) => /message|Show less|메시지 보기|접기/.test(button.textContent ?? "") && button.closest('[data-mid="long"]'));

  it.each([["en", "Show full message", "Show less"], ["ko", "전체 메시지 보기", "접기"]])("labels the fold in %s", async (locale, open, close) => {
    localStorage.setItem("omb-locale", locale);
    const { host } = await mount(bot([long]));
    expect(toggle(host)?.textContent).toBe(open);
    await act(async () => { toggle(host)?.click(); });
    expect(toggle(host)?.textContent).toBe(close);
  });
});

describe("ChatView bot-to-bot clip", () => {
  const received: Message = { id: "received", at: 1, role: "bot", kind: "activity", tool: { name: "Message from @Atlas" }, comm: { ...comm, peer: "from" } };
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i}`).join("\n");
  const table = ["| file | hash |", "| --- | --- |", ...Array.from({ length: 8 }, (_, i) => `| a${i}.ts | ${i}f3c |`)].join("\n");
  const clip = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-mid="${id}"] [data-fold-clip]`);
  const toggle = (host: HTMLElement, id: string) => host.querySelector<HTMLButtonElement>(`[data-mid="${id}"] [data-fold-clip] + button`);
  it("clips an incoming bot message at 3 lines and opens it from the toggle", async () => {
    fullLines.set("inbound", 12);
    const { host } = await mount(bot([received, { ...inbound, text: lines(12) }]));
    const peer = () => host.querySelector<HTMLElement>('[data-mid="inbound"] [data-peer-text]')!;
    const button = () => host.querySelector<HTMLButtonElement>('[data-mid="inbound"] [data-peer-body] > button');
    expect(peer().className).toContain("max-h-[3lh]");
    expect(peer().className).not.toContain("max-h-40");
    expect(peer().className).toContain("mask-image");
    expect(button()?.textContent).toBe("Show full message");
    await act(async () => { button()?.click(); });
    expect(peer().className).not.toContain("max-h-");
    expect(button()?.textContent).toBe("Show less");
    await act(async () => { button()?.click(); });
    expect(peer().className).toContain("max-h-[3lh]");
  });

  it("shows a 3 line incoming message whole, with no button", async () => {
    fullLines.set("inbound", 3);
    const { host } = await mount(bot([received, { ...inbound, text: lines(3) }]));
    expect(host.querySelector('[data-mid="inbound"] [data-peer-text]')?.className).not.toContain("mask-image");
    expect(host.querySelector('[data-mid="inbound"] [data-peer-body] > button')).toBeNull();
  });

  it("clips the bot's reply to another bot at 3 lines, tables too", async () => {
    for (const [id, body] of [["long", lines(12)], ["grid", table]] as const) {
      fullLines.set(id, 10);
      const { host } = await mount(bot([received, inbound, { ...text(id), text: body }]));
      expect(chips(host)).toHaveLength(1);
      expect(clip(host, id)?.className).toContain("max-h-[3lh]");
      expect(clip(host, id)?.className).toContain("mask-image");
      const open = toggle(host, id);
      expect(open?.textContent).toBe("Show full message");
      await act(async () => { open?.click(); });
      expect(clip(host, id)?.className).not.toContain("max-h-");
      expect(toggle(host, id)?.textContent).toBe("Show less");
      await unmount?.();
      unmount = null;
    }
  });

  it("shows a short reply whole, with no button", async () => {
    fullLines.set("short", 2);
    const { host } = await mount(bot([received, inbound, { ...text("short"), text: lines(2) }]));
    expect(clip(host, "short")?.className).not.toContain("mask-image");
    expect(toggle(host, "short")).toBeNull();
  });

  it("opens one row without opening the others", async () => {
    fullLines.set("inbound", 12);
    fullLines.set("long", 12);
    const { host } = await mount(bot([received, { ...inbound, text: lines(12) }, { ...text("long"), text: lines(12) }]));
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-mid="inbound"] [data-peer-body] > button')?.click(); });
    expect(host.querySelector('[data-mid="inbound"] [data-peer-text]')?.className).not.toContain("max-h-");
    expect(clip(host, "long")?.className).toContain("max-h-[3lh]");
  });

  it("leaves a normal reply and the user's own long message as they were", async () => {
    fullLines.set("reply", 12);
    fullLines.set("mine", 12);
    const mine: Message = { id: "mine", at: 1, role: "user", kind: "text", text: lines(12) };
    const { host } = await mount(bot([mine, { ...text("reply"), text: lines(12) }]));
    expect(clip(host, "reply")).toBeNull();
    expect(host.querySelector('[data-mid="mine"] .max-h-40')).not.toBeNull();
    expect(host.querySelector('[data-mid="mine"] .max-h-\\[3lh\\]')).toBeNull();
  });
});
