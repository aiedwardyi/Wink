import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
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
    const starts = threadStarts(bot, { started() {}, settled() {},
      unanswered(_, id) { stopped = starts.interrupt(chat, id); } }, {
      emit(frame, page) { frames.push({ frame, page }); }, connected: () => connected,
    });
    const open = () => createChat({ root, bot, host: { ...host, instances, providers: instances,
      prepare: async (instructions, text) => ({ text: text || instructions.split("\n").at(-1) }) }, lookup: () => bot, pin() {}, context: () => "",
      tools: { bind(id, _bot, _thread, incoming) { native = id; depth = incoming; } }, rights: starts.rights, emit: starts.emit });
    const mode = async () => (await tools.call("t3_thread_configure", { threadId: native })).runtimeMode;
    const send = (sendId, text) => starts.send(chat, { threadId: "home", sendId, text }, "desktop");
    const wait = async check => {
      for (let i = 0; i < 300 && !check(); i++) await delay(30);
      assert.ok(check());
    };
    chat = await open();
    await send("first", "Hello");
    await wait(() => !chat.snapshot().bots[0].busy);
    assert.equal(await mode(), "auto");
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
    connected = false;
    bot.autoApprove = true;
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
