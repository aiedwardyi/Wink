import "./ProfileFields.test-dom.ts";
import { EventEmitter } from "node:events";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import { registerEngineInstall, type InstallHandler } from "../../electron/engine-install.mjs";
import { openInstallTerminal } from "../../electron/terminal-launch.mjs";
import { Onboarding } from "./Onboarding";
import { NoEngines } from "./NoEngines";
import { EngineSetup } from "./EngineSetup";
import { EngineRow } from "./EnginesSettings";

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

// The server as S2 has it: a hand-off at the Install click, then one sign-in on the first check that runs the CLI.
// A sign-in it did not start (the window's) is unknown to it, so a Sign In click then starts another.
let installed: boolean;
let codex: InstanceInfo["snapshot"];
let failChecks: boolean;
let handedOff: boolean;
let login: InstanceInfo["loginState"];
let started: number;
let windows: string[];
let host: HTMLDivElement;
let root: Root | undefined;

const claude = (): InstanceInfo => ({ ...engine("claude", "claudeAgent", "Claude"), loginState: login,
  snapshot: installed ? { state: "available", authenticated: false, authChecked: true } : { state: "unavailable" } });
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
  const button = [...host.querySelectorAll("button")].find((node) => label.test(node.textContent ?? ""));
  expect(button, String(label)).toBeDefined();
  await act(async () => button!.click());
  await settle();
}
async function installClaude() {
  await act(async () => host.querySelector<HTMLButtonElement>('[data-engine-connect="claude"] button')!.click());
  await settle();
}
const focus = async () => {
  await act(async () => window.dispatchEvent(new Event("focus")));
  await settle();
};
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
  codex = { state: "unavailable" };
  failChecks = false;
  handedOff = false;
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
  const handlers = new Map<string, InstallHandler>();
  registerEngineInstall({ handle: (channel, fn) => { handlers.set(channel, fn); } }, {
    trusted: () => true, server: () => ({ port: 1 }), copy: vi.fn(), blank: vi.fn(async () => false),
    fetch: async () => ({ ok: true, json: async () => install }),
    open: (spec) => openInstallTerminal(spec, "win32", (_file, args) => {
      windows.push(args.at(-1)!);
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("spawn"));
      return child;
    }),
  });
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall: (id: string, installOnly?: true) => handlers.get("engine:install")!({}, id, installOnly) } });
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (/^\/api\/(accounts|instances)\/claude\/sign-in$/.test(url) && init?.method === "POST") {
      if (init.body === '{"afterInstall":true}') { handedOff = true; return Response.json({}); }
      if (login !== "pending") { started += 1; login = "pending"; }
      return Response.json(capture);
    }
    if (url === "/api/accounts/claude/sign-in") return Response.json(login === "pending" ? { state: "pending", ...capture } : {});
    if (url === "/api/bots?messages=0") return Response.json({ bots: [] });
    if (url === "/api/instances?refresh=1") {
      if (failChecks) return new Response("{}", { status: 500 });
      if (installed && handedOff) { handedOff = false; started += 1; login = "pending"; }
    }
    return Response.json({ instances: rows() });
  }));
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.assign(window, { ogb: undefined });
});

describe("one Claude sign-in per install", () => {
  it("plain Install: the list stays up while Claude installs", async () => {
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Connect an AI$/);
    await installClaude();
    installed = true;
    await settle(5000);
    await clickEverySignIn();
    expectOneSignInWaiting();
  });

  it("Back during the install, then back to the list", async () => {
    await render(createElement(Onboarding, { onDone: vi.fn() }));
    await click(/^Connect an AI$/);
    await installClaude();
    await click(/^Back$/);
    installed = true;
    await focus();
    await click(/^(Connect an AI|Continue)$/);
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
    installed = true;
    await focus();
    await render(createElement(EngineSetup, { instance: stored.find((row) => row.instanceId === "claude")!, signIn: true }));
    await settle();
    await clickEverySignIn();
    expectOneSignInWaiting();
  });

  it("Continue while Claude still installs and another AI is ready", async () => {
    codex = { state: "available", authenticated: false };
    const onDone = vi.fn();
    await render(createElement(Onboarding, { onDone }));
    await click(/^Continue$/);
    await installClaude();
    codex = { state: "available", authenticated: true };
    await settle(5000);
    await click(/^Continue$/);
    await render(createElement("div"));
    installed = true;
    await refreshInstances("passive");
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
    installed = true;
    failChecks = false;
    await click(/^Try again$/);
    await clickEverySignIn();
    expectOneSignInWaiting();
  });

  it("Settings > Connections install", async () => {
    await render(createElement(EngineRow, { instance: claude() }));
    await click(/^Install$/);
    installed = true;
    await refreshInstances("passive");
    await render(createElement(EngineRow, { instance: stored.find((row) => row.instanceId === "claude")! }));
    await settle();
    await clickEverySignIn();
    expectOneSignInWaiting();
  });

  it("model picker install", async () => {
    await render(createElement(EngineSetup, { instance: claude() }));
    await click(/^Open Install in Terminal$/);
    installed = true;
    await refreshInstances("passive");
    await render(createElement(EngineSetup, { instance: stored.find((row) => row.instanceId === "claude")! }));
    await settle();
    await clickEverySignIn();
    expectOneSignInWaiting();
  });
});
