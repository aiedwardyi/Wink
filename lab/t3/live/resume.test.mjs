import assert from "node:assert/strict";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { createResume, resumeThread } from "./resume.mjs";

const binding = { threadId: "wink 1", projectId: "project", t3ThreadId: "native" };

function workspace(t) {
  const root = mkdtempSync(resolve(".omb-scratch/T3-RESUME-1214.test-"));
  t.after(() => rmSync(root, { recursive: true }));
  return root;
}

test("a bridge restart preserves one immutable native target and refuses a different history", async t => {
  const root = workspace(t);
  const first = createResume({ root });
  first.bind(binding);
  first.close();

  const registry = createResume({ root });
  try {
    assert.deepEqual(registry.lookup(binding.threadId), binding);
    registry.bind(binding);
    assert.throws(() => registry.bind({ ...binding, t3ThreadId: "another" }));
    assert.throws(() => registry.bind({ ...binding, threadId: "another" }));
    let watches = 0;
    await assert.rejects(resumeThread({
      ...binding, registry, streams: { watch() { watches++; } }, onChange() {},
      validate: async () => ({ threadId: "native", projectId: "old" }),
    }), /mismatch/);
    assert.equal(watches, 0);
  } finally {
    registry.close();
  }
});

test("two handles cannot reassign a target across projects or reuse a Wink ID", t => {
  const root = workspace(t);
  const a = createResume({ root });
  const b = createResume({ root });
  try {
    assert.equal(a.lookup(binding.threadId), undefined);
    a.bind(binding);
    assert.throws(() => b.bind({ ...binding, projectId: "other" }), /Conflicting/);
    assert.throws(() => b.bind({ ...binding, threadId: "other", projectId: "other" }), /Conflicting/);
    assert.deepEqual(b.lookup(binding.threadId), binding);
    assert.equal(b.lookup("other"), undefined);
    for (const value of ["", " ", " padded", "x\0suffix", "\ud800", 42, null, undefined]) {
      assert.throws(() => b.lookup(value), /Invalid/);
      for (const field of Object.keys(binding)) {
        assert.throws(() => a.bind({ ...binding, [field]: value }), /Invalid/);
      }
    }
  } finally {
    a.close();
    b.close();
  }
  a.close();
  assert.throws(() => a.lookup(binding.threadId));
});

test("rejects missing mappings, foreign projects and incomplete validation before watch", async t => {
  const registry = createResume({ root: workspace(t) });
  try {
    let watches = 0;
    const args = { ...binding, registry, streams: { watch() { watches++; } }, onChange() {},
      validate: () => ({ threadId: binding.t3ThreadId, projectId: binding.projectId,
        createdAt: new Date(0).toISOString(), latestRunId: null }) };
    await assert.rejects(resumeThread(args), /mapping/);
    registry.bind(binding);
    await assert.rejects(resumeThread({ ...args, projectId: "other" }), /mapping/);
    await assert.rejects(resumeThread({ ...args, validate: undefined }), /context/);
    for (const result of [undefined, true, {}, { threadId: "native", projectId: "project" },
      { threadId: "old", projectId: "project" }]) {
      await assert.rejects(resumeThread({ ...args, validate: () => result }), /mismatch/);
    }
    assert.equal(watches, 0);
    await assert.rejects(resumeThread(args), /Incomplete/);
  } finally {
    registry.close();
  }
});

test("rejects paths outside the lab and refuses linked, empty or foreign databases", t => {
  const root = workspace(t);
  for (const path of [".", resolve("."), resolve(".omb-scratch"), root + "/../other"]) {
    assert.throws(() => createResume({ root: path }), /isolated/);
  }
  const path = resolve(root, "resume.sqlite");
  writeFileSync(path, "");
  assert.throws(() => createResume({ root }), /Invalid/);
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE unrelated (id TEXT)");
  db.close();
  assert.throws(() => createResume({ root }), /schema/);
  linkSync(path, resolve(root, "alias"));
  assert.throws(() => createResume({ root }), /Invalid/);
});
