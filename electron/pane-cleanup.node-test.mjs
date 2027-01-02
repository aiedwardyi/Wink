import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { removeTempDir, waitForExit } from "../server/testing/cleanup.ts";
import { SWEEP_BUDGET, createPaneCleanup, createPaneCleanupWorker, readCleanupPins } from "./pane-cleanup.mjs";
import { createTerminalHost } from "./terminal-host.mjs";

const DAY_MS = 86_400_000;
// Cleanup works with long paths, and TEMP can be a short alias such as C:\Users\RUNNER~1.
const scratchRoot = fs.realpathSync.native(process.env.ORBIT_SCRATCH || os.tmpdir());
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();

function fixture(t, short = false) {
  let home = fs.mkdtempSync(path.join(scratchRoot, "pane-cleanup-"));
  assert.equal(path.dirname(home), scratchRoot);
  assert.equal(fs.lstatSync(home).isSymbolicLink(), false);
  if (short) {
    const script = "$ProgressPreference = 'SilentlyContinue'; (New-Object -ComObject Scripting.FileSystemObject).GetFolder($env:PANE_CLEANUP_TEST_HOME).ShortPath";
    const alias = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PANE_CLEANUP_TEST_HOME: home } }).trim();
    if (path.resolve(alias).toLowerCase() === fs.realpathSync.native(home).toLowerCase()) {
      fs.rmdirSync(home);
      t.skip("8.3 names are disabled on the fixture volume");
      return null;
    }
    assert.equal(fs.realpathSync.native(alias), fs.realpathSync.native(home));
    home = alias;
  }
  const tempRoot = path.join(home, "temp");
  const worktreeRoot = path.join(home, "worktrees");
  fs.mkdirSync(tempRoot);
  fs.mkdirSync(worktreeRoot);
  let time = Date.now();
  let open = [];
  const jobs = [];
  const warnings = [];
  const priorities = [];
  const options = { home, tempRoot, worktreeRoot, now: () => time, setPriority: (pid, priority) => priorities.push({ pid, priority }), warn: (error) => warnings.push(error), schedule: (run, ms) => { const job = { run, ms }; jobs.push(job); return job; }, cancel: (job) => { const index = jobs.indexOf(job); if (index !== -1) jobs.splice(index, 1); } };
  const cleanup = createPaneCleanup(options);
  cleanup.start(() => open);
  t.after(async () => { cleanup.dispose(); await cleanup.flush(); await removeTempDir(home); assert.equal(fs.existsSync(home), false); });
  const session = { id: "pane-1", botId: "bot", label: "TEST | model | high", cwd: home, tempRoot, reportAt: time };
  const scratch = path.join(tempRoot, "wink-TEST");
  fs.mkdirSync(scratch);
  fs.writeFileSync(path.join(scratch, "file"), "scratch");
  cleanup.mark(scratch);
  const ledger = () => JSON.parse(fs.readFileSync(path.join(home, ".orbit", "pane-ledger.json"), "utf8"));
  return { home, tempRoot, worktreeRoot, session, scratch, cleanup, options, jobs, warnings, priorities, ledger, advance: (ms) => { time += ms; }, open: (panes) => { open = panes; } };
}

function paneHost(t, f, cleanup = f.cleanup) {
  const owner = { id: 1, send() {}, isDestroyed: () => false };
  const host = createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => f.home, now: f.options.now, scratchRoot: f.tempRoot,
    platform: "linux", env: { SHELL: "/bin/sh", TEMP: f.tempRoot }, freeMemory: () => 64 * 1024 ** 3,
    paneCleanup: cleanup,
    loadPty: () => ({ spawn: () => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }) }),
  });
  t.after(() => host.dispose());
  return host;
}

async function sweeps(f) {
  for (let pass = 0; pass < 3; pass++) {
    await f.cleanup.sweep();
    f.advance(2 * DAY_MS);
  }
}

function repo(f, name = "worker") {
  const main = path.join(f.home, "repo");
  fs.mkdirSync(main);
  git(main, "init", "--quiet");
  git(main, "config", "user.name", "Test");
  git(main, "config", "user.email", "test@example.test");
  fs.writeFileSync(path.join(main, "file"), "saved");
  fs.writeFileSync(path.join(main, ".gitignore"), "node_modules\n");
  git(main, "add", ".");
  git(main, "commit", "--quiet", "-m", "fixture");
  git(main, "update-ref", "refs/remotes/test/main", "HEAD");
  const target = path.join(f.worktreeRoot, name);
  git(main, "worktree", "add", "--quiet", "-b", `test-${name}`, target);
  f.session.cwd = target;
  return { main, target };
}

function trackedLink(f, target) {
  const precious = path.join(f.home, "precious");
  fs.mkdirSync(precious);
  fs.writeFileSync(path.join(precious, "file"), "safe");
  git(target, "config", "core.symlinks", "true");
  const link = path.join(target, "tracked-link");
  fs.symlinkSync(precious, link, process.platform === "win32" ? "junction" : "dir");
  if (process.platform === "win32") {
    const hash = execFileSync("git", ["-C", target, "hash-object", "-w", "--stdin"], { input: fs.readlinkSync(link), encoding: "utf8", windowsHide: true }).trim();
    git(target, "update-index", "--add", "--cacheinfo", "120000", hash, "tracked-link");
    git(target, "update-index", "--assume-unchanged", "tracked-link");
  } else git(target, "add", "tracked-link");
  git(target, "commit", "--quiet", "-m", "link");
  git(target, "update-ref", "refs/remotes/test/main", "HEAD");
  assert.match(git(target, "ls-files", "--stage", "tracked-link"), /^120000 /);
  assert.equal(git(target, "status", "--porcelain"), "");
  return { precious, link };
}

async function eligible(f) {
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session, true);
  await f.cleanup.flush();
  f.advance(4 * DAY_MS);
}

for (const missing of ["bots.json", "groups.json"]) {
  test(`absent ${missing} leaves the other pin collection active`, async (t) => {
    const f = fixture(t);
    const { target } = repo(f);
    const data = path.join(f.home, "data");
    fs.mkdirSync(data);
    const present = path.join(data, missing === "bots.json" ? "groups.json" : "bots.json");
    fs.writeFileSync(present, JSON.stringify([{ cwd: target }]));
    assert.deepEqual(await readCleanupPins(data), [target]);
    await eligible(f);
    const cleanup = createPaneCleanup({ ...f.options, pinned: () => readCleanupPins(data) });
    cleanup.start(() => []);
    t.after(() => cleanup.dispose());
    await cleanup.sweep();
    assert.equal(fs.existsSync(target), true);
    fs.writeFileSync(present, "[]");
    await cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(f.warnings, []);
  });
}

for (const pin of ["checkout", "missing child", "ancestor"]) {
  test(`a symlinked project pin protects its ${pin}`, async (t) => {
    const f = fixture(t);
    const { target } = repo(f, pin === "ancestor" ? "project/worker" : "worker");
    const alias = path.join(f.home, "project");
    fs.symlinkSync(pin === "ancestor" ? path.dirname(target) : target, alias, process.platform === "win32" ? "junction" : "dir");
    const cwd = pin === "missing child" ? path.join(alias, "not-created", "child") : alias;
    await eligible(f);
    const cleanup = createPaneCleanup({ ...f.options, pinned: [cwd] });
    cleanup.start(() => []);
    t.after(() => cleanup.dispose());
    await cleanup.sweep();
    assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
    assert.equal(fs.lstatSync(alias).isSymbolicLink(), true);
    assert.deepEqual(f.warnings, []);
    fs.unlinkSync(alias);
  });
}

test("an existing dangling pin file blocks worktree deletion", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const data = path.join(f.home, "data");
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, "bots.json"), "[]");
  const link = path.join(data, "groups.json");
  fs.symlinkSync(path.join(f.home, "missing"), link, process.platform === "win32" ? "junction" : "dir");
  await eligible(f);
  const cleanup = createPaneCleanup({ ...f.options, pinned: () => readCleanupPins(data) });
  cleanup.start(() => []);
  t.after(() => cleanup.dispose());
  await cleanup.sweep();
  assert.equal(fs.existsSync(target), true);
  await assert.rejects(readCleanupPins(data), { code: "ENOENT" });
  fs.unlinkSync(link);
});

for (const phase of ["traversal", "final directory check"]) {
  test(`scratch handed off during ${phase} keeps its new ownership`, async (t) => {
    const f = fixture(t);
    const link = path.join(f.scratch, "link");
    fs.symlinkSync(f.home, link, process.platform === "win32" ? "junction" : "dir");
    const promises = await import("node:fs/promises");
    const method = phase === "traversal" ? "readdir" : "realpath";
    const original = promises.default[method];
    let visits = 0;
    let claimed = false;
    t.mock.method(promises.default, method, async (...args) => {
      const value = await original(...args);
      if (path.resolve(args[0]) === path.resolve(f.scratch) && ++visits === (phase === "traversal" ? 1 : 2)) {
        claimed = true;
        const next = { ...f.session, id: "next" };
        f.cleanup.opened(next);
        await f.cleanup.closed(next, true);
      }
      return value;
    });
    f.cleanup.opened(f.session);
    await f.cleanup.closed(f.session);
    assert.equal(claimed, true);
    assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
    assert.equal(f.ledger().find((entry) => entry.id === "next").scratchDone, undefined);
    if (phase === "traversal") assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(f.warnings, []);
  });
}

for (const claim of ["open pane", "recent close", "pin", "aliased open pane", "aliased recent close"]) {
  test(`a worktree claimed by a ${claim} during backup survives`, async (t) => {
    const f = fixture(t);
    const { target } = repo(f);
    await eligible(f);
    const pins = [];
    let panes = [];
    const cleanup = createPaneCleanup({ ...f.options, pinned: () => pins });
    cleanup.start(() => panes);
    t.after(() => cleanup.dispose());
    const promises = await import("node:fs/promises");
    const original = promises.default.link;
    let claimed = false;
    const aliased = claim.startsWith("aliased ");
    const kind = aliased ? claim.slice(8) : claim;
    const alias = path.join(f.home, "project");
    if (aliased) fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
    const next = { ...f.session, id: "next", cwd: path.join(aliased ? alias : target, "not-created") };
    t.mock.method(promises.default, "link", async (...args) => {
      const value = await original(...args);
      if (!claimed) {
        claimed = true;
        if (kind === "pin") pins.push(target);
        else {
          cleanup.opened(next);
          if (kind === "open pane") panes = [next];
          else await cleanup.closed(next, true);
        }
      }
      return value;
    });
    await cleanup.sweep();
    assert.equal(claimed, true);
    assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
    assert.equal(git(target, "status", "--porcelain"), "");
    assert.equal(f.ledger().filter((entry) => entry.cwd === target).every((entry) => !entry.worktreeDone), true);
    assert.deepEqual(fs.readdirSync(f.worktreeRoot), ["worker"]);
    assert.deepEqual(f.warnings, []);
    if (kind === "open pane") await cleanup.closed(next, true);
    panes = [];
    pins.length = 0;
    f.advance(4 * DAY_MS);
    await cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
    if (aliased) fs.unlinkSync(alias);
  });
}

for (const gate of ["open pane", "unclosed ledger", "recent close"]) {
  for (const missing of [false, true]) {
    test(`a symlinked pane ${gate} protects its worktree${missing ? " with a missing child" : ""}`, async (t) => {
      const f = fixture(t);
      const { target } = repo(f);
      const alias = path.join(f.home, "project");
      fs.symlinkSync(target, alias, process.platform === "win32" ? "junction" : "dir");
      await eligible(f);
      const next = { ...f.session, id: "next", label: "OTHER", cwd: missing ? path.join(alias, "not-created", "child") : alias };
      if (gate === "open pane") f.open([next]);
      else {
        f.cleanup.opened(next);
        if (gate === "recent close") await f.cleanup.closed(next, true);
      }
      await f.cleanup.sweep();
      assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
      assert.deepEqual(f.warnings, []);
      fs.unlinkSync(alias);
      f.open([]);
      if (gate === "unclosed ledger") await f.cleanup.closed(next, true);
      f.advance(4 * DAY_MS);
      await f.cleanup.sweep();
      assert.equal(fs.existsSync(target), false);
    });
  }
}

for (const origin of ["worktree", "scratch"]) {
  test(`deep ordinary ${origin} folders do not block an unrelated worktree`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo(f);
    const root = origin === "worktree" ? path.join(f.worktreeRoot, "other") : path.join(f.tempRoot, "wink-OTHER");
    if (origin === "worktree") git(main, "worktree", "add", "--quiet", "-b", "other", root);
    fs.mkdirSync(path.join(root, "src", "components", "button", "deep", "child"), { recursive: true });
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(root), true);
    assert.deepEqual(f.warnings, []);
  });
}

test("a confirmed non-worktree ledger row finishes without repeated warnings", async (t) => {
  const f = fixture(t);
  f.session.cwd = path.join(f.worktreeRoot, "plain");
  fs.mkdirSync(f.session.cwd);
  fs.writeFileSync(path.join(f.session.cwd, "file"), "user data");
  await eligible(f);
  await f.cleanup.sweep();
  assert.deepEqual(f.ledger(), []);
  await f.cleanup.sweep();
  assert.deepEqual(f.warnings, []);
  assert.equal(fs.readFileSync(path.join(f.session.cwd, "file"), "utf8"), "user data");
});

test("natural exit starts retention without removing a visible pane's scratch", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const owner = { id: 1, send() {}, isDestroyed: () => false };
  let exit;
  const host = createTerminalHost({
    authorize() {}, owner: () => owner, resolveCwd: async () => target, now: f.options.now,
    platform: "linux", env: { SHELL: "/bin/sh", TEMP: f.tempRoot }, freeMemory: () => 64 * 1024 ** 3,
    paneCleanup: f.cleanup,
    loadPty: () => ({ spawn: () => ({ onData() {}, onExit(cb) { exit = cb; }, write() {}, resize() {}, kill() {} }) }),
  });
  t.after(() => host.dispose());
  const pane = await host.openForBot("bot", { label: "TEST", command: "codex test" });
  host.attendBot("bot", pane.sessionId, "report");
  exit({ exitCode: 0 });
  await f.cleanup.flush();
  assert.equal(f.ledger()[0].closedAt, f.options.now());
  assert.equal(fs.existsSync(f.scratch), true);
  f.advance(4 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(f.scratch), true);
  await host.dispose();
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(f.scratch), false);
  assert.equal(fs.existsSync(target), false);
});

test("scratch reopened during a throttled walk retains its files and links", async (t) => {
  const f = fixture(t);
  const marker = path.join(f.scratch, "next");
  const link = path.join(f.scratch, "z-link");
  fs.writeFileSync(marker, "keep");
  fs.symlinkSync(f.home, link, process.platform === "win32" ? "junction" : "dir");
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  const promises = await import("node:fs/promises");
  const lstat = promises.default.lstat;
  let reopened = false;
  t.mock.method(promises.default, "lstat", async (...args) => {
    const stat = await lstat(...args);
    if (args[0] === marker) {
      reopened = true;
      f.open([{ id: "other", label: "OTHER", cwd: f.scratch }]);
      time += 250;
    }
    if (args[0] === link) f.open([]);
    return stat;
  });
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(reopened, true);
  assert.equal(fs.readFileSync(marker, "utf8"), "keep");
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.deepEqual(f.warnings, []);
});

test("scratch reopened inside the throttle window keeps its links", async (t) => {
  const f = fixture(t);
  const marker = path.join(f.scratch, "next");
  const link = path.join(f.scratch, "z-link");
  fs.writeFileSync(marker, "keep");
  fs.symlinkSync(f.home, link, process.platform === "win32" ? "junction" : "dir");
  const promises = await import("node:fs/promises");
  const lstat = promises.default.lstat;
  let reopened = false;
  t.mock.method(promises.default, "lstat", async (...args) => {
    const stat = await lstat(...args);
    if (args[0] === marker && !reopened) {
      reopened = true;
      f.open([{ id: "other", label: "OTHER", cwd: f.scratch }]);
    }
    return stat;
  });
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(reopened, true);
  assert.equal(fs.readFileSync(marker, "utf8"), "keep");
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.deepEqual(f.warnings, []);
});

test("large scratch cleanup bounds synchronous filesystem calls with a full ledger", async (t) => {
  const f = fixture(t);
  for (let index = 0; index < 20_000; index++) fs.writeFileSync(path.join(f.scratch, `file-${index}`), "");
  f.cleanup.opened(f.session);
  const entries = f.ledger();
  for (let index = 0; index < 999; index++) entries.push({ ...entries[0], id: `old-${index}`, scratch: path.join(f.tempRoot, `wink-OLD-${index}`) });
  fs.writeFileSync(path.join(f.home, ".orbit", "pane-ledger.json"), JSON.stringify(entries));
  const cleanup = createPaneCleanup(f.options);
  cleanup.start(() => [{ id: "other", label: "OTHER", cwd: f.home }]);
  t.after(() => cleanup.dispose());
  let calls = 0;
  const lstatSync = fs.lstatSync;
  const realpathSync = fs.realpathSync.native;
  t.after(() => { fs.lstatSync = lstatSync; fs.realpathSync.native = realpathSync; });
  fs.lstatSync = (...args) => { calls++; return lstatSync(...args); };
  fs.realpathSync.native = (...args) => { calls++; return realpathSync(...args); };
  const promises = await import("node:fs/promises");
  const lstat = promises.default.lstat;
  t.mock.method(promises.default, "lstat", (...args) => {
    if (calls > 500_000) throw new Error("cleanup sync filesystem budget exceeded");
    return lstat(...args);
  });
  await cleanup.closed(f.session);
  t.diagnostic(`sync filesystem calls: ${calls}`);
  assert.ok(calls < 500_000, `${calls} sync filesystem calls`);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.deepEqual(f.warnings, []);
});

test("superseded scratch entries do not scan roots before the eligible owner", async (t) => {
  const f = fixture(t);
  for (let index = 0; index < 49; index++) {
    const session = { ...f.session, id: `old-${index}` };
    f.cleanup.opened(session);
    await f.cleanup.closed(session, true);
  }
  f.advance(4 * DAY_MS);
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session, true);
  const promises = await import("node:fs/promises");
  const lstat = promises.default.lstat;
  const readdir = promises.default.readdir;
  let stats = 0;
  let reads = 0;
  t.mock.method(promises.default, "lstat", (...args) => {
    if (args[0] === f.worktreeRoot) stats++;
    return lstat(...args);
  });
  t.mock.method(promises.default, "readdir", (...args) => {
    if (args[0] === f.worktreeRoot) reads++;
    return readdir(...args);
  });
  await f.cleanup.sweep();
  assert.ok(stats <= 3, `${stats} root stats`);
  assert.equal(reads, 2);
  assert.equal(fs.existsSync(f.scratch), true);
  const first = stats;
  f.advance(4 * DAY_MS);
  await f.cleanup.sweep();
  assert.ok(stats > first && stats - first <= 10, `${stats - first} root stats`);
  assert.equal(reads, 5);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.deepEqual(f.warnings, []);
});

test("a large worktree scan bounds synchronous calls across queued scratch entries", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const folders = 20;
  const queued = 50;
  const hosts = [];
  for (let index = 0; index < folders; index++) {
    const folder = path.join(f.worktreeRoot, `host-${index}`);
    fs.mkdirSync(folder);
    hosts.push(folder);
    for (let file = 0; file < 2_000; file++) fs.writeFileSync(path.join(folder, `file-${file}`), "");
  }
  fs.symlinkSync(target, path.join(hosts.at(-1), "z-link"), process.platform === "win32" ? "junction" : "dir");
  for (let index = 0; index < queued; index++) {
    const session = { ...f.session, id: `queued-${index}`, label: `QUEUED-${index}` };
    fs.mkdirSync(path.join(f.tempRoot, `wink-${session.label}`));
    f.cleanup.mark(path.join(f.tempRoot, `wink-${session.label}`));
    f.cleanup.opened(session);
    await f.cleanup.closed(session, true);
  }
  f.advance(4 * DAY_MS);
  const budget = 2_000 * (folders + queued);
  let calls = 0;
  let reads = 0;
  const lstatSync = fs.lstatSync;
  const realpathSync = fs.realpathSync.native;
  t.after(() => { fs.lstatSync = lstatSync; fs.realpathSync.native = realpathSync; });
  fs.lstatSync = (...args) => { calls++; return lstatSync(...args); };
  fs.realpathSync.native = (...args) => { calls++; return realpathSync(...args); };
  const promises = await import("node:fs/promises");
  const lstat = promises.default.lstat;
  const readdir = promises.default.readdir;
  t.mock.method(promises.default, "lstat", (...args) => {
    if (calls > budget) throw new Error("cleanup sync filesystem budget exceeded");
    return lstat(...args);
  });
  t.mock.method(promises.default, "readdir", (...args) => {
    if (hosts.includes(args[0])) reads++;
    return readdir(...args);
  });
  await f.cleanup.sweep();
  t.diagnostic(`sync filesystem calls: ${calls}; unrelated folder reads: ${reads}`);
  assert.ok(calls < budget, `${calls} sync filesystem calls`);
  assert.equal(reads, folders);
  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.readdirSync(f.tempRoot).filter((name) => name.startsWith("wink-QUEUED-")).length, 0);
  assert.deepEqual(f.warnings, []);
});

for (const phase of ["before cleanup", "during traversal"]) {
  test(`an incoming link ${phase} preserves scratch`, async (t) => {
    const f = fixture(t);
    const host = path.join(f.worktreeRoot, "host");
    fs.mkdirSync(host);
    const link = path.join(host, "incoming");
    const create = () => fs.symlinkSync(path.join(f.scratch, "missing"), link, process.platform === "win32" ? "junction" : "dir");
    if (phase === "before cleanup") create();
    else {
      const promises = await import("node:fs/promises");
      const readdir = promises.default.readdir;
      let created = false;
      t.mock.method(promises.default, "readdir", async (...args) => {
        if (args[0] === f.scratch && !created) { created = true; create(); }
        return readdir(...args);
      });
    }
    f.cleanup.opened(f.session);
    await f.cleanup.closed(f.session);
    assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(f.warnings, []);
    fs.unlinkSync(link);
  });
}

test("overlapping TEMP roots preserve incoming links in unrestricted subfolders", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const host = path.join(f.tempRoot, "wink-HOST");
  const folder = path.join(host, "project");
  fs.mkdirSync(folder, { recursive: true });
  const link = path.join(folder, "incoming");
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  await eligible(f);
  const cleanup = createPaneCleanup({ ...f.options, tempRoot: host });
  cleanup.start(() => []);
  t.after(() => cleanup.dispose());
  await cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.equal(fs.realpathSync(link), fs.realpathSync(target));
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(link);
});

for (const claim of ["ledger row", "open pane"]) {
  test(`a scratch ${claim} during async ownership checks preserves its links`, async (t) => {
    const f = fixture(t);
    const link = path.join(f.scratch, "link");
    fs.symlinkSync(f.home, link, process.platform === "win32" ? "junction" : "dir");
    f.cleanup.opened(f.session);
    const other = { ...f.session, id: "other", label: "OTHER" };
    f.cleanup.opened(other);
    await f.cleanup.closed(other, true);
    const marker = path.join(f.tempRoot, "wink-OTHER");
    const promises = await import("node:fs/promises");
    const lstat = promises.default.lstat;
    const resolve = path.resolve;
    let claimed = false;
    let armed = false;
    t.mock.method(promises.default, "lstat", async (...args) => {
      const stat = await lstat(...args);
      if (args[0] === link) armed = true;
      return stat;
    });
    t.mock.method(path, "resolve", (...args) => {
      const file = resolve(...args);
      if (args[0] === marker && armed && !claimed) {
        claimed = true;
        queueMicrotask(() => {
          const next = { ...f.session, id: "next", label: "NEXT", cwd: f.scratch };
          if (claim === "ledger row") f.cleanup.opened({ ...next, label: f.session.label });
          else f.open([next]);
        });
      }
      return file;
    });
    await f.cleanup.closed(f.session);
    assert.equal(claimed, true);
    assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(f.warnings, []);
  });
}

test("a missing worktree root does not block reported scratch cleanup", async (t) => {
  const f = fixture(t);
  fs.rmdirSync(f.worktreeRoot);
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.deepEqual(f.warnings, []);
});

test("AF_UNIX sockets in TEMP do not block reported scratch cleanup", { skip: process.platform !== "win32" && "AF_UNIX reparse points are Windows-only" }, async (t) => {
  const f = fixture(t);
  const host = path.join(f.tempRoot, "wink-HOST");
  fs.mkdirSync(host);
  const script = "$s = [System.Net.Sockets.Socket]::new('Unix', 'Stream', 'Unspecified'); $s.Bind([System.Net.Sockets.UnixDomainSocketEndPoint]::new($env:PANE_CLEANUP_SOCKET)); Stop-Process -Id $PID -Force";
  for (const dir of [host, f.scratch]) {
    try { execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true, stdio: "ignore", env: { ...process.env, PANE_CLEANUP_SOCKET: path.join(dir, "control.sock") } }); } catch {}
    if (!fs.readdirSync(dir).includes("control.sock")) return t.skip("pwsh cannot create AF_UNIX sockets");
  }
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.deepEqual(f.jobs.filter((job) => job.ms === 60_000), []);
  assert.deepEqual(f.warnings, []);
});

test("a link appearing in the final scratch walk aborts removal", async (t) => {
  const f = fixture(t);
  const link = path.join(f.scratch, "late-link");
  const promises = await import("node:fs/promises");
  const readdir = promises.default.readdir;
  let visits = 0;
  t.mock.method(promises.default, "readdir", async (...args) => {
    if (args[0] === f.scratch && ++visits === 2) fs.symlinkSync(f.home, link, process.platform === "win32" ? "junction" : "dir");
    return readdir(...args);
  });
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.match(f.warnings[0]?.message ?? "", /link appeared during cleanup/);
});

test("a new incoming link during backup invalidates the sweep scan", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const host = path.join(f.worktreeRoot, "host");
  fs.mkdirSync(host);
  const link = path.join(host, "incoming");
  const promises = await import("node:fs/promises");
  const original = promises.default.link;
  let created = false;
  t.mock.method(promises.default, "link", async (...args) => {
    const result = await original(...args);
    if (!created) {
      created = true;
      fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    }
    return result;
  });
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(created, true);
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.equal(f.ledger().some((entry) => !entry.worktreeDone), true);
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(link);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
});

async function scratchRows(f, labels) {
  const rows = [];
  for (const label of labels) {
    const session = { ...f.session, id: label, label };
    const scratch = path.join(f.tempRoot, `wink-${label}`);
    if (!fs.existsSync(scratch)) { fs.mkdirSync(scratch); f.cleanup.mark(scratch); }
    f.cleanup.opened(session);
    await f.cleanup.closed(session, true);
    rows.push(scratch);
  }
  f.advance(4 * DAY_MS);
  return rows;
}

async function walkCounter(t, f) {
  const folders = Array.from({ length: 20 }, (_, index) => path.join(f.worktreeRoot, "host", `folder-${index}`));
  for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
  const promises = await import("node:fs/promises");
  const lstat = promises.default.lstat;
  let visits = 0;
  t.mock.method(promises.default, "lstat", (...args) => {
    if (folders.includes(args[0])) visits++;
    return lstat(...args);
  });
  return () => visits / folders.length;
}

test("a sweep walks the link roots once for every scratch it removes", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const rows = await scratchRows(f, ["TEST", "SECOND", "THIRD"]);
  const walks = await walkCounter(t, f);
  await f.cleanup.sweep();
  assert.deepEqual(rows.filter((row) => fs.existsSync(row)), []);
  assert.equal(walks(), 1);
  assert.deepEqual(f.warnings, []);
});

test("reported scratch closes walk the link roots once between them", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const walks = await walkCounter(t, f);
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.equal(walks(), 1);
  const second = path.join(f.tempRoot, "wink-SECOND");
  fs.mkdirSync(second);
  f.cleanup.mark(second);
  const session = { ...f.session, id: "pane-2", label: "SECOND | model | high" };
  f.cleanup.opened(session);
  await f.cleanup.closed(session);
  assert.equal(fs.existsSync(second), false);
  assert.equal(walks(), 1);
  assert.deepEqual(f.warnings, []);
});

test("a link made outside scratch after the sweep's link scan still blocks its delete", async (t) => {
  const f = fixture(t);
  const [first, late] = await scratchRows(f, ["TEST", "LATE"]);
  fs.writeFileSync(path.join(late, "file"), "late");
  const host = path.join(f.worktreeRoot, "host");
  fs.mkdirSync(host);
  const link = path.join(host, "incoming");
  const promises = await import("node:fs/promises");
  const rm = promises.default.rm;
  t.mock.method(promises.default, "rm", async (...args) => {
    const result = await rm(...args);
    if (args[0] === first && !fs.existsSync(link)) fs.symlinkSync(late, link, process.platform === "win32" ? "junction" : "dir");
    return result;
  });
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.readFileSync(path.join(late, "file"), "utf8"), "late");
  assert.equal(fs.realpathSync(link), fs.realpathSync(late));
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(link);
});

test("an outside junction re-pointed after the sweep's link scan still blocks its delete", async (t) => {
  const f = fixture(t);
  const [first, late] = await scratchRows(f, ["TEST", "LATE"]);
  fs.writeFileSync(path.join(late, "file"), "late");
  const kind = process.platform === "win32" ? "junction" : "dir";
  const away = path.join(f.home, "away");
  const hop = path.join(f.home, "hop");
  fs.mkdirSync(away);
  fs.symlinkSync(away, hop, kind);
  const host = path.join(f.worktreeRoot, "host");
  fs.mkdirSync(host);
  const link = path.join(host, "incoming");
  fs.symlinkSync(hop, link, kind);
  const promises = await import("node:fs/promises");
  const rm = promises.default.rm;
  t.mock.method(promises.default, "rm", async (...args) => {
    const result = await rm(...args);
    if (args[0] === first) {
      fs.unlinkSync(hop);
      fs.symlinkSync(late, hop, kind);
    }
    return result;
  });
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.readFileSync(path.join(late, "file"), "utf8"), "late");
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(link);
  fs.unlinkSync(hop);
});

test("a link made while the sweep re-checks a change still blocks its delete", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const [first, late] = await scratchRows(f, ["TEST", "LATE"]);
  fs.writeFileSync(path.join(late, "file"), "late");
  const host = path.join(f.worktreeRoot, "host");
  fs.mkdirSync(host);
  const [one, two] = ["one", "two"].map((name) => path.join(host, name));
  const link = path.join(host, "incoming");
  const promises = await import("node:fs/promises");
  const rm = promises.default.rm;
  t.mock.method(promises.default, "rm", async (...args) => {
    const result = await rm(...args);
    if (args[0] === first) fs.mkdirSync(one);
    return result;
  });
  const lstat = promises.default.lstat;
  t.mock.method(promises.default, "lstat", (...args) => {
    if (args[0] === one && !fs.existsSync(two)) fs.mkdirSync(two);
    else if (args[0] === two && !fs.existsSync(link)) fs.symlinkSync(late, link, "junction");
    return lstat(...args);
  });
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.readFileSync(path.join(late, "file"), "utf8"), "late");
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(link);
});

test("a link missed by a rebuilt index that went stale still blocks its delete", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  await scratchRows(f, ["TEST"]);
  const host = path.join(f.worktreeRoot, "host");
  fs.mkdirSync(host);
  const other = path.join(f.tempRoot, "wink-OTHER");
  fs.mkdirSync(other);
  const link = path.join(host, "incoming");
  const roots = [];
  const watch = fs.watch;
  t.mock.method(fs, "watch", (...args) => {
    const watcher = watch(...args);
    if (args[0] === f.worktreeRoot) roots.push(watcher);
    return watcher;
  });
  const promises = await import("node:fs/promises");
  let lost = false;
  const readdir = promises.default.readdir;
  t.mock.method(promises.default, "readdir", (...args) => {
    if (args[0] === f.scratch && !lost) { lost = true; roots.at(-1).emit("error", new Error("overflow")); }
    return readdir(...args);
  });
  const lstat = promises.default.lstat;
  t.mock.method(promises.default, "lstat", (...args) => {
    if (args[0] === other && lost && !fs.existsSync(link)) {
      fs.symlinkSync(f.scratch, link, "junction");
      roots.at(-1).emit("error", new Error("overflow"));
    }
    return lstat(...args);
  });
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
  assert.deepEqual(f.warnings, []);
  fs.rmSync(link, { force: true });
});

async function staleTwice(t, f, fallback) {
  await scratchRows(f, ["TEST"]);
  fs.mkdirSync(path.join(f.worktreeRoot, "host"));
  const other = path.join(f.tempRoot, "wink-OTHER");
  fs.mkdirSync(other);
  const roots = [];
  const watch = fs.watch;
  t.mock.method(fs, "watch", (...args) => {
    const watcher = watch(...args);
    if (args[0] === f.worktreeRoot) roots.push(watcher);
    return watcher;
  });
  const promises = await import("node:fs/promises");
  let builds = -1;
  const readdir = promises.default.readdir;
  t.mock.method(promises.default, "readdir", (...args) => {
    if (args[0] === f.scratch && builds === -1) {
      builds = 0;
      roots.at(-1).emit("error", new Error("overflow"));
    }
    return readdir(...args);
  });
  const lstat = promises.default.lstat;
  t.mock.method(promises.default, "lstat", (...args) => {
    if (args[0] === other && builds >= 0) {
      builds++;
      if (builds === 1) roots.at(-1).emit("error", new Error("overflow"));
      if (builds === 2) fallback(roots.at(-1));
    }
    return lstat(...args);
  });
}

test("a link made after a fallback walk whose watcher fails still blocks its delete", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const link = path.join(f.worktreeRoot, "host", "incoming");
  await staleTwice(t, f, (watcher) => {
    fs.symlinkSync(f.scratch, link, "junction");
    watcher.emit("error", new Error("overflow"));
  });
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
  assert.deepEqual(f.warnings, []);
  fs.rmSync(link, { force: true });
});

test("a worktree root recreated during a fallback walk still blocks its delete", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const aside = path.join(f.home, "aside");
  const link = path.join(f.worktreeRoot, "incoming");
  await staleTwice(t, f, () => {
    fs.renameSync(f.worktreeRoot, aside);
    fs.mkdirSync(f.worktreeRoot);
    fs.symlinkSync(f.scratch, link, "junction");
  });
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
  assert.deepEqual(f.warnings, []);
  fs.rmSync(link, { force: true });
});

test("a link queued during a fallback walk still blocks its delete", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const link = path.join(f.worktreeRoot, "host", "incoming");
  await staleTwice(t, f, () => fs.symlinkSync(f.scratch, link, "junction"));
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
  assert.deepEqual(f.warnings, []);
  fs.rmSync(link, { force: true });
});

test("a link in a worktree root renamed aside and recreated still blocks its delete", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  await scratchRows(f, ["TEST"]);
  const aside = path.join(f.home, "aside");
  const link = path.join(f.worktreeRoot, "incoming");
  const promises = await import("node:fs/promises");
  const readdir = promises.default.readdir;
  t.mock.method(promises.default, "readdir", (...args) => {
    if (args[0] === f.scratch && !fs.existsSync(aside)) {
      fs.renameSync(f.worktreeRoot, aside);
      fs.mkdirSync(f.worktreeRoot);
      fs.symlinkSync(f.scratch, link, "junction");
    }
    return readdir(...args);
  });
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(aside), true);
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
  assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => [line.reason, line.cause]), [["doubt", "moved"]]);
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(link);
});

function openWatchers(t) {
  const open = new Map();
  const watch = fs.watch;
  t.mock.method(fs, "watch", (...args) => {
    const watcher = watch(...args);
    open.set(watcher, args[0]);
    const close = watcher.close.bind(watcher);
    watcher.close = () => { open.delete(watcher); close(); };
    return watcher;
  });
  return open;
}

test("link watchers stay between runs and none outlives dispose", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const open = openWatchers(t);
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(fs.existsSync(f.scratch), false);
  const kept = [...open.keys()];
  assert.ok(kept.length >= 2, `${kept.length} watchers`);
  await scratchRows(f, ["FAILS"]);
  const promises = await import("node:fs/promises");
  t.mock.method(promises.default, "rm", async () => { throw Object.assign(new Error("disk failure"), { code: "EIO" }); });
  await f.cleanup.sweep();
  assert.match(f.warnings[0]?.message ?? "", /disk failure/);
  assert.deepEqual(kept.filter((watcher) => !open.has(watcher)), []);
  f.cleanup.dispose();
  assert.equal(open.size, 0);
});

test("a kept watcher is closed as soon as its folder is deleted", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const host = path.join(f.worktreeRoot, "host");
  fs.mkdirSync(path.join(host, "inner"), { recursive: true });
  const open = openWatchers(t);
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  const watching = () => [...open.values()].includes(host);
  assert.equal(watching(), true);
  fs.rmSync(host, { recursive: true });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(watching(), false);
  assert.deepEqual(f.warnings, []);
});

test("a link made in a folder flooded with changes between runs still blocks the delete", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const inner = path.join(f.worktreeRoot, "host", "inner");
  fs.mkdirSync(inner, { recursive: true });
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(fs.existsSync(f.scratch), false);
  const second = path.join(f.tempRoot, "wink-SECOND");
  fs.mkdirSync(second);
  f.cleanup.mark(second);
  fs.writeFileSync(path.join(second, "file"), "kept");
  // Small batches, so the watcher's own buffer never overflows and every change is counted.
  for (let index = 0; index < 1_200; index++) {
    fs.writeFileSync(path.join(inner, `file-${index}`), "");
    if (index % 20 === 0) await new Promise((resolve) => setTimeout(resolve, 2));
  }
  fs.symlinkSync(second, path.join(inner, "incoming"), "junction");
  const session = { ...f.session, id: "pane-2", label: "SECOND | model | high" };
  f.cleanup.opened(session);
  await f.cleanup.closed(session);
  assert.equal(fs.readFileSync(path.join(second, "file"), "utf8"), "kept");
  assert.match(fs.readFileSync(path.join(f.home, ".orbit", "cleanup.log"), "utf8"), /"kind":"kept".*wink-SECOND","reason":"linked"/);
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(path.join(inner, "incoming"));
});

test("a close after the kept link index lost its root events still removes the scratch", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const host = path.join(f.worktreeRoot, "host");
  fs.mkdirSync(host);
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  // One unbroken burst overflows the root watcher's buffer.
  for (let index = 0; index < 1_200; index++) fs.writeFileSync(path.join(host, `file-${index}`), "");
  await new Promise((resolve) => setTimeout(resolve, 200));
  const second = path.join(f.tempRoot, "wink-SECOND");
  fs.mkdirSync(second);
  f.cleanup.mark(second);
  const session = { ...f.session, id: "pane-2", label: "SECOND | model | high" };
  f.cleanup.opened(session);
  await f.cleanup.closed(session);
  assert.equal(fs.existsSync(second), false);
  assert.deepEqual(f.warnings, []);
});

test("reported scratch is removed and its junction target survives", async (t) => {
  const f = fixture(t);
  const target = path.join(f.home, "user-files");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "precious"), "survives");
  fs.mkdirSync(path.join(f.scratch, "nested"));
  fs.symlinkSync(target, path.join(f.scratch, "nested", "link"), process.platform === "win32" ? "junction" : "dir");
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.equal(fs.readFileSync(path.join(target, "precious"), "utf8"), "survives");
  assert.match(fs.readFileSync(path.join(f.home, ".orbit", "cleanup.log"), "utf8"), /"kind":"scratch"/);
  assert.equal(f.ledger()[0].reported, true);
});

test("short aliases remove reported scratch without following its junction", { skip: process.platform !== "win32" && "8.3 aliases require Windows" }, async (t) => {
  const f = fixture(t, true);
  if (!f) return;
  const target = path.join(f.home, "user-files");
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "precious"), "survives");
  fs.symlinkSync(target, path.join(f.scratch, "link"), "junction");
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.equal(fs.readFileSync(path.join(target, "precious"), "utf8"), "survives");
  assert.deepEqual(f.warnings, []);
});

test("short aliases preserve scratch claimed through a long cwd", { skip: process.platform !== "win32" && "8.3 aliases require Windows" }, async (t) => {
  const f = fixture(t, true);
  if (!f) return;
  f.open([{ id: "other", label: "OTHER", cwd: path.join(fs.realpathSync.native(f.scratch), "not-created") }]);
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
});

test("short aliases cannot bypass a newer long-path scratch hand-off", { skip: process.platform !== "win32" && "8.3 aliases require Windows" }, async (t) => {
  const f = fixture(t, true);
  if (!f) return;
  await eligible(f);
  const next = { ...f.session, id: "next", tempRoot: fs.realpathSync.native(f.tempRoot) };
  f.cleanup.opened(next);
  await f.cleanup.closed(next, true);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(f.scratch), true);
  f.advance(3 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(f.scratch), false);
});

for (const gate of ["TEMP root", "TEMP ancestor"]) {
  test(`scratch refuses a substituted junction at its ${gate}`, async (t) => {
    const f = fixture(t);
    const target = path.join(f.home, "user-files");
    const temp = path.join(target, "temp");
    const scratch = path.join(temp, "wink-TEST");
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, "precious"), "survives");
    const link = path.join(f.home, "original-temp");
    f.session.tempRoot = gate === "TEMP root" ? link : path.join(link, "temp");
    fs.mkdirSync(f.session.tempRoot, { recursive: true });
    f.cleanup.opened(f.session);
    fs.rmdirSync(f.session.tempRoot);
    if (gate === "TEMP ancestor") fs.rmdirSync(link);
    fs.symlinkSync(gate === "TEMP root" ? temp : target, link, process.platform === "win32" ? "junction" : "dir");
    await f.cleanup.closed(f.session);
    assert.equal(fs.readFileSync(path.join(scratch, "precious"), "utf8"), "survives");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    fs.unlinkSync(link);
  });
}

for (const source of ["default", "session"]) {
  for (const gate of ["root", "ancestor"]) {
    for (const delayed of [false, true]) {
      test(`symlinked TEMP ${gate} from ${source} removes ${delayed ? "expired" : "reported"} scratch`, async (t) => {
        const f = fixture(t);
        const link = path.join(f.home, "linked");
        fs.symlinkSync(gate === "root" ? f.tempRoot : f.home, link, process.platform === "win32" ? "junction" : "dir");
        const alias = gate === "root" ? link : path.join(link, "temp");
        const cleanup = createPaneCleanup({ ...f.options, tempRoot: source === "default" ? alias : f.tempRoot });
        cleanup.start(() => []);
        t.after(() => cleanup.dispose());
        const session = { ...f.session, tempRoot: source === "session" ? alias : undefined, reportAt: delayed ? 0 : f.session.reportAt };
        cleanup.opened(session);
        await cleanup.closed(session);
        if (delayed) {
          assert.equal(fs.existsSync(f.scratch), true);
          f.advance(DAY_MS);
          await cleanup.sweep();
        }
        assert.equal(fs.existsSync(f.scratch), false);
        assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
        assert.deepEqual(f.warnings, []);
        fs.unlinkSync(link);
      });
    }
  }
}

for (const gate of ["root", "ancestor"]) {
  test(`a symlinked TEMP ${gate} does not block worktree cleanup`, async (t) => {
    const f = fixture(t);
    const { target } = repo(f);
    const link = path.join(f.home, "linked");
    fs.symlinkSync(gate === "root" ? f.tempRoot : f.home, link, process.platform === "win32" ? "junction" : "dir");
    const cleanup = createPaneCleanup({ ...f.options, tempRoot: gate === "root" ? link : path.join(link, "temp") });
    cleanup.start(() => []);
    t.after(() => cleanup.dispose());
    const session = { ...f.session, tempRoot: undefined };
    cleanup.opened(session);
    await cleanup.closed(session, true);
    f.advance(4 * DAY_MS);
    await cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(f.warnings, []);
    fs.unlinkSync(link);
  });
}

for (const missing of [false, true]) {
  test(`canonical TEMP ownership protects a pane using its scratch alias${missing ? " with a missing child" : ""}`, async (t) => {
    const f = fixture(t);
    const link = path.join(f.home, "linked");
    fs.symlinkSync(f.home, link, process.platform === "win32" ? "junction" : "dir");
    f.session.tempRoot = path.join(link, "temp");
    const cwd = path.join(link, "temp", "wink-TEST", ...(missing ? ["not-created", "child"] : []));
    f.open([{ id: "other", label: "OTHER", cwd }]);
    f.cleanup.opened(f.session);
    await f.cleanup.closed(f.session);
    assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
    f.open([]);
    f.advance(DAY_MS);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(f.scratch), false);
    assert.deepEqual(f.warnings, []);
    fs.unlinkSync(link);
  });
}

for (const gate of ["keep", "no report", "same nick", "cwd inside", "invalid nick", "not first field", "wrong scratch", "relative temp", "linked root"]) {
  test(`scratch protects ${gate}`, async (t) => {
    const f = fixture(t);
    if (gate === "no report") f.session.reportAt = 0;
    if (gate === "same nick") f.open([{ id: "other", label: "TEST | other", cwd: f.home }]);
    if (gate === "cwd inside") f.open([{ id: "other", label: "OTHER", cwd: path.join(f.scratch, "nested") }]);
    if (gate === "invalid nick") f.session.label = "../TEST | model";
    if (gate === "not first field") f.session.label = "invalid name | TEST";
    if (gate === "wrong scratch") f.session.tempRoot = path.join(f.home, "other-temp");
    if (gate === "relative temp") f.session.tempRoot = "relative-temp";
    let target;
    if (gate === "linked root") {
      target = path.join(f.home, "user-files");
      fs.renameSync(f.scratch, target);
      fs.symlinkSync(target, f.scratch, process.platform === "win32" ? "junction" : "dir");
    }
    f.cleanup.opened(f.session);
    await f.cleanup.closed(f.session, gate === "keep");
    assert.equal(fs.existsSync(f.scratch), true);
    if (target) {
      assert.equal(fs.existsSync(path.join(target, "file")), true);
      fs.unlinkSync(f.scratch);
    }
  });
}

test("kept scratch expires after three days and crash scratch after one", async (t) => {
  for (const keep of [true, false]) {
    const f = fixture(t);
    f.session.reportAt = 0;
    f.cleanup.opened(f.session);
    await f.cleanup.closed(f.session, keep);
    f.advance((keep ? 3 : 1) * DAY_MS - 1);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(f.scratch), true);
    f.advance(1);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(f.scratch), false);
  }
});

test("startup recovers an unclosed ledger row without resetting its crash age again", async (t) => {
  const f = fixture(t);
  f.cleanup.opened(f.session);
  const restarted = createPaneCleanup(f.options);
  restarted.start(() => []);
  t.after(() => restarted.dispose());
  assert.ok(f.ledger()[0].closedAt);
  f.advance(DAY_MS);
  await restarted.sweep();
  assert.equal(fs.existsSync(f.scratch), false);
});

test("an old scratch row cannot expire a newer hand-off", async (t) => {
  const f = fixture(t);
  await eligible(f);
  const next = { ...f.session, id: "next-pane" };
  f.cleanup.opened(next);
  await f.cleanup.closed(next, true);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(f.scratch), true);
  f.advance(3 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(f.scratch), false);
});

test("closed, kept, open and row-less marked scratch each go on their day and junction targets survive", async (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.scratch, ".wink-scratch"));
  const precious = path.join(f.home, "precious");
  fs.mkdirSync(precious);
  fs.writeFileSync(path.join(precious, "file"), "safe");
  const pane = (name) => ({ ...f.session, id: name, label: `${name} | model | high`, reportAt: null });
  const scratch = (name, linked = false) => {
    const dir = path.join(f.tempRoot, `wink-${name}`);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "file"), name);
    f.cleanup.mark(dir);
    if (linked) fs.symlinkSync(precious, path.join(dir, "link"), process.platform === "win32" ? "junction" : "dir");
    return dir;
  };
  const folders = [f.scratch, scratch("DONE", true), scratch("KEPT"), scratch("LIVE"), scratch("LOST", true), scratch("GHOST")];
  for (const dir of folders.slice(4)) f.cleanup.mark(dir);
  for (const name of ["DONE", "KEPT", "LIVE"]) f.cleanup.opened(pane(name));
  await f.cleanup.closed(pane("DONE"));
  await f.cleanup.closed(pane("KEPT"), true);
  f.open([pane("LIVE"), pane("GHOST")]);
  const left = () => folders.filter((dir) => fs.existsSync(dir)).map((dir) => path.basename(dir));
  await f.cleanup.sweep();
  assert.equal(left().length, 6);
  f.advance(2 * DAY_MS);
  const written = new Date(Date.now() + 2 * DAY_MS);
  fs.utimesSync(path.join(folders[4], "file"), written, written);
  await f.cleanup.sweep();
  assert.deepEqual(left(), ["wink-TEST", "wink-KEPT", "wink-LIVE", "wink-LOST", "wink-GHOST"]);
  f.advance(2 * DAY_MS);
  await f.cleanup.sweep();
  assert.deepEqual(left(), ["wink-TEST", "wink-LIVE", "wink-GHOST"]);
  assert.equal(fs.readFileSync(path.join(precious, "file"), "utf8"), "safe");
  assert.deepEqual(f.warnings, []);
});

test("scratch absent from the ledger is never swept", async (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.scratch, ".wink-scratch"));
  f.advance(10 * DAY_MS);
  await f.cleanup.sweep();
  f.advance(2 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(f.scratch), true);
});

test("a bot pane's new scratch gets Wink's mark and a folder already there gets none", async (t) => {
  const f = fixture(t);
  const marked = [];
  const host = paneHost(t, f, { ...f.cleanup, mark: (dir) => marked.push(dir) });
  await host.openForBot("bot", { label: "NEW", command: "codex test" });
  await host.openForBot("bot", { label: "TEST", command: "codex test" });
  assert.deepEqual(marked, [path.join(f.tempRoot, "wink-NEW")]);
});

test("a scratch the cleanup worker marks goes a quiet day after its row is gone", async (t) => {
  const f = fixture(t);
  const worker = createPaneCleanupWorker({ home: f.home, tempRoot: f.tempRoot, worktreeRoot: f.worktreeRoot, dataDir: path.join(f.home, ".orbit"), instance: "app", warn: (error) => f.warnings.push(error) });
  t.after(() => worker.dispose());
  worker.mark(f.scratch);
  await worker.flush();
  await sweeps(f);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.deepEqual(f.warnings, []);
});

test("a folder made in place of a row-less Wink scratch is kept on that scratch's day", async (t) => {
  const f = fixture(t);
  f.cleanup.mark(f.scratch);
  await f.cleanup.sweep();
  fs.rmSync(f.scratch, { recursive: true });
  fs.mkdirSync(f.scratch);
  fs.writeFileSync(path.join(f.scratch, "notes"), "mine");
  await sweeps(f);
  assert.equal(fs.existsSync(f.scratch), true);
});

test("a pane's safety copy stays while the pane is open, even with the pane's mark copied in", async (t) => {
  const f = fixture(t);
  await paneHost(t, f).openForBot("bot", { label: "LIVE", command: "codex test" });
  const safety = path.join(f.tempRoot, "wink-safety-LIVE-1119");
  fs.cpSync(path.join(f.tempRoot, "wink-LIVE"), safety, { recursive: true });
  fs.writeFileSync(path.join(safety, "status.txt"), " M file");
  await sweeps(f);
  assert.equal(fs.existsSync(safety), true);
  assert.deepEqual(f.warnings, []);
});

test("another Wink's live and kept scratch is never swept", async (t) => {
  const f = fixture(t);
  const host = paneHost(t, f, createPaneCleanup({ ...f.options, instance: "other" }));
  await host.openForBot("bot", { label: "THEIRS", command: "codex test" });
  const kept = await host.openForBot("bot", { label: "HANDOFF", command: "codex test" });
  await host.closeForBot("bot", kept.sessionId, true);
  await sweeps(f);
  assert.deepEqual(["wink-THEIRS", "wink-HANDOFF"].filter((name) => !fs.existsSync(path.join(f.tempRoot, name))), []);
  assert.deepEqual(f.warnings, []);
});

test("device downloads, release builds and a user's own wink- folder are never swept", async (t) => {
  const f = fixture(t);
  const folders = [fs.mkdtempSync(path.join(f.tempRoot, "wink-device-")), path.join(f.tempRoot, "wink-1.0.288-release"), path.join(f.tempRoot, "wink-notes")];
  for (const dir of folders) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "file"), "not a pane's");
  }
  await sweeps(f);
  assert.deepEqual(folders.filter((dir) => !fs.existsSync(dir)), []);
  assert.deepEqual(f.warnings, []);
});

test("startup and six-hour sweeps use unreferenced timers", (t) => {
  const f = fixture(t);
  assert.equal(f.jobs[0].ms, 1_000);
  f.jobs.shift().run();
  assert.equal(f.jobs[0].ms, 6 * 60 * 60_000);
});

test("starting cleanup twice keeps one disposable sweep timer", (t) => {
  const f = fixture(t);
  f.cleanup.start(() => []);
  assert.equal(f.jobs.length, 1);
  f.cleanup.dispose();
  assert.equal(f.jobs.length, 0);
});

test("a busy delete retries once after sixty seconds and rechecks open panes", async (t) => {
  const f = fixture(t);
  const promises = await import("node:fs/promises");
  const original = promises.default.rm;
  let attempts = 0;
  t.mock.method(promises.default, "rm", async (...args) => {
    if (args[0] === f.scratch) { attempts++; throw Object.assign(new Error("busy"), { code: "EBUSY" }); }
    return original(...args);
  });
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(attempts, 1);
  const retry = f.jobs.find((job) => job.ms === 60_000);
  assert.ok(retry);
  retry.run();
  await f.cleanup.flush();
  assert.equal(attempts, 2);
  assert.equal(f.jobs.filter((job) => job.ms === 60_000).length, 1);
  t.mock.restoreAll();
});

test("a busy retry preserves scratch claimed by a new pane", async (t) => {
  const f = fixture(t);
  const promises = await import("node:fs/promises");
  const original = promises.default.rm;
  let attempts = 0;
  t.mock.method(promises.default, "rm", async (...args) => {
    if (args[0] === f.scratch) { attempts++; throw Object.assign(new Error("busy"), { code: "EBUSY" }); }
    return original(...args);
  });
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  f.open([{ id: "new", label: "TEST", cwd: f.home }]);
  f.jobs.find((job) => job.ms === 60_000).run();
  await f.cleanup.flush();
  assert.equal(attempts, 1);
  assert.equal(fs.existsSync(f.scratch), true);
  t.mock.restoreAll();
});

test("a saved, clean, idle ledger worktree is removed without its branch or link target", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  const shared = path.join(f.home, "shared-packages");
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, "package"), "safe");
  fs.symlinkSync(shared, path.join(target, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
  assert.ok(f.priorities.length > 0);
  assert.ok(f.priorities.every(({ pid, priority }) => Number.isInteger(pid) && priority === os.constants.priority.PRIORITY_LOW));
  assert.deepEqual(f.warnings, []);
  assert.equal(fs.readFileSync(path.join(shared, "package"), "utf8"), "safe");
  assert.match(git(main, "branch", "--list", "test-worker"), /test-worker/);
  assert.doesNotMatch(git(main, "worktree", "list"), /worktrees[\\/]worker/);
});

test("removing a worktree leaves another worktree's registration untouched", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  const away = path.join(f.home, "away");
  fs.mkdirSync(away);
  git(main, "worktree", "add", "--quiet", "-b", "test-offline", path.join(away, "offline"));
  fs.renameSync(path.join(away, "offline"), path.join(away, "unplugged"));
  const admin = (name) => path.join(main, ".git", "worktrees", name);
  assert.equal(fs.existsSync(admin("offline")), true);
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
  assert.equal(fs.existsSync(admin("worker")), false);
  assert.equal(fs.existsSync(admin("offline")), true);
  assert.deepEqual(f.warnings, []);
});

for (const pin of ["volume root", "worker root"]) {
  test(`a pin on the ${pin} no longer keeps every worktree under it`, async (t) => {
    const f = fixture(t);
    const { target } = repo(f);
    await eligible(f);
    const cleanup = createPaneCleanup({ ...f.options, pinned: [pin === "volume root" ? path.parse(target).root : f.worktreeRoot] });
    cleanup.start(() => []);
    t.after(() => cleanup.dispose());
    await cleanup.sweep();
    assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
    assert.deepEqual(f.warnings, []);
  });
}

for (const run of ["sweep", "clean"]) {
  for (const gate of ["none", "bot in the copy", "bot inside the copy", "bot in its parent", "open pane", "unpushed", "recent close"]) {
    const goes = gate === "none";
    test(`with a bot in the home folder, ${run} ${goes ? "removes" : "keeps"} a closed clean copy: ${gate}`, async (t) => {
      const f = fixture(t);
      const { target } = repo(f, gate === "bot in its parent" ? "project/worker" : "worker");
      const data = path.join(f.home, "data");
      fs.mkdirSync(data);
      const cwd = { "bot in the copy": target, "bot inside the copy": path.join(target, "sub"), "bot in its parent": path.dirname(target) }[gate];
      fs.writeFileSync(path.join(data, "bots.json"), JSON.stringify([{ cwd: f.home }, ...cwd ? [{ cwd }] : []]));
      if (gate === "unpushed") {
        git(target, "switch", "--detach", "--quiet");
        fs.writeFileSync(path.join(target, "file"), "local commit");
        git(target, "commit", "--quiet", "-am", "local");
      }
      await eligible(f);
      if (gate === "recent close") {
        f.cleanup.opened({ ...f.session, id: "recent" });
        await f.cleanup.closed({ ...f.session, id: "recent" }, true);
      }
      const cleanup = createPaneCleanup({ ...f.options, pinned: () => readCleanupPins(data) });
      cleanup.start(() => gate === "open pane" ? [{ id: "other", label: "OTHER", cwd: path.join(target, "subfolder") }] : []);
      t.after(() => cleanup.dispose());
      await cleanup.measure();
      await cleanup[run]();
      assert.equal(fs.existsSync(target), !goes, f.warnings.map(String).join("\n"));
      if (!goes) assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), gate === "unpushed" ? "local commit" : "saved");
      assert.deepEqual(f.warnings, []);
    });
  }
}

test("scratch that a live worktree links into keeps its own junctions", async (t) => {
  const f = fixture(t);
  const host = path.join(f.worktreeRoot, "host");
  fs.mkdirSync(host);
  const incoming = path.join(host, "incoming");
  const outgoing = path.join(f.scratch, "outgoing");
  const kind = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(f.scratch, incoming, kind);
  fs.symlinkSync(f.home, outgoing, kind);
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
  assert.equal(fs.lstatSync(outgoing).isSymbolicLink(), true);
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(incoming);
  fs.unlinkSync(outgoing);
});

test("a candidate's own link does not count as an incoming link", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  fs.symlinkSync(process.platform === "win32" ? target : ".", path.join(target, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
});

for (const short of [false, true]) {
  test(`a tracked external symlink blocks unlinking other links${short ? " through a short alias" : ""}`, async (t) => {
    const f = fixture(t, short);
    if (!f) return;
    const { target } = repo(f);
    const { precious, link } = trackedLink(f, target);
    const ignored = path.join(target, "node_modules");
    fs.symlinkSync(f.home, ignored, process.platform === "win32" ? "junction" : "dir");
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(fs.lstatSync(ignored).isSymbolicLink(), true);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(precious, "file"), "utf8"), "safe");
    assert.equal(git(target, "status", "--porcelain"), "");
  });

  test(`a clean worktree preserves a tracked external symlink${short ? " through a short alias" : ""}`, { skip: short && process.platform !== "win32" && "8.3 aliases require Windows" }, async (t) => {
    const f = fixture(t, short);
    if (!f) return;
    const { target } = repo(f);
    const { precious, link } = trackedLink(f, target);
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
    assert.equal(fs.readFileSync(path.join(precious, "file"), "utf8"), "safe");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(git(target, "status", "--porcelain"), "");
    assert.deepEqual(f.warnings, []);
  });
}

for (const removed of ["tracked file", "whole worktree", "Git metadata", "partial success"]) {
  test(`a partial removal restores ${removed}`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo(f);
    const gitdir = git(target, "rev-parse", "--absolute-git-dir");
    const gitfile = fs.readFileSync(path.join(target, ".git"), "utf8");
    const execFile = childProcess.execFile;
    const failure = new Error("partial worktree removal");
    const dependency = path.join(target, "node_modules", "pkg.js");
    fs.mkdirSync(path.dirname(dependency));
    fs.writeFileSync(dependency, "built");
    let attempted = false;
    t.mock.method(childProcess, "execFile", (file, args, options, callback) => {
      if (file !== "git" || args[2] !== "worktree" || args[3] !== "remove") return execFile(file, args, options, callback);
      attempted = true;
      return execFile(file, ["--version"], options, () => {
        if (removed === "whole worktree") fs.rmSync(target, { recursive: true });
        else {
          fs.unlinkSync(path.join(target, ".git"));
          fs.unlinkSync(path.join(target, "file"));
          if (removed === "Git metadata" || removed === "partial success") fs.rmSync(gitdir, { recursive: true });
        }
        callback(removed === "partial success" ? null : failure, "");
      });
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(attempted, true);
    assert.equal(fs.readFileSync(path.join(target, ".git"), "utf8"), gitfile);
    assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
    assert.equal(git(target, "status", "--porcelain"), "");
    assert.match(git(main, "worktree", "list"), /worktrees[\\/]worker/);
    assert.equal(f.ledger().some((entry) => !entry.worktreeDone), true);
    assert.equal(fs.readFileSync(dependency, "utf8"), "built");
    if (removed === "partial success") assert.match(f.warnings[0].message, /incomplete/);
    else assert.deepEqual(f.warnings, [failure]);
    assert.deepEqual(fs.readdirSync(f.worktreeRoot), ["worker"]);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    f.advance(DAY_MS);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(f.ledger(), []);
    assert.deepEqual(fs.readdirSync(f.worktreeRoot), []);
  });
}

test("a backup failure preserves the worktree before removal", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const gitfile = fs.readFileSync(path.join(target, ".git"), "utf8");
  const promises = await import("node:fs/promises");
  const failure = Object.assign(new Error("backup denied"), { code: "EACCES" });
  t.mock.method(promises.default, "link", async () => { throw failure; });
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(target, ".git"), "utf8"), gitfile);
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.equal(git(target, "status", "--porcelain"), "");
  assert.equal(f.ledger().some((entry) => !entry.worktreeDone), true);
  assert.deepEqual(f.warnings, [failure]);
  assert.deepEqual(fs.readdirSync(f.worktreeRoot), ["worker"]);
});

for (const code of ["EMLINK", "UNKNOWN"]) {
  test(`cleanup-stuck 1: ${code} cannot stop dependency cleanup`, async (t) => {
    const f = fixture(t);
    const { target } = repo(f);
    const store = path.join(f.home, "store-file");
    const modules = path.join(target, "node_modules");
    fs.writeFileSync(store, "dependency");
    fs.mkdirSync(modules);
    fs.linkSync(store, path.join(modules, "package.js"));
    let dependencyBackups = 0;
    const promises = (await import("node:fs/promises")).default;
    const link = promises.link;
    const copyFile = promises.copyFile;
    t.mock.method(promises, "link", async (file, copy) => {
      if (path.basename(file) === "file" || file.startsWith(modules + path.sep)) {
        if (file.startsWith(modules + path.sep)) dependencyBackups++;
        throw Object.assign(new Error("hardlink limit"), { code });
      }
      return link(file, copy);
    });
    t.mock.method(promises, "copyFile", (file, ...args) => {
      if (file.startsWith(modules + path.sep)) dependencyBackups++;
      return copyFile(file, ...args);
    });
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
    assert.equal(dependencyBackups, 0);
    assert.equal(fs.readFileSync(store, "utf8"), "dependency");
  });
}

test("cleanup-stuck 2: a removal failure backs off for a day", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const failure = Object.assign(new Error("backup denied"), { code: "EACCES" });
  const promises = (await import("node:fs/promises")).default;
  const link = t.mock.method(promises, "link", async () => { throw failure; });
  await eligible(f);
  await f.cleanup.sweep();
  const [entry] = f.ledger();
  assert.equal(entry.kept, "remove error");
  assert.equal(entry.checkedAt, f.options.now());
  await f.cleanup.sweep();
  assert.deepEqual(f.warnings, [failure]);
  link.mock.restore();
  f.advance(DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
});

function discarded(f, ...paths) {
  const records = {};
  for (const dir of paths) {
    const { dev, ino } = fs.lstatSync(dir, { bigint: true });
    records[dir] = `${dev}:${ino}`;
  }
  fs.writeFileSync(path.join(f.home, ".orbit", "cleanup-discards.json"), JSON.stringify(records));
}

test("cleanup-stuck 3: old empty folders and abandoned backups go while user files stay", async (t) => {
  const f = fixture(t);
  const folders = ["empty", ".pane-cleanup-oldOne", ".pane-cleanup-saveMe", ".pane-cleanup-done01-discard", "user-data", "recent"].map((name) => path.join(f.worktreeRoot, name));
  const [empty, backup, recovery, discard, data, recent] = folders;
  for (const dir of folders) fs.mkdirSync(dir);
  fs.mkdirSync(path.join(backup, "tree"));
  fs.writeFileSync(path.join(backup, "tree", "file"), "saved elsewhere");
  fs.mkdirSync(path.join(recovery, "git"));
  fs.mkdirSync(path.join(discard, "git"));
  fs.writeFileSync(path.join(discard, "git", "HEAD"), "completed");
  discarded(f, backup, discard);
  fs.writeFileSync(path.join(data, "file"), "user data");
  f.advance(DAY_MS + 1_000);
  fs.utimesSync(recent, f.options.now() / 1_000, f.options.now() / 1_000);
  await f.cleanup.measure();
  const { cleaned } = await f.cleanup.clean();
  assert.equal(cleaned.removed, 3);
  assert.equal(fs.existsSync(empty), false);
  assert.equal(fs.existsSync(backup), false);
  assert.equal(fs.existsSync(discard), false);
  assert.equal(fs.readFileSync(path.join(data, "file"), "utf8"), "user data");
  assert.equal(fs.existsSync(recovery), true);
  assert.equal(fs.existsSync(recent), true);
  assert.ok(cleaned.kept.some(({ reason, names }) => reason === "unsure" && names.includes("user-data")));
});

test("an old recovery wrapper with a recently edited file is kept", async (t) => {
  const f = fixture(t);
  const backup = path.join(f.worktreeRoot, ".pane-cleanup-abc123");
  const folder = path.join(backup, "tree", "notes");
  const draft = path.join(folder, "draft.txt");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(draft, "first draft");
  discarded(f, backup);
  const old = new Date(f.options.now() - 3 * DAY_MS);
  for (const dir of [backup, path.join(backup, "tree"), folder]) fs.utimesSync(dir, old, old);
  fs.writeFileSync(draft, "edited today");

  await f.cleanup.sweep();

  assert.equal(fs.readFileSync(draft, "utf8"), "edited today");
  assert.deepEqual(f.warnings, []);
});

test("an abandoned backup with an old directory link is removed without following it", async (t) => {
  const f = fixture(t);
  const backup = path.join(f.worktreeRoot, ".pane-cleanup-abc123");
  const tree = path.join(backup, "tree");
  const link = path.join(tree, "linked");
  fs.mkdirSync(tree, { recursive: true });
  fs.symlinkSync(f.scratch, link, process.platform === "win32" ? "junction" : "dir");
  const old = new Date(f.options.now() - 3 * DAY_MS);
  fs.lutimesSync(link, old, old);
  for (const dir of [backup, tree]) fs.utimesSync(dir, old, old);
  discarded(f, backup);

  await f.cleanup.sweep();

  assert.equal(fs.existsSync(backup), false);
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
  assert.deepEqual(f.warnings, []);
});

for (const [phase, visit] of [["empty folder measurement", 1], ["backup measurement", 2], ["backup unlinking", 4]]) {
  test(`a link added during ${phase} keeps the loose folder`, async (t) => {
    const f = fixture(t);
    const empty = phase.startsWith("empty");
    const target = path.join(f.worktreeRoot, empty ? "empty" : ".pane-cleanup-abcdef");
    const dest = empty ? target : path.join(target, "tree");
    const host = path.join(f.worktreeRoot, "host");
    fs.mkdirSync(dest, { recursive: true });
    fs.mkdirSync(host);
    if (!empty) fs.writeFileSync(path.join(dest, "file"), "saved");
    if (!empty) discarded(f, target);
    const link = path.join(host, "incoming");
    f.advance(DAY_MS + 1_000);
    await f.cleanup.measure();
    const promises = (await import("node:fs/promises")).default;
    const readdir = promises.readdir;
    let visits = 0;
    t.mock.method(promises, "readdir", (file, ...args) => {
      if (path.resolve(file) === target && args[0]?.withFileTypes && ++visits === visit) fs.symlinkSync(dest, link, process.platform === "win32" ? "junction" : "dir");
      return readdir(file, ...args);
    });
    const { cleaned } = await f.cleanup.clean();
    assert.deepEqual(f.warnings, []);
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.equal(fs.existsSync(link), true);
    if (!empty) assert.equal(fs.readFileSync(path.join(link, "file"), "utf8"), "saved");
    assert.ok(cleaned.kept.some(({ reason, names }) => reason === "inUse" && names.includes(path.basename(target))));
  });
}

test("cleanup-stuck 5: a kept worktree's dependency junction keeps its provider", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  const consumer = path.join(f.worktreeRoot, "consumer");
  git(main, "worktree", "add", "--quiet", "-b", "consumer", consumer);
  fs.writeFileSync(path.join(consumer, "file"), "consumer work");
  const modules = path.join(target, "node_modules");
  fs.mkdirSync(modules);
  fs.writeFileSync(path.join(modules, "index.js"), "dependency");
  fs.symlinkSync(modules, path.join(consumer, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  await eligible(f);
  f.open([{ id: "live-consumer", cwd: consumer }]);
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(consumer, "node_modules", "index.js"), "utf8"), "dependency");
  f.open([]);
  f.advance(DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.readFileSync(path.join(consumer, "node_modules", "index.js"), "utf8"), "dependency");
  assert.equal(fs.readFileSync(path.join(consumer, "file"), "utf8"), "consumer work");
  assert.deepEqual(f.warnings, []);
});

test("cleanup-stuck 6: a custom root also sweeps worktrees in the default root", async (t) => {
  const f = fixture(t);
  const worktreeRoot = path.join(f.home, "orbit-wt");
  fs.mkdirSync(worktreeRoot);
  const { main, target } = repo({ ...f, worktreeRoot });
  const unseen = path.join(worktreeRoot, "unseen");
  git(main, "worktree", "add", "--quiet", "-b", "unseen", unseen);
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(unseen), true);
  f.advance(DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(unseen), true);
});

test("cleanup-stuck 7: a node_modules junction created after unlinkLinks preserves its target", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const precious = path.join(f.home, "precious");
  fs.mkdirSync(precious);
  fs.writeFileSync(path.join(precious, "secret.txt"), "survives");
  const link = path.join(target, "node_modules");
  const promises = (await import("node:fs/promises")).default;
  const mkdtemp = promises.mkdtemp;
  let injected = false;
  t.mock.method(promises, "mkdtemp", async (...args) => {
    if (!injected && String(args[0]).includes(".pane-cleanup-")) {
      injected = true;
      fs.symlinkSync(precious, link, process.platform === "win32" ? "junction" : "dir");
    }
    return mkdtemp(...args);
  });
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(injected, true);
  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.readFileSync(path.join(precious, "secret.txt"), "utf8"), "survives");
  assert.match(f.warnings[0]?.message ?? "", /unsupported cleanup backup entry/);
  fs.unlinkSync(link);
});

test("a nested junction created after unlinking stays with its target", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const precious = path.join(f.home, "precious");
  fs.mkdirSync(precious);
  fs.writeFileSync(path.join(precious, "secret.txt"), "survives");
  const modules = path.join(target, "node_modules");
  fs.mkdirSync(modules);
  const link = path.join(modules, "pkg");
  const promises = (await import("node:fs/promises")).default;
  const mkdtemp = promises.mkdtemp;
  let injected = false;
  t.mock.method(promises, "mkdtemp", async (...args) => {
    if (!injected && String(args[0]).includes(".pane-cleanup-")) {
      injected = true;
      fs.symlinkSync(precious, link, process.platform === "win32" ? "junction" : "dir");
    }
    return mkdtemp(...args);
  });
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(injected, true);
  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(precious, "secret.txt"), "utf8"), "survives");
  assert.deepEqual(f.warnings, []);
});

for (const legacy of ["junction", "file"]) {
  test(`cleanup-stuck 9: a legacy orbit-wt ${legacy} does not block a custom root or scratch`, async (t) => {
    const f = fixture(t);
    const legacyRoot = path.join(f.home, "orbit-wt");
    if (legacy === "junction") fs.symlinkSync(f.worktreeRoot, legacyRoot, process.platform === "win32" ? "junction" : "dir");
    else fs.writeFileSync(legacyRoot, "not a folder");
    const { target } = repo(f);
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(f.scratch), false);
    assert.deepEqual(f.warnings, []);
    if (legacy === "junction") {
      assert.equal(fs.lstatSync(legacyRoot).isSymbolicLink(), true);
      fs.unlinkSync(legacyRoot);
    }
  });
}

test("cleanup-stuck 10: a cached non-git folder is skipped while unchanged and cleaned once emptied", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const folder = path.join(f.worktreeRoot, "notes");
  fs.mkdirSync(folder);
  const note = path.join(folder, "file");
  fs.writeFileSync(note, "keep");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(f.scratch), false);
  assert.equal(fs.existsSync(folder), true);
  const promises = (await import("node:fs/promises")).default;
  let reads = 0;
  for (const method of ["lstat", "readdir", "opendir"]) {
    const original = promises[method];
    t.mock.method(promises, method, (...args) => {
      if (String(args[0]).startsWith(folder)) reads++;
      return original(...args);
    });
  }
  await f.cleanup.sweep();
  assert.equal(reads, 0);
  t.mock.restoreAll();
  fs.unlinkSync(note);
  const next = { ...f.session, id: "pane-2", label: "NEXT | model | high" };
  const nextScratch = path.join(f.tempRoot, "wink-NEXT");
  fs.mkdirSync(nextScratch);
  f.cleanup.mark(nextScratch);
  f.cleanup.opened(next);
  await f.cleanup.closed(next, true);
  f.advance(4 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(nextScratch), false);
  assert.equal(fs.existsSync(folder), false);
  assert.deepEqual(f.warnings, []);
});

for (const origin of ["worktree", "scratch"]) {
  test(`deep incoming ${origin} links retain their destination`, async (t) => {
    const f = fixture(t);
    const { target } = repo(f);
    const root = origin === "worktree" ? path.join(f.worktreeRoot, "host") : path.join(f.tempRoot, "wink-OTHER");
    const folder = path.join(root, "project", "node_modules", ".pnpm", "pkg", "node_modules");
    fs.mkdirSync(folder, { recursive: true });
    const link = path.join(folder, "pkg");
    fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.realpathSync(link), fs.realpathSync(target));
    fs.unlinkSync(link);
  });
}

test("a missing old TEMP root does not block another worktree", async (t) => {
  const f = fixture(t);
  const root = path.join(f.home, "old-temp");
  fs.mkdirSync(root);
  const old = { ...f.session, id: "old", tempRoot: root };
  f.cleanup.opened(old);
  await f.cleanup.closed(old, true);
  fs.rmdirSync(root);
  const { target } = repo(f);
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
  assert.deepEqual(f.warnings, []);
});

for (const incoming of [false, true]) {
  test(`a dangling scratch link ${incoming ? "into the candidate retains it" : "elsewhere does not block cleanup"}`, async (t) => {
    const f = fixture(t);
    const { target } = repo(f);
    const link = path.join(f.tempRoot, "wink-OLD");
    fs.symlinkSync(path.join(incoming ? target : f.home, "missing"), link, process.platform === "win32" ? "junction" : "dir");
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), incoming, f.warnings.map(String).join("\n"));
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
    assert.deepEqual(f.warnings, []);
    fs.unlinkSync(link);
  });
}

for (const restart of [false, true]) {
  test(`removed worktree ownership cannot delete a reused path${restart ? " after restart" : ""}`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo(f);
    fs.mkdirSync(path.join(target, "sub"));
    const other = { ...f.session, id: "other", cwd: path.join(target, "sub") };
    f.cleanup.opened(other);
    await f.cleanup.closed(other, true);
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
    git(main, "worktree", "add", "--quiet", "-b", "unrelated", target);
    fs.writeFileSync(path.join(target, "file"), "unrelated");
    git(target, "commit", "--quiet", "-am", "replacement");
    git(target, "update-ref", "refs/remotes/test/replacement", "HEAD");
    f.advance(2 * DAY_MS);
    const cleanup = restart ? createPaneCleanup(f.options) : f.cleanup;
    t.after(() => cleanup.dispose());
    if (restart) cleanup.start(() => []);
    await cleanup.sweep();
    assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "unrelated");
  });
}

test("completed ledger rows are pruned without repeated git errors", async (t) => {
  const f = fixture(t);
  repo(f);
  await eligible(f);
  await f.cleanup.sweep();
  assert.deepEqual(f.ledger(), []);
  await f.cleanup.sweep();
  assert.deepEqual(f.warnings, []);
});

for (const pin of ["bot", "bot task", "room", "room pin", "room task", "unreadable"]) {
  test(`production cleanup refreshes persisted ${pin} paths`, async (t) => {
    const f = fixture(t);
    const { target } = repo(f);
    await eligible(f);
    const dataDir = pin === "bot" ? path.join(f.home, ".orbit") : path.join(f.home, "data");
    fs.mkdirSync(dataDir, { recursive: true });
    const savePins = (bots, groups) => {
      fs.writeFileSync(path.join(dataDir, "bots.json"), JSON.stringify(bots));
      fs.writeFileSync(path.join(dataDir, "groups.json"), JSON.stringify(groups));
    };
    savePins([], []);
    const source = fs.readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    const expression = source.match(/paneCleanup: (createPaneCleanupWorker\(\{[^\n]+\}\)),/)[1];
    const module = await import("./pane-cleanup.mjs");
    const env = { ORBIT_WORKTREE_ROOT: f.worktreeRoot };
    if (pin !== "bot") env.OMB_DATA_DIR = dataDir;
    const options = new Function("app", "process", "path", "slog", "createPaneCleanupWorker", "scratchRoot", `return ${expression};`)(
      { getPath: () => f.home }, { env }, path, () => {}, (value) => value, f.options.tempRoot,
    );
    const cleanup = createPaneCleanup({ ...f.options, ...options, pinned: () => module.readCleanupPins(options.dataDir) });
    cleanup.start(() => []);
    t.after(() => cleanup.dispose());
    const cwd = path.join(target, "not-created");
    if (pin === "bot") savePins([{ cwd }], []);
    if (pin === "bot task") savePins([{ tasks: [{ cwd }] }], []);
    if (pin === "room") savePins([], [{ cwd }]);
    if (pin === "room pin") savePins([], [{ pinnedCwd: cwd }]);
    if (pin === "room task") savePins([], [{ tasks: [{ pinnedCwd: cwd }] }]);
    if (pin === "unreadable") fs.writeFileSync(path.join(dataDir, "bots.json"), "{");
    await cleanup.sweep();
    assert.equal(fs.existsSync(target), true);
    savePins([], []);
    if (pin === "unreadable") f.advance(DAY_MS);
    await cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
  });
}

for (const gate of ["none", "open pane", "pinned", "recent close"]) {
  test(`short aliases keep the worktree gate for ${gate}`, { skip: process.platform !== "win32" && "8.3 aliases require Windows" }, async (t) => {
    const f = fixture(t, true);
    if (!f) return;
    const { main, target } = repo(f);
    const longTarget = fs.realpathSync.native(target);
    const shared = path.join(f.home, "shared-packages");
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, "package"), "safe");
    fs.symlinkSync(shared, path.join(target, "node_modules"), "junction");
    if (gate === "open pane") f.open([{ id: "other", label: "OTHER", cwd: path.join(longTarget, "not-created") }]);
    await eligible(f);
    if (gate === "recent close") {
      const next = { ...f.session, id: "next", cwd: longTarget };
      f.cleanup.opened(next);
      await f.cleanup.closed(next, true);
    }
    if (gate === "pinned") {
      const cleanup = createPaneCleanup({ ...f.options, pinned: [longTarget] });
      cleanup.start(() => []);
      t.after(() => cleanup.dispose());
      await cleanup.sweep();
    } else await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), gate !== "none", f.warnings.map(String).join("\n"));
    assert.equal(fs.readFileSync(path.join(shared, "package"), "utf8"), "safe");
    assert.match(git(main, "branch", "--list", "test-worker"), /test-worker/);
    assert.deepEqual(f.warnings, []);
  });
}

test("a primary checkout keeps its links even when its cwd is in the ledger", async (t) => {
  const f = fixture(t);
  const { main } = repo(f);
  const shared = path.join(f.home, "shared-packages");
  fs.mkdirSync(shared);
  fs.symlinkSync(shared, path.join(main, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  f.session.cwd = main;
  await eligible(f);
  const cleanup = createPaneCleanup({ ...f.options, worktreeRoot: f.home });
  cleanup.start(() => []);
  t.after(() => cleanup.dispose());
  await cleanup.sweep();
  assert.equal(fs.existsSync(main), true);
  assert.equal(fs.lstatSync(path.join(main, "node_modules")).isSymbolicLink(), true);
  assert.deepEqual(f.warnings, []);
});

for (const gate of ["dirty", "unpushed", "open pane", "recent close", "recent write", "incoming worktree link", "incoming scratch link", "rel-build", "relay-deploy", "nm-packages", "release-gate", "pinned", "locked", "non-ledger", "user folder", "linked ancestor", "linked worktree"]) {
  test(`worktree protects ${gate}`, async (t) => {
    const f = fixture(t);
    const name = ["rel-build", "relay-deploy", "nm-packages", "release-gate"].includes(gate) ? gate : "worker";
    const { target } = repo(f, name);
    const shared = path.join(f.home, "shared-packages");
    fs.mkdirSync(shared);
    fs.writeFileSync(path.join(shared, "package"), "safe");
    fs.symlinkSync(shared, path.join(target, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    if (gate === "locked") git(target, "worktree", "lock", target);
    let link;
    if (gate === "dirty") fs.writeFileSync(path.join(target, "file"), "unsaved");
    if (gate === "unpushed") {
      git(target, "switch", "--detach", "--quiet");
      fs.writeFileSync(path.join(target, "file"), "local commit");
      git(target, "commit", "--quiet", "-am", "local");
    }
    if (gate === "open pane") f.open([{ id: "other", label: "OTHER", cwd: path.join(target, "subfolder") }]);
    if (gate === "incoming worktree link" || gate === "incoming scratch link") {
      const host = gate === "incoming worktree link" ? path.join(f.worktreeRoot, "host") : path.join(f.tempRoot, "wink-OTHER");
      fs.mkdirSync(path.join(host, "one", "two"), { recursive: true });
      link = path.join(host, "one", "two", "link");
      fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
    }
    if (gate === "pinned") f.options.pinned = [target];
    if (gate === "user folder") f.session.cwd = f.home;
    if (gate !== "non-ledger") await eligible(f);
    else f.advance(4 * DAY_MS);
    if (gate === "recent close") {
      f.cleanup.opened({ ...f.session, id: "recent" });
      await f.cleanup.closed({ ...f.session, id: "recent" }, true);
    }
    if (gate === "recent write") {
      const future = new Date(Date.now() + 4 * DAY_MS);
      fs.utimesSync(path.join(target, "file"), future, future);
    }
    let protectedTarget = target;
    if (gate === "linked ancestor") {
      const moved = path.join(f.home, "moved-worktrees");
      fs.renameSync(f.worktreeRoot, moved);
      link = f.worktreeRoot;
      fs.symlinkSync(moved, link, process.platform === "win32" ? "junction" : "dir");
      protectedTarget = path.join(moved, name);
    }
    if (gate === "linked worktree") {
      protectedTarget = path.join(f.home, "moved-worker");
      fs.renameSync(target, protectedTarget);
      link = target;
      fs.symlinkSync(protectedTarget, link, process.platform === "win32" ? "junction" : "dir");
    }
    if (gate === "pinned") {
      const pinned = createPaneCleanup(f.options);
      pinned.start(() => []);
      await pinned.sweep();
      pinned.dispose();
    } else await f.cleanup.sweep();
    assert.equal(fs.existsSync(protectedTarget), true);
    assert.equal(fs.existsSync(path.join(protectedTarget, "file")), true);
    assert.equal(fs.lstatSync(path.join(protectedTarget, "node_modules")).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(path.join(shared, "package"), "utf8"), "safe");
    assert.deepEqual(f.warnings, []);
    if (link) fs.unlinkSync(link);
  });
}

for (const close of ["closeForBot", "close", "closeBotPanes"]) {
  test(`${close} cleans reported scratch after retiring the shell`, async (t) => {
    const f = fixture(t);
    const owner = { id: 1, send() {}, isDestroyed: () => false };
    let killed = false;
    const host = createTerminalHost({
      authorize() {}, owner: () => owner, resolveCwd: async () => f.home,
      platform: "linux", env: { SHELL: "/bin/sh", TEMP: f.tempRoot }, freeMemory: () => 64 * 1024 ** 3,
      paneCleanup: f.cleanup,
      loadPty: () => ({ spawn: () => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill() { killed = true; } }) }),
    });
    t.after(() => host.dispose());
    const pane = await host.openForBot("bot", { label: "TEST | model", command: "codex test" });
    host.attendBot("bot", pane.sessionId, "report");
    if (close === "closeForBot") await host.closeForBot("bot", pane.sessionId);
    else if (close === "close") await host.close({ sender: owner }, pane.sessionId);
    else await host.closeBotPanes("bot");
    await f.cleanup.flush();
    assert.equal(killed, true);
    assert.equal(fs.existsSync(f.scratch), false);
    assert.equal(f.ledger()[0].closedAt > 0, true);
  });
}

for (const delay of [0, 1]) {
  test(`a follow-up without its own report preserves scratch after ${delay} ms`, async (t) => {
    const f = fixture(t);
    const owner = { id: 1, send() {}, isDestroyed: () => false };
    const host = createTerminalHost({
      authorize() {}, owner: () => owner, resolveCwd: async () => f.home, now: f.options.now,
      platform: "linux", env: { SHELL: "/bin/sh", TEMP: f.tempRoot }, freeMemory: () => 64 * 1024 ** 3,
      paneCleanup: f.cleanup,
      loadPty: () => ({ spawn: () => ({ onData() {}, onExit() {}, write() {}, resize() {}, kill() {} }) }),
    });
    t.after(() => host.dispose());
    const pane = await host.openForBot("bot", { label: "TEST", command: "codex test" });
    host.attendBot("bot", pane.sessionId, "report");
    f.advance(delay);
    host.sendBot("bot", { sessionId: pane.sessionId, generation: pane.generation, text: "follow up\r" });
    await host.closeForBot("bot", pane.sessionId);
    await f.cleanup.flush();
    assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
    assert.equal(f.ledger()[0].reported, false);
    f.advance(DAY_MS);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(f.scratch), false);
  });
}

for (const action of ["keep", "no report", "dispose", "natural exit"]) {
  test(`host preserves scratch on ${action}`, async (t) => {
    const f = fixture(t);
    const owner = { id: 1, send() {}, isDestroyed: () => false };
    let exit;
    const host = createTerminalHost({
      authorize() {}, owner: () => owner, resolveCwd: async () => f.home,
      platform: "linux", env: { SHELL: "/bin/sh", TEMP: f.tempRoot }, freeMemory: () => 64 * 1024 ** 3,
      paneCleanup: f.cleanup,
      loadPty: () => ({ spawn: () => ({ onData() {}, onExit(cb) { exit = cb; }, write() {}, resize() {}, kill() {} }) }),
    });
    t.after(() => host.dispose());
    const pane = await host.openForBot("bot", { label: "TEST", command: "codex test" });
    if (action !== "no report") host.attendBot("bot", pane.sessionId, "report");
    if (action === "dispose") await host.dispose();
    else if (action === "natural exit") exit({ exitCode: 0 });
    else await host.closeForBot("bot", pane.sessionId, action === "keep");
    await f.cleanup.flush();
    assert.equal(fs.existsSync(f.scratch), true);
  });
}

const events = (f) => {
  try { return fs.readFileSync(path.join(f.home, ".orbit", "cleanup.log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
};

async function crashBeforeRemoval(t, f) {
  const promises = await import("node:fs/promises");
  const mkdtemp = promises.default.mkdtemp;
  let crash;
  const crashed = new Promise((resolve) => { crash = resolve; });
  let armed = true;
  t.mock.method(promises.default, "mkdtemp", (...args) => {
    if (!armed) return mkdtemp(...args);
    armed = false;
    crash();
    return new Promise(() => {});
  });
  const first = createPaneCleanup(f.options);
  first.start(() => []);
  void first.sweep();
  await Promise.race([crashed, first.flush().then(() => { throw new Error(JSON.stringify(events(f))); })]);
  first.dispose();
}

test("a worktree sweep with a full ledger makes no synchronous path calls", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  for (let folder = 0; folder < 20; folder++) {
    fs.mkdirSync(path.join(target, "src", `folder-${folder}`), { recursive: true });
    for (let file = 0; file < 100; file++) fs.writeFileSync(path.join(target, "src", `folder-${folder}`, `file-${file}`), "");
  }
  git(target, "add", ".");
  git(target, "commit", "--quiet", "-m", "tracked");
  git(target, "update-ref", "refs/remotes/test/main", "HEAD");
  assert.equal(git(target, "ls-files").split("\n").length, 2_002);
  await eligible(f);
  const cleanup = createPaneCleanup({ ...f.options, pinned: Array.from({ length: 20 }, (_, index) => path.join(f.home, "pins", `${index}`)) });
  cleanup.start(() => []);
  t.after(() => cleanup.dispose());
  for (let index = 0; index < 500; index++) cleanup.opened({ ...f.session, id: `open-${index}`, label: `OPEN-${index}`, cwd: path.join(f.home, "open", `${index}`) });
  let calls = 0;
  const lstatSync = fs.lstatSync;
  const realpathSync = fs.realpathSync.native;
  t.after(() => { fs.lstatSync = lstatSync; fs.realpathSync.native = realpathSync; });
  fs.lstatSync = (...args) => { calls++; return lstatSync(...args); };
  fs.realpathSync.native = (...args) => { calls++; return realpathSync(...args); };
  await cleanup.sweep();
  fs.lstatSync = lstatSync;
  fs.realpathSync.native = realpathSync;
  t.diagnostic(`sync filesystem calls: ${calls}`);
  assert.equal(calls, 0);
  assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
  assert.deepEqual(f.warnings, []);
});

test("the incoming link scan stays within a few calls per link", async (t) => {
  const f = fixture(t);
  f.session.label = "worker";
  const { target } = repo(f);
  const deep = path.join(f.home, "deep");
  const folder = path.join(deep, "a", "b", "c", "d", "e", "f", "g");
  fs.mkdirSync(folder, { recursive: true });
  const host = path.join(f.worktreeRoot, "host");
  fs.mkdirSync(host);
  for (let index = 0; index < 500; index++) fs.symlinkSync(folder, path.join(host, `link-${index}`), process.platform === "win32" ? "junction" : "dir");
  await eligible(f);
  const watched = [host, deep].map((root) => root.toLowerCase());
  const promises = await import("node:fs/promises");
  let calls = 0;
  for (const method of ["lstat", "realpath", "readlink", "readdir"]) {
    const original = promises.default[method];
    t.mock.method(promises.default, method, (...args) => {
      const file = path.resolve(String(args[0])).toLowerCase();
      if (watched.some((root) => file === root || file.startsWith(`${root}${path.sep}`))) calls++;
      return original(...args);
    });
  }
  await f.cleanup.sweep();
  const stats = events(f).findLast((line) => line.kind === "links") ?? { dirs: 0, links: 0 };
  t.diagnostic(`link scan fs calls: ${calls}; dirs ${stats.dirs}; links ${stats.links}; ${stats.ms} ms`);
  assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
  assert.equal(stats.links, 1_500, "one scan and two fresh destination checks for 500 links");
  assert.ok(calls <= stats.dirs + 6 * stats.links, `${calls} fs calls`);
  assert.deepEqual(f.warnings, []);
});

test("a crash between marking a worktree deleting and removing it resumes after restart", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  await eligible(f);
  await crashBeforeRemoval(t, f);
  assert.equal(fs.existsSync(target), true);
  assert.equal(f.ledger().some((entry) => !entry.worktreeDone), true);
  const restarted = createPaneCleanup(f.options);
  restarted.start(() => []);
  t.after(() => restarted.dispose());
  await restarted.sweep();
  assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
  assert.deepEqual(f.ledger(), []);
  assert.deepEqual(f.warnings, []);
});

test("a crash before removal never deletes a different worktree at the same path", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  await eligible(f);
  await crashBeforeRemoval(t, f);
  git(main, "worktree", "remove", target);
  git(main, "worktree", "add", "--quiet", "-b", "unrelated", target);
  fs.writeFileSync(path.join(target, "file"), "unrelated");
  git(target, "commit", "--quiet", "-am", "replacement");
  git(target, "update-ref", "refs/remotes/test/replacement", "HEAD");
  const restarted = createPaneCleanup(f.options);
  restarted.start(() => []);
  t.after(() => restarted.dispose());
  f.advance(4 * DAY_MS);
  await restarted.sweep();
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "unrelated");
  assert.deepEqual(f.ledger().map((entry) => [fs.realpathSync.native(entry.cwd), entry.closedAt]), [[fs.realpathSync.native(target), f.options.now()]]);
  assert.deepEqual(f.warnings, []);
});

function squashLanded(f, file = "file") {
  const { main, target } = repo(f);
  fs.writeFileSync(path.join(target, file), "worker change");
  git(target, "add", file);
  git(target, "commit", "--quiet", "-m", "work");
  git(main, "merge", "--quiet", "--squash", "test-worker");
  git(main, "commit", "--quiet", "-m", "squashed");
  const base = git(main, "symbolic-ref", "--short", "HEAD");
  git(main, "config", "remote.test.url", main);
  git(main, "config", "remote.test.fetch", "+refs/heads/*:refs/remotes/test/*");
  git(main, "config", `branch.${base}.remote`, "test");
  git(main, "config", `branch.${base}.merge`, "refs/heads/main");
  return { main, target };
}

test("a published worktree with a symbolic HEAD is swept without a leftover backup", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const branch = "refs/heads/test-worker";
  git(target, "-c", "core.preferSymlinkRefs=true", "symbolic-ref", "HEAD", branch);
  const head = path.join(git(target, "rev-parse", "--absolute-git-dir"), "HEAD");
  if (!fs.lstatSync(head).isSymbolicLink()) {
    t.diagnostic("Git did not create a symbolic link for HEAD; simulating an unreadable HEAD file");
    const { default: promises } = await import("node:fs/promises");
    const readFile = promises.readFile;
    t.mock.method(promises, "readFile", async (file, ...args) => {
      if (file === head) throw Object.assign(new Error("cannot read HEAD"), { code: "ENOENT" });
      return readFile(file, ...args);
    });
  }
  assert.equal(git(target, "symbolic-ref", "-q", "HEAD"), branch);
  await eligible(f);
  await f.cleanup.sweep();
  assert.deepEqual(fs.readdirSync(f.worktreeRoot), [], f.warnings.map(String).join("\n"));
});

test("a worktree whose branch was squash-merged into the pushed base is swept", async (t) => {
  const f = fixture(t);
  const { main, target } = squashLanded(f);
  git(main, "update-ref", "refs/remotes/test/main", "HEAD");
  assert.notEqual(git(target, "rev-list", "HEAD", "--not", "--remotes"), "");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(events(f).filter((line) => line.kind === "kept"), []);
  assert.deepEqual(f.warnings, []);
});

for (const file of ["file", "added"]) {
  test(`cleanup-stuck 4: a squash of ${file} still counts after a conflicting edit to the remote base`, async (t) => {
    const f = fixture(t);
    const { main, target } = squashLanded(f, file);
    fs.writeFileSync(path.join(main, file), "base moved on");
    git(main, "commit", "--quiet", "-am", "edit landed file");
    git(main, "update-ref", "refs/remotes/test/main", "HEAD");
    assert.throws(() => git(target, "merge-tree", "--write-tree", "--no-messages", "refs/remotes/test/main", "HEAD"));
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
  });
}

test("a historical squash does not discard unpublished detached commits", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  git(target, "checkout", "--quiet", "--detach");
  fs.writeFileSync(path.join(target, "file"), "first draft");
  git(target, "commit", "--quiet", "-am", "first draft");
  const draft = git(target, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(target, "file"), "worker change");
  git(target, "commit", "--quiet", "-am", "final draft");
  const head = git(target, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(main, "file"), "worker change");
  git(main, "commit", "--quiet", "-am", "squashed");
  fs.writeFileSync(path.join(main, "file"), "base moved on");
  git(main, "commit", "--quiet", "-am", "edit landed file");
  git(main, "update-ref", "refs/remotes/test/main", "HEAD");
  git(main, "symbolic-ref", "refs/remotes/test/HEAD", "refs/remotes/test/main");
  assert.throws(() => git(target, "merge-tree", "--write-tree", "--no-messages", "refs/remotes/test/main", "HEAD"));
  assert.deepEqual(git(target, "rev-list", "HEAD", "--not", "--branches", "--tags", "--remotes").split(/\r?\n/), [head, draft]);
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  f.advance(3 * DAY_MS);

  await f.cleanup.sweep();

  assert.equal(fs.existsSync(target), true);
  assert.ok(git(main, "rev-list", "--all", "--reflog").split(/\r?\n/).includes(draft));
  assert.deepEqual(f.warnings, []);
});

test("a local branch preserves a squash before publication", async (t) => {
  const f = fixture(t);
  const { main, target } = squashLanded(f);
  const head = git(target, "rev-parse", "HEAD");
  const branch = git(target, "symbolic-ref", "HEAD");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
  assert.equal(git(main, "rev-parse", branch), head);
  assert.deepEqual(f.warnings, []);
});

test("a local branch preserves changes beyond a squash", async (t) => {
  const f = fixture(t);
  const { main, target } = squashLanded(f);
  fs.writeFileSync(path.join(main, "file"), "base moved on");
  git(main, "commit", "--quiet", "-am", "edit landed file");
  git(main, "update-ref", "refs/remotes/test/main", "HEAD");
  fs.writeFileSync(path.join(target, "later"), "not landed");
  git(target, "add", "later");
  git(target, "commit", "--quiet", "-m", "later");
  const head = git(target, "rev-parse", "HEAD");
  const branch = git(target, "symbolic-ref", "HEAD");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
  assert.equal(git(main, "rev-parse", branch), head);
  assert.deepEqual(f.warnings, []);
});

function landedWithoutUpstream(f, from, extra = false) {
  const { main, target: seed } = repo(f, "seed");
  git(main, "worktree", "remove", seed);
  const target = path.join(f.worktreeRoot, "worker");
  git(main, "worktree", "add", "--quiet", "-b", "test-worker", target, from);
  f.session.cwd = target;
  fs.writeFileSync(path.join(target, "file"), "worker change");
  git(target, "commit", "--quiet", "-am", "work");
  git(main, "merge", "--quiet", "--squash", "test-worker");
  git(main, "commit", "--quiet", "-m", "squashed");
  git(main, "update-ref", "refs/remotes/test/main", "HEAD");
  if (extra) {
    fs.writeFileSync(path.join(target, "later"), "not landed");
    git(target, "add", "later");
    git(target, "commit", "--quiet", "-m", "later");
  }
  assert.equal(git(main, "for-each-ref", "--format=%(upstream)", "refs/heads"), "");
  assert.notEqual(git(target, "rev-list", "HEAD", "--not", "--remotes"), "");
  return { main, target };
}

test("a squash-merged worktree with no upstream is swept once the remote default branch holds it", async (t) => {
  const f = fixture(t);
  const { main, target } = landedWithoutUpstream(f, "HEAD");
  git(main, "symbolic-ref", "refs/remotes/test/HEAD", "refs/remotes/test/main");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(events(f).filter((line) => line.kind === "kept"), []);
  assert.deepEqual(f.warnings, []);
});

test("a squash-merged worktree with no upstream is swept once the remote branch it was made from holds it", async (t) => {
  const f = fixture(t);
  const { target } = landedWithoutUpstream(f, "test/main");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(events(f).filter((line) => line.kind === "kept"), []);
  assert.deepEqual(f.warnings, []);
});

test("a branch without an upstream preserves its own commit", async (t) => {
  const f = fixture(t);
  const { main, target } = landedWithoutUpstream(f, "test/main", true);
  git(main, "symbolic-ref", "refs/remotes/test/HEAD", "refs/remotes/test/main");
  const head = git(target, "rev-parse", "HEAD");
  const branch = git(target, "symbolic-ref", "HEAD");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
  assert.equal(git(main, "rev-parse", branch), head);
  assert.deepEqual(f.warnings, []);
});

test("the link index lists node_modules packages without walking into them", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const modules = path.join(f.worktreeRoot, "host", "node_modules");
  for (let index = 0; index < 50; index++) fs.mkdirSync(path.join(modules, ".pnpm", "pkg@1", "node_modules", "pkg", `dir-${index}`), { recursive: true });
  fs.mkdirSync(path.join(modules, "plain", "lib", "nested"), { recursive: true });
  const link = path.join(modules, "@scope", "shared");
  fs.mkdirSync(path.dirname(link));
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  await eligible(f);
  const promises = await import("node:fs/promises");
  const readdir = promises.default.readdir;
  const read = [];
  t.mock.method(promises.default, "readdir", (dir, ...rest) => {
    read.push(path.resolve(String(dir)));
    return readdir(dir, ...rest);
  });
  await f.cleanup.sweep();
  const inside = [path.join(modules, ".pnpm", "pkg@1", "node_modules", "pkg"), path.join(modules, "plain")];
  assert.deepEqual(read.filter((dir) => inside.some((pkg) => dir.startsWith(pkg))), []);
  assert.equal(fs.existsSync(path.join(target, "file")), true);
  assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => [line.reason, line.link]), [["linked", link]]);
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(link);
});

test("Clean up removes what the sweep would and says why each other folder stayed", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f, "gone");
  fs.writeFileSync(path.join(target, "big"), "x".repeat(4096));
  git(target, "add", "big");
  git(target, "commit", "--quiet", "-m", "big");
  const shared = path.join(f.home, "shared");
  fs.writeFileSync(shared, "y".repeat(1000));
  fs.linkSync(shared, path.join(f.scratch, "linked"));
  const add = (name) => {
    const dir = path.join(f.worktreeRoot, name);
    git(main, "worktree", "add", "--quiet", "-b", `test-${name}`, dir);
    f.cleanup.opened({ ...f.session, id: name, label: "worker", cwd: dir });
    return dir;
  };
  const dirty = add("dirty");
  fs.writeFileSync(path.join(dirty, "file"), "changed");
  const local = add("local");
  git(local, "switch", "--detach", "--quiet");
  fs.writeFileSync(path.join(local, "file"), "local");
  git(local, "commit", "--quiet", "-am", "local");
  const pinned = add("pinned");
  for (const id of ["dirty", "local", "pinned"]) await f.cleanup.closed({ ...f.session, id, label: "worker" });
  await eligible(f);
  const recent = add("recent");
  await f.cleanup.closed({ ...f.session, id: "recent", label: "worker", cwd: recent });
  fs.utimesSync(path.join(recent, "file"), new Date(f.options.now()), new Date(f.options.now()));
  const cleanup = createPaneCleanup({ ...f.options, pinned: [pinned] });
  cleanup.start(() => []);
  t.after(() => cleanup.dispose());
  const before = await cleanup.measure();
  assert.equal(before.measuring, false);
  assert.deepEqual(before.bots.map((bot) => [bot.botId, bot.folders]), [["bot", 2]]);
  assert.ok(before.total >= 4096 + 7 && before.total < 4096 + 1000, `${before.total} bytes`);
  const after = await cleanup.clean();
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.equal(fs.readFileSync(shared, "utf8"), "y".repeat(1000));
  for (const dir of [dirty, local, pinned, recent]) assert.equal(fs.existsSync(dir), true, dir);
  assert.deepEqual(after.cleaned.kept, [
    { reason: "inUse", count: 1, names: ["recent"] },
    { reason: "dirty", count: 1, names: ["dirty"] },
    { reason: "unpushed", count: 1, names: ["local"] },
    { reason: "pinned", count: 1, names: ["pinned"] },
  ]);
  assert.equal(after.cleaned.removed, 2);
  assert.equal(after.cleaned.freed, before.total);
  assert.deepEqual([after.measuring, after.cleaning, after.total, after.bots], [false, false, 0, []]);
  assert.deepEqual(f.warnings, []);
});

test("a measure that throws settles as failed instead of measuring again on every ask", async (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.home, ".orbit"), { recursive: true });
  // A closed row whose label is not text stops the measure partway.
  fs.writeFileSync(path.join(f.home, ".orbit", "pane-ledger.json"), JSON.stringify([{ id: "unreadable", cwd: f.home, tempRoot: f.tempRoot, label: 5, closedAt: 1 }]));
  const cleanup = createPaneCleanup(f.options);
  t.after(() => cleanup.dispose());
  assert.equal(cleanup.storage().measuring, true);
  const settled = await cleanup.measure();
  assert.deepEqual([settled.measuring, settled.failed], [false, true]);
  const asked = cleanup.storage();
  assert.deepEqual([asked.measuring, asked.failed], [false, true]);
  assert.equal(f.warnings.length, 1);
});

test("Settings reaches the sizes and Clean up through the cleanup worker", async (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.scratch, ".wink-scratch"));
  const worker = createPaneCleanupWorker({ home: f.home, tempRoot: f.tempRoot, worktreeRoot: f.worktreeRoot, dataDir: path.join(f.home, ".orbit"), instance: "app", warn: (error) => f.warnings.push(error) });
  t.after(() => worker.dispose());
  const first = await worker.storage();
  assert.deepEqual([first.measuring, first.cleaning, first.cleaned], [true, false, null]);
  const started = await worker.clean();
  assert.equal(started.cleaning, true);
  await worker.flush();
  let done = await worker.storage();
  while (done.cleaning || done.measuring) done = await worker.storage();
  assert.deepEqual(done.cleaned.kept, []);
  assert.equal(done.cleaned.removed, 0);
  assert.deepEqual(f.warnings, []);
});

test("a node_modules/.bin link into a closed worktree keeps it", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const link = path.join(f.worktreeRoot, "host", "node_modules", ".bin", "tool");
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(path.join(target, "file")), true);
  assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => [line.reason, line.link]), [["linked", link]]);
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(link);
});

test("Clean up removes a scratch folder two closed rows share", async (t) => {
  const f = fixture(t);
  for (const id of ["pane-1", "pane-2"]) {
    f.cleanup.opened({ ...f.session, id });
    await f.cleanup.closed({ ...f.session, id }, true);
  }
  f.advance(4 * DAY_MS);
  await f.cleanup.measure();
  const after = await f.cleanup.clean();
  assert.equal(fs.existsSync(f.scratch), false);
  assert.deepEqual([after.cleaned.removed, after.cleaned.kept], [1, []]);
  assert.deepEqual(f.warnings, []);
});

test("a file whose hard links are all inside the folder counts once", async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.scratch, "big"), "x".repeat(4096));
  fs.linkSync(path.join(f.scratch, "big"), path.join(f.scratch, "again"));
  await eligible(f);
  const bytes = 4096 + 7 + fs.statSync(path.join(f.scratch, ".wink-scratch")).size;
  assert.equal((await f.cleanup.measure()).total, bytes);
  const after = await f.cleanup.clean();
  assert.equal(fs.existsSync(f.scratch), false);
  assert.equal(after.cleaned.freed, bytes);
  assert.deepEqual(f.warnings, []);
});

test("a commit during backup restarts the quiet day", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  await eligible(f);
  const promises = await import("node:fs/promises");
  const link = promises.default.link;
  let committed = false;
  t.mock.method(promises.default, "link", async (...args) => {
    const value = await link(...args);
    if (!committed) {
      committed = true;
      fs.writeFileSync(path.join(target, "late"), "late");
      git(target, "add", "late");
      git(target, "commit", "--quiet", "-m", "late");
    }
    return value;
  });
  await f.cleanup.sweep();
  assert.equal(committed, true);
  assert.equal(fs.readFileSync(path.join(target, "late"), "utf8"), "late");
  assert.notEqual(git(target, "rev-list", "HEAD", "--not", "--remotes"), "");
  assert.equal(f.ledger().every((entry) => !entry.worktreeDone && !entry.deleting), true);
  assert.ok(events(f).some((line) => line.reason === "written"));
  assert.deepEqual(f.warnings, []);
});

test("another instance's load leaves this instance's open rows open", async (t) => {
  const f = fixture(t);
  const release = createPaneCleanup({ ...f.options, instance: "release" });
  release.start(() => []);
  t.after(() => release.dispose());
  release.opened(f.session);
  const dev = createPaneCleanup({ ...f.options, instance: "dev" });
  dev.start(() => []);
  t.after(() => dev.dispose());
  assert.equal(f.ledger()[0].closedAt, null);
  f.advance(4 * DAY_MS);
  await dev.sweep();
  assert.equal(f.ledger()[0].closedAt, null);
  assert.equal(fs.existsSync(f.scratch), true);
});

test("a dirty worktree swept twice is listed as kept once", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  fs.writeFileSync(path.join(target, "file"), "unsaved");
  await eligible(f);
  await f.cleanup.sweep();
  await f.cleanup.sweep();
  const kept = events(f).filter((line) => line.kind === "kept");
  assert.deepEqual(kept.map((line) => line.reason), ["dirty"]);
  assert.equal(fs.realpathSync.native(kept[0].path), fs.realpathSync.native(target));
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "unsaved");
});

test("the default instance survives a changed executable path", (t) => {
  const f = fixture(t);
  f.cleanup.opened(f.session);
  const execPath = process.execPath;
  process.execPath = path.join(f.home, "new-mount", "wink");
  const restarted = createPaneCleanup(f.options);
  process.execPath = execPath;
  restarted.start(() => []);
  t.after(() => restarted.dispose());
  assert.ok(f.ledger()[0].closedAt);
});

test("a dev launch leaves the packaged app's open rows open", (t) => {
  const f = fixture(t);
  f.cleanup.opened(f.session);
  process.defaultApp = true;
  const dev = createPaneCleanup(f.options);
  delete process.defaultApp;
  dev.start(() => []);
  t.after(() => dev.dispose());
  assert.equal(f.ledger()[0].closedAt, null);
});

test("live-pane rechecks stay within a few filesystem calls per pane", async (t) => {
  const f = fixture(t);
  const shared = path.join(f.home, "live", "a", "b", "c", "d", "e");
  const panes = Array.from({ length: 60 }, (_, index) => ({ id: `live-${index}`, label: `LIVE-${index}`, cwd: path.join(shared, `pane-${index}`) }));
  for (const pane of panes) fs.mkdirSync(pane.cwd, { recursive: true });
  f.open(panes);
  const watched = fs.realpathSync.native(path.join(f.home, "live")).toLowerCase();
  const promises = await import("node:fs/promises");
  let calls = 0;
  for (const method of ["lstat", "realpath"]) {
    const original = promises.default[method];
    t.mock.method(promises.default, method, (...args) => {
      const file = path.resolve(String(args[0])).toLowerCase();
      if (file === watched || file.startsWith(`${watched}${path.sep}`)) calls++;
      return original(...args);
    });
  }
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  t.diagnostic(`live-pane recheck fs calls: ${calls}`);
  assert.equal(fs.existsSync(f.scratch), false);
  assert.ok(calls <= 12 * 4 * panes.length, `${calls} fs calls`);
  assert.deepEqual(f.warnings, []);
});

test("a pane cwd re-pointed at scratch between rechecks keeps it", async (t) => {
  const f = fixture(t);
  const alias = path.join(f.home, "alias");
  fs.mkdirSync(alias);
  f.open([{ id: "other", label: "OTHER", cwd: alias }]);
  const promises = await import("node:fs/promises");
  const readdir = promises.default.readdir;
  let swapped = false;
  t.mock.method(promises.default, "readdir", async (...args) => {
    if (path.resolve(String(args[0])) === path.resolve(f.scratch) && !swapped) {
      swapped = true;
      fs.rmdirSync(alias);
      fs.symlinkSync(f.scratch, alias, process.platform === "win32" ? "junction" : "dir");
    }
    return readdir(...args);
  });
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session);
  assert.equal(swapped, true);
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(alias);
});

test("overlapping sweeps run one at a time and each logs its CPU", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  await eligible(f);
  let running = 0;
  let peak = 0;
  const cleanup = createPaneCleanup({ ...f.options, pinned: async () => {
    peak = Math.max(peak, ++running);
    await new Promise((resolve) => setImmediate(resolve));
    running--;
    return [];
  } });
  cleanup.start(() => []);
  t.after(() => cleanup.dispose());
  await Promise.all([cleanup.sweep(), cleanup.sweep()]);
  assert.equal(peak, 1);
  assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
  const logged = events(f).filter((line) => line.kind === "sweep");
  assert.equal(logged.length, 2);
  assert.ok(logged.every((line) => Number.isInteger(line.cpuMs) && line.cpuMs >= 0));
});

function sharedHosts(f, count) {
  const shared = path.join(f.home, "shared", "node_modules");
  for (let index = 0; index < 20; index++) fs.mkdirSync(path.join(shared, `pkg-${index}`, "lib"), { recursive: true });
  for (let folder = 0; folder < count; folder++) {
    const host = path.join(f.worktreeRoot, `w-${folder}`);
    for (let sub = 0; sub < 10; sub++) fs.mkdirSync(path.join(host, "src", `d${sub}`), { recursive: true });
    fs.symlinkSync(shared, path.join(host, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  }
}

const dirs = (dir) => 1 + fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).reduce((sum, entry) => sum + dirs(path.join(dir, entry.name)), 0);

test("a failing link watcher costs one walk, not one per row", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  sharedHosts(f, 20);
  const rows = await scratchRows(f, Array.from({ length: 100 }, (_, index) => `ROW-${index}`));
  const tree = dirs(f.worktreeRoot) + dirs(f.tempRoot);
  const watch = fs.watch;
  t.mock.method(fs, "watch", (...args) => {
    const watcher = watch(...args);
    if (args[0] === f.worktreeRoot) setImmediate(() => watcher.emit("error", new Error("overflow")));
    return watcher;
  });
  await f.cleanup.sweep();
  const stats = events(f).findLast((line) => line.kind === "links");
  t.diagnostic(`dirs walked ${stats.dirs} for ${tree}`);
  assert.deepEqual(rows.filter((row) => !fs.existsSync(row)), []);
  assert.ok(stats.dirs <= tree, `${stats.dirs} dirs walked for ${tree}`);
  assert.deepEqual([...new Set(events(f).filter((line) => line.kind === "kept").map((line) => `${line.reason} ${line.cause}`))], ["doubt lost"]);
  assert.deepEqual(f.warnings, []);
});

test("an unknown watch event keeps the row and names its cause", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const rows = await scratchRows(f, ["ROW-A"]);
  const watch = fs.watch;
  t.mock.method(fs, "watch", (...args) => {
    const watcher = watch(...args);
    if (args[0] === f.worktreeRoot) setImmediate(() => watcher.emit("change", "other", "x"));
    return watcher;
  });
  await f.cleanup.sweep();
  assert.deepEqual(rows.filter((row) => !fs.existsSync(row)), []);
  assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => [line.reason, line.cause]), [["doubt", "event"]]);
  assert.deepEqual(f.warnings, []);
});

test("a worker sweep makes no filesystem calls on the main thread", async (t) => {
  const f = fixture(t);
  sharedHosts(f, 20);
  const closedAt = Date.now() - 4 * DAY_MS;
  const rows = Array.from({ length: 20 }, (_, index) => ({ id: `FREE-${index}`, instance: "app", botId: "bot", label: `FREE-${index} | model | high`, cwd: f.home, tempRoot: f.tempRoot, scratch: path.join(f.tempRoot, `wink-FREE-${index}`), openedAt: closedAt, closedAt, keep: false, reported: true, worktreeDone: true }));
  for (const row of rows) { fs.mkdirSync(row.scratch); fs.writeFileSync(path.join(row.scratch, ".wink-scratch"), JSON.stringify({ instance: "app", scratch: row.scratch })); }
  fs.writeFileSync(path.join(f.home, ".orbit", "pane-ledger.json"), JSON.stringify(rows));
  const warnings = [];
  const cleanup = createPaneCleanupWorker({ home: f.home, tempRoot: f.tempRoot, worktreeRoot: f.worktreeRoot, dataDir: path.join(f.home, ".orbit"), instance: "app", warn: (error) => warnings.push(error) });
  t.after(() => cleanup.dispose());
  cleanup.start(() => [{ id: "open", label: "FREE-0 | model | high", cwd: f.home }]);
  const promises = await import("node:fs/promises");
  let calls = 0;
  for (const method of ["lstat", "stat", "readdir", "readlink", "realpath", "rm"]) {
    const original = promises.default[method];
    t.mock.method(promises.default, method, (...args) => {
      calls++;
      return original(...args);
    });
  }
  const delay = monitorEventLoopDelay({ resolution: 10 });
  delay.enable();
  await cleanup.sweep();
  delay.disable();
  await cleanup.dispose();
  t.diagnostic(`main-thread fs calls ${calls}; max loop delay ${Math.round(delay.max / 1e6)} ms`);
  assert.equal(calls, 0);
  assert.ok(delay.max / 1e6 <= 50, `${delay.max / 1e6} ms`);
  assert.deepEqual(rows.filter((row) => fs.existsSync(row.scratch)).map((row) => row.id), ["FREE-0"]);
  assert.deepEqual(warnings, []);
});

test("a linked worktree is kept without statting its files", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const src = path.join(target, "src");
  fs.mkdirSync(src);
  for (let index = 0; index < 200; index++) fs.writeFileSync(path.join(src, `file-${index}`), "");
  git(target, "add", ".");
  git(target, "commit", "--quiet", "-m", "files");
  git(target, "update-ref", "refs/remotes/test/main", "HEAD");
  const link = path.join(f.worktreeRoot, "host", "incoming");
  fs.mkdirSync(path.dirname(link));
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  await eligible(f);
  const promises = await import("node:fs/promises");
  const lstat = promises.default.lstat;
  let files = 0;
  t.mock.method(promises.default, "lstat", (...args) => {
    if (path.dirname(path.resolve(String(args[0]))) === src) files++;
    return lstat(...args);
  });
  await f.cleanup.sweep();
  assert.equal(files, 0);
  assert.equal(fs.existsSync(path.join(src, "file-0")), true);
  assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => [line.reason, line.link]), [["linked", link]]);
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(link);
});

for (const method of ["realpath", "readlink", "lstat", "readdir"]) {
  test(`an unreadable entry during ${method} keeps the folder and the rest of the link walk`, async (t) => {
    const f = fixture(t);
    const [first, second] = await scratchRows(f, ["ROW-A", "ROW-B"]);
    const kind = process.platform === "win32" ? "junction" : "dir";
    const host = path.join(f.worktreeRoot, "a-host");
    const link = path.join(host, "incoming");
    const sibling = path.join(f.worktreeRoot, "z-link");
    fs.mkdirSync(host);
    fs.symlinkSync(first, link, kind);
    fs.symlinkSync(second, sibling, kind);
    const walks = await walkCounter(t, f);
    const fail = method === "readdir" ? host : link;
    const promises = await import("node:fs/promises");
    const original = promises.default[method];
    let denied = true;
    t.mock.method(promises.default, method, async (...args) => {
      if (denied && args[0] === fail) throw Object.assign(new Error("denied"), { code: "EACCES" });
      return original(...args);
    });
    await f.cleanup.sweep();
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(first), true);
    assert.equal(fs.existsSync(second), true);
    assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => [line.path, line.reason, line.cause]), [
      method === "realpath" ? [first, "linked", undefined] : [first, "doubt", "unreadable"], [second, "linked", undefined],
    ]);
    denied = false;
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(first), true);
    assert.equal(events(f).filter((line) => line.path === first).at(-1).link, link);
    fs.unlinkSync(link);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(first), false);
    assert.equal(fs.existsSync(second), true);
    if (process.platform === "win32") assert.equal(walks(), 1);
    assert.deepEqual(f.warnings, []);
  });
}

test("a folder with denied metadata can hide a link into an empty folder", async (t) => {
  const f = fixture(t);
  const target = path.join(f.worktreeRoot, "empty");
  const hidden = path.join(f.worktreeRoot, "host", "hidden");
  const kind = process.platform === "win32" ? "junction" : "dir";
  fs.mkdirSync(target);
  fs.mkdirSync(hidden, { recursive: true });
  fs.symlinkSync(target, path.join(hidden, "incoming"), kind);
  fs.symlinkSync(f.home, path.join(f.worktreeRoot, "outside"), kind);
  const promises = (await import("node:fs/promises")).default;
  const lstat = promises.lstat;
  t.mock.method(promises, "lstat", async (...args) => {
    if (args[0] === hidden) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return lstat(...args);
  });
  f.advance(4 * DAY_MS);
  await f.cleanup.sweep();
  const realpath = promises.realpath;
  let resolutions = 0;
  t.mock.method(promises, "realpath", (...args) => {
    if (args[0] === f.home.toLowerCase()) resolutions++;
    return realpath(...args);
  });
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), true);
  assert.deepEqual(events(f).filter((line) => line.path === target).map((line) => line.cause), ["unreadable"]);
  if (process.platform === "win32") assert.equal(resolutions, 0);
  assert.deepEqual(f.warnings, []);
});

test("a folder disappearing before its watch leaves the rest of the walk intact", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const [first, second] = await scratchRows(f, ["ROW-A", "ROW-B"]);
  const gone = path.join(f.worktreeRoot, "a-gone");
  fs.mkdirSync(gone);
  fs.symlinkSync(second, path.join(f.worktreeRoot, "incoming"), "junction");
  const watch = fs.watch;
  t.mock.method(fs, "watch", (dir, ...args) => {
    if (dir === gone) fs.rmdirSync(gone);
    return watch(dir, ...args);
  });
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(gone), false);
  assert.equal(fs.existsSync(first), false);
  assert.equal(fs.existsSync(second), true);
  assert.deepEqual(f.warnings, []);
});

test("a gone link cannot hide a sibling that reaches the target", { skip: process.platform !== "win32" && "link watches are Windows-only" }, async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const kind = process.platform === "win32" ? "junction" : "dir";
  const elsewhere = path.join(f.home, "elsewhere");
  fs.mkdirSync(elsewhere);
  const alias = path.join(f.home, "shared", "alias");
  fs.mkdirSync(path.dirname(alias));
  fs.symlinkSync(elsewhere, alias, kind);
  const [first, second] = ["a-host", "b-host"].map((name) => path.join(f.worktreeRoot, name, "link"));
  for (const link of [first, second]) {
    fs.mkdirSync(path.dirname(link));
    fs.symlinkSync(alias, link, kind);
  }
  await eligible(f);
  let loads = 0;
  const cleanup = createPaneCleanup({ ...f.options, pinned: () => {
    if (++loads === 2) {
      fs.unlinkSync(first);
      fs.unlinkSync(alias);
      fs.symlinkSync(target, alias, kind);
    }
    return [];
  } });
  cleanup.start(() => []);
  t.after(() => cleanup.dispose());
  await cleanup.sweep();
  assert.ok(loads >= 2);
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => line.reason), ["linked"]);
  assert.deepEqual(f.warnings, []);
  fs.unlinkSync(second);
  fs.unlinkSync(alias);
});

test("a fresh reflog keeps an otherwise idle worktree", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  await eligible(f);
  const future = new Date(Date.now() + 4 * DAY_MS);
  fs.utimesSync(path.join(git(target, "rev-parse", "--absolute-git-dir"), "logs", "HEAD"), future, future);
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.deepEqual(events(f).filter((line) => line.kind === "hold").map((line) => line.reason), ["written"]);
  assert.deepEqual(f.warnings, []);
});

test("a worktree held by an open pane or a recent row logs why, once", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  await eligible(f);
  f.open([{ id: "other", label: "OTHER", cwd: path.join(target, "src") }]);
  await f.cleanup.sweep();
  await f.cleanup.sweep();
  f.open([]);
  const session = { ...f.session, id: "pane-2" };
  f.cleanup.opened(session);
  await f.cleanup.closed(session, true);
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.deepEqual(events(f).filter((line) => line.kind === "hold").map((line) => [line.reason, fs.realpathSync.native(line.path)]), [["busy", fs.realpathSync.native(target)], ["recent", fs.realpathSync.native(target)]]);
  assert.deepEqual(f.warnings, []);
});

test("a discovered sibling waits for a real pane owner", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  const orphan = path.join(f.worktreeRoot, "orphan");
  git(main, "worktree", "add", "--quiet", "-b", "test-orphan", orphan);
  const stranger = path.join(f.home, "stranger");
  fs.mkdirSync(stranger);
  git(stranger, "init", "--quiet");
  git(stranger, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "--allow-empty", "-m", "stranger");
  git(stranger, "update-ref", "refs/remotes/test/main", "HEAD");
  const unknown = path.join(f.worktreeRoot, "unknown");
  git(stranger, "worktree", "add", "--quiet", "-b", "test-unknown", unknown);
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
  assert.equal(fs.existsSync(orphan), true);
  f.advance(2 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(orphan), true);
  f.session.cwd = orphan;
  f.session.id = "owner";
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(unknown), true);
  assert.doesNotMatch(git(main, "worktree", "list"), /orphan/);
  assert.deepEqual(events(f).filter((line) => line.kind === "worktree").map((line) => path.basename(line.path)), ["worker", "orphan"]);
  assert.deepEqual(f.warnings, []);
});

test("a worktree beside a kept one in the same folder is still found", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  git(main, "worktree", "remove", target);
  const known = path.join(f.worktreeRoot, "group", "known");
  const orphan = path.join(f.worktreeRoot, "group", "orphan");
  git(main, "worktree", "add", "--quiet", "-b", "test-known", known);
  git(main, "worktree", "add", "--quiet", "-b", "test-orphan", orphan);
  fs.writeFileSync(path.join(known, "dirty"), "");
  f.session.cwd = known;
  await eligible(f);
  await f.cleanup.sweep();
  f.advance(2 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(known), true);
  assert.equal(fs.existsSync(orphan), true);
  assert.deepEqual(f.warnings, []);
});

test("a worktree first seen without a row waits a day like a closed pane", async (t) => {
  const f = fixture(t);
  const { main } = repo(f);
  await eligible(f);
  const orphan = path.join(f.worktreeRoot, "orphan");
  git(main, "worktree", "add", "--quiet", "-b", "test-orphan", orphan);
  const old = new Date(Date.now() - 8 * DAY_MS);
  for (const file of [orphan, path.join(orphan, "file"), path.join(git(orphan, "rev-parse", "--absolute-git-dir"), "HEAD"), path.join(git(orphan, "rev-parse", "--absolute-git-dir"), "logs", "HEAD")]) fs.utimesSync(file, old, old);
  await f.cleanup.sweep();
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(orphan), true);
  assert.deepEqual(f.warnings, []);
});

test("an idle worktree holding ignored files a build can't make again is kept", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  fs.appendFileSync(path.join(main, ".git", "info", "exclude"), "*.local\n");
  const independent = path.join(f.worktreeRoot, "independent");
  const control = path.join(f.worktreeRoot, "control");
  git(main, "worktree", "add", "--quiet", "-b", "test-independent", independent);
  git(main, "worktree", "add", "--quiet", "-b", "test-control", control);
  for (const cwd of [independent, control]) {
    const session = { ...f.session, cwd, id: path.basename(cwd), label: "worker" };
    f.cleanup.opened(session);
    await f.cleanup.closed(session, true);
  }
  const targets = [target, independent, control];
  for (const dir of targets) {
    const db = new DatabaseSync(path.join(dir, "customers.local"));
    db.exec("CREATE TABLE invoices(n INTEGER); INSERT INTO invoices VALUES(7)");
    db.close();
  }
  fs.writeFileSync(path.join(control, "visible-edit.txt"), "");
  assert.deepEqual(targets.map((dir) => git(dir, "status", "--porcelain")), ["", "", "?? visible-edit.txt"]);
  await eligible(f);
  await f.cleanup.sweep();
  f.advance(2 * DAY_MS);
  await f.cleanup.sweep();
  assert.deepEqual(targets.map((dir) => fs.existsSync(path.join(dir, "customers.local"))), [true, true, true]);
  assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => [path.basename(line.path), line.reason]).sort(), [["control", "dirty"], ["independent", "ignored"], ["worker", "ignored"]]);
  assert.deepEqual(f.warnings, []);
});

test("an idle worktree whose ignored files are only build output is still swept", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  fs.appendFileSync(path.join(main, ".git", "info", "exclude"), "dist\n");
  for (const file of ["node_modules/pkg/index.js", "dist/app.js"]) {
    fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    fs.writeFileSync(path.join(target, file), "built");
  }
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false, f.warnings.map(String).join("\n"));
  assert.deepEqual(fs.readdirSync(f.worktreeRoot).filter((name) => name.startsWith(".pane-cleanup-")), []);
  assert.deepEqual(events(f).filter((line) => line.kind === "worktree").map((line) => path.basename(line.path)), ["worker"]);
  assert.deepEqual(f.warnings, []);
});

for (const mode of ["clean", "sweep"]) {
  test(`${mode} keeps dist/app.js when only the file is ignored`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo(f);
    fs.appendFileSync(path.join(main, ".git", "info", "exclude"), "\ndist/app.js\n");
    for (const file of ["node_modules/pkg/index.js", "dist/app.js"]) {
      fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
      fs.writeFileSync(path.join(target, file), "local");
    }
    assert.equal(git(target, "status", "--porcelain"), "");
    await eligible(f);
    const { cleaned } = await f.cleanup[mode]() ?? {};
    assert.equal(fs.readFileSync(path.join(target, "dist/app.js"), "utf8"), "local");
    if (cleaned) assert.deepEqual(cleaned.kept.map((group) => group.reason), ["dirty"]);
    else assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => line.reason), ["ignored"]);
    assert.deepEqual(f.warnings, []);
  });

  test(`${mode} removes the build output ignored by this repo`, async (t) => {
    const f = fixture(t);
    const { target } = repo(f);
    fs.copyFileSync(path.join(import.meta.dirname, "..", ".gitignore"), path.join(target, ".gitignore"));
    git(target, "add", ".gitignore");
    git(target, "commit", "--quiet", "-m", "Ignore build output");
    for (const file of ["dist/app.js", "dist-electron/main.js", "dist-server/index.js", "node_modules/pkg/index.js", "tsconfig.tsbuildinfo"]) {
      fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
      fs.writeFileSync(path.join(target, file), "built");
    }
    assert.equal(git(target, "status", "--porcelain"), "");
    await eligible(f);
    await f.cleanup.measure();
    await f.cleanup[mode]();
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(events(f).filter((line) => line.kind === "worktree").map((line) => path.basename(line.path)), ["worker"]);
    assert.deepEqual(f.warnings, []);
  });
}

test("an ignored user file inside a tracked build or coverage folder keeps its worktree", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  fs.appendFileSync(path.join(main, ".git", "info", "exclude"), "*.local\n.env\n");
  for (const file of ["build/icon.txt", "src/coverage/policy.js"]) {
    fs.mkdirSync(path.dirname(path.join(target, file)), { recursive: true });
    fs.writeFileSync(path.join(target, file), "tracked");
  }
  git(target, "add", ".");
  git(target, "commit", "--quiet", "-m", "sources");
  git(target, "update-ref", "refs/remotes/test/main", "HEAD");
  const coverage = path.join(f.worktreeRoot, "coverage");
  git(main, "worktree", "add", "--quiet", "-b", "test-coverage", coverage, "test-worker");
  const session = { ...f.session, cwd: coverage, id: "other", label: "worker" };
  f.cleanup.opened(session);
  await f.cleanup.closed(session, true);
  const files = [path.join(target, "build", "customers.local"), path.join(coverage, "src", "coverage", ".env")];
  for (const file of files) fs.writeFileSync(file, "user data");
  assert.deepEqual([target, coverage].map((dir) => git(dir, "status", "--porcelain")), ["", ""]);
  await eligible(f);
  await f.cleanup.sweep();
  f.advance(2 * DAY_MS);
  await f.cleanup.sweep();
  assert.deepEqual(files.map((file) => fs.existsSync(file)), [true, true]);
  assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => [path.basename(line.path), line.reason, line.file]).sort(), [["coverage", "ignored", "src/coverage/.env"], ["worker", "ignored", "build/customers.local"]]);
  assert.deepEqual(f.warnings, []);
});

test("an ignored-file walk past its cap keeps the worktree", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  for (let index = 0; index < 5; index++) fs.mkdirSync(path.join(target, "node_modules", `pkg-${index}`), { recursive: true });
  await eligible(f);
  const cleanup = createPaneCleanup({ ...f.options, budget: { ...SWEEP_BUDGET, walk: 3 } });
  cleanup.start(() => []);
  t.after(() => cleanup.dispose());
  await cleanup.sweep();
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.deepEqual(events(f).filter((line) => line.kind === "kept").map((line) => line.reason), ["walk cap"]);
  assert.deepEqual(f.warnings, []);
});

test("a fresh ignored file deep inside keeps an otherwise idle worktree", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const deep = path.join(target, "node_modules", "run", "out", "result.js");
  fs.mkdirSync(path.dirname(deep), { recursive: true });
  fs.writeFileSync(deep, "running");
  await eligible(f);
  const future = new Date(Date.now() + 4 * DAY_MS);
  fs.utimesSync(deep, future, future);
  await f.cleanup.sweep();
  assert.equal(fs.readFileSync(deep, "utf8"), "running");
  assert.deepEqual(f.warnings, []);
});

test("Clean up says why a worktree two closed rows share stayed", async (t) => {
  const f = fixture(t);
  const { target } = repo(f, "edits");
  fs.writeFileSync(path.join(target, "file"), "edited, not committed");
  for (const id of ["pane-1", "pane-2"]) {
    f.cleanup.opened({ ...f.session, id });
    await f.cleanup.closed({ ...f.session, id }, true);
  }
  f.advance(4 * DAY_MS);
  const after = await f.cleanup.clean();
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "edited, not committed");
  assert.deepEqual(after.cleaned.kept.map(({ reason, names }) => [reason, names]), [["dirty", ["edits"]]]);
  assert.deepEqual(f.warnings, []);
});

test("Clean up measures and removes a nested worktree, not the folder around it", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  git(main, "worktree", "remove", target);
  const worker = path.join(f.worktreeRoot, "group", "worker");
  git(main, "worktree", "add", "--quiet", "-b", "test-nested", worker);
  fs.mkdirSync(path.join(worker, "src"));
  const sibling = path.join(f.worktreeRoot, "group", "sibling");
  fs.mkdirSync(sibling);
  fs.writeFileSync(path.join(sibling, "big"), "x".repeat(65_536));
  f.session.cwd = path.join(worker, "src");
  await eligible(f);
  const before = await f.cleanup.measure();
  assert.ok(before.total < 65_536, `${before.total} bytes`);
  const after = await f.cleanup.clean();
  assert.equal(fs.existsSync(worker), false);
  assert.equal(fs.readFileSync(path.join(sibling, "big"), "utf8").length, 65_536);
  assert.deepEqual([after.cleaned.removed, after.cleaned.kept], [2, []]);
  assert.ok(after.cleaned.freed > 7 && after.cleaned.freed < 65_536, `${after.cleaned.freed} freed`);
  assert.deepEqual(f.warnings, []);
});

test("a folder the size walk cannot read is not named, and warns", async (t) => {
  const f = fixture(t);
  const inner = path.join(f.scratch, "inner");
  fs.mkdirSync(inner);
  fs.writeFileSync(path.join(inner, "big"), "x".repeat(4096));
  await eligible(f);
  const bytes = 4096 + 7 + fs.statSync(path.join(f.scratch, ".wink-scratch")).size;
  assert.equal((await f.cleanup.measure()).total, bytes);
  const promises = await import("node:fs/promises");
  const readdir = promises.default.readdir;
  const denied = Object.assign(new Error("denied"), { code: "EACCES" });
  t.mock.method(promises.default, "readdir", async (...args) => {
    if (path.resolve(String(args[0])) === path.resolve(inner)) throw denied;
    return readdir(...args);
  });
  assert.equal((await f.cleanup.measure()).total, 0);
  assert.deepEqual(f.warnings, [denied]);
});

async function startHidden(t, command, args, cwd, env = process.env) {
  const child = childProcess.spawn(command, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  const stop = async () => {
    child.stdin?.end();
    child.stdout?.destroy();
    child.stderr?.destroy();
    await waitForExit(child, { signal: "SIGTERM" });
  };
  t.after(stop);
  await new Promise((resolve, reject) => {
    let err = "";
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.stdout.once("data", resolve);
    child.once("error", reject);
    child.once("exit", (status) => reject(new Error(`helper exited early (${status}): ${err}`)));
  });
  return { child, stop };
}

test("a locked worktree's dependency junction keeps its provider until unlocked", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  const modules = path.join(target, "node_modules", "pkg");
  fs.mkdirSync(modules, { recursive: true });
  fs.writeFileSync(path.join(modules, "index.js"), "dependency");
  const consumer = path.join(f.worktreeRoot, "consumer");
  git(main, "worktree", "add", "--quiet", "-b", "consumer", consumer);
  git(main, "worktree", "lock", consumer);
  fs.symlinkSync(path.join(target, "node_modules"), path.join(consumer, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  f.cleanup.opened(f.session);
  await f.cleanup.closed(f.session, true);
  const consumerSession = { ...f.session, id: "pane-2", label: "worker", cwd: consumer };
  f.cleanup.opened(consumerSession);
  await f.cleanup.closed(consumerSession, true);
  f.advance(4 * DAY_MS);

  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.existsSync(consumer), true);
  assert.equal(fs.readFileSync(path.join(consumer, "node_modules", "pkg", "index.js"), "utf8"), "dependency");
  assert.deepEqual(f.warnings, []);

  const after = await f.cleanup.clean();
  assert.equal(fs.existsSync(target), true);
  assert.equal(fs.readFileSync(path.join(consumer, "node_modules", "pkg", "index.js"), "utf8"), "dependency");
  assert.ok(after.cleaned.kept.some(({ reason, names }) => reason === "unsure" && names.includes("worker")));
  assert.ok(after.cleaned.kept.some(({ reason, names }) => reason === "pinned" && names.includes("consumer")));

  git(main, "worktree", "unlock", consumer);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(consumer), false);
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(f.warnings, []);
});

for (const reason of ["keep name", "unpushed"]) {
  test(`a${reason === "unpushed" ? "n" : ""} ${reason} worktree's dependency junction keeps its provider`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo(f);
    const modules = path.join(target, "node_modules");
    fs.mkdirSync(modules);
    fs.writeFileSync(path.join(modules, "index.js"), "dependency");
    const name = reason === "keep name" ? "rel-consumer" : "consumer";
    const consumer = path.join(f.worktreeRoot, name);
    git(main, "worktree", "add", "--quiet", "-b", name, consumer);
    if (reason === "unpushed") {
      git(consumer, "switch", "--detach", "--quiet");
      fs.writeFileSync(path.join(consumer, "file"), "local commit");
      git(consumer, "commit", "--quiet", "-am", "local");
    }
    fs.symlinkSync(modules, path.join(consumer, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    f.cleanup.opened(f.session);
    await f.cleanup.closed(f.session, true);
    const consumerSession = { ...f.session, id: "pane-2", label: "worker", cwd: consumer };
    f.cleanup.opened(consumerSession);
    await f.cleanup.closed(consumerSession, true);
    f.advance(4 * DAY_MS);

    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.readFileSync(path.join(consumer, "node_modules", "index.js"), "utf8"), "dependency");
    assert.deepEqual(f.warnings, []);
  });
}

for (const mode of ["sweep", "clean"]) {
  test(`a deletable worktree and its dependency provider both go via ${mode}, consumer first`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo(f);
    const modules = path.join(target, "node_modules");
    fs.mkdirSync(modules);
    fs.writeFileSync(path.join(modules, "index.js"), "dependency");
    const consumer = path.join(f.worktreeRoot, "consumer");
    git(main, "worktree", "add", "--quiet", "-b", "consumer", consumer);
    git(consumer, "commit", "--quiet", "--allow-empty", "-m", "local");
    fs.symlinkSync(modules, path.join(consumer, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    f.cleanup.opened(f.session);
    await f.cleanup.closed(f.session, true);
    const consumerSession = { ...f.session, id: "pane-2", label: "worker", cwd: consumer };
    f.cleanup.opened(consumerSession);
    await f.cleanup.closed(consumerSession, true);
    f.advance(4 * DAY_MS);

    if (mode === "clean") {
      await f.cleanup.measure();
      const after = await f.cleanup.clean();
      assert.deepEqual(after.cleaned.kept, []);
      assert.equal(after.cleaned.removed, 3);
    } else {
      await f.cleanup.sweep();
    }
    assert.equal(fs.existsSync(consumer), false);
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(events(f).filter((line) => line.kind === "worktree").map((line) => path.basename(line.path)), ["consumer", "worker"]);
    assert.deepEqual(f.warnings, []);
  });
}

test("a worktree held as another process's working folder is kept untouched as in use until it exits", { skip: process.platform !== "win32" && "Windows holds open working folders" }, async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  fs.mkdirSync(path.join(target, "src"));
  fs.writeFileSync(path.join(target, "src", "app.js"), "running");
  git(target, "add", "src/app.js");
  git(target, "commit", "--quiet", "-m", "app");
  git(target, "update-ref", "refs/remotes/test/main", "HEAD");
  const modules = path.join(target, "node_modules");
  for (const pkg of ["a-pkg", "m-pkg", "z-pkg"]) {
    fs.mkdirSync(path.join(modules, pkg), { recursive: true });
    fs.writeFileSync(path.join(modules, pkg, "index.js"), pkg);
  }
  const modulesIno = fs.lstatSync(modules, { bigint: true }).ino;
  await eligible(f);

  const helper = await startHidden(t, process.execPath, ["-e", 'process.stdout.write("ready"); process.stdin.resume();'], target);
  try {
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
    assert.equal(fs.readFileSync(path.join(target, "src", "app.js"), "utf8"), "running");
    assert.equal(fs.lstatSync(modules, { bigint: true }).ino, modulesIno);
    for (const pkg of ["a-pkg", "m-pkg", "z-pkg"]) assert.equal(fs.readFileSync(path.join(modules, pkg, "index.js"), "utf8"), pkg);
    assert.match(git(main, "worktree", "list"), /worktrees[\\/]worker/);
    assert.equal(f.ledger().some((entry) => entry.kept === "remove error"), false);
    assert.deepEqual(f.warnings, []);

    const after = await f.cleanup.clean();
    assert.ok(after.cleaned.kept.some(({ reason, names }) => reason === "inUse" && names.includes("worker")));
    assert.equal(fs.lstatSync(modules, { bigint: true }).ino, modulesIno);

    await helper.stop();
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(f.warnings, []);
  } finally {
    await helper.stop();
  }
});

test("a worktree with a file open inside node_modules is kept untouched as in use until it closes", { skip: process.platform !== "win32" && "Windows holds open files" }, async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const modules = path.join(target, "node_modules");
  for (const pkg of ["a-pkg", "m-pkg", "z-pkg"]) {
    fs.mkdirSync(path.join(modules, pkg), { recursive: true });
    fs.writeFileSync(path.join(modules, pkg, "index.js"), pkg);
  }
  const held = path.join(modules, "m-pkg", "index.js");
  const modulesIno = fs.lstatSync(modules, { bigint: true }).ino;
  await eligible(f);

  const script = "$ProgressPreference = 'SilentlyContinue'; $s = [IO.File]::Open($env:PANE_CLEANUP_HELD, 'Open', 'Read', 'Read'); [Console]::Out.Write('ready'); [Console]::In.ReadLine() | Out-Null; $s.Close()";
  const helper = await startHidden(t, "powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], f.home, { ...process.env, PANE_CLEANUP_HELD: held });
  try {
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.lstatSync(modules, { bigint: true }).ino, modulesIno);
    for (const pkg of ["a-pkg", "m-pkg", "z-pkg"]) assert.equal(fs.readFileSync(path.join(modules, pkg, "index.js"), "utf8"), pkg);
    assert.equal(f.ledger().some((entry) => entry.kept === "remove error"), false);
    assert.deepEqual(f.warnings, []);

    const after = await f.cleanup.clean();
    assert.ok(after.cleaned.kept.some(({ reason, names }) => reason === "inUse" && names.includes("worker")));

    await helper.stop();
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(f.warnings, []);
  } finally {
    await helper.stop();
  }
});

const probeName = (file) => path.basename(String(file)).startsWith(".pane-cleanup-probe-");

async function strandProbe(t, target, stop) {
  const promises = await import("node:fs/promises");
  const rename = promises.default.rename;
  let probe = null;
  t.mock.method(promises.default, "rename", (from, to) => {
    if (probe || !probeName(from) || path.resolve(to) !== path.resolve(target)) return rename(from, to);
    probe = path.resolve(from);
    return stop();
  });
  return () => probe;
}

test("a copy left under its probe name by a stop between the two renames is back under its own name after the next pass", { skip: process.platform !== "win32" && "the move probe is Windows-only" }, async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  fs.mkdirSync(path.join(target, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(target, "node_modules", "pkg", "index.js"), "dep");
  await eligible(f);
  let stopped;
  const stopping = new Promise((resolve) => { stopped = resolve; });
  const probe = await strandProbe(t, target, () => { stopped(); return new Promise(() => {}); });
  const first = createPaneCleanup(f.options);
  first.start(() => []);
  void first.sweep();
  await stopping;
  first.dispose();
  t.mock.restoreAll();
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(probe()), true);

  const restarted = createPaneCleanup(f.options);
  restarted.start(() => [{ id: "other", label: "OTHER", cwd: target }]);
  t.after(() => restarted.dispose());
  await restarted.sweep();
  assert.equal(fs.existsSync(probe()), false);
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.equal(fs.readFileSync(path.join(target, "node_modules", "pkg", "index.js"), "utf8"), "dep");
  assert.match(git(main, "worktree", "list"), /worktrees[\\/]worker/);
  assert.equal(git(target, "status", "--porcelain"), "");
  assert.deepEqual(fs.readdirSync(f.worktreeRoot), ["worker"]);
  assert.deepEqual(f.warnings, []);
});

test("a failed rename back holds the copy as in use and the next pass puts it back", { skip: process.platform !== "win32" && "the move probe is Windows-only" }, async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  await eligible(f);
  const probe = await strandProbe(t, target, async () => { throw Object.assign(new Error("held"), { code: "EPERM" }); });
  await f.cleanup.sweep();
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(path.join(probe(), "file"), "utf8"), "saved");
  assert.equal(f.ledger().some((entry) => entry.kept === "remove error"), false);
  assert.equal(events(f).filter((line) => line.kind === "hold" && line.reason === "busy" && path.basename(line.path) === "worker").length, 1);
  assert.deepEqual(f.warnings, []);

  f.open([{ id: "other", label: "OTHER", cwd: target }]);
  f.advance(DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(probe()), false);
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.match(git(main, "worktree", "list"), /worktrees[\\/]worker/);
  assert.equal(git(target, "status", "--porcelain"), "");
  assert.deepEqual(f.warnings, []);
});

test("a probe whose own name is taken leaves both folders untouched and is logged once", { skip: process.platform !== "win32" && "the move probe is Windows-only" }, async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  await eligible(f);
  const probe = await strandProbe(t, target, async () => { throw Object.assign(new Error("held"), { code: "EPERM" }); });
  await f.cleanup.sweep();
  t.mock.restoreAll();
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "other"), "other");
  for (let pass = 0; pass < 2; pass++) {
    f.advance(DAY_MS);
    await f.cleanup.sweep();
  }
  assert.equal(fs.readFileSync(path.join(probe(), "file"), "utf8"), "saved");
  assert.deepEqual(fs.readdirSync(target), ["other"]);
  assert.equal(fs.readFileSync(path.join(target, "other"), "utf8"), "other");
  assert.equal(events(f).filter((line) => probeName(line.path)).length, 1);
  assert.deepEqual(f.warnings, []);
});

test("a nested worktree left under its probe name by a stop between the two renames is put back on the next pass, and a failed put-back is held and reported", { skip: process.platform !== "win32" && "the move probe is Windows-only" }, async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f, "host/inner");
  await eligible(f);
  let stopped;
  const stopping = new Promise((resolve) => { stopped = resolve; });
  const probe = await strandProbe(t, target, () => { stopped(); return new Promise(() => {}); });
  const first = createPaneCleanup(f.options);
  first.start(() => []);
  void first.sweep();
  await stopping;
  first.dispose();
  t.mock.restoreAll();
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.existsSync(probe()), true);

  const promises = await import("node:fs/promises");
  const rename = promises.default.rename;
  t.mock.method(promises.default, "rename", (from, to) => {
    if (path.resolve(String(from)) === path.resolve(probe()) && path.resolve(String(to)) === path.resolve(target)) {
      return Promise.reject(Object.assign(new Error("held"), { code: "EPERM" }));
    }
    return rename(from, to);
  });
  const held = createPaneCleanup(f.options);
  held.start(() => [{ id: "other", label: "OTHER", cwd: target }]);
  t.after(() => held.dispose());
  await held.sweep();
  t.mock.restoreAll();
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(path.join(probe(), "file"), "utf8"), "saved");
  assert.equal(events(f).filter((line) => line.kind === "hold" && line.reason === "busy" && path.resolve(line.path) === path.resolve(probe())).length, 1);
  assert.deepEqual(f.warnings, []);

  const restarted = createPaneCleanup(f.options);
  restarted.start(() => [{ id: "other", label: "OTHER", cwd: target }]);
  t.after(() => restarted.dispose());
  await restarted.sweep();
  assert.equal(fs.existsSync(probe()), false);
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.match(git(main, "worktree", "list"), /worktrees[\\/]host[\\/]inner/);
  assert.equal(git(target, "status", "--porcelain"), "");
  assert.deepEqual(fs.readdirSync(path.join(f.worktreeRoot, "host")), ["inner"]);
  assert.equal(events(f).filter((line) => line.kind === "restored" && path.resolve(line.path) === path.resolve(target)).length, 1);
  assert.deepEqual(f.warnings, []);
});

test("a Temp wink- folder left under its probe name is put back on the next pass, and a failed put-back is held and reported", async (t) => {
  const f = fixture(t);
  const probe = path.join(f.tempRoot, ".pane-cleanup-probe-0123456789ab-wink-TEST");
  fs.renameSync(f.scratch, probe);
  f.open([{ id: "live", label: "TEST", cwd: f.scratch }]);

  const promises = await import("node:fs/promises");
  const rename = promises.default.rename;
  t.mock.method(promises.default, "rename", (from, to) => {
    if (path.resolve(String(from)) === path.resolve(probe) && path.resolve(String(to)) === path.resolve(f.scratch)) {
      return Promise.reject(Object.assign(new Error("held"), { code: "EPERM" }));
    }
    return rename(from, to);
  });
  await f.cleanup.sweep();
  t.mock.restoreAll();
  assert.equal(fs.existsSync(f.scratch), false);
  assert.equal(fs.readFileSync(path.join(probe, "file"), "utf8"), "scratch");
  assert.equal(events(f).filter((line) => line.kind === "hold" && line.reason === "busy" && path.resolve(line.path) === path.resolve(probe)).length, 1);
  assert.deepEqual(f.warnings, []);

  await f.cleanup.sweep();
  assert.equal(fs.existsSync(probe), false);
  assert.equal(fs.readFileSync(path.join(f.scratch, "file"), "utf8"), "scratch");
  assert.equal(events(f).filter((line) => line.kind === "restored" && path.resolve(line.path) === path.resolve(f.scratch)).length, 1);
  assert.deepEqual(f.warnings, []);
});

test("a stranded nested or Temp probe whose own name is taken leaves both folders untouched and is logged once", { skip: process.platform !== "win32" && "the move probe is Windows-only" }, async (t) => {
  const f = fixture(t);
  const { target } = repo(f, "host/inner");
  await eligible(f);
  const nestedProbe = await strandProbe(t, target, async () => { throw Object.assign(new Error("held"), { code: "EPERM" }); });
  await f.cleanup.sweep();
  t.mock.restoreAll();
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, "other"), "other");
  const tempProbe = path.join(f.tempRoot, ".pane-cleanup-probe-0123456789ab-wink-TEST");
  fs.mkdirSync(tempProbe);
  fs.writeFileSync(path.join(tempProbe, "file"), "scratch");
  fs.mkdirSync(f.scratch);
  fs.writeFileSync(path.join(f.scratch, "other"), "new-scratch");
  f.open([{ id: "live", label: "TEST", cwd: f.scratch }]);

  for (let pass = 0; pass < 2; pass++) {
    f.advance(DAY_MS);
    await f.cleanup.sweep();
  }
  assert.equal(fs.readFileSync(path.join(nestedProbe(), "file"), "utf8"), "saved");
  assert.deepEqual(fs.readdirSync(target), ["other"]);
  assert.equal(fs.readFileSync(path.join(target, "other"), "utf8"), "other");
  assert.equal(fs.readFileSync(path.join(tempProbe, "file"), "utf8"), "scratch");
  assert.deepEqual(fs.readdirSync(f.scratch), ["other"]);
  assert.equal(fs.readFileSync(path.join(f.scratch, "other"), "utf8"), "new-scratch");
  assert.equal(events(f).filter((line) => line.kind === "hold" && line.reason === "name taken" && path.resolve(line.path) === path.resolve(nestedProbe())).length, 1);
  assert.equal(events(f).filter((line) => line.kind === "hold" && line.reason === "name taken" && path.resolve(line.path) === path.resolve(tempProbe)).length, 1);
  assert.deepEqual(f.warnings, []);
});

test("a partial removal restores real node_modules as the same folder", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  fs.mkdirSync(path.join(target, "packages", "app"), { recursive: true });
  fs.writeFileSync(path.join(target, "packages", "app", "index.js"), "app");
  git(target, "add", "packages/app/index.js");
  git(target, "commit", "--quiet", "-m", "app");
  git(target, "update-ref", "refs/remotes/test/main", "HEAD");
  const modules = path.join(target, "node_modules");
  const nested = path.join(target, "packages", "app", "node_modules");
  fs.mkdirSync(path.join(modules, "pkg"), { recursive: true });
  fs.writeFileSync(path.join(modules, "pkg", "index.js"), "root-dep");
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(nested, "sub.js"), "nested-dep");
  const modulesIno = fs.lstatSync(modules, { bigint: true }).ino;
  const nestedIno = fs.lstatSync(nested, { bigint: true }).ino;
  const execFile = childProcess.execFile;
  const failure = new Error("partial worktree removal");
  let attempted = false;
  t.mock.method(childProcess, "execFile", (file, args, options, callback) => {
    if (file !== "git" || args[2] !== "worktree" || args[3] !== "remove") return execFile(file, args, options, callback);
    attempted = true;
    return execFile(file, ["--version"], options, () => {
      fs.rmSync(target, { recursive: true });
      callback(failure, "");
    });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await eligible(f);

  await f.cleanup.sweep();
  assert.equal(attempted, true);
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.equal(fs.readFileSync(path.join(modules, "pkg", "index.js"), "utf8"), "root-dep");
  assert.equal(fs.lstatSync(modules, { bigint: true }).ino, modulesIno);
  assert.equal(fs.readFileSync(path.join(nested, "sub.js"), "utf8"), "nested-dep");
  assert.equal(fs.lstatSync(nested, { bigint: true }).ino, nestedIno);
  assert.equal(git(target, "status", "--porcelain"), "");
  assert.match(git(main, "worktree", "list"), /worktrees[\\/]worker/);
  assert.deepEqual(fs.readdirSync(f.worktreeRoot), ["worker"]);

  t.mock.restoreAll();
  syncBuiltinESMExports();
  f.advance(DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
  assert.deepEqual(fs.readdirSync(f.worktreeRoot), []);
});

test("a partial removal restores a node_modules junction to its target", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  const shared = path.join(f.home, "shared-modules");
  fs.mkdirSync(shared);
  fs.writeFileSync(path.join(shared, "pkg.js"), "shared");
  const modules = path.join(target, "node_modules");
  fs.symlinkSync(shared, modules, process.platform === "win32" ? "junction" : "dir");
  const execFile = childProcess.execFile;
  const failure = new Error("partial worktree removal");
  let attempted = false;
  t.mock.method(childProcess, "execFile", (file, args, options, callback) => {
    if (file !== "git" || args[2] !== "worktree" || args[3] !== "remove") return execFile(file, args, options, callback);
    attempted = true;
    return execFile(file, ["--version"], options, () => {
      fs.rmSync(target, { recursive: true });
      callback(failure, "");
    });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await eligible(f);

  await f.cleanup.sweep();
  assert.equal(attempted, true);
  assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "saved");
  assert.equal(fs.lstatSync(modules).isSymbolicLink(), true);
  assert.equal(fs.realpathSync.native(modules), fs.realpathSync.native(shared));
  assert.equal(fs.readFileSync(path.join(modules, "pkg.js"), "utf8"), "shared");
  assert.equal(git(target, "status", "--porcelain"), "");
  assert.match(git(main, "worktree", "list"), /worktrees[\\/]worker/);

  t.mock.restoreAll();
  syncBuiltinESMExports();
  f.advance(DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readFileSync(path.join(shared, "pkg.js"), "utf8"), "shared");
});

test("measure reports drive free and total bytes for the worktree root, walking up if missing", async (t) => {
  const f = fixture(t);
  const missing = path.join(f.home, "missing-wt", "nested");
  const cleanup = createPaneCleanup({ ...f.options, worktreeRoot: missing });
  t.after(() => cleanup.dispose());
  const promises = await import("node:fs/promises");
  const checked = [];
  t.mock.method(promises.default, "statfs", async (dir) => {
    checked.push(path.resolve(String(dir)));
    if (path.resolve(String(dir)) !== path.resolve(f.home)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return { bsize: 4096, blocks: 1000, bavail: 80, bfree: 90 };
  });
  const measured = await cleanup.measure();
  assert.deepEqual(measured.drive, { free: 4096 * 80, total: 4096 * 1000 });
  assert.deepEqual(checked, [path.resolve(missing), path.resolve(path.dirname(missing)), path.resolve(f.home)]);

  t.mock.method(promises.default, "statfs", async () => { throw new Error("unsupported"); });
  assert.equal((await cleanup.measure()).drive, null);
});

test("the first storage answer after a start already carries the drive", async (t) => {
  const f = fixture(t);
  const worker = createPaneCleanupWorker({ home: f.home, tempRoot: f.tempRoot, worktreeRoot: f.worktreeRoot, dataDir: path.join(f.home, ".orbit"), instance: "app", warn: (error) => f.warnings.push(error) });
  t.after(() => worker.dispose());
  const { drive } = await worker.storage();
  assert.ok(drive?.total > 0 && drive.free >= 0);
});

test("a drive read is fresh without a new measure, and a drive that does not answer holds nobody", async (t) => {
  const f = fixture(t);
  const promises = await import("node:fs/promises");
  let answer = async () => ({ bsize: 1, blocks: 1000, bavail: 80 });
  t.mock.method(promises.default, "statfs", () => answer());
  const { at } = await f.cleanup.measure();
  answer = async () => ({ bsize: 1, blocks: 1000, bavail: 70 });
  await f.cleanup.readDrive();
  const { drive, measuring, at: still } = f.cleanup.storage();
  assert.deepEqual([drive, measuring, still], [{ free: 70, total: 1000 }, false, at]);

  let wake;
  answer = () => new Promise((resolve) => { wake = resolve; });
  await f.cleanup.readDrive();
  assert.deepEqual(f.cleanup.storage().drive, { free: 70, total: 1000 });
  wake({ bsize: 1, blocks: 1000, bavail: 60 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.cleanup.storage().drive, { free: 60, total: 1000 });
});

for (const mode of ["clean", "sweep"]) {
  test(`${mode} reopens a sole local branch byte for byte`, async (t) => {
    const f = fixture(t);
    const { target, main } = repo(f);
    git(main, "update-ref", "-d", "refs/remotes/test/main");
    const bytes = Buffer.from([0, 1, 255, 2]);
    fs.writeFileSync(path.join(target, "file"), bytes);
    git(target, "commit", "-qam", "unique");
    const refs = git(main, "show-ref");
    const calls = [];
    const execFile = childProcess.execFile;
    t.mock.method(childProcess, "execFile", (file, args, ...rest) => {
      if (file === "git") calls.push(args);
      return execFile(file, args, ...rest);
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    await eligible(f);
    await f.cleanup.measure();
    await f.cleanup[mode]();
    assert.equal(fs.existsSync(target), false, JSON.stringify([events(f), f.warnings.map(String)]));
    assert.deepEqual(fs.readdirSync(f.worktreeRoot), []);
    assert.doesNotMatch(git(main, "worktree", "list"), /worker/);
    assert.equal(git(main, "show-ref"), refs);
    assert.deepEqual(calls.filter((args) => args[3] === "remove").map((args) => args.slice(2, 4)), [["worktree", "remove"]]);
    assert.ok(!calls.flat().some((arg) => /^(?:--force|-f|-D|--delete|prune|reset|update-ref|push|fetch|commit|add)$/.test(arg)));
    git(main, "worktree", "add", "-q", target, "test-worker");
    assert.deepEqual(fs.readFileSync(path.join(target, "file")), bytes);
  });
}

for (const ref of ["heads/saved", "tags/saved", "remotes/test/saved", null]) {
  test(`detached same-tree commit with ${ref ?? "no anchor"}`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo(f);
    git(target, "switch", "-q", "--detach");
    git(target, "commit", "-q", "--allow-empty", "-m", "draft");
    git(target, "commit", "-q", "--allow-empty", "-m", "same");
    const head = git(target, "rev-parse", "HEAD");
    if (ref) git(main, "update-ref", "refs/" + ref, head);
    await eligible(f);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(target), !ref);
    if (ref) assert.equal(git(main, "rev-parse", "refs/" + ref), head);
    else assert.equal(git(target, "rev-parse", "HEAD"), head);
  });
}

for (const state of ["non-branch HEAD", "earlier detached commit", "MERGE_HEAD", "private ref", "assume-unchanged", "skip-worktree", ".cache/only.db", "dist/.env", "untracked", "replacement"]) {
  test(`protects ${state} on a published tip`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo(f);
    let file = path.join(target, "file");
    let draft;
    if (state === "non-branch HEAD") git(target, "symbolic-ref", "HEAD", "refs/remotes/test/main");
    if (state === "earlier detached commit") {
      git(target, "switch", "-q", "--detach");
      git(target, "commit", "-q", "--allow-empty", "-m", "draft");
      draft = git(target, "rev-parse", "HEAD");
      git(target, "switch", "-q", "test-worker");
    }
    if (state === "MERGE_HEAD") fs.writeFileSync(path.join(git(target, "rev-parse", "--absolute-git-dir"), state), git(target, "rev-parse", "HEAD") + "\n");
    if (state === "private ref") git(target, "update-ref", "refs/worktree/only", "HEAD");
    if (state.includes("/")) {
      fs.appendFileSync(path.join(main, ".git", "info", "exclude"), "\n.cache/\ndist/\n");
      file = path.join(target, state);
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, "private");
    }
    if (state === "skip-worktree" || state === "assume-unchanged") {
      git(target, "update-index", "--" + state, "file");
      fs.writeFileSync(file, "hidden");
    }
    if (state === "untracked") {
      file = path.join(target, "new");
      fs.writeFileSync(file, "unsaved");
    }
    else assert.equal(git(target, "status", "--porcelain"), "");
    await eligible(f);
    await f.cleanup.flush();
    if (state === "replacement") {
      git(main, "worktree", "move", target, path.join(f.home, "parked"));
      git(main, "worktree", "add", "-q", "-b", "other", target);
    }
    const bytes = fs.readFileSync(file);
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(file), true);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.match(git(main, "worktree", "list"), /worker/);
    if (draft) {
      git(main, "tag", "saved", draft);
      await f.cleanup.measure();
      await f.cleanup.clean();
      assert.equal(fs.existsSync(target), false);
    }
  });
}

for (const immediate of [true, false]) {
  test(`scratch hosting an outside checkout survives ${immediate ? "report" : "idle"}`, async (t) => {
    const f = fixture(t);
    const { main, target } = repo({ ...f, home: f.scratch });
    f.cleanup.opened(f.session);
    await f.cleanup.closed(f.session, !immediate);
    if (!immediate) await sweeps(f);
    assert.equal(fs.existsSync(main), true);
    assert.equal(git(target, "status", "--porcelain"), "");
  });
}

test("a lookalike backup is never evidence of disposal", async (t) => {
  const f = fixture(t);
  const tree = path.join(f.worktreeRoot, ".pane-cleanup-abc123", "tree");
  fs.mkdirSync(tree, { recursive: true });
  fs.writeFileSync(path.join(tree, "only"), "user");
  f.advance(4 * DAY_MS);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(path.join(tree, "only")), true);
});

test("a stop after unlink restores the junction before a busy retry", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const link = path.join(target, "node_modules");
  fs.symlinkSync(f.home, link, process.platform === "win32" ? "junction" : "dir");
  await eligible(f);
  await crashBeforeRemoval(t, f);
  assert.equal(fs.existsSync(link), false);
  for (let pass = 0; pass < 2; pass++) {
    const restarted = createPaneCleanup(f.options);
    restarted.start(() => [{ id: "other", cwd: target }]);
    await restarted.sweep();
    restarted.dispose();
    assert.equal(fs.existsSync(link), true);
    assert.equal(fs.realpathSync.native(link), fs.realpathSync.native(f.home));
  }
});

for (const stop of [true, false]) {
  test(`${stop ? "restart after Git success" : "failed log append"} records removal once`, async (t) => {
    const f = fixture(t);
    const { target, main } = repo(f);
    const head = git(target, "rev-parse", "HEAD");
    await eligible(f);
    const promises = (await import("node:fs/promises")).default;
    const append = promises.appendFile;
    const hit = Promise.withResolvers();
    t.mock.method(promises, "appendFile", async (file, line, options) => {
      if (JSON.parse(line).kind !== "worktree") return append(file, line, options);
      hit.resolve();
      if (stop) return new Promise(() => {});
      throw new Error("log unavailable");
    });
    const first = createPaneCleanup(f.options);
    first.start(() => []);
    const run = first.sweep();
    if (stop) await Promise.race([hit.promise, run]);
    else await run;
    first.dispose();
    t.mock.restoreAll();
    assert.equal(fs.existsSync(target), false);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "file"), "replacement");
    for (let pass = 0; pass < 2; pass++) {
      const restarted = createPaneCleanup(f.options);
      restarted.start(() => []);
      await restarted.sweep();
      restarted.dispose();
    }
    const logs = events(f).filter((line) => line.kind === "worktree");
    assert.equal(logs.length, 1);
    assert.equal(logs[0].head, head);
    assert.equal(path.resolve(logs[0].repo), path.resolve(main, ".git"));
    assert.equal(logs[0].branch, "refs/heads/test-worker");
    assert.equal(logs[0].savedBy, logs[0].branch);
    assert.ok(logs[0].operation);
    assert.equal(fs.readFileSync(path.join(target, "file"), "utf8"), "replacement");
  });
}

test("ten checkout decisions preserve branch IDs and reopened bytes", async (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.scratch, ".wink-scratch"));
  const { main, target } = repo(f, "sole");
  const cases = [];
  for (const name of ["sole", "second", "locked", "private", "anchored", "unanchored", "dirty", "hidden", "personal", "primary"]) {
    const cwd = path.join(f.worktreeRoot, name);
    if (name === "primary") {
      git(f.home, "clone", "-q", main, cwd);
    } else {
      if (cwd !== target) git(main, "worktree", "add", "-q", "-b", "test-" + name, cwd);
      if (name === "unanchored") git(cwd, "switch", "-q", "--detach");
      fs.writeFileSync(path.join(cwd, "file"), name);
      git(cwd, "commit", "-qam", name);
    }
    if (name === "second") git(cwd, "branch", "extra");
    if (name === "anchored") git(cwd, "switch", "-q", "--detach");
    if (name === "locked") git(main, "worktree", "lock", cwd);
    if (name === "private") {
      fs.mkdirSync(path.join(cwd, "node_modules"));
      fs.writeFileSync(path.join(cwd, "node_modules", "only.db"), "private");
    }
    if (name === "hidden") git(cwd, "update-index", "--skip-worktree", "file");
    if (name === "dirty" || name === "hidden") fs.appendFileSync(path.join(cwd, "file"), " edit");
    if (name !== "personal") {
      const pane = { ...f.session, id: name, label: "worker", cwd };
      f.cleanup.opened(pane);
      await f.cleanup.closed(pane);
    }
    cases.push({ name, cwd, expected: ["sole", "second", "anchored"].includes(name), head: git(cwd, "rev-parse", "HEAD"), bytes: fs.readFileSync(path.join(cwd, "file")) });
  }
  const refs = git(main, "show-ref");
  f.advance(4 * DAY_MS);
  await f.cleanup.measure();
  const { cleaned } = await f.cleanup.clean();
  assert.equal(git(main, "show-ref"), refs);
  for (const { name, cwd, expected, head, bytes } of cases) {
    const removed = !fs.existsSync(cwd);
    t.diagnostic(`${name} expected removed=${expected} got=${removed} head=${head}`);
    assert.equal(removed, expected, name);
    if (removed) {
      assert.equal(git(main, "rev-parse", "refs/heads/test-" + name), head);
      git(main, "worktree", "add", "-q", cwd, "test-" + name);
    }
    assert.deepEqual(fs.readFileSync(path.join(cwd, "file")), bytes);
  }
  assert.equal(cleaned.removed, 3);
  assert.equal(cleaned.kept.reduce((n, group) => n + group.count, 0), 7);
});

test("a shared branch reflog preserves an amended commit", async (t) => {
  const f = fixture(t);
  const { target, main } = repo(f);
  git(target, "commit", "-q", "--allow-empty", "-m", "draft");
  const draft = git(target, "rev-parse", "HEAD");
  git(target, "commit", "-q", "--allow-empty", "--amend", "-m", "final");
  await eligible(f);
  await f.cleanup.sweep();
  assert.equal(fs.existsSync(target), false);
  assert.equal(git(main, "rev-parse", "test-worker@{1}"), draft);
});

test("manual retry counts same names across repositories once per checkout", async (t) => {
  const f = fixture(t);
  fs.unlinkSync(path.join(f.scratch, ".wink-scratch"));
  const targets = [];
  for (const group of ["one", "two"]) {
    const home = path.join(f.home, group);
    fs.mkdirSync(home);
    const { target } = repo({ ...f, home }, group + "/worker");
    targets.push(target);
    git(target, "commit", "-q", "--allow-empty", "-m", "saved");
    for (const id of ["a", "b"]) {
      const pane = { ...f.session, cwd: target, id: group + id, label: "worker" };
      f.cleanup.opened(pane);
      await f.cleanup.closed(pane);
    }
  }
  await f.cleanup.flush();
  f.advance(2 * DAY_MS);
  const rows = f.ledger().map((entry) => ({ ...entry, kept: "unpushed", checkedAt: f.options.now() }));
  fs.writeFileSync(path.join(f.home, ".orbit", "pane-ledger.json"), JSON.stringify(rows));
  const restarted = createPaneCleanup(f.options);
  restarted.start(() => []);
  t.after(() => restarted.dispose());
  await restarted.measure();
  const { cleaned } = await restarted.clean();
  assert.equal(cleaned.removed, 2);
  assert.deepEqual(cleaned.kept, []);
  const logs = events(f).filter((line) => line.kind === "worktree");
  assert.equal(new Set(logs.map((line) => line.repo)).size, 2);
  assert.equal(new Set(logs.map((line) => line.operation)).size, 2);
  assert.ok(targets.every((dir) => !fs.existsSync(dir)));
});

for (const problem of ["missing branch", "failed proof", "missing store", "nested store", "alternate store", "primary"]) {
  test(`a ${problem} keeps the working files`, async (t) => {
    const f = fixture(t);
    const { main } = repo(problem === "nested store" ? { ...f, home: f.worktreeRoot } : f);
    if (problem === "primary") {
      f.session.cwd = path.join(f.worktreeRoot, "main");
      git(f.home, "clone", "-q", main, f.session.cwd);
    }
    await eligible(f);
    await f.cleanup.flush();
    if (problem === "missing branch") git(main, "update-ref", "-d", "refs/heads/test-worker");
    if (problem === "missing store") fs.renameSync(main, path.join(f.home, "away"));
    if (problem === "alternate store") fs.writeFileSync(path.join(main, ".git", "objects", "info", "alternates"), f.scratch + "\n");
    if (problem === "failed proof") {
      const execFile = childProcess.execFile;
      t.mock.method(childProcess, "execFile", (file, args, options, callback) => {
        if (args.includes("HEAD^{commit}")) return execFile("git", ["--version"], options, () => callback(new Error("proof failed")));
        return execFile(file, args, options, callback);
      });
      syncBuiltinESMExports();
      t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
    }
    await f.cleanup.sweep();
    assert.equal(fs.existsSync(path.join(f.session.cwd, "file")), true);
    assert.equal(fs.readFileSync(path.join(f.session.cwd, "file"), "utf8"), "saved");
  });
}

test("a folder is saved only when clean, on a branch or without a repository", async (t) => {
  const f = fixture(t);
  const { main, target } = repo(f);
  const plain = path.join(f.home, "plain");
  const inner = path.join(target, "inner");
  fs.mkdirSync(plain);
  fs.mkdirSync(inner);
  const saved = (cwd) => f.cleanup.saved(cwd);
  assert.deepEqual([await saved(main), await saved(target), await saved(inner), await saved(plain)], [true, true, true, true]);
  assert.equal(await saved(path.join(f.home, "gone")), false);
  const file = path.join(target, "file");
  fs.writeFileSync(file, "changed");
  assert.equal(await saved(target), false);
  assert.equal(await saved(inner), false);
  git(target, "add", "file");
  assert.equal(await saved(target), false);
  git(target, "commit", "--quiet", "-m", "saved");
  assert.equal(await saved(target), true);
  fs.writeFileSync(path.join(target, "new"), "new");
  assert.equal(await saved(target), false);
  fs.rmSync(path.join(target, "new"));
  git(target, "checkout", "--quiet", "--detach");
  assert.equal(await saved(target), true);
  git(target, "commit", "--quiet", "--allow-empty", "-m", "on no branch");
  assert.equal(await saved(target), false);
  fs.rmSync(path.join(target, ".git"));
  fs.writeFileSync(path.join(target, ".git"), "gitdir: nowhere");
  assert.equal(await saved(target), false);
});

test("the cleanup thread answers whether a folder is saved", async (t) => {
  const f = fixture(t);
  const { target } = repo(f);
  const worker = createPaneCleanupWorker({ home: f.home, tempRoot: f.tempRoot, worktreeRoot: f.worktreeRoot, dataDir: path.join(f.home, ".orbit"), instance: "app", warn: (error) => f.warnings.push(error) });
  t.after(() => worker.dispose());
  assert.equal(await worker.saved(target), true);
  fs.writeFileSync(path.join(target, "file"), "changed");
  assert.equal(await worker.saved(target), false);
});
