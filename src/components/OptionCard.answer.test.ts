// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { applyLocale } from "@/lib/i18n";
import { StoreProvider, useStoreSelect, type Bot, type Message, type OptionCardData } from "@/state/store";

import { OptionCard } from "./OptionCard";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const nova: Bot = {
  id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", notifications: false,
  color: "blue", unread: false, busy: true, messages: [], modelSelection: { instanceId: "claude", model: "m" },
};
const asked = (card: Partial<OptionCardData> = {}, id = "ideas"): Message => ({
  id, at: 1, role: "bot", kind: "options",
  card: { title: "Your bot has a question", subtitle: "What should I make?", options: ["Travel checklist", "Study timer", "Color palette"], requestId: "r1", ...card },
});

let close: (() => Promise<void>) | undefined;
let respond: () => Response;

afterEach(async () => {
  await close?.();
  close = undefined;
  applyLocale("en");
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** The chat is opened, with its question in it; `loaded` are the rows it has when the question stands further up. */
async function open(message = asked(), loaded?: Message[]) {
  await close?.();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.startsWith("/api/bots?")) return Response.json({ bots: [{ ...nova, messages: loaded ?? [message], hasMore: Boolean(loaded) }], groups: [], computerControl: {} });
    if (url.endsWith("/respond")) return respond();
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  function Chat() {
    const rows = useStoreSelect((state) => state.bots.find(({ id }) => id === nova.id)?.messages);
    const row = loaded ? rows?.length && message : rows?.find(({ id }) => id === message.id);
    return row ? createElement(OptionCard, { botId: nova.id, message: row, view: { threadId: nova.threadId, messages: loaded ? [message, ...loaded] : [message] } }) : null;
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  close = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Chat))));
  await act(async () => FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" }));
  await vi.waitFor(() => expect(host.querySelector("section")).not.toBeNull());
  return host;
}

const field = (host: HTMLElement) => host.querySelector("input");
async function type(host: HTMLElement, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(host), text);
    field(host)!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const enter = (host: HTMLElement) => act(async () => field(host)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));

it("keeps an answer half typed while another chat is open", async () => {
  await type(await open(), "An April trip planner");
  expect(field(await open())!.value).toBe("An April trip planner");
  expect(field(await open(asked({}, "another")))!.value).toBe("");
});

it("keeps the typed answer when it could not be sent, and lets it go once it was", async () => {
  respond = () => Response.json({ error: "offline" }, { status: 500 });
  const host = await open();
  await type(host, "An April trip planner");
  await enter(host);
  await vi.waitFor(() => expect(field(host)?.value).toBe("An April trip planner"));
  await open(asked({ answered: "answer", answerText: "An April trip planner" }));
  expect(JSON.stringify({ ...localStorage })).not.toContain("April");
});

it("sends an answer typed into a question further up than the loaded rows", async () => {
  respond = () => Response.json({});
  const host = await open(asked(), [{ id: "later", at: 2, role: "bot", kind: "text", text: "Still working" }]);
  await type(host, "An April trip planner");
  await enter(host);
  expect(vi.mocked(fetch).mock.calls.find(([url]) => url === "/api/bots/nova/respond")?.[1]?.body)
    .toBe(JSON.stringify({ requestId: "r1", behavior: "answer", message: "An April trip planner" }));
});

it.each([["en", "Answer sent"], ["ko", "답변 전송됨"]] as const)("still shows which option was picked when the chat is opened again (%s)", async (locale, sent) => {
  applyLocale(locale);
  const host = await open(asked({ answered: "answer", answerText: "Travel checklist" }));
  const ticked = [...host.querySelectorAll("section button")].filter((button) => button.textContent?.includes("✓"));
  expect(ticked.map((button) => button.textContent)).toEqual([expect.stringContaining("Travel checklist")]);
  expect(host.querySelector("[role=status]")!.textContent).toBe(`${sent}: Travel checklist`);
});

it.each([["en", "Your bot has a question"], ["ko", "Nova님의 질문"]] as const)("heads the question in the person's language (%s)", async (locale, heading) => {
  applyLocale(locale);
  expect((await open()).querySelector("h2")!.textContent).toBe(heading);
});
