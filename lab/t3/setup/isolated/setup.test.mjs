import assert from "node:assert/strict";
import { test } from "node:test";
import { createSetup } from "./setup.mjs";

const owner = "a".repeat(32);
const instances = "/api/instances";
const signIn = "/api/instances/codex/sign-in";
const capture = "/api/accounts/codex/sign-in";
const device = { url: "https://auth.openai.com/codex/device", code: "TEST-ONLY" };

test("a successful login notification without a confirmed account fails closed", async () => {
  const result = Promise.withResolvers();
  let reads = 0;
  const setup = createSetup({
    async read() { reads++; return false; },
    login(signal, show) { show(device); return result.promise; },
  });
  const row = async () => (await setup.request({ method: "GET", path: instances, owner })).body.instances[0];
  assert.equal((await row()).snapshot.authenticated, false);
  const start = await setup.request({ method: "POST", path: signIn, body: { device: false }, owner });
  assert.equal(start.status, 200);
  assert.deepEqual((await setup.request({ method: "GET", path: capture, owner })).body, device);
  const before = reads;
  result.resolve(true);
  await new Promise(setImmediate);
  const failed = await row();
  assert.ok(reads > before);
  assert.equal(failed.loginState, "failed");
  assert.equal(failed.snapshot.authenticated, false);
  assert.deepEqual((await setup.request({ method: "GET", path: capture, owner })).body, {});
  await setup.close();
});

const install = "/api/instances/codex/install";
const finish = "/api/setup/finish";
const other = "b".repeat(32);

function client(operations) {
  const setup = createSetup(operations);
  const call = (method, path, body, client = owner) => setup.request({ method, path, body, owner: client });
  return {
    ...setup, call,
    start: () => call("POST", signIn, { device: true }),
    row: async () => (await call("GET", instances)).body.instances[0],
  };
}

test("missing CLI requires an explicit install followed by a real probe", async () => {
  let installed = false;
  let attempts = 0;
  const trial = client({
    async read() { return installed ? false : null; },
    async stage() { installed = ++attempts === 2; },
    login: assert.fail,
  });
  assert.equal((await trial.row()).snapshot.state, "unavailable");
  assert.equal((await trial.start()).status, 409);
  assert.equal(attempts, 0);
  assert.equal((await trial.call("POST", install, {})).status, 503);
  assert.equal((await trial.row()).snapshot.state, "unavailable");
  assert.equal((await trial.call("POST", install, {})).status, 200);
  assert.equal((await trial.row()).snapshot.authenticated, false);
  assert.equal((await trial.call("POST", install, {})).status, 409);
  assert.equal(attempts, 2);
  await trial.close();
});

test("missing staging capability, inherited sign-in and unknown status cannot unlock setup", async () => {
  for (const initial of [null, true, undefined]) {
    const trial = client({ read: async () => initial, login: assert.fail });
    const probe = await trial.call("GET", instances);
    if (initial === null) assert.equal(probe.body.instances[0].snapshot.state, "unavailable");
    else assert.equal(probe.status, 503);
    assert.equal((await trial.call("POST", install, {})).status, 409);
    assert.equal((await trial.start()).status, 409);
    assert.equal((await trial.call("POST", finish, {})).status, 409);
    await trial.close();
    assert.equal(await trial.finished, false);
  }
});

test("a pending code is private and late success cannot undo cancellation", async () => {
  const result = Promise.withResolvers();
  let starts = 0;
  let reads = 0;
  let signal;
  const trial = client({
    async read() { reads++; return false; },
    login(abort, show) { starts++; signal = abort; show(device); return result.promise; },
  });
  await trial.row();
  await trial.start();
  assert.deepEqual((await trial.start()).body, device);
  assert.equal(starts, 1);
  assert.doesNotMatch(JSON.stringify(await trial.row()), /TEST-ONLY|auth\.openai/);
  assert.deepEqual((await trial.call("GET", capture, undefined, other)).body, {});
  assert.equal((await trial.call("POST", signIn, { device: true }, other)).status, 409);
  assert.equal((await trial.call("DELETE", signIn, undefined, other)).status, 403);
  assert.equal(signal.aborted, false);
  const cancel = trial.call("DELETE", signIn);
  assert.equal(signal.aborted, true);
  assert.deepEqual((await trial.call("GET", capture)).body, {});
  result.resolve(true);
  assert.equal((await cancel).status, 200);
  assert.equal(reads, 1);
  assert.equal((await trial.row()).loginState, "cancelled");
  await trial.close();
});

test("closing during account verification retires the capture and the result", async () => {
  const verification = Promise.withResolvers();
  let reading;
  const trial = client({
    async read(signal) {
      if (!reading) { reading = signal; return false; }
      reading = signal;
      return verification.promise;
    },
    async login(signal, show) { show(device); return true; },
  });
  await trial.row();
  await trial.start();
  assert.deepEqual((await trial.call("GET", capture)).body, {});
  const closed = trial.close();
  assert.equal(reading.aborted, true);
  verification.resolve(true);
  await closed;
  assert.equal(await trial.finished, false);
  assert.equal((await trial.start()).status, 410);
});

test("verification gates completion and a lost account blocks handoff", async () => {
  for (const retained of [false, true]) {
    const results = [false, true, retained];
    const trial = client({ read: async () => results.shift(), login: async () => true });
    await trial.row();
    await trial.start();
    await new Promise(setImmediate);
    assert.equal((await trial.row()).loginState, "complete");
    assert.equal((await trial.row()).snapshot.authenticated, true);
    assert.equal((await trial.call("POST", finish, {}, other)).status, 403);
    assert.equal((await trial.call("POST", finish, {})).status, retained ? 200 : 409);
    if (!retained) assert.equal((await trial.row()).snapshot.authenticated, false);
    await trial.close();
    assert.equal(await trial.finished, retained);
    assert.equal(results.length, 0);
  }
});

test("device-code only, no paste, account selection, path, arbitrary arguments or fallback", async () => {
  let starts = 0;
  const trial = client({
    read: async () => false,
    login: async () => { starts++; throw new Error("sensitive failure"); },
  });
  await trial.row();
  for (const [method, path, body, id] of [
    ["POST", signIn, { device: true, args: ["login"] }],
    ["POST", signIn, { device: "true" }], ["POST", signIn, { device: true }, ""],
    ["POST", signIn, { device: true }, "untrusted"], ["POST", install, { path: "codex" }],
    ["POST", capture + "/code", { generation: 1, code: "sensitive" }],
    ["POST", "/api/instances/other/sign-in", { device: true }], ["POST", signIn + "?x", {}],
    ["GET", instances + "?refresh=2"], ["GET", signIn], ["PUT", capture],
  ]) {
    assert.ok((await trial.call(method, path, body, id)).status >= 400);
  }
  assert.equal(starts, 0);
  await trial.start();
  await new Promise(setImmediate);
  const row = await trial.row();
  assert.equal(row.loginState, "failed");
  assert.doesNotMatch(JSON.stringify(row), /sensitive/);
  assert.equal(starts, 1);
  await trial.close();
});

test("a failed stage can be retried only by another explicit install", async () => {
  let attempts = 0;
  const trial = client({
    async read() { return attempts === 2 ? false : null; },
    async stage() { if (++attempts === 1) throw new Error("stage failed"); },
    login: assert.fail,
  });
  await trial.row();
  assert.equal((await trial.call("POST", install, {})).status, 503);
  assert.equal(attempts, 1);
  assert.equal((await trial.call("POST", install, {})).status, 200);
  assert.equal((await trial.row()).snapshot.authenticated, false);
  await trial.close();
});

test("a refused login cannot use a later positive status", async () => {
  let reads = 0;
  const trial = client({ read: async () => ++reads > 1, login: async () => false });
  await trial.row();
  await trial.start();
  await new Promise(setImmediate);
  assert.equal((await trial.row()).loginState, "failed");
  assert.equal(reads, 1);
  await trial.close();
});
