import { setTestViewport } from "@/components/ProfileFields.test-dom.ts";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { harnessToken, spawnHarness, stopHarness } from "../server/testing/harness-auth";
import { freePortBlock } from "../server/testing/ports";
import { createFixtureHome } from "../server/testing/test-home";
import { forgetFirstInstall } from "@/lib/first-install";
import { applyLocale } from "@/lib/i18n";
import type { Bot, InstanceInfo } from "@/state/store";
import App from "./App";

const transport = fetch.bind(globalThis);
const point = vi.fn();
const dialog = '[aria-labelledby="onboarding-title"]';
const nameBox = () => document.querySelector<HTMLInputElement>("#create-bot-name");
const composer = () => document.querySelector<HTMLTextAreaElement>("main textarea[data-orbit-composer]");
const page = () => document.querySelector("[data-start-card]:not([data-leaving])");
const step = () => document.querySelector("[data-start-step]");
const present = (selector: string) => Boolean(document.querySelector(selector));
const words = (selector: string) => document.querySelector(selector)?.textContent?.trim() ?? "";
const lines = ["Make me something.", "Use Wink on my phone.", "Start multiplayer.", "Watch two bots team up.", "Switch AI model.", "Screenshot and ask."];
const korean = ["뭐 하나 만들어 주세요.", "폰에서도 Wink 쓸래요.", "멀티플레이 시작해요.", "봇 둘이 같이 일하는 거 볼래요.", "AI 모델 바꿀래요.", "화면 찍어서 물어볼래요."];

let child: ChildProcess;
let origin: string;
let token: string;
let launcher: string;
let auth: string;
let host: HTMLElement;
let root: Root | undefined;
let instances: InstanceInfo[];
let missing: InstanceInfo[];
let list: (() => Promise<Response>) | undefined;
let installed: boolean;
let signingIn: boolean;
let room: object;
let sent: { text: string; threadId: string }[];
let requests: string[];
const streams = new Set<Stream>();
let sequence = 0;

class Stream {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  constructor() { streams.add(this); }
  close() { streams.delete(this); }
}

const pending = new Set<Promise<Response>>();
function wink(path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  headers.set("authorization", `Bearer ${token}`);
  headers.set("content-type", "application/json");
  const request = transport(origin + path, { ...init, headers }).then(async (res) => {
    await res.clone().arrayBuffer();
    return res;
  });
  pending.add(request);
  const done = () => pending.delete(request);
  void request.then(done, done);
  return request;
}
async function read(path: string) {
  const reply = await wink(path);
  if (!reply.ok) throw new Error(`${path} returned ${reply.status}`);
  return reply.json();
}
const bots = async (): Promise<Bot[]> => (await read("/api/bots?messages=200")).bots;
const probe = async (): Promise<InstanceInfo[]> => (await read("/api/instances?refresh=1")).instances;

beforeAll(async () => {
  const home = createFixtureHome("skip-");
  const bin = join(home, "bin");
  mkdirSync(bin);
  launcher = join(bin, "claude.cmd");
  auth = join(home, "signed-in.json");
  // Only Install puts the shim on the isolated PATH. The server probes and runs the real test CLI.
  const fake = pathToFileURL(resolve("server/testing/fake-claude-cli.ts")).href;
  writeFileSync(join(bin, "stand-in.mjs"), `process.env.FAKE_CLAUDE_AUTH = "out";
process.env.FAKE_CLAUDE_AUTH_FILE = ${JSON.stringify(auth)};
await import(${JSON.stringify(fake)});`);
  const port = await freePortBlock([0, 1]);
  origin = `http://127.0.0.1:${port}`;
  child = spawnHarness(process.execPath, [resolve("server/index.ts")], {
    cwd: home,
    env: {
      ORBIT_REMOTE_AUTO: "0", ORBIT_RELAY: "0", ORBIT_NO_WSL: "1",
      HOME: home, USERPROFILE: home, PATH: bin, ProgramFiles: home, OMB_PORT: String(port),
      ...Object.fromEntries(["SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT"].map((key) => [key, process.env[key]])),
    },
  });
  child.stdout?.resume();
  let errors = "";
  child.stderr?.on("data", (chunk) => { errors += String(chunk); });
  token = await harnessToken(origin);
  if (!token) throw new Error(errors.slice(-1000));
  await vi.waitFor(async () => expect((await wink("/api/health")).ok).toBe(true), { timeout: 15_000 });
  missing = await probe();
  expect(missing.some((row) => row.snapshot.state === "available")).toBe(false);
  expect(missing.some((row) => row.instanceId === "claude" && row.snapshot.cliMissing)).toBe(true);
});
afterAll(async () => { await stopHarness(child); });

async function install() {
  writeFileSync(launcher, '@node "%~dp0\\stand-in.mjs" %*\r\n');
  installed = true;
  instances = await probe();
  const row = instances.find((each) => each.instanceId === "claude");
  expect(row?.snapshot.state).toBe("available");
  expect(row?.snapshot.authenticated).toBe(false);
}

async function connect() {
  writeFileSync(auth, JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" }));
  instances = await probe();
  expect(instances.find((each) => each.instanceId === "claude")?.snapshot.authenticated).toBe(true);
  signingIn = false;
  await announce({ kind: "instances", instances });
}

const announce = (frame: object) => act(async () => {
  const event = { data: JSON.stringify(frame), lastEventId: `s:${++sequence}` };
  for (const stream of streams) stream.onmessage?.(event);
});
const actions = (suffix: string) => requests.filter((each) => each.startsWith("POST ") && each.endsWith(suffix));
const messages = () => sent.map((row) => row.text);

async function serve(path: string, init?: RequestInit) {
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) : {};
  const json = Response.json.bind(Response);
  requests.push(`${method} ${path}`);
  if (path === "/api/instances/claude/install" && method === "POST") {
    await install();
    return json({ installs: { claudeAgent: { status: "installing", lines: [] } } });
  }
  if (path === "/api/engine-installs") return json({ installs: actions("/install").length && installed ? { claudeAgent: { status: "installed", lines: [] } } : {} });
  if (path === "/api/instances/claude/sign-in") {
    signingIn = method === "POST";
    return json({ ok: true });
  }
  if (path.split("?")[0] === "/api/instances") {
    if (list) return list();
    return json({ instances: instances.map((row) => row.instanceId === "claude" && signingIn ? { ...row, loginState: "pending" } : row) });
  }
  if (method === "POST" && path.endsWith("/messages")) sent.push({ text: body.text, threadId: body.threadId });
  if (/^\/api\/bots(?:\?|$|\/[\w-]+(?:$|\/messages$))/.test(path) || path.startsWith("/api/about-you") || path === "/api/config") return wink(path, init);
  if (path === "/api/bot-trash") return json({ bots: [] });
  if (path === "/api/analytics") return json({ enabled: false, chosen: true });
  if (path.startsWith("/api/phone-relay")) return json({ available: true, configured: true, base: "wink.test", enabled: true, state: "connected", host: "pc.wink.test", relayRttMs: 12 });
  if (path === "/api/google-account") return json({ connected: false });
  if (path === "/api/phone/devices") return json({ phones: [], paired: null });
  if (path === "/api/phone/pairing") return json({ id: "code", url: "https://pc.wink.test/pair#k=1", code: "123451", expiresAt: Date.now() + 120_000, remainingMs: 120_000 });
  if (path === "/api/groups") {
    room = { name: body.name, memberIds: body.memberIds, ...body.setup, id: "room", threadId: "thread-room", unread: false, messages: [], createdAt: Date.now() };
    return json({ group: room });
  }
  if (path.endsWith("/share")) return json({ code: "invite", group: { ...room, hosted: { roomId: "host" } } });
  if (path.endsWith("/guest-link")) return json({ on: true, open: true, url: "https://wink.test/r/1", madeAt: 1, guests: [] });
  return json({ ok: true });
}

beforeEach(() => {
  for (const key of ["history", "localStorage", "sessionStorage", "ResizeObserver", "IntersectionObserver", "HTMLTextAreaElement", "HTMLMediaElement", "HTMLAnchorElement", "HTMLDivElement", "HTMLImageElement", "HTMLCanvasElement", "SVGElement", "Image", "CSS"] as const) vi.stubGlobal(key, window[key]);
  localStorage.clear();
  sessionStorage.clear();
  applyLocale("en");
  setTestViewport(1440, 900);
  host = document.body.appendChild(document.createElement("div"));
  instances = missing;
  list = undefined;
  sent = [];
  requests = [];
  installed = signingIn = false;
  point.mockClear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.assign(window, { ogb: { platform: "win32", openEngineInstall: vi.fn(), pointAt: point } });
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", serve);
  vi.spyOn(window, "fetch").mockImplementation((url, init) => serve(String(url), init));
  vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const bot of await bots()) await wink(`/api/bots/${bot.id}`, { method: "DELETE" });
  if (installed) {
    forgetFirstInstall("claudeAgent");
    rmSync(launcher, { force: true });
    rmSync(auth, { force: true });
    missing = await probe();
  }
});

const settle = () => act(async () => {
  await vi.dynamicImportSettled();
  while (pending.size) await Promise.allSettled(pending);
});
const until = (check: () => void | Promise<void>, timeout = 3000) => vi.waitFor(async () => {
  await act(async () => {});
  await check();
}, { timeout });
const button = (label: string, within = "body") => [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].find((each) =>
  !each.disabled && !each.closest("[hidden], [inert]") && (each.textContent?.trim() === label || each.getAttribute("aria-label") === label));
async function click(label: string, within = "body") {
  await until(() => expect(Boolean(button(label, within)), `Looking for "${label}" in ${words(within).slice(0, 180)}`).toBe(true));
  await act(async () => button(label, within)!.click());
  await settle();
}
const fill = (field: HTMLInputElement | HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});

async function open(view = App) {
  root = createRoot(host);
  await act(async () => root!.render(createElement(view)));
  await act(async () => { for (const stream of streams) stream.onopen?.(); });
  await announce({ kind: "hello", resumed: false });
  await settle();
}
async function setup(ko = false) {
  await open();
  if (ko) await click("한국어", dialog);
  const go = ko ? "계속" : "Continue";
  const add = ko ? "AI를 연결하세요" : "Connect an AI";
  await click(installed ? go : add, dialog);
}
async function skip(ko = false) {
  await setup(ko);
  await click(ko ? "지금은 건너뛰기" : "Skip for now", dialog);
}
async function nameBot(name = "Nova", ko = false) {
  await until(() => expect(Boolean(nameBox()), words("body").slice(-320)).toBe(true));
  await fill(nameBox()!, name);
  await click(ko ? "대화 시작" : "Start chatting", '[aria-labelledby="create-bot-title"]');
  await until(() => expect(present('[aria-labelledby="create-bot-title"]')).toBe(false));
}
async function six(ko = false, last?: string) {
  await until(() => expect(page()?.querySelector("h2")?.textContent).toBe(ko ? "말만 하세요. 제가 할게요." : "Say one. I'll do it."));
  expect([...page()!.querySelectorAll("[data-start-line] > span")].map((el) => el.textContent)).toEqual(last ? [...lines.slice(0, 5), last] : ko ? korean : lines);
  expect(present(dialog)).toBe(false);
  expect(Boolean(composer())).toBe(true);
}
async function start(ko = false) {
  await skip(ko);
  const finish = ko ? "Wink 열기" : "Open Wink";
  if (button(finish, dialog)) await click(finish, dialog);
  await until(() => expect(Boolean(nameBox() || page() || words("main h1"))).toBe(true));
  if (!page()) {
    expect(Boolean(nameBox()), `After Skip, Wink shows "${words("main h1")}"`).toBe(true);
    await nameBot("Nova", ko);
  }
  await six(ko);
  calm();
}
async function press(text: string) {
  const line = [...document.querySelectorAll<HTMLButtonElement>("[data-start-line]")].find((each) => each.querySelector("span")?.textContent === text);
  expect(Boolean(line), text).toBe(true);
  await act(async () => line!.click());
  await settle();
}

it("waits for an explicit Skip on a PC with no AI", async () => {
  await setup();
  expect(Boolean(button("Skip for now", dialog))).toBe(true);
  expect(words(`${dialog} h1`)).toBe("Connect an AI");
  expect(Boolean(nameBox() || page())).toBe(false);
  expect((await bots()).length).toBe(0);
});

async function connectedSetup() {
  await install();
  await setup();
  const sign = document.querySelector<HTMLButtonElement>(`${dialog} [data-sign-in]`);
  expect(sign?.textContent).toContain("Claude");
  await act(async () => sign!.click());
  expect(signingIn).toBe(true);
  await connect();
  await click("Continue", dialog);
  await click("Open Wink", dialog);
  await nameBot();
  await six();
}

it("lets someone sign in during setup, name a bot and start immediately", async () => {
  await connectedSetup();
  await press(lines[0]);
  await delivered(lines[0]);
  expect(Boolean(step()?.textContent?.includes("Which AI"))).toBe(false);
});

it("offers the same finish and first bot after Skip, with nothing installed", async () => {
  await skip();
  expect(button("Open Wink", dialog)?.textContent ?? words("main h1")).toBe("Open Wink");
  await click("Open Wink", dialog);
  await nameBot();
  await six();
  calm();
  expect(actions("/sign-in")).toEqual([]);
  expect(actions("/install")).toEqual([]);
  expect(messages()).toEqual([]);
});

const calm = () => {
  const notices = [...document.querySelectorAll('main [role="alert"], main [role="alertdialog"], main [data-sign-in-card], main [data-chat-notice]')];
  expect(notices.map((node) => node.textContent?.trim()).filter(Boolean)).toEqual([]);
  expect(words("main")).not.toMatch(/WARNING|CAUTION|경고|주의[! :]|Sign in, then send your message again/);
};
async function choose(ko = false) {
  await until(() => expect(step()?.textContent).toContain(ko ? "쓰시는 AI를 골라 주세요." : "Which AI do you use?"));
  calm();
  expect(Boolean(button("Claude", "[data-start-step]"))).toBe(true);
  expect(Boolean(button("ChatGPT", "[data-start-step]"))).toBe(true);
  expect(messages()).toEqual([]);
  expect(actions("/api/groups")).toEqual([]);
  expect(point.mock.calls.length).toBe(0);
}
async function allow(ko = false) {
  await choose(ko);
  await click("Claude", "[data-start-step]");
  if (!installed) {
    await click(ko ? "설치" : "Install", "[data-start-step]");
    await until(() => expect(Boolean(button(ko ? "허용" : "Allow", "[data-start-step]"))).toBe(true), 6000);
    expect(actions("/install")).toEqual(["POST /api/instances/claude/install"]);
  }
  expect(step()?.textContent).toContain(ko ? "Wink에서 Claude 요금제를 쓸까요?" : "Use your Claude plan in Wink?");
  calm();
  await click(ko ? "허용" : "Allow", "[data-start-step]");
  expect(signingIn).toBe(true);
  expect(messages()).toEqual([]);
  expect(actions("/api/groups")).toEqual([]);
  expect(point.mock.calls.length).toBe(0);
  await connect();
}
async function delivered(text: string, name = "Nova") {
  await until(async () => {
    const bot = (await bots()).find((each) => each.name === name);
    expect(bot?.messages.filter((row) => row.role === "user").map((row) => row.text)).toEqual([text]);
    expect(bot?.messages.some((row) => row.role === "bot" && row.kind === "text")).toBe(true);
    expect(sent).toEqual([{ text, threadId: bot?.threadId }]);
  }, 8000);
  await settle();
  expect(messages()).toEqual([text]);
}

it.each(["en", "ko"])("installs from the first line, then answers it once in %s", async (locale) => {
  const ko = locale === "ko";
  const text = ko ? korean[0] : lines[0];
  await start(ko);
  await press(text);
  await allow(ko);
  await delivered(text);
});

it("keeps a signed-out account quiet until the first line, then skips installation", async () => {
  await install();
  await start();
  calm();
  expect(actions("/sign-in")).toEqual([]);
  await press(lines[0]);
  await allow();
  await delivered(lines[0]);
  expect(actions("/install")).toEqual([]);
  expect(actions("/sign-in").length).toBe(1);
});

it("waits for sign-in to let two bots play, then opens one game", async () => {
  await start();
  await press(lines[3]);
  await allow();
  await until(() => expect(words("main")).toContain("Bot duo"));
  expect(actions("/api/groups").length).toBe(1);
  expect(actions("/guest-link")).toEqual([]);
});

it("starts pointing once after sign-in without another press", async () => {
  await install();
  await start();
  await press(lines[5]);
  await allow();
  await until(() => expect(point.mock.calls.length).toBe(1));
  expect(step()?.textContent).toContain("I step aside. You point.");
  expect(messages()).toEqual([]);
});

function noAI() {
  expect(actions("/install")).toEqual([]);
  expect(actions("/sign-in")).toEqual([]);
  expect(messages()).toEqual([]);
  expect(words("main")).not.toContain("Which AI do you use?");
  calm();
}

it("shows the phone code without an AI", async () => {
  await start();
  await press(lines[1]);
  await until(() => expect(words("[data-pairing-code]")).toBe("123451"));
  noAI();
});

it("makes a friend's invite without an AI", async () => {
  await start();
  await press(lines[2]);
  await until(() => expect(actions("/guest-link").length).toBe(1));
  await until(() => expect(words("main")).toContain("New group"));
  expect(actions("/api/groups").length).toBe(1);
  noAI();
});

it("opens the model choices without starting an install or sign-in", async () => {
  await start();
  await press(lines[4]);
  await until(() => expect(present('[role="dialog"][aria-label="Choose model"]') || Boolean(button("ChatGPT", "[data-start-step]"))).toBe(true));
  expect(actions("/install").length + actions("/sign-in").length).toBe(0);
  calm();
});

it.each([0, 5])("cancels midway and resumes only the next press, line %i", async (index) => {
  await install();
  await start();
  await press(lines[0]);
  await choose();
  await click("Claude", "[data-start-step]");
  await click("Cancel", "[data-start-step]");
  await click("Menu");
  await six();
  await press(lines[index]);
  await allow();
  if (index === 0) await delivered(lines[0]);
  else {
    await until(() => expect(point.mock.calls.length).toBe(1));
    expect(messages()).toEqual([]);
  }
  expect(actions("/sign-in").length).toBe(1);
});

async function write(text: string) {
  await until(() => expect(Boolean(composer())).toBe(true));
  await fill(composer()!, text);
  expect(composer()?.value).toBe(text);
  await click("Send message", "main");
}

it("keeps a handwritten message through connecting and delivers the exact text once", async () => {
  await start();
  const draft = "Plan a picnic for three. 김밥도 챙겨요.";
  await write(draft);
  await allow();
  await delivered(draft);
});

async function anotherBot() {
  await click("New or share");
  await click("New bot", "[data-new-menu]");
  await nameBot("Luna");
  await until(() => expect(words("main")).toContain("Luna"));
}

it("lets New bot name another bot after Skip without a detour through Settings", async () => {
  await start();
  await anotherBot();
  expect((await bots()).map((bot) => bot.name).sort()).toEqual(["Luna", "Nova"]);
  expect(present("#app-settings-title")).toBe(false);
  noAI();
});

it("connects in the second chat without sending the first chat's cancelled request", async () => {
  await install();
  await start();
  await press(lines[0]);
  await choose();
  await click("Claude", "[data-start-step]");
  await click("Cancel", "[data-start-step]");
  await anotherBot();
  const note = "Only for Luna";
  await write(note);
  await allow();
  await delivered(note, "Luna");
  expect((await bots()).find((each) => each.name === "Nova")?.messages.length).toBe(0);
});

it("accepts a connection made in Settings without asking again in chat", async () => {
  await install();
  await start();
  await click("App settings");
  await click("Connections", '[aria-labelledby="app-settings-title"]');
  await click("Sign In", '[data-engine-row="claude"]');
  expect(signingIn).toBe(true);
  await connect();
  await click("Close Settings", '[aria-labelledby="app-settings-title"]');
  await until(() => expect(present('[aria-labelledby="app-settings-title"]')).toBe(false));
  await six();
  await press(lines[0]);
  await delivered(lines[0]);
  expect(actions("/sign-in").length).toBe(1);
  calm();
});
it("waits for the first AI list before the person can move past Welcome", async () => {
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  list = async () => { await gate; return Response.json({ instances }); };
  await open();
  expect(words(dialog)).toContain("Checking your computer");
  expect(Boolean(button("Skip for now", dialog) || nameBox() || page())).toBe(false);
  await act(async () => release());
  await click("Connect an AI", dialog);
  expect(Boolean(button("Skip for now", dialog))).toBe(true);
});

it("allows another check when the AI list failed and does not assume Skip", async () => {
  list = async () => Response.json({}, { status: 503 });
  await open();
  expect(words(dialog)).toContain("Wink is still getting ready");
  expect(Boolean(nameBox() || page())).toBe(false);
  list = undefined;
  await click("Try again", dialog);
  await click("Connect an AI", dialog);
  expect(Boolean(button("Skip for now", dialog))).toBe(true);
});

it.each(["late", "failed"])("holds the first press if the AI list is %s when Wink reopens", async (state) => {
  await start();
  await act(async () => root!.unmount());
  sessionStorage.clear();
  let release!: () => void;
  const gate = new Promise<void>((done) => { release = done; });
  let asked = false;
  list = async () => {
    asked = true;
    if (state === "failed") return Response.json({}, { status: 503 });
    await gate;
    return Response.json({ instances });
  };
  await open();
  await six();
  await until(() => expect(asked).toBe(true));
  await press(lines[0]);
  expect(messages()).toEqual([]);
  expect(actions("/install")).toEqual([]);
  list = undefined;
  await act(async () => release());
  if (state === "failed") await announce({ kind: "instances", instances });
  await choose();
});

it("keeps the six lines and connection choices usable at phone width", async () => {
  setTestViewport(390, 844);
  await start();
  await press(lines[0]);
  await choose();
  await click("Claude", "[data-start-step]");
  expect(Boolean(button("Install", "[data-start-step]"))).toBe(true);
  expect(Boolean(button("Cancel", "[data-start-step]"))).toBe(true);
  calm();
});

async function existing(name = "Dawn") {
  const created = await wink("/api/bots", { method: "POST", body: JSON.stringify({ name }) });
  expect(created.ok).toBe(true);
}

it.each(["phone", "second window"])("keeps a %s of a PC with no AI on its connection screen", async (device) => {
  await existing();
  Object.assign(window, { ogb: undefined });
  if (device === "phone") {
    setTestViewport(390, 844);
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Mobile/15E148");
  }
  await open();
  await until(() => expect(words("main h1"), words("body").slice(-320)).toBe("Connect an AI"));
  await until(() => expect(present(dialog)).toBe(false));
  expect(Boolean(nameBox() || page())).toBe(false);
  if (device === "phone") {
    expect(words("main")).toContain("on your PC");
    expect(present("main [data-engine-connect] button")).toBe(false);
  } else expect(words("main")).toContain("Install");
  expect(actions("/install")).toEqual([]);
  expect((await bots()).map((bot) => bot.name)).toEqual(["Dawn"]);
});

it("keeps existing bots and offers reconnection when the last AI disappears", async () => {
  await connectedSetup();
  await announce({ kind: "instances", instances: missing });
  await until(() => expect(words("main h1")).toBe("Connect an AI"));
  expect(words("main")).toContain("Install");
  expect(Boolean(nameBox() || page())).toBe(false);
  expect((await bots()).map((bot) => bot.name)).toEqual(["Nova"]);
  await announce({ kind: "instances", instances });
  await six();
});

it("sends a typed message straight through when an AI was already connected", async () => {
  await install();
  await connect();
  await setup();
  await click("Open Wink", dialog);
  await nameBot();
  await six();
  const text = "Bring blue bunting.";
  await write(text);
  await delivered(text);
  expect(actions("/sign-in")).toEqual([]);
  expect(actions("/install")).toEqual([]);
});

it("resumes a returning user's first line after a sign-in in a second window", async () => {
  await existing();
  await install();
  Object.assign(window, { ogb: undefined });
  await open();
  await six(false, "Ask about a photo.");
  await press(lines[0]);
  await allow();
  await delivered(lines[0], "Dawn");
  expect(actions("/install")).toEqual([]);
});

it("does not replay a cancelled browser sign-in over the phone code", async () => {
  await install();
  await start();
  await press(lines[0]);
  await choose();
  await click("Claude", "[data-start-step]");
  await click("Allow", "[data-start-step]");
  expect(signingIn).toBe(true);
  await click("Cancel", "[data-sign-in-open]");
  expect(signingIn).toBe(false);
  await click("Menu");
  await six();
  await press(lines[1]);
  await until(() => expect(words("[data-pairing-code]")).toBe("123451"));
  await connect();
  await settle();
  expect(words("[data-pairing-code]")).toBe("123451");
  expect(messages()).toEqual([]);
});

it("keeps a handwritten draft available when the person backs out of connecting", async () => {
  await install();
  await start();
  const note = "Please keep this draft. 주말 계획.";
  await write(note);
  await choose();
  await click("Claude", "[data-start-step]");
  await click("Cancel", "[data-start-step]");
  expect(messages()).toEqual([]);
  expect(composer()?.value === note || words("main").includes(note)).toBe(true);
});

it("keeps the same bot and the six lines across restarting Wink after Skip", async () => {
  await start();
  const first = await bots();
  expect(first.map((bot) => bot.name)).toEqual(["Nova"]);
  await act(async () => root!.unmount());
  sessionStorage.clear();
  vi.resetModules();
  await open((await import("./App")).default);
  await six();
  expect((await bots()).map((bot) => bot.id)).toEqual(first.map((bot) => bot.id));
  expect(Boolean(nameBox())).toBe(false);
  await press(lines[1]);
  await until(() => expect(words("[data-pairing-code]")).toBe("123451"));
  noAI();
});
