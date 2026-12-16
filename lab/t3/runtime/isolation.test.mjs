import { mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, readdir } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import test from "node:test";

import { openT3 } from "../runtime.mjs";

const scratch = resolve(".omb-scratch");
mkdirSync(scratch, { recursive: true });
const fresh = () => mkdtemp(join(scratch, "isolated trial-"));

function probe(root, args) {
  const child = spawnSync(process.execPath, args, {
    cwd: root, windowsHide: true, timeout: 5000, encoding: "utf8",
    env: { HOME: root, USERPROFILE: root, TMP: root, TEMP: root, APPDATA: root, LOCALAPPDATA: root,
      PATH: root, SystemRoot: process.env.SystemRoot },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
}

test("the import has no startup or filesystem side effects", async () => {
  const root = await fresh();
  const entry = new URL("../runtime.mjs", import.meta.url).href;
  // The runtime and the one pure helper it shares with the app. Any other read fails here.
  probe(root, ["--permission", "--allow-fs-read=" + resolve(import.meta.dirname, ".."),
    "--allow-fs-read=" + resolve(import.meta.dirname, "../../../shared/chat-text.ts"),
    "--input-type=module", "-e", "await import(" + JSON.stringify(entry) + ")"]);
  assert.deepEqual(await readdir(root), []);
});

test("the preload rejects outbound sockets, DNS, alternate binds, child commands and parent reads", async () => {
  const root = await fresh();
  const guard = join(root, "guard.cjs");
  await copyFile(join(import.meta.dirname, "guard.cjs"), guard);
  probe(root, ["--permission", "--allow-fs-read=" + root, "--allow-fs-write=" + root, "--require", guard,
    "--input-type=module", "-e", `
      import assert from "node:assert/strict";
      import { lookup, Resolver, promises } from "node:dns";
      import { Socket as Datagram } from "node:dgram";
      import { Socket, createServer } from "node:net";
      import { spawnSync } from "node:child_process";
      import { readdirSync } from "node:fs";
      import { networkInterfaces, hostname, userInfo } from "node:os";
      const blocked = { code: "EACCES" };
      assert.throws(() => new Socket().connect(0, "127.0.0.1"), blocked);
      assert.throws(() => lookup("localhost", () => {}), blocked);
      assert.throws(() => new Resolver(), blocked);
      assert.throws(() => new promises.Resolver(), blocked);
      assert.throws(() => new Datagram("udp4"), blocked);
      assert.throws(() => createServer().listen(0, "127.0.0.1"), blocked);
      assert.throws(() => spawnSync("trial-negative-control"), blocked);
      assert.throws(() => readdirSync(".."), { code: "ERR_ACCESS_DENIED" });
      await assert.rejects(fetch("http://127.0.0.1:0/"), blocked);
      assert.ok(Object.keys(networkInterfaces()).length === 0, "exposed network interfaces");
      assert.ok(hostname() === "trial", "exposed hostname");
      assert.ok(userInfo().username === "trial" && userInfo().homedir === process.env.HOME, "exposed identity");
    `]);
});

test("losing the runtime event socket closes the isolated server even before the bridge is closed", { timeout: 30000 }, async t => {
  const root = await fresh();
  const initial = globalThis.WebSocket;
  let observer;
  globalThis.WebSocket = class extends initial {
    constructor(url, options) {
      super(url, options);
      if (new URL(url).searchParams.has("wsTicket")) observer = this;
    }
  };
  const streaming = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  let server;
  try {
    server = await openT3({ root, onEvent(event) {
      if (event.type === "delta") streaming.resolve();
      if (event.type === "error") disconnected.resolve(event.text);
    } });
  } finally {
    globalThis.WebSocket = initial;
  }
  t.after(() => server.close());
  await server.send({ threadId: "t", messageId: "held", mode: "queue", text: "hold", engine: "codex", model: "gpt-5.4" });
  await streaming.promise;
  observer.close();
  assert.match(await disconnected.promise, /disconnected/);
  const file = join(root, "t3/userdata/server-runtime.json");
  const until = Date.now() + 10000;
  while (Date.now() < until && await readFile(file).then(() => true, e => {
    if (e.code !== "ENOENT") throw e;
    return false;
  })) await new Promise(resolve => setTimeout(resolve, 50));
  await assert.rejects(readFile(file), { code: "ENOENT" });
  await server.close();
  const trace = (await readFile(join(root, "fixture.ndjson"), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(trace.at(-1).method, "exit");
});

test("isolated homes, revoked sessions, closed listener and no surviving fixture", { timeout: 60000 }, async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const root = await fresh();
  const partial = Promise.withResolvers();
  const server = await openT3({ root, onEvent(e) {
    if (e.type === "delta") partial.resolve();
    if (e.type === "error") partial.reject(new Error(e.text));
  } });
  t.after(() => server.close());
  const file = name => join(root, "t3/userdata", name);
  const info = JSON.parse(await readFile(file("server-runtime.json"), "utf8"));
  assert.equal(info.serverVersion, "0.1.16");
  assert.equal(info.origin, "http://127.0.0.1:" + info.port);
  assert.ok(info.port > 0);
  const { providerInstances } = JSON.parse(await readFile(file("settings.json"), "utf8"));
  assert.deepEqual(Object.keys(providerInstances).filter(k => providerInstances[k].enabled).sort(), ["acp", "codex"]);
  assert.deepEqual(providerInstances.claudeAgent, { driver: "claudeAgent", enabled: false });
  assert.equal(providerInstances.codex.config.homePath, join(root, "codex"));
  assert.equal(providerInstances.acp.config.commandPath, join(root, "bin/acp.exe"));
  assert.ok((await readdir(file("secrets"))).includes("server-signing-key.bin"));
  const request = { threadId: "t", messageId: "m", mode: "queue", text: "hold", engine: "codex", model: "gpt-5.4" };
  const [one, two] = await Promise.all([server.send(request), server.send(request)]);
  assert.deepEqual(one, two);
  await partial.promise;
  await Promise.all([server.close(), server.close()]);
  await assert.rejects(readFile(file("server-runtime.json")), { code: "ENOENT" });
  const port = createServer().listen(info.port, "127.0.0.1");
  await once(port, "listening");
  port.close();
  await once(port, "close");
  const audit = await readFile(join(root, "isolation.log"), "utf8");
  assert.ok(audit.includes("guard " + info.pid));
  assert.deepEqual(audit.match(/^listen .*$/gm), ["listen 127.0.0.1 " + info.port]);
  const records = (await readFile(join(root, "fixture.ndjson"), "utf8")).trim().split("\n").map(row => JSON.parse(row));
  assert.equal(records.filter(row => row.method === "turn/start").length, 1);
  for (const pid of new Set(records.map(row => row.pid))) {
    assert.equal(records.findLast(row => row.pid === pid).method, "exit");
  }
  const db = new DatabaseSync(file("statev2.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM auth_sessions WHERE revoked_at IS NULL").get().n, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM orchestration_v2_projection_runs").get().n, 1);
  } finally {
    db.close();
  }
});
