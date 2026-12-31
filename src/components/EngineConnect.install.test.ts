import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AI_PROGRESS_MS } from "@/lib/ai-updates";
import { PRIMARY_BUTTON } from "@/lib/button-style";
import { resetFirstInstalls } from "@/lib/first-install";
import { I18nProvider, persistPreference } from "@/lib/i18n";
import type { InstanceInfo } from "@/state/store";
import type { FirstInstall } from "../../shared/provider-update";
import { EngineConnect } from "./EngineConnect";

const KINDS = [["claude", "claudeAgent", "Claude"], ["codex", "codex", "Codex"], ["antigravity", "antigravityAgent", "Gemini"],
  ["grok", "grokAgent", "Grok"], ["muse", "museAgent", "Meta Muse"]] as const;
let instances: InstanceInfo[];
let installs: Record<string, FirstInstall>;
let calls: string[];
/** The screen's own check of the AIs never ends. */
let hung = false;
let host: HTMLDivElement;
let root: Root;
const openEngineInstall = vi.fn(async () => "running");

const render = () => act(async () => root.render(createElement(I18nProvider, null,
  createElement(EngineConnect, { instances, onRefresh: async (mode?: false) => { calls.push("refresh"); if (hung && mode !== false) return never(); await render(); }, recheckOnFocus: false }))));
const row = (id = "claude") => host.querySelector(`[data-engine-connect="${id}"]`);
const press = (id = "claude") => act(async () => row(id)!.querySelector("button")!.click());
const button = (label: string) => [...host.querySelectorAll("button")].find((each) => each.textContent === label);
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(AI_PROGRESS_MS); });
const bar = (id = "claude") => row(id)!.querySelector('[role="progressbar"]');

function on(platform: string) {
  Object.assign(window, { ogb: { platform, systemVersion: "15.0", openEngineInstall, openEngineSignIn: vi.fn() } });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("localStorage", window.localStorage);
  persistPreference("en");
  on("win32");
  vi.spyOn(window, "matchMedia").mockReturnValue({ matches: false } as MediaQueryList);
  openEngineInstall.mockClear();
  resetFirstInstalls();
  installs = {};
  hung = false;
  calls = [];
  instances = KINDS.map(([instanceId, driverKind, displayName]) => ({
    instanceId, driverKind, displayName, snapshot: { state: "unavailable", cliMissing: true }, models: { default: "", options: [] },
    install: { command: { win32: `install-${instanceId}`, darwin: `install-${instanceId}` }, signInCommand: `${instanceId} login`, login: { args: ["login"] }, docsUrl: "https://example.com" },
  }));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") calls.push(url);
    if (init?.method === "DELETE") {
      calls.push("DELETE " + url);
      delete installs[KINDS.find(([id]) => url.includes("/" + id + "/"))![1]];
      return Response.json({ installs });
    }
    const kind = KINDS.find(([id]) => url === `/api/instances/${id}/install`)?.[1];
    if (kind) installs[kind] ??= { status: "installing", lines: [] };
    return Response.json(url === "/api/instances" ? { instances } : { installs });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.assign(window, { ogb: undefined });
});

const installed = (id: string) => {
  instances = instances.map((each) => each.instanceId === id ? { ...each, snapshot: { state: "available", authenticated: false } } : each);
};

it.each(KINDS)("installs %s in its own row, without a window, up to one highlighted Sign In", async (id, kind, name) => {
  await render();
  await press(id);
  expect(row(id)!.textContent).toBe(`Installing ${name}This can take a few minutes.Cancel`);
  expect(calls).toEqual([`/api/instances/${id}/install`]);
  installs[kind] = { status: "installing", stage: "download", percent: 42, lines: [] };
  await tick();
  expect(row(id)!.textContent).toContain("42%");
  expect(bar(id)!.getAttribute("aria-valuenow")).toBe("42");
  installs[kind] = { status: "installed", lines: [] };
  installed(id);
  await tick();
  expect(row(id)!.textContent).toBe(`${name}Installed. Sign in to finish.Sign In`);
  expect(row(id)!.querySelector("button")!.className).toContain(PRIMARY_BUTTON);
  expect(openEngineInstall).not.toHaveBeenCalled();
  expect(calls).toEqual([`/api/instances/${id}/install`, "refresh"]);
});

it("starts one install for two quick presses, and a second AI beside it in its own row", async () => {
  await render();
  await act(async () => { const first = row()!.querySelector("button")!; first.click(); first.click(); });
  expect(calls).toEqual(["/api/instances/claude/install"]);
  await tick();
  expect(row("codex")).toBeNull();
  await act(async () => button("Other AIs")!.click());
  await press("codex");
  await tick();
  expect(row()!.textContent).toContain("Installing Claude");
  expect(row("codex")!.textContent).toContain("Installing Codex");
  expect(row("grok")).toBeNull();
});

it("goes on while the card is closed and shows where it is on coming back", async () => {
  await render();
  await press();
  await act(async () => root.unmount());
  installs.claudeAgent = { status: "installing", stage: "download", percent: 70, lines: [] };
  await tick();
  root = createRoot(host);
  await render();
  expect(row()!.textContent).toContain("70%");
});

it("shows an install another screen started", async () => {
  installs.codex = { status: "installing", lines: [] };
  await render();
  await tick();
  expect(row("codex")!.textContent).toContain("Installing Codex");
  expect(row()).toBeNull();
});

it.each([
  ["offline", "There's no internet connection.", "Connect to the internet, then click Try Again."],
  ["space", "This computer has no space left.", "Free up some space, then click Try Again."],
  ["stopped", "The download stopped before it finished.", ""],
  [undefined, "Installing didn't finish.", ""],
] as const)("says why an install failed (%s), what to do next, and tries again", async (reason, line, next) => {
  await render();
  await press();
  installs.claudeAgent = { status: "failed", reason, lines: [] };
  await tick();
  expect(row()!.textContent).toBe(`Claude${line}Try Again${next}`);
  expect(row("codex")).not.toBeNull();
  delete installs.claudeAgent;
  await press();
  expect(row()!.textContent).toContain("Installing Claude");
});

it("shows the command and the installer's own last lines, live, and hides them again", async () => {
  await render();
  await press();
  await act(async () => button("Show Commands")!.click());
  installs.claudeAgent = { status: "installing", stage: "download", percent: 42, download: { version: "2.1.357", done: 141, total: 329 }, lines: ["Setting up"] };
  await tick();
  expect([...row()!.querySelectorAll("[data-install-lines] p")].map((line) => line.textContent))
    .toEqual(["> install-claude", "Downloading Claude 2.1.357: 141 MB of 329 MB", "Setting up", "_"]);
  await act(async () => button("Hide Commands")!.click());
  await tick();
  expect(host.querySelector("[data-install-lines]")).toBeNull();
});

it.each(["the server refuses", "the system refuses"])("opens the window only when %s to start the hidden install", async (who) => {
  await render();
  if (who === "the server refuses") vi.stubGlobal("fetch", async () => new Response("{}", { status: 404 }));
  await press();
  installs.claudeAgent = { status: "window", lines: [] };
  await tick();
  expect(openEngineInstall).toHaveBeenCalledExactlyOnceWith("claude");
  expect(row()!.textContent).toContain("Finish in the window that opened.");
});

it("goes on with the install that started when the answer to the press was cut short", async () => {
  await render();
  const whole = fetch;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const answer = await whole(url, init);
    return init?.method === "POST" ? new Response('{"installs":{"clau') : answer;
  });
  await press();
  await tick();
  expect(openEngineInstall).not.toHaveBeenCalled();
  expect(row()!.textContent).toBe("Installing ClaudeThis can take a few minutes.Cancel");
});

it("starts the sign-in by itself on a Mac", async () => {
  on("darwin");
  await render();
  await press();
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await tick();
  expect(calls).toEqual(["/api/instances/claude/install", "refresh", "DELETE /api/instances/claude/install", "/api/instances/claude/sign-in", "refresh"]);
  expect(openEngineInstall).not.toHaveBeenCalled();
});

const withGit = (git: FirstInstall) => vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
  if (init?.method === "POST") {
    calls.push(url);
    installs.git = git;
    const kind = KINDS.find(([id]) => url === `/api/instances/${id}/install`)?.[1];
    if (kind) installs[kind] = { status: "installing", lines: ["Setting up"] };
  }
  return Response.json(url === "/api/instances" ? { instances } : { installs });
});

it("installs Git beside Claude with the same press, says so, shows both commands and never holds Sign In", async () => {
  withGit({ status: "installing", lines: ["> Invoke-RestMethod git"] });
  await render();
  await press();
  await tick();
  expect(row()!.textContent).toBe("Installing ClaudeIncludes Git, a free tool Claude uses.Cancel");
  await act(async () => button("Show Commands")!.click());
  expect([...row()!.querySelectorAll("[data-install-lines] p")].map((line) => line.textContent))
    .toEqual(["> Invoke-RestMethod git", "> install-claude", "Setting up", "_"]);
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await tick();
  expect(row()!.querySelector("button")!.textContent).toBe("ClaudeInstalled. Sign in to finish.Sign In");
  expect(row()!.querySelector("button")!.className).toContain(PRIMARY_BUTTON);
  expect(row()!.textContent).toContain("Git is still installing. You don't need to wait.");
  // The other AIs are back at once: only Git is left.
  expect(row("codex")).not.toBeNull();
  installs.git = { status: "installed", lines: [] };
  await tick();
  // The output folds away.
  await tick();
  expect(row()!.textContent).toBe("ClaudeInstalled. Sign in to finish.Sign In");
  expect(calls).toEqual(["/api/instances/claude/install", "refresh"]);
});

it("installs the AI all the same when Git fails, and tries Git again alone", async () => {
  withGit({ status: "failed", lines: [] });
  await render();
  await press();
  await tick();
  expect(row()!.textContent).toBe("Installing ClaudeThis can take a few minutes.Cancel");
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await tick();
  expect(row()!.querySelector("button")!.textContent).toBe("ClaudeInstalled. Sign in to finish.Sign In");
  expect(row()!.textContent).toContain("Git wasn't installed. Claude works without it. Try Again");
  await act(async () => { const again = button("Try Again")!; again.click(); again.click(); });
  expect(calls).toEqual(["/api/instances/claude/install", "refresh", "/api/engine-installs"]);
});

it("shows Git in the row of the AI it came with, not under one that was there before", async () => {
  installed("claude");
  withGit({ status: "installing", lines: [] });
  await render();
  await press("codex");
  expect(row("codex")!.textContent).toBe("Installing CodexIncludes Git, a free tool Codex uses.Cancel");
  expect(row()!.textContent).not.toContain("Git");
});

it("starts the same hidden install from Show Commands and shows its lines", async () => {
  await render();
  await act(async () => button("Show Commands")!.click());
  const card = [...host.querySelectorAll("[data-engine-connect-commands] > div")].find((each) => each.textContent!.includes("install-claude"))!;
  await act(async () => [...card.querySelectorAll("button")].find((each) => each.textContent === "Install")!.click());
  await tick();
  expect(calls).toEqual(["/api/instances/claude/install"]);
  expect(row()!.querySelector("[data-install-lines]")!.textContent).toContain("install-claude");
  expect(openEngineInstall).not.toHaveBeenCalled();
});

/** Lets a request through to the made-up server only as `how` says. */
const network = (how: (url: string, init: RequestInit | undefined, server: () => Promise<Response>) => Promise<Response>) => {
  const server = fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => how(url, init, () => server(url, init)));
  return () => vi.stubGlobal("fetch", server);
};
const never = () => new Promise<Response>(() => {});
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

it("ends an install with Cancel, says so only by offering Install again, and starts a new one", async () => {
  await render();
  await press();
  let end = () => {};
  const restore = network((_url, init, server) => init?.method === "DELETE" ? new Promise((resolve) => { end = () => resolve(server()); }) : server());
  await act(async () => { const cancel = button("Cancel")!; cancel.click(); cancel.click(); });
  // Not free before the installer has ended.
  expect(button("Cancel")!.disabled).toBe(true);
  await press();
  await act(async () => end());
  expect(calls).toEqual(["/api/instances/claude/install", "DELETE /api/instances/claude/install", "refresh"]);
  expect(row()!.textContent).not.toContain("Installing");
  expect(row()!.textContent).toContain("Install");
  restore();
  await press();
  expect(row()!.textContent).toContain("Installing Claude");
});

it.each([
  ["the check of the AIs", "before"], ["the check of the AIs", "after"], ["the handover to the sign-in", "before"], ["the handover to the sign-in", "after"],
])("starts no sign-in when Cancel is pressed during %s and that answers %s Cancel does", async (step, order) => {
  on("darwin");
  await render();
  await press();
  const out: (() => void)[] = [];
  network((url, init, server) => init?.method === "DELETE" || (step === "the check of the AIs" && url === "/api/instances")
    ? new Promise((resolve) => { out.push(() => resolve(server())); }) : server());
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await tick();
  expect(out).toHaveLength(1);
  await act(async () => button("Cancel")!.click());
  expect(out).toHaveLength(2);
  if (order === "after") out.reverse();
  while (out.length) await act(async () => out.shift()!());
  expect(calls.filter((call) => call.endsWith("/sign-in"))).toEqual([]);
  expect(row()!.textContent).toMatch(/^ClaudeSign In/);
});

it("asks what is running after a lost answer to the press, and never opens a second installer", async () => {
  await render();
  const restore = network(async (_url, init, server) => {
    const answer = await server();
    if (init?.method === "POST") throw new TypeError("lost");
    return answer;
  });
  await press();
  restore();
  await tick();
  expect(row()!.textContent).toContain("Installing Claude");
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await tick();
  expect(row()!.textContent).toContain("Sign In");
  expect(openEngineInstall).not.toHaveBeenCalled();
});

it("offers Try Again when the press never arrived", async () => {
  await render();
  const restore = network((_url, init, server) => init?.method === "POST" ? Promise.reject(new TypeError("lost")) : server());
  await press();
  restore();
  await tick();
  expect(row()!.textContent).toContain("Try Again");
  expect(openEngineInstall).not.toHaveBeenCalled();
});

it.each(["the press", "the progress", "the check after it", "the list after it"])("goes on when nobody answers %s", async (what) => {
  await render();
  let hold = true;
  const held = (url: string, init?: RequestInit) => what === "the press" ? init?.method === "POST" : what === "the progress" ? url === "/api/engine-installs" : url === "/api/instances";
  network((url, init, server) => {
    if (!hold || !held(url, init)) return server();
    hold = false;
    void server();
    return never();
  });
  hung = what === "the check after it";
  hold = !hung;
  await press();
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await pass(30_000);
  expect(row()!.textContent).toBe("ClaudeInstalled. Sign in to finish.Sign In");
});

it("does not judge a new install by an answer to an older question", async () => {
  await render();
  await press();
  let answer = () => {};
  const old = Response.json({ installs: { claudeAgent: { status: "installing", lines: [] } } });
  const restore = network((url, _init, server) => url === "/api/engine-installs" ? new Promise((resolve) => { answer = () => resolve(old); }) : server());
  await tick();
  await act(async () => button("Other AIs")!.click());
  await press("codex");
  await act(async () => answer());
  restore();
  expect(row("codex")!.textContent).toContain("Installing Codex");
});

it("checks an installed AI again until it answers, and never leaves it Unavailable", async () => {
  await render();
  await press();
  installs.claudeAgent = { status: "installed", lines: [] };
  instances = instances.map((each) => each.instanceId === "claude" ? { ...each, snapshot: { state: "unavailable", cliMissing: false } } : each);
  await pass(60_000);
  expect(row()!.textContent).toBe("Installing ClaudeThis can take a few minutes.Cancel");
  installed("claude");
  await pass(5000);
  expect(row()!.textContent).toBe("ClaudeInstalled. Sign in to finish.Sign In");
});

it("offers Try Again when the checks never see the AI that was installed", async () => {
  await render();
  await press();
  installs.claudeAgent = { status: "installed", lines: ["Setting up"] };
  instances = instances.map((each) => each.instanceId === "claude" ? { ...each, snapshot: { state: "unavailable", cliMissing: false } } : each);
  await pass(140_000);
  expect(row()!.textContent).toBe("Installing ClaudeThis can take a few minutes.Cancel");
  await pass(30_000);
  expect(row()!.textContent).toBe("ClaudeInstalling didn't finish.Try Again");
  await act(async () => button("Show Commands")!.click());
  expect([...host.querySelectorAll("[data-install-lines] p")].map((line) => line.textContent)).toContain("Setting up");
});

it("goes on for as long as no check answers", async () => {
  await render();
  await press();
  installs.claudeAgent = { status: "installed", lines: [] };
  instances = instances.map((each) => each.instanceId === "claude" ? { ...each, snapshot: { state: "unavailable", cliMissing: false } } : each);
  network((url, _init, server) => url === "/api/instances" ? never() : server());
  await pass(900_000);
  expect(row()!.textContent).toContain("Installing Claude");
});

it.each([
  ["is there", true, "Sign In"],
  ["is not", false, "Try Again"],
])("shows what is true when Wink restarted and the AI %s", async (_name, there, shown) => {
  await render();
  await press();
  installs = {};
  if (there) installed("claude");
  await tick();
  expect(row()!.textContent).toContain(shown);
});

it.each(["still runs", "ended while no window was open"])("starts the sign-in once in a new window on a Mac when the install %s", async (when) => {
  on("darwin");
  installs.claudeAgent = { status: when === "still runs" ? "installing" : "installed", lines: [], signIn: "claude" };
  if (when !== "still runs") installed("claude");
  await render();
  installs.claudeAgent = { status: "installed", lines: [], signIn: "claude" };
  installed("claude");
  await tick();
  const signIns = () => calls.filter((call) => call.endsWith("/sign-in"));
  expect(signIns()).toHaveLength(1);
  await act(async () => root.unmount());
  resetFirstInstalls();
  root = createRoot(host);
  await render();
  await tick();
  expect(signIns()).toHaveLength(1);
});

it("keeps Git's Try Again under the AI that works when the other one failed", async () => {
  withGit({ status: "failed", reason: "space", lines: [] });
  await render();
  await press();
  await tick();
  installs.claudeAgent = { status: "failed", lines: [] };
  await tick();
  await press("codex");
  await tick();
  installs = { codex: { status: "installed", lines: [] }, git: installs.git! };
  installed("codex");
  await tick();
  expect(row("codex")!.textContent).toContain("This computer has no space left. Git wasn't installed. Codex works without it. Try Again");
  withGit({ status: "installed", lines: [] });
  await act(async () => [...row("codex")!.querySelectorAll("button")].find((each) => each.textContent === "Try Again")!.click());
  expect(row("codex")!.textContent).not.toContain("Git");
});

it("keeps the command to copy and the guide of an AI whose install failed, beside the reason", async () => {
  await render();
  await press();
  installs.claudeAgent = { status: "failed", reason: "blocked", lines: ["blocked"] };
  await tick();
  await act(async () => button("Show Commands")!.click());
  const card = [...host.querySelectorAll("[data-engine-connect-commands] > div")].find((each) => each.textContent!.includes("install-claude"))!;
  expect(card.querySelector('[aria-label="Copy Command"]')).not.toBeNull();
  expect(card.querySelector("a")!.href).toBe("https://example.com/");
  // The row above has the one Try Again.
  expect([...card.querySelectorAll("button")].map((each) => each.textContent)).toEqual(["Copy"]);
  expect(row()!.textContent).toContain("Try Again");
});

it("shows Git's output for as long as only Git installs", async () => {
  withGit({ status: "installing", lines: ["> Invoke-WebRequest git"] });
  await render();
  await press();
  await act(async () => button("Show Commands")!.click());
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await tick();
  const shown = () => [...row()!.querySelectorAll("[data-install-lines]")].some((each) => each.textContent!.includes("Invoke-WebRequest git") && !each.closest("[inert], [aria-hidden=true]"));
  expect(shown()).toBe(true);
  installs.git = { status: "failed", reason: "space", lines: ["no space", "> Invoke-WebRequest git"] };
  await tick();
  expect(shown()).toBe(true);
});

it("drops Git's failure when Git came from elsewhere", async () => {
  withGit({ status: "failed", lines: [] });
  await render();
  await press();
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await tick();
  expect(row()!.textContent).toContain("Git wasn't installed");
  installs.git = { status: "installed", lines: [] };
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(row()!.textContent).not.toContain("Git");
});

/** From here on a press installs Claude alone. */
const gitIsThere = () => vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
  if (init?.method === "POST") installs.claudeAgent = { status: "installing", lines: [] };
  return Response.json(url === "/api/instances" ? { instances } : { installs });
});

it("never says that Git wasn't installed after a Cancel that came when Git was just done", async () => {
  withGit({ status: "installing", lines: [] });
  await render();
  await press();
  await tick();
  // Git's record is gone at once, Claude's installer takes a moment to end.
  let end = () => {};
  const restore = network((_url, init, server) => {
    if (init?.method !== "DELETE") return server();
    delete installs.git;
    return new Promise((resolve) => { end = () => { delete installs.claudeAgent; resolve(Response.json({ installs })); }; });
  });
  await act(async () => button("Cancel")!.click());
  await tick();
  await act(async () => end());
  restore();
  gitIsThere();
  await press();
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await tick();
  expect(row()!.textContent).toBe("ClaudeInstalled. Sign in to finish.Sign In");
});

it("drops Git's failure with the next install when the server no longer knows of one", async () => {
  withGit({ status: "failed", lines: [] });
  await render();
  await press();
  await tick();
  installs = {};
  await tick();
  gitIsThere();
  await press();
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await tick();
  expect(row()!.textContent).toBe("ClaudeInstalled. Sign in to finish.Sign In");
});

it("keeps Git's failure when the answer to the next press was cut short", async () => {
  withGit({ status: "failed", lines: [] });
  await render();
  await press();
  installs.claudeAgent = { status: "failed", lines: [] };
  await tick();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") { installs.claudeAgent = { status: "installing", lines: [] }; return new Response('{"installs":{"clau'); }
    return Response.json(url === "/api/instances" ? { instances } : { installs });
  });
  await press();
  installs.claudeAgent = { status: "installed", lines: [] };
  installed("claude");
  await tick();
  expect(row()!.textContent).toContain("Git wasn't installed. Claude works without it. Try Again");
});
