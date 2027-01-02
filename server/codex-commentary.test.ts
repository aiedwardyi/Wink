// A driver's turn through index.ts's own row and reply bookkeeping, sliced
// out of the source, then the chat's shown filter.
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isVoiceLine, type VoiceAnswer } from "../shared/live-call.ts";
import { unwrapUserTags } from "../shared/user-tags.ts";
import { isShownMessage, newReplies } from "../src/lib/shown-message.ts";
import { ensureDirs, NATIVE_DIR } from "./config.ts";
import type { ProviderInstance, RuntimeEvent, SendTurnInput } from "./contracts.ts";
import { bindVoiceTurn, voiceAnswer, voiceTurn } from "./voice-answer.ts";
import { turnStartedByUser } from "./turn-context.ts";
import { GrokAgentDriver } from "./drivers/acp/grok.ts";
import { AntigravityDriver } from "./drivers/antigravity.ts";
import { ClaudeDriver } from "./drivers/claude.ts";
import { CodexDriver } from "./drivers/codex.ts";
import { CodexMessageStream } from "./drivers/codex-message.ts";
import { MspMuseAgentDriver } from "./drivers/msp/muse.ts";
import { takePeerReplyStamp, watchPeerTurn } from "./peer-takeover.ts";
import { persistPeerUserReply } from "./peer-user-reply.ts";
import * as procs from "./procs.ts";
import { captureReplyPictures } from "./reply-pictures.ts";
import { stoppedAtLine, stoppedReplies, type SettledReply } from "./stopped-reply.ts";
import type { Message } from "./store.ts";
import { recordEvents } from "./testing/events.ts";
import { testHome } from "./testing/test-home.ts";
import { ownTurnReply, turnSummaries, type TurnReplyStep } from "./turn-reply.ts";

const testing = join(dirname(fileURLToPath(import.meta.url)), "testing");
const FAKE_CODEX = join(testing, "fake-codex-app-server.ts");
const FAKE_CLAUDE = join(testing, "fake-claude-cli.ts");
const FAKE_ACP = join(testing, "fake-acp-cli.ts");
const FAKE_AGY = join(testing, "fake-agy-cli.ts");
const FAKE_MSP = join(testing, "fake-msp-cli.ts");

const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
const parsed = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true);

function find(node: ts.Node, predicate: (node: ts.Node) => boolean): ts.Node | undefined {
  if (predicate(node)) return node;
  return ts.forEachChild(node, (child) => find(child, predicate));
}

function compile(body: string, deps: Record<string, unknown>) {
  const javascript = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  return new Function(...Object.keys(deps), `{${javascript}}`)(...Object.values(deps));
}

function required<T>(node: T | undefined, label: string): T {
  if (!node) throw new Error(`codex-commentary: could not locate ${label} in index.ts; update the selector`);
  return node;
}

const ledger = required(parsed.statements.find((node) => ts.isVariableStatement(node)
  && node.declarationList.declarations.some((declaration) => declaration.name.getText(parsed) === "turnSummary")), "turnSummary declaration");
const stopped = required(find(parsed, (node) => ts.isVariableStatement(node) && node.getText(parsed).startsWith("const stoppedReply =")), "stoppedReply declaration");
const fold = required(find(parsed, (node) => ts.isSwitchStatement(node)
  && node.expression.getText(parsed) === "event.type"
  && node.getText(parsed).includes("const settledReply =")) as ts.SwitchStatement | undefined, "event.type switch");
const clause = (type: string) => required(fold.caseBlock.clauses.find((node) => ts.isCaseClause(node) && node.expression.getText(parsed) === `"${type}"`), `${type} case`);
const textRow = clause("item.completed");
const settled = required(find(clause("turn.completed"), (node) => ts.isVariableStatement(node) && node.getText(parsed).startsWith("const settledReply =")), "settledReply declaration");
const settle = required(find(clause("turn.completed"), (node) => (ts.isExpressionStatement(node) || ts.isForOfStatement(node)) && node.getText(parsed).includes("turnSummary.settle")), "turnSummary.settle call");

const isText = (e: RuntimeEvent): e is Extract<RuntimeEvent, { itemType: "assistant_text" }> =>
  e.type === "item.completed" && e.itemType === "assistant_text";

function chat(threadId: string, capturePictures?: (reply: Omit<Message, "id" | "at">) => Message["pictures"]) {
  const messages: Message[] = [];
  const patches: Array<Partial<Message>> = [];
  const peerReplyComm = new Map<string, NonNullable<Message["comm"]>>();
  const patchRow = (_threadId: string, id: string, patch: Partial<Message>) => {
    patches.push(patch);
    Object.assign(messages.find((message) => message.id === id)!, patch);
  };
  const deps: Record<string, unknown> = {
    origin: undefined, voiceTurn,
    capturePictures, roomThreadId: threadId, roomReplies: { room: (id: string) => id },
    turnSummaries, takePeerReplyStamp, isVoiceLine, persistPeerUserReply, peerReplyComm, lastReply: new Map(), markChatLatency: () => {}, paneNoteTurnThreads: new Set<string>(), askTexts: { text() {} }, turnOwnerId: undefined,
    store: {
      messagesFor: () => messages,
      lastTypedId: () => messages.findLast(row => row.role === "user")?.id,
      findLast: (_threadId: string, predicate: (message: Message) => boolean) => messages.findLast(predicate),
      findLastOnPath: (_threadId: string, predicate: (message: Message) => boolean) => messages.findLast(predicate),
      row: (_threadId: string, id: string) => messages.find((message) => message.id === id),
      patchMessage: patchRow,
      patchRow,
    },
    pushMessage: (message: Omit<Message, "id" | "at">) => {
      const pictures = capturePictures?.(message);
      const row = { id: `message-${messages.length}`, at: 1, ...message, ...(pictures && { pictures }) } as Message;
      messages.push(row);
      return row;
    },
  };
  deps.turnSummary = compile(`${ledger.getText(parsed)}\nreturn turnSummary;`, deps);
  const stoppedReply = compile(`${stopped.getText(parsed)}\nreturn stoppedReply;`, { ...deps, stoppedReplies, turnStart: () => ({}), store: { ...deps.store as object, botByThread: () => ({}), appendMessage: (_threadId: string, row: Omit<Message, "id" | "at">) => (deps.pushMessage as (row: Omit<Message, "id" | "at">) => Message)(row) } });
  let reply: SettledReply | undefined;
  return {
    messages,
    patches,
    reply: () => reply?.text,
    peerReplyComm,
    feed(event: RuntimeEvent) {
      if (event.threadId !== threadId) return;
      stoppedReply.observe(event, () => (event.type === "turn.completed" && !event.ok ? "failed" : undefined));
      if (isText(event)) compile(`switch (event.type) { ${textRow.getText(parsed)} }`, { ...deps, event });
      if (event.type === "turn.completed") {
        reply = compile(`${settled.getText(parsed)}\nreturn settledReply;`, { ...deps, stoppedAtLine, event, cut: event.ok ? undefined : "failed" });
        compile(settle.getText(parsed), { ...deps, event });
      }
    },
    shown: () => messages.filter((message) => message.kind === "text" && isShownMessage(message)).map((message) => message.text),
  };
}

it("keeps the picture a short version shows", () => {
  const home = testHome();
  const attachmentsDir = join(home, "attachments");
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aB9sAAAAASUVORK5CYII=", "base64");
  const source = join(home, "result.png");
  writeFileSync(source, bytes);
  const threadId = "summary-picture";
  const view = chat(threadId, (reply) => captureReplyPictures(reply, { baseDir: home, roots: [home], attachmentsDir }));
  const text = "See [result](result.png) here.";
  view.feed({ threadId, turnId: "turn", provider: "claude", createdAt: new Date().toISOString(), type: "item.completed", itemType: "assistant_text", eventId: "reply", text, summarized: true });
  expect(view.shown()).toEqual([text]);
  const saved = view.messages[0]?.pictures?.["result.png"];
  expect(saved).toMatch(/^[a-f0-9]{40}\.png$/);
  writeFileSync(source, "replacement");
  expect(readFileSync(join(attachmentsDir, saved!))).toEqual(bytes);
});

describe("a turn's commentary after its final answer", () => {
  let instance: ProviderInstance | undefined;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CODEX, 0o755);
    chmodSync(FAKE_CLAUDE, 0o755);
  });

  afterEach(async () => {
    delete process.env.FAKE_CODEX_MESSAGES;
    delete process.env.FAKE_CLAUDE_MODE;
    await instance?.dispose();
    instance = undefined;
  });

  const run = async (threadId: string) => {
    const recorder = recordEvents(instance!.adapter);
    await instance!.adapter.sendTurn({ threadId, text: "that's a lot of bugs, right?" });
    await recorder.until((e) => e.type === "turn.completed");
    recorder.stop();
    return recorder.events;
  };
  const codexTurn = async (threadId: string, messages: Array<{ text: string; phase: string }>) => {
    process.env.FAKE_CODEX_MESSAGES = JSON.stringify(messages);
    instance = await CodexDriver.create({ instanceId: "codex-test", displayName: "Codex", environment: {}, enabled: true, config: { cli: FAKE_CODEX, fullAuto: false } });
    return run(threadId);
  };
  const commentary = "Several incidents may share one cause; I'll check what remains.";
  const final = "13 review entries do not mean 13 bugs.";

  const command = '::browser-complete{title="Checked the mailbox"}';
  const template = '::artifact-template{title="Two {plans}" id="a"}';
  it.each([
    [`First\r\n${command}\nLast`, "First\r\nLast"],
    [`First\r\u2028${command}\n> Example`, "First\r\u2028> Example"],
    [`<user1>Answer\n</user1>${command}`, "Answer\n"],
    [`<user1>x\r</user1>\n${command}`, "x\r"],
    [`x\r<user1></user1>\nText\n${command}`, "x\r\nText"],
    [`<user1><user2>${command}</user2></user1>`, ""],
    ['A\n::name{title="<user1>hey</user1>"}\nB', "A\nB"],
  ])("agrees at every stream split of %j", (text, expected) => {
    for (let cut = 1; cut < text.length; cut++) {
      const stream = new CodexMessageStream();
      const draft = stream.push(text.slice(0, cut)) + stream.push(text.slice(cut));
      const final = stream.finish(text);
      expect(unwrapUserTags(draft + final.delta)).toBe(expected);
      expect(unwrapUserTags(final.text)).toBe(expected);
    }
  });

  it("keeps app commands out of the inspector's turn records", async () => {
    const threadId = "t-inspect";
    const fixture = join(testHome(), "turn.json");
    writeFileSync(fixture, JSON.stringify([
      { type: "event_msg", payload: { type: "task_complete", last_agent_message: command } },
      { method: "turn/completed", params: { turn: { status: "completed", items: [{ type: "agentMessage", text: template }] } } },
    ]));
    instance = await CodexDriver.create({
      instanceId: "codex-test", displayName: "Codex", enabled: true, config: { cli: FAKE_CODEX, fullAuto: false },
      environment: { FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_TOOL_FIXTURE: fixture, FAKE_CODEX_MESSAGES: "[]" },
    });
    await run(threadId);
    expect(readFileSync(join(NATIVE_DIR, threadId + ".ndjson"), "utf8")).not.toMatch(/::browser-complete|::artifact-template/);
  });

  it.each([
    ["only a command", command, ""],
    ["inside the answer", `First\r\n  ${command} \r\n${template}\r\nLast`, "First\r\nLast"],
    ["end of the answer", `답장했어요.\n::other_card2{}`, "답장했어요."],
    ["quote and code", ["> " + command, "~~~~", template, "~~~", command, "~~~~", "", "    " + template, "", command].join("\n"),
      ["> " + command, "~~~~", template, "~~~", command, "~~~~", "", "    " + template, ""].join("\n")],
    ["ordinary text", `Look at ${command}\n${template} is an example.\n::incomplete{`, `Look at ${command}\n${template} is an example.\n::incomplete{`],
    ["two examples", `${command} or ${template}`, `${command} or ${template}`],
    ["line separators", `First\u2028${command}\u2029Last`, "First\u2028Last"],
    ["trailing space", command + "\u00a0", ""],
    ["leading space", "\u00a0ABC", "\u00a0ABC"],
    ["continued quote", `> Example\n${command}`, `> Example\n${command}`],
    ["code in a footnote", `Details[^1]\n\n[^1]: ~~~\n    ${command}\n    ~~~`, `Details[^1]\n\n[^1]: ~~~\n    ${command}\n    ~~~`],
    ["wrapped command", `<user1>${command}</user1>`, ""],
    ["wrapped rows", `<user2>\n${command}\n</user2>`, ""],
    ["wrapped answer", `<user3>\n${command}\nDone</user3>`, "<user3>\nDone</user3>"],
  ])("keeps app commands out of the stream, chat and collected reply (%s)", async (_label, text, expected) => {
    const threadId = "t-command";
    const fixture = join(testHome(), "commands.json");
    const frames = (id: string, phase: string, text: string) => [
      ...Array.from(text, delta => ({ method: "item/agentMessage/delta", params: { itemId: id, delta } })),
      { method: "item/completed", params: { item: { type: "agentMessage", id, phase, text } } },
    ];
    writeFileSync(fixture, JSON.stringify([...frames("c", "commentary", command), ...frames("a", "final_answer", text)]));
    instance = await CodexDriver.create({
      instanceId: "codex-test", displayName: "Codex", enabled: true, config: { cli: FAKE_CODEX, fullAuto: false },
      environment: { FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_TOOL_FIXTURE: fixture, FAKE_CODEX_MESSAGES: "[]" },
    });
    const events = await run(threadId);
    const view = chat(threadId);
    view.messages.push({ role: "user", kind: "text", id: "u", at: 1, text: command, steered: true });
    const collector = ownTurnReply(() => false);
    const replies: string[] = [];
    for (const event of events) {
      view.feed(event);
      const step = collector.fold(event);
      if (step && step !== "completed") replies.push(step.text);
    }
    const deltas = events.flatMap(e => e.type === "content.delta" && e.streamKind === "assistant_text" ? [e.delta] : []);
    expect(deltas.join("")).toBe(expected);
    expect(deltas).not.toContain("");
    expect(events.filter(isText).map(e => e.text)).toEqual(expected ? [expected] : []);
    expect(view.shown()).toEqual([command, ...replies]);
    expect(replies).toEqual(expected ? [expected] : []);
  });

  it("skips a command-only final and streams the next unstreamed answer once", async () => {
    const events = await codexTurn("t-cards", [
      { text: commentary, phase: "commentary" }, { text: command, phase: "final_answer" },
      { text: template + "\n" + final, phase: "final_answer" },
    ]);
    expect(events.flatMap(e => e.type === "content.delta" ? [e.delta] : [])).toEqual([commentary, final]);
    expect(events.filter(isText).map(e => e.text)).toEqual([commentary, final]);
    expect(readFileSync(join(NATIVE_DIR, "t-cards.ndjson"), "utf8")).not.toContain("::browser-complete");
  });

  it("leaves an unrelated empty completion out of another provider's stream", async () => {
    const threadId = "t-local-deltas";
    const fixture = join(testHome(), "deltas.json");
    writeFileSync(fixture, JSON.stringify([
      { method: "item/agentMessage/delta", params: { itemId: "a", delta: "Hello" } },
      { method: "item/completed", params: { item: { type: "agentMessage", id: "b", text: "" } } },
      { method: "item/completed", params: { item: { type: "agentMessage", id: "a", text: "Hello" } } },
    ]));
    instance = await CodexDriver.create({
      instanceId: "codex-test", displayName: "Codex", enabled: true, config: { cli: FAKE_CODEX, fullAuto: false },
      environment: { FAKE_CODEX_MODE: "bench-quiet", FAKE_CODEX_TOOL_FIXTURE: fixture, FAKE_CODEX_MESSAGES: "[]" },
    });
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId, model: "custom::demo", text: "Hello?" });
    await recorder.until(e => e.type === "turn.completed");
    expect(recorder.events.flatMap(e => e.type === "content.delta" ? [e.delta] : [])).toEqual(["Hello"]);
  });

  it("leaves a different provider using the same driver alone", async () => {
    const threadId = "t-local";
    instance = await CodexDriver.create({
      instanceId: "codex-test", displayName: "Codex", enabled: true, config: { cli: FAKE_CODEX, fullAuto: false },
      environment: { FAKE_CODEX_MODE: "steer", FAKE_CODEX_MESSAGES: JSON.stringify([{ text: command, phase: "final_answer" }]) },
    });
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId, model: "custom::demo", text: "Example?" });
    await recorder.until(e => e.type === "content.delta");
    await instance.adapter.steer!(threadId, "Another", undefined, { fromUser: true });
    await recorder.until(e => e.type === "turn.completed");
    expect(recorder.events.flatMap(e => e.type === "content.delta" ? [e.delta] : [])).toEqual(["working", "Another"]);
    expect(recorder.events.filter(isText).map(e => e.text)).toEqual(["working", command]);
  });

  it.each(["direct", "queued", "folded", "late", "steer", "retry", "foreign", "failed", "stale", "interrupted", "revoked", "unphased", "typed", "other call", "automated"])("binds only an isolated completed voice turn (%s)", async mode => {
    const threadId = "thread";
    const input: SendTurnInput = { threadId, text: "private prompt" };
    const ask: Message = {
      id: "ask", role: "user", kind: "text", at: 1, sendId: mode === "other call" ? "other-1234567890" : "openai-1234567890", text: "How many?",
      call: mode === "typed" ? undefined : { id: "c-0123456789ab", order: true }, queueId: mode === "queued" ? "queue" : undefined,
    };
    const bot = { id: "bot", threadId };
    const bind = required(find(parsed, node => ts.isIfStatement(node) && node.expression.getText(parsed).startsWith("!lane && !webhook && !joining")), "voice binding");
    compile(bind.getText(parsed), {
      input, bot, userMessage: ask, initialText: ask.text, bindVoiceTurn, turnStartedByUser,
      opts: ask.queueId ? { userMessage: ask, excludeMessageIds: [ask.id] }
        : { call: ask.call, sendId: ask.sendId, automationSource: mode === "automated" ? "manual" : undefined },
      lane: false, webhook: false, joining: false, waitClaim: undefined, folded: mode === "folded" ? ["extra"] : [], late: mode === "late" ? ["extra"] : [],
      mailParts: [], paneNoteIds: [], ownsSend: () => true, voiceTrial: () => true, teamReports: { member: () => mode !== "revoked" },
    });
    const fixture = join(testHome(), "notifications.json");
    const native = { threadId: "codex-thread-1", turnId: "native-turn-1" };
    const text = (id: string, phase: string, text: string) => ({
      method: "item/completed", params: { ...native, item: { id, phase: mode === "unphased" ? undefined : phase, text, type: "agentMessage" } },
    });
    writeFileSync(fixture, JSON.stringify([
      text("c", "commentary", commentary), text("p", "partial_answer", "private partial"),
      text("f", "final_answer", final), text("k", "final_answer", "아니요."),
      ...(mode === "retry" ? [{ method: "error", params: { ...native, willRetry: true, error: { message: "retry" } } }] : []),
      { method: "turn/completed", params: { threadId: native.threadId,
        turn: { id: mode === "foreign" ? "other" : native.turnId, status: mode === "failed" ? "failed" : "completed" } } },
    ]));
    instance = await CodexDriver.create({ instanceId: "codex-test", displayName: "Codex", enabled: true,
      environment: { FAKE_CODEX_TOOL_FIXTURE: fixture, FAKE_CODEX_MODE: mode === "steer" ? "steer" : "bench-quiet" },
      config: { cli: FAKE_CODEX, fullAuto: false } });
    const recorder = recordEvents(instance.adapter);
    const { turnId } = await instance.adapter.sendTurn(input);
    if (mode === "steer") {
      await recorder.until(e => e.type === "content.delta");
      expect(await instance.adapter.steer!(threadId, "another question")).toBe(true);
    }
    const event = await recorder.until(e => e.type === "turn.completed");
    recorder.stop();
    expect(JSON.stringify(event)).not.toMatch(/private|openai-|How many/);
    const view = chat(threadId);
    view.messages.push(ask);
    for (const e of recorder.events) view.feed({ ...e });
    const sent: VoiceAnswer[] = [];
    const finish = required(find(clause("turn.completed"), node => ts.isIfStatement(node) && node.expression.getText(parsed).startsWith("event[voiceTurn]")), "voice completion");
    compile(finish.getText(parsed), {
      event, voiceTurn, voiceAnswer, origin: undefined, member: undefined, superseded: false, interrupted: mode === "interrupted",
      staleTurnEvent: () => mode === "stale", turnRows: view.messages.slice(1), broadcast: (frame: VoiceAnswer) => sent.push(frame),
      store: { bot: () => bot, groupByThread: () => undefined, activePath: () => view.messages },
    });
    expect(sent).toEqual(mode === "direct" || mode === "queued" ? [{
      kind: "voice.answer", botId: bot.id, threadId, turnId, callId: ask.call!.id,
      sendId: ask.sendId, questionId: ask.id, answerIds: ["message-3", "message-4"],
      answerHash: createHash("sha256").update(JSON.stringify([ask.sendId, final, "아니요."])).digest("hex"),
    }] : []);
  });

  it("keeps every line where it was written once the turn completes", async () => {
    const events = await codexTurn("t-final", [{ text: commentary, phase: "commentary" }, { text: final, phase: "final_answer" }]);
    const view = chat("t-final");
    for (const event of events.filter((e) => e.type !== "turn.completed")) view.feed(event);
    expect(view.shown()).toEqual([commentary, final]);
    view.feed(events.find((e) => e.type === "turn.completed")!);
    expect(view.shown()).toEqual([commentary, final]);
    expect(view.patches).toEqual([]);
  });

  it.each(["before", "after"])("keeps a repeated phrase across a person's line saved %s the first piece", async order => {
    const threadId = "t-repeat";
    const view = chat(threadId);
    const line = () => view.messages.push({ id: "winter", at: 1, role: "user", kind: "text", text: "Winter", steered: true });
    const events = await codexTurn(threadId, [{ text: "Maple", phase: "commentary" }, { text: "Maple", phase: "final_answer" }]);
    if (order === "before") line();
    for (const event of events) {
      if (isText(event) && event.phase === "commentary") {
        view.feed(order === "before" ? Object.assign(event, { beforeLine: true }) : event);
        if (order === "after") line();
      } else view.feed(event);
    }
    // a half cut by the line stands once, in the message that begins with it
    expect(view.shown().filter(text => text === "Maple")).toHaveLength(order === "before" ? 1 : 2);
  });

  it.each([true, false])("shows a half once when the message that begins with it is never finished (turn ok %s)", (ok) => {
    const threadId = "t-begun";
    const view = chat(threadId);
    const feed = (event: object) => view.feed({ threadId, turnId: "turn", provider: "codex", createdAt: new Date().toISOString(), eventId: crypto.randomUUID(), ...event } as RuntimeEvent);
    feed({ type: "item.completed", itemType: "assistant_text", text: "Maple groves", phase: "commentary", beforeLine: true });
    feed({ type: "content.delta", streamKind: "assistant_text", itemId: "next", delta: "Maple groves grow" });
    feed({ type: "turn.completed", ok });
    expect(view.shown()).toEqual(["Maple groves grow"]);
  });

  it.each([true, false].flatMap((ok) => [
    [ok, "at once", "", "", { text: "Maple groves", stopped: true }],
    [ok, "in the same message", "half", " grow", { text: "Maple groves grow", stopped: true, replyTurnId: "turn" }],
    [ok, "in the next message", "next", "On Friday", { text: "On Friday", stopped: true, replyTurnId: "turn" }],
  ] as const))("counts one stopped reply and no finished one when the turn ends after a line (ok %s), %s", (ok, _when, itemId, next, last) => {
    const view = chat("t-cut");
    const feed = (event: object) => view.feed({ threadId: "t-cut", turnId: "turn", provider: "codex", createdAt: new Date().toISOString(), eventId: crypto.randomUUID(), ...event } as RuntimeEvent);
    feed({ type: "content.delta", streamKind: "assistant_text", itemId: "half", delta: "Maple groves" });
    feed({ type: "item.completed", itemType: "assistant_text", itemId: "half", text: "Maple groves", phase: "commentary", beforeLine: true });
    if (next) feed({ type: "content.delta", streamKind: "assistant_text", itemId, delta: next });
    feed({ type: "turn.completed", ok });
    expect(view.reply()).toBeUndefined();
    expect(view.messages.at(-1)).toMatchObject(last);
    expect(view.messages.filter((row) => row.stopped)).toHaveLength(1);
    expect(newReplies(view.messages, [...view.messages.keys()])).toBe(1);
  });

  it("keeps a commentary-only turn's rows", async () => {
    const events = await codexTurn("t-commentary", [{ text: commentary, phase: "commentary" }, { text: "Still checking.", phase: "commentary" }]);
    expect(events.filter(isText).map((e) => e.phase)).toEqual(["commentary", "commentary"]);
    const view = chat("t-commentary");
    for (const event of events) view.feed(event);
    expect(view.shown()).toEqual([commentary, "Still checking."]);
    expect(view.patches).toEqual([]);
  });

  it("keeps the one-line answer to a message sent mid-turn, whichever way it reached the bot", async () => {
    const recorded = JSON.parse(readFileSync(new URL("../test/fixtures/recorded/codex/steer-reply-commentary.json", import.meta.url), "utf8"));
    const items: Array<{ text: string; phase: string }> = recorded.reply.events.map((event: { params: { item: { text: string; phase: string } } }) => event.params.item);
    expect(items.map((item) => item.phase)).toEqual(["commentary", "commentary", "final_answer"]);
    const said = [items[0].text, recorded.stamp.steer, items[1].text, items[2].text];
    for (const [threadId, receipt] of [
      ["t-steer", {}],
      ["t-typed", { sendId: "send", queueId: "receipt", steerRead: true }],
      ["t-folded", { sendId: "send", queueId: "queue-1" }],
    ] as const) {
      const events = await codexTurn(threadId, items);
      const view = chat(threadId);
      const [first, ...rest] = events.filter(isText);
      view.feed(first);
      view.messages.push({ id: "user-b", at: 1, role: "user", kind: "text", text: recorded.stamp.steer, steered: true, ...receipt });
      for (const event of rest) view.feed(event);
      view.feed(events.find((e) => e.type === "turn.completed")!);
      expect(view.shown(), threadId).toEqual(said);
      await instance?.dispose();
      instance = undefined;
    }
  });

  it("gives a peer turn's Reply-to stamp to the final, not the commentary", async () => {
    const events = await codexTurn("t-peer", [{ text: commentary, phase: "commentary" }, { text: final, phase: "final_answer" }]);
    const view = chat("t-peer");
    const comm = { groupId: "peer-room", withBotId: "caller", withName: "Caller", withColor: "blue", peer: "reply" } as const;
    view.peerReplyComm.set("t-peer", comm);
    const unwatch = watchPeerTurn("t-peer");
    for (const event of events) view.feed(event);
    unwatch();
    expect(view.messages.map((message) => message.comm)).toEqual([undefined, comm]);
  });

  const added = (text: string, step: TurnReplyStep) => step && step !== "completed" ? `${step.replace ? "" : text}\n${step.text}` : text;

  it("folds a collected reply to the final answer", async () => {
    const events = await codexTurn("t-room", [{ text: commentary, phase: "commentary" }, { text: final, phase: "final_answer" }]);
    const reply = ownTurnReply(() => false);
    expect(events.reduce((text, e) => added(text, reply.fold(e)), "")).toBe(`\n${final}`);
  });

  it("keeps partial answers in chat and the collected reply after the final answer", async () => {
    const partial = "@Reviewer, check the first finding.";
    const events = await codexTurn("t-partial", [
      { text: commentary, phase: "commentary" },
      { text: partial, phase: "partial_answer" },
      { text: "Still checking.", phase: "commentary" },
      { text: final, phase: "final_answer" },
    ]);
    const view = chat("t-partial");
    const reply = ownTurnReply(() => false);
    let replyText = "";
    for (const e of events) {
      view.feed(e);
      replyText = added(replyText, reply.fold(e));
    }
    expect(view.shown()).toEqual([commentary, partial, "Still checking.", final]);
    expect(replyText).toBe(`\n${partial}\n${final}`);
  });

  it("keeps the short version of a long note where it was written", async () => {
    process.env.FAKE_CLAUDE_MODE = "narration-only";
    instance = await ClaudeDriver.create({ instanceId: "claude-test", displayName: "Claude", environment: {}, enabled: true, config: { cli: FAKE_CLAUDE, permissionMode: "acceptEdits" } });
    const events = await run("t-claude");
    const texts = events.filter(isText);
    expect(texts.map(({ text, summarized }) => ({ text, summarized }))).toEqual([{ text: "only a summary", summarized: true }, { text: "final answer" }]);
    expect(texts.some((e) => "phase" in e)).toBe(false);
    const view = chat("t-claude");
    for (const event of events) view.feed(event);
    expect(view.shown()).toEqual(["only a summary", "final answer"]);
    expect(view.messages.map((row) => row.replySource)).toEqual(["summary", "answer"]);
    expect(view.patches).toEqual([]);
    const reply = ownTurnReply(() => false);
    expect(events.map((event) => reply.fold(event)).filter(Boolean)).toEqual([
      { text: "[Engine summary] only a summary" },
      { text: "final answer" },
      "completed",
    ]);
  });
});

describe("a final answer that restates a text from before a tool call", () => {
  const first = [
    "**TLDR: The cleanup is fully live, and part 1 has its new sound for you to hear.**",
    "- **Cleanup:** the last 2 steps went live overnight (01:01 and 07:31). I checked the live app after each one and everything passed.",
    "- **Part 1 sound:** rebuilt the same way as parts 2 and 3: [p1-sound.mp4](C:\\work\\p1-sound.mp4)",
  ].join("\n");
  const restatement = [
    "**TLDR: The cleanup is fully live, and part 1's new sound is ready for you to listen to.**",
    "- **Cleanup:** the last 2 steps went live overnight, at 01:01 and 07:31. I checked the live app after each one and both passed.",
    "- **Part 1's sound** is rebuilt the same way as parts 2 and 3: [p1-sound.mp4](C:\\work\\p1-sound.mp4)",
    "",
    "Your one question (2:10, the stair climb) is in your box.",
  ].join("\n");
  const scratch = mkdtempSync(join(tmpdir(), "restate-"));
  const env: Record<string, string> = {};
  let instance: ProviderInstance | undefined;

  beforeEach(() => {
    ensureDirs();
    for (const cli of [FAKE_CLAUDE, FAKE_CODEX, FAKE_ACP, FAKE_AGY, FAKE_MSP]) chmodSync(cli, 0o755);
  });

  afterEach(async () => {
    for (const key of Object.keys(env)) delete process.env[key];
    await instance?.dispose();
    instance = undefined;
  });

  const set = (values: Record<string, string>) => {
    Object.assign(env, values);
    Object.assign(process.env, values);
  };
  const run = async (created: ProviderInstance, threadId: string, text = "morning summary") => {
    instance = created;
    const recorder = recordEvents(created.adapter);
    await created.adapter.sendTurn({ threadId, text, model: "fake" });
    await recorder.until((e) => e.type === "turn.completed");
    recorder.stop();
    return recorder.events;
  };
  const settled = (threadId: string, events: RuntimeEvent[]) => {
    const view = chat(threadId);
    for (const event of events.filter((e) => e.type !== "turn.completed")) view.feed(event);
    const live = view.shown();
    view.feed(events.find((e) => e.type === "turn.completed")!);
    return { live, shown: view.shown(), patches: view.patches };
  };
  const base = { environment: {}, enabled: true } as const;

  const claude = async (final = restatement) => {
    const tool = (id: string, name: string, input: object) => ({ type: "tool_use", id, name, input });
    const result = (id: string, text: string) => ({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });
    const fixture = join(scratch, "claude.json");
    writeFileSync(fixture, JSON.stringify([
      { type: "assistant", message: { id: "msg-1", stop_reason: "tool_use", content: [{ type: "text", text: first }, tool("tu-1", "mcp__agents__ask_user", { question: "Does 2:10 sound OK?", choices: ["Sounds good", "Static"] })] } },
      result("tu-1", "Asked. Their answer will arrive as a new message."),
      { type: "assistant", message: { id: "msg-2", stop_reason: "tool_use", content: [tool("tu-2", "mcp__agents__update_task_state", { next_action: "wait for the 2:10 answer" })] } },
      result("tu-2", "Task record saved."),
      { type: "assistant", message: { id: "msg-3", stop_reason: "end_turn", content: [{ type: "text", text: final }] } },
      { type: "result", subtype: "success", is_error: false, result: final, total_cost_usd: 0 },
    ]));
    set({ FAKE_CLAUDE_REPLY_FIXTURE: fixture });
    return run(await ClaudeDriver.create({ ...base, instanceId: "claude-test", displayName: "Claude", config: { cli: FAKE_CLAUDE, permissionMode: "acceptEdits" } }), "t-claude");
  };
  const codex = async (phases: [string?, string?], final = restatement) => {
    set({ FAKE_CODEX_MESSAGES: JSON.stringify([{ text: first, ...(phases[0] ? { phase: phases[0] } : {}) }, { text: final, ...(phases[1] ? { phase: phases[1] } : {}) }]) });
    return run(await CodexDriver.create({ ...base, instanceId: "codex-test", displayName: "Codex", config: { cli: FAKE_CODEX, fullAuto: false } }), "t-codex");
  };
  const grok = async (final = restatement) => {
    const fixture = join(scratch, "acp.json");
    writeFileSync(fixture, JSON.stringify([
      { sessionUpdate: "agent_message_chunk", content: { text: first } },
      { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "ask_user" },
      { sessionUpdate: "tool_call_update", toolCallId: "tc-1", status: "completed" },
      { sessionUpdate: "agent_message_chunk", content: { text: final } },
    ]));
    set({ FAKE_ACP_TOOL_FIXTURE: fixture });
    return run(await GrokAgentDriver.create({ ...base, instanceId: "grok-test", displayName: "Grok", config: { cli: FAKE_ACP, fullAuto: false } }), "t-grok");
  };
  const muse = async (final = restatement) => {
    const message = (id: string, text: string) => [
      { method: "item/started", params: { item: { id, kind: "agentMessage" } } },
      { method: "item/completed", params: { item: { id, kind: "agentMessage", text } } },
    ];
    set({
      META_API_KEY: "meta-key",
      FAKE_MSP_ITEMS: JSON.stringify([
        ...message("m-1", first),
        { method: "item/started", params: { item: { itemId: "tc-1", kind: "toolCall", tool: "ask_user", status: "inProgress" } } },
        { method: "item/completed", params: { item: { itemId: "tc-1", kind: "toolCall", status: "completed" } } },
      ]),
    });
    // echo-gated ends the turn with "echo: <prompt>", so the prompt is the final answer
    set({ FAKE_MSP_MODE: "echo-gated" });
    return run(await MspMuseAgentDriver.create({ ...base, instanceId: "muse-test", displayName: "Muse", config: { cli: FAKE_MSP, fullAuto: false } }), "t-muse", final);
  };
  const gemini = async (final = restatement) => {
    const conversation = "conv-restate";
    const step = (step_index: number, step_type: string, extra: object = {}) => ({ event: "step_update", conversation_id: conversation, step_update: { conversation_id: conversation, step_index, state: "DONE", step_type, ...extra } });
    set({
      FAKE_AGY_REPLAY: JSON.stringify([
        { event: "init", conversation_id: conversation, init: {} },
        step(1, "agent_response", { text_delta: first }),
        step(2, "tool", { tool_name: "ask_user", tool_info: { name: "ask_user", parameters: {} } }),
        step(3, "agent_response", { text_delta: final }),
        { event: "result", conversation_id: conversation, result: { conversation_id: conversation, status: "SUCCESS", response: `${first}${final}`, duration_seconds: 1, num_turns: 1 } },
      ]),
    });
    return run(await AntigravityDriver.create({ ...base, instanceId: "agy-test", displayName: "Gemini", config: { cli: FAKE_AGY, fullAuto: true } }), "t-gemini");
  };

  const final = restatement;

  it.each([
    ["Claude", claude],
    ["Codex", (text: string) => codex([], text)],
    ["Grok", grok],
    ["Muse", muse],
    ["Gemini", gemini],
  ] as const)("keeps Korean and emoji in %s replies arriving one byte at a time", async (_name, play) => {
    const spawn = procs.spawnCli;
    let bytes = 0;
    const split = vi.spyOn(procs, "spawnCli").mockImplementation((...args) => {
      const child = spawn(...args);
      const push = child.stdout.push.bind(child.stdout);
      child.stdout.push = (chunk, encoding) => {
        if (!Buffer.isBuffer(chunk)) return push(chunk, encoding);
        let ready = true;
        for (const byte of chunk) {
          bytes++;
          ready = push(Buffer.from([byte]));
        }
        return ready;
      };
      return child;
    });
    try {
      const text = "안녕하세요 🌱 한글과 👩‍💻 끝";
      const events = await play(text);
      expect(bytes).toBeGreaterThan(Buffer.byteLength(text));
      expect(events.filter(isText).at(-1)?.text).toContain(text);
    } finally {
      split.mockRestore();
    }
  });

  it("shows the Claude turn's final answer once it completes", async () => {
    const events = await claude();
    expect(events.filter(isText).map((e) => e.text)).toEqual([first, final]);
    const { live, shown, patches } = settled("t-claude", events);
    expect(live).toEqual([first, final]);
    expect(shown).toEqual([final]);
    expect(patches).toEqual([{ summarized: true, restated: true }]);
  });

  it("shows a short version once when the final says it again", async () => {
    const [note, answer, ...rest] = await claude();
    const view = chat("t-claude");
    const events = [note, answer, ...rest];
    for (const event of events) view.feed(isText(event) && event.text === first ? { ...event, summarized: true } : event);
    expect(view.shown()).toEqual([final]);
  });

  it("shows the line answering a steer once when the final restates it", async () => {
    const events = await claude();
    const view = chat("t-claude");
    view.messages.push({ id: "user-b", at: 1, role: "user", kind: "text", text: "how did it go?", steered: true });
    for (const event of events) view.feed(event);
    expect(view.shown()).toEqual(["how did it go?", final]);
  });

  it.each([
    ["Codex with phases", () => codex(["commentary", "final_answer"]), "t-codex"],
    ["Codex without phases", () => codex([]), "t-codex"],
    ["Grok", grok, "t-grok"],
    ["Muse", muse, "t-muse"],
  ] as const)("shows %s one final answer", async (_engine, play, threadId) => {
    const events = await play();
    const texts = events.filter(isText).map((e) => e.text);
    expect(texts).toEqual([first, expect.stringContaining(final)]);
    expect(settled(threadId, events).shown).toEqual([texts[1]]);
  });

  it("shows Gemini one row, since agy sends the turn's text as one response", async () => {
    const events = await gemini();
    expect(events.filter(isText)).toHaveLength(1);
    expect(settled("t-gemini", events).shown).toHaveLength(1);
  });

  it("drops the Gemini step a later step restates from its one row", async () => {
    expect(settled("t-gemini", await gemini()).shown).toEqual([final]);
  });
});
