// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, type Bot, type Group, type Message } from "@/state/store";
import { I18nProvider } from "@/lib/i18n";

import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot = (messages: Message[]): Bot => ({
  id: "helper", threadId: "thread-helper", name: "Helper", title: "", description: "",
  notifications: false, color: "blue", unread: false, busy: false, activity: "idle",
  modelSelection: { instanceId: "inst", model: "m" }, messages,
});
const question = (id: string, text: string): Message => ({
  id, at: 2, role: "bot", kind: "text", text, reactions: [{ emoji: "👍", by: "user" }],
});

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  FakeEventSource.last = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount(members: Bot[], groups: Group[], view: ReturnType<typeof createElement>) {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url === "/api/bots?messages=200"
    ? Response.json({ bots: members, groups, computerControl: {} })
    : new Response("{}", { status: 404 })));
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, view))));
  await act(async () => {
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "qa:1" }), lastEventId: "qa:1" });
  });
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return host;
}

describe("plain user links", () => {
  it.each(["chat", "group"])("links common domains and URLs in a %s user's bubble", async (kind) => {
    const text = "**plain** starzum.com www.x.io x.co.kr https://example.com file.ts README.md deploy.sh notes.ai v1.0.259 e.g. person@example.com";
    const current = bot([{ id: "user-link", at: Date.now(), role: "user", kind: "text", text }]);
    const group = { id: "links", threadId: "links-thread", name: "Links", memberIds: [current.id], messages: current.messages, setupCompletedAt: Date.now(), defaultResponder: { kind: "mentions" } } as Group;
    const host = await mount([current], kind === "group" ? [group] : [], kind === "group"
      ? createElement(GroupView, { group }) : createElement(ChatView, { bot: current }));
    const row = host.querySelector('[data-mid="user-link"]')!;
    expect(row.textContent).toContain("**plain**");
    expect(row.querySelector('a[href="https://starzum.com"]')?.textContent).toBe("starzum.com");
    expect([...row.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
      "https://starzum.com", "https://www.x.io", "https://x.co.kr", "https://example.com",
    ]);
  });
});

describe("a line sent while the bot works", () => {
  it("claims a read only with a receipt", async () => {
    const line = { at: 1, role: "user", kind: "text", steered: true, text: "Use the blue route." } as const;
    const read = { ...line, id: "read", steerRead: true };
    const current = bot([{ ...line, id: "pending" }, { ...line, id: "stopped", stopped: true }, read]);
    const host = await mount([current], [], createElement(ChatView, { bot: current }));
    const content = (id: string) => host.querySelector(`[data-mid="${id}"] [data-orbit-message-content]`)!;
    for (const id of ["pending", "stopped"]) {
      expect(content(id).textContent).toContain("sent mid-turn");
      expect(content(id).querySelector('[title*="The bot read it"]')).toBeNull();
    }
    expect(content("read").querySelector('[title*="The bot read it"]')).not.toBeNull();
  });
});

describe("a row sent from a call", () => {
  it.each([["user", "order"], ["user", "ask"], ["bot", "ask"]] as const)("leads a %s %s row's text with a phone and keeps the footer of any other row", async (role, tag) => {
    const id = "c-0123456789ab";
    const current = bot([
      { id: "plain", at: 1, role, kind: "text", text: "Fix the login bug." },
      { id: "voice", at: 2, role: "bot", kind: "text", text: "Sending it.", call: { id, voice: true } },
      { id: "sent", at: 3, role, kind: "text", text: "Fix the login bug.", call: { id, [tag]: true } },
    ]);
    const host = await mount([current], [], createElement(ChatView, { bot: current }));
    const time = (mid: string) => host.querySelector(`[data-mid="${mid}"] button.tabular-nums`)!;
    const content = host.querySelector('[data-mid="sent"] [data-orbit-message-content]')!.innerHTML;
    expect(content).toContain("lucide-phone");
    expect(content.indexOf("lucide-phone")).toBeLessThan(content.indexOf("Fix the login bug."));
    expect(host.querySelectorAll('[data-mid="sent"] svg.lucide-phone')).toHaveLength(1);
    expect(host.querySelector('[data-mid="plain"] svg.lucide-phone')).toBeNull();
    expect(time("sent").parentElement!.className).toBe(time("plain").parentElement!.className);
  });
});

it.each([false, true])("keeps a typed title with the visible question on the returning screen (phone: %s)", async (phone) => {
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: phone && query.includes("max-width"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
  const ask = (id: string, subtitle: string, options: string[], at: number): Message => ({
    id, role: "bot", kind: "options", at, card: { title: "Your bot has a question", subtitle, options, askUser: true, staysOpen: true },
  });
  const current = bot([
    { id: "start", role: "user", kind: "text", at: 1, text: "Make me something.", sendId: "app-maker-12345678" },
    ask("ideas", "What shall I make?", ["A universe", "Checklist", "Colors"], 2),
    { id: "poem", role: "user", kind: "text", at: 3, text: "Write a poem about space instead." },
    ask("title", "What title should the poem have?", [], 4),
  ]);
  const host = await mount([current], [], createElement(ChatView, { bot: current }));
  await vi.waitFor(() => expect(host.querySelector("[data-pending-question]")?.textContent).toContain("What title"));
  const sent: { text: string; cardId?: string }[] = [];
  const before = fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    if (!url.endsWith("/messages") || init?.method !== "POST") return before(url, init);
    sent.push(JSON.parse(String(init.body)));
    return Promise.resolve(Response.json({ ok: true, threadId: current.threadId }, { status: 202 }));
  });
  const box = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "A universe");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    if (phone) host.querySelector<HTMLButtonElement>('[aria-label="Send message"]')!.click();
    else box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await vi.waitFor(() => expect(sent.map(line => line.text)).toEqual(["A universe"]));
  expect(sent[0]!.cardId).not.toBe("ideas");
});

describe("a question that is only choices", () => {
  it.each(["chat", "group"])("keeps a nested code sample in the %s transcript", async where => {
    const sample = "Example prompt\n\n1. ```text\n   Publish now?\n   - Yes\n   - No\n   ```";
    const current = bot([question("sample", sample)]);
    const group = { id: "team", name: "Team", threadId: "t", memberIds: [current.id], messages: current.messages, setupCompletedAt: 1, defaultResponder: { kind: "mentions" } } as Group;
    const host = await mount([current], where === "group" ? [group] : [], where === "chat"
      ? createElement(ChatView, { bot: current }) : createElement(GroupView, { group }));
    await act(async () => { await vi.dynamicImportSettled(); });
    const row = host.querySelector('[data-mid="sample"]')!;
    expect(row.textContent).toContain("Example prompt");
    expect([Boolean(row.querySelector("section button")), row.querySelector("pre")?.textContent?.includes("Publish now?")]).toEqual([false, true]);
  });

  it("keeps the nearest list through a note that also asks a question", async () => {
    const current = bot([
      question("edge", "Border?\n- Red\n- Blue"),
      question("note", "Need help?\nYou can change this later."),
      { id: "pick", role: "user", kind: "text", at: 3, text: "Red" },
    ]);
    const host = await mount([current], [], createElement(ChatView, { bot: current }));
    expect(host.querySelector('[data-mid="edge"] section[data-answered] button')?.textContent).toContain("Red✓");
  });

  it.each([
    [undefined, undefined, "Border?"],
    ["bg", undefined, "Background?"],
    ["bg", "", "Background?"],
  ])("checks only the list answered by Red with reply target %s and card %j", async (replyToId, answersCard, heading) => {
    const current = bot([
      question("bg", "Background?\n- Red\n- Blue"),
      question("edge", "Border?\n- Red\n- Blue"),
      { id: "pick", role: "user", kind: "text", at: 3, text: "Red", replyToId, answersCard },
    ]);
    const host = await mount([current], [], createElement(ChatView, { bot: current }));
    const answered = [...host.querySelectorAll("section[data-answered]")];
    expect(answered.map((card) => card.querySelector("h2")?.textContent)).toEqual([heading]);
    expect(answered[0].querySelector("button")?.textContent).toContain("Red✓");
  });

  it("keeps a custom answer after a choice list", async () => {
    const current = bot([
      question("bg", "Background?\n- Red\n- Blue"),
      { id: "pick", role: "user", kind: "text", at: 3, text: "Green" },
    ]);
    const host = await mount([current], [], createElement(ChatView, { bot: current }));
    expect(host.querySelector("section[data-answered] h2")?.textContent).toBe("Background?");
    for (const button of host.querySelectorAll("section button")) expect(button.textContent).not.toContain("✓");
  });

  it.each(["before", "after"])("keeps code and prose %s a usable list", async (where) => {
    const choices = "Which one?\n- Red\n- Blue";
    const code = "~~~js\nripple()\n~~~";
    const current = bot([question("q1", "Try this:\n" + (where === "before" ? code + "\n" + choices : choices + "\n" + code))]);
    const host = await mount([current], [], createElement(ChatView, { bot: current }));
    const row = host.querySelector('[data-mid="q1"]')!;
    const count = (word: string) => row.textContent!.split(word).length - 1;
    for (const word of ["ripple()", "Try this:", "Which one?", "Red", "Blue"]) expect(count(word)).toBe(1);
    expect([...row.querySelectorAll<HTMLButtonElement>("section button")].map((button) => button.disabled)).toEqual([false, false]);
  });

  it("draws no empty bubble above the chips in a chat", async () => {
    const current = bot([question("q1", "Which one?\n- Red\n- Blue")]);
    const host = await mount([current], [], createElement(ChatView, { bot: current }));
    expect(host.querySelector('[data-mid="q1"] [data-orbit-message-content]')).toBeNull();
    expect(host.querySelector('[data-mid="q1"] [data-message-hover-actions] button[aria-label="Copy message"]')).not.toBeNull();
    expect(host.querySelector('[data-mid="q1"] [data-message-hover-actions] button[aria-label="Reply to message"]')).not.toBeNull();
    expect(host.querySelector('[data-mid="q1"] [data-message-reactions] [data-emoji="👍"]')).not.toBeNull();
    expect(host.textContent).toContain("Red");
    expect(host.textContent).toContain("Blue");
  });

  it("keeps the bubble when the question has prose", async () => {
    const current = bot([question("q1", "Pick a colour.\n\nWhich one?\n- Red\n- Blue")]);
    const host = await mount([current], [], createElement(ChatView, { bot: current }));
    expect(host.querySelector('[data-mid="q1"] [data-orbit-message-content]')).not.toBeNull();
  });

  it("draws no empty bubble above the chips in a room", async () => {
    const member = bot([]);
    const group: Group = {
      id: "room-1", threadId: "room-thread", name: "Room", memberIds: ["helper"],
      defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 1,
      messages: [{ ...question("q1", "Which one?\n- Red\n- Blue"), from: { botId: "helper", name: "Helper", color: "blue" } }],
    };
    const host = await mount([member], [group], createElement(GroupView, { group }));
    expect(host.querySelector('[data-mid="q1"]')).not.toBeNull();
    expect(host.querySelector('[data-mid="q1"] [data-orbit-message-content]')).toBeNull();
    expect(host.querySelector('[data-mid="q1"] [data-message-hover-actions] button[aria-label="Reply to message"]')).not.toBeNull();
    expect(host.querySelector('[data-mid="q1"] [data-message-reactions] [data-emoji="👍"]')).not.toBeNull();
    expect(host.textContent).toContain("Red");
    expect(host.textContent).toContain("Blue");
  });
});
