import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, dirname, join } from "node:path";
import test, { before, mock } from "node:test";

import { fixture } from "../runtime/profile-fixture.mjs";
import { scratch } from "../runtime/release.mjs";

let withConnected;
before(async () => {
  const connected = new URL("./connected.mjs", import.meta.url);
  const stage = new URL("../setup/stage.mjs", import.meta.url);
  const hook = registerHooks({
    resolve(name, context, next) {
      const dependency = context.parentURL === connected.href && !name.startsWith("node:") &&
        !["../setup/stage.mjs", "../runtime/release.mjs"].includes(name);
      const service = context.parentURL === stage.href && ["./live.mjs", "../runtime/host.mjs"].includes(name);
      if (dependency || service) {
        return { shortCircuit: true, url: import.meta.url };
      }
      return next(name, context);
    },
  });
  try {
    ({ withConnected } = await import(connected));
  } finally {
    hook.deregister();
  }
});

export const botId = "bot", threadId = "control";
export const mountInner = assert.fail, contextMessage = assert.fail;
export const createContext = () => assert.fail;
export const startServer = mock.fn(() => assert.fail("Unexpected scripted host"));

let trial;
async function options(t, failure) {
  const source = await fixture(t);
  await source.stage();
  const provider = { ...source.provider, sha256: source.sha256 };
  const events = [];
  const roots = [];
  const page = { url: () => "about:blank", isClosed: () => false };
  const server = { close() { events.push("host closed"); } };
  const error = new Error(failure);
  trial = { failure, error, provider, events, roots, page, server };
  startServer.mock.resetCalls();
  t.after(() => {
    assert.equal(existsSync(source.root), false);
    assert.equal(startServer.mock.callCount(), 0);
    assert.deepEqual(roots, []);
  });
  return {
    source: "staged", mode: "preview", provider,
    async drive() {
      events.push("drive");
      if (failure === "drive") throw error;
    },
    afterClose(path) {
      assert.equal(path, roots.pop());
      assert.equal(existsSync(path), false);
      events.push(basename(path).split("-")[1] + " removed");
    },
  };
}

export async function verifyDistribution() {
  trial.events.push("verify");
  if (trial.failure === "distribution") throw trial.error;
}

export async function launchBrowser(mode) {
  trial.events.push("browser");
  assert.equal(mode, "preview");
  return {
    async newContext(config) {
      assert.deepEqual(config, { serviceWorkers: "block", permissions: [], acceptDownloads: false });
      return { newPage: async () => trial.page };
    },
    async close() {
      trial.events.push("browser closed");
      if (trial.failure === "browser close") throw trial.error;
    },
  };
}

function remember(root, prefix) {
  assert.equal(dirname(root), scratch);
  assert.ok(basename(root).startsWith(prefix));
  assert.ok(existsSync(root));
  trial.roots.push(root);
}

export async function startLiveSetup(root, { provider, sha256 }) {
  remember(root, "t3-live-");
  assert.equal(sha256, trial.provider.sha256);
  assert.deepEqual(provider, { binaryPath: join(root, "tools", sha256, "codex.exe"), model: trial.provider.model });
  const finished = Promise.withResolvers();
  return {
    profile: provider, finished: finished.promise,
    async open(page) {
      assert.equal(page, trial.page);
      trial.events.push("setup");
      if (trial.failure === "reject") finished.reject(trial.error);
      else finished.resolve(trial.failure !== "cancel");
    },
    async close() { trial.events.push("setup closed"); },
  };
}

export async function startLiveServer(root, { browser, provider }) {
  trial.events.push("host");
  assert.equal(root, trial.roots[0]);
  assert.equal(browser, true);
  assert.equal(provider.model, trial.provider.model);
  if (trial.failure === "host") throw trial.error;
  return trial.server;
}

export async function hostCatalog(server) {
  trial.events.push("catalog");
  assert.equal(server, trial.server);
  return [{ instanceId: "preview", models: { default: "other" } }];
}

export function selectModel([instance], selection) {
  assert.deepEqual(selection, { instanceId: instance.instanceId, model: trial.provider.model });
  trial.selection = selection;
  return selection;
}

export function bindLive({ root }) {
  remember(root, "t3-registry-");
  return { close() { trial.events.push("binding closed"); } };
}

export function createConnection({ root, selection, openRuntime }) {
  remember(root, "t3-drafts-");
  assert.equal(selection, trial.selection);
  return { openRuntime, async close() { trial.events.push("connection closed"); } };
}

export async function openT3({ root, browser, live }) {
  assert.equal(root, trial.roots[0]);
  assert.equal(browser, true);
  assert.equal(live.provider, trial.selection);
  const config = { browser, provider: live.provider };
  assert.throws(() => live.startServer(trial.roots[1], config), /Unassigned trial host/);
  assert.throws(() => live.startServer(root, { ...config, browser: false }), /Unassigned trial host/);
  assert.throws(() => live.startServer(root, { browser, provider: { ...live.provider } }), /Unassigned trial host/);
  assert.equal(await live.startServer(root, config), trial.server);
  assert.throws(() => live.startServer(root, config), /Unassigned trial host/);
  trial.events.push("runtime");
  return {};
}

export async function withShared({ mode, openRuntime, drive }) {
  trial.events.push("shared");
  assert.equal(mode, "preview");
  await openRuntime({ browser: true });
  await drive({});
}

test("staged input requires explicit preview and a complete provider before browser launch", async t => {
  const input = await options(t);
  for (const change of [
    { mode: undefined }, { mode: "preview-check" }, { inspectFixture: assert.fail },
    ...["binaryPath", "sha256", "model"].map(key => ({ provider: { ...input.provider, [key]: "" } })),
  ]) {
    await assert.rejects(withConnected({ ...input, ...change }), /Invalid trial mode/);
    assert.deepEqual(trial.events, []);
  }
});

test("a distribution rejection stops preview before browser launch", async t => {
  const input = await options(t, "distribution");
  await assert.rejects(withConnected(input), error => error === trial.error);
  assert.deepEqual(trial.events, ["verify"]);
});

const setup = ["verify", "browser", "setup", "setup closed"];
for (const failure of ["cancel", "reject", "host", "browser close"]) {
  test("staged preview cleans up without fallback on " + failure, async t => {
    const input = await options(t, failure);
    await assert.rejects(withConnected(input), failure === "cancel" ? /Setup cancelled/ : error => error === trial.error);
    const expected = [...setup];
    if (failure === "host" || failure === "browser close") expected.push("host");
    expected.push("browser closed");
    if (failure === "browser close") expected.push("host closed");
    assert.deepEqual(trial.events, [...expected, "live removed"]);
  });
}

for (const failure of [undefined, "drive"]) {
  test("accepted setup hands off one host and cleans up after " + (failure ? "drive failure" : "success"), async t => {
    const input = await options(t, failure);
    if (failure) await assert.rejects(withConnected(input), error => error === trial.error);
    else await withConnected(input);
    assert.deepEqual(trial.events, [
      ...setup, "host", "browser closed", "catalog", "shared", "runtime", "drive",
      "connection closed", "binding closed", "host closed", "drafts removed", "registry removed", "live removed",
    ]);
  });
}
