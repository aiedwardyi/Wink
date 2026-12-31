// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store";

const mock = vi.hoisted(() => ({
  config: {} as object,
  desktop: { ready: true, capabilities: { dictation: { available: true }, host: { platform: "darwin" } } },
}));
vi.mock("@/state/store", async (importOriginal) => {
  const dispatch = () => undefined;
  return {
    ...(await importOriginal<typeof import("@/state/store")>()),
    useStoreDispatch: () => dispatch,
    useStore: () => ({ state: { config: mock.config, bots: [] }, dispatch }),
  };
});
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => mock.desktop }));
vi.mock("@/lib/live-events", () => ({ openLiveEvents: () => () => undefined }));

import { applyLocale } from "@/lib/i18n";
import { endCall, startCall } from "@/lib/call";
import { BotAvatar } from "./Avatar";
import { CallButton, CallOverlay, CallTargetButton } from "./CallView";
import { InspectorPanel } from "./InspectorPanel";
import { deriveSidebarPhoneStatus, SidebarPhoneStatusButton } from "./SidebarPhoneButton";
import { VoiceSettings } from "./VoiceSettings";

const NAMES = /\b(?:ElevenLabs|API|Mac|macOS|Wink|Apple|Command Line Tools|Control|Option|Space|Esc|pip)\b/g;
// a mascot's style is a name too
const english = (words: string) => /[A-Za-z]{2,}/.test(words.replace(NAMES, "").replace(/^[a-z]+(?= 마스코트$)/, ""));

let host: HTMLDivElement;
let root: Root;
let ended: ((end: { code: number; reason?: string }) => void) | undefined;
// SAFETY: these surfaces read only the bot's name, thread, voice and messages.
const bot = { id: "b1", name: "봇", threadId: "t1", messages: [], color: "blue" } as unknown as Bot;

const show = (element: ReactElement) => act(async () => root.render(element));
function seen() {
  const words = [...host.querySelectorAll("[aria-label], [title], [alt], [placeholder]")]
    .flatMap((node) => ["aria-label", "title", "alt", "placeholder"].map((name) => node.getAttribute(name) ?? ""));
  const text = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  while (text.nextNode()) if (!text.currentNode.parentElement?.closest("style, svg")) words.push(text.currentNode.textContent ?? "");
  return words.filter(Boolean);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ entries: [], total: { runtime: 0, native: 0 }, voices: [] })));
  Object.defineProperty(window, "ogb", { configurable: true, value: {
    speechStart: async () => undefined, speechStop: async () => undefined,
    onSpeechTranscript: () => () => undefined,
    onSpeechEnd: (listener: typeof ended) => { ended = listener; return () => undefined; },
  } });
  mock.config = { tts: { configured: true, ready: true, provider: "elevenlabs", voice: "v1" } };
  mock.desktop = { ready: true, capabilities: { dictation: { available: true }, host: { platform: "darwin" } } };
  applyLocale("ko");
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); endCall(); });
  host.remove();
  applyLocale("en");
  Reflect.deleteProperty(window, "ogb");
  vi.unstubAllGlobals();
});

it("names a bot's picture in Korean", async () => {
  for (const picture of [{ name: "봇", color: "blue" as const }, { color: "blue" as const }]) {
    await show(createElement(BotAvatar, { bot: picture }));
    expect(host.querySelector("img")!.alt).toContain("아바타");
    expect(seen().filter(english)).toEqual([]);
  }
});

it("tells the phone's state in Korean", async () => {
  const phone = (id: string, lastSeenAt = 0) => ({ id, name: id, lastSeenAt }) as never;
  const two = [phone("p1"), phone("p2")];
  const states = [
    undefined, null,
    { enabled: false, devices: [] }, { enabled: true, devices: [] }, { enabled: true, devices: two, error: "down" },
    ...[["p1"], []].map((connectedDeviceIds) => ({ enabled: true, devices: [phone("p1")], connectedDeviceIds })),
    ...[["p1", "p2"], ["p1"], []].map((connectedDeviceIds) => ({ enabled: true, devices: two, connectedDeviceIds })),
    { enabled: true, devices: [phone("p1", 900_000)] }, { enabled: true, devices: [phone("p1", 900_000), phone("p2", 900_000)] },
    { enabled: true, devices: [phone("p1", 900_000), phone("p2")] }, { enabled: true, devices: [phone("p1")] }, { enabled: true, devices: two },
  ];
  const labels = [];
  for (const state of states) {
    const status = deriveSidebarPhoneStatus(state as never, 900_000);
    await show(createElement(SidebarPhoneStatusButton, { density: "compact" as never, status, onOpen: () => {} }));
    expect(host.querySelector("button")!.title).toBe(status.label);
    labels.push(status.label);
  }
  expect(labels.filter((label) => english(label) || !label.includes("휴대폰"))).toEqual([]);
  expect(new Set(labels).size).toBe(states.length - 1);
});

it("frames the Inspector in Korean", async () => {
  await show(createElement(InspectorPanel, { bot }));
  expect(host.textContent).toContain("검사기");
  expect(seen().filter(english)).toEqual([]);
  await act(async () => host.querySelectorAll<HTMLButtonElement>(".bg-inset button")[1]!.click());
  expect(seen().filter(english)).toEqual([]);
});

it("shows the voice settings in Korean", async () => {
  const settings = createElement(VoiceSettings, { bot, onPatch: () => {} });
  await show(settings);
  expect(host.textContent).toContain("목소리");
  expect(seen().filter(english)).toEqual([]);
  mock.config = { tts: { configured: false, provider: "elevenlabs" } };
  await act(async () => root.unmount());
  root = createRoot(host);
  await show(settings);
  expect(seen().filter(english)).toEqual([]);
});

it("shows a call with the bot in Korean", async () => {
  await act(async () => startCall("b1"));
  await show(createElement(CallOverlay, { bot }));
  expect(host.textContent).toContain("듣는 중");
  expect(seen().filter(english)).toEqual([]);
  for (const end of [{ code: 2 }, { code: 1, reason: "helper-build-failed" }, { code: 1, reason: "speech-denied" }]) {
    await act(async () => ended!(end));
    expect(seen().filter(english)).toEqual([]);
  }
});

it("says in Korean why a call can't start", async () => {
  const silent = { tts: { configured: false } };
  const mute = { tts: { configured: true, ready: false } };
  for (const [config, ready, available] of [[silent, true, true], [mute, true, true], [mute, false, true], [mute, true, false]] as const) {
    mock.config = config;
    mock.desktop = { ready, capabilities: { dictation: { available }, host: { platform: "darwin" } } };
    await act(async () => root.unmount());
    root = createRoot(host);
    await show(createElement(CallTargetButton, { targetId: "g1", targetName: "방", voices: [undefined, undefined], requireExplicitVoices: true }));
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector('[role="group"]')).not.toBeNull();
    expect(seen().filter(english)).toEqual([]);
  }
  mock.config = { tts: { configured: true, ready: true } };
  mock.desktop = { ready: true, capabilities: { dictation: { available: true }, host: { platform: "darwin" } } };
  await act(async () => root.unmount());
  root = createRoot(host);
  await show(createElement(CallButton, { bot }));
  expect(host.querySelector("button")!.title).toBe("봇 통화 시작");
});

// The lines a call speaks follow the voice, not the app's language.
const SPOKEN = /^(?:sayThenListen|consentOf)$/;
const LABEL = /^(?:aria-label|title|alt|placeholder|label)$/;

/** Fixed English a person would see: text between tags, a label, or a sentence anywhere else in the file. */
function fixedEnglish(file: string, scope: "all" | "jsx" = "all") {
  const source = ts.createSourceFile(file, readFileSync(`src/components/${file}`, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node, label: boolean): void => {
    if (ts.isImportDeclaration(node) || ts.isTypeNode(node)) return;
    if (ts.isCallExpression(node) && SPOKEN.test(node.expression.getText(source))) return;
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "SAMPLE") return;
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === "message") return;
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "choices") return;
    if (ts.isJsxAttribute(node)) label = LABEL.test(node.name.getText(source));
    if (scope === "jsx" && ts.isJsxExpression(node) && ts.isJsxElement(node.parent)) label = true;
    if (scope === "jsx" && ts.isBinaryExpression(node)) label = false;
    if (ts.isPropertyAssignment(node) && LABEL.test(node.name.getText(source))) label = true;
    if (ts.isCallExpression(node)) label = false;
    const text = ts.isJsxText(node) || ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) ? node.text.trim() : "";
    if (english(text) && (ts.isJsxText(node) || label || (scope === "all" && /^[A-Z][a-z]+[ '’].*[a-z]/.test(text)))) found.push(text);
    ts.forEachChild(node, (child) => visit(child, label));
  };
  visit(source, false);
  return found;
}

it.each(["Avatar.tsx", "CallView.tsx", "InspectorPanel.tsx", "SidebarPhoneButton.tsx", "VoiceSettings.tsx"])("keeps fixed English labels out of %s", (file) => {
  expect(fixedEnglish(file)).toEqual([]);
});

it.each([
  ["PluginsPanel.tsx", ["Marketplace", "Connected", "Open settings"]],
  ["ChatMarkdown.tsx", ["Hide"]],
  ["AttachmentPreview.tsx", []],
  ["GroupCallView.tsx", [
    "Release Control + Option to send…", "Say a name, say “everyone,” or just talk to the group…",
    "You’ll hear each response in turn.", "Try microphone again", "Interrupt",
    "Hold Control + Option to talk · Say a member’s name to direct the turn · Space interrupts · Esc hangs up",
  ]],
] as const)("keeps new English labels out of %s", (file, remaining) => {
  expect(fixedEnglish(file, "jsx")).toEqual(remaining);
});
