// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterAll, beforeEach, expect, it, vi } from "vitest";

// oxlint-disable-next-line anti-slop/no-module-mocking -- the bubble only needs a dispatch to render; the rest of the store is real.
vi.mock("@/state/store", async (original) => ({ ...(await original<object>()), useStoreDispatch: () => () => {} }));

import { visibleMessages, type Message } from "@/state/store";
import { closeMessageDb } from "../../server/message-db.ts";
import { Store, type Message as SavedMessage } from "../../server/store.ts";
import { Bubble, versionProps } from "./ChatBubble";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const selection = () => ({ instanceId: "claude", model: "claude-opus-5-5" });
let store: Store;
let threadId: string;
let clock = Date.now();
let sends = 0;

beforeEach(() => {
  vi.spyOn(Date, "now").mockImplementation(() => (clock += 1_000));
  store = new Store(selection);
  threadId = store.createBot({}, { seedMessages: false }).threadId;
  store.appendMessage(threadId, { role: "bot", kind: "text", text: "Hello." });
});
afterAll(closeMessageDb);

const types = (text: string, more: Partial<SavedMessage> = {}) => store.appendMessage(threadId, { role: "user", kind: "text", text, sendId: `send-${++sends}`, ...more });
const answers = (text: string) => store.appendMessage(threadId, { role: "bot", kind: "text", text });
const edits = (line: SavedMessage, text: string) => store.branchMessage(threadId, line.id, text)!;

/** The person's lines as a window draws them from the saved rows, each with its count. */
async function shown() {
  const saved = new Store(selection);
  // SAFETY: A window reads the same rows as JSON.
  const messages = JSON.parse(JSON.stringify(saved.messagesFor(threadId))) as Message[];
  const host = document.createElement("div");
  const root = createRoot(host);
  const lines: string[] = [];
  for (const message of visibleMessages({ messages, activeLeafId: saved.activeLeaf(threadId) }).filter((row) => row.role === "user")) {
    await act(async () => root.render(createElement(Bubble, {
      key: message.id, botId: "b1", threadId, botName: "Bot", botFolder: undefined, hasMore: false, pinned: false, message,
      ...versionProps(messages, message), editing: false, isLastBotText: false,
      onStartEdit: () => {}, onCancelEdit: () => {}, onSubmitEdit: () => {}, onReply: () => {}, onMessageMenu: () => {},
    })));
    const count = host.querySelector("button[title='Previous version']")?.parentElement?.textContent;
    lines.push(count ? `${message.text} ${count}` : message.text!);
  }
  await act(async () => root.unmount());
  return lines;
}

it("shows only the new words after an edit, and after an edit of that one", async () => {
  const line = types("Six apricots");
  answers("Ordered six.");
  const seven = edits(line, "Seven apricots");
  answers("Ordered seven.");
  expect(await shown()).toEqual(["Seven apricots"]);
  edits(seven, "Eight apricots");
  expect(await shown()).toEqual(["Eight apricots"]);
  expect(store.messagesFor(threadId).map((row) => row.text)).toEqual(expect.arrayContaining(["Six apricots", "Ordered six.", "Seven apricots", "Ordered seven."]));
});

it("keeps the way back while a search has an older version open", async () => {
  const line = types("Six apricots");
  const seven = edits(line, "Seven apricots");
  store.setActiveLeaf(threadId, line.id);
  expect(await shown()).toEqual(["Six apricots 1/2"]);
  store.setActiveLeaf(threadId, seven.id);
  expect(await shown()).toEqual(["Seven apricots"]);
});

it("keeps the arrows between answers asked for again", async () => {
  const line = types("Six apricots");
  edits(line, "Six apricots");
  expect(await shown()).toEqual(["Six apricots 2/2"]);
  const seven = edits(line, "Seven apricots");
  edits(seven, "Seven apricots");
  expect(await shown()).toEqual(["Seven apricots 2/2"]);
});

it("keeps every answer in reach when a replaced version is asked again", async () => {
  const line = types("Six apricots");
  answers("Ordered six.");
  const seven = edits(line, "Seven apricots");
  answers("Ordered seven.");
  store.setActiveLeaf(threadId, line.id);
  const again = edits(line, "Six apricots");
  expect(await shown()).toEqual(["Six apricots 3/3"]);
  store.setActiveLeaf(threadId, seven.id);
  expect(await shown()).toEqual(["Seven apricots 2/3"]);
  edits(again, "Eight apricots");
  expect(await shown()).toEqual(["Eight apricots"]);
});

it.each<[string, Partial<SavedMessage>, string?]>([
  ["typed here", {}],
  ["that waited in the queue", { sendId: undefined, queueId: "queue-1" }],
  ["from an alarm", { sendId: undefined, origin: "pc-1" }],
  ["from another bot", { sendId: undefined, from: { botId: "b2", name: "Mina", color: "blue" } }, "And sugar"],
])("keeps the arrows when a line %s split off, also after an edit", async (_, more, drawn = "And sugar 2/2") => {
  const first = types("Six apricots");
  const second = types("And sugar", { ...more, parentId: first.parentId });
  expect(await shown()).toEqual([drawn]);
  edits(second, "And salt");
  expect(await shown()).toEqual(["And salt 3/3"]);
});
