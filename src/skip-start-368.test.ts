// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { resetFirstInstalls } from "@/lib/first-install";
import { applyLocale } from "@/lib/i18n";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import { usageBoardFixture } from "@/lib/usage-board.fixture";
import type { Bot, InstanceInfo } from "@/state/store";
import App from "./App";

const engine = (instanceId: string, driverKind: string, displayName: string, snapshot: InstanceInfo["snapshot"]): InstanceInfo => ({
  instanceId, driverKind, displayName, snapshot, models: { default: "model", options: [{ id: "model", label: "Model" }] },
  install: { command: { win32: "irm https://claude.ai/install.ps1 | iex" }, docsUrl: "", login: { args: ["login"] } },
});
const out = { state: "available" as const, authenticated: false, authChecked: true };
const codex = engine("codex", "codex", "Codex", out);
const absent = engine("claude", "claudeAgent", "Claude", { state: "unavailable", cliMissing: true });
const signedOut = engine("claude", "claudeAgent", "Claude", out);
const signedIn = engine("claude", "claudeAgent", "Claude", { ...out, authenticated: true });
const nova: Bot = {
  id: "nova", threadId: "thread-nova", name: "Nova", title: "", description: "", notifications: false, color: "blue",
  unread: false, busy: false, activity: "idle", modelSelection: { mode: "automatic", instanceId: "claude", model: "model" }, messages: [],
};
const claudeBoard = usageBoardFixture.engines.find((each) => each.engine === "claude")!;
const board = { ...usageBoardFixture, engines: [{ ...claudeBoard, base: "claude", mainId: "claude", accounts: [{ ...claudeBoard.accounts[0]!, id: "claude", signIn: "signed-out", windows: [] }] }] };

class Stream {
  static all = new Set<Stream>();
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  constructor() { Stream.all.add(this); }
  close() { Stream.all.delete(this); }
}

let instances: InstanceInfo[];
let bot: Bot;
let install: (() => Response) | undefined;
let installed: () => void;
let progress: Promise<void>;
let posts: { path: string; text?: string }[];
let host: HTMLElement;
let root: Root;
let frames = 0;

const frame = (data: object) => act(async () => {
  const event = { data: JSON.stringify(data), lastEventId: `s:${++frames}` };
  for (const stream of Stream.all) stream.onmessage?.(event);
});
const answer = async (...rows: InstanceInfo[]) => {
  instances = rows;
  await frame({ kind: "instances", instances });
};
const card = () => document.querySelector<HTMLElement>("[data-start-step]");
const button = (text: string, within = "main") => [...document.querySelectorAll<HTMLButtonElement>(`${within} button`)].find((each) =>
  each.textContent?.trim() === text || each.getAttribute("aria-label") === text || each.querySelector("span")?.textContent === text);
// The picture flies in first.
const until = (check: () => void) => vi.waitFor(async () => {
  await act(async () => {});
  check();
}, { timeout: 5000 });
const press = async (text: string, within?: string) => {
  await until(() => expect(Boolean(button(text, within)), `${text} in ${document.querySelector("main")?.textContent?.slice(0, 300)}`).toBe(true));
  await act(async () => button(text, within)!.click());
};
const write = async (text: string) => {
  const box = document.querySelector<HTMLTextAreaElement>("main textarea[data-orbit-composer]")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return box;
};
const said = () => posts.filter(({ path }) => path.endsWith("/messages")).map(({ text }) => text);
const picker = () => until(() => expect(card()?.textContent ?? "").toContain("Which AI do you use?"));

async function mount(...rows: InstanceInfo[]) {
  instances = rows;
  root = createRoot(host);
  await act(async () => root.render(createElement(App)));
  await act(async () => { for (const stream of Stream.all) stream.onopen?.(); });
  await frame({ kind: "hello", resumed: false });
  await answer(...rows);
  await act(async () => { await vi.dynamicImportSettled(); });
}
async function open(...rows: InstanceInfo[]) {
  await mount(...rows);
  await until(() => expect(Boolean(document.querySelector("[data-start-line]"))).toBe(true));
}

beforeEach(() => {
  resetFirstInstalls();
  localStorage.clear();
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem("omb-no-ai-yet", "true");
  applyLocale("en");
  bot = nova;
  install = undefined;
  progress = new Promise((resolve) => { installed = resolve; });
  posts = [];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("ogb", { platform: "win32", openEngineInstall: vi.fn(async () => "opened"), pointAt: vi.fn() });
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "POST") posts.push({ path, text: JSON.parse(String(init?.body ?? "{}")).text });
    if (path.startsWith("/api/bots?")) return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (path.startsWith("/api/instances/claude/install")) return method === "POST" && install ? install() : Response.json({ installs: {} });
    if (path === "/api/engine-installs") return progress.then(() => Response.json({ installs: { claudeAgent: { status: "installed", lines: [] } } }));
    if (path.split("?")[0] === "/api/instances") return Response.json({ instances });
    if (path.startsWith("/api/usage/board")) return Response.json(board);
    if (path.startsWith("/api/about-you")) return Response.json({ sources: [], declined: true, startCard: "show" });
    if (path.startsWith("/api/phone-relay")) return Response.json({ available: false, configured: false, enabled: false });
    return Response.json({ ok: true, threadId: nova.threadId });
  }));
  host = document.body.appendChild(document.createElement("div"));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("keeps the paired phone's words in the chat until the PC connects", async () => {
  localStorage.clear();
  bot = { ...nova, modelSelection: { mode: "automatic", instanceId: "", model: "" } };
  vi.stubGlobal("ogb", undefined);
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("iPhone Mobile");
  const match = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation((query) => match(query === PHONE_QUERY ? "all" : query));
  window.history.replaceState({}, "", "/?bot=nova&thread=nova");
  await mount(absent);
  await until(() => expect(document.querySelector("main textarea[data-orbit-composer]")).not.toBeNull());
  const box = await note();
  expect(box.value).toBe("Plan a picnic.");
  expect(said()).toEqual([]);
  await answer(signedIn);
  await until(() => expect(said()).toEqual(["Plan a picnic."]));
});

it("never calls an AI signed out that was never signed in", async () => {
  await open(signedOut, codex);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(document.querySelector("[data-meter-off]")?.textContent ?? "").toBe("");
});

it("puts no red dot at the bot, in the list and in the header", async () => {
  await open(signedOut, codex);
  expect(Boolean(document.querySelector("[data-sidebar-row-id] [data-sidebar-model-dot]"))).toBe(false);
  expect(document.querySelectorAll('main button[aria-haspopup="dialog"]:has([data-model-label]) > .rounded-full').length).toBe(0);
});

it("asks for an AI in the header of a bot that has none", async () => {
  bot = { ...nova, modelSelection: { mode: "automatic", instanceId: "", model: "" } };
  await open(absent);
  const chip = document.querySelector('main button[aria-haspopup="dialog"]:has([data-model-label])');
  expect(chip?.textContent).toBe("Choose model");
  expect(chip?.getAttribute("title") ?? "").not.toContain("unresolved");
});

it("names the answering model when a bot made before sign-in reopens", async () => {
  bot = { ...nova, modelSelection: { mode: "automatic", instanceId: "", model: "" } };
  localStorage.removeItem("omb-no-ai-yet");
  await open({ ...codex, snapshot: signedIn.snapshot, models: {
    default: "gpt-6.2-astra", options: [{ id: "gpt-6.2-astra", label: "Astra 6.2" }],
  } });
  const chip = document.querySelector('main button[aria-haspopup="dialog"]:has([data-model-label])');
  expect(chip?.textContent).toContain("Astra 6.2");
  expect(chip?.getAttribute("title")).toContain("Astra 6.2");
});

it("shows no sign-in notice over the message box", async () => {
  await open(signedOut);
  expect(document.querySelector("[data-chat-notice]")?.textContent ?? "").toBe("");
  expect(Boolean(document.querySelector("main [data-sign-in]"))).toBe(false);
});

it.each([1440, 390])("installs without a command to copy, %i wide", async (width) => {
  vi.stubGlobal("innerWidth", width);
  await open(absent, codex);
  await press("Make me something.");
  await press("Claude");
  expect(card()?.textContent ?? "").not.toMatch(/irm|Install this engine once/);
  expect(Boolean(card()?.querySelector("code"))).toBe(false);
  await press("Install", "[data-start-step]");
  expect(Boolean(card()?.querySelector('[role="progressbar"]'))).toBe(true);
  expect(card()?.textContent ?? "").toContain("This can take a few minutes.");
  await answer(signedOut, codex);
  expect(Boolean(card()?.querySelector('[role="progressbar"]'))).toBe(true);
  expect(Boolean(button("Allow", "[data-start-step]"))).toBe(false);
  installed();
  await until(() => expect(Boolean(button("Allow", "[data-start-step]"))).toBe(true));
});

it("says a failed install in one sentence, with Try Again and the way to another AI", async () => {
  await open(absent, codex);
  await press("Make me something.");
  await press("Claude");
  install = () => Response.json({ error: "no" }, { status: 400 });
  vi.stubGlobal("ogb", { platform: "win32", openEngineInstall: vi.fn(async () => { throw new Error("no window"); }), openInstallTerminal: vi.fn(async () => { throw new Error("no window"); }) });
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("no clipboard"));
  await press("Install", "[data-start-step]");
  await until(() => expect(card()?.textContent ?? "").toContain("It stopped. Try once more"));
  expect(Boolean(card()?.querySelector("code"))).toBe(false);
  expect(Boolean(button("Try Again", "[data-start-step]"))).toBe(true);
  await press("Cancel", "[data-start-step]");
  await picker();
});

it("says a failed sign-in in the same card", async () => {
  await open(signedOut, codex);
  await press("Make me something.");
  await press("Claude");
  await press("Allow");
  await answer({ ...signedOut, loginState: "failed" }, codex);
  await until(() => expect(card()?.textContent ?? "").toContain("Didn't finish. Try again."));
  expect(Boolean(button("Try Again", "[data-start-step]"))).toBe(true);
  expect(Boolean(document.querySelector("main [data-sign-in-card], main [data-chat-notice]"))).toBe(false);
});

it("leaves what the phone line could not do behind when another line is pressed", async () => {
  await open(signedOut, codex);
  await press("Use Wink on my phone.");
  await until(() => expect(document.querySelector("main")?.textContent).toContain("This PC can't connect."));
  await press("Menu");
  await press("Make me something.");
  await picker();
  expect(document.querySelector("main")?.textContent).not.toContain("This PC can't connect.");
});

it("asks which AI every time the fifth line is pressed", async () => {
  await open(signedOut, codex);
  for (const _ of [1, 2]) {
    await press("Switch AI model.");
    await picker();
    expect(Boolean(document.querySelector('[role="dialog"][aria-label="Choose model"]'))).toBe(false);
    await press("Menu");
    await until(() => expect(Boolean(document.querySelector("[data-start-card]:not([data-leaving])"))).toBe(true));
  }
});

it("asks which AI from the header's model button too", async () => {
  await open(absent, codex);
  await act(async () => document.querySelector<HTMLButtonElement>('main button:has([data-model-label])')!.click());
  await picker();
  expect(Boolean(document.querySelector('[role="dialog"][aria-label="Choose model"]'))).toBe(false);
});

it("does not send a typed message that was changed meanwhile", async () => {
  await open(signedOut, codex);
  await write("Plan a picnic.");
  await press("Send message");
  await picker();
  const box = await write("Plan a picnic for");
  await answer(signedIn, codex);
  await until(() => expect(Boolean(card())).toBe(false));
  expect(said()).toEqual([]);
  expect(box.value).toBe("Plan a picnic for");
});

/** The dial or the picker of the fifth line was asked for. */
const dials = () => {
  const dial = vi.fn();
  window.addEventListener("orbit:open-model-picker", dial, { once: true });
  return dial;
};
const six = async () => {
  await press("Menu");
  await until(() => expect(Boolean(document.querySelector("[data-start-card]:not([data-leaving])"))).toBe(true));
};
const note = async () => {
  const box = await write("Plan a picnic.");
  await press("Send message");
  return box;
};
/** Their words and the bot's answer stand in the chat. */
const talk = async (text: string) => {
  for (const [id, role, words] of [["asked", "user", text], ["told", "bot", "Gladly."]]) await frame({ kind: "message", threadId: nova.threadId, message: { id, role, kind: "text", text: words, at: Date.now() } });
};
const checking = engine("claude", "claudeAgent", "Claude", { state: "checking" });

it("opens the models for whoever presses that line after a note, and keeps the note", async () => {
  const dial = dials();
  await open(signedOut, codex);
  const box = await note();
  await press("Claude");
  await press("Cancel", "[data-start-step]");
  await six();
  await press("Switch AI model.");
  await picker();
  await answer(signedIn, codex);
  await until(() => expect(dial).toHaveBeenCalledOnce());
  expect(said()).toEqual([]);
  expect(box.value).toBe("Plan a picnic.");
});

it("opens the models also once the note is out", async () => {
  const dial = dials();
  await open(signedOut, codex);
  await note();
  await picker();
  await answer(signedIn, codex);
  await until(() => expect(said()).toEqual(["Plan a picnic."]));
  await talk("Plan a picnic.");
  await six();
  await press("Switch AI model.");
  await until(() => expect(dial).toHaveBeenCalledOnce());
});

it("sends nothing after a no, also once they wrote on by themselves", async () => {
  await open(signedOut, codex);
  await press("Make me something.");
  await picker();
  await six();
  await answer(signedIn, codex);
  await note();
  await until(() => expect(said()).toEqual(["Plan a picnic."]));
  await talk("Plan a picnic.");
  await answer(checking, codex);
  await answer(signedIn, codex);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(said()).toEqual(["Plan a picnic."]);
  expect(Boolean(card())).toBe(false);
});

it.each(["line", "note"])("takes Cancel and Menu for a no: %s", async (what) => {
  await open(signedOut, codex);
  if (what === "line") await press("Make me something.");
  else await note();
  await press("Claude");
  await press("Allow");
  await answer({ ...signedOut, loginState: "failed" }, codex);
  await press("Cancel", "[data-start-step]");
  await picker();
  await six();
  await answer(signedIn, codex);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(said()).toEqual([]);
  expect(Boolean(document.querySelector("[data-start-card]:not([data-leaving])"))).toBe(true);
});

it.each([["line", "Make me something."], ["note", "Plan a picnic."]])("goes on after Cancel only once an AI is chosen again: %s", async (what, text) => {
  await open(signedOut, codex);
  if (what === "line") await press("Make me something.");
  else await note();
  await press("Claude");
  await press("Allow");
  await answer({ ...signedOut, loginState: "failed" }, codex);
  await press("Cancel", "[data-start-step]");
  await picker();
  await press("Claude");
  await answer(signedIn, codex);
  await until(() => expect(said()).toEqual([text]));
});

it.each(["line", "note"])("sends nothing by itself after Cancel, and asks for no AI once one answers: %s", async (what) => {
  await open(signedOut, codex);
  if (what === "line") await press("Make me something.");
  const box = what === "note" ? await note() : undefined;
  await press("Claude");
  await press("Cancel", "[data-start-step]");
  await picker();
  await answer(signedIn, codex);
  await until(() => expect(Boolean(card())).toBe(false));
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(said()).toEqual([]);
  if (!box) return;
  expect(box.value).toBe("Plan a picnic.");
  await press("Send message");
  await until(() => expect(said()).toEqual(["Plan a picnic."]));
});

it("runs the last line pressed while the AI is still checked", async () => {
  await open(checking);
  await press("Make me something.");
  await press("Use Wink on my phone.");
  await until(() => expect(document.querySelector("main")?.textContent).toContain("This PC can't connect."));
  await answer(signedIn);
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(said()).toEqual([]);
});

it("sends the note written while a line waited for the check, and leaves the lines alive", async () => {
  const dial = dials();
  await open(checking);
  await press("Make me something.");
  await note();
  await answer(signedIn);
  await until(() => expect(said()).toEqual(["Plan a picnic."]));
  if (!document.querySelector("[data-start-card]:not([data-leaving])")) await six();
  await press("Switch AI model.");
  await until(() => expect(dial).toHaveBeenCalledOnce());
  expect(said()).toEqual(["Plan a picnic."]);
});

it("keeps today's cards once an AI had answered", async () => {
  await open(signedIn, codex);
  await answer(signedOut, codex);
  expect(localStorage.getItem("omb-no-ai-yet")).toBeNull();
  await until(() => expect(Boolean(document.querySelector("main [data-sign-in]"))).toBe(true));
});

it("sends a typed message once an AI answers, also where the page was closed", async () => {
  await open(signedOut, codex);
  await press("Close");
  await until(() => expect(Boolean(document.querySelector("[data-start-line]"))).toBe(false));
  const box = await write("Plan a picnic.");
  await press("Send message");
  await picker();
  expect(box.value).toBe("Plan a picnic.");
  expect(said()).toEqual([]);
  await answer(signedIn, codex);
  await until(() => expect(said()).toEqual(["Plan a picnic."]));
});
