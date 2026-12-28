// @vitest-environment happy-dom
// The way back to what stood below an edited line.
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

const types = (text: string) => store.appendMessage(threadId, { role: "user", kind: "text", text, sendId: `send-${++sends}` });
const answers = (text: string) => store.appendMessage(threadId, { role: "bot", kind: "text", text });
const edits = (line: SavedMessage, text: string) => store.branchMessage(threadId, line.id, text)!;

async function shown() {
  const saved = new Store(selection);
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

it("keeps the way back to the lines that stood below an edited one", async () => {
  const first = types("Plan the trip to Jeju");
  answers("Day one: the coast.");
  types("Which hotel did we pick?");
  answers("Hotel Haru, room 12, code 4471.");
  types("And the ferry?");
  answers("Ferry at 9:40.");
  expect(await shown()).toEqual(["Plan the trip to Jeju", "Which hotel did we pick?", "And the ferry?"]);
  // a typing mistake in the first line is put right
  edits(first, "Plan the trip to Jeju island");
  answers("Day one: the coast road.");
  expect(await shown()).toEqual(["Plan the trip to Jeju island 2/2"]);
});

it("keeps the way back to an older version the person went on with, after a look at the newer one", async () => {
  const first = types("Plan the trip to Jeju");
  answers("Day one: the coast.");
  const second = edits(first, "Plan the trip to Busan");
  answers("Day one: the beach.");
  // back to the first one with the arrow, and the chat goes on there
  store.setActiveLeaf(threadId, first.id);
  types("Which hotel did we pick?");
  answers("Hotel Haru, room 12, code 4471.");
  expect(await shown()).toEqual(["Plan the trip to Jeju 1/2", "Which hotel did we pick?"]);
  // a look at the newer one with the arrow
  store.setActiveLeaf(threadId, second.id);
  expect(await shown()).toEqual(["Plan the trip to Busan 2/2"]);
});

type Lines = Record<string, SavedMessage>;
const goesTo = (line: SavedMessage) => store.setActiveLeaf(threadId, line.id);

it.each<[string, (lines: Lines) => void, string[]]>([
  ["the last line", ({ ferry }) => { edits(ferry!, "Ferry A"); }, ["Trip", "Hotel", "Ferry A"]],
  ["the last line twice", ({ ferry }) => { edits(edits(ferry!, "Ferry A"), "Ferry B"); }, ["Trip", "Hotel", "Ferry B"]],
  ["the last line, and the chat goes on", ({ ferry }) => { edits(ferry!, "Ferry A"); types("Bus"); }, ["Trip", "Hotel", "Ferry A", "Bus"]],
  ["the last line, and again after the chat went on", ({ ferry }) => { const again = edits(ferry!, "Ferry A"); types("Bus"); edits(again, "Ferry B"); }, ["Trip", "Hotel", "Ferry B 3/3"]],
  ["a line further up", ({ hotel }) => { edits(hotel!, "Hotel A"); }, ["Trip", "Hotel A 2/2"]],
  ["a line further up twice", ({ hotel }) => { edits(edits(hotel!, "Hotel A"), "Hotel B"); }, ["Trip", "Hotel B 3/3"]],
  ["a line further up, then the last line", ({ hotel }) => { edits(hotel!, "Hotel A"); edits(types("Bus"), "Bus A"); }, ["Trip", "Hotel A 2/2", "Bus A"]],
  ["the last line of an older version", ({ trip, ferry }) => { edits(trip!, "Trip A"); goesTo(ferry!); edits(ferry!, "Ferry A"); }, ["Trip 1/2", "Hotel", "Ferry A"]],
  ["the last line of an older version twice", ({ trip, ferry }) => { edits(trip!, "Trip A"); goesTo(ferry!); edits(edits(ferry!, "Ferry A"), "Ferry B"); }, ["Trip 1/2", "Hotel", "Ferry B"]],
  ["a line further up in an older version", ({ trip, ferry, hotel }) => { edits(trip!, "Trip A"); goesTo(ferry!); edits(hotel!, "Hotel A"); }, ["Trip 1/2", "Hotel A 2/2"]],
  ["a line further up in an older version twice", ({ trip, ferry, hotel }) => { edits(trip!, "Trip A"); goesTo(ferry!); edits(edits(hotel!, "Hotel A"), "Hotel B"); }, ["Trip 1/2", "Hotel B 3/3"]],
])("has arrows exactly where typed lines stand below a replaced version: %s", async (_, edit, drawn) => {
  const lines: Lines = {};
  for (const [name, text] of [["trip", "Trip"], ["hotel", "Hotel"], ["ferry", "Ferry"]] as const) {
    lines[name] = types(text);
    answers(`About ${text}.`);
  }
  edit(lines);
  expect(await shown()).toEqual(drawn);
});
