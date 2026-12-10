import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { removeTempDir } from "../server/testing/cleanup.ts";
import { createPaneCleanup } from "./pane-cleanup.mjs";

const NEEDLE = "SEARCH_ROOT_NEEDLE_7f3a";
const dirLink = process.platform === "win32" ? "junction" : "dir";
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();

function findRipgrep() {
  if (process.env.RG_BIN && fs.existsSync(process.env.RG_BIN)) return process.env.RG_BIN;
  const probe = spawnSync("rg", ["--version"], { encoding: "utf8", windowsHide: true });
  return probe.status === 0 ? "rg" : null;
}

function runRg(rg, args, cwd) {
  const result = spawnSync(rg, args, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  assert.ok(result.status === 0 || result.status === 1, `rg failed (${result.status}): ${result.stderr}`);
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function makeCleanup(t, { home, tempRoot, worktreeRoot }) {
  const warnings = [];
  const cleanup = createPaneCleanup({
    home,
    tempRoot,
    worktreeRoot,
    warn: (error) => warnings.push(error),
    schedule: () => ({}),
    cancel() {},
    setPriority() {},
  });
  t.after(async () => {
    cleanup.dispose();
    await cleanup.flush();
  });
  return { cleanup, warnings };
}

function sandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worktree-ignore-"));
  const home = path.join(root, "home");
  const tempRoot = path.join(root, "temp");
  fs.mkdirSync(home);
  fs.mkdirSync(tempRoot);
  t.after(async () => { await removeTempDir(root); });
  return { root, home, tempRoot };
}

function hasAnchoredRule(file) {
  return fs.readFileSync(file, "utf8").split(/\r?\n/).some((line) => line.trim() === "/*");
}

test("writes .ignore in configured worktree root and default ~/orbit-wt without touching parent folders", async (t) => {
  const { root, home, tempRoot } = sandbox(t);
  const parent = path.join(root, "work");
  const worktreeRoot = path.join(parent, "wt");
  const defaultRoot = path.join(home, "orbit-wt");
  fs.mkdirSync(worktreeRoot, { recursive: true });
  fs.mkdirSync(defaultRoot, { recursive: true });

  const { cleanup, warnings } = makeCleanup(t, { home, tempRoot, worktreeRoot });
  cleanup.start(() => []);
  await cleanup.flush();

  assert.equal(fs.existsSync(path.join(worktreeRoot, ".ignore")), true);
  assert.equal(hasAnchoredRule(path.join(worktreeRoot, ".ignore")), true);
  assert.equal(fs.existsSync(path.join(defaultRoot, ".ignore")), true);
  assert.equal(hasAnchoredRule(path.join(defaultRoot, ".ignore")), true);
  assert.deepEqual(fs.readdirSync(parent), ["wt"]);
  assert.equal(fs.existsSync(path.join(home, ".ignore")), false);
  assert.equal(fs.existsSync(path.join(home, ".rgignore")), false);
  assert.deepEqual(warnings, []);
});

test("skips absent roots at start and writes .ignore on opened, sweep, and clean once present", async (t) => {
  const { root, home, tempRoot } = sandbox(t);
  const parent = path.join(root, "work");
  const worktreeRoot = path.join(parent, "wt");
  const defaultRoot = path.join(home, "orbit-wt");
  fs.mkdirSync(parent, { recursive: true });

  const { cleanup, warnings } = makeCleanup(t, { home, tempRoot, worktreeRoot });
  cleanup.start(() => []);
  await cleanup.flush();

  assert.equal(fs.existsSync(worktreeRoot), false);
  assert.equal(fs.existsSync(defaultRoot), false);

  const task = path.join(worktreeRoot, "task-1");
  fs.mkdirSync(task, { recursive: true });
  cleanup.opened({ id: "pane-1", botId: "bot", label: "TASK | model | high", cwd: task, tempRoot });
  await cleanup.flush();

  const ignoreFile = path.join(worktreeRoot, ".ignore");
  assert.equal(fs.existsSync(ignoreFile), true);
  assert.equal(hasAnchoredRule(ignoreFile), true);
  assert.equal(fs.existsSync(defaultRoot), false);

  fs.unlinkSync(ignoreFile);
  await cleanup.sweep();
  assert.equal(fs.existsSync(ignoreFile), true);
  assert.equal(hasAnchoredRule(ignoreFile), true);

  fs.unlinkSync(ignoreFile);
  await cleanup.clean();
  assert.equal(fs.existsSync(ignoreFile), true);
  assert.equal(hasAnchoredRule(ignoreFile), true);
  assert.deepEqual(warnings, []);
});

test("is idempotent and preserves existing custom .ignore rules", async (t) => {
  const { root, home, tempRoot } = sandbox(t);
  const worktreeRoot = path.join(root, "wt");
  fs.mkdirSync(worktreeRoot);
  const ignoreFile = path.join(worktreeRoot, ".ignore");
  fs.writeFileSync(ignoreFile, "custom-cache/\n");

  const { cleanup, warnings } = makeCleanup(t, { home, tempRoot, worktreeRoot });
  cleanup.start(() => []);
  await cleanup.flush();

  const afterStart = fs.readFileSync(ignoreFile, "utf8");
  assert.ok(afterStart.includes("custom-cache/\n"));
  assert.equal(hasAnchoredRule(ignoreFile), true);

  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(ignoreFile, past, past);
  const beforeMtime = fs.statSync(ignoreFile).mtimeMs;

  cleanup.opened({ id: "pane-1", botId: "bot", label: "TASK | model | high", cwd: worktreeRoot, tempRoot });
  await cleanup.flush();
  await cleanup.sweep();
  await cleanup.clean();

  assert.equal(fs.readFileSync(ignoreFile, "utf8"), afterStart);
  assert.equal(fs.statSync(ignoreFile).mtimeMs, beforeMtime);
  assert.deepEqual(warnings, []);
});

test("concurrent cleanup instances creating .ignore in the same root do not collide", async (t) => {
  const { root, home, tempRoot } = sandbox(t);
  const worktreeRoot = path.join(root, "wt");
  fs.mkdirSync(worktreeRoot);

  const instances = Array.from({ length: 6 }, () => makeCleanup(t, { home, tempRoot, worktreeRoot }));
  for (const item of instances) item.cleanup.start(() => []);
  await Promise.all(instances.map((item) => item.cleanup.flush()));

  assert.equal(hasAnchoredRule(path.join(worktreeRoot, ".ignore")), true);
  assert.deepEqual(fs.readdirSync(worktreeRoot), [".ignore"]);
  for (const item of instances) assert.deepEqual(item.warnings, []);
});

test("skips symlinked root, symlinked .ignore, home directory, and git checkouts", async (t) => {
  const { root, home, tempRoot } = sandbox(t);

  const realTarget = path.join(root, "real-wt");
  const linkedRoot = path.join(root, "linked-wt");
  fs.mkdirSync(realTarget);
  fs.symlinkSync(realTarget, linkedRoot, dirLink);
  const a = makeCleanup(t, { home, tempRoot, worktreeRoot: linkedRoot });
  a.cleanup.start(() => []);
  await a.cleanup.flush();
  assert.equal(fs.existsSync(path.join(realTarget, ".ignore")), false);
  assert.deepEqual(a.warnings, []);
  fs.unlinkSync(linkedRoot);

  const b = makeCleanup(t, { home, tempRoot, worktreeRoot: home });
  b.cleanup.start(() => []);
  await b.cleanup.flush();
  assert.equal(fs.existsSync(path.join(home, ".ignore")), false);
  assert.deepEqual(b.warnings, []);

  const repoRoot = path.join(root, "repo-as-root");
  fs.mkdirSync(repoRoot);
  git(repoRoot, "init", "--quiet");
  const c = makeCleanup(t, { home, tempRoot, worktreeRoot: repoRoot });
  c.cleanup.start(() => []);
  await c.cleanup.flush();
  assert.equal(fs.existsSync(path.join(repoRoot, ".ignore")), false);
  assert.deepEqual(c.warnings, []);

  const symlinkIgnoreRoot = path.join(root, "symlink-ignore-wt");
  const outside = path.join(root, "outside.txt");
  fs.mkdirSync(symlinkIgnoreRoot);
  fs.writeFileSync(outside, "untouched\n");
  try {
    fs.symlinkSync(outside, path.join(symlinkIgnoreRoot, ".ignore"), "file");
  } catch (error) {
    if (error.code === "EPERM") return;
    throw error;
  }
  const d = makeCleanup(t, { home, tempRoot, worktreeRoot: symlinkIgnoreRoot });
  d.cleanup.start(() => []);
  await d.cleanup.flush();
  assert.equal(fs.readFileSync(outside, "utf8"), "untouched\n");
  assert.deepEqual(d.warnings, []);
});

test("real rg skips worktree children from above while finding files inside a worktree and leaving git status clean", async (t) => {
  const { root, home, tempRoot } = sandbox(t);
  const mainRepo = path.join(root, "main-repo");
  fs.mkdirSync(mainRepo);
  git(mainRepo, "init", "--quiet");
  git(mainRepo, "config", "user.name", "Test");
  git(mainRepo, "config", "user.email", "test@example.test");
  fs.writeFileSync(path.join(mainRepo, "root.txt"), `${NEEDLE} in root\n`);
  fs.mkdirSync(path.join(mainRepo, "sub"));
  fs.writeFileSync(path.join(mainRepo, "sub", "nested.txt"), `${NEEDLE} in sub\n`);
  git(mainRepo, "add", ".");
  git(mainRepo, "commit", "--quiet", "-m", "fixture");

  const parent = path.join(root, "work");
  const worktreeRoot = path.join(parent, "wt");
  const sibling = path.join(parent, "notes");
  fs.mkdirSync(worktreeRoot, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(path.join(sibling, "keep.txt"), `${NEEDLE} in sibling\n`);

  const wt1 = path.join(worktreeRoot, "wt1");
  git(mainRepo, "worktree", "add", "--quiet", "-b", "feat-wt1", wt1);
  fs.writeFileSync(path.join(wt1, "untracked.txt"), `${NEEDLE} untracked\n`);

  const nestedWt = path.join(worktreeRoot, "group", "worker");
  fs.mkdirSync(nestedWt, { recursive: true });
  fs.writeFileSync(path.join(nestedWt, "deep.txt"), `${NEEDLE} nested\n`);

  const { cleanup, warnings } = makeCleanup(t, { home, tempRoot, worktreeRoot });
  cleanup.start(() => []);
  await cleanup.flush();

  assert.equal(git(wt1, "status", "--porcelain", "--untracked-files=all"), "?? untracked.txt");
  assert.deepEqual(warnings, []);

  const rg = findRipgrep();
  if (!rg) {
    assert.equal(hasAnchoredRule(path.join(worktreeRoot, ".ignore")), true);
    return;
  }

  // Prove this rg reads parent-dir ignore files by default: an unanchored '*' hides files inside wt1.
  const probeParent = path.join(root, "parent-ignore-probe");
  const probeChild = path.join(probeParent, "child");
  fs.mkdirSync(probeChild, { recursive: true });
  fs.writeFileSync(path.join(probeParent, ".ignore"), "*\n");
  fs.writeFileSync(path.join(probeChild, "a.txt"), `${NEEDLE}\n`);
  assert.deepEqual(runRg(rg, ["--no-heading", NEEDLE, "."], probeChild), []);

  const above = runRg(rg, ["--no-heading", NEEDLE, parent], root);
  assert.equal(above.length, 1);
  assert.match(above[0], /notes[\\/]keep\.txt/);

  const aboveReplGlobs = runRg(rg, ["-l", "-i", NEEDLE, parent, "--glob", "!**/node_modules/**", "--glob", "!**/.git/**"], root);
  assert.equal(aboveReplGlobs.length, 1);
  assert.match(aboveReplGlobs[0], /notes[\\/]keep\.txt/);

  const aboveFiles = runRg(rg, ["--files", parent], root);
  assert.equal(aboveFiles.length, 1);
  assert.match(aboveFiles[0], /notes[\\/]keep\.txt/);

  assert.deepEqual(runRg(rg, ["--no-heading", NEEDLE, worktreeRoot], root), []);

  const inside = runRg(rg, ["--no-heading", NEEDLE, "."], wt1).sort();
  assert.equal(inside.length, 3);
  assert.ok(inside.some((line) => /root\.txt/.test(line)));
  assert.ok(inside.some((line) => /untracked\.txt/.test(line)));
  assert.ok(inside.some((line) => /sub[\\/]nested\.txt/.test(line)));

  const insideFiles = runRg(rg, ["--files", "."], wt1).sort();
  assert.equal(insideFiles.length, 3);

  const insideSub = runRg(rg, ["--no-heading", NEEDLE, "."], path.join(wt1, "sub"));
  assert.equal(insideSub.length, 1);
  assert.match(insideSub[0], /nested\.txt/);

  const explicitWt = runRg(rg, ["--no-heading", NEEDLE, wt1], root);
  assert.equal(explicitWt.length, 3);

  const insideNested = runRg(rg, ["--no-heading", NEEDLE, "."], nestedWt);
  assert.equal(insideNested.length, 1);
  assert.match(insideNested[0], /deep\.txt/);
});
