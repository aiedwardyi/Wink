import assert from "node:assert/strict";
import cp from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { link, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { transform } from "esbuild";

import * as host from "./host.mjs";
import { executable, scratch } from "./release.mjs";
import { fixture, fresh } from "./profile-fixture.mjs";
import { prepareProfile } from "../setup/isolated/profile.mjs";
import { startLiveSetup } from "../setup/live.mjs";

test("live startup requires an explicit staged provider before preparing a home", async t => {
  const root = await fresh(t);
  assert.equal(typeof host.startLiveServer, "function");
  await assert.rejects(host.startLiveServer(root), /provider/i);
  await assert.rejects(host.startLiveServer(root, {
    provider: { binaryPath: "codex.exe", model: "trial" },
  }), /provider/i);
  assert.deepEqual(await readdir(root), []);
});

async function stage(t, data) {
  const trial = await fixture(t, data);
  await trial.stage();
  return trial;
}

test("setup accepts the host pin and writes the restricted config before the first probe", async t => {
  const { root, provider, sha256 } = await stage(t);
  const profile = await prepareProfile(root, { provider, sha256 }, { spawn: assert.fail });
  assert.equal(profile.homePath, join(root, "home", "codex"));
  const config = await readFile(join(profile.homePath, "config.toml"), "utf8");
  assert.match(config, /cli_auth_credentials_store = "file"/);
  assert.match(config, /forced_login_method = "chatgpt"/);
  assert.match(config, /project_root_markers = \[\]/);
});

test("rejects paths, arguments, other roots, linked files, stale homes and substitutions", async t => {
  const { root, provider } = await stage(t);
  const { binaryPath } = provider;
  for (const path of [scratch, root + "\\..", root + "\\work", root + ".", "t3-live-abcdef", "\\\\host\\share"]) {
    await assert.rejects(host.startLiveServer(path, { provider }), /workspace/);
  }
  for (const path of [executable, binaryPath + " --help", binaryPath + ":data", binaryPath + ".cmd",
    join(root, "codex.exe"), binaryPath.replace("codex.exe", "..\\codex.exe")]) {
    await assert.rejects(host.startLiveServer(root, { provider: { ...provider, binaryPath: path } }), /provider/);
  }
  for (const extra of [{ args: [] }, { shell: true }, { model: "--help" }, { model: "trial -c" }, { model: "" }]) {
    await assert.rejects(host.startLiveServer(root, { provider: { ...provider, ...extra } }), /provider/);
  }
  const other = await fresh(t);
  const alias = join(other, "alias");
  await link(binaryPath, alias);
  await assert.rejects(host.startLiveServer(root, { provider }), /provider/);
  await unlink(alias);
  await writeFile(binaryPath, "changed", { flag: "a" });
  await assert.rejects(host.startLiveServer(root, { provider }), /provider/);
  assert.deepEqual(await readdir(root), ["tools"]);
  const fake = await stage(t, Buffer.from("script"));
  await assert.rejects(host.startLiveServer(fake.root, { provider: fake.provider }), /provider/);
  const stale = await stage(t);
  await mkdir(join(stale.root, "home"));
  await assert.rejects(host.startLiveServer(stale.root, { provider: stale.provider }), /provider/);
});

async function fakeT3(t, fail, cli) {
  const calls = [];
  const port = t.mock.method(net, "createServer", () => {
    const server = new EventEmitter();
    server.listen = (number, address) => {
      assert.equal(number, 0);
      assert.equal(address, "127.0.0.1");
      queueMicrotask(() => server.emit("listening"));
    };
    server.address = () => ({ port: 41001 });
    server.close = () => queueMicrotask(() => server.emit("close"));
    return server;
  });
  const hook = registerHooks({
    resolve(name, context, next) {
      if (name !== "./release.mjs") return next(name, context);
      const source = "export const executable = " + JSON.stringify(executable) +
        "; export function verifyExecutable() { globalThis.recordVerification(); }";
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) };
    },
  });
  let verified = 0;
  globalThis.recordVerification = () => { verified++; };
  t.after(() => { delete globalThis.recordVerification; });
  let live;
  try {
    live = await import("./host.mjs?inert");
  } finally {
    hook.deregister();
  }
  let issuing = 0;
  const spawn = t.mock.method(cp, "spawn", (file, args, options) => {
    if (cli && file !== executable) return cli(file, args, options);
    assert.equal(verified, 1);
    assert.equal(file, executable);
    assert.equal(options.windowsHide, true);
    assert.ok(!options.shell);
    calls.push({ args, ...options, issuing });
    const child = Object.assign(new EventEmitter(), { pid: 42, signalCode: null, exitCode: null });
    child.stdin = { end: () => child.emit("close", 0) };
    if (args[0] === "--no-browser") {
      if (fail === "spawn") throw new Error("test spawn failure");
      writeFileSync(join(options.env.T3CODE_HOME, "userdata/server-runtime.json"), JSON.stringify({
        pid: fail === "identity" ? 99 : 42, origin: "http://127.0.0.1:" + args[4], serverVersion: "0.1.16",
      }));
    } else {
      child.stdout = new EventEmitter();
      const id = String(calls.length);
      if (args[2] === "issue") issuing++;
      setImmediate(() => {
        if (args[2] === "issue") issuing--;
        child.stdout.emit("data", args[0] === "--version" ? "t3 v0.1.16" :
          JSON.stringify({ token: "synthetic-" + id, sessionId: id }));
        child.emit("close", fail === "browser" && args.includes("trial-browser") ? 1 : 0);
      });
    }
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { port.mock.restore(); spawn.mock.restore(); syncBuiltinESMExports(); });
  return { live, calls };
}

async function setupTrial(t, mode) {
  // Start Vite's compiler before the provider fixture takes over child processes.
  await transform("");
  const trial = await fixture(t);
  const { root, provider } = trial;
  const home = join(root, "home", "codex");
  const config = join(home, "config.toml");
  const auth = join(home, "auth.json");
  let signedIn = false;
  const probes = [];
  const { live, calls } = await fakeT3(t, undefined, (file, args, options) => {
    assert.equal(file, provider.binaryPath);
    assert.deepEqual(args, ["app-server"]);
    assert.equal(options.env.CODEX_HOME, home);
    assert.equal(options.env.CODEX_SQLITE_HOME, join(home, "state"));
    probes.push(readFileSync(config, "utf8"));
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
    const send = message => child.stdout.write(JSON.stringify(message) + "\n");
    child.kill = () => queueMicrotask(() => child.emit("close", null));
    child.stdin.on("data", chunk => {
      const { method, id } = JSON.parse(chunk);
      queueMicrotask(() => {
        if (method === "initialize") send({ id, result: { codexHome: home } });
        if (method === "account/read") send({ id, result: { account: signedIn ? { type: "chatgpt" } : null } });
        if (method === "account/login/start") {
          send({ id, result: {
            type: "chatgptDeviceCode", verificationUrl: "https://auth.openai.com/codex/device",
            userCode: "TEST-ONLY", loginId: "test",
          } });
          if (mode !== "missing") writeFileSync(auth, "{}", { flag: "wx" });
          if (mode === "cancel") return;
          signedIn = mode !== "unverified";
          send({ method: "account/login/completed", params: { loginId: "test", success: true } });
        }
      });
    });
    return child;
  });

  const httpServer = Object.assign(new EventEmitter(), {
    listen: () => queueMicrotask(() => httpServer.emit("listening")),
    address: () => ({ port: 41000 }),
    close: done => done(), closeAllConnections() {},
  });
  const create = t.mock.method(http, "createServer", () => httpServer);
  syncBuiltinESMExports();
  const hook = registerHooks({
    resolve(name, context, next) {
      if (name !== "./isolated/assets.mjs") return next(name, context);
      return { shortCircuit: true, url: "data:text/javascript,export function buildSetup(){ return new Map() }" };
    },
  });
  let setup;
  try {
    setup = await startLiveSetup(root, trial);
  } finally {
    hook.deregister();
    create.mock.restore();
    syncBuiltinESMExports();
  }
  t.after(() => setup.close());
  const host = "127.0.0.1:41000";
  const origin = "http://" + host;
  let headers;
  await setup.open({
    url: () => "about:blank", once() {}, routeWebSocket() {}, goto() {}, context: () => ({ route() {}, on() {} }),
    route: (pattern, handle) => handle({
      request: () => ({ url: () => origin, headers: () => ({}) }),
      continue: options => { headers = options.headers; },
    }),
  });
  async function request(method, url, body = {}) {
    const req = {
      method, url, socket: { remoteAddress: "127.0.0.1" },
      headers: { ...headers, host, origin, "content-type": "application/json", "x-wink-client": "a".repeat(32) },
      async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(body)); },
    };
    let status;
    await httpServer.listeners("request")[0](req, {
      setHeader() {}, writeHead(code) { status = code; }, end() {},
    });
    return status;
  }
  const start = (value = setup.profile, path = root) => live.startLiveServer(path, { provider: value });
  await assert.rejects(start(), /Unverified/);
  assert.equal(await request("GET", "/api/instances"), 200);
  assert.equal(probes.length, 0);
  assert.equal(await request("POST", "/api/instances/codex/install"), 200);
  const signIn = "/api/instances/codex/sign-in";
  assert.equal(await request("POST", signIn, { device: true }), 200);
  await new Promise(setImmediate);
  if (mode === "cancel") assert.equal(await request("DELETE", signIn), 200);
  await assert.rejects(start(), /Unverified/);
  assert.equal(await request("POST", "/api/setup/finish"), mode ? 409 : 200);
  await setup.close();
  assert.equal(await setup.finished, !mode);
  return { root, home, auth, config, probes, calls, start, provider: setup.profile };
}

test("parent install, verified setup and host use one pin, config and private home exactly once", async t => {
  const { root, home, config, probes, calls, start, provider } = await setupTrial(t);
  assert.ok(Object.isFrozen(provider));
  await assert.rejects(start({ ...provider }), /provider/);
  await assert.rejects(start(provider, await fresh(t)), /Unverified/);
  assert.equal(calls.length, 0);
  const server = await start();
  t.after(() => server.close());
  const env = calls.at(-1).env;
  assert.equal(env.TRIAL_CODEX, provider.binaryPath);
  assert.equal(env.CODEX_HOME, home);
  assert.equal(env.CODEX_SQLITE_HOME, join(home, "state"));
  assert.deepEqual(probes, Array(4).fill(await readFile(config, "utf8")));
  const settings = JSON.parse(await readFile(join(root, "home/t3/userdata/settings.json")));
  assert.deepEqual(settings.providerInstances.codex.config, {
    binaryPath: provider.binaryPath, homePath: home, setupMode: "existing",
  });
  assert.equal(settings.defaultRuntimeMode, "approval-required");
  await server.close();
  await assert.rejects(start(), /Unverified/);
});

for (const mode of ["cancel", "unverified", "missing"]) {
  test("no host after setup with " + mode + " login state", async t => {
    const { start, calls } = await setupTrial(t, mode);
    await assert.rejects(start(), /Unverified/);
    assert.deepEqual(calls, []);
  });
}

for (const [name, change] of [
  ["auth", ({ auth }) => writeFile(auth, "replaced")],
  ["config", ({ config }) => writeFile(config, "changed")],
  ["CLI", ({ provider }) => writeFile(provider.binaryPath, "changed")],
  ["stale work", ({ root }) => mkdir(join(root, "home/work"))],
  ["foreign data", ({ root }) => mkdir(join(root, "receipts"))],
]) {
  test("host rechecks the verified profile after a change to " + name, async t => {
    const trial = await setupTrial(t);
    await change(trial);
    await assert.rejects(trial.start(), /provider|profile/);
    await assert.rejects(trial.start(), /Unverified/);
    assert.deepEqual(trial.calls, []);
  });
}

test("verified T3 receives only existing Codex and scoped grants, then revokes once", async t => {
  const { root, provider } = await stage(t);
  const { live, calls } = await fakeT3(t);
  const server = await live.startLiveServer(root, { provider, browser: true });
  t.after(() => server.close());
  const home = join(root, "home");
  assert.equal(server.cwd, join(home, "work"));
  assert.deepEqual(await readdir(server.cwd), []);
  assert.deepEqual(await readdir(join(home, "bin")), []);
  const settings = JSON.parse(await readFile(join(home, "t3/userdata/settings.json")));
  assert.equal(settings.defaultRuntimeMode, "approval-required");
  assert.deepEqual(settings.defaultModelSelection, { instanceId: "codex", model: provider.model });
  assert.deepEqual(settings.providerInstances.claudeAgent, { driver: "claudeAgent", enabled: false });
  const instances = Object.values(settings.providerInstances).filter(p => p.enabled);
  assert.deepEqual(instances, [{ driver: "codex", enabled: true, config: {
    setupMode: "existing", binaryPath: provider.binaryPath, homePath: join(home, "codex"),
  } }]);
  assert.deepEqual(await readdir(join(home, "codex")), ["config.toml"]);
  assert.match(await readFile(join(home, "codex/config.toml"), "utf8"), /\[analytics\]\nenabled = false/);
  assert.match(server.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  const { args, env, cwd } = calls.at(-1);
  assert.deepEqual(args, ["--no-browser", "--host", "127.0.0.1", "--port", env.TRIAL_PORT,
    "--auto-bootstrap-project-from-cwd"]);
  assert.equal(cwd, server.cwd);
  assert.equal(env.HOME, home);
  assert.equal(env.CODEX_HOME, join(home, "codex"));
  assert.equal(env.TRIAL_CODEX, provider.binaryPath);
  assert.equal(env.T3CODE_TELEMETRY_ENABLED, "false");
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.TRIAL_NODE, undefined);
  assert.match(env.NODE_OPTIONS, /live-host-guard\.mjs/);
  assert.equal(calls[0].env.TRIAL_SERVER, undefined);
  assert.doesNotMatch(calls[0].env.NODE_OPTIONS, /allow-child-process/);
  const read = ["auth", "session", "issue", "--scope", "orchestration:read", "--json"];
  assert.deepEqual(calls.slice(1, 4).map(c => c.args), [read, ...["mcp-client", "trial-browser"]
    .map(subject => [...read, "--subject", subject, "--scope", "orchestration:operate"])]);
  assert.equal(server.readToken, "synthetic-2");
  assert.equal(server.token, "synthetic-3");
  await Promise.all([server.close(), server.close()]);
  assert.equal(await server.closed, 0);
  assert.throws(() => server.access.rpc(), /unavailable/);
  assert.deepEqual(calls.slice(5).map(c => c.args), ["4", "3", "2"].map(id => ["auth", "session", "revoke", id]));
  await assert.rejects(live.startLiveServer(root, { provider }), /provider/);
});

test("after the first session initializes the profile, chat starts alongside its two clients", async t => {
  const { root, provider } = await stage(t);
  const { live, calls } = await fakeT3(t);
  const server = await live.startLiveServer(root, { provider, browser: true });
  await server.close();
  assert.equal(calls[2].issuing, 0);
  assert.equal(calls.find(call => call.args[0] === "--no-browser").issuing, 2);
});

for (const reason of ["browser", "identity", "spawn"]) {
  test("revokes issued grants on " + reason + " failure", async t => {
    const { root, provider } = await stage(t);
    const { live, calls } = await fakeT3(t, reason);
    await assert.rejects(live.startLiveServer(root, { provider, browser: true }), /failed|identity|failure/);
    assert.deepEqual(calls.filter(c => c.args[2] === "revoke").map(c => c.args[3]).sort(),
      reason === "browser" ? ["2", "3"] : ["2", "3", "4"]);
  });
}

// The engine answers 200 for a pass that it no longer accepts.
function passes(t, ended = new Set()) {
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/api\/auth\/session$/);
    return Response.json({ authenticated: !ended.has(headers.authorization.replace("Bearer synthetic-", "")) });
  });
  return ended;
}

test("only a pass the engine no longer accepts is replaced, and close revokes the new one", async t => {
  const { root, provider } = await stage(t);
  const { live, calls } = await fakeT3(t);
  const server = await live.startLiveServer(root, { provider });
  const ended = passes(t);
  const before = calls.length;
  assert.deepEqual(await server.renew(), { token: "synthetic-3", readToken: "synthetic-2" });
  assert.equal(calls.length, before);
  ended.add("3");
  const [first, second] = await Promise.all([server.renew(), server.renew()]);
  assert.deepEqual(first, { token: "synthetic-5", readToken: "synthetic-2" });
  assert.deepEqual(second, first);
  assert.equal(calls.length, before + 1);
  ended.add("5");
  const last = assert.rejects(server.renew(), /closed/);
  await server.close();
  await last;
  const issued = calls.filter(c => c.args[2] === "issue").length;
  const revoked = calls.filter(c => c.args[2] === "revoke").map(c => c.args[3]);
  assert.deepEqual(revoked, [issued === 3 ? "5" : "6", "2"]);
  await assert.rejects(server.renew(), /closed/);
});

test("Stop uses a separate session that is revoked even when the command fails", async t => {
  const { root, provider } = await stage(t);
  const { live, calls } = await fakeT3(t);
  const server = await live.startLiveServer(root, { provider });
  passes(t);
  t.mock.method(globalThis, "WebSocket", function (url, options) {
    assert.equal(url, server.origin.replace("http:", "ws:") + "/ws?orchestrationProtocol=2");
    assert.equal(options.headers.authorization, "Bearer synthetic-5");
  });
  await assert.rejects(server.control(() => { throw new Error("test command failed"); }), /command failed/);
  assert.deepEqual(calls.at(-1).args.slice(-4), ["--subject", "trial-stop", "--scope", "orchestration:operate"]);
  await server.close();
  assert.deepEqual(calls.slice(5).map(c => c.args), ["5", "3", "2"].map(id => ["auth", "session", "revoke", id]));
  await assert.rejects(server.control(() => {}), /closed/);
});

test("the live preload permits only pinned stdio launches and strips the child environment", async t => {
  const { root, provider } = await stage(t);
  const { live, calls } = await fakeT3(t);
  const server = await live.startLiveServer(root, { provider });
  const { env, cwd } = calls.at(-1);
  assert.equal(server.access, undefined);
  await server.close();
  const inert = join(env.HOME, "inert.cjs");
  await writeFile(inert, `
    require("node:child_process").ChildProcess.prototype.spawn = function (options) {
      this.seen = options;
      return 0;
    };
  `);
  const probe = cp.spawnSync(process.execPath, ["--input-type=module", "-e", "await (" + probeGuard + ")(" + JSON.stringify(env.HOME) + ")"], {
    cwd, windowsHide: true, timeout: 5000, encoding: "utf8",
    env: { ...env, NODE_OPTIONS: '--require="' + inert.replaceAll("\\", "/") + '" ' +
      env.NODE_OPTIONS.replace(" --allow-net --allow-child-process", "") },
  });
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, "");
});

async function probeGuard(home) {
  const { default: assert } = await import("node:assert/strict");
  const { default: cp } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { default: net } = await import("node:net");
  const { default: dns } = await import("node:dns");
  const { default: path } = await import("node:path");
  const binary = process.env.TRIAL_CODEX;
  const denied = { code: "EACCES" };
  assert.equal(process.permission.has("child"), false);
  assert.equal(process.permission.has("fs.write", binary), false);
  assert.throws(() => fs.readdirSync(path.dirname(home)), { code: "ERR_ACCESS_DENIED" });
  assert.throws(() => new net.Socket().connect(0, "127.0.0.1"), denied);
  assert.throws(() => net.createServer().listen(0, "127.0.0.1"), denied);
  assert.throws(() => dns.lookup("localhost", () => {}), denied);
  assert.throws(() => cp.spawnSync(binary, ["--version"]), denied);
  await assert.rejects(fetch("http://127.0.0.1:0/"), denied);
  const app = ["app-server", "-c", "thread_unload_delay_secs=0"];
  assert.throws(() => cp.spawn("other.exe", app), denied);
  assert.throws(() => cp.spawn(binary, [...app, "--help"]), denied);
  assert.throws(() => cp.spawn(binary, ["login"]), denied);
  assert.throws(() => cp.spawn(binary, ["--version", "--help"]), denied);
  for (const args of [app, ["--version"]]) {
    const child = cp.spawn(binary, args, { env: { UNRELATED: "synthetic" }, detached: true });
    const { seen } = child;
    assert.equal(seen.file, binary);
    assert.deepEqual(seen.args, [binary, ...args]);
    assert.equal(seen.cwd, process.cwd());
    assert.equal(seen.detached, false);
    assert.equal(seen.windowsHide, true);
    assert.equal(seen.windowsVerbatimArguments, false);
    assert.ok(seen.envPairs.includes("CODEX_HOME=" + path.join(home, "codex")));
    assert.ok(seen.envPairs.includes("CODEX_SQLITE_HOME=" + path.join(home, "codex", "state")));
    assert.ok(seen.envPairs.includes("DO_NOT_TRACK=1"));
    assert.ok(!seen.envPairs.some(pair => /^(UNRELATED|NODE_OPTIONS|TRIAL_|T3CODE_)/.test(pair)));
    child.emit("close", 0);
  }
  const pending = cp.spawn(binary, app);
  fs.writeFileSync(path.join(process.env.CODEX_HOME, "config.toml"), "changed");
  assert.throws(() => cp.spawn(binary, app), /provider/);
  let stopped = false;
  pending.kill = () => { stopped = true; };
  process.once("exit", () => assert.equal(stopped, true));
}

test("scripted startup still installs both fixtures and ignores any provider option", async t => {
  const root = await fresh(t);
  const { live, calls } = await fakeT3(t);
  const server = await live.startServer(root, { provider: { binaryPath: "ignored" } });
  await server.close();
  const settings = JSON.parse(await readFile(join(root, "t3/userdata/settings.json")));
  assert.equal(settings.providerInstances.acp.enabled, true);
  assert.deepEqual(settings.providerInstances.codex.config, {
    binaryPath: join(root, "bin/codex.exe"), homePath: join(root, "codex"),
  });
  assert.match(calls[0].env.NODE_OPTIONS, /\/guard\.cjs/);
  assert.equal(calls[0].env.TRIAL_CODEX, undefined);
  assert.deepEqual(await readFile(join(root, "guard.cjs")), await readFile(join(import.meta.dirname, "guard.cjs")));
});
