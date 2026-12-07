import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { openInVsCode, vsCodePath } from "./vscode.mjs";

const appAt = (path) => ({ getApplicationInfoForProtocol: async (url) => {
  assert.equal(url, "vscode://");
  if (!path) throw new Error("Unable to retrieve installation path to app");
  return { path, name: "Visual Studio Code" };
} });
const fsp = { realpath: async (path) => path, stat: async () => ({ isDirectory: () => false, isFile: () => true }) };

function fakeSpawn(failure) {
  const calls = [];
  const spawn = (...call) => {
    calls.push(call);
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => failure ? child.emit("error", failure) : child.emit("spawn"));
    return child;
  };
  return { calls, spawn };
}

describe("VS Code", () => {
  it("is there only when something answers its links", async () => {
    assert.equal(await vsCodePath(appAt("C:\\VS Code\\Code.exe")), "C:\\VS Code\\Code.exe");
    assert.equal(await vsCodePath(appAt(null)), null);
    assert.equal(await vsCodePath({}), null);
  });

  it("opens a Windows file as its own argument, never through a shell or as Node", { skip: process.platform !== "win32" }, async () => {
    const { calls, spawn } = fakeSpawn();
    await openInVsCode("D:\\my work\\a & b.ts", { app: appAt("C:\\VS Code\\Code.exe"), spawn, fsp, platform: "win32", env: { PATH: "x", ELECTRON_RUN_AS_NODE: "1" } });
    assert.deepEqual(calls, [["C:\\VS Code\\Code.exe", ["D:\\my work\\a & b.ts"], { detached: true, stdio: "ignore", env: { PATH: "x" } }]]);
  });

  it("opens a Mac file in the app its links name", { skip: process.platform === "win32" }, async () => {
    const { calls, spawn } = fakeSpawn();
    await openInVsCode("/Users/me/my work/a.ts", { app: appAt("/Applications/Visual Studio Code.app"), spawn, fsp, platform: "darwin", env: {} });
    assert.deepEqual(calls, [["/usr/bin/open", ["-a", "/Applications/Visual Studio Code.app", "/Users/me/my work/a.ts"], { detached: true, stdio: "ignore", env: {} }]]);
  });

  const local = process.platform === "win32" ? "D:\\a.ts" : "/a.ts";
  it("starts nothing for a path that is not a file here, or without VS Code", async () => {
    const { calls, spawn } = fakeSpawn();
    const app = appAt("code");
    await assert.rejects(openInVsCode("src/a.ts", { app, spawn, fsp }), /invalid/);
    await assert.rejects(openInVsCode("\\\\host\\share\\a.ts", { app, spawn, fsp, platform: "win32" }), /invalid/);
    await assert.rejects(openInVsCode(local, { app, spawn, fsp: { ...fsp, stat: async () => ({ isDirectory: () => true }) } }), /not a file/);
    await assert.rejects(openInVsCode(local, { app: appAt(null), spawn, fsp }), /not installed/);
    assert.deepEqual(calls, []);
  });

  it("answers the app's own window alone", () => {
    const main = readFileSync(new URL("./main.mjs", import.meta.url), "utf8");
    for (const channel of ["has-vscode", "open-vscode"]) {
      const [, handler] = main.split(`ipcMain.handle("desktop:${channel}", `);
      assert.match(handler.split("\n")[1], /^  if \(!trustedTerminalSender\(event, mainWindow\?\.webContents, rendererOrigin\(\)\)\) throw /);
    }
  });

  it("says so when VS Code cannot start", async () => {
    const { spawn } = fakeSpawn(new Error("spawn EACCES"));
    await assert.rejects(openInVsCode(local, { app: appAt("code"), spawn, fsp }), /EACCES/);
  });
});
