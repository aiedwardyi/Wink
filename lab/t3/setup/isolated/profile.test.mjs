import assert from "node:assert/strict";
import { link, mkdir, readFile, readdir, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { fixture, fresh } from "../../runtime/profile-fixture.mjs";
import { scratch } from "../../runtime/release.mjs";
import { prepareProfile } from "./profile.mjs";

const signal = new AbortController().signal;
const noChild = { spawn: assert.fail };

test("setup requires a direct live root, the exact provider and its matching digest", async t => {
  const { root, provider, sha256 } = await fixture(t);
  const options = { provider, sha256 };
  const { binaryPath } = provider;
  for (const path of [
    "", "codex.exe", "C:\\bin\\codex.exe", "\\\\host\\share\\codex.exe", "\\\\?\\C:\\codex.exe",
    binaryPath + " --help", binaryPath + ":stream", binaryPath + ".cmd", join(root, "codex.exe"),
    join(scratch, "tools", "codex.exe"), join(await fresh(t), "tools", sha256, "codex.exe"),
    dirname(binaryPath) + "\\..\\" + sha256 + "\\codex.exe",
  ]) {
    await assert.rejects(prepareProfile(root, { ...options, provider: { ...provider, binaryPath: path } }, noChild));
  }
  for (const folder of [".", scratch, join(root, "nested"), join(scratch, "..", "outside"), root + "\\..\\new"]) {
    await assert.rejects(prepareProfile(folder, options, noChild));
  }
  for (const change of [
    { provider: undefined }, { provider: { ...provider, args: [] } }, { provider: { ...provider, model: "--flag" } },
    { sha256: undefined }, { sha256: "wrong" }, { sha256: "a".repeat(64) }, { stage: true },
  ]) await assert.rejects(prepareProfile(root, { ...options, ...change }, noChild));
  assert.deepEqual(await readdir(root), []);
});

test("only the parent stages the pinned binary and every launch gets the private profile", async t => {
  const { root, provider, sha256, stage } = await fixture(t);
  const trace = [];
  const profile = await prepareProfile(root, {
    provider, sha256,
    async stage(approved, abort) {
      assert.deepEqual(approved, provider);
      assert.ok(Object.isFrozen(approved));
      assert.equal(abort, signal);
      await stage();
    },
  }, { spawn(path, argv, config) { trace.push({ path, argv, config }); return "child"; } });
  assert.equal(await profile.launch(signal, false), null);
  await profile.stage(signal);
  await assert.rejects(profile.stage(signal));
  assert.equal(await profile.launch(signal, false), "child");
  assert.equal(await profile.launch(signal, true), "child");
  assert.equal(trace.length, 2);
  for (const { path, argv, config } of trace) {
    assert.equal(path, provider.binaryPath);
    assert.deepEqual(argv, ["app-server"]);
    assert.equal(config.shell, false);
    assert.equal(config.windowsHide, true);
    assert.deepEqual(config.stdio, ["pipe", "pipe", "ignore"]);
    assert.equal(config.cwd, join(root, "setup", "work"));
    assert.equal(config.env.CODEX_HOME, join(root, "home", "codex"));
    assert.equal(config.env.CODEX_SQLITE_HOME, join(profile.homePath, "state"));
    for (const key of ["HOME", "USERPROFILE", "PATH", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"]) {
      assert.ok(config.env[key] === join(root, "setup") || dirname(config.env[key]) === join(root, "setup"));
    }
    assert.doesNotMatch(Object.keys(config.env).join(" "), /TOKEN|KEY|PROXY|OPTIONS|WINK|ORBIT/);
  }
  await assert.rejects(prepareProfile(root, { provider, sha256 }, noChild));
});

test("cancelled staging cannot leave an implicitly approved tool", async t => {
  const trial = await fixture(t);
  const controller = new AbortController();
  const profile = await prepareProfile(trial.root, {
    ...trial, async stage() { await trial.stage(); controller.abort(); },
  }, noChild);
  await assert.rejects(profile.stage(controller.signal), { name: "AbortError" });
  await assert.rejects(profile.launch(signal, false), /provider/);
});

test("reused directories, settings and auth leftovers cannot initialize setup", async t => {
  for (const dir of ["home", "setup", "t3/userdata", "codex", "work"]) {
    const trial = await fixture(t);
    await trial.stage();
    const path = join(trial.root, dir);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, dir === "t3/userdata" ? "settings.json" : "auth.json"), "{}");
    await assert.rejects(prepareProfile(trial.root, trial, noChild), /provider/);
  }
});

test("substituted tools, config, inherited auth and nonempty work are refused before spawn", async t => {
  for (const change of [
    ({ binaryPath }) => writeFile(binaryPath, "changed", { flag: "a" }),
    async ({ binaryPath }) => {
      const bytes = await readFile(binaryPath);
      await unlink(binaryPath);
      await writeFile(binaryPath, bytes);
    },
    ({ binaryPath, alias }) => link(binaryPath, alias),
    ({ homePath, alias }) => link(join(homePath, "config.toml"), alias),
    ({ homePath }) => writeFile(join(homePath, "config.toml"), "unexpected"),
    ({ homePath }) => writeFile(join(homePath, ".env"), ""),
    ({ homePath }) => writeFile(join(homePath, "auth.json"), "{}"),
    async ({ homePath, alias }) => {
      await mkdir(join(homePath, "state"));
      await writeFile(alias, "test");
      await link(alias, join(homePath, "state", "trial.sqlite"));
    },
    ({ root }) => writeFile(join(root, "setup/work/.env"), ""),
    ({ root }) => mkdir(join(root, "home/t3")),
  ]) {
    const trial = await fixture(t);
    await trial.stage();
    let launches = 0;
    const profile = await prepareProfile(trial.root, trial, { spawn() { launches++; } });
    await change({ ...trial.provider, root: trial.root, homePath: profile.homePath, alias: join(await fresh(t), "link") });
    await assert.rejects(profile.launch(signal, false));
    assert.equal(launches, 0);
  }
});

test("junctions cannot redirect the tools, setup workspace, profile or state", async t => {
  for (const entry of ["tools", "setup/work", "home/codex", "home/codex/state"]) {
    const trial = await fixture(t);
    await trial.stage();
    const profile = await prepareProfile(trial.root, trial, noChild);
    const path = join(trial.root, entry);
    const target = join(await fresh(t), "target");
    if (entry.endsWith("state")) await mkdir(target);
    else await rename(path, target);
    await symlink(target, path, "junction");
    try {
      await assert.rejects(profile.launch(signal, false), /provider/);
    } finally {
      await unlink(path);
    }
  }
});
