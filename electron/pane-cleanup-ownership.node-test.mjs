import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempDir } from "../server/testing/cleanup.ts";
import { ignoredFile } from "./pane-cleanup-git.mjs";
import { createPaneCleanup } from "./pane-cleanup.mjs";

const DAY_MS = 86_400_000;
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();
// Cleanup works with long paths, and TEMP can be a short alias such as C:\Users\RUNNER~1.
const scratchRoot = fs.realpathSync.native(process.env.ORBIT_SCRATCH || os.tmpdir());

function fixture(t, extra = {}) {
  const home = fs.mkdtempSync(path.join(scratchRoot, "pane-348-"));
  assert.equal(path.dirname(home), scratchRoot);
  assert.equal(fs.lstatSync(home).isSymbolicLink(), false);
  const tempRoot = path.join(home, "temp");
  const worktreeRoot = path.join(home, "worktrees");
  fs.mkdirSync(tempRoot);
  fs.mkdirSync(worktreeRoot);
  let time = Date.now();
  let open = [];
  const warnings = [];
  const options = { home, tempRoot, worktreeRoot, now: () => time, setPriority: () => {}, warn: (error) => warnings.push(error), schedule: (run, ms) => ({ run, ms, unref() {} }), cancel: () => {}, ...extra };
  const cleanup = createPaneCleanup(options);
  cleanup.start(() => open);
  t.after(async () => { cleanup.dispose(); await cleanup.flush(); await removeTempDir(home); });
  const session = (over = {}) => ({ id: "pane-1", botId: "bot", label: "TEST | model | high", cwd: home, tempRoot, reportAt: time, ...over });
  return { home, tempRoot, worktreeRoot, session, cleanup, warnings, options, advance: (ms) => { time += ms; }, now: () => time, open: (panes) => { open = panes; } };
}

function repo(f, name = "worker") {
  const main = path.join(f.home, "repo");
  if (!fs.existsSync(main)) {
    fs.mkdirSync(main);
    git(main, "init", "--quiet");
    git(main, "config", "user.name", "Test");
    git(main, "config", "user.email", "test@example.test");
    fs.writeFileSync(path.join(main, "file"), "saved");
    fs.writeFileSync(path.join(main, ".gitignore"), "node_modules\n");
    git(main, "add", ".");
    git(main, "commit", "--quiet", "-m", "fixture");
    git(main, "update-ref", "refs/remotes/test/main", "HEAD");
  }
  const target = path.join(f.worktreeRoot, name);
  git(main, "worktree", "add", "--quiet", "-b", `test-${name}`, target);
  return { main, target };
}

async function eligibleWorktree(f, name) {
  const made = repo(f, name);
  const session = f.session({ id: `pane-${name}`, label: "worker", cwd: made.target });
  f.cleanup.opened(session);
  await f.cleanup.closed(session, true);
  await f.cleanup.flush();
  return made;
}

test("Settings leaves out a worktree no bot opened, and Clean up leaves it", async (t) => {
  const f = fixture(t);
  await eligibleWorktree(f, "owned");
  const { target } = repo(f, "sibling");
  f.advance(2 * DAY_MS);
  const named = await f.cleanup.measure();
  assert.deepEqual(named.bots.map(({ botId, folders }) => [botId, folders]), [["bot", 1]]);
  const after = await f.cleanup.clean();
  assert.deepEqual([after.cleaned.removed, after.cleaned.freed], [1, named.total]);
  assert.equal(fs.existsSync(target), true);
  assert.deepEqual([after.total, after.bots], [0, []]);
});

for (const [when, goes] of [["while its pane was open", true], ["after its pane ended", false]]) {
  test(`a checkout made ${when} is ${goes ? "" : "not "}the helper's`, async (t) => {
    const f = fixture(t);
    const target = path.join(f.worktreeRoot, "worker");
    fs.mkdirSync(target);
    const session = f.session({ cwd: target });
    f.cleanup.opened(session);
    await f.cleanup.flush();
    if (!goes) {
      f.cleanup.exited(session);
      await f.cleanup.flush();
    }
    repo(f);
    await f.cleanup.closed(session, true);
    await f.cleanup.flush();
    f.advance(2 * DAY_MS);
    await f.cleanup.measure();
    assert.equal((await f.cleanup.clean()).cleaned.removed, goes ? 1 : 0);
    assert.equal(fs.existsSync(target), !goes);
    assert.deepEqual(f.warnings, []);
  });
}

test("Settings counts a legacy bot checkout and skips folders without an owner", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  const common = path.join(main, ".git");
  const row = { ...f.session({ label: "worker", cwd: target }), openedAt: Date.now(), closedAt: f.now(), repo: common };
  const rows = [
    { ...row, id: "worktree:legacy", cwd: repo(f, "discovered").target },
    { ...row, id: "missing", cwd: repo(f, "unknown").target, repo: undefined },
    { ...row, id: "reserved", cwd: repo(f, "rel-build").target },
    { ...row, id: "primary", cwd: main },
    row,
  ];
  fs.mkdirSync(path.join(f.home, ".orbit"), { recursive: true });
  fs.writeFileSync(path.join(f.home, ".orbit", "pane-ledger.json"), JSON.stringify(rows));
  const cleanup = createPaneCleanup(f.options);
  t.after(() => cleanup.dispose());
  f.advance(2 * DAY_MS);
  const measured = await cleanup.measure();
  const bytes = fs.readdirSync(target).reduce((size, name) => size + fs.statSync(path.join(target, name)).size, 0);
  assert.deepEqual([measured.total, measured.bots], [bytes, [{ botId: "bot", folders: 1, bytes }]]);
});

function markedScratch(f, name) {
  const dir = path.join(f.tempRoot, `wink-${name}`);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "file"), name);
  f.cleanup.mark(dir);
  return dir;
}

for (const action of ["clean", "sweep"]) {
  test(`${action} waits a quiet day after a draft changes in a closed scratch`, async (t) => {
    const f = fixture(t);
    const dir = markedScratch(f, "TEST");
    const draft = path.join(dir, "file");
    const session = f.session();
    f.cleanup.opened(session);
    f.cleanup.exited(session);
    f.advance(2 * DAY_MS);
    const written = new Date(f.now() - 60 * 60_000);
    fs.writeFileSync(draft, "only copy");
    fs.utimesSync(draft, written, written);
    if (action === "clean") {
      const shown = await f.cleanup.measure();
      assert.deepEqual([shown.total, shown.bots], [0, []]);
      assert.equal((await f.cleanup.clean(shown.at)).cleaned.removed, 0);
    } else await f.cleanup.sweep();
    assert.equal(fs.readFileSync(draft, "utf8"), "only copy");
    f.advance(DAY_MS - 60 * 60_000);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(dir), false);
  });
}

test("Clean up counts and frees only the idle scratch beside a fresh draft", async (t) => {
  const f = fixture(t);
  for (const label of ["DRAFT", "IDLE"]) {
    markedScratch(f, label);
    const session = f.session({ id: label, botId: label, label });
    f.cleanup.opened(session);
    f.cleanup.exited(session);
  }
  f.advance(2 * DAY_MS);
  const draft = path.join(f.tempRoot, "wink-DRAFT", "file");
  const written = new Date(f.now() - 2 * 60_000);
  fs.utimesSync(draft, written, written);
  const shown = await f.cleanup.measure();
  const { cleaned } = await f.cleanup.clean(shown.at);
  assert.deepEqual(shown.bots, [{ botId: "IDLE", folders: 1, bytes: shown.total }]);
  assert.deepEqual([cleaned.removed, cleaned.freed], [1, shown.total]);
  assert.equal(fs.existsSync(path.join(f.tempRoot, "wink-IDLE")), false);
  assert.equal(fs.readFileSync(draft, "utf8"), "DRAFT");
});

test("C1: a scratch folder that was already there without Wink's mark survives pane close and sweep", async (t) => {
  const f = fixture(t);
  const byClose = path.join(f.tempRoot, "wink-BUILD");
  const bySweep = path.join(f.tempRoot, "wink-SWEEP");
  for (const dir of [byClose, bySweep]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "mine"), "personal");
  }
  const closeSession = f.session({ id: "build", label: "BUILD | model | high" });
  f.cleanup.opened(closeSession);
  await f.cleanup.closed(closeSession);
  await f.cleanup.flush();
  assert.equal(fs.readFileSync(path.join(byClose, "mine"), "utf8"), "personal");
  const sweepSession = f.session({ id: "sweep", label: "SWEEP | model | high" });
  f.cleanup.opened(sweepSession);
  await f.cleanup.closed(sweepSession, true);
  f.advance(4 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(bySweep, "mine"), "utf8"), "personal");
});

test("C1: a marked scratch replaced by a new folder survives even with the mark copied in", async (t) => {
  const f = fixture(t);
  const dir = markedScratch(f, "REPL");
  const copied = fs.readFileSync(path.join(dir, ".wink-scratch"), "utf8");
  fs.rmSync(dir, { recursive: true });
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, ".wink-scratch"), copied);
  fs.writeFileSync(path.join(dir, "mine"), "personal");
  const session = f.session({ id: "repl", label: "REPL | model | high" });
  f.cleanup.opened(session);
  await f.cleanup.closed(session);
  await f.cleanup.flush();
  assert.equal(fs.readFileSync(path.join(dir, "mine"), "utf8"), "personal");
});

test("C2: pinned scratch is kept", async (t) => {
  const pinList = [];
  const f = fixture(t, { pinned: () => pinList });
  const dir = markedScratch(f, "PIN");
  pinList.push(dir);
  const session = f.session({ id: "pin", label: "PIN | model | high" });
  f.cleanup.opened(session);
  await f.cleanup.closed(session);
  await f.cleanup.flush();
  assert.equal(fs.readFileSync(path.join(dir, "file"), "utf8"), "PIN");
});

test("C2: scratch holding a repo with local commits or uncommitted changes is kept; plain marked scratch goes", async (t) => {
  const f = fixture(t);
  const plain = markedScratch(f, "PLAIN");
  const committed = markedScratch(f, "COMMIT");
  const dirty = markedScratch(f, "DIRTY");
  const makeRepo = (dir, edit) => {
    const proj = path.join(dir, "proj");
    fs.mkdirSync(proj);
    git(proj, "init", "--quiet");
    git(proj, "config", "user.name", "Test");
    git(proj, "config", "user.email", "test@example.test");
    fs.writeFileSync(path.join(proj, "file"), "saved");
    git(proj, "add", ".");
    git(proj, "commit", "--quiet", "-m", "local only");
    if (edit) fs.writeFileSync(path.join(proj, "file"), "unsaved edit");
  };
  makeRepo(committed, false);
  makeRepo(dirty, true);
  for (const name of ["PLAIN", "COMMIT", "DIRTY"]) {
    const session = f.session({ id: name.toLowerCase(), label: `${name} | model | high` });
    f.cleanup.opened(session);
    await f.cleanup.closed(session);
  }
  await f.cleanup.flush();
  assert.equal(fs.existsSync(path.join(committed, "proj", "file")), true);
  assert.equal(fs.existsSync(path.join(dirty, "proj", "file")), true);
  assert.equal(fs.existsSync(plain), false);
});

test("C3: a real child process working inside a checkout keeps it on Windows (rename probe)", { skip: process.platform !== "win32" && "rename probe is Windows-only" }, async (t) => {
  const f = fixture(t);
  const { target } = await eligibleWorktree(f, "busy");
  f.advance(4 * DAY_MS);
  const child = childProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], { cwd: target, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child, "spawn");
  assert.equal(child.exitCode, null);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(path.join(target, "file")), true);
  assert.equal(child.exitCode, null);
  const exited = once(child, "exit");
  child.stdin.end();
  await exited;
  f.advance(DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
});

test("C5: a link nested inside package contents keeps its provider checkout", async (t) => {
  const f = fixture(t);
  const { main, target } = await eligibleWorktree(f, "provider");
  const modules = path.join(target, "node_modules");
  fs.mkdirSync(modules);
  fs.writeFileSync(path.join(modules, "index.js"), "dependency");
  const consumer = path.join(f.worktreeRoot, "consumer");
  git(main, "worktree", "add", "--quiet", "-b", "consumer", consumer);
  const assets = path.join(consumer, "node_modules", "pkg", "assets");
  fs.mkdirSync(assets, { recursive: true });
  const shared = path.join(assets, "shared");
  fs.symlinkSync(modules, shared, process.platform === "win32" ? "junction" : "dir");
  f.advance(4 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(shared, "index.js"), "utf8"), "dependency");
  assert.equal(fs.existsSync(target), true);
});

test("finished bot worktrees a pane ran in are still freed; a dirty one stays", async (t) => {
  const f = fixture(t);
  const targets = [];
  for (const name of ["free-0", "free-1", "free-2", "free-3"]) targets.push((await eligibleWorktree(f, name)).target);
  const dirty = (await eligibleWorktree(f, "dirty")).target;
  fs.writeFileSync(path.join(dirty, "file"), "unsaved");
  f.advance(4 * DAY_MS);
  await f.cleanup.sweep();
  const removed = targets.filter((target) => !fs.existsSync(target)).length;
  t.diagnostic(`eligible removed ${removed}/${targets.length}, dirty exists ${fs.existsSync(dirty)}`);
  assert.equal(removed, targets.length);
  assert.equal(fs.existsSync(dirty), true);
});

for (const rerere of [true, false]) {
  test(`git's leftovers of a finished merge do not keep a worktree, rerere ${rerere}`, async (t) => {
    const f = fixture(t);
    const { target } = await eligibleWorktree(f, "worker");
    git(target, "config", "rerere.enabled", String(rerere));
    fs.writeFileSync(path.join(target, "file"), "put aside");
    git(target, "stash", "--quiet");
    fs.writeFileSync(path.join(target, "file"), "committed");
    git(target, "commit", "--quiet", "-am", "later");
    assert.throws(() => git(target, "stash", "apply", "--quiet"));
    const gitdir = git(target, "rev-parse", "--absolute-git-dir");
    f.advance(2 * DAY_MS);
    assert.deepEqual((await f.cleanup.clean()).cleaned.kept.map((group) => group.names), [["worker"]]);
    if (rerere) {
      fs.writeFileSync(path.join(target, "file"), "both");
      git(target, "commit", "--quiet", "-am", "resolved");
      assert.equal(fs.statSync(path.join(gitdir, "MERGE_RR")).size, 0);
    } else {
      git(target, "checkout", "--quiet", "HEAD", "--", "file");
      assert.equal(fs.existsSync(path.join(gitdir, "AUTO_MERGE")), true);
    }
    f.advance(2 * DAY_MS);
    await f.cleanup.measure();
    assert.deepEqual((await f.cleanup.clean()).cleaned.kept, []);
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(f.warnings, []);
  });
}

// A helper's start names its hooks a second time, so clean up knows them from somebody's own.
for (const [label, settings] of [
  ["a helper's start", [["core.hooksPath", "/tools/hooks"], ["wink.hooks", "/tools/hooks"], ["wink.beside", "/cards/one.md"]]],
  ["Git's own sparse checkout", [["core.sparseCheckout", "true"], ["core.sparseCheckoutCone", "true"], ["index.sparse", "false"]]],
]) {
  test(`a finished worktree with ${label} is cleaned up`, async (t) => {
    const f = fixture(t);
    const { target } = await eligibleWorktree(f, "worker");
    git(target, "config", "extensions.worktreeConfig", "true");
    for (const [name, value] of settings) git(target, "config", "--worktree", name, value);
    f.advance(2 * DAY_MS);
    await f.cleanup.measure();
    assert.deepEqual((await f.cleanup.clean()).cleaned.kept, []);
    assert.equal(fs.existsSync(target), false);
  });
}

for (const [name, value, hooks] of [
  ["alias.preview", "log --oneline -7"],
  ["core.editor", "my-editor"],
  ["core.hooksPath", "../my-hooks"],
  ["core.hooksPath", "~/my-hooks"],
  ["core.hooksPath", "/my/hooks", "/tools/hooks"],
  ["core.hooksPath", ".my-hooks"],
  ["core.hooksPath", "my-hooks", "/tools/hooks"],
]) for (const mode of ["clean", "sweep"]) {
  test(`${mode} keeps a finished worktree where somebody set ${name} to ${value}`, async (t) => {
    const f = fixture(t);
    const { target } = await eligibleWorktree(f, "worker");
    git(target, "config", "extensions.worktreeConfig", "true");
    git(target, "config", "--worktree", "index.sparse", "false");
    if (hooks) git(target, "config", "--worktree", "wink.hooks", hooks);
    git(target, "config", "--worktree", name, value);
    f.advance(2 * DAY_MS);
    await f.cleanup.measure();
    await f.cleanup[mode]();
    assert.equal(git(target, "config", "--worktree", name), value);
  });
}

for (const name of ["MERGE_RR", "MERGE_HEAD", "MERGE_MSG", "CHERRY_PICK_HEAD", "REVERT_HEAD", "REBASE_HEAD", "BISECT_LOG", "index.lock", "AUTO_MERGE.lock", "unheard-of", "rebase-merge/", "rebase-apply/", "sequencer/", "AUTO_MERGE/"]) {
  test(`an open git operation keeps a clean worktree: ${name}`, async (t) => {
    const f = fixture(t);
    const { target } = await eligibleWorktree(f, "worker");
    const file = path.join(git(target, "rev-parse", "--absolute-git-dir"), name);
    if (name.endsWith("/")) fs.mkdirSync(file);
    else fs.writeFileSync(file, name === "MERGE_RR" ? "0000 file" : "");
    f.advance(2 * DAY_MS);
    assert.equal((await f.cleanup.clean()).cleaned.removed, 0);
    assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
    assert.equal(fs.existsSync(file), true);
  });
}

const linkType = process.platform === "win32" ? "junction" : "dir";
const ledger = (f) => JSON.parse(fs.readFileSync(path.join(f.home, ".orbit", "pane-ledger.json"), "utf8"));

function packageLink(root, name, destination) {
  const folder = path.join(root, name);
  fs.mkdirSync(folder);
  const link = path.join(folder, "node_modules");
  fs.symlinkSync(destination, link, linkType);
  return link;
}

for (const run of ["clean", "sweep"]) {
  test(`${run} looks at the main checkout's links again after parking the install`, async (t) => {
    const f = fixture(t);
    const { main, target } = await eligibleWorktree(f, "provider");
    const install = path.join(target, "node_modules");
    const link = path.join(main, "node_modules", "pkg", "assets");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.mkdirSync(path.join(install, "pkg"), { recursive: true });
    fs.writeFileSync(path.join(install, "pkg", "package.json"), "{}");
    fs.writeFileSync(path.join(install, "pkg", "example.js"), "saved");
    const rename = fs.promises.rename;
    t.mock.method(fs.promises, "rename", async (from, to) => {
      await rename(from, to);
      if (from === install) fs.symlinkSync(install, link, linkType);
    });
    f.advance(4 * DAY_MS);
    await f.cleanup.measure();
    await f.cleanup[run]();
    assert.equal(fs.readFileSync(path.join(link, "pkg", "example.js"), "utf8"), "saved");
    assert.equal(git(target, "branch", "--show-current"), "test-provider");
    assert.deepEqual(f.warnings, []);
  });
}

test("a denied hop in a main checkout's link holds only that project's checkout", async (t) => {
  const f = fixture(t);
  const { main, target } = await eligibleWorktree(f, "provider");
  const home = path.join(f.home, "other");
  fs.mkdirSync(home);
  const other = await eligibleWorktree({ ...f, home }, "finished");
  const hop = packageLink(f.home, "outside", target);
  const link = packageLink(main, "app", hop);
  for (const method of ["realpath", "lstat"]) {
    const original = fs.promises[method];
    t.mock.method(fs.promises, method, async (file, ...args) => {
      if (!path.relative(hop, file) || method === "realpath" && file === link) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return original(file, ...args);
    });
  }
  f.advance(4 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(link, "file"), "utf8"), "saved");
  assert.equal(ledger(f).find((row) => row.cwd === target).kept, "doubt");
  assert.equal(fs.existsSync(other.target), false);
  assert.deepEqual(f.warnings, []);
});

test("a package link loop leaves an unrelated saved checkout free to go", async (t) => {
  const f = fixture(t);
  const { target } = await eligibleWorktree(f, "finished");
  const a = packageLink(f.worktreeRoot, "a", path.join(f.worktreeRoot, "b", "node_modules"));
  const b = packageLink(f.worktreeRoot, "b", a);
  try {
    await assert.rejects(fs.promises.realpath(a), (error) => {
      t.diagnostic(`package loop: ${error.code}`);
      return ["UNKNOWN", "ELOOP"].includes(error.code);
    });
    f.advance(4 * DAY_MS);
    await f.cleanup.measure();
    const { cleaned } = await f.cleanup.clean();
    assert.equal(fs.existsSync(target), false, JSON.stringify(ledger(f)));
    assert.equal(cleaned.removed, 1);
    assert.equal(fs.readlinkSync(a), b);
    assert.equal(fs.readlinkSync(b), a);
    assert.deepEqual(f.warnings, []);
  } finally { fs.unlinkSync(a); fs.unlinkSync(b); }
});

for (const route of ["ending in", "passing through", "looping through"]) {
  test(`a package chain ${route} a checkout keeps it linked`, async (t) => {
    const f = fixture(t);
    const { target } = await eligibleWorktree(f, "provider");
    const end = path.join(target, "node_modules");
    const d = packageLink(f.home, "d", end);
    const c = packageLink(f.worktreeRoot, "c", d);
    if (route === "ending in") fs.mkdirSync(end);
    else fs.symlinkSync(route === "passing through" ? f.tempRoot : c, end, linkType);
    try {
      f.advance(4 * DAY_MS);
      await f.cleanup.sweep();
      assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
      assert.equal(ledger(f).find((row) => row.cwd === target).kept, "linked");
      assert.deepEqual(f.warnings, []);
    } finally {
      fs.unlinkSync(c);
      fs.unlinkSync(d);
      if (route !== "ending in" && fs.lstatSync(end, { throwIfNoEntry: false })) fs.unlinkSync(end);
    }
  });
}

test("a package link replaced during readlink keeps a saved checkout", async (t) => {
  const f = fixture(t);
  const { target } = await eligibleWorktree(f, "finished");
  const link = packageLink(f.worktreeRoot, "consumer", f.tempRoot);
  const readlink = fs.promises.readlink;
  let failure;
  fs.promises.readlink = async (file, ...args) => {
    if (file !== link) return readlink(file, ...args);
    fs.unlinkSync(link);
    fs.mkdirSync(link);
    try { return await readlink(file, ...args); } catch (error) {
      failure = error.code;
      throw error;
    } finally {
      fs.rmdirSync(link);
      fs.symlinkSync(f.tempRoot, link, linkType);
    }
  };
  try {
    f.advance(4 * DAY_MS);
    await f.cleanup.sweep();
    assert.equal(failure, "EINVAL");
    assert.equal(fs.existsSync(target), true);
    assert.equal(ledger(f).find((row) => row.cwd === target).kept, "doubt");
    assert.deepEqual(f.warnings, []);
  } finally {
    fs.promises.readlink = readlink;
    fs.unlinkSync(link);
  }
});

for (const action of ["close", "sweep", "clean"]) {
  test(`scratch marked through a linked temp root goes on ${action}`, async (t) => {
    const f = fixture(t);
    const alias = path.join(f.home, "linked");
    fs.symlinkSync(f.tempRoot, alias, linkType);
    try {
      const dir = markedScratch({ ...f, tempRoot: alias }, "TEST");
      if (action === "sweep") {
        const file = path.join(dir, ".wink-scratch");
        const mark = JSON.parse(fs.readFileSync(file, "utf8"));
        fs.writeFileSync(file, JSON.stringify({ ...mark, scratch: dir }));
      }
      const session = f.session({ tempRoot: alias });
      f.cleanup.opened(session);
      await f.cleanup.closed(session, action !== "close");
      if (action !== "close") {
        f.advance(4 * DAY_MS);
        await f.cleanup.measure();
        await f.cleanup[action]();
      }
      assert.equal(fs.existsSync(dir), false);
      assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
    } finally { fs.unlinkSync(alias); }
  });
}

function clone(f, main, kind) {
  const dir = path.join(f.tempRoot, "wink-TEST");
  fs.mkdirSync(dir);
  const cwd = kind === "root" ? dir : path.join(dir, "copy");
  git(f.home, "clone", "-q", ...(kind === "bare" ? ["--bare"] : []), main, cwd);
  f.cleanup.mark(dir);
  git(cwd, "config", "user.name", "Test");
  git(cwd, "config", "user.email", "test@example.test");
  return { dir, cwd };
}

async function finish(f, cwd = f.home) {
  const session = f.session({ cwd });
  f.cleanup.opened(session);
  await f.cleanup.closed(session);
  f.advance(4 * DAY_MS);
  await f.cleanup.measure();
  return (await f.cleanup.clean()).cleaned;
}

for (const note of ["private-note.txt", "dist/draft.txt", null]) {
  test(`Clean up ${note ? "keeps " + note : "removes only build output"} in an idle scratch clone`, async (t) => {
    const f = fixture(t);
    const { main } = repo(f);
    const { dir, cwd } = clone(f, main, "nested");
    fs.appendFileSync(path.join(cwd, ".git", "info", "exclude"), "\nprivate-note.txt\ndist/\n");
    for (const file of ["dist/app.js", "node_modules/pkg/index.js"]) {
      fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, file), "built");
    }
    if (note) fs.writeFileSync(path.join(cwd, note), "only copy");
    assert.equal(git(cwd, "status", "--porcelain"), "");
    const session = f.session({ reportAt: null });
    f.cleanup.opened(session);
    await f.cleanup.closed(session);
    f.advance(2 * DAY_MS);
    const shown = await f.cleanup.measure();
    const { cleaned } = await f.cleanup.clean(shown.at);
    assert.equal(shown.bots.length, note ? 0 : 1);
    assert.deepEqual([cleaned.removed, cleaned.freed], [note ? 0 : 1, shown.total]);
    if (note) assert.equal(fs.readFileSync(path.join(cwd, note), "utf8"), "only copy");
    else assert.equal(fs.existsSync(dir), false);
  });
}

// What installs, builds and test runs leave, and what a person or a bot could have put beside it.
const LEFT = {
  "node_modules/sdk": [["package.json", "lib/credentials.js", "src/credentials.ts", "lib/credentials/index.txt", "test/key.pem", "dist/run.DB-7oCpn.js", ".claude/settings.local.json"], ["test/.env", "data.db", "lib/credentials.json", ".git/config"]],
  "node_modules/.vite": [["deps/_metadata.json", "deps/package.json", "vitest/results.json", `vitest/${"a".repeat(40)}/results.json`], ["notes.json", "deps/plan.md"]],
  dist: [["manifest.json", ".vite/manifest.json"], ["results.json", "my.pem", "credentials.js", "rows.sqlite", "data.xyz"]],
  ".next": [["BUILD_ID", "trace", "build-manifest.json", "required-server-files.json", "types/validator.ts", "static/media/icon.0lq0oih~y_5rc.svg", "server/app/ko.html", "server/app/ko.rsc", "server/app/page.js.nft.json", "server/pages-manifest.json", `cache/fetch-cache/${"b".repeat(64)}`, "cache/.rscinfo", "cache/webpack/client-production/0.pack.gz"], ["plan.ts", "notes.json", "cache/plan.md", "static/media/photo.png"]],
  coverage: [["lcov.info", "clover.xml", "coverage-final.json", "index.html", "lcov-report/src/app.ts.html", "lcov-report/sort-arrow-sprite.png"], ["notes.md", "report.html", "photo.png"]],
  ".pytest_cache": [["CACHEDIR.TAG", "README.md", ".gitignore", "v/cache/lastfailed", "v/cache/nodeids"], ["findings", "v/cache/plan.txt"]],
};
for (const [folder, [left, own]] of Object.entries(LEFT)) for (const note of [null, ...own]) {
  test(`Clean up ${note ? `keeps ${folder}/${note}` : `takes a scratch clone with what a tool left in ${folder}`}`, async (t) => {
    const f = fixture(t);
    const { dir, cwd } = clone(f, repo(f).main, "nested");
    fs.appendFileSync(path.join(cwd, ".git", "info", "exclude"), "\ndist/\n.next/\ncoverage/\n.pytest_cache/\n");
    for (const file of note ? [...left, note] : left) {
      fs.mkdirSync(path.dirname(path.join(cwd, folder, file)), { recursive: true });
      fs.writeFileSync(path.join(cwd, folder, file), "{}");
    }
    const session = f.session({ reportAt: null });
    f.cleanup.opened(session);
    await f.cleanup.closed(session);
    f.advance(2 * DAY_MS);
    const shown = await f.cleanup.measure();
    assert.equal(shown.bots.length, note ? 0 : 1);
    await f.cleanup.clean(shown.at);
    assert.equal(fs.existsSync(dir), Boolean(note));
  });
}

for (const [name, later, links, keep] of [
  ["cert.pem", 0, 1, true], ["client.key", 120_000, 1, true], ["lib/cert.pem", 60_000, 1, true],
  ["examples/server.pem", 12_000, 1, false], ["lib/key.pem", 900_000, 2, false],
]) test(`Clean up checks when ${name} came with the package`, async (t) => {
  const f = fixture(t);
  const root = path.join(f.home, "node_modules", "sdk");
  fs.mkdirSync(root, { recursive: true });
  const manifest = path.join(root, "package.json");
  fs.writeFileSync(manifest, "{}");
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "certificate");
  if (links === 2) fs.linkSync(file, path.join(f.home, "store.pem"));
  const stat = fs.lstatSync(file);
  stat.birthtimeMs = fs.lstatSync(manifest).birthtimeMs + later;
  const { onlyCopy } = ignoredFile(git, f.home, { listed: [] }, async () => false, name => name);
  assert.equal(await onlyCopy(file, path.relative(f.home, file), stat), keep);
});

test("Clean up keeps a key somebody put into a package after it came", async (t) => {
  const f = fixture(t);
  const { dir, cwd } = clone(f, repo(f).main, "nested");
  const key = path.join(cwd, "node_modules", "sdk", "prod.key");
  fs.mkdirSync(path.dirname(key), { recursive: true });
  for (const file of [key, path.join(cwd, "node_modules", "sdk", "package.json")]) fs.writeFileSync(file, "{}");
  const lstat = fs.promises.lstat;
  t.mock.method(fs.promises, "lstat", async (file, options) => {
    const stat = await lstat(file, options);
    if (file === key && !options?.bigint) stat.birthtimeMs += 60 * 60_000;
    return stat;
  });
  const session = f.session({ reportAt: null });
  f.cleanup.opened(session);
  await f.cleanup.closed(session);
  f.advance(2 * DAY_MS);
  const shown = await f.cleanup.measure();
  assert.equal(shown.bots.length, 0);
  await f.cleanup.clean(shown.at);
  assert.equal(fs.existsSync(dir), true);
});

for (const kind of ["nested", "root", "tracked link"]) {
  test(`a clean ${kind} clone saved on its own origin goes with scratch`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo(f);
    const { dir, cwd } = clone(f, main, kind);
    if (kind === "tracked link") {
      git(cwd, "config", "core.symlinks", "true");
      const link = path.join(cwd, "alias");
      fs.symlinkSync(main, link, linkType);
      if (process.platform === "win32") {
        const hash = execFileSync("git", ["-C", cwd, "hash-object", "-w", "--stdin"], { input: fs.readlinkSync(link), encoding: "utf8", windowsHide: true }).trim();
        git(cwd, "update-index", "--add", "--cacheinfo", "120000", hash, "alias");
        git(cwd, "update-index", "--assume-unchanged", "alias");
      } else git(cwd, "add", "alias");
      git(cwd, "commit", "-qm", "link");
      git(cwd, "update-ref", "refs/remotes/origin/saved", "HEAD");
      assert.equal(git(cwd, "status", "--porcelain"), "");
      git(main, "fetch", "-q", cwd, "HEAD:refs/heads/saved");
      if (process.platform === "win32") {
        // Git for Windows needs the junction masked only while it stands in for the tracked symlink.
        const unlink = fs.promises.unlink;
        t.mock.method(fs.promises, "unlink", async (file) => {
          await unlink(file);
          if (file === link) git(cwd, "update-index", "--no-assume-unchanged", "alias");
        });
      }
    }
    await finish(f, kind === "tracked link" ? target : f.home);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.readFileSync(path.join(main, "file"), "utf8"), "saved");
  });
}

test("Clean up scans package contents once for multiple finished checkouts", async (t) => {
  const f = fixture(t);
  const pkg = path.join(f.worktreeRoot, "consumer", "node_modules", "pkg");
  fs.mkdirSync(pkg, { recursive: true });
  for (const name of ["one", "two"]) {
    const { target } = await eligibleWorktree(f, name);
    fs.mkdirSync(path.join(target, "node_modules", "dep"), { recursive: true });
  }
  f.advance(4 * DAY_MS);
  await f.cleanup.measure();
  const read = fs.promises.readdir;
  const open = fs.promises.opendir;
  let visits = 0;
  t.mock.method(fs.promises, "opendir", (dir, options) => {
    if (dir === pkg) visits++;
    return open(dir, options);
  });
  t.mock.method(fs.promises, "readdir", (dir, options) => {
    if (dir === pkg && options?.withFileTypes) visits++;
    return read(dir, options);
  });
  const { cleaned } = await f.cleanup.clean();
  assert.equal(cleaned.removed, 2);
  assert.ok(visits <= 1, `read package contents ${visits} times`);
});

for (const kind of ["side branch", "stash", "older stash", "bare"]) {
  test(`a unique commit in a scratch ${kind} survives close and Clean up`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo(f);
    const { dir, cwd } = clone(f, main, kind);
    if (kind === "bare") {
      const tip = git(cwd, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "only here");
      git(cwd, "update-ref", "refs/heads/only", tip);
    } else {
      fs.writeFileSync(path.join(cwd, "file"), "only here");
      if (kind.endsWith("stash")) {
        git(cwd, "stash", "push", "-q");
        if (kind === "older stash") {
          fs.writeFileSync(path.join(cwd, "file"), "saved stash");
          git(cwd, "stash", "push", "-q");
          git(cwd, "update-ref", "refs/remotes/origin/saved", "refs/stash");
        }
      } else {
        git(cwd, "switch", "-qc", "only");
        git(cwd, "commit", "-qam", "only here");
        git(cwd, "switch", "-q", "-");
      }
    }
    const result = await finish(f, target);
    assert.equal(fs.existsSync(dir), true);
    assert.ok(result.kept.some(({ reason, names }) => reason === "unpushed" && names.includes("wink-TEST")));
  });
}

test("a nested package link protects a checkout without node_modules", async (t) => {
  const f = fixture(t);
  const { target } = await eligibleWorktree(f, "provider");
  const assets = path.join(f.worktreeRoot, "consumer", "node_modules", "pkg", "assets");
  fs.mkdirSync(assets, { recursive: true });
  const link = path.join(assets, "shared");
  fs.symlinkSync(target, link, linkType);
  try {
    f.advance(4 * DAY_MS);
    await f.cleanup.clean();
    assert.equal(fs.existsSync(path.join(link, "file")), true);
  } finally { fs.unlinkSync(link); }
});

test("a replacement scratch with the same device and inode survives a copied mark", async (t) => {
  const f = fixture(t);
  const dir = markedScratch(f, "TEST");
  const old = fs.statSync(dir, { bigint: true });
  const session = f.session();
  f.cleanup.opened(session);
  fs.renameSync(dir, path.join(f.home, "previous"));
  fs.mkdirSync(dir);
  fs.copyFileSync(path.join(f.home, "previous", ".wink-scratch"), path.join(dir, ".wink-scratch"));
  const stat = fs.promises.lstat;
  t.mock.method(fs.promises, "lstat", async (file, options) => {
    const result = await stat(file, options);
    if (file === dir && options?.bigint) Object.assign(result, { dev: old.dev, ino: old.ino, birthtimeNs: old.birthtimeNs + 1n });
    return result;
  });
  await f.cleanup.closed(session);
  assert.equal(fs.existsSync(dir), true);
});

test("the next sweep retires rows for scratch removed outside the app", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 5; i++) {
    const dir = markedScratch(f, "TEST" + i);
    const session = f.session({ id: String(i), label: "TEST" + i });
    f.cleanup.opened(session);
    await f.cleanup.closed(session, true);
    fs.rmSync(dir, { recursive: true });
  }
  assert.equal(ledger(f).length, 5);
  f.advance(90 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(ledger(f).length, 0);
});

for (const mode of ["missing", "stderr", "timeout", "clean", "cwd", "open"]) {
  test(`one process check per measure and per Clean up with lsof ${mode}`, async (t) => {
    const f = fixture(t);
    const { target } = await eligibleWorktree(f, "first");
    const second = await eligibleWorktree(f, "second");
    f.advance(4 * DAY_MS);
    const original = process.platform;
    const envPath = process.env.PATH;
    const bin = path.join(f.home, "bin");
    fs.mkdirSync(bin);
    const calls = path.join(bin, "calls");
    const exec = childProcess.execFile;
    const manual = original === "win32" || mode === "timeout";
    const missing = ["missing", "cwd", "open"].includes(mode);
    const code = missing ? "ENOENT" : mode === "timeout" ? "ETIMEDOUT" : 1;
    const count = () => fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").length : 0;
    if (manual || missing) {
      t.mock.method(childProcess, "execFile", (file, args, options, done) => {
        if (file !== "lsof") return exec(file, args, options, done);
        fs.appendFileSync(calls, "check\n");
        if (!manual) return exec(file, args, { ...options, env: { PATH: bin } }, done);
        done(Object.assign(new Error(mode), { code }), "", mode === "stderr" ? "cannot read" : "");
      });
      syncBuiltinESMExports();
    } else {
      fs.writeFileSync(path.join(bin, "lsof"), `#!/bin/sh\necho check >> "$(dirname "$0")/calls"\n${mode === "stderr" ? "echo failed >&2" : ""}\nexit 1\n`, { mode: 0o755 });
    }
    const read = fs.promises.readdir;
    const link = fs.promises.readlink;
    t.mock.method(fs.promises, "readdir", (dir, ...args) => {
      if (dir === "/proc") return Promise.resolve(["41"]);
      if (dir === "/proc/41/fd") return Promise.resolve(["9"]);
      return read(dir, ...args);
    });
    t.mock.method(fs.promises, "readlink", (file, ...args) => {
      if (file === "/proc/41/cwd") return Promise.resolve(mode === "cwd" ? target : f.home);
      if (file === "/proc/41/fd/9") return Promise.resolve(mode === "open" ? path.join(target, "file") : "pipe:[9]");
      return link(file, ...args);
    });
    try {
      process.env.PATH = bin + path.delimiter + envPath;
      Object.defineProperty(process, "platform", { value: missing ? "linux" : "darwin" });
      await f.cleanup.measure();
      assert.equal(count(), 1);
      const { cleaned } = await f.cleanup.clean();
      const unknown = ["stderr", "timeout"].includes(mode);
      const busy = ["cwd", "open"].includes(mode);
      assert.equal(fs.existsSync(target), unknown || busy);
      assert.equal(fs.existsSync(second.target), unknown);
      if (unknown || busy) assert.ok(cleaned.kept.some((group) => group.reason === (busy ? "inUse" : "unsure")));
      assert.equal(count(), unknown ? 1 : 2);
    } finally {
      Object.defineProperty(process, "platform", { value: original });
      process.env.PATH = envPath;
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}

test("a POSIX child working inside a checkout keeps it until exit", { skip: process.platform === "win32" && "Windows uses the rename probe" }, async (t) => {
  const f = fixture(t);
  const { target } = await eligibleWorktree(f, "child");
  const child = childProcess.spawn(process.execPath, ["-e", "process.stdin.resume()"], { cwd: target, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  await once(child, "spawn");
  try {
    f.advance(4 * DAY_MS);
    await f.cleanup.clean();
    assert.equal(fs.existsSync(target), true);
  } finally {
    const exited = once(child, "exit");
    child.stdin.end();
    await exited;
  }
  await f.cleanup.clean();
  assert.equal(fs.existsSync(target), false);
});
