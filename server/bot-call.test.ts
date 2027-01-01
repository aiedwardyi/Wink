import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CALL_RING_GAP_MS, createBotCalls, type RingRecord } from "./bot-call.ts";
import { createInternalRoutes } from "./internal-routes.ts";
import type { BotRecord, Store } from "./store.ts";
import { seedTaskResumePacket } from "./task-state-fold.ts";
import type { TaskResumePacket } from "./task-state.ts";
import type { PushPayload } from "./web-push.ts";

let bot: BotRecord;
let packet: TaskResumePacket;
let sent: PushPayload[];
let hosted: boolean;
let room: string | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  bot = { id: "scout", threadId: "t1", name: "Scout", color: "green" } as BotRecord;
  packet = seedTaskResumePacket({ threadId: "t1", botId: "scout", text: "Run the eval tonight", messageId: "m1", now: 1, turnsAtWrite: 0 });
  sent = [];
  hosted = false;
  room = undefined;
});

afterEach(() => vi.useRealTimers());

function routes(calls = () => true) {
  const botCalls = createBotCalls({ calls, send: (payload) => sent.push(payload), current: () => packet.blockers, chat: () => room, skip: () => hosted });
  const store = {
    bot: (id: string) => (id === bot.id ? bot : undefined),
    conversationForBot: () => ({}),
    taskByThread: () => undefined,
    groupTaskByThread: () => undefined,
  } as unknown as Store;
  return createInternalRoutes({
    store,
    botCalls,
    taskPacketForWrite: () => structuredClone(packet),
    persistTaskPacket: (next: TaskResumePacket) => (packet = next),
    readOnlyTurn: () => false,
  } as unknown as Parameters<typeof createInternalRoutes>[0]);
}

async function write(route: ReturnType<typeof routes>, blockers: Array<{ kind: string; note: string }>) {
  let status = 0;
  const res = { writeHead(code: number) { status = code; }, end() {} } as unknown as ServerResponse;
  const req = new EventEmitter() as IncomingMessage;
  const pending = route.taskState(req, res);
  req.emit("data", JSON.stringify({ fromBotId: "scout", fromThreadId: "t1", blockers }));
  req.emit("end");
  await pending;
  expect(status).toBe(200);
}

const LOGIN = { kind: "login", note: "Sign in to Claude on Home so tonight's eval can run." };

describe("bot calls", () => {
  it("rings once for a new login blocker with a call payload", async () => {
    await write(routes(), [LOGIN]);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      title: "Scout is calling",
      body: "Hey, can you come sign in to Claude on Home real quick for me?",
      tag: "wink-call:scout",
      url: `/?${new URLSearchParams({ bot: "scout", thread: "t1", call: sent[0]!.body, ring: sent[0]!.call! })}`,
      call: expect.any(String),
    });
  });

  it("never puts a raw note in the call or its address", async () => {
    await write(routes(), [{ kind: "login", note: "https://example.com enter 482122 for db.sql, id 92599" }]);
    expect(sent[0]?.body).toBe("Hey, can you come sign in real quick for me?");
    await vi.advanceTimersByTimeAsync(CALL_RING_GAP_MS * 3);
    expect(sent).toHaveLength(4);
    expect(JSON.stringify(sent)).not.toMatch(/example|482122|sql|92599/);
  });

  it("uses one sentence across three rings, billing only the first even with two phones", async () => {
    const login = { kind: "login" as const, note: "Sign in" };
    const prepare = vi.fn(async () => Buffer.alloc(96_000));
    const record = vi.fn<(row: RingRecord) => void>();
    const calls = createBotCalls({ prepare, record, calls: () => true, send: p => sent.push(p), current: () => [login], chat: () => undefined, skip: () => false });
    calls.blockers(bot, "t1", [], [login]);
    const ring = sent[0]!.call!;
    await Promise.all([calls.prepare("scout", "t1", ring, "ko"), calls.prepare("scout", "t1", ring, "en")]);
    await vi.advanceTimersByTimeAsync(2 * CALL_RING_GAP_MS);
    expect((await calls.pickup("scout", "t1", ring, "ko"))?.length).toBe(96_000);
    expect(await calls.pickup("scout", "t1", ring, "ko")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(CALL_RING_GAP_MS);
    expect(prepare).toHaveBeenCalledOnce();
    expect(prepare.mock.calls[0]).toContain("나 로그인 좀 해줄래?");
    expect(sent).toHaveLength(3);
    expect(record.mock.calls.map(([row]) => [row.kind, row.seconds, row.pickedUp])).toEqual([
      ["login", 2, false], ["login", 0, false], ["login", 0, true],
    ]);
  });

  it("uses the same recording when Answer just beats the last audio packet", async () => {
    const login = { kind: "login" as const, note: "Sign in" };
    const record = vi.fn<(row: RingRecord) => void>();
    let done!: (audio: Buffer) => void;
    const prepare = () => new Promise<Buffer>(resolve => { done = resolve; });
    const calls = createBotCalls({ prepare, record, calls: () => true, send: p => sent.push(p), current: () => [login], chat: () => undefined, skip: () => false });
    calls.blockers(bot, "t1", [], [login]);
    const ring = sent[0]!.call!;
    const pending = calls.prepare("scout", "t1", ring, "en");
    const answer = calls.pickup("scout", "t1", ring, "en");
    const again = calls.pickup("scout", "t1", ring, "en");
    done(Buffer.alloc(96_000));
    await pending;
    expect((await answer)?.length).toBe(96_000);
    expect(await again).toBeUndefined();
    expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pickedUp: true, seconds: 2 }));
    calls.close();
  });

  it("counts seconds once when the recording straddles two rings", async () => {
    const login = { kind: "login" as const, note: "Sign in" };
    const record = vi.fn<(row: RingRecord) => void>();
    let done!: (audio: Buffer) => void;
    const prepare = () => new Promise<Buffer>(resolve => { done = resolve; });
    const calls = createBotCalls({ prepare, record, calls: () => true, send: p => sent.push(p), current: () => [login], chat: () => undefined, skip: () => false });
    calls.blockers(bot, "t1", [], [login]);
    await vi.advanceTimersByTimeAsync(CALL_RING_GAP_MS - 200);
    const pending = calls.prepare("scout", "t1", sent[0]!.call!, "en");
    await vi.advanceTimersByTimeAsync(1_200);
    done(Buffer.alloc(96_000));
    await pending;
    await vi.advanceTimersByTimeAsync(CALL_RING_GAP_MS * 2);
    expect(record).toHaveBeenCalledTimes(3);
    expect(record.mock.calls.reduce((sum, [row]) => sum + row.seconds, 0)).toBe(2);
  });

  it("rings again twice 45 s apart, then leaves a plain alert", async () => {
    await write(routes(), [{ kind: "engine", note: "Codex is out of credit." }]);
    await vi.advanceTimersByTimeAsync(CALL_RING_GAP_MS * 5);
    expect(sent.map((payload) => payload.title)).toEqual(["Scout is calling", "Scout is calling", "Scout is calling", "Scout needs you"]);
    for (const ring of sent.slice(0, 3)) {
      expect(ring.titleKo).toContain("Scout에게서 전화");
      expect(ring.actionsKo).toEqual(["받기", "나중에"]);
      expect(ring.askKo).toContain("크레딧");
    }
    expect(sent[3]?.titleKo).toContain("도움이 필요해요");
    expect(sent[3]?.bodyKo).toBe(sent[0]?.askKo);
    expect(new Set(sent.slice(0, 3).map((payload) => payload.call)).size).toBe(1);
    expect(sent[3]).toMatchObject({ tag: "wink-call:scout", url: "/?bot=scout&thread=t1" });
    expect(sent[3]!.call).toBeUndefined();
  });

  it("does not ring again for a blocker it already called", async () => {
    const route = routes();
    await write(route, [LOGIN]);
    await write(route, [LOGIN, { kind: "input", note: "Which branch?" }]);
    packet.blockers = [];
    await write(route, [LOGIN]);
    expect(sent).toHaveLength(1);
  });

  it("stops ringing when the blocker clears", async () => {
    const route = routes();
    await write(route, [LOGIN]);
    await write(route, []);
    await vi.advanceTimersByTimeAsync(CALL_RING_GAP_MS * 5);
    expect(sent).toHaveLength(1);
  });

  it("counts only the blocker picked up and silences the same bot's remaining calls", async () => {
    const login = { kind: "login" as const, note: "Sign in" };
    const engine = { kind: "engine" as const, note: "Out of credit" };
    const record = vi.fn<(row: RingRecord) => void>();
    const calls = createBotCalls({ record, calls: () => true, send: p => sent.push(p), current: () => [login, engine], chat: () => undefined, skip: () => false });
    calls.blockers(bot, "t1", [], [login, engine]);
    await calls.pickup("scout", "t1", sent[0]!.call!, "en");
    await vi.advanceTimersByTimeAsync(CALL_RING_GAP_MS);
    expect(sent).toHaveLength(2);
    calls.close();
    expect(record.mock.calls.map(([row]) => [row.kind, row.pickedUp])).toEqual([["login", true], ["engine", false]]);
  });

  it("stops ringing when another write clears the blocker, like a turn completing", async () => {
    await write(routes(), [{ kind: "engine", note: "Codex is out of credit." }]);
    packet.blockers = [];
    await vi.advanceTimersByTimeAsync(CALL_RING_GAP_MS * 5);
    expect(sent).toHaveLength(1);
  });

  it("stops ringing once the call is picked up", async () => {
    const botCalls = createBotCalls({ calls: () => true, send: (payload) => sent.push(payload), current: () => [{ kind: "login", note: "Sign in" }], chat: () => undefined, skip: () => false });
    botCalls.blockers(bot, "t1", [], [{ kind: "login", note: "Sign in" }]);
    botCalls.answered("scout");
    await vi.advanceTimersByTimeAsync(CALL_RING_GAP_MS * 5);
    botCalls.blockers(bot, "t1", [], [{ kind: "login", note: "Sign in" }]);
    expect(sent).toHaveLength(1);
  });

  it("stays quiet for input blockers, hosted threads, muted bots and rooms", async () => {
    const route = routes();
    await write(route, [{ kind: "input", note: "Which branch?" }]);
    hosted = true;
    await write(route, [LOGIN]);
    hosted = false;
    bot.notifications = false;
    await write(route, [{ kind: "engine", note: "Out of credit." }]);
    bot.notifications = true;
    room = "g1";
    await write(route, [{ kind: "engine", note: "Codex is out of credit." }]);
    expect(sent).toEqual([]);
  });

  it("does not ring for a blocker the record already held", async () => {
    packet.blockers = [{ kind: "login", note: LOGIN.note }];
    await write(routes(), [LOGIN]);
    expect(sent).toEqual([]);
  });
});

describe("non-team PCs", () => {
  it("send the plain alert when calls are off", () => {
    const login = { kind: "login" as const, note: LOGIN.note };
    const botCalls = createBotCalls({ calls: () => false, send: (payload) => sent.push(payload), current: () => [login], chat: () => undefined, skip: () => false });
    botCalls.blockers(bot, "t1", [], [login]);
    expect(sent.map((payload) => payload.title)).toEqual(["Scout needs you"]);
  });

  it("rings as soon as the PC becomes a team member", async () => {
    let member = false;
    const botCalls = createBotCalls({ calls: () => member, send: (payload) => sent.push(payload), current: () => [{ kind: "login", note: "Sign in" }], chat: () => undefined, skip: () => false });
    botCalls.blockers(bot, "t1", [], [{ kind: "login", note: "Sign in" }]);
    member = true;
    botCalls.blockers(bot, "t2", [], [{ kind: "login", note: "Sign in" }]);
    expect(sent.map((payload) => payload.title)).toEqual(["Scout needs you", "Scout is calling"]);
  });

  it("sends one plain alert for a new login blocker and never rings again", async () => {
    await write(routes(() => false), [LOGIN]);
    await vi.advanceTimersByTimeAsync(CALL_RING_GAP_MS * 5);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ title: "Scout needs you", body: LOGIN.note, tag: "wink-call:scout", url: "/?bot=scout&thread=t1" });
    expect(sent[0]?.bodyKo).toBeUndefined();
    expect(sent[0]!.call).toBeUndefined();
  });
});
