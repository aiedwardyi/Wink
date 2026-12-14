import assert from "node:assert/strict";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";

import { scratch } from "../../runtime/release.mjs";
import { prepareProfile } from "./profile.mjs";

const root = join(scratch, "t3-live-abc123");
const home = join(root, "codex");
const tools = join(scratch, "tools");
const binaryPath = join(tools, "codex.exe");
const provider = { binaryPath, model: "test-model" };
const options = { provider, sha256: "a".repeat(64) };
const signal = new AbortController().signal;

function disk() {
  const files = new Map([[scratch, "dir"], [root, "dir"], [tools, "dir"], [binaryPath, "file"]]);
  const trace = [];
  const fs = {
    async lstat(path) {
      const type = files.get(path);
      if (!type) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return {
        isSymbolicLink: () => type === "link", isFile: () => type === "file" || type === "hardlink",
        isDirectory: () => type === "dir", nlink: type === "hardlink" ? 2 : 1, ino: 1,
      };
    },
    async mkdir(path) {
      if (files.has(path) || files.get(dirname(path)) !== "dir") throw new Error("Not a fresh directory");
      files.set(path, "dir");
    },
    async readdir(path) { return [...files.keys()].filter(file => dirname(file) === path).map(file => basename(file)); },
    async realpath(path) { return path; },
  };
  return {
    files, trace, fs,
    async verify(path, digest) { trace.push({ path, digest }); },
    spawn(path, argv, config) { trace.push({ path, argv, config }); return "child"; },
  };
}

test("only an approved local native CLI, model and fresh scratch profile are accepted", async () => {
  const io = disk();
  for (const path of [
    "", "codex.exe", "C:\\bin\\codex.exe", "\\\\host\\share\\codex.exe", "\\\\?\\C:\\codex.exe",
    binaryPath + " --help", binaryPath + ":stream", binaryPath + ".cmd", join(root, "codex.exe"),
    join(scratch, "tools-other", "codex.exe"), tools + "\\..\\tools\\codex.exe",
  ]) {
    await assert.rejects(prepareProfile(root, { ...options, provider: { ...provider, binaryPath: path } }, io));
  }
  for (const folder of [".", scratch, tools, join(root, "nested"), join(scratch, "..", "outside"), root + "\\..\\new"]) {
    await assert.rejects(prepareProfile(folder, options, io));
  }
  for (const change of [
    { provider: undefined }, { provider: { ...provider, args: [] } }, { provider: { ...provider, model: "--flag" } },
    { sha256: undefined }, { sha256: "wrong" }, { stage: true },
  ]) await assert.rejects(prepareProfile(root, { ...options, ...change }, io));
  assert.deepEqual(io.trace, []);
  assert.equal(io.files.has(home), false);
});

test("links, reused homes and substituted tools fail before spawn", async () => {
  for (const [path, type] of [
    [scratch, "link"], [root, "link"], [home, "link"], [join(root, "setup"), "dir"],
    [join(home, "auth.json"), "file"], [tools, "link"], [binaryPath, "link"], [binaryPath, "hardlink"],
    [binaryPath, "dir"],
  ]) {
    const io = disk();
    io.files.set(home, "dir");
    io.files.set(path, type);
    await assert.rejects(async () => (await prepareProfile(root, options, io)).launch(signal, false));
    assert.deepEqual(io.trace, []);
  }
  for (const change of [
    io => { io.fs.realpath = async path => path === tools ? root : path; },
    io => { io.verify = async () => { throw new Error("wrong digest"); }; },
    io => { io.verify = async () => io.files.set(binaryPath, "link"); },
    io => {
      const { lstat } = io.fs;
      io.verify = async () => { io.fs.lstat = async path => ({ ...await lstat(path), ino: 2 }); };
    },
    io => io.files.set(join(home, "state"), "link"),
    io => io.files.set(join(home, "config.toml"), "file"),
    io => io.files.set(join(home, "auth.json"), "hardlink"),
    io => io.files.set(join(root, "setup", "work"), "link"),
  ]) {
    const io = disk();
    const profile = await prepareProfile(root, options, io);
    change(io);
    await assert.rejects(profile.launch(signal, false));
    assert.ok(!io.trace.some(entry => entry.argv));
  }
});

test("only the parent stages the pinned binary and every launch gets the private profile", async () => {
  const io = disk();
  io.files.delete(binaryPath);
  const profile = await prepareProfile(root, {
    ...options,
    stage(approved, abort) {
      assert.deepEqual(approved, provider);
      assert.equal(abort, signal);
      io.files.set(approved.binaryPath, "file");
    },
  }, io);
  assert.equal(await profile.launch(signal, false), null);
  assert.deepEqual(io.trace, []);
  await profile.stage(signal);
  await assert.rejects(profile.stage(signal));
  assert.equal(await profile.launch(signal, false), "child");
  assert.equal(await profile.launch(signal, true), "child");
  assert.equal(io.trace.length, 4);
  for (const i of [0, 2]) {
    assert.deepEqual(io.trace[i], { path: binaryPath, digest: options.sha256 });
    const { path, argv, config } = io.trace[i + 1];
    assert.equal(path, binaryPath);
    assert.equal(argv[0], "app-server");
    assert.ok(argv.includes("cli_auth_credentials_store='file'"));
    assert.ok(argv.includes("analytics.enabled=false"));
    assert.equal(config.shell, false);
    assert.equal(config.windowsHide, true);
    assert.deepEqual(config.stdio, ["pipe", "pipe", "ignore"]);
    assert.equal(config.cwd, join(root, "setup", "work"));
    assert.equal(config.env.CODEX_HOME, home);
    for (const key of ["HOME", "USERPROFILE", "PATH", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA"]) {
      assert.equal(dirname(config.env[key]) === root || dirname(config.env[key]) === join(root, "setup"), true);
    }
    assert.doesNotMatch(Object.keys(config.env).join(" "), /TOKEN|KEY|PROXY|OPTIONS|WINK|ORBIT/);
  }
  await assert.rejects(prepareProfile(root, options, io));
});

test("a prepared host must have the same Codex settings and a pristine home and work folder", async () => {
  const work = join(root, "work");
  const t3 = join(root, "t3");
  const userdata = join(t3, "userdata");
  const path = join(userdata, "settings.json");
  for (const change of [
    config => { config.binaryPath = "elsewhere"; }, config => { config.homePath = root; },
    (config, io) => io.files.set(path, "link"), (config, io) => io.files.set(userdata, "link"),
    (config, io) => io.files.set(join(home, "auth.json"), "file"),
    (config, io) => io.files.set(join(work, ".env"), "file"), null,
  ]) {
    const io = disk();
    for (const dir of [work, home, t3, userdata]) io.files.set(dir, "dir");
    io.files.set(path, "file");
    const config = { binaryPath, homePath: home };
    io.fs.readFile = async file => {
      assert.equal(file, path);
      return JSON.stringify({
        providerInstances: { codex: { driver: "codex", enabled: true, config } },
        defaultModelSelection: { instanceId: "codex", model: provider.model },
      });
    };
    if (change) {
      change(config, io);
      await assert.rejects(prepareProfile(root, options, io));
    } else {
      const profile = await prepareProfile(root, options, io);
      assert.equal(profile.homePath, home);
    }
    assert.deepEqual(io.trace, []);
  }
});
