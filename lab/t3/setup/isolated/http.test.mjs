import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";

import { serveSetup } from "./http.mjs";
import { createSetup } from "./setup.mjs";

const signIn = "/api/instances/codex/sign-in";
const client = "a".repeat(32);
const port = 41000;
const host = "127.0.0.1:" + port;
const origin = "http://" + host;

async function open(ops, openLink) {
  const server = new EventEmitter();
  let closes = 0;
  server.listen = (requested, address) => {
    assert.equal(address, "127.0.0.1");
    assert.equal(requested, 0);
    queueMicrotask(() => server.emit("listening"));
  };
  server.address = () => ({ port });
  server.close = callback => { closes++; callback(); };
  server.closeAllConnections = () => {};
  const assets = new Map([["/", { mime: "text/html", content: "isolated" }]]);
  const setup = await serveSetup(createSetup(ops), assets, () => server, openLink);
  const page = new EventEmitter();
  page.url = () => "about:blank";
  page.goto = async target => assert.equal(target, origin);
  page.routeWebSocket = async (pattern, deny) => deny({ close() {} });
  let route;
  page.route = async (pattern, handle) => { route = handle; };
  let tabs;
  page.context = () => ({ route: async (pattern, handle) => { tabs = handle; } });
  await setup.open(page);
  await assert.rejects(setup.open(page));
  const intercept = url => route({
    request: () => ({ url: () => url, headers: () => ({}) }),
    abort: () => null, continue: options => options.headers["x-trial"],
  });
  const token = intercept(origin);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal(intercept("https://outside.invalid/"), null);
  const handler = server.listeners("request")[0];
  async function send(method, url, body, headers, remoteAddress = "127.0.0.1") {
    const req = {
      method, url, socket: { remoteAddress },
      headers: {
        host, origin, "x-trial": token, "x-wink-client": client,
        "content-type": "application/json", ...headers,
      },
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(body); },
    };
    const reply = { headers: {} };
    await handler(req, {
      setHeader(name, value) { reply.headers[name] = value; },
      writeHead(status, fields) { reply.status = status; Object.assign(reply.headers, fields); },
      end(value) { reply.value = value; },
    });
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.ok(!reply.value.includes(token));
    return reply;
  }
  async function popup(url, navigation = true) {
    const tab = { closed: false, async close() { tab.closed = true; } };
    let aborted = false;
    await tabs({ request: () => ({ url: () => url, isNavigationRequest: () => navigation, frame: () => ({ page: () => tab }) }),
      async abort() { aborted = true; } });
    return { aborted, closed: tab.closed };
  }
  return { ...setup, send, page, popup, closes: () => closes };
}

test("a new tab hands only the exact sign-in link to the opener and loads nothing", async () => {
  const opened = [];
  const trial = await open({ read: assert.fail, login: assert.fail }, url => opened.push(url));
  const link = "https://auth.openai.com/codex/device";
  for (const [url, navigation] of [[link, true], [link + "?next=1", true], ["https://auth.openai.com/", true],
    ["https://outside.invalid/", true], [origin + "/", true], [link, false]]) {
    assert.deepEqual(await trial.popup(url, navigation), { aborted: true, closed: true });
  }
  assert.deepEqual(opened, [link]);
});

test("the isolated session guards assets and the exact setup requests without a listening socket", async () => {
  const trial = await open({ read: assert.fail, login: assert.fail });
  for (const headers of [
    { host: "localhost:" + port }, { origin: "null" }, { "x-trial": undefined },
    { "x-trial": "wrong" }, { "sec-fetch-site": "cross-site" },
  ]) assert.equal((await trial.send("GET", "/", null, headers)).status, 403);
  assert.equal((await trial.send("GET", "/", null, {}, "192.0.2.1")).status, 403);
  assert.equal((await trial.send("POST", signIn, "{}", { origin: undefined })).status, 403);
  assert.equal((await trial.send("DELETE", signIn, "", { "content-length": "1" })).status, 400);
  assert.equal((await trial.send("POST", signIn, "{}", { "content-type": "text/plain" })).status, 415);
  assert.equal((await trial.send("POST", signIn, "{")).status, 400);
  assert.equal((await trial.send("POST", signIn, "x".repeat(129))).status, 413);
  for (const path of ["/?state=ready", "/fixture.ts", "/api/instances/../codex", "/api/bots?messages=0"]) {
    assert.equal((await trial.send("GET", path)).status, 404);
  }
  const page = await trial.send("GET", "/", null, { origin: undefined });
  assert.equal(page.value, "isolated");
  assert.match(page.headers["content-security-policy"], /connect-src 'self'/);
  trial.page.emit("close");
  await Promise.all([trial.close(), trial.close()]);
  assert.equal(trial.closes(), 1);
  assert.equal(await trial.finished, false);
});

test("Wink's raw onboarding check, install, device session, polling and handoff use one server", async () => {
  let status = null;
  const completed = Promise.withResolvers();
  const trial = await open({
    read: async () => status,
    stage: async () => { status = false; },
    login(signal, show) {
      show({ url: "https://auth.openai.com/codex/device", code: "TEST-ONLY" });
      return completed.promise;
    },
  });
  const call = async (...args) => {
    const response = await trial.send(...args);
    assert.equal(response.status, 200);
    return JSON.parse(response.value);
  };
  const initial = await call("GET", "/api/instances", null, { "x-wink-client": undefined, origin: undefined });
  assert.equal(initial.instances[0].snapshot.state, "unavailable");
  assert.equal(initial.instances[0].install.command, undefined);
  await call("POST", "/api/instances/codex/install", "{}");
  const { instances } = await call("GET", "/api/instances?refresh=1");
  assert.equal(instances[0].snapshot.authenticated, false);
  assert.deepEqual(instances[0].install.login.args, instances[0].install.login.deviceArgs);
  await call("POST", signIn, '{"device":false}');
  assert.equal((await call("GET", "/api/accounts/codex/sign-in")).code, "TEST-ONLY");
  status = true;
  completed.resolve(true);
  await new Promise(setImmediate);
  assert.equal((await call("GET", "/api/instances")).instances[0].snapshot.authenticated, true);
  await call("POST", "/api/setup/finish", "{}");
  assert.equal(await trial.finished, true);
  assert.equal((await trial.send("GET", "/api/instances")).status, 410);
  await trial.close();
});

test("the live entry keeps Wink's sign-in controls and removes manual install and tracking", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const { default: ts } = await import("typescript");
  const { setupSource } = await import("./assets.mjs");
  const src = resolve(import.meta.dirname, "../../../../src").replaceAll("\\", "/");
  const entry = readFileSync(resolve(import.meta.dirname, "entry.tsx"), "utf8");
  assert.match(entry, /<Onboarding /);
  assert.doesNotMatch(entry, /fixture|window\.fetch|clipboard/);
  const row = setupSource(src + "/components/EngineConnect.tsx");
  const output = ts.transpileModule(row, {
    compilerOptions: { jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
    fileName: "EngineConnect.tsx", reportDiagnostics: true,
  });
  assert.deepEqual(output.diagnostics, []);
  assert.match(output.outputText, /await window\.ogb\.openEngineInstall\(id\)/);
  assert.match(output.outputText, /EngineSignIn/);
  assert.doesNotMatch(output.outputText, /openEngineInstallOrCopy/);
  assert.equal(setupSource(src + "/components/SignInStep.tsx"), undefined);
  assert.doesNotMatch(setupSource(src + "/lib/usage-stats.ts"), /fetch|sendBeacon/);
});
