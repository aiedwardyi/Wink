import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { withSystemChanges } from "../turn-context.ts";
import { toldInstructions } from "./told.mjs";

const base = "keep\n".repeat(100) + "one";
const changed = base.slice(0, -3) + "two";
const update = withSystemChanges("", base, changed, Infinity);
const empty = { text: "", fresh: false };
function open(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  return { db, ledger: toldInstructions(db) };
}

test("a new chat without a system slot sends the shorter of a change and the whole brief", t => {
  const { ledger } = open(t);
  assert.deepEqual(ledger.next("c", base, "chat"), { text: base, fresh: true });
  ledger.ended("chat", true);
  assert.deepEqual(ledger.next("c", base, "chat"), empty);
  ledger.ended("chat", true);
  assert.deepEqual(ledger.next("c", changed, "chat"), { text: update, fresh: false });
  ledger.ended("chat", true);
  assert.deepEqual(ledger.next("c", "short", "chat"), { text: "short", fresh: false });
  ledger.ended("chat", true);
  ledger.compacted("c");
  assert.deepEqual(ledger.next("c", "short", "chat"), { text: "short", fresh: true });
  ledger.ended("chat", true);
  assert.deepEqual(ledger.next("new", "short", "chat"), { text: "short", fresh: true });
});

test("resume keeps delivered changes until compaction activates the replacement base", t => {
  const { db, ledger } = open(t);
  ledger.begin("temp", base, true, false);
  ledger.moved("temp", "thread");
  assert.deepEqual(ledger.next("thread", base, "chat"), { text: "", fresh: true });
  ledger.ended("chat", true);
  assert.deepEqual(db.prepare("SELECT * FROM told").all().map(row => ({ ...row })),
    [{ conversation: "thread", hash: createHash("sha256").update(base).digest("hex") }]);
  ledger.begin("thread", changed, false, false);
  assert.equal(ledger.next("thread", changed, "chat").text, update);
  ledger.ended("chat", true);
  ledger.compacted("thread");
  assert.deepEqual(ledger.next("thread", changed, "chat"), { text: "", fresh: true });
  ledger.ended("chat", true);
  assert.deepEqual(toldInstructions(db).next("thread", changed, "chat"), empty);
});

test("a replaced system prompt overrides older changes once, even on a failed turn", t => {
  const { db, ledger } = open(t);
  const warning = "[Wink instructions update - your system prompt is current. It wins over every earlier update in this chat.]";
  ledger.begin("session", base, true, true);
  assert.equal(ledger.next("session", base, "chat").text, "");
  ledger.ended("chat", true);
  ledger.begin("session", changed, false, true);
  assert.equal(ledger.next("session", changed, "chat").text, warning);
  ledger.ended("chat", false);
  assert.equal(ledger.next("session", changed, "chat").text, warning);
  ledger.ended("chat", true);
  const reopened = toldInstructions(db);
  reopened.begin("session", changed, false, true);
  assert.deepEqual(reopened.next("session", changed, "chat"), empty);
  reopened.begin("unknown", changed, false, true);
  assert.equal(reopened.next("unknown", changed, "other").text, warning);
});

test("a late finish cannot commit or roll back a newer pickup in the same conversation", t => {
  const { ledger, db } = open(t);
  ledger.next("c", base, "chat", "A");
  assert.deepEqual(ledger.next("c", changed, "chat", "B"), { text: changed, fresh: true });
  ledger.ended("chat", true, "A");
  assert.deepEqual(toldInstructions(db).next("c", changed, "chat"), { text: changed, fresh: true });
  ledger.ended("chat", false, "A");
  assert.deepEqual(ledger.next("c", changed, "chat", "B"), empty);
  ledger.ended("chat", true, "B");
  assert.deepEqual(toldInstructions(db).next("c", changed, "chat"), empty);
});

test("failed turns undo all steers, and compaction during a turn survives a restart", t => {
  const { db, ledger } = open(t);
  ledger.next("c", base, "chat");
  ledger.next("c", changed, "chat");
  ledger.ended("chat", false);
  assert.deepEqual(ledger.next("c", base, "chat"), { text: base, fresh: true });
  ledger.ended("chat", true);
  ledger.next("c", changed, "chat");
  ledger.ended("chat", false);
  assert.equal(ledger.next("c", changed, "chat").text, update);
  ledger.compacted("c");
  ledger.ended("chat", true);
  assert.deepEqual(toldInstructions(db).next("c", changed, "chat"), { text: changed, fresh: true });
});
