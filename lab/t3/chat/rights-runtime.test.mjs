import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createChat } from "../../../server/t3/chat.mjs";
import { threadStarts } from "../../../server/t3/starts.mjs";
import { hostCatalog } from "../live/host-catalog.mjs";
import { startServer } from "../runtime/host.mjs";
import { scratch } from "../runtime/release.mjs";
import { session } from "../runtime/session.mjs";

test("native mode follows the saved bot and an owner can finish a decision on another page", { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(scratch, "rights-"));
  const host = await startServer(join(root, "trial"), { browser: true });
  let chat, tools, native;
  try {
    const instances = await hostCatalog(host);
    tools = await session(host);
    const bot = { id: "a", threadId: "home", name: "Sample", cwd: host.cwd, autoApprove: true,
      modelSelection: { instanceId: "codex", model: "gpt-5.4" } };
    const frames = [];
    let connected = true, stopped, depth;
    const helperModes = new Map();
    const starts = threadStarts(bot, { started(_bot, _id, _source, event, _model, mode) { helperModes.set(event.turnId, mode); }, settled() {},
      unanswered(_, id) { stopped = starts.interrupt(chat, id); } }, {
      emit(frame, page) { frames.push({ frame, page }); }, connected: () => connected,
    });
    const open = () => createChat({ root, bot, host: { ...host, instances, providers: instances,
      prepare: async (instructions, text) => ({ text: text || instructions.split("\n").at(-1) }) }, lookup: () => bot, pin() {}, context: () => "",
      tools: { bind(id, _bot, _thread, incoming) { native = id; depth = incoming; } }, rights: starts.rights, emit: starts.emit });
    const mode = async () => (await tools.call("t3_thread_configure", { threadId: native })).runtimeMode;
    const turns = async () => (await readFile(join(root, "trial", "fixture.ndjson"), "utf8"))
      .trim().split("\n").map(line => JSON.parse(line)).filter(row => row.method === "turn/start");
    const send = (sendId, text) => starts.send(chat, { threadId: "home", sendId, text }, "desktop");
    const wait = async check => {
      for (let i = 0; i < 300 && !check(); i++) await delay(30);
      assert.ok(check());
    };
    chat = await open();
    for (const [sendId, source] of [["first"], ["routine", { automationSource: "routine" }],
      ["wake", { unattended: true }], ["report", { cardContinuation: true }], ["peer-auto", { commsDepth: 1 }]]) {
      await starts.send(chat, { threadId: "home", sendId, text: "Hello" }, "desktop", source);
      await wait(() => !chat.snapshot().bots[0].busy);
      const turn = (await turns()).at(-1);
      assert.deepEqual(turn.sandboxPolicy, { type: "dangerFullAccess" }, sendId);
      assert.deepEqual(turn.approvalPolicy, { granular: { mcp_elicitations: true,
        request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false } });
      assert.equal(await mode(), "full-access");
      assert.equal(helperModes.get(sendId), "full-access");
    }
    assert.equal((await turns()).length, 5);
    await send("hold", "hold");
    await wait(() => frames.some(({ frame }) => frame.event?.turnId === "hold" && frame.event.type === "content.delta"));
    const queued = await starts.send(chat, { threadId: "home", sendId: "pending", text: "Later", deliver: "after" }, "desktop");
    assert.equal(queued.queued, true);
    await chat.stop("hold", { threadId: "home" }, false, "desktop");
    assert.equal(chat.snapshot().bots[0].busy, false);
    await chat.close();
    bot.autoApprove = false;
    chat = await open();
    await send("second", "Check approval.");
    assert.equal(await mode(), "approval-required");
    const request = () => frames.find(({ frame }) => frame.event?.type === "request.opened");
    await wait(request);
    assert.deepEqual((await turns()).at(-1).sandboxPolicy, { type: "readOnly" });
    assert.equal((await turns()).at(-1).approvalPolicy, "untrusted");
    assert.equal(helperModes.get("second"), "approval-required");
    assert.equal(request().page, undefined);
    const replay = [];
    chat.replay(frame => replay.push(frame), starts.requester("phone"));
    const { requestId } = request().frame.event;
    assert.ok(replay.some(frame => frame.event?.requestId === requestId));
    const reply = () => chat.respond(starts.requester("phone"), { requestId, behavior: "deny" });
    await reply();
    await assert.rejects(reply);
    await wait(() => !chat.snapshot().bots[0].busy);
    await send("question", "question");
    const question = () => chat.snapshot("phone").bots[0].messages.find(row => row.card?.subtitle === "Continue?");
    await wait(question);
    const answer = () => chat.respond(starts.requester("phone"), {
      requestId: question().card.requestId, behavior: "answer", message: "Yes",
    });
    await answer();
    await assert.rejects(answer);
    await wait(() => !chat.snapshot().bots[0].busy);
    assert.ok(question().card.answered);
    bot.autoApprove = true;
    await send("queue-owner", "question");
    const pending = () => chat.snapshot("phone").bots[0].messages.find(row => row.card?.subtitle === "Continue?" && !row.card.answered);
    await wait(pending);
    const later = await starts.send(chat, { threadId: "home", sendId: "queue-ask", text: "Later", deliver: "after" }, "desktop");
    assert.equal(later.queued, true);
    bot.autoApprove = false;
    await chat.refreshRights();
    await chat.respond(starts.requester("phone"), { requestId: pending().card.requestId, behavior: "answer", message: "Yes" });
    await wait(() => !chat.snapshot().bots[0].busy);
    assert.equal((await turns()).at(-1).approvalPolicy, "untrusted");
    assert.equal(helperModes.get("queue-ask"), "approval-required");
    connected = false;
    const result = Promise.withResolvers();
    await starts.send(chat, { threadId: "home", sendId: "peer", text: "Check approval." },
      undefined, { commsDepth: 1 }, result.resolve);
    await wait(() => stopped);
    assert.equal(await stopped, true);
    assert.equal((await result.promise).replied, false);
    assert.equal(depth, 1);
    assert.equal(await mode(), "approval-required");
  } finally {
    try { await chat?.close(); } finally {
      try { await tools?.close(); } finally { await host.close(); }
    }
  }
});
