import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { promisify } from "node:util";

import { createReceipts } from "./receipts.mjs";

const draft = {
  threadId: "thread 1", messageId: "message 1", text: "  첫 줄\r\nsecond line  ",
  engine: "codex", model: "gpt-5.4", mode: "queue", effort: "medium",
};

const reply = { runId: "run 1", delivery: "started" };

function fresh(t) {
  const root = mkdtempSync(resolve(".omb-scratch/T3-RECEIPTS-1214.test-"));
  t.after(() => rmSync(root, { recursive: true }));
  return root;
}

test("a lost reply leaves the original draft and no second dispatch after reopen", t => {
  const root = fresh(t);
  const first = createReceipts({ root });
  const { key, state } = first.reserve(draft);
  assert.equal(state, "new");
  assert.ok(key);
  first.close();

  const next = createReceipts({ root });
  try {
    assert.deepEqual(next.reserve(draft), { key, state: "uncertain" });
    assert.deepEqual(next.pending(draft.threadId), [{ ...draft, key }]);
  } finally {
    next.close();
  }
});

test("legacy receipts replay without guessing a native owner and new bindings are immutable", t => {
  const root = fresh(t);
  const db = new DatabaseSync(join(root, "receipts.sqlite"));
  db.exec(`CREATE TABLE receipts (threadId TEXT, messageId TEXT, key TEXT UNIQUE, payload TEXT,
    runId TEXT, delivery TEXT, PRIMARY KEY (threadId, messageId)) STRICT`);
  const { threadId, messageId, ...data } = draft;
  db.prepare("INSERT INTO receipts VALUES (?, ?, ?, ?, ?, ?)")
    .run(threadId, messageId, "legacy", JSON.stringify(data), reply.runId, reply.delivery);
  db.close();
  const store = createReceipts({ root });
  try {
    const scope = { threadId, projectId: "project", t3ThreadId: "native", t3MessageId: "input" };
    assert.deepEqual(store.reserve(draft).receipt, reply);
    assert.equal(store.hasBinding(threadId), false);
    assert.equal(store.accepted(scope).size, 0);
    const { key } = store.reserve({ ...draft, messageId: "next" });
    store.accept(threadId, "next", key, reply, scope);
    assert.equal(store.hasBinding(threadId), true);
    assert.throws(() => store.accept(threadId, "next", key, reply, { ...scope, t3MessageId: "other" }), /Conflicting/);
    assert.throws(() => store.accepted({ ...scope, projectId: "other" }), /scope/);
    assert.throws(() => store.accepted({ ...scope, t3ThreadId: "other" }), /scope/);
    assert.equal(store.accepted(scope).get(reply.runId).messageId, "input");
  } finally {
    store.close();
  }
});

test("competing processes exit without closing after only one new reservation", async t => {
  const root = fresh(t);
  const entry = new URL("./receipts.mjs", import.meta.url).href;
  async function attempt() {
    const { stdout } = await promisify(execFile)(process.execPath, [
      "--permission", "--allow-fs-read=" + import.meta.dirname, "--allow-fs-read=" + dirname(root),
      "--allow-fs-read=" + resolve(import.meta.dirname, "../runtime/release.mjs"),
      "--allow-fs-write=" + root, "--input-type=module", "-e", `
        import { writeSync } from "node:fs";
        import { createReceipts } from "${entry}";
        const store = createReceipts({ root: process.cwd() });
        writeSync(1, JSON.stringify(store.reserve(${JSON.stringify(draft)})));
        process.exit(0);
      `,
    ], {
      cwd: root, windowsHide: true, timeout: 15000,
      env: { HOME: root, USERPROFILE: root, TMP: root, TEMP: root, APPDATA: root, LOCALAPPDATA: root,
        PATH: root, SystemRoot: process.env.SystemRoot },
    });
    return JSON.parse(stdout);
  }
  const attempts = await Promise.allSettled([attempt(), attempt()]);
  for (const result of attempts) if (result.status === "rejected") throw result.reason;
  const [a, b] = attempts.map(result => result.value);
  assert.deepEqual([a.state, b.state].sort(), ["new", "uncertain"]);
  assert.equal(a.key, b.key);
  const store = createReceipts({ root });
  try {
    assert.deepEqual(store.pending(draft.threadId), [{ ...draft, key: a.key }]);
    assert.deepEqual(store.reserve(draft), { key: a.key, state: "uncertain" });
  } finally {
    store.close();
  }
});

test("only an exact acknowledgement can resolve a reservation, even across connections", t => {
  const root = fresh(t);
  const first = createReceipts({ root });
  const second = createReceipts({ root });
  const { threadId, messageId } = draft;
  const { key } = first.reserve(draft);
  const accept = receipt => second.accept(threadId, messageId, key, receipt);
  try {
    assert.throws(() => first.accept(threadId, messageId, "wrong", reply), /Unmatched/);
    assert.throws(() => first.accept(threadId, "other", key, reply), /Unmatched/);
    assert.throws(() => accept({ ...reply, runId: " " }), /runId/);
    assert.throws(() => accept({ ...reply, delivery: "sent" }), /delivery/);
    assert.deepEqual(second.pending(threadId), [{ ...draft, key }]);
    const accepted = accept({ ...reply, extra: "ignored" });
    assert.ok(Object.isFrozen(accepted));
    assert.deepEqual(accepted, reply);
    assert.deepEqual(first.accept(threadId, messageId, key, reply), reply);
    assert.throws(() => accept({ ...reply, runId: "another" }), /Conflicting/);
    assert.throws(() => accept({ ...reply, delivery: "queued" }), /Conflicting/);
    assert.throws(() => first.reserve({ ...draft, text: "different" }), /Conflicting/);
    assert.deepEqual(first.pending(threadId), []);
  } finally {
    first.close();
    second.close();
  }

  const next = createReceipts({ root });
  try {
    const replay = next.reserve(draft);
    assert.ok(Object.isFrozen(replay.receipt));
    assert.deepEqual(replay, { key, state: "accepted", receipt: reply });
    assert.deepEqual(next.pending(threadId), []);
  } finally {
    next.close();
  }
});

test("opaque thread and message identities keep drafts and acknowledgements separate", t => {
  const root = fresh(t);
  const store = createReceipts({ root });
  const a = { ...draft, threadId: "../opaque/한 글", messageId: "a/b" };
  const b = { ...a, threadId: a.threadId + "/a", messageId: "b" };
  const c = { threadId: a.threadId, messageId: b.messageId, text: "next", engine: "acp", model: "scripted", mode: "steer" };
  try {
    const [ka, kb, kc] = [a, b, c].map(request => store.reserve(request).key);
    assert.equal(new Set([ka, kb, kc]).size, 3);
    assert.throws(() => store.accept(b.threadId, b.messageId, kc, reply), /Unmatched/);
    assert.deepEqual(store.pending("other"), []);
    assert.deepEqual(store.pending(a.threadId), [{ ...a, key: ka }, { ...c, key: kc }]);
    assert.deepEqual(store.pending(b.threadId), [{ ...b, key: kb }]);
    store.accept(a.threadId, a.messageId, ka, { ...reply, delivery: "queued" });
    store.accept(a.threadId, c.messageId, kc, { ...reply, delivery: "steered" });
    assert.deepEqual(store.pending(a.threadId), []);
    assert.deepEqual(store.pending(b.threadId), [{ ...b, key: kb }]);
    store.accept(b.threadId, b.messageId, kb, { ...reply, delivery: "restarted" });
  } finally {
    store.close();
  }
});

test("conflicts keep the original payload intact and invalid input never reserves", t => {
  const root = fresh(t);
  const store = createReceipts({ root });
  try {
    for (const bad of ["", "  ", null, 2, "id\0suffix", "\ud800"]) {
      assert.throws(() => store.reserve({ ...draft, threadId: bad }), /threadId/);
      assert.throws(() => store.reserve({ ...draft, messageId: bad }), /messageId/);
      assert.throws(() => store.pending(bad), /threadId/);
    }
    for (const patch of [{ text: "\n" }, { engine: "other" }, { model: "" }, { mode: "auto" }, { effort: {} }]) {
      assert.throws(() => store.reserve({ ...draft, ...patch }), /Invalid/);
    }
    const { key, state } = store.reserve(draft);
    assert.equal(state, "new");
    for (const patch of [{ text: draft.text.trim() }, { engine: "acp" }, { model: "gpt-5.5" },
      { mode: "steer" }, { effort: "high" }, { effort: undefined }]) {
      assert.throws(() => store.reserve({ ...draft, ...patch }), /Conflicting messageId/);
    }
    store.pending(draft.threadId)[0].text = "edited";
    assert.deepEqual(store.pending(draft.threadId), [{ ...draft, key }]);
  } finally {
    store.close();
  }
  store.close();
  assert.throws(() => store.reserve(draft), /closed/);
  assert.throws(() => store.pending(draft.threadId), /closed/);
});

test("rejects non-isolated roots, linked parents, files and journals", t => {
  const root = fresh(t);
  const target = fresh(t);
  for (const path of [".", process.cwd(), dirname(root), root + "/../" + basename(root)]) {
    assert.throws(() => createReceipts({ root: path }), /absolute|isolated/);
  }
  const link = join(root, "linked");
  const child = join(target, "child");
  mkdirSync(child);
  symlinkSync(target, link, "junction");
  try {
    assert.throws(() => createReceipts({ root: link }), /isolated|Linked/);
    assert.throws(() => createReceipts({ root: join(link, "child") }), /isolated|Linked/);
    assert.deepEqual(readdirSync(child), []);
  } finally {
    rmSync(link, { recursive: false });
  }

  const sentinel = join(target, "sentinel");
  writeFileSync(sentinel, "unchanged");
  for (const name of ["receipts.sqlite", "receipts.sqlite-journal", "receipts.sqlite-wal", "unrelated"]) {
    const path = join(root, name);
    linkSync(sentinel, path);
    assert.throws(() => createReceipts({ root }), /Unsafe|Unexpected/);
    unlinkSync(path);
  }
  const store = createReceipts({ root });
  try {
    linkSync(sentinel, join(root, "receipts.sqlite-journal"));
    assert.throws(() => store.reserve(draft), /Unsafe/);
    assert.equal(readFileSync(sentinel, "utf8"), "unchanged");
  } finally {
    store.close();
  }
});

test("an unrelated SQLite database cannot become a receipt store", t => {
  const root = fresh(t);
  const path = join(root, "receipts.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE unrelated (id TEXT)");
  db.close();
  const before = readFileSync(path);
  assert.throws(() => createReceipts({ root }), /Unexpected receipts database/);
  assert.deepEqual(readFileSync(path), before);
});
