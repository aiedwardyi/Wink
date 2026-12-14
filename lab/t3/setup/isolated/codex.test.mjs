import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { createCodex } from "./codex.mjs";
import { createSetup } from "./setup.mjs";

const homePath = "private/codex";
const challenge = {
  type: "chatgptDeviceCode", verificationUrl: "https://auth.openai.com/codex/device",
  userCode: "TEST-ONLY1", loginId: "attempt-1",
};
const completed = (loginId, success = true) => ({
  method: "account/login/completed", params: { loginId, success },
});

function processDouble(onRequest) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => child.emit("close", null));
  };
  const send = value => {
    const line = JSON.stringify(value) + "\n";
    child.stdout.write(line.slice(0, 6));
    child.stdout.write(line.slice(6));
  };
  const requests = [];
  child.stdin.on("data", chunk => {
    const request = JSON.parse(chunk);
    requests.push(request);
    queueMicrotask(() => onRequest(request, send, child));
  });
  return { child, requests, send };
}

function cli({ home = homePath, account = null, start, before } = {}) {
  const proc = processDouble(({ id, method }, send, child) => {
    if (method === "initialize") send({ id, result: { codexHome: home } });
    if (method === "account/read") send({ id, result: { account, requiresOpenaiAuth: true } });
    if (method === "account/login/start") {
      if (before) send(before);
      if (start) start(id, send, child);
      else send({ id, result: challenge });
    }
  });
  return { ...proc, provider: createCodex({ launch: () => proc.child, homePath }) };
}

test("device login uses the private app-server and verifies with a new account read", async () => {
  const sessions = [cli(), cli(), cli({ account: { type: "chatgpt", planType: "test", extra: "private" } })];
  let cursor = 0;
  const setup = createSetup(createCodex({ homePath, launch: () => sessions[cursor++].child }));
  const request = (path, method = "GET", body) => setup.request({ path, method, body, owner: "a".repeat(32) });
  const row = async () => (await request("/api/instances")).body.instances[0];
  assert.equal((await row()).snapshot.authenticated, false);
  await request("/api/instances/codex/sign-in", "POST", { device: false });
  await new Promise(setImmediate);
  const waiting = sessions[1];
  assert.deepEqual(waiting.requests.map(r => r.method), ["initialize", "initialized", "account/read", "account/login/start"]);
  assert.deepEqual(waiting.requests.at(-1).params, { type: "chatgptDeviceCode" });
  waiting.send(completed("different"));
  assert.equal((await row()).loginState, "pending");
  assert.deepEqual((await request("/api/accounts/codex/sign-in")).body, {
    url: challenge.verificationUrl, code: challenge.userCode,
  });
  waiting.send(completed(challenge.loginId));
  await new Promise(setImmediate);
  const verified = await row();
  assert.equal(verified.snapshot.authenticated, true);
  assert.doesNotMatch(JSON.stringify(verified), /private|attempt-1|TEST-ONLY|chatgpt/);
  assert.equal(cursor, 3);
  for (const { requests, child } of sessions) {
    assert.equal(child.killed, true);
    assert.deepEqual(requests[2].params, { refreshToken: false });
  }
  await setup.close();
});

test("completion racing the device reply must name that attempt", async () => {
  const { provider } = cli({ before: completed(challenge.loginId) });
  const seen = [];
  assert.equal(await provider.login(new AbortController().signal, value => seen.push(value)), true);
  assert.deepEqual(seen, []);
  const refused = cli({ before: completed(challenge.loginId, false) });
  await assert.rejects(refused.provider.login(new AbortController().signal, assert.fail), /did not confirm/);
});

test("cancellation names only the current login, terminates its child and ignores a late reply", async () => {
  const { provider, child, requests, send } = cli();
  const abort = new AbortController();
  const visible = Promise.withResolvers();
  const login = provider.login(abort.signal, visible.resolve);
  await visible.promise;
  abort.abort();
  send(completed(challenge.loginId));
  await assert.rejects(login, /did not confirm/);
  assert.equal(child.killed, true);
  assert.equal(requests.at(-1).method, "account/login/cancel");
  assert.deepEqual(requests.at(-1).params, { loginId: challenge.loginId });
});

test("invalid provider messages never expose links, identifiers, keys or diagnostics", async () => {
  for (const start of [
    (id, send) => send({ id, error: { message: "sensitive refusal" } }),
    (id, send) => send({ id: id + 1, result: challenge }),
    (id, send, child) => child.stdout.write("sensitive\n"),
    (id, send, child) => child.stdout.write("x".repeat(65537)),
    (id, send, child) => child.emit("close", 0),
    (id, send, child) => child.emit("error", new Error("sensitive failure")),
    ...[
      { type: "chatgpt" }, { loginId: "" }, { userCode: "secret" }, { userCode: "ABCD-0123\nsensitive" },
      { verificationUrl: challenge.verificationUrl + "?token=sensitive" },
      { verificationUrl: "https://auth.openai.com.invalid/codex/device" },
      { verificationUrl: "http://auth.openai.com/codex/device" },
    ].map(change => (id, send) => send({ id, result: { ...challenge, ...change } })),
  ]) {
    const { provider } = cli({ start });
    const shown = [];
    await assert.rejects(provider.login(new AbortController().signal, value => shown.push(value)), {
      message: "Codex did not confirm setup",
    });
    assert.deepEqual(shown, []);
  }
});

test("an unexpected home, an existing account and API-key auth never start login", async () => {
  for (const options of [{ home: "other" }, { account: { type: "chatgpt" } }, { account: { type: "apiKey" } }]) {
    const { provider, requests } = cli(options);
    await assert.rejects(provider.login(new AbortController().signal, assert.fail));
    assert.ok(!requests.some(r => r.method === "account/login/start"));
  }
  const { provider } = cli({ account: { type: "apiKey" } });
  await assert.rejects(provider.read(new AbortController().signal));
});
