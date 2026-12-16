import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { registerBranches } from "../../lab/t3/chat/branches.ts";
import { createResume } from "../../lab/t3/live/resume.mjs";
import { threadProjection } from "../../lab/t3/runtime/projection.mjs";
import { chatBranch } from "../chat-branches.mjs";
import { chatFolder } from "./history.ts";
import { nativeMessageId } from "./screen-turns.mjs";

test("a page reply without a send receipt forks its completed run and merges once to its parent", async t => {
  const root = mkdtempSync(join(tmpdir(), "chat-fork-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parent = { threadId: "parent", projectId: "p", t3ThreadId: "native" };
  const dir = chatFolder(root, parent.threadId);
  mkdirSync(dir, { recursive: true });
  const registry = createResume({ root: dir, dataDir: root });
  registry.bind(parent);
  registry.close();
  const bot = { id: "bot", tasks: [{ threadId: "parent" }], threadId: "parent" };
  const store = { bot: () => bot, activeTask: () => bot.tasks.at(-1), saveBots() {},
    createTask() { const task = { threadId: "child" }; bot.tasks.push(task); return task; } };
  const calls = [];
  async function act(action, messageId) {
    const request = Readable.from([JSON.stringify({ action, threadId: bot.threadId, messageId })]);
    const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    await chatBranch(request, res, bot.id, root, store, () => new Set());
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.threadId;
  }
  for (const id of ["native", "new"]) {
    const projection = threadProjection(id);
    const answer = { id: "a", threadId: id, runId: "run", type: "assistant_message", status: "completed", messageId: "answer" };
    projection.update([{ kind: "snapshot", snapshotSequence: 1, projection: { thread: { id },
      runs: [{ id: "run", threadId: id, status: "completed" }], attempts: [], nodes: [], providerTurns: [], turnItems: [answer] } }]);
    const point = nativeMessageId(answer);
    const messages = [{ role: "user", kind: "text", text: "Question" }, { id: point, role: "bot", kind: "text", text: "Answer" }];
    const unregister = registerBranches(root, () => ({ ...bot, messages, modelSelection: { instanceId: "test", model: "test" } }),
      async (thread, match, target) => {
        calls.push([thread, projection.replyRun(match)?.id, target]);
        return { projectId: "p", t3ThreadId: "new" };
      });
    t.after(unregister);
    if (id === "native") {
      bot.threadId = await act("fork", point);
      assert.equal(bot.threadId, "child");
      assert.equal(bot.tasks[1].forkedFrom.messageId, point);
    } else {
      assert.equal(await act("merge"), "parent");
      assert.equal(await act("merge"), "parent");
    }
  }
  assert.deepEqual(calls, [["parent", "run", undefined], ["child", "run", parent]]);
});

test("a reply started by the chat forks its own completed run without a visible prompt", async t => {
  const root = mkdtempSync(join(tmpdir(), "chat-auto-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const task = { threadId: "parent" };
  const bot = { id: "bot", tasks: [task], threadId: task.threadId, modelSelection: { instanceId: "test", model: "test" },
    messages: [{ id: "saved-reply", role: "bot", kind: "text", text: "Checked the calendar" }] };
  const store = { bot: () => bot, activeTask: () => task, saveBots() {}, createTask: () => ({ threadId: "child" }) };
  let selected;
  t.after(registerBranches(root, () => bot, async (_, match) => {
    selected = ["other", "automatic"].filter(messageId => match({ threadId: "native", messageId }));
    return { projectId: "p", t3ThreadId: "new" };
  }, id => id === "saved-reply" ? "automatic" : undefined));
  const request = Readable.from([JSON.stringify({ action: "fork", threadId: task.threadId, messageId: "saved-reply" })]);
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
  await chatBranch(request, res, bot.id, root, store, () => new Set());
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(selected, ["automatic"]);
});
