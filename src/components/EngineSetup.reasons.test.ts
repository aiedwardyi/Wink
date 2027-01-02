import "./ProfileFields.test-dom.ts";
import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import type { InstanceInfo } from "@/state/store";

const mock = vi.hoisted(() => ({ instances: [] as InstanceInfo[], dispatch: vi.fn(), refreshInstances: vi.fn(async () => undefined) }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({ state: { instances: mock.instances }, refreshInstances: mock.refreshInstances, dispatch: mock.dispatch }),
  useOptionalStoreDispatch: () => mock.dispatch,
}));

import { EngineConnect } from "./EngineConnect";
import { EngineRow } from "./EnginesSettings";
import { EngineSetup } from "./EngineSetup";
import { ModelPickerControl } from "./ModelPicker";
import { applyLocale, I18nProvider } from "@/lib/i18n";
import { saveModelPickerView } from "@/lib/model-picker-view";
import { harnessFetch as fetch, spawnHarness as spawn, stopHarness } from "../../server/testing/harness-auth.ts";
import { freePort } from "../../server/testing/ports.ts";
import { createFixtureHome, removeTestData } from "../../server/testing/test-home.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../server");
const PORT = await freePort();
const BASE = "http://127.0.0.1:" + PORT;
const FAULTS = ["policy", "hangs", "eacces", "silent"] as const;
const DRIVERS = ["claudeAgent", "codex", "grokAgent", "antigravityAgent", "museAgent"];
let child: ChildProcess;
let home: string;
let stderr = "";
let rows: InstanceInfo[] = [];
let deniedCode = "";

beforeAll(async () => {
  home = createFixtureHome("engine-failure-");
  const bin = join(home, "bin");
  mkdirSync(bin);
  mkdirSync(join(home, ".orbit"), { recursive: true });
  const script = (name: string, text: string) => {
    writeFileSync(join(bin, name), text);
    return '"' + join(bin, name) + '"';
  };
  const node = '"' + process.execPath + '" ';
  const denied = join(bin, "denied.exe");
  copyFileSync(join(process.env.SystemRoot!, "System32", "where.exe"), denied);
  execFileSync("icacls", [denied, "/deny", "*S-1-1-0:(X)"], { windowsHide: true });
  deniedCode = await new Promise((resolve) => {
    try { execFile(denied, ["--version"], { windowsHide: true }, (error) => resolve("later " + String(error?.code))); }
    catch (error) { resolve("thrown " + String((error as { code?: string }).code)); }
  });
  const clis: Record<string, string> = {
    policy: '"' + join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe") + '" -NoProfile -ExecutionPolicy Restricted -File ' + script("launcher.ps1", "Write-Output '9.9.9'\r\n"),
    hangs: node + script("hangs.mjs", "setInterval(() => {}, 1000);"),
    eacces: node + script("refused-cli.mjs", "console.log('9.9.9');"),
    silent: node + script("silent.mjs", ""),
    "silent-exit-1": node + script("silent-one.mjs", "process.exit(1);"),
    "access-denied-file": '"' + denied + '"',
  };
  // Windows throws EPERM for the file, so exercise EACCES separately.
  const hook = join(bin, "hook.mjs");
  writeFileSync(hook, [
    'import childProcess from "node:child_process";', 'import { EventEmitter } from "node:events";', 'import { syncBuiltinESMExports } from "node:module";', 'import { promisify } from "node:util";',
    "const real = childProcess.execFile;",
    "const execFile = function (file, args, options, cb) {",
    '  if (Array.isArray(args) && args.some((arg) => String(arg).includes("refused-cli")) && typeof cb === "function") {',
    '    queueMicrotask(() => cb(Object.assign(new Error("spawn EACCES"), { code: "EACCES", errno: -4092, syscall: "spawn" }), "", ""));',
    "    return Object.assign(new EventEmitter(), { kill: () => false });", "  }", "  return real.apply(this, arguments);", "};",
    "Object.defineProperty(execFile, promisify.custom, { value: real[promisify.custom] });",
    "childProcess.execFile = execFile;", "syncBuiltinESMExports();",
  ].join("\n"));
  const instances: Record<string, unknown> = { good: { driver: "codex", environment: {}, config: { cli: node + '"' + join(SERVER_DIR, "testing", "fake-codex-app-server.ts") + '"' } } };
  for (const driver of DRIVERS) for (const [fault, cli] of Object.entries(clis)) {
    if (driver === "claudeAgent" || (FAULTS as readonly string[]).includes(fault)) instances[driver + "-" + fault] = { driver, environment: {}, config: { cli } };
  }
  writeFileSync(join(home, ".orbit", "config.json"), JSON.stringify({ instances }));
  child = spawn(process.execPath, ["--import", pathToFileURL(hook).href, join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...Object.fromEntries(["PATH", "PATHEXT", "SystemRoot", "SystemDrive", "windir", "ComSpec", "TEMP", "TMP"].flatMap((key) => (process.env[key] ? [[key, process.env[key]]] : []))),
      HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"), CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"), OMB_PORT: String(PORT),
    },
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const wanted = Object.keys(instances);
  const deadline = Date.now() + 100_000;
  for (;;) {
    const got = await fetch(BASE + "/api/instances").then((res) => res.ok ? res.json() : null).catch(() => null) as { instances?: InstanceInfo[] } | null;
    rows = got?.instances ?? [];
    if (wanted.every((id) => rows.some((row) => row.instanceId === id && row.snapshot.state !== "checking"))) break;
    if (Date.now() > deadline || child.exitCode !== null) throw new Error("the AI list never settled: " + JSON.stringify(rows.map((row) => [row.instanceId, row.snapshot])) + stderr.slice(-2000));
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}, 150_000);
afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await stopHarness(child);
  removeTestData(home);
});

const read = (host: ParentNode) => {
  const out: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const text = node.textContent?.trim();
      if (text) out.push(text);
      return;
    }
    if (node instanceof Element) for (const name of ["title", "aria-label", "data-tip", "data-tooltip"]) {
      const value = node.getAttribute(name);
      if (value) out.push(`[${name}] ${value}`);
    }
    node.childNodes.forEach(walk);
  };
  walk(host);
  return out;
};
const place = (element: ReactElement) => {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(createElement(I18nProvider, null, element));
  return read(host);
};

async function picker(view: "quick" | "list" | "dial", instance: InstanceInfo, good: InstanceInfo) {
  saveModelPickerView(view);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const model = instance.models.default || instance.models.options[0]!.id;
  await act(async () => root.render(createElement(I18nProvider, null, createElement(ModelPickerControl, {
    bot: { id: "bot-1", threadId: "thread-1", name: "Picker", title: "", description: "", color: "green", notifications: false, unread: false, messages: [], modelSelection: { instanceId: instance.instanceId, model } },
    store: { state: { instances: [instance, good], selectedId: "bot-1" }, dispatch: mock.dispatch, refreshInstances: mock.refreshInstances },
    defaultOpen: true, dial: true,
  }))));
  const words = read(document.body);
  await act(async () => root.unmount());
  document.body.replaceChildren();
  return words;
}

it.runIf(process.platform === "win32")("says why an installed AI does not work where the person picks it", async () => {
  vi.stubGlobal("localStorage", window.localStorage);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
    matches: query.split(", ").includes("(pointer: fine)"), media: query, onchange: null,
    addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
  }));
  applyLocale("en");
  const good = rows.find((row) => row.instanceId === "good")!;
  const failed = (fault: string) => rows.find((row) => row.instanceId === "claudeAgent-" + fault)!;
  const seen: Record<string, Record<string, string[]>> = {};
  for (const fault of [...FAULTS, "silent-exit-1", "access-denied-file"]) {
    const instance = failed(fault);
    mock.instances = [instance, good];
    seen[fault] = {
      quick: await picker("quick", instance, good), list: await picker("list", instance, good), dial: await picker("dial", instance, good),
      settings: place(createElement(EngineRow, { instance })),
      setup: place(createElement(EngineSetup, { instance })),
      connect: place(createElement(EngineConnect, { instances: [instance], onRefresh: async () => undefined })),
    };
  }
  const pickers = ["quick", "list", "dial"];
  const reasons = FAULTS.map((fault) => failed(fault).snapshot.reason);
  const distinct = (location: string) => new Set(FAULTS.map((fault) => JSON.stringify(seen[fault]![location]))).size;
  console.log("Engine checks", deniedCode, reasons, Object.fromEntries([...pickers, "settings", "setup", "connect"].map(name => [name, distinct(name)])));
  expect.soft(new Set(reasons).size, "the server tells the four apart").toBe(4);
  for (const name of pickers) expect.soft(distinct(name), name + " tells the four apart").toBe(4);
  for (const fault of FAULTS) {
    const shown = pickers.filter(name => seen[fault]![name]!.join(" ").includes(failed(fault).snapshot.reason ?? "no reason"));
    expect.soft(shown, fault + ": pickers that show the server's reason").toEqual(["quick", "list", "dial"]);
  }
}, 60_000);
