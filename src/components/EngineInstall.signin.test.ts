import "./ProfileFields.test-dom.ts";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { act, cloneElement, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import { registerEngineInstall, type InstallHandler } from "../../electron/engine-install.mjs";
import { openInstallTerminal } from "../../electron/terminal-launch.mjs";
import { Onboarding } from "./Onboarding";
import { NoEngines } from "./NoEngines";
import { EngineSetup } from "./EngineSetup";
import { EngineRow, EnginesSettings } from "./EnginesSettings";
import { ModelPickerControl } from "./ModelPicker";
import { AccountLifecycle } from "../../server/account-lifecycle.ts";
import { createAccountRoutes } from "../../server/account-routes.ts";
import { AccountService } from "../../server/accounts.ts";
import { DATA_DIR, instanceConfigs } from "../../server/config.ts";
import type { ProviderSnapshot } from "../../server/contracts.ts";
import { ProviderRegistry } from "../../server/harness/registry.ts";
import { makeFakeDriver } from "../../server/testing/fake-driver.ts";

let stored: InstanceInfo[] = [];
const refreshInstances = vi.fn(async (mode?: boolean | "passive") => {
  stored = (await (await fetch(mode === "passive" ? "/api/instances?refresh=1" : "/api/instances")).json()).instances;
});
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { instances: stored }, refreshInstances, dispatch: vi.fn() }),
  useOptionalStoreDispatch: () => vi.fn(),
}));

const SIGN_IN = "claude auth login";
const install = { driverKind: "claudeAgent", command: "irm https://claude.ai/install.ps1 | iex", signInCommand: SIGN_IN };
const engine = (instanceId: string, driverKind: string, displayName: string): InstanceInfo => ({
  instanceId, driverKind, displayName, snapshot: { state: "unavailable" }, models: { default: "", options: [] },
  install: { command: { win32: instanceId === "claude" ? install.command : `install-${instanceId}` }, signInCommand: `${instanceId} login`,
    login: { args: ["login"], deviceArgs: ["login", "--device"] }, docsUrl: `https://example.com/${instanceId}` },
});

// The server's contract (server/account-lifecycle.test.ts runs the real one): the install request hands Wink the
// sign-in for the asking tab, and Wink's own five-second check starts it once the CLI runs, whatever screen is up.
let installed: boolean;
let auth: boolean | undefined;
let codex: InstanceInfo["snapshot"];
let failChecks: boolean;
let owner: string | undefined;
let login: InstanceInfo["loginState"];
let started: number;
let windows: string[];
let host: HTMLDivElement;
let root: Root | undefined;

const claude = (): InstanceInfo => ({ ...engine("claude", "claudeAgent", "Claude"), loginState: login,
  snapshot: installed ? { state: "available", authenticated: auth, authChecked: true } : { state: "unavailable" } });
const rows = () => [claude(), { ...engine("codex", "codex", "Codex"), snapshot: codex }];
const capture = { url: "https://claude.com/cai/oauth/authorize?code=true", inputGeneration: 3 };

const decode = (script: string): string => {
  const text = Buffer.from(script, "base64").toString("utf16le");
  return [text, ...[...text.matchAll(/-EncodedCommand (\S+)/g)].map((match) => decode(match[1]!))].join("\n");
};
const signIns = () => windows.map(decode).join("\n").split(SIGN_IN).length - 1 + started;

async function render(view: ReactElement) {
  root ??= createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, null, view)));
}
async function settle(ms = 0) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
  await act(async () => vi.advanceTimersByTimeAsync(0));
}
async function click(label: RegExp) {
  const button = [...host.querySelectorAll("button"), ...document.body.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));
  expect(button, String(label)).toBeDefined();
  await act(async () => button!.click());
  await settle();
}
async function installClaude() {
  await act(async () => host.querySelector<HTMLButtonElement>('[data-engine-connect="claude"] button')!.click());
  await settle();
}
// The installer finishes while the user waits anywhere, with no trip away from Wink.
async function installerFinishes() {
  installed = true;
  await settle(600_001);
  expect(signIns()).toBe(1);
}
// The server pushes its rows once its sign-in starts; the store's read stands in for that push.
async function pushed(view: ReactElement) {
  await act(async () => refreshInstances());
  await render(cloneElement(view));
  await settle();
}
// Setup reads no pushed rows; it reads them again when the user comes back from the sign-in page.
async function backFromSignInPage() {
  await act(async () => window.dispatchEvent(new Event("focus")));
  await settle();
}
// What the friend did on 1.0.314: every Sign In shown for Claude while a sign-in waits gets clicked.
async function clickEverySignIn() {
  for (const button of [...host.querySelectorAll("button")].filter((node) => /Sign In|Sign in to Claude/.test(node.textContent ?? ""))) {
    await act(async () => button.click());
    await settle();
  }
}
function expectOneSignInWaiting() {
  expect(signIns()).toBe(1);
  expect(host.textContent).toContain("Cancel");
  expect(host.querySelector('input[type="password"]')).not.toBeNull();
  expect([...host.querySelectorAll("button")].some((node) => /Sign In|Sign in to Claude/.test(node.textContent ?? ""))).toBe(false);
}

beforeEach(() => {
  installed = false;
  auth = false;
  codex = { state: "unavailable" };
  failChecks = false;
  owner = undefined;
  login = undefined;
  started = 0;
  windows = [];
  stored = rows();
  host = document.createElement("div");
  document.body.append(host);
  vi.stubGlobal("localStorage", window.localStorage);
  persistPreference("en");
  vi.useFakeTimers();
  // SAFETY: isPhone only reads .matches
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  setInterval(() => {
    if (owner && installed && auth === false && login !== "pending") { started += 1; login = "pending"; owner = undefined; }
  }, 5000);
  const handlers = new Map<string, InstallHandler>();
  registerEngineInstall({ handle: (channel, fn) => { handlers.set(channel, fn); } }, {
    trusted: () => true, server: () => ({ port: 1 }), copy: vi.fn(), blank: vi.fn(async () => false),
    fetch: async (_url, init) => {
      const tab = (init.headers as Record<string, string>)["x-wink-client"];
      if (init.method === "POST" && tab) owner = tab;
      return { ok: true, json: async () => owner ? { ...install, signInCommand: undefined } : install };
    },
    open: (spec) => openInstallTerminal(spec, "win32", (_file, args) => {
      windows.push(args.at(-1)!);
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("spawn"));
      return child;
    }),
  });
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall: (id: string, installOnly?: true, client?: string) => handlers.get("engine:install")!({}, id, installOnly, client) } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (/^\/api\/(accounts|instances)\/claude\/sign-in$/.test(url) && init?.method === "POST") {
      if (String(init.body).includes("afterInstall")) return Response.json({ error: "device must be a boolean" }, { status: 400 });
      if (login !== "pending") { started += 1; login = "pending"; }
      return Response.json(capture);
    }
    if (url === "/api/accounts/claude/sign-in") return Response.json(login === "pending" ? { state: "pending", ...capture } : {});
    if (url === "/api/bots?messages=0") return Response.json({ bots: [] });
    if (url === "/api/instances?refresh=1" && failChecks) return new Response("{}", { status: 500 });
    return Response.json({ instances: rows() });
  }));
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  host.remove();
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.assign(window, { ogb: undefined });
});

describe("one Claude sign-in per install, with no refocus", () => {
  it("plain Install: the list stays up while Claude installs", async () => {
    const view = createElement(Onboarding, { onDone: vi.fn() });
    await render(view);
    await click(/^Connect an AI$/);
    await installClaude();
    await installerFinishes();
    await pushed(view);
    await clickEverySignIn();
    expectOneSignInWaiting();
  });

  it("Back during the install, and back to the list before it finishes", async () => {
    const view = createElement(Onboarding, { onDone: vi.fn() });
    await render(view);
    await click(/^Connect an AI$/);
    await installClaude();
    await click(/^Back$/);
    await click(/^(Connect an AI|Continue)$/);
    await installerFinishes();
    await backFromSignInPage();
    await clickEverySignIn();
    expectOneSignInWaiting();
  });

  it("Skip for now during the install, then Wink's own Claude card", async () => {
    const onDone = vi.fn();
    await render(createElement(Onboarding, { onDone }));
    await click(/^Connect an AI$/);
    await installClaude();
    await click(/^Skip for now$/);
    expect(onDone).toHaveBeenCalledOnce();
    await render(createElement(NoEngines));
    await installerFinishes();
    await act(async () => refreshInstances());
    await render(createElement(EngineSetup, { instance: stored.find((row) => row.instanceId === "claude")!, signIn: true }));
    await settle();
    await clickEverySignIn();
    expectOneSignInWaiting();
  });

  it("Continue and Open Wink while Claude still installs", async () => {
    codex = { state: "available", authenticated: false };
    const onDone = vi.fn();
    await render(createElement(Onboarding, { onDone }));
    await click(/^Continue$/);
    await installClaude();
    codex = { state: "available", authenticated: true };
    await settle(5000);
    await click(/^Continue$/);
    await click(/^Open Wink$/);
    expect(onDone).toHaveBeenCalledOnce();
    await render(createElement("div"));
    await installerFinishes();
    await act(async () => refreshInstances());
    await render(createElement(EngineSetup, { instance: stored.find((row) => row.instanceId === "claude")!, signIn: true }));
    await settle();
    await clickEverySignIn();
    expectOneSignInWaiting();
  });

  it("the engine-check error box, then Try again", async () => {
    codex = { state: "available", authenticated: false };
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Continue$/);
    await installClaude();
    failChecks = true;
    await settle(5000);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    failChecks = false;
    installed = true;
    await click(/^Try again$/);
    await settle(5000);
    await clickEverySignIn();
    expectOneSignInWaiting();
  });

  it("Settings > More Engines install, staying on Settings", async () => {
    await render(createElement(EnginesSettings));
    await click(/^More Engines$/);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-engine-row="claude"] button')!.click());
    await settle();
    expect(owner).toBeDefined();
    await installerFinishes();
    await act(async () => refreshInstances());
    await render(createElement(EngineRow, { instance: stored.find((row) => row.instanceId === "claude")! }));
    await settle();
    await clickEverySignIn();
    expectOneSignInWaiting();
  });

  it("the model picker's install, staying in the picker", async () => {
    const bot = { id: "b", threadId: "t", name: "Friend", messages: [], modelSelection: { instanceId: "claude", model: "claude-default", mode: "automatic" } };
    const picker = () => createElement(ModelPickerControl, { bot, defaultOpen: true, store: { state: { instances: stored, selectedId: "b" }, dispatch: vi.fn(), refreshInstances } } as never);
    await render(picker());
    await click(/^Open Install in Terminal$/);
    expect(owner).toBeDefined();
    await installerFinishes();
    await act(async () => refreshInstances());
    await render(picker());
    await settle();
    expect(document.body.querySelector('input[type="password"]')).not.toBeNull();
    expect([...document.body.querySelectorAll("button")].some((node) => /Sign In|Sign in to Claude/.test(node.textContent ?? ""))).toBe(false);
    expect(signIns()).toBe(1);
  });

  it("shows the picker's code box while a sign-in waits on an unknown auth check", async () => {
    installed = true;
    auth = undefined;
    login = "pending";
    stored = rows();
    const bot = { id: "b", threadId: "t", name: "Friend", messages: [], modelSelection: { instanceId: "claude", model: "claude-default", mode: "automatic" } };
    await render(createElement(ModelPickerControl, { bot, defaultOpen: true, store: { state: { instances: stored, selectedId: "b" }, dispatch: vi.fn(), refreshInstances } } as never));
    await settle();
    expect(document.body.querySelector('input[type="password"]')).not.toBeNull();
  });
});

describe("one sign-in for every other engine installed from Settings, with no refocus", () => {
  it.each([["codex", "codex", "Codex"], ["antigravity", "antigravityAgent", "Gemini"], ["grok", "grokAgent", "Grok"], ["muse", "museAgent", "Muse"]])("%s", async (id, kind, name) => {
    stored = [engine(id, kind, name)];
    let taken = false;
    let available = false;
    let launched = 0;
    setInterval(() => { if (taken && available) { taken = false; launched += 1; } }, 5000);
    const handlers = new Map<string, InstallHandler>();
    registerEngineInstall({ handle: (channel, fn) => { handlers.set(channel, fn); } }, {
      trusted: () => true, server: () => ({ port: 1 }), copy: vi.fn(), blank: vi.fn(async () => false),
      fetch: async (_url, init) => {
        taken ||= init.method === "POST" && Boolean((init.headers as Record<string, string>)["x-wink-client"]);
        return { ok: true, json: async () => ({ driverKind: kind, command: `install-${id}`, ...!taken && { signInCommand: `${id} login` } }) };
      },
      open: async (spec) => {
        if (spec.signInCommand) launched += 1;
        return true;
      },
    });
    Object.assign(window, { ogb: { platform: "win32", openEngineInstall: (key: string, installOnly?: true, client?: string) => handlers.get("engine:install")!({}, key, installOnly, client) } });
    await render(createElement(EnginesSettings));
    await click(/^More Engines$/);
    await click(/^Install$/);
    expect(taken).toBe(true);
    available = true;
    await settle(600_001);
    expect(launched).toBe(1);
  });
});

// Wink's own routes, sign-in owner and engine checks behind the real screens and install window.
describe("one Claude sign-in per install, with Wink's sign-in owner", () => {
  let wink: AccountLifecycle | undefined;
  let registry: ProviderRegistry | undefined;
  afterEach(async () => {
    wink?.dispose();
    await registry?.disposeAll();
    wink = undefined;
    registry = undefined;
  });

  it.each(["arrives", "is lost"])("Back before the install finishes when the hand-off reply %s", async (reply) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const bases = { claude: { driver: "claudeAgent" }, codex: { driver: "codex" } };
    const accounts = new AccountService(mkdtempSync(join(DATA_DIR, "engine-install-")), () => bases);
    const statuses = new Map<string, ProviderSnapshot>([["claude", { state: "unavailable" }], ["codex", { state: "unavailable" }]]);
    const engines = registry = new ProviderRegistry(["claudeAgent", "codex"].map((kind) => {
      const fake = makeFakeDriver({ kind }).driver;
      return { ...fake, defaultConfig: () => ({ cli: "fake" }),
        install: { command: { [process.platform]: install.command }, signInCommand: SIGN_IN, login: { args: ["login"], deviceArgs: ["device"] }, logout: ["logout"] },
        create: async (input: Parameters<typeof fake.create>[0]) => ({ ...await fake.create(input), account: input.account, snapshot: async () => statuses.get(input.instanceId)! }) };
    }));
    await engines.load(instanceConfigs({ instances: bases }, accounts.snapshot));
    const starts = vi.spyOn(engines.logins, "start").mockImplementation(async () => ({}));
    wink = new AccountLifecycle(accounts, engines, { reload: async () => {}, referenced: async () => false, invalidate: () => {} });
    const routes = createAccountRoutes(wink, engines);
    let lose = reply === "is lost";
    const server = async (method: string, url: string, client = "", body = "{}") => {
      const path = new URL(url, "http://127.0.0.1").pathname;
      if (path === "/api/bots") return { status: 200, body: { bots: [] } };
      if (path === "/api/instances") {
        if (url.includes("refresh=1")) await engines.describe({ refresh: true });
        const checked = await engines.describeCached();
        return { status: 200, body: { instances: rows().map((row) => ({ ...row, snapshot: checked.find((item) => item.instanceId === row.instanceId)!.snapshot })) } };
      }
      const req = Object.assign(Readable.from([body]), { headers: { "content-type": "application/json" } }) as unknown as IncomingMessage;
      let status = 404;
      let output = "";
      const res = { writeHead: (code: number) => { status = code; }, end: (text: string) => { output = text; } } as unknown as ServerResponse;
      await routes(req, res, method, path, `pc:${client}`);
      // The first hand-off lands, but its reply never comes back.
      if (lose && method === "POST") {
        lose = false;
        throw new TypeError("reply lost");
      }
      return { status, body: output ? JSON.parse(output) : {} };
    };
    const pasted: string[] = [];
    const handlers = new Map<string, InstallHandler>();
    registerEngineInstall({ handle: (channel, fn) => { handlers.set(channel, fn); } }, {
      trusted: () => true, server: () => ({ port: 1 }), copy: (text) => { pasted.push(text); }, blank: async () => false,
      fetch: async (url, init) => {
        const answer = await server(init.method ?? "GET", url, (init.headers as Record<string, string>)["x-wink-client"]);
        return { ok: answer.status === 200, json: async () => answer.body };
      },
      open: (spec) => openInstallTerminal(spec, "win32", (_file, args) => {
        windows.push(args.at(-1)!);
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("spawn"));
        return child;
      }),
    });
    Object.assign(window, { ogb: { platform: "win32",
      openEngineInstall: (id: string, installOnly?: true, client?: string) => handlers.get("engine:install")!({}, id, installOnly, client),
      openInstallTerminal: async (text: string) => { pasted.push(text); return true; } } });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      const answer = await server(init?.method ?? "GET", url, (init?.headers as Record<string, string> | undefined)?.["x-wink-client"], init?.body ? String(init.body) : undefined);
      return Response.json(answer.body, { status: answer.status });
    }));
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Connect an AI$/);
    await installClaude();
    await click(/^Back$/);
    await click(/^(Connect an AI|Continue)$/);
    statuses.set("claude", { state: "available", authenticated: false });
    await settle(600_001);
    expect({
      wink: starts.mock.calls.filter(([, , args]) => args.includes("login")).length,
      window: [...windows.map(decode), ...pasted].join("\n").split(SIGN_IN).length - 1,
    }).toEqual({ wink: 1, window: 0 });
  });
});
