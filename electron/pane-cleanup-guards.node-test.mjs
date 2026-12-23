import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempDir } from "../server/testing/cleanup.ts";
import { processInUse } from "./pane-cleanup-procs.mjs";
import { scratchRepoReason } from "./pane-cleanup-scratch.mjs";

// Cleanup works with long paths, and TEMP can be a short alias such as C:\Users\RUNNER~1.
const scratchRoot = fs.realpathSync.native(process.env.ORBIT_SCRATCH || os.tmpdir());
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
const realGit = (cwd, args) => Promise.resolve(git(cwd, ...args));

function fakeRun({ cwdLines = "", fileLines = "" } = {}) {
  return { run: async () => (cwdLines + fileLines).replaceAll("\n", "\0") };
}

test("C3: a process working inside the checkout is in use; one outside is not", async () => {
  const root = path.join(scratchRoot, "checkout");
  assert.equal(await processInUse([root], fakeRun({ cwdLines: `n${path.join(root, "sub")}\n` })), "inUse");
  assert.equal(await processInUse([root], fakeRun({ fileLines: `n${path.join(root, "open.txt")}\n` })), "inUse");
  assert.equal(await processInUse([root], fakeRun({ cwdLines: "n/other/place\n", fileLines: "" })), null);
  assert.equal(await processInUse([root], fakeRun({ cwdLines: `n${root}-sibling\n` })), null);
});

test("C3: a missing lsof without procfs is unknown, never a free pass", async () => {
  const missing = async () => { throw Object.assign(new Error("no lsof"), { code: "ENOENT" }); };
  assert.equal(await processInUse([path.join(scratchRoot, "checkout")], { run: missing, platform: "darwin" }), "unknown");
  const broken = async () => { throw new Error("lsof failed"); };
  assert.equal(await processInUse([path.join(scratchRoot, "checkout")], { run: broken }), "unknown");
});

function scratchFixture(t) {
  const home = fs.mkdtempSync(path.join(scratchRoot, "pane-guards-"));
  t.after(async () => removeTempDir(home));
  const scratch = path.join(home, "temp", "wink-X");
  fs.mkdirSync(scratch, { recursive: true });
  const norm = async (file) => path.resolve(file);
  return { home, scratch, norm, makeRepo: (dir, edit = false) => {
    fs.mkdirSync(dir, { recursive: true });
    git(dir, "init", "--quiet");
    git(dir, "config", "user.name", "Test");
    git(dir, "config", "user.email", "test@example.test");
    fs.writeFileSync(path.join(dir, "file"), "saved");
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "local");
    if (edit) fs.writeFileSync(path.join(dir, "file"), "unsaved");
  } };
}

test("C2 helper: plain scratch and an empty repo go; local commits and edits stay", async (t) => {
  const f = scratchFixture(t);
  assert.equal(await scratchRepoReason(f.scratch, { git: realGit, others: [], norm: f.norm }), null);
  const empty = path.join(f.scratch, "empty");
  fs.mkdirSync(empty);
  git(empty, "init", "--quiet");
  git(empty, "config", "user.name", "Test");
  git(empty, "config", "user.email", "test@example.test");
  assert.equal(await scratchRepoReason(f.scratch, { git: realGit, others: [], norm: f.norm }), null);
  f.makeRepo(path.join(f.scratch, "committed"));
  assert.equal(await scratchRepoReason(f.scratch, { git: realGit, others: [], norm: f.norm }), "unpushed");
  f.makeRepo(path.join(f.scratch, "dirty"), true);
  assert.equal(await scratchRepoReason(f.scratch, { git: realGit, others: [], norm: f.norm }), "dirty");
});

test("C2 helper: commits saved on a branch in another repo do not keep scratch", async (t) => {
  const f = scratchFixture(t);
  const main = path.join(f.home, "repo");
  fs.mkdirSync(main);
  git(main, "init", "--quiet");
  git(main, "config", "user.name", "Test");
  git(main, "config", "user.email", "test@example.test");
  fs.writeFileSync(path.join(main, "file"), "saved");
  git(main, "add", ".");
  git(main, "commit", "--quiet", "-m", "fixture");
  const linked = path.join(f.scratch, "linked");
  git(main, "worktree", "add", "--quiet", "-b", "linked", linked);
  assert.equal(await scratchRepoReason(f.scratch, { git: realGit, others: [], norm: f.norm }), null);
});
