// The answer proof of every engine's real driver, then the one outcome each spoken request gets.
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureDirs } from "./config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "./contracts.ts";
import { GrokAgentDriver } from "./drivers/acp/grok.ts";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import { MspMuseAgentDriver } from "./drivers/msp/muse.ts";
import type { Message } from "./store.ts";
import { recordEvents } from "./testing/events.ts";
import { VoiceRequests } from "./voice-outcome.ts";
import type { JsonValue } from "./schema.ts";
import { bindVoiceTurn, voiceAnswer, voiceTurn } from "./voice-answer.ts";

const testing = join(dirname(fileURLToPath(import.meta.url)), "testing");
const CLAUDE = join(testing, "fake-claude-cli.ts");
const ACP = join(testing, "fake-acp-cli.ts");
const AGY = join(testing, "fake-agy-cli.ts");
const MSP = join(testing, "fake-msp-cli.ts");
const lead = "Let me look.";
const final = "Seventeen are open. Two of them are new.";
const threadId = "thread";
const ask: Message & { text: string; sendId: string } = {
  id: "ask", role: "user", kind: "text", at: 1, sendId: "openai-1234567890", text: "How many?", call: { id: "c-0123456789ab", order: true },
};
const hash = (...parts: string[]) => createHash("sha256").update(JSON.stringify([ask.sendId, ...parts])).digest("hex");

function call(text = ask.text) {
  const frames: { kind: string; sendId: string; outcome?: string }[] = [];
  const requests = new VoiceRequests(frame => frames.push(frame));
  const input: SendTurnInput = { threadId, text, model: "fake" };
  bindVoiceTurn(input, "bot", { ...ask, text }, text, () => true);
  requests.landed("bot", threadId, { ...ask, text });
  requests.dispatched(threadId, input[voiceTurn]);
  return { frames, requests, input, ask: { ...ask, text }, told: () => frames.map(frame => frame.outcome) };
}

function settle(c: ReturnType<typeof call>, events: RuntimeEvent[], turnId: string | undefined, extra: Message[] = [], turnLineId?: string) {
  const rows: Message[] = [...extra];
  let proof: ReturnType<typeof voiceAnswer>;
  let named = false;
  for (const raw of events) {
    if (!named && raw.type !== "turn.started") {
      c.requests.started(threadId, turnId);
      named = true;
    }
    const event = c.requests.stamp({ ...raw }, () => false);
    if (event.type === "item.completed" && event.itemType === "assistant_text") {
      rows.push({ id: event.eventId, at: 2, turnLineId, role: "bot", kind: "text", text: event.text, summarized: event.summarized, replyTurnId: event.turnId, replySource: event.summarized ? "summary" : "answer" });
      event[voiceTurn]?.finals.set(event.eventId, event.text);
    }
    if (event.type !== "turn.completed") continue;
    proof = voiceAnswer({ bot: () => ({ threadId }), groupByThread: () => undefined, activePath: () => [c.ask, ...rows] }, event, rows);
    c.requests.completed(event, { interrupted: false, waits: false, asking: false });
  }
  return { proof, rows };
}

describe("the answer every engine's turn proves", () => {
  const scratch = mkdtempSync(join(tmpdir(), "voice-proof-"));
  const env: Record<string, string> = {};
  let instance: ProviderInstance | undefined;
  beforeEach(() => {
    ensureDirs();
    for (const cli of [CLAUDE, ACP, AGY, MSP]) chmodSync(cli, 0o755);
  });
  afterEach(async () => {
    for (const key of Object.keys(env)) delete process.env[key];
    await instance?.dispose();
    instance = undefined;
    stop = "end_turn";
  });
  const set = (values: Record<string, string>) => { Object.assign(env, values); Object.assign(process.env, values); };
  const fixture = (name: string, value: JsonValue) => { const file = join(scratch, name); writeFileSync(file, JSON.stringify(value)); return file; };
  const base = { environment: {}, enabled: true } as const;
  const play = async (made: ProviderInstance, c = call()) => {
    instance = made;
    const recorder = recordEvents(made.adapter);
    const { turnId } = await made.adapter.sendTurn(c.input);
    await recorder.until(e => e.type === "turn.completed");
    recorder.stop();
    return { c, turnId, ...settle(c, recorder.events, turnId) };
  };

  let stop: string | null = "end_turn";
  const claude = (...content: JsonValue[][]) => {
    set({ FAKE_CLAUDE_REPLY_FIXTURE: fixture("claude.json", [
      ...content.map((blocks, i) => ({ type: "assistant", message: { id: "msg-" + i, content: blocks } })),
      { type: "result", subtype: "success", is_error: false, result: final, stop_reason: stop, terminal_reason: "completed", total_cost_usd: 0 },
    ]) });
    return ClaudeDriver.create({ ...base, instanceId: "claude-test", displayName: "Claude", config: { cli: CLAUDE, permissionMode: "acceptEdits" } });
  };
  const text = (value: string) => ({ type: "text", text: value });
  const tool = { type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "notes.txt" } };
  const grok = () => {
    set({ FAKE_ACP_TOOL_FIXTURE: fixture("acp.json", [
      { sessionUpdate: "agent_message_chunk", content: { text: lead } },
      { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "read" },
      { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" },
      { sessionUpdate: "agent_message_chunk", content: { text: final } },
    ]) });
    return GrokAgentDriver.create({ ...base, instanceId: "grok-test", displayName: "Grok", config: { cli: ACP, fullAuto: false } });
  };
  const muse = () => {
    set({ META_API_KEY: "meta-key", FAKE_MSP_MODE: "echo-gated", FAKE_MSP_ITEMS: JSON.stringify([
      { method: "item/started", params: { item: { id: "m-1", kind: "agentMessage" } } },
      { method: "item/completed", params: { item: { id: "m-1", kind: "agentMessage", text: lead } } },
      { method: "item/started", params: { item: { itemId: "tc-1", kind: "toolCall", tool: "read", status: "inProgress" } } },
      { method: "item/completed", params: { item: { itemId: "tc-1", kind: "toolCall", status: "completed" } } },
    ]) });
    return MspMuseAgentDriver.create({ ...base, instanceId: "muse-test", displayName: "Muse", config: { cli: MSP, fullAuto: false } });
  };
  const gemini = (after = true) => {
    const conversation = "conv-voice";
    const step = (step_index: number, step_type: string, extra: Record<string, JsonValue> = {}) => ({ event: "step_update", conversation_id: conversation, step_update: { conversation_id: conversation, step_index, state: "DONE", step_type, ...extra } });
    set({ FAKE_AGY_REPLAY: JSON.stringify([
      { event: "init", conversation_id: conversation, init: {} },
      step(1, "agent_response", { text_delta: lead }),
      step(2, "tool", { tool_name: "view_file", tool_info: { name: "view_file", parameters: {} } }),
      ...(after ? [step(3, "agent_response", { text_delta: final })] : []),
      { event: "result", conversation_id: conversation, result: { conversation_id: conversation, status: "SUCCESS", response: after ? lead + final : lead, duration_seconds: 1, num_turns: 1 } },
    ]) });
    return AntigravityDriver.create({ ...base, instanceId: "agy-test", displayName: "Gemini", config: { cli: AGY, fullAuto: true } });
  };

  it.each<[string, () => Promise<ProviderInstance>, string[]]>([
    ["Claude", () => claude([text(lead), tool], [text(final)]), [final]],
    ["Claude in two messages", () => claude([text(lead), tool], [text("One.")], [text("Two.")]), ["One.", "Two."]],
    ["Grok", grok, [final]],
  ])("reads only what %s said after its last tool", async (_name, make, said) => {
    const { c, proof, turnId } = await play(await make());
    expect(proof).toMatchObject({ byTurn: true, turnId, sendId: ask.sendId, answerHash: hash(...said) });
    expect(proof).not.toHaveProperty("answerFrom");
    expect(c.frames).toEqual([]);
  });

  it("reads only what Muse said after its last tool", async () => {
    // echo-gated ends the turn with its prompt
    const { proof, rows } = await play(await muse(), call(final));
    expect(rows.map(row => row.text)).toEqual([lead, expect.stringContaining(final)]);
    expect(proof).toMatchObject({ byTurn: true, answerIds: [rows[1]!.id], answerHash: hash(rows[1]!.text!) });
  });

  it("reads only Gemini's last step out of its joined text", async () => {
    const { proof, rows } = await play(await gemini());
    expect(rows).toHaveLength(1);
    expect(rows[0]!.text!.slice(proof!.answerFrom)).toBe(final);
    expect(proof).toMatchObject({ byTurn: true, answerHash: hash(final) });
  });

  it.each([
    ["Gemini", () => gemini(false)],
    ["Claude", () => claude([text(lead), tool])],
  ] as const)("says the reply is in the chat when %s ended on a tool", async (_name, make) => {
    const { c, proof } = await play(await make());
    expect(proof).toBeUndefined();
    expect(c.told()).toEqual(["chat"]);
  });

  it.each([[null, "read"], ["max_tokens", "chat"], ["refusal", "failed"]] as const)("a Claude reply that ended with %s has outcome %s", async (reason, outcome) => {
    stop = reason;
    const { c, proof } = await play(await claude([text(final)]));
    expect(Boolean(proof)).toBe(outcome === "read");
    expect(c.told()).toEqual(outcome === "read" ? [] : [outcome]);
  });

  it("adds nothing to a typed Gemini turn", async () => {
    instance = await gemini();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId, text: "How many?" });
    await recorder.until(e => e.type === "turn.completed");
    recorder.stop();
    expect(recorder.events.some(e => "final" in e)).toBe(false);
  });
});

const base = { threadId, provider: "claude", createdAt: new Date().toISOString() } as const;
const turn = (turnId = "turn", said = final): RuntimeEvent[] => [
  { ...base, turnId, eventId: "start", type: "turn.started" },
  { ...base, turnId, eventId: "said", type: "item.completed", itemType: "assistant_text", text: said },
  { ...base, turnId, eventId: "done", type: "turn.completed", ok: true },
];
type End = Extract<RuntimeEvent, { type: "turn.completed" }>;
const end = (over: Partial<End> = {}): End => ({ ...base, turnId: "turn", eventId: "done", type: "turn.completed", ok: true, ...over });
const plain = { interrupted: false, waits: false, asking: false };

describe("what never counts as the answer", () => {
  it("proves the plain turn these cases break", () => {
    expect(settle(call(), turn(), "turn").proof).toMatchObject({ answerHash: hash(final) });
  });

  it.each<[string, Partial<Message>]>([
    ["a person's message", { role: "user" }],
    ["a helper's note", { kind: "note" }],
    ["a routine", { kind: "routine.run" }],
    ["bot mail", { comm: { groupId: "room", withBotId: "other", withName: "Other", withColor: "blue" } }],
    ["a teammate's bot", { from: { botId: "other", name: "Other", color: "blue" } }],
  ])("%s in the turn leaves the reply in the chat", (_name, over) => {
    const c = call();
    const { proof } = settle(c, turn(), "turn", [{ id: "other", at: 2, role: "bot", kind: "text", text: "private", ...over }]);
    expect(proof).toBeUndefined();
    expect(c.told()).toEqual(["chat"]);
    expect(JSON.stringify(c.frames)).not.toContain("private");
  });

  it("an older turn of the thread is not this request's", () => {
    const c = call();
    expect(settle(c, turn("older"), "turn").proof).toBeUndefined();
    expect(c.told()).toEqual(["chat"]);
  });

  it("a joined turn proves nothing", () => {
    const c = call();
    c.requests.dispatched(threadId);
    expect(settle(c, turn(), "turn").proof).toBeUndefined();
    expect(c.told()).toEqual(["chat"]);
  });
});

describe("one outcome for every spoken request", () => {
  it.each([
    ["a stopped turn", end({ ok: false }), { ...plain, interrupted: true }, "stopped"],
    ["a turn without text", end(), plain, "chat"],
    ["a failed turn", end({ ok: false }), plain, "failed"],
  ] as const)("%s", (_name, event, how, outcome) => {
    const c = call();
    c.requests.completed(event, how);
    c.requests.ended(threadId, "turn", event.ok, false);
    c.requests.stopped("bot");
    expect(c.told()).toEqual([outcome]);
  });

  it("Stop in the chat is told as a stop, a turn that broke before it is not", () => {
    const c = call();
    c.requests.stopped("bot");
    c.requests.completed(end({ ok: false }), { ...plain, interrupted: true });
    expect(c.told()).toEqual(["stopped"]);
    const stalled = call();
    stalled.requests.settle(threadId, "failed");
    stalled.requests.completed(end({ ok: false }), { ...plain, interrupted: true });
    stalled.requests.stopped("bot");
    expect(stalled.told()).toEqual(["failed"]);
  });

  it("a limit waits for the move, then for the new turn's answer", () => {
    const c = call();
    c.requests.limit(threadId, "turn");
    c.requests.completed(end({ ok: false }), { ...plain, waits: true });
    c.requests.ended(threadId, "turn", false, true);
    expect(c.told()).toEqual(["moving"]);
    c.requests.dispatched(threadId, c.input[voiceTurn]);
    expect(settle(c, turn("next"), "next").proof).toMatchObject({ turnId: "next" });
    c.requests.stayed(threadId, "limit");
    expect(c.told()).toEqual(["moving"]);
  });

  it.each([ask.id, "another"])("checks the resumed answer belongs to the moving question %s", id => {
    const c = call();
    c.requests.ended(threadId, "turn", false, true);
    c.requests.dispatched(threadId, c.input[voiceTurn]);
    expect(Boolean(settle(c, turn("next"), "next", [], id).proof)).toBe(id === ask.id);
  });

  it("carries only the original direct question while the call is moving", () => {
    const c = call();
    expect(c.requests.movingQuestion(threadId, ask)).toBeUndefined();
    c.requests.ended(threadId, "turn", false, true);
    expect(c.requests.movingQuestion(threadId, ask)).toBe(ask.text);
    expect(c.requests.movingQuestion(threadId, { ...ask, id: "other" })).toBeUndefined();
    expect(c.requests.movingQuestion(threadId, { ...ask, sendId: "other" })).toBeUndefined();
    c.requests.landed("bot", threadId, { ...ask, id: "next", sendId: "openai-next" });
    expect(c.requests.movingQuestion(threadId, ask)).toBeUndefined();
  });

  it("a question the next AI puts on the screen after a move is told as a question", () => {
    const c = call();
    c.requests.limit(threadId, "turn");
    c.requests.completed(end({ ok: false }), { ...plain, waits: true });
    c.requests.ended(threadId, "turn", false, true);
    c.requests.dispatched(threadId, c.input[voiceTurn]);
    c.requests.completed(end(), { ...plain, asking: true });
    c.requests.stayed(threadId, "limit");
    c.requests.ended(threadId, "turn", true, false);
    c.requests.settle(threadId, "question");
    expect(c.told()).toEqual(["moving", "moving", "question"]);
  });

  it.each(["limit", "failed"] as const)("a move that found nowhere to go ends as %s", outcome => {
    const c = call();
    c.requests.ended(threadId, "turn", false, true);
    c.requests.stayed(threadId, outcome);
    c.requests.stayed(threadId, outcome);
    expect(c.told()).toEqual(["moving", outcome]);
  });

  it("a limit with nowhere to move is a limit, and only for its own turn", () => {
    const c = call();
    c.requests.limit(threadId, "turn");
    c.requests.completed(end({ ok: false }), plain);
    expect(c.told()).toEqual(["limit"]);
    const other = call();
    other.requests.limit(threadId, "older");
    other.requests.completed(end({ ok: false }), plain);
    expect(other.told()).toEqual(["failed"]);
  });

  it("a question wins over the text before it", () => {
    const c = call();
    c.requests.completed(end(), { ...plain, asking: true });
    c.requests.settle(threadId, "question");
    expect(c.told()).toEqual(["moving", "question"]);
    expect(settle(c, turn(), "turn").proof).toBeUndefined();
    expect(c.told()).toEqual(["moving", "question"]);
  });

  it("a turn that never started did not work", () => {
    const c = call();
    c.requests.refused(threadId, "openai-other");
    expect(c.told()).toEqual([]);
    c.requests.refused(threadId, ask.sendId);
    expect(c.told()).toEqual(["failed"]);
  });

  it("the turn before a waiting request says nothing about it", () => {
    const frames: object[] = [];
    const requests = new VoiceRequests(frame => frames.push(frame));
    requests.landed("bot", threadId, { ...ask, queued: true });
    requests.completed(end(), plain);
    expect(frames).toEqual([]);
    requests.landed("bot", threadId, ask);
    requests.completed(end(), plain);
    expect(frames).toEqual([]);
    requests.dispatched(threadId);
    requests.completed(end(), plain);
    expect(frames).toEqual([{ kind: "voice.outcome", botId: "bot", threadId, callId: ask.call!.id, sendId: ask.sendId, outcome: "chat" }]);
  });

  it.each<[string, Partial<Message>]>([
    ["a typed message", { call: undefined }], ["another voice's request", { sendId: "gemini-1" }],
    ["a teammate's request", { author: { kind: "person", id: "p", name: "Other" } }], ["a quick question", { call: { id: ask.call!.id, ask: true } }],
  ])("%s gets none", (_name, over) => {
    const frames: object[] = [];
    const requests = new VoiceRequests(frame => frames.push(frame));
    requests.landed("bot", threadId, { ...ask, ...over });
    requests.dispatched(threadId);
    requests.completed(end(), plain);
    expect(frames).toEqual([]);
  });
});

it("tells each of two bots' spoken requests once, by its own turn, while both also work in a group", () => {
  const frames: { kind: string; botId?: string; sendId: string; outcome?: string }[] = [];
  const requests = new VoiceRequests(frame => frames.push(frame));
  const begin = (botId: string) => {
    const row = { ...ask, id: `ask-${botId}`, sendId: `openai-${botId}-1234567890` };
    requests.landed(botId, `private-${botId}`, row);
    requests.dispatched(`private-${botId}`);
  };
  const end = (thread: string) => {
    // SAFETY: completed reads only the type, thread, turn and ok of an event that carries no spoken answer.
    const event = { type: "turn.completed", threadId: thread, turnId: `turn-${thread}`, ok: true } as Extract<RuntimeEvent, { type: "turn.completed" }>;
    requests.completed(event, { interrupted: false, waits: false, asking: false });
    requests.ended(thread, event.turnId, true, false);
  };
  const told = () => frames.map(({ botId, outcome }) => [botId, outcome]);
  begin("a");
  begin("b");
  for (const slot of ["group", "room-reply-1"]) {
    requests.dispatched(slot);
    end(slot);
  }
  expect(told()).toEqual([]);
  end("private-b");
  expect(told()).toEqual([["b", "chat"]]);
  end("private-a");
  end("private-b");
  expect(told()).toEqual([["b", "chat"], ["a", "chat"]]);
});

describe("a request that joins a running turn", () => {
  const row = (id: string): Message => ({ ...ask, id, sendId: `openai-${id}-1234567890`, steered: true });
  const typed: Message = { id: "typed", role: "user", kind: "text", at: 2, text: "also this", steered: true };
  type Shown = { kind: string; callId?: string; sendId: string; outcome?: string; also?: string[]; answerIds?: string[]; answerHash?: string; joined?: true };
  function busy() {
    const frames: Shown[] = [];
    const requests = new VoiceRequests(frame => frames.push(frame));
    let said = 0;
    const begin = () => void requests.stamp({ ...base, turnId: "turn", eventId: "delta", type: "content.delta", streamKind: "assistant_text", delta: "x" }, () => false);
    const whole = (text: string, over: Partial<Message> = {}) => {
      const id = "said-" + ++said;
      requests.stamp({ ...base, turnId: "turn", eventId: id, type: "item.completed", itemType: "assistant_text", text, ...(over.summarized && { summarized: true as const }) }, () => false);
      requests.landed("bot", threadId, { id, role: "bot", kind: "text", at: 3, text, replyTurnId: "turn", replySource: "answer", ...over });
      return id;
    };
    const say = (text: string, over?: Partial<Message>) => { begin(); return whole(text, over); };
    const join = (id: string, read = true) => {
      requests.landed("bot", threadId, row(id));
      requests.joined(threadId, row(id).sendId, read);
      return row(id).sendId!;
    };
    const finish = (how = plain) => requests.completed(end(), how);
    return { frames, requests, begin, whole, say, join, finish, told: () => frames.map(frame => [frame.sendId, frame.outcome ?? "answer"]) };
  }

  it("is answered by the first text after it, at once, and the work's end is told after it", () => {
    const b = busy();
    const sendId = b.join("a");
    const id = b.say("Two checks are left.");
    expect(b.frames).toEqual([{ kind: "voice.answer", botId: "bot", threadId, callId: ask.call!.id, sendId, questionId: "a", turnId: "turn", answerIds: [id],
      answerHash: createHash("sha256").update(JSON.stringify([sendId, "Two checks are left."])).digest("hex"), joined: true }]);
    b.say("All checks passed.");
    b.finish();
    expect(b.told()).toEqual([[sendId, "answer"], [sendId, "chat"]]);
  });

  it("has nothing more to tell when the turn ends with the text that was read out", () => {
    const b = busy();
    const sendId = b.join("a");
    b.say("Two checks are left.");
    b.finish();
    b.requests.stopped("bot");
    expect(b.told()).toEqual([[sendId, "answer"]]);
  });

  it("does not take a text that began before the bot read it", () => {
    const b = busy();
    b.begin();
    const sendId = b.join("a");
    b.whole("About something else.");
    expect(b.frames).toEqual([]);
    const id = b.say("Two checks are left.");
    expect(b.frames).toEqual([expect.objectContaining({ sendId, answerIds: [id] })]);
  });

  it("is only told the end by an engine that does not say when it read the line", () => {
    const b = busy();
    const sendId = b.join("a", false);
    b.say("About something else.");
    b.finish();
    expect(b.told()).toEqual([[sendId, "chat"]]);
  });

  it("skips an engine's own summary", () => {
    const b = busy();
    const sendId = b.join("a");
    b.say("Summary", { summarized: true });
    expect(b.frames).toEqual([]);
    b.say("Two checks are left.");
    expect(b.told()).toEqual([[sendId, "answer"]]);
  });

  it("settles two requests with the one text that follows them, and tells the end once", () => {
    const b = busy();
    const [first, second] = [b.join("a"), b.join("b")];
    b.say("Two checks are left.");
    b.say("All checks passed.");
    b.finish();
    expect(b.frames.map(({ sendId, also, outcome }) => [sendId, also, outcome])).toEqual([[second, [first], undefined], [second, undefined, "chat"]]);
  });

  it("tells one end for a later request and the one read out before it", () => {
    const b = busy();
    const first = b.join("a");
    b.say("Two checks are left.");
    const second = b.join("b", false);
    b.say("All checks passed.");
    b.finish();
    expect(b.frames.map(({ sendId, also, outcome }) => [sendId, also, outcome])).toEqual([[first, undefined, undefined], [second, [first], "chat"]]);
  });

  it.each<[string, (b: ReturnType<typeof busy>) => void, string]>([
    ["a typed line", b => b.requests.landed("bot", threadId, typed), "chat"],
    ["Stop", b => b.requests.stopped("bot"), "stopped"],
    ["a question card", b => b.requests.settle(threadId, "question"), "question"],
  ])("is not read out once %s came before the text", (_name, between, outcome) => {
    const b = busy();
    const sendId = b.join("a");
    between(b);
    b.say("About something else.");
    b.finish();
    expect(b.told()).toEqual([[sendId, outcome]]);
  });

  it("the call's own lines change nothing", () => {
    const b = busy();
    const sendId = b.join("a");
    b.requests.landed("bot", threadId, { id: "line", role: "user", kind: "text", at: 2, text: "How is it going?", call: { id: ask.call!.id } });
    b.say("Two checks are left.");
    expect(b.told()).toEqual([[sendId, "answer"]]);
  });

  it("that the turn never read is told by its own turn, once", () => {
    const b = busy();
    b.requests.landed("bot", threadId, row("a"));
    b.say("All checks passed.");
    b.finish();
    expect(b.frames).toEqual([]);
    b.requests.dispatched(threadId);
    b.say("Two checks are left.");
    b.finish();
    expect(b.told()).toEqual([[row("a").sendId, "chat"]]);
  });

  it("goes on in the call the person took over with, also through a third device", () => {
    const b = busy();
    b.requests.movedOn(ask.call!.id, "c-desktop");
    b.requests.movedOn("c-desktop", "c-tablet");
    const sendId = b.join("a");
    b.say("Two checks are left.");
    b.say("All checks passed.");
    b.finish();
    expect(b.frames.map(({ callId, sendId }) => [callId, sendId])).toEqual([["c-tablet", sendId], ["c-tablet", sendId]]);
  });

  it.each([
    ["the call it was asked in", [ask.call!.id], ask.call!.id],
    ["the call that took over", ["c-desktop"], "c-desktop"],
  ])("goes no further than %s once the person had hung that up", (_, hungUp, end) => {
    const b = busy();
    b.requests.movedOn(ask.call!.id, "c-desktop");
    b.requests.movedOn("c-desktop", "c-tablet");
    for (const callId of hungUp) b.requests.movedOn(callId);
    b.join("a");
    b.say("Two checks are left.");
    expect(b.frames.map(({ callId }) => callId)).toEqual([end]);
  });
});
