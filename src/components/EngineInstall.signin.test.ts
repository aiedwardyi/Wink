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
import { BUILT_IN_DRIVERS } from "../../server/drivers/builtIn.ts";
import { signInOwner, type LoginCapture, type SignInMode } from "../../server/engine-login.ts";
import { clientId } from "@/lib/api-request";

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

// Wink's real routes, lifecycle, registry, sign-in owner and data folder behind the real screens and install window, and
// a restart of all of them on the same folder. Engine checks, time, the terminal and the CLI's paste prompt stand in: no CLI runs.
const ENGINE_KINDS = { claude: "claudeAgent", codex: "codex", antigravity: "antigravityAgent", grok: "grokAgent", muse: "museAgent" } as const;
type EngineId = keyof typeof ENGINE_KINDS;
const signedOut: ProviderSnapshot = { state: "available", version: "1.0", authenticated: false };
const cliMissing: ProviderSnapshot = { state: "unavailable", cliMissing: true };
const authUnknown: ProviderSnapshot = { state: "available", version: "1.0" };
type LoginJobs = { create(engine: string, scope: string, mode: SignInMode): { owner?: string; pasteBack: boolean; generation: number; capture: LoginCapture } };
const realDriver = (id: EngineId) => BUILT_IN_DRIVERS.find((driver) => driver.driverKind === ENGINE_KINDS[id])!;
const rigs: (() => Promise<void>)[] = [];

async function winkRig(ids: EngineId[] = ["claude", "codex"]) {
  vi.clearAllTimers();
  const dir = mkdtempSync(join(DATA_DIR, "install-sign-in-"));
  const bases = Object.fromEntries(ids.map((id) => [id, { driver: ENGINE_KINDS[id] }]));
  const statuses = new Map<string, ProviderSnapshot>(ids.map((id) => [id, cliMissing]));
  const launches: { id: string; args: string[]; owner?: string }[] = [];
  // Whether each install window that opened runs a sign-in.
  const windowsOpened: boolean[] = [];
  const pasted: string[] = [];
  const posts: string[] = [];
  const checks: number[] = [];
  const mode = { loseMainReply: false, rejectInstall: false, failRead: false, windowRuns: true, blankRuns: true, busy: false };
  let registry!: ProviderRegistry;
  let lifecycle!: AccountLifecycle;
  let routes!: ReturnType<typeof createAccountRoutes>;
  const boot = async () => {
    const accounts = new AccountService(dir, () => bases);
    const engines = registry = new ProviderRegistry(ids.map((id) => {
      const fake = makeFakeDriver({ kind: ENGINE_KINDS[id] }).driver;
      return { ...fake, metadata: realDriver(id).metadata, defaultConfig: () => ({ cli: "inert-cli" }), install: realDriver(id).install,
        create: async (input: Parameters<typeof fake.create>[0]) => ({ ...await fake.create(input), account: input.account, snapshot: async () => ({ ...statuses.get(id)! }) }) };
    }));
    await engines.load(instanceConfigs({ instances: bases }, accounts.snapshot));
    const logins = engines.logins;
    // The CLI prints one paste prompt: the real job, owner and deadline, with no process.
    vi.spyOn(logins, "start").mockImplementation(async (id, _cli, args, _env, _hosts, options) => {
      launches.push({ id, args, owner: options.owner });
      const job = (logins as unknown as LoginJobs).create(id, options.scope ?? id, options.mode as SignInMode);
      job.owner = options.owner;
      job.pasteBack = options.paste === true;
      job.capture = { url: "https://claude.com/cai/oauth/authorize?code=true", inputGeneration: job.generation };
      return { ...job.capture };
    });
    lifecycle = new AccountLifecycle(accounts, engines, { reload: async () => {}, referenced: async () => false, invalidate: () => {},
      configBusy: () => mode.busy,
      recheck: async () => { checks.push(Date.now()); await engines.describe({ refresh: true }); } });
    routes = createAccountRoutes(lifecycle, engines);
    await lifecycle.restore();
    await engines.describe({ refresh: true });
  };
  const close = async () => {
    lifecycle.dispose();
    await registry.disposeAll();
  };
  await boot();
  rigs.push(close);
  const readRows = async (probe = false) => {
    if (probe) {
      await registry.describe({ refresh: true });
      await lifecycle.installSignIns();
    }
    return await registry.describeCached();
  };
  stored = await readRows() as unknown as InstanceInfo[];
  const apiCall = async (method: string, url: string, client = "", body = "{}") => {
    const dest = new URL(url, "http://127.0.0.1");
    const path = dest.pathname;
    if (path === "/api/bots") return { status: 200, body: { bots: [] } };
    if (path === "/api/usage/board") return { status: 200, body: { engines: [] } };
    if (path === "/api/instances") {
      const probe = dest.searchParams.has("refresh") || dest.searchParams.has("rescan");
      if (mode.failRead && probe) return { status: 500, body: {} };
      return { status: 200, body: { instances: await readRows(probe) } };
    }
    if (path.endsWith("/install") && method === "POST") {
      posts.push(client);
      if (mode.rejectInstall) return { status: 503, body: {} };
    }
    const req = Object.assign(Readable.from([body]), { headers: { "content-type": "application/json", "x-wink-client": client } }) as unknown as IncomingMessage;
    let status = 404;
    let output = "";
    const res = { writeHead: (code: number) => { status = code; }, end: (text: string) => { output = text; } } as unknown as ServerResponse;
    await routes(req, res, method, path, signInOwner(req.headers));
    return { status, body: output ? JSON.parse(output) : {} };
  };
  const handlers = new Map<string, InstallHandler>();
  registerEngineInstall({ handle: (channel, fn) => { handlers.set(channel, fn); } }, {
    trusted: () => true, server: () => ({ port: 1 }), platform: "win32",
    fetch: async (url, init) => {
      const answer = await apiCall(init.method ?? "GET", url, (init.headers as Record<string, string>)["x-wink-client"] ?? "");
      if (mode.loseMainReply && init.method === "POST") {
        mode.loseMainReply = false;
        throw new TypeError("reply lost after acceptance");
      }
      return { ok: answer.status === 200, json: async () => answer.body };
    },
    copy: (text) => { pasted.push(text); }, blank: async () => mode.blankRuns,
    open: async (spec) => {
      if (!mode.windowRuns) return false;
      return openInstallTerminal(spec, "win32", (_file, args) => {
        windowsOpened.push(Boolean(spec.signInCommand && decode(args.at(-1)!).includes(spec.signInCommand)));
        const child = new EventEmitter();
        queueMicrotask(() => child.emit("spawn"));
        return child;
      });
    },
  });
  const invoke = (id: EngineId, client = clientId()) => handlers.get("engine:install")!({}, id, undefined, client);
  Object.assign(window, { ogb: { platform: "win32",
    openEngineInstall: (id: string, installOnly?: true, client?: string) => handlers.get("engine:install")!({}, id, installOnly, client),
    openInstallTerminal: async (text: string) => { pasted.push(text); return mode.blankRuns; },
    openExternal: vi.fn(async () => true) } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const answer = await apiCall(init?.method ?? "GET", url, (init?.headers as Record<string, string> | undefined)?.["x-wink-client"] ?? "", init?.body ? String(init.body) : "{}");
    return Response.json(answer.body, { status: answer.status });
  }));
  refreshInstances.mockImplementation(async (probe) => { stored = await readRows(Boolean(probe)) as unknown as InstanceInfo[]; });
  const signInCommands = ids.map((id) => realDriver(id).install?.signInCommand).filter((command): command is string => Boolean(command));
  return { statuses, launches, windowsOpened, pasted, posts, checks, mode, readRows, apiCall, invoke,
    get registry() { return registry; }, get lifecycle() { return lifecycle; },
    restart: async () => { await close(); await boot(); },
    // Wink's own starts, install windows that sign in, and pasted installs that sign in.
    totals: () => ({ wink: launches.length, terminal: windowsOpened.filter(Boolean).length,
      pasted: pasted.filter((text) => signInCommands.some((command) => text.includes(command))).length }),
  };
}

const shown = () => {
  const row = host.querySelector('[data-engine-connect="claude"]');
  return { codeBox: Boolean(row?.querySelector('input[type="password"]')), signIn: Boolean(row?.querySelector("[data-sign-in]")) };
};
const pressSignIn = () => act(async () => host.querySelector<HTMLElement>('[data-engine-connect="claude"] [data-sign-in]')!.click());
const picker = () => {
  const bot = { id: "b", threadId: "t", name: "Friend", messages: [], modelSelection: { instanceId: "claude", model: "claude-default", mode: "automatic" } };
  return createElement(ModelPickerControl, { bot, defaultOpen: true, store: { state: { instances: stored, selectedId: "b" }, dispatch: vi.fn(), refreshInstances } } as never);
};
const codeFor = async (g: Awaited<ReturnType<typeof winkRig>>, tab: string) => (await g.apiCall("GET", "/api/accounts/claude/sign-in", tab)).body.inputGeneration;

describe("one sign-in per install across restarts, tabs, refused replies, auth checks and the deadline", () => {
  afterEach(async () => {
    for (const close of rigs.splice(0)) await close();
  });

  const screens = ["plain", "Back", "Skip", "Open Wink", "check error", "Settings", "picker", "lost reply"] as const;
  it.each(screens.flatMap((screen) => [[screen, false], [screen, true]] as const))("Claude installed from %s signs in once, restarting Wink mid-install: %s", async (screen, restart) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const g = await winkRig();
    if (screen === "lost reply") g.mode.loseMainReply = true;
    if (screen === "Settings") {
      await render(createElement(EnginesSettings));
      await click(/^More Engines$/);
      await act(async () => host.querySelector<HTMLButtonElement>('[data-engine-row="claude"] button')!.click());
      await settle();
    } else if (screen === "picker") {
      await render(picker());
      await click(/^Open Install in Terminal$/);
    } else {
      if (screen === "Open Wink" || screen === "check error") {
        g.statuses.set("codex", signedOut);
        await g.readRows(true);
      }
      const done = vi.fn();
      await render(createElement(Onboarding, { onDone: done }));
      await click(/^(Connect an AI|Continue)$/);
      await installClaude();
      if (screen === "Back" || screen === "lost reply") {
        await click(/^Back$/);
        await click(/^(Connect an AI|Continue)$/);
      }
      if (screen === "Skip") {
        await click(/^Skip for now$/);
        expect(done).toHaveBeenCalledOnce();
        await render(createElement(NoEngines));
      }
      if (screen === "Open Wink") {
        g.statuses.set("codex", { ...signedOut, authenticated: true });
        await settle(5000);
        await click(/^Continue$/);
        await click(/^Open Wink$/);
        expect(done).toHaveBeenCalledOnce();
        await render(createElement("div"));
      }
      if (screen === "check error") {
        g.mode.failRead = true;
        await settle(5000);
        expect(host.querySelector('[role="alert"]')).not.toBeNull();
        g.mode.failRead = false;
        await click(/^Try again$/);
      }
    }
    expect(g.posts[0]).toBe(clientId());
    if (restart) {
      await render(createElement("div"));
      await g.restart();
      g.statuses.set("claude", signedOut);
      await settle(600_001);
      expect(g.totals()).toEqual({ wink: 1, terminal: 0, pasted: 0 });
      expect(g.launches[0]!.args).toEqual(["auth", "login"]);
      // The tab that asked is gone: the first tab on this PC that opens the sign-in gets its code box, and only it.
      expect(await codeFor(g, clientId())).toBeTruthy();
      expect(await codeFor(g, "b".repeat(32))).toBeUndefined();
      return;
    }
    g.statuses.set("claude", signedOut);
    await settle(15000);
    if (screen === "Settings" || screen === "picker") {
      stored = await g.readRows() as unknown as InstanceInfo[];
      await render(screen === "Settings" ? createElement(EnginesSettings) : picker());
      await settle();
      expect(document.body.querySelector('input[type="password"]')).not.toBeNull();
    }
    expect(g.totals()).toEqual({ wink: 1, terminal: 0, pasted: 0 });
    expect(g.launches[0]!.args).toEqual(["auth", "login"]);
    expect(g.launches[0]!.owner).toBe(`pc:${clientId()}`);
  });

  it.each(Object.keys(ENGINE_KINDS) as EngineId[])("%s signs in once when Wink restarts before its install finishes", async (id) => {
    const g = await winkRig([id]);
    await g.invoke(id);
    expect(g.lifecycle.installHeld(id)).toBe(true);
    await g.restart();
    expect(g.lifecycle.installHeld(id)).toBe(true);
    g.statuses.set(id, signedOut);
    // Wink's own check finds it, with no screen open.
    await settle(5000);
    expect(g.totals()).toEqual({ wink: 1, terminal: 0, pasted: 0 });
    expect(g.launches[0]!.args).toEqual(realDriver(id).install!.login!.args);
    expect(g.lifecycle.installHeld(id)).toBe(false);
    await settle(600_000);
    expect(g.totals()).toEqual({ wink: 1, terminal: 0, pasted: 0 });
  });

  it("shows a restored install's code box on the first screen that opens after the restart", async () => {
    const g = await winkRig(["claude"]);
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Connect an AI$/);
    await installClaude();
    await render(createElement("div"));
    await g.restart();
    g.statuses.set("claude", signedOut);
    await settle(5000);
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Continue$/);
    await settle();
    expect(shown().codeBox).toBe(true);
    expect(g.totals()).toEqual({ wink: 1, terminal: 0, pasted: 0 });
  });

  it("starts one sign-in when another tab's Sign In comes while the automatic start is refused", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const g = await winkRig(["claude"]);
    const installTab = "a".repeat(32);
    await g.invoke("claude", installTab);
    g.statuses.set("claude", signedOut);
    g.mode.busy = true;
    await settle(5000);
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Continue$/);
    expect(shown().signIn).toBe(true);
    g.mode.busy = false;
    await pressSignIn();
    await settle();
    await settle(15000);
    expect(g.launches.map((start) => start.owner)).toEqual([`pc:${clientId()}`]);
    expect(g.windowsOpened).toEqual([false]);
  });

  it("keeps the sign-in with the first tab when a second tab's install also only copies", async () => {
    const g = await winkRig(["claude"]);
    const first = "a".repeat(32);
    const second = "b".repeat(32);
    g.mode.windowRuns = false;
    g.mode.blankRuns = false;
    await g.invoke("claude", first);
    await settle(1000);
    await g.invoke("claude", second);
    expect(g.posts).toEqual([first, second]);
    g.statuses.set("claude", signedOut);
    await settle(5000);
    expect(g.launches).toHaveLength(1);
    expect(await codeFor(g, first)).toBeTruthy();
    expect(await codeFor(g, second)).toBeUndefined();
    expect(g.totals()).toEqual({ wink: 1, terminal: 0, pasted: 0 });
  });

  it("gives one install's sign-in to the first of two tabs inside the window's repeat guard", async () => {
    const g = await winkRig(["claude"]);
    const first = "a".repeat(32);
    const second = "b".repeat(32);
    await Promise.all([g.invoke("claude", first), g.invoke("claude", second)]);
    await settle(1000);
    await g.invoke("claude", second);
    g.statuses.set("claude", signedOut);
    await settle(5000);
    expect(g.posts).toEqual([first]);
    expect(g.launches).toHaveLength(1);
    expect(await codeFor(g, first)).toBeTruthy();
    expect(await codeFor(g, second)).toBeUndefined();
  });

  it.each([false, true])("waits out an auth check that can't tell, when the last one said signed in: %s", async (before) => {
    const g = await winkRig(["claude"]);
    g.statuses.set("claude", { ...signedOut, authenticated: before });
    await g.readRows(true);
    g.statuses.set("claude", cliMissing);
    await g.readRows(true);
    await g.invoke("claude");
    g.statuses.set("claude", authUnknown);
    await settle(5000);
    expect(g.launches).toHaveLength(0);
    expect(g.lifecycle.installHeld("claude")).toBe(true);
    g.statuses.set("claude", { ...signedOut, authenticated: !before });
    await g.readRows(true);
    await settle(10000);
    expect(g.launches).toHaveLength(before ? 1 : 0);
    expect(g.lifecycle.installHeld("claude")).toBe(false);
  });

  it("shows a refused automatic start as not finished on the row, and starts on the next check", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const g = await winkRig(["claude"]);
    await g.invoke("claude");
    g.mode.busy = true;
    g.statuses.set("claude", signedOut);
    await settle(5000);
    const [row] = await g.readRows();
    expect(row!.loginState).toBe("failed");
    expect(g.launches).toHaveLength(0);
    expect(g.lifecycle.installHeld("claude")).toBe(true);
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Continue$/);
    expect(host.querySelector('[data-engine-connect="claude"]')!.textContent).toContain("Didn't finish");
    g.mode.busy = false;
    await settle(5000);
    expect(g.totals()).toEqual({ wink: 1, terminal: 0, pasted: 0 });
    expect(g.lifecycle.installHeld("claude")).toBe(false);
  });

  it.each([true, false])("pastes the sign-in with the install when neither install request is answered, blank terminal %s", async (blankRuns) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const g = await winkRig(["claude"]);
    g.mode.blankRuns = blankRuns;
    g.mode.rejectInstall = true;
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Connect an AI$/);
    await installClaude();
    g.mode.rejectInstall = false;
    g.statuses.set("claude", signedOut);
    await settle(15000);
    expect(g.posts).toHaveLength(2);
    expect(g.totals()).toEqual({ wink: 0, terminal: 0, pasted: 1 });
  });

  it("shows the code box on the row after Back, with no trip away from Wink", async () => {
    const g = await winkRig(["claude"]);
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Connect an AI$/);
    await installClaude();
    await click(/^Back$/);
    await click(/^Connect an AI$/);
    g.statuses.set("claude", signedOut);
    await settle(25000);
    expect(shown().codeBox).toBe(true);
    expect(g.totals()).toEqual({ wink: 1, terminal: 0, pasted: 0 });
  });

  it("offers Sign In on the open row when the install finishes after ten minutes, and starts one sign-in from it", async () => {
    const g = await winkRig(["claude"]);
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Connect an AI$/);
    await installClaude();
    await settle(605_001);
    expect(g.lifecycle.installHeld("claude")).toBe(false);
    g.statuses.set("claude", signedOut);
    await settle(60000);
    expect(shown().signIn).toBe(true);
    expect(g.totals()).toEqual({ wink: 0, terminal: 0, pasted: 0 });
    await pressSignIn();
    await settle();
    expect(g.totals()).toEqual({ wink: 1, terminal: 0, pasted: 0 });
    expect(g.windowsOpened).toEqual([false]);
  });

  it("opens no second installer from the row once a late install is found", async () => {
    const g = await winkRig(["claude"]);
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Connect an AI$/);
    await installClaude();
    await settle(605_001);
    g.statuses.set("claude", signedOut);
    await settle(5000);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-engine-connect="claude"] button')!.click());
    await settle();
    expect(g.windowsOpened).toEqual([false]);
    expect(g.totals()).toEqual({ wink: 1, terminal: 0, pasted: 0 });
  });

  it("stops checking at the deadline while a sign-in start is still settling", async () => {
    const g = await winkRig(["claude"]);
    await g.invoke("claude");
    const start = vi.mocked(g.registry.logins.start);
    const launch = start.getMockImplementation()!;
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    start.mockImplementationOnce(async (...args) => {
      const capture = await launch(...args);
      await released;
      return capture;
    });
    await settle(595_001);
    g.statuses.set("claude", signedOut);
    await settle(4999);
    const atDeadline = g.checks.length;
    expect(g.launches).toHaveLength(1);
    expect(g.lifecycle.installHeld("claude")).toBe(true);
    await settle(20000);
    expect(g.checks).toHaveLength(atDeadline);
    release();
    await settle(20000);
    expect(g.checks).toHaveLength(atDeadline);
    expect(g.lifecycle.installHeld("claude")).toBe(false);
    expect(g.launches).toHaveLength(1);
  });

  it("checks nothing while no install waits, and stops at the deadline, on success and once disposed", async () => {
    const g = await winkRig(["claude"]);
    expect(vi.getTimerCount()).toBe(0);
    await settle(30 * 60_000);
    expect(g.checks).toHaveLength(0);
    await g.invoke("claude");
    await settle(600_000);
    expect(g.checks).toHaveLength(120);
    expect(g.lifecycle.installHeld("claude")).toBe(true);
    await settle(5000);
    expect(g.checks).toHaveLength(120);
    expect(g.lifecycle.installHeld("claude")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await settle(600_000);
    expect(g.checks).toHaveLength(120);
    await g.invoke("claude");
    g.statuses.set("claude", signedOut);
    await settle(5000);
    const atStart = g.checks.length;
    await settle(12000);
    expect(g.checks).toHaveLength(atStart);
    g.statuses.set("claude", cliMissing);
    await settle(10000);
    await g.invoke("claude");
    g.lifecycle.dispose();
    await settle(60000);
    expect(g.checks).toHaveLength(atStart);
  });
});
