import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { removeTempDir } from "../server/testing/cleanup.ts";
import { createPaneCleanup } from "./pane-cleanup.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", windowsHide: true }).trim();

// Optional comparison for the release audit. Normal runs only use the current checkout.
const revisions = process.env.AUDIT_348_COMPARE === "1" ? ["898e08eb7", "checkout", "303df75a8"] : ["checkout"];
async function cleanupAt(revision, home) {
  if (revision === "checkout") return createPaneCleanup;
  const files = ["worker-peak.mjs", "pane-cleanup.mjs"];
  if (revision === "303df75a8") files.push("pane-cleanup-git.mjs", "pane-cleanup-links.mjs", "pane-cleanup-procs.mjs", "pane-cleanup-scratch.mjs");
  for (const file of files) {
    const source = execFileSync("git", ["show", `${revision}:electron/${file}`], { cwd: import.meta.dirname, windowsHide: true });
    fs.writeFileSync(path.join(home, file), source);
  }
  return (await import(pathToFileURL(path.join(home, "pane-cleanup.mjs")).href)).createPaneCleanup;
}

for (const revision of revisions) for (const mode of ["clean", "sweep"]) {
  test(`${revision} ${mode} keeps the only copy of a locally configured signing file on an unpushed worker branch`, async (t) => {
    const root = fs.realpathSync.native(os.tmpdir());
    const home = fs.mkdtempSync(path.join(root, "wink-config-test-"));
    assert.equal(path.dirname(fs.realpathSync.native(home)), root);
    assert.equal(fs.lstatSync(home).isSymbolicLink(), false);
    let cleanup;
    t.after(async () => {
      cleanup?.dispose();
      await cleanup?.flush();
      assert.equal(fs.realpathSync.native(home), home);
      await removeTempDir(home);
    });
    const makeCleanup = await cleanupAt(revision, home);
    const main = path.join(home, "repo");
    const worktreeRoot = path.join(home, "workers");
    const tempRoot = path.join(home, "temp");
    const target = path.join(worktreeRoot, "widget");
    for (const dir of [main, worktreeRoot, tempRoot]) fs.mkdirSync(dir);
    let time = Date.now();
    const warnings = [];
    cleanup = makeCleanup({
      home, tempRoot, worktreeRoot, now: () => time, warn: (err) => warnings.push(String(err)),
      schedule: () => ({}), cancel: () => {},
    });
    cleanup.start(() => []);
    git(main, "init", "-q");
    git(main, "config", "user.name", "Test");
    git(main, "config", "user.email", "test@example.test");
    fs.writeFileSync(path.join(main, ".gitignore"), "/build/signing.js\n");
    fs.writeFileSync(path.join(main, "package.cjs"), 'module.exports = require("./build/signing.js");\n');
    git(main, "add", ".");
    git(main, "commit", "-qm", "Packaging reads a private per-PC signing config");
    git(main, "worktree", "add", "-q", "-b", "widget", target);
    const pane = { id: "widget", botId: "bot", cwd: target, label: "worker", tempRoot };
    cleanup.opened(pane);
    fs.writeFileSync(path.join(target, "widget.txt"), "finished task");
    git(target, "add", "widget.txt");
    git(target, "commit", "-qm", "Add widget");
    await cleanup.closed(pane);
    await cleanup.flush();

    // A user sets up packaging here after the pane closes. Nothing generates this file.
    const config = path.join(target, "build", "signing.js");
    const text = 'module.exports = { identity: "Local test company", profile: "desktop" };\n';
    fs.mkdirSync(path.dirname(config));
    fs.writeFileSync(config, text);
    const tip = git(target, "rev-parse", "HEAD");
    assert.equal(git(target, "remote"), "");
    assert.ok(git(target, "rev-list", "HEAD", "--not", "--remotes").includes(tip));
    assert.equal(git(target, "status", "--porcelain", "--untracked-files=all"), "");
    assert.equal(git(target, "check-ignore", "build/signing.js"), "build/signing.js");
    assert.equal(git(main, "ls-tree", "-r", "widget", "--", "build/signing.js"), "");
    time += 2 * 86_400_000;
    await cleanup[mode]();
    assert.deepEqual(warnings, []);
    assert.equal(git(main, "rev-parse", "widget"), tip);
    t.diagnostic(JSON.stringify({ folder: fs.existsSync(target), config: fs.existsSync(config), backupFolders: fs.readdirSync(worktreeRoot), tip }));
    assert.equal(fs.existsSync(config), true, "the branch cannot restore the private config");
    assert.equal(fs.readFileSync(config, "utf8"), text);
  });
}
