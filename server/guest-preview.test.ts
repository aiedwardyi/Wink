import { createHash } from "node:crypto";
import { createTerminalHost } from "../electron/terminal-host.mjs";
import { createFixtureHome } from "./testing/test-home.ts";
import { expect, it } from "vitest";
import { previewPane, previewRequests } from "../electron/guest-project.mjs";
import { visitorSite } from "../shared/visitors.ts";
import { previewPid } from "./page-program.ts";

it("needs one known process for the port before visiting anything", async () => {
  const row = (pid: number) => process.platform === "win32" ? "TCP 127.0.0.1:5173 0.0.0.0:0 LISTENING " + pid : "p" + pid + "\ntIPv4\nn127.0.0.1:5173";
  expect(await previewPid(5173, async () => row(77))).toBe(77);
  expect(await previewPid(5173, async () => row(77) + "\n" + row(88))).toBeUndefined();
  expect(await previewPid(5173, async () => "")).toBeUndefined();
});

it("accepts only the bot's original preview command in that project", () => {
  const cwd = "C:\\team\\menu";
  const pane = { botPane: true, command: "npm run dev -- --host 0.0.0.0\r", shellExecuting: true, runningCommand: {}, turn: 2, cwd, exitCode: null, pty: {} };
  expect(previewPane(pane, cwd, true)).toBe(true);
  expect(previewPane(pane, cwd + "-backup", true)).toBe(false);
  for (const change of [{ command: "npm test" }, { command: "npm run dev && echo hi" }, { command: "vite ../other" }, { turn: 3 },
    { botPane: false }, { shellExecuting: false }, { personTyped: true }, { retired: true }, { exitCode: 0 }, { remote: true }, { runningCommand: null }]) {
    expect(previewPane({ ...pane, ...change }, cwd, true)).toBe(false);
  }
});

it.each(["localhost:5173", "127.0.0.1", "192.168.1.42:4173"])("allows one page and its own assets for %s", (host) => {
  const origin = "http://" + host;
  const href = visitorSite(origin + "/menu#today")!;
  const allow = previewRequests(href);
  const get = (url: string, resourceType: string, method = "GET") => allow({ url, method, resourceType });
  expect(get(origin + "/menu", "mainFrame")).toBe(true);
  expect(get(origin + "/menu", "mainFrame")).toBe(false);
  for (const kind of ["stylesheet", "image", "font", "script"]) expect(get(origin + "/assets/item", kind)).toBe(true);
  for (const kind of ["subFrame", "webSocket", "xhr", "other"]) expect(get(origin + "/assets/item", kind)).toBe(false);
  for (const path of ["/@fs/src", "/api/me", "/.env", "/%40fs/src", "/%"]) expect(get(origin + path, "script")).toBe(false);
  expect(get(origin + "/node_modules/.vite/deps/react.js", "script")).toBe(true);
  expect(get("https://example.org/page", "image")).toBe(false);
  expect(get(origin + "/assets/item", "script", "POST")).toBe(false);
});

it("does not put a password or another server into the guest's preview", () => {
  for (const href of ["http://name@localhost", "http://localhost.example.org", "file:///menu", "http://10.0.0.1", "http://localhost:78888"]) expect(visitorSite(href)).toBeNull();
});

it("ties the listening process to the running preview in the bot's own terminal", async () => {
  const cwd = createFixtureHome("guest-preview-");
  let data!: (value: string) => void;
  const options = {
    authorize() {}, owner: () => ({ id: 1, isDestroyed: () => false, send() {} }), platform: "win32", resolveCwd: async () => cwd,
    freeMemory: () => 16 * 1024 ** 3, setPriority() {}, workerAccountsEnabled: false,
    processes: { list: async () => [{ pid: 10, ppid: 0, created: 1 }, { pid: 11, ppid: 10, created: Date.now() }, { pid: 12, ppid: 10, created: 2 }] },
    loadPty: () => ({ spawn: () => ({
      pid: 10, onData(callback?: typeof data) { if (callback) data = callback; }, onExit() {}, write() {}, resize() {}, kill() {},
    }) }),
  };
  const host = createTerminalHost(options);
  try {
    const command = "npm run dev";
    const botId = "scout";
    const { sessionId } = await host.openForBot(botId, { command });
    const project = { botId, cwd, pid: 11 };
    expect(await host.previewProcess(project)).toBeUndefined();
    data(`\x1b]133;C;${sessionId};${createHash("sha256").update(command).digest("base64")}\x07`);
    expect(await host.previewProcess(project)).toContain(sessionId);
    for (const other of [{ pid: 10 }, { pid: 12 }, { pid: 13 }, { cwd: cwd + "-other" }, { botId: "elsewhere" }]) {
      expect(await host.previewProcess({ ...project, ...other })).toBeUndefined();
    }
    data(`\x1b]133;D;${sessionId};0\x07`);
    expect(await host.previewProcess(project)).toBeUndefined();
  } finally {
    await host.dispose();
  }
});
