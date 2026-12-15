import assert from "node:assert/strict";
import test from "node:test";
import { contextMessage, createContext } from "../live/context.mjs";
import { permits } from "./native-commands.ts";
import { historyScope } from "./native-history.ts";
import { createPersona } from "./persona.ts";
import { shellScope } from "./shell-scope.ts";

const threadId = "test:b";
const runId = "run:thread:test%3Ab:ordinal:2";
const first = "run:thread:test%3Ab:ordinal:1";
const messageId = "input";
const instructions = "You are a personal bot in Wink.\n\nPrivate note";
const wrap = (text: string) => contextMessage({ instructions, text });
const ask = "  한국어 🪐\r\n" + contextMessage({ instructions: "Quoted example", text: "Finish\n " });

function command(payload: object) {
  return { _tag: "Request", id: "1", tag: "orchestration.dispatchCommand",
    payload: { threadId, commandId: "send", ...payload } };
}

function send(text = ask, extra: object = {}) {
  return command({ type: "message.dispatch", messageId, text, attachments: [], createdBy: "user",
    creationSource: "web", dispatchMode: { type: "queue_after_active" }, explicitQueue: true, ...extra });
}

function edit(text: string) {
  return command({ type: "queued-run.edit", commandId: "edit", runId, text,
    attachments: [], context: { version: 1, records: [] } });
}

const message = (text: string) => ({ id: messageId, threadId, runId, role: "user", text, streaming: false });
const item = (text: string) => ({ id: "turn-item", threadId, runId, type: "user_message", messageId,
  inputIntent: "turn_start", text });
const visible = (text: string) => ({ sourceThreadId: threadId, sourceItemId: "turn-item", item: item(text) });
const projection = (text: string) => ({ thread: { id: threadId }, messages: [message(text)],
  turnItems: [item(text)], visibleTurnItems: [visible(text)] });
const event = (type: string, payload: object) => ({ kind: "event", event: { type, threadId, payload } });
const chunk = (...values: object[]) => JSON.stringify({ _tag: "Chunk", requestId: "2", values });
const exit = (value: object) => JSON.stringify({ _tag: "Exit", requestId: "2", exit: { _tag: "Success", value } });

function socket(tag = "subscribeThread") {
  const scope = shellScope(threadId);
  scope.request({ _tag: "Request", id: "2", tag: "orchestration." + tag, payload: { threadId } });
  return scope;
}

test("native text reaches scoped identity and memory without changing the draft or dispatch options", async () => {
  const access = { ownerId: "owner", actorId: "owner", threadId, botId: "bot", groupId: undefined };
  const prepare = createContext({
    loadMembership: () => ({ ...access, allowed: true }),
    loadBot: () => ({ id: access.botId, ownerId: access.ownerId, name: "Editor" }),
    loadMemory: () => [{ ...access, text: "Private note" }],
  });
  const persona = createPersona(threadId, async text => contextMessage(await prepare({ ...access, text })));
  const packet = send(ask, { titleSeed: "Public title" });
  const draft = JSON.stringify(packet);
  assert.ok(permits(draft, threadId, () => {}));
  shellScope(threadId).request(packet);
  await persona.request(packet);
  const text = contextMessage(await prepare({ ...access, text: ask }));
  assert.match(text, /Editor.*Wink\.[\s\S]*Private note/);
  assert.deepEqual(packet, send(text, { titleSeed: "Public title" }));
  assert.equal(persona.response(chunk(event("message.updated", message(text)))),
    chunk(event("message.updated", message(ask))));
});

test("queued edits keep each version visible across reconnect, projection, detail and older history", async () => {
  const persona = createPersona(threadId, async text => wrap(text));
  const newer = "Edited\n" + ask;
  const packet = send();
  const change = edit(newer);
  assert.ok(permits(JSON.stringify(change), threadId, () => {}));
  await persona.request(packet);
  await persona.request(change);
  assert.deepEqual(change, edit(wrap(newer)));
  const updates = (before: string, after: string) => chunk(event("message.updated", message(before)),
    event("message.updated", message(after)), event("turn-item.updated", item(after)),
    event("turn-item.updated", { ...item(""), textOmitted: true }));
  const frame = persona.response(socket().response(Buffer.from(updates(wrap(ask), wrap(newer)))));
  assert.ok(Buffer.isBuffer(frame));
  assert.equal(frame.toString(), updates(ask, newer));
  const snapshot = (text: string) => chunk({ kind: "snapshot", projection: projection(text) });
  assert.equal(persona.response(socket().response(snapshot(wrap(newer)))), snapshot(newer));
  assert.equal(persona.response(socket("getThreadProjection").response(exit(projection(wrap(newer))))),
    exit(projection(newer)));
  assert.equal(persona.response(socket("getTurnItem").response(exit({ item: item(wrap(newer)) }))),
    exit({ item: item(newer) }));
  const page = (text: string) => ({ snapshotSequence: 7, items: [visible(text)],
    messages: [{ ...message(text), output: { threadId: "printed" } }],
    nextCursor: null, hasMoreHistory: false });
  const history = historyScope(threadId, async () => page(wrap(ask)));
  history.remember("older", []);
  const url = new URL("http://127.0.0.1/api/orchestration/threads/test%3Ab/history?cursor=older");
  assert.deepEqual(persona.history(await history.page(url)), page(ask));
});

test("Steer sends one prompt and Stop can quote the exact original correction", async () => {
  const persona = createPersona(threadId, async text => wrap(text));
  const mode = { dispatchMode: { type: "steer_active", targetRunId: first }, deliveryIntent: "steer" };
  const packet = send(ask, mode);
  assert.ok(permits(JSON.stringify(packet), threadId, () => {}));
  await persona.request(packet);
  assert.deepEqual(packet, send(wrap(ask), mode));
  const steer = (text: string) => chunk(event("turn-item.updated", { ...item(text), runId: first, inputIntent: "steer" }),
    event("turn-item.updated", { type: "system_notice", threadId, runId: first,
      title: "Steer delivery not confirmed", message: 'Resend it if needed: "' + text + '"' }));
  assert.equal(persona.response(socket().response(steer(wrap(ask)))), steer(ask));
});

test("socket retries share preparation, reject conflicts and never nest a prepared prompt", async () => {
  const calls: string[] = [];
  const persona = createPersona(threadId, async text => { calls.push(text); return wrap(text); });
  const packet = send();
  const retry = { ...send(), id: "9" };
  await Promise.all([persona.request(packet), persona.request(retry)]);
  await persona.request(packet);
  assert.deepEqual(packet, send(wrap(ask)));
  assert.deepEqual(retry, { ...packet, id: "9" });
  await assert.rejects(persona.request(send("changed")));
  await assert.rejects(persona.request(send("changed", { commandId: "other" })));
  await assert.rejects(persona.request(edit(wrap(ask))));
  await persona.request(edit(ask));
  assert.deepEqual(calls, [ask, ask]);
});

test("only assigned plain sends are prepared and unrelated frames retain their original bytes", async () => {
  let calls = 0;
  const persona = createPersona(threadId, async text => { calls++; return wrap(text); });
  for (const packet of [{ _tag: "Ack", requestId: "2" }, { ...send(), tag: "server.getConfig" },
    command({ type: "queued-message.promote-to-steer", queuedRunId: runId, targetRunId: first }),
    command({ type: "queued-run.cancel", runId }), send("/compact"), send("Continue where you left off.",
      { manualContinuationOfRunId: first, dispatchMode: { type: "start_immediately" } })]) {
    const before = structuredClone(packet);
    await persona.request(packet);
    assert.deepEqual(packet, before);
  }
  for (const packet of [send(ask, { threadId: "test:a" }), send(ask, { createdBy: "agent" }),
    send(ask, { attachments: [{}] }), send(ask, { senderThreadId: "test:a" }),
    send(ask, { dispatchMode: { type: "steer_active", targetRunId: "run:thread:test%3Aa:ordinal:1" } }),
    send(ask, { workspaceStrategy: { type: "root" } }),
    command({ ...edit(ask).payload, runId: "run:thread:test%3Aa:ordinal:2" }),
    command({ ...edit(ask).payload, context: { version: 1, records: [{}] } })]) {
    assert.ok(!permits(JSON.stringify(packet), threadId, () => {}));
    const before = structuredClone(packet);
    await assert.rejects(persona.request(packet));
    assert.deepEqual(packet, before);
  }
  assert.equal(calls, 0);
  await persona.request(send());
  const frame = Buffer.from(" " + chunk(event("message.updated", { ...message(ask), role: "assistant" }),
    { kind: "text-delta", target: "message", id: "reply", offset: 0, chunk: ask }));
  assert.equal(persona.response(frame), frame);
  assert.throws(() => persona.history({ messages: [{ ...message(wrap(ask)), threadId: "test:a" }] }));
  const update = (text: string) => chunk(event("message.updated", { ...message(text), threadId: "test:a" }));
  assert.equal(persona.response(socket().response(update(wrap(ask)))), update(ask));
});

test("preparation failures leave drafts intact, expose no notes and allow explicit retry", async () => {
  let allowed = false;
  const persona = createPersona(threadId, async text => {
    if (!allowed) throw new Error("Private note");
    return wrap(text);
  });
  const packet = send();
  await assert.rejects(persona.request(packet), error => error instanceof Error && !error.message.includes("Private"));
  assert.deepEqual(packet, send());
  allowed = true;
  await persona.request(packet);
  assert.deepEqual(packet, send(wrap(ask)));
  for (const result of [ask, wrap(ask.trim()), wrap(ask) + "extra", wrap(wrap(ask)), ""]) {
    const invalid = createPersona(threadId, async () => result);
    const change = edit(ask);
    await assert.rejects(invalid.request(change));
    assert.deepEqual(change, edit(ask));
  }
});

test("fresh notes on edits do not alter older requests or expose either context in an error", async () => {
  let note = instructions;
  const persona = createPersona(threadId, async text => contextMessage({ instructions: note, text }));
  const original = send("Before");
  await persona.request(original);
  note = "Different private note";
  const change = edit("After");
  await persona.request(change);
  const failure = (a: string, b: string) => JSON.stringify({ _tag: "Exit", requestId: "2",
    exit: { _tag: "Failure", cause: [{ _tag: "Die", defect: a + " -> " + b }] } });
  const after = contextMessage({ instructions: note, text: "After" });
  assert.deepEqual(change, edit(after));
  assert.equal(persona.response(failure(wrap("Before"), after)), failure("Before", "After"));
  assert.deepEqual(persona.history(projection(wrap("Before"))), projection("Before"));
  assert.deepEqual(persona.history(projection(after)), projection("After"));
});

test("an altered copy of a prepared message cannot leak into an editor or acquire a second context", async () => {
  const persona = createPersona(threadId, async text => wrap(text));
  await persona.request(send("Before"));
  const changed = wrap("Changed");
  const packet = edit(changed);
  await assert.rejects(persona.request(packet));
  assert.deepEqual(packet, edit(changed));
  assert.throws(() => persona.response(exit(projection(changed))));
  assert.throws(() => persona.history({ items: [visible(changed)] }));
  assert.throws(() => persona.response(chunk(event("turn-item.updated", {
    type: "system_notice", threadId, message: 'Resend it if needed: "' + changed + '"',
  }))));
  await persona.request(edit("Changed"));
  assert.equal(persona.response(exit(projection(changed))), exit(projection("Changed")));
});

test("a user can quote the complete instruction format without losing their own text", async () => {
  const persona = createPersona(threadId, async text => wrap(text));
  const literal = "Example\n" + wrap("quoted");
  const packet = send(literal);
  await persona.request(packet);
  assert.deepEqual(packet, send(wrap(literal)));
  assert.equal(persona.response(exit(projection(wrap(literal)))), exit(projection(literal)));
});

test("a second mount with the same IDs has its own preparation and retry state", async () => {
  const a = createPersona(threadId, async text => wrap(text));
  const b = createPersona(threadId, async () => { throw new Error("No access"); });
  await a.request(send());
  const packet = send();
  await assert.rejects(b.request(packet));
  assert.deepEqual(packet, send());
});

test("the full prepared message must fit the provider limit without truncation", async () => {
  const exact = "x".repeat(120_000 - wrap("").length);
  for (const make of [send, edit]) {
    const persona = createPersona(threadId, async text => wrap(text));
    for (const text of ["   ", "a\0b", "\ud800", exact + "x"]) {
      const packet = make(text);
      await assert.rejects(persona.request(packet));
      assert.deepEqual(packet, make(text));
    }
    const packet = make(exact);
    await persona.request(packet);
    assert.deepEqual(packet, make(wrap(exact)));
  }
});
