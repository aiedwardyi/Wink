// "The bot read it" is said by this PC's windows only: they get the mark, another PC's copy never does.
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import ts from "typescript";
import { expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import { createGroupRoutes } from "./group-routes.ts";
import { withoutTaker } from "./line-taker.ts";
import { windowRow } from "./rooms/mirror.ts";
import { SendSequencer } from "./send-idempotency.ts";
import { redactBotAuthored, Store, type Message } from "./store.ts";
import { evalSlice, sliceBetween } from "./testing/source-slice.ts";

const cut = <T,>(file: string, from: string, to: string, deps: object, result: string, wrap = (body: string) => body) => {
  const body = wrap(sliceBetween(readFileSync(new URL(file, import.meta.url), "utf8").replaceAll("\r\n", "\n"), from, to, file));
  return evalSlice<T>(deps, ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText + `\nreturn ${result};`, "read mark");
};
type Project = (row: Message) => Message;
const profileSyncSettings = { deviceId: "here", botMap: {} };
const clientMessage = cut<Project>("./index.ts", "function clientMessage(", "function slimMessage(", {
  profileSyncSettings, usagePc: () => undefined, withoutTaker, redactBotAuthored, windowRow,
}, "clientMessage");
const sent = (row: unknown) => JSON.parse(JSON.stringify(row)) as Message;

function chat() {
  const store = new Store(() => ({ instanceId: "claude", model: "opus" }));
  const { threadId } = store.createBot({}, { seedMessages: false });
  const add = (row: Partial<Message>) => store.appendMessage(threadId, { role: "user", kind: "text", text: "use the blue logo", steered: true, takenBy: "scout", ...row });
  return { store, threadId, read: add({ steerRead: true }), unread: add({}) };
}

it("tells a window which line the bot read, and never which bot took it", () => {
  const { read, unread } = chat();
  expect(sent(clientMessage(read))).toMatchObject({ id: read.id, steered: true, steerRead: true });
  for (const row of [read, unread]) expect(sent(clientMessage(row))).not.toHaveProperty("takenBy");
  expect(sent(clientMessage(unread))).not.toHaveProperty("steerRead");
});

it("keeps the read mark out of both copies another PC gets", () => {
  const { store, threadId, read } = chat();
  const deps = { store, clientMessage, withoutTaker, profileSyncSettings, DATA_DIR, threadSyncLedger: {} };
  const host = cut<(folder: string) => { local(id: string): { messages: Message[] } }>("./index.ts", "function threadSyncHost(", "\n}\n", deps, "threadSyncHost", (body) => `${body}\n}`);
  const v2 = cut<{ project: Project }>("./index.ts", "    project: ", "    imported: (botId, newer)", deps, "copy", (body) => `const copy = {${body}};`);
  const copies = [...host("folder").local(threadId).messages, v2.project(read)].map(sent);
  expect(copies.map((row) => row.id)).toEqual([...store.messagesFor(threadId).map((row) => row.id), read.id]);
  for (const row of copies) {
    expect(row).not.toHaveProperty("steerRead");
    expect(row).not.toHaveProperty("takenBy");
  }
});

it("keeps the read mark in the answer to the send, which can reach a window before its live line", () => {
  const { threadId, read, unread } = chat();
  const sendReceipt = cut<(id: string, row: Message) => { message: Message }>("./bot-chat-routes.ts", "function sendReceipt(", "/** Whether a line says", { withoutTaker }, "sendReceipt");
  expect(sent(sendReceipt(threadId, read).message)).toMatchObject({ steered: true, steerRead: true });
  expect(sent(sendReceipt(threadId, read).message)).not.toHaveProperty("takenBy");
  expect(sent(sendReceipt(threadId, unread).message)).not.toHaveProperty("steerRead");
});

it.each([true, false])("a group's answer to the send says whether the bot read it, also on a retry (read: %s)", async (read) => {
  const rows: Message[] = [];
  const bots = [{ id: "scout", name: "Scout", busy: true, threadId: "t-scout" }];
  const room = { id: "g", threadId: "room-t", dm: true, memberIds: ["scout"], busyBotId: "scout", defaultResponder: { kind: "everyone" } };
  const steer = vi.fn(async (_slot: string, _text: string, consumed: (taken: boolean) => void) => {
    if (read) consumed(true);
    return true;
  });
  // a fresh SendSequencer is the PC after a restart: the retry finds the stored line
  const post = async () => {
    const routes = createGroupRoutes({
      store: {
        bot: (id: string) => bots.find((each) => each.id === id) ?? null, group: () => room, groupTaskByThread: () => undefined,
        appendMessage: (_id: string, row: Message) => { rows.push({ ...row, id: `m${rows.length}`, at: 1 }); return rows.at(-1); },
        activePath: () => rows, messagesFor: () => rows, loaded: () => true,
      },
      instanceForBot: () => ({ adapter: { capabilities: { queueing: true, steerConsumed: true }, steer } }),
      userName: () => "Person", sendSequencer: new SendSequencer(), resolveReplyTarget: () => undefined, groupIsWorking: () => true,
    } as unknown as Parameters<typeof createGroupRoutes>[0]);
    const res = { writeHead: vi.fn(), end: vi.fn() };
    const body = JSON.stringify({ text: "also the tests", sendId: "send-0123456789abcdef" });
    await routes.postMessage(Readable.from([body]) as unknown as IncomingMessage, res as unknown as ServerResponse, ["", "g"] as RegExpMatchArray);
    return JSON.parse(res.end.mock.calls[0]![0]).message as Message;
  };
  const answers = [await post(), await post()];
  expect(steer).toHaveBeenCalledOnce();
  expect(answers.map(({ id, steered, steerRead }) => ({ id, steered, steerRead }))).toEqual(Array(2).fill({ id: "m0", steered: true, steerRead: read ? true : undefined }));
  for (const answer of answers) expect(answer).not.toHaveProperty("takenBy");
});
