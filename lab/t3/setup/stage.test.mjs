import assert from "node:assert/strict";
import { link, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test, { afterEach, before, mock } from "node:test";

import { checkBinary } from "../runtime/live-host.mjs";
import { fixture, fresh } from "../runtime/profile-fixture.mjs";

export const startLiveSetup = mock.fn(() => assert.fail("Unexpected setup"));
export const startLiveServer = mock.fn(() => assert.fail("Unexpected host"));
let stageHost;

before(async () => {
  const hook = registerHooks({
    resolve(name, context, next) {
      if (name === "./live.mjs" || name === "../runtime/host.mjs") {
        return { shortCircuit: true, url: import.meta.url };
      }
      return next(name, context);
    },
  });
  try {
    ({ stageHost } = await import("./stage.mjs"));
  } finally {
    hook.deregister();
  }
});

afterEach(() => {
  for (const fn of [startLiveSetup, startLiveServer]) {
    fn.mock.restore();
    fn.mock.resetCalls();
  }
});

async function options(t, data) {
  const source = await fixture(t, data);
  await source.stage();
  const page = { url: () => "about:blank", isClosed: () => false };
  return { root: await fresh(t), page, ...source.provider, sha256: source.sha256 };
}

test("only the verified setup profile starts the browser host after setup closes", async t => {
  const input = await options(t);
  const { root, page, sha256, model, binaryPath } = input;
  const tools = join(root, "tools");
  const staged = join(tools, sha256, "codex.exe");
  const profile = Object.freeze({ binaryPath: staged, model });
  const server = { close: mock.fn() };
  const opened = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const close = mock.fn(() => closed.promise);
  startLiveSetup.mock.mockImplementation(async (path, config) => {
    assert.equal(path, root);
    assert.deepEqual(config, { provider: profile, sha256 });
    assert.notEqual(config.provider, profile);
    checkBinary(tools, staged);
    return { profile, open: opened.resolve, finished: finished.promise, close };
  });
  startLiveServer.mock.mockImplementation(async (path, config) => {
    assert.equal(path, root);
    assert.deepEqual(config, { provider: profile, browser: true });
    assert.equal(config.provider, profile);
    return server;
  });
  const pending = stageHost(input);
  assert.equal(await Promise.race([opened.promise, pending]), page);
  assert.deepEqual(await readFile(staged), await readFile(binaryPath));
  assert.equal(startLiveServer.mock.callCount(), 0);
  finished.resolve(true);
  await Promise.resolve();
  assert.equal(close.mock.callCount(), 1);
  assert.equal(startLiveServer.mock.callCount(), 0);
  closed.resolve();
  assert.equal(await pending, server);
  assert.equal(startLiveServer.mock.callCount(), 1);
  assert.equal(server.close.mock.callCount(), 0);
});

for (const failure of ["open", "cancel", "finish", "close", "host"]) {
  test("tears down setup and propagates " + failure + " failure without fallback", async t => {
    const input = await options(t);
    const finished = Promise.withResolvers();
    const close = mock.fn(async () => {
      if (failure === "close") throw new Error("close failed");
    });
    startLiveSetup.mock.mockImplementation(async () => ({
      profile: Object.freeze({ binaryPath: join(input.root, "tools", input.sha256, "codex.exe"), model: input.model }),
      async open() {
        if (failure === "open") throw new Error("open failed");
        if (failure === "finish") finished.reject(new Error("finish failed"));
        else finished.resolve(failure !== "cancel");
      },
      finished: finished.promise, close,
    }));
    startLiveServer.mock.mockImplementation(async () => { throw new Error("host failed"); });
    await assert.rejects(stageHost(input), failure === "cancel" ? /closed|cancel/i : new RegExp(failure + " failed"));
    assert.equal(close.mock.callCount(), 1);
    assert.equal(startLiveServer.mock.callCount(), failure === "host" ? 1 : 0);
  });
}

test("requires a fresh root, blank page, explicit model, absolute source and independent pin", async t => {
  const input = await options(t);
  for (const change of [
    { root: input.root + "\\.." }, { page: { ...input.page, url: () => "about:config" } },
    { page: { ...input.page, isClosed: () => true } }, { model: undefined }, { model: "--help" },
    { binaryPath: "codex.exe" }, { binaryPath: input.binaryPath + ":extra" },
    { binaryPath: input.binaryPath.replace("codex.exe", ".\\codex.exe") },
    { sha256: undefined }, { sha256: "../tools" }, { sha256: input.sha256.toUpperCase() },
    { sha256: "0".repeat(64) },
  ]) {
    await assert.rejects(stageHost({ ...input, ...change }));
    assert.deepEqual(await readdir(input.root), []);
  }
  assert.equal(startLiveSetup.mock.callCount(), 0);
  assert.equal(startLiveServer.mock.callCount(), 0);
});

test("closing the page during source verification leaves the host root empty", async t => {
  const input = await options(t);
  let closed = false;
  input.page.isClosed = () => closed;
  const pending = stageHost(input);
  closed = true;
  await assert.rejects(pending, /fresh setup page/);
  assert.equal(startLiveSetup.mock.callCount(), 0);
  assert.deepEqual(await readdir(input.root), []);
});

test("closing the page while setup starts still closes setup before navigation", async t => {
  const input = await options(t);
  const close = mock.fn();
  const open = mock.fn(assert.fail);
  startLiveSetup.mock.mockImplementation(async () => {
    input.page.isClosed = () => true;
    return { open, close, finished: Promise.resolve(false) };
  });
  await assert.rejects(stageHost(input), /fresh setup page/);
  assert.equal(open.mock.callCount(), 0);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(startLiveServer.mock.callCount(), 0);
});

test("never overwrites an existing target or accepts a hard-linked source", async t => {
  const input = await options(t);
  const dir = join(input.root, "tools", input.sha256);
  await mkdir(dir, { recursive: true });
  const target = join(dir, "codex.exe");
  await writeFile(target, "existing", { flag: "wx" });
  await assert.rejects(stageHost(input));
  assert.equal(await readFile(target, "utf8"), "existing");
  await link(input.binaryPath, join(dir, "alias"));
  const root = await fresh(t);
  await assert.rejects(stageHost({ ...input, root }));
  assert.deepEqual(await readdir(root), []);
  assert.equal(startLiveSetup.mock.callCount(), 0);
});

test("matching digest alone cannot stage a script", async t => {
  const input = await options(t, Buffer.from("script"));
  await assert.rejects(stageHost(input), /provider/);
  assert.equal(startLiveSetup.mock.callCount(), 0);
});
