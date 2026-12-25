import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempDir } from "../server/testing/cleanup.ts";
import { createPaneCleanup } from "./pane-cleanup.mjs";

const DAY_MS = 86_400_000;
// Cleanup works with long paths, and TEMP can be a short alias such as C:\Users\RUNNER~1.
const scratchRoot = fs.realpathSync.native(os.tmpdir());
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();

function fixture(t) {
  const home = fs.mkdtempSync(path.join(scratchRoot, "pane-cleanup-race-"));
  assert.equal(path.dirname(home), scratchRoot);
  assert.equal(fs.lstatSync(home).isSymbolicLink(), false);
  const tempRoot = path.join(home, "temp");
  const worktreeRoot = path.join(home, "worktrees");
  const main = path.join(home, "repo");
  const target = path.join(worktreeRoot, "worker");
  const shared = path.join(home, "external");
  const host = path.join(worktreeRoot, "host");
  for (const dir of [tempRoot, worktreeRoot, main, shared, host, path.join(home, ".orbit")]) fs.mkdirSync(dir);
  git(main, "init", "--quiet");
  git(main, "config", "user.name", "Test");
  git(main, "config", "user.email", "test@example.test");
  fs.writeFileSync(path.join(main, "file"), "saved");
  fs.writeFileSync(path.join(main, ".gitignore"), "node_modules\n");
  git(main, "add", ".");
  git(main, "commit", "--quiet", "-m", "fixture");
  git(main, "update-ref", "refs/remotes/test/main", "HEAD");
  git(main, "worktree", "add", "--quiet", "-b", "worker", target);
  fs.symlinkSync(shared, path.join(target, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  const time = Date.now();
  const ledger = [{ id: "old", botId: "bot", repo: path.join(main, ".git"), label: "RACE", cwd: target, tempRoot, scratch: path.join(tempRoot, "wink-RACE"), scratchDone: true, openedAt: time, closedAt: time, keep: true }];
  fs.writeFileSync(path.join(home, ".orbit", "pane-ledger.json"), JSON.stringify(ledger));
  const panes = [];
  const pins = [];
  const warnings = [];
  const hooks = {};
  const cleanup = createPaneCleanup({ home, tempRoot, worktreeRoot, now: () => time + 4 * DAY_MS, pinned: () => { hooks.pinned?.(); return pins; }, warn: (error) => warnings.push(String(error)), schedule: () => ({}), cancel() {}, setPriority() {} });
  cleanup.start(() => panes);
  t.after(async () => { cleanup.dispose(); await cleanup.flush(); await removeTempDir(home); });
  const claim = (kind) => {
    const next = { id: "live", label: "LIVE", cwd: target, tempRoot };
    if (kind === "pane") panes.push(next);
    else if (kind === "pin") pins.push(target);
    else cleanup.opened(next);
  };
  return { home, main, target, host, worktreeRoot, warnings, hooks, cleanup, claim };
}

function armAfterBackup(t) {
  const state = { armed: false, fired: false };
  const cp = fsp.cp;
  t.mock.method(fsp, "cp", async (...args) => { const result = await cp(...args); state.armed = true; return result; });
  return state;
}

function onRootLstat(t, f, state, run) {
  const lstat = fsp.lstat;
  t.mock.method(fsp, "lstat", async (...args) => {
    const result = await lstat(...args);
    if (args[0] === f.worktreeRoot && state.armed && !state.fired) { state.fired = true; run(); }
    return result;
  });
}

for (const kind of ["pane", "pin"]) {
  test(`${kind} claiming a worktree during the first link scan keeps its junctions`, async (t) => {
    const f = fixture(t);
    const readdir = fsp.readdir;
    let claimed = false;
    t.mock.method(fsp, "readdir", async (...args) => {
      const result = await readdir(...args);
      if (args[0] === f.host && !claimed) { claimed = true; f.claim(kind); }
      return result;
    });
    await f.cleanup.sweep();
    assert.equal(claimed, true);
    assert.deepEqual(f.warnings, []);
    assert.equal(fs.existsSync(f.target), true);
    assert.equal(fs.existsSync(path.join(f.target, "node_modules")), true);
  });
}

for (const kind of ["pane", "pin", "ledger"]) {
  test(`${kind} claiming a worktree during the final link scan keeps it`, async (t) => {
    const f = fixture(t);
    const state = armAfterBackup(t);
    onRootLstat(t, f, state, () => f.claim(kind));
    await f.cleanup.sweep();
    assert.equal(state.fired, true);
    assert.deepEqual(f.warnings, []);
    assert.equal(fs.existsSync(f.target), true);
  });

  test(`${kind} claiming a worktree at the final pin check keeps it`, async (t) => {
    const f = fixture(t);
    const state = armAfterBackup(t);
    f.hooks.pinned = () => { if (state.armed && !state.fired) { state.fired = true; f.claim(kind); } };
    await f.cleanup.sweep();
    assert.equal(state.fired, true);
    assert.equal(fs.existsSync(f.target), true);
  });
}

test("worktree swapped for a junction to itself during the final link scan is not removed through it", async (t) => {
  const f = fixture(t);
  const state = armAfterBackup(t);
  const parked = path.join(f.home, "parked-worker");
  onRootLstat(t, f, state, () => {
    fs.renameSync(f.target, parked);
    fs.symlinkSync(parked, f.target, process.platform === "win32" ? "junction" : "dir");
  });
  await f.cleanup.sweep();
  assert.equal(state.fired, true);
  assert.equal(fs.existsSync(path.join(parked, "file")), true);
});

for (const redirect of [false, true]) {
  test(`a failed final realpath check ${redirect ? "keeps a worktree on the chain" : "allows an unrelated worktree to go"}`, { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
    const f = fixture(t);
    const state = armAfterBackup(t);
    const outside = path.join(f.home, "redirect");
    fs.symlinkSync(outside, path.join(f.host, "alias"), "junction");
    const realpath = fsp.realpath;
    t.mock.method(fsp, "realpath", async (file, ...args) => {
      if (state.armed && file === outside.toLowerCase()) {
        if (redirect && !state.fired) fs.symlinkSync(f.target, outside, "junction");
        state.fired = true;
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      return realpath(file, ...args);
    });
    await f.cleanup.sweep();
    assert.equal(state.fired, true);
    assert.equal(fs.existsSync(f.target), redirect);
    if (redirect) assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, ".orbit", "pane-ledger.json"), "utf8"))[0].kept, "linked");
    assert.deepEqual(f.warnings, []);
  });
}

for (const change of ["branch switch", "detach", "covered commit", "lock", "lost anchor", "new link", "replacement"]) {
  test(`${change} after moving dependencies aborts removal`, async (t) => {
    const f = fixture(t);
    const modules = path.join(f.target, "node_modules");
    fs.unlinkSync(modules);
    fs.mkdirSync(modules);
    fs.writeFileSync(path.join(modules, "pkg.js"), "dependency");
    const link = path.join(f.target, "late");
    if (change === "lost anchor") {
      git(f.target, "switch", "-q", "--detach");
      git(f.target, "commit", "-q", "--allow-empty", "-m", "saved");
      git(f.target, "update-ref", "refs/remotes/test/main", "HEAD");
    }
    let moved = false;
    const rename = fsp.rename;
    t.mock.method(fsp, "rename", async (from, to) => {
      await rename(from, to);
      if (path.resolve(from) !== modules) return;
      moved = true;
      if (change === "branch switch") git(f.target, "switch", "-q", "-c", "other");
      if (change === "detach") git(f.target, "switch", "-q", "--detach");
      if (change === "covered commit") {
        git(f.target, "commit", "-q", "--allow-empty", "-m", "late");
        git(f.target, "update-ref", "refs/remotes/test/main", "HEAD");
      }
      if (change === "lock") git(f.main, "worktree", "lock", f.target);
      if (change === "lost anchor") git(f.main, "update-ref", "-d", "refs/remotes/test/main");
      if (change === "new link") fs.symlinkSync(f.host, link, process.platform === "win32" ? "junction" : "dir");
      if (change === "replacement") {
        fs.renameSync(f.target, path.join(f.home, "parked"));
        fs.mkdirSync(f.target);
        fs.writeFileSync(path.join(f.target, "file"), "new");
      }
    });
    await f.cleanup.sweep();
    assert.equal(moved, true);
    assert.equal(fs.existsSync(f.target), true);
    if (change === "replacement") {
      assert.deepEqual(fs.readdirSync(f.target), ["file"]);
      return;
    }
    assert.equal(fs.readFileSync(path.join(modules, "pkg.js"), "utf8"), "dependency");
    if (change === "new link") assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  });
}

test("a new ignored junction after status stays in place", async (t) => {
  const f = fixture(t);
  const state = armAfterBackup(t);
  const link = path.join(f.target, "node_modules");
  onRootLstat(t, f, state, () => fs.symlinkSync(f.host, link, process.platform === "win32" ? "junction" : "dir"));
  await f.cleanup.sweep();
  assert.equal(state.fired, true);
  assert.equal(fs.existsSync(link), true);
  assert.equal(fs.realpathSync.native(link), fs.realpathSync.native(f.host));
});
