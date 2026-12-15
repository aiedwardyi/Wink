import assert from "node:assert/strict";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { stopForChat } from "../runtime/control.mjs";
import { scratch } from "../runtime/release.mjs";
import { createDrafts } from "./drafts.mjs";

const owner = { sessionId: "trial", clientId: "phone", threadId: "thread" };
const desktop = { ...owner, clientId: "desktop" };
const receipt = { sendId: "a", runId: "run-1" };
const first = { ...receipt, delivery: "queued", text: "  keep this draft\n" };

const second = { sendId: "b", runId: "run-2" };
const next = { ...second, delivery: "queued", text: first.text };
const foreign = [desktop, { ...owner, sessionId: "other" }, { ...owner, threadId: "other" }];

function setup(t) {
  const root = mkdtempSync(join(scratch, "T3-DRAFTS-1214."));
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(root, { recursive: true });
  });
  return () => {
    const store = createDrafts({ root });
    stores.push(store);
    return store;
  };
}

test("a lost Stop response leaves the offline sender's draft for reload", t => {
  const open = setup(t);
  const chat = open();
  chat.register(owner, first);
  assert.deepEqual(chat.recover(owner), []);
  assert.equal(chat.confirmCancelled(owner, [receipt]), undefined);
  assert.deepEqual(chat.recover(desktop), []);
  chat.close();

  const restarted = open();
  const [draft] = restarted.recover(owner);
  assert.deepEqual(draft, { ...receipt, id: draft.id, text: first.text });
  assert.deepEqual(restarted.acknowledge(desktop, [draft.id]), []);
  assert.deepEqual(restarted.recover(owner), [draft]);
  assert.deepEqual(restarted.acknowledge(owner, [draft.id]), [draft.id]);
  assert.deepEqual(restarted.recover(owner), []);
});

test("a quoted draft keeps its target after a restart", t => {
  const open = setup(t);
  const chat = open();
  chat.register(owner, { ...first, replyToId: "answer" });
  chat.confirmCancelled(owner, [receipt]);
  chat.close();
  const [draft] = open().recover(owner);
  assert.deepEqual(draft, { ...receipt, id: draft.id, text: first.text, replyToId: "answer" });
});

test("only exact owner, thread, run and send matches can restore or consume a draft", t => {
  const chat = setup(t)();
  chat.confirmCancelled(owner, [receipt]);
  chat.register(owner, first);
  chat.register(owner, next);
  chat.confirmCancelled(owner, []);
  chat.confirmCancelled(owner, [{ ...receipt, runId: second.runId }, { ...receipt, sendId: "unknown" }]);
  for (const scope of foreign) chat.confirmCancelled(scope, [receipt]);
  assert.deepEqual(chat.recover(owner), []);

  chat.confirmCancelled(owner, [receipt]);
  const [draft] = chat.recover(owner);
  for (const scope of foreign) {
    assert.deepEqual(chat.recover(scope), []);
    assert.deepEqual(chat.acknowledge(scope, [draft.id]), []);
  }
  assert.deepEqual(chat.acknowledge(owner, [first.sendId]), []);
  assert.deepEqual(chat.recover(owner), [draft]);
});

test("each client recovers only its own confirmed rows in a shared thread", t => {
  const open = setup(t);
  const chat = open();
  const other = { ...desktop, sessionId: "another-session" };
  chat.register(owner, first);
  chat.register(other, { ...next, text: "different" });
  for (const scope of [other, owner]) chat.confirmCancelled(scope, [receipt, second]);
  chat.close();

  const restart = open();
  assert.deepEqual(restart.recover(owner).map(row => row.text), [first.text]);
  assert.deepEqual(restart.recover(other).map(row => row.text), ["different"]);
  assert.deepEqual(restart.recover(desktop), []);
});

test("the same text sent twice stays separate and in queue order through replays and partial acknowledgment", t => {
  const open = setup(t);
  const chat = open();
  chat.register(owner, first);
  chat.register(owner, next);
  chat.confirmCancelled(owner, [second, receipt, second]);
  const drafts = chat.recover(owner);
  assert.deepEqual(drafts.map(draft => draft.sendId), ["a", "b"]);
  const [a, b] = drafts;
  assert.notEqual(a.id, b.id);
  assert.deepEqual(chat.acknowledge(owner, [a.id, a.id]), [a.id]);
  chat.close();

  const restart = open();
  restart.register(owner, first);
  restart.register(owner, next);
  restart.confirmCancelled(owner, [receipt, second]);
  assert.deepEqual(restart.recover(owner), [b]);
  assert.deepEqual(restart.acknowledge(owner, [a.id]), []);
});

test("two connections recovering the same item share one ID and only one claim wins", t => {
  const open = setup(t);
  const a = open();
  const b = open();
  a.register(owner, first);
  b.confirmCancelled(owner, [receipt]);
  const [left] = a.recover(owner);
  a.confirmCancelled(owner, [receipt]);
  const [right] = b.recover(owner);
  assert.deepEqual(left, right);
  assert.deepEqual(b.acknowledge(owner, [right.id]), [right.id]);
  assert.deepEqual(a.acknowledge(owner, [left.id]), []);
  assert.deepEqual(a.recover(owner), []);
});

test("a delivery before or after cancellation retires the draft even across a late queue receipt", t => {
  const open = setup(t);
  const chat = open();
  chat.register(owner, { ...first, delivery: "delivered" });
  chat.register(owner, next);
  chat.confirmCancelled(owner, [receipt, second]);
  const [pending] = chat.recover(owner);
  assert.equal(pending.sendId, next.sendId);
  chat.register(owner, { ...next, delivery: "delivered" });
  assert.deepEqual(chat.acknowledge(owner, [pending.id]), []);
  chat.close();

  const restart = open();
  restart.register(owner, first);
  restart.register(owner, next);
  restart.confirmCancelled(owner, [receipt, second]);
  assert.deepEqual(restart.recover(owner), []);
});

test("a duplicate ID cannot replace the original owner, run or body", t => {
  const chat = setup(t)();
  chat.register(owner, first);
  assert.throws(() => chat.register(desktop, first), /Conflicting/);
  for (const change of [{ text: "new" }, { runId: "different" }, { sendId: "changed" }]) {
    assert.throws(() => chat.register(owner, { ...first, ...change }), /Conflicting/);
  }
  chat.confirmCancelled(owner, [receipt]);
  assert.equal(chat.recover(owner)[0].text, first.text);
});

test("missing identifiers, malformed batches and raw projection states fail closed", t => {
  const chat = setup(t)();
  for (const change of [{ sessionId: "" }, { threadId: 4 }, { clientId: "bad\0id" }]) {
    assert.throws(() => chat.register({ ...owner, ...change }, first));
    assert.throws(() => chat.recover({ ...owner, ...change }));
  }
  for (const change of [{ text: " " }, { delivery: "started" }, { runId: undefined }, { sendId: "a/b" }]) {
    assert.throws(() => chat.register(owner, { ...first, ...change }));
  }
  chat.register(owner, first);
  for (const invalid of [undefined, "a", ["a"], [receipt, {}], [{ ...receipt, status: "cancelled" }]]) {
    assert.throws(() => chat.confirmCancelled(owner, invalid));
    assert.deepEqual(chat.recover(owner), []);
  }
  chat.confirmCancelled(owner, [receipt]);
  const [draft] = chat.recover(owner);
  assert.throws(() => chat.acknowledge(owner, [draft.id, null]));
  assert.deepEqual(chat.recover(owner), [draft]);
});

test("Stop on another client restores only the cancellation confirmed by the control adapter", async t => {
  const chat = setup(t)();
  chat.register(owner, first);
  chat.register(desktop, next);
  const target = { threadId: owner.threadId, runId: "active", messageId: "current" };
  const runs = new Map([[target.runId, { winkId: target.messageId }]]);
  const pending = [first, next].map(({ runId, sendId }) => {
    runs.set(runId, { delivery: "queued", winkId: sendId, messageId: "native-" + sendId });
    return { runId, messageId: sendId };
  });
  const cancelled = new Set();
  const projection = {
    async through() {},
    read(id) {
      return { run: { id, threadId: "native", userMessageId: runs.get(id).messageId,
        queueHeld: true, status: cancelled.has(id) ? "cancelled" : "queued" } };
    },
  };
  const thread = { id: "native", winkId: target.threadId, runs, projection };
  const ids = await stopForChat(thread, target, pending, async (_, runId, type) => {
    if (type === "queued-run.cancel") {
      cancelled.add(runId);
      if (runId === next.runId) throw new Error("promoted to steer");
    }
    return 1;
  });
  for (const [scope, pair] of [[owner, receipt], [desktop, second]]) {
    chat.confirmCancelled(scope, ids.includes(pair.sendId) ? [pair] : []);
  }
  assert.deepEqual(chat.recover(desktop), []);
  assert.deepEqual(chat.recover(owner).map(item => item.sendId), [first.sendId]);
});

test("storage refuses an unscoped root or linked database and journal", t => {
  assert.throws(() => createDrafts({ root: scratch }), /workspace/);
  assert.throws(() => createDrafts({ root: "." }), /workspace/);
  const root = mkdtempSync(join(scratch, "T3-DRAFTS-1214."));
  t.after(() => rmSync(root, { recursive: true }));
  const file = join(root, "fixture");
  writeFileSync(file, "synthetic");
  linkSync(file, join(root, "drafts.sqlite-journal"));
  assert.throws(() => createDrafts({ root }), /Linked/);
  linkSync(file, join(root, "drafts.sqlite"));
  assert.throws(() => createDrafts({ root }), /Linked/);
});
