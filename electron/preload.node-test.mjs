import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

function bridge(invoke, events = {}, host = { platform: "win32" }) {
  let api;
  vm.runInNewContext(readFileSync(new URL("./preload.cjs", import.meta.url), "utf8"), {
    require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } }, ipcRenderer: { on() {}, invoke, ...events }, webUtils: {} }),
    process: host, Error,
  });
  return api;
}

test("reads the macOS version once when exposing the platform", () => {
  let reads = 0;
  const api = bridge(undefined, {}, { platform: "darwin", getSystemVersion() { reads++; return "12.7"; } });
  assert.equal(reads, 1);
  assert.equal(api.platform, "darwin");
  assert.equal(api.systemVersion, "12.7");
  assert.equal(reads, 1);
});

test("updater pushes win over an older subscription snapshot and stop silences late snapshots", async () => {
  let resolve;
  let handler;
  const seen = [];
  const api = bridge(() => new Promise((done) => { resolve = done; }), {
    on(_channel, listener) { handler = listener; }, removeListener() {},
  });
  const stop = api.updater.onState((state) => seen.push(state.status));
  handler(null, { status: "available" });
  resolve({ status: "idle" });
  await Promise.resolve();
  assert.deepEqual(seen, ["available"]);
  stop();
  const stopAgain = api.updater.onState((state) => seen.push(state.status));
  stopAgain();
  resolve({ status: "idle" });
  await Promise.resolve();
  assert.deepEqual(seen, ["available"]);
});

for (const name of ["open", "prestart", "cancelOpen", "write", "acknowledge", "watch", "resize", "readBot", "sendBot", "openBot", "close", "appearance"]) {
  test(`terminal ${name} strips the IPC wrapper`, async () => {
    const api = bridge(async (channel) => { throw new Error(`Error invoking remote method '${channel}': Error: No terminal shell is available`); });
    await assert.rejects(api.terminal[name]("id"), { message: "No terminal shell is available" });
  });
}

test("the app answers every terminal call the page can make, and a page that loads anew has none on screen", () => {
  const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
  const main = read("./main.mjs");
  const calls = [...read("./preload.cjs").matchAll(/invoke\("(terminal:[\w-]+)"/g)].map(([, channel]) => channel);
  assert.ok(calls.includes("terminal:watch"));
  for (const channel of calls) assert.ok(main.includes(`ipcMain.handle("${channel}"`), channel);
  assert.ok(main.includes('win.webContents.on("did-navigate", () => terminalHost.unwatch());'));
});

test("desktop diagnostics strips the IPC wrapper", async () => {
  const api = bridge(async () => { throw new Error("Error invoking remote method 'desktop:export-diagnostics': Error: Access denied"); });
  await assert.rejects(api.exportDiagnostics(), { message: "Access denied" });
});

test("successful terminal calls keep their arguments and result", async () => {
  const api = bridge(async (...args) => args);
  assert.deepEqual(Array.from(await api.terminal.resize("pane", 80, 24)), ["terminal:resize", "pane", 80, 24]);
});

for (const [name, channel, args] of [
  ["permOpenSettings", "perm:open-settings", ["mic"]],
  ["openEngineInstall", "engine:install", ["engine", true]],
  ["deviceWindow.open", "device-window:open", ["host", "device", "relay-host"]],
  ["openPeerFile", "desktop:open-peer-file", ["host", "thread", "C:/a.docx", "pc"]],
  ["openFile", "desktop:open-file", ["C:/a.html", undefined, new Uint8Array([1])]],
  ["saveFile", "desktop:save-file", ["C:/a.html", new Uint8Array([1])]],
  ["readMediaImage", "desktop:read-media-image", ["https://images.example.test/a.png"]],
  ["saveMediaImage", "desktop:save-media-image", ["https://images.example.test/a.png", "photo.png"]],
  ["errorReportConsent", "error-reports:get", []],
  ["setErrorReportConsent", "error-reports:set", [true]],
  ["setCredential", "credential:set", ["provider", "value"]],
  ["getBrand", "desktop:brand", []],
]) {
  const call = (api) => name.split(".").reduce((value, key) => value[key], api)(...args);
  test(`${name} strips the IPC wrapper`, async () => {
    const api = bridge(async () => { throw new Error(`Error invoking remote method '${channel}': Error: Access denied`); });
    await assert.rejects(call(api), { message: "Access denied" });
  });
  test(`${name} keeps its arguments and result`, async () => {
    const api = bridge(async (...input) => input);
    assert.deepEqual(Array.from(await call(api)), [channel, ...args]);
  });
}
