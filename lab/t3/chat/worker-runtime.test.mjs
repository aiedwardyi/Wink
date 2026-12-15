import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createChat } from "../../../server/t3/chat.mjs";
import { hostCatalog } from "../live/host-catalog.mjs";
import { startServer } from "../runtime/host.mjs";
import { scratch } from "../runtime/release.mjs";
import { session } from "../runtime/session.mjs";
import { subscribe } from "../runtime/subscribe.mjs";

// Use T3's real delegation and delivery path with the isolated scripted provider.
async function delegate(host, threadId) {
  const tools = await session(host);
  const streams = await subscribe(host, assert.fail);
  const signal = AbortSignal.timeout(15000);
  try {
    const { thread } = await tools.call("t3_thread_read", { threadId, limit: 1 });
    const projection = await streams.watch(threadId, () => {});
    const { run: parent } = projection.read(thread.latestRunId);
    const socket = host.access.rpc();
    try {
      socket.binaryType = "arraybuffer";
      await once(socket, "open", { signal });
      const response = once(socket, "message", { signal });
      socket.send(JSON.stringify({ _tag: "Request", id: "1", tag: "orchestration.dispatchCommand", headers: [],
        payload: { type: "delegated_task.request", commandId: randomUUID(), parentThreadId: threadId,
          parentRunId: parent.id, parentNodeId: parent.rootNodeId, task: "Check the layout.", title: "Designer",
          modelSelection: parent.modelSelection, runtimeMode: "approval-required", interactionMode: "default",
          completionWake: "always", createdBy: "agent", creationSource: "mcp" } }));
      const [packet] = await response;
      assert.equal(JSON.parse(Buffer.from(packet.data).toString()).exit._tag, "Success");
    } finally {
      socket.close();
    }
  } finally {
    streams.close();
    await tools.close();
  }
}

test("a T3 child wakes its parent and keeps one result across chat reopen", { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(scratch, "worker-chat-"));
  const host = await startServer(join(root, "host"), { browser: true });
  let chat, native;
  t.after(async () => {
    try { await chat?.close(); } finally { await host.close(); }
  });
  const instances = await hostCatalog(host);
  const bot = { id: "bot", threadId: "chat", name: "Wink", cwd: host.cwd, modelSelection: { instanceId: "codex", model: "gpt-5.4" } };
  const frames = [];
  const open = () => createChat({
    root, bot, host: { ...host, instances, providers: instances, prepare: async (_, text) => ({ text }) },
    lookup: () => bot, pin() {}, context: () => "", tools: { bind(id) { native = id; } },
    emit: frame => frames.push(structuredClone(frame)),
  });
  chat = await open();
  await chat.send({ threadId: "chat", sendId: "ask", text: "hold" }, "local");
  const signal = AbortSignal.timeout(25000);
  while (!frames.some(frame => frame.event?.type === "content.delta")) await delay(25, null, { signal });
  await delegate(host, native);
  while (chat.snapshot().bots[0].busy) await delay(25, null, { signal });
  const { messages } = chat.snapshot().bots[0];
  assert.equal(messages.filter(row => row.role === "user").length, 1);
  assert.match(messages.at(-1).text, /reply Check the layout\./);
  assert.deepEqual(messages.filter(row => row.helper).map(row => row.helper.state), ["done"]);
  assert.equal(messages.find(row => row.helper).helper.result, "reply Check the layout.");
  await chat.close();
  chat = undefined;
  chat = await open();
  assert.deepEqual(chat.snapshot().bots[0].messages, JSON.parse(JSON.stringify(messages)));
});
