import "../components/ProfileFields.test-dom";
import { readdirSync, readFileSync } from "node:fs";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { searchHaystack } from "../../server/message-db.ts";
import { ErrorRow } from "../components/ChatView";
import { RoomToolChip } from "../components/GroupView";
import { failedText } from "../components/LiveCallBar";
import { RoutineRunCard } from "../components/RoutineRunCard";
import { VoiceSettings } from "../components/VoiceSettings";
import { replies } from "../glass/GlassChat";
import type { Bot, InstanceInfo, Message } from "../state/store";
import { localizeServerLine } from "./activity-runs";
import { createErrorBanner } from "./error-banner";
import { applyLocale, t } from "./i18n";
import { ServerError } from "./server-error-text";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: { bots: [{ id: "atlas", name: "Atlas" }], instances: [], config: { tts: { provider: "elevenlabs", configured: true } } }, dispatch: vi.fn() }),
}));

/** Every error in a recorded answer: an error field, an app's stderr, the words of a turn marked as failed. */
function recordedErrors(json: string): string[] {
  const found: string[] = [];
  JSON.parse(json, (key, value) => {
    if (["error", "api_error", "stderr"].includes(key) && value) found.push(String(value.message ?? value));
    if (value?.is_error) found.push(String(value.result));
    if (key === "stdout") for (const line of String(value).split("\n").filter((text) => text.startsWith("{"))) found.push(...recordedErrors(line));
    return value;
  });
  return found.flatMap((text) => text.split("\n")).map((line) => line.trim()).filter(Boolean);
}

const RECORDED = new URL("../../test/fixtures/recorded/", import.meta.url);
const recorded = readdirSync(RECORDED, { recursive: true, encoding: "utf8" })
  .filter((name) => name.endsWith(".json"))
  .flatMap((name) => recordedErrors(readFileSync(new URL(name.replaceAll("\\", "/"), RECORDED), "utf8")));

const RAW = [...new Set([
  ...recorded,
  "Agent Platform API has not been used in project atlas-notes before or it is disabled. Enable it by visiting https://console.developers.google.com/apis/api/aiplatform.googleapis.com/overview?project=atlas-notes then retry.",
  "This account is not eligible for Antigravity. Please verify your account in your browser to continue: https://accounts.google.com/signin/continue?sarp=1",
  "Request failed with status 401: UNAUTHENTICATED",
  "PERMISSION_DENIED",
  "HTTP 403",
  "API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Resource exhausted. Please refer to https://cloud.google.com/vertex-ai/generative-ai/docs/error-code-429 for more details.",
  "INVALID_ARGUMENT (code 400): Corrupted thought signature.",
  "INVALID_ARGUMENT: provider configuration invalid",
  '{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}',
  "Google refused the call token (400 INVALID_ARGUMENT): Request contains an invalid argument.",
  "Google refused the call token (400 INVALID_ARGUMENT): API key not valid. Please pass a valid API key.",
  "Google refused the call token (503)",
  "Could not reach Google: fetch failed",
  "call failed (500)",
  "too_many_concurrent_requests",
  "listing voices failed (429): too_many_concurrent_requests",
  "listing voices failed: internal_server_error",
  "listing voices failed (500)",
  "connection dropped: read ECONNRESET",
  "connect ETIMEDOUT 203.0.113.7:443",
  "connect ECONNREFUSED 127.0.0.1:4096",
  "getaddrinfo ENOTFOUND api.anthropic.com",
  "fetch failed",
  "Claude overloaded_error (529)",
  'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
  "API Error: Request timed out.",
  "API Error: Repeated 529 Overloaded errors. The API is at capacity.",
  "Claude API rate limit reached. Try again later.",
  "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null",
  "claude exited 1 before result: Error: stream closed",
  "failed to write Antigravity prompt to stdin: write EOF",
  "spawn failed: command line too long for Windows (40123 chars > 32767)",
])];

/** What a person can read or hover, without the raw words Details keeps. */
function seen(element: ReactElement): string {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(element);
  for (const details of host.querySelectorAll("details")) details.lastElementChild?.remove();
  const labels = [...host.querySelectorAll("[title], [aria-label]")].flatMap((node) => [node.getAttribute("title"), node.getAttribute("aria-label")]);
  return [host.textContent, ...labels].filter(Boolean).join("\n");
}

async function voiceList(error: string): Promise<string> {
  vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ voices: [], error })));
  const host = document.createElement("div");
  const root = createRoot(host);
  // SAFETY: the voice panel reads only the bot's voice fields.
  await act(async () => root.render(createElement(VoiceSettings, { bot: { id: "atlas", name: "Atlas" } as Bot, onPatch: () => {} })));
  const shown = host.querySelector('[role="alert"]')?.textContent ?? "";
  await act(async () => root.unmount());
  return shown;
}

function banner(raw: string): string {
  let shown = "";
  const bar = createErrorBanner((message) => { shown = message ?? shown; });
  bar.show(new ServerError(raw));
  bar.dispose();
  return shown;
}

const row = { botId: "atlas", botName: "Atlas", onRetry: () => {} };
// SAFETY: the setup card reads only these fields.
const engine = { instanceId: "codex", driverKind: "codex", displayName: "Codex", models: { default: "gpt", options: [] }, snapshot: { state: "unavailable" } } as InstanceInfo;
const account: InstanceInfo = { ...engine, snapshot: { ...engine.snapshot, state: "available" } };
const failed = (raw: string): Message => ({ id: "row", at: 1, role: "bot", kind: "activity", from: { botId: "atlas", name: "Atlas", color: "blue" }, tool: { name: `error: ${raw}`, ok: false } });
const missed = (raw: string): Message => ({ id: "run", at: 1, role: "bot", kind: "routine.run", routineRun: { runId: "run", routineId: "daily", routineName: "Atlas", status: "failed", error: raw } });

const PLACES: [string, (raw: string) => string | Promise<string>][] = [
  ["the chat", (raw) => seen(createElement(ErrorRow, { ...row, message: raw }))],
  ["the chat, for an account Google refuses", (raw) => seen(createElement(ErrorRow, { ...row, message: raw, accountRefused: true }))],
  ["the card of an AI app that isn't ready", (raw) => seen(createElement(ErrorRow, { ...row, message: raw, setupInstance: engine }))],
  ["the card of an account", (raw) => seen(createElement(ErrorRow, { ...row, message: raw, setupInstance: account, bound: true }))],
  ["a room", (raw) => seen(createElement(RoomToolChip, { message: failed(raw) }))],
  // SAFETY: replies reads only the name, busy flag and messages.
  ["the glasses", (raw) => replies({ id: "atlas", name: "Atlas", busy: false, messages: [{ id: "u", at: 0, role: "user", kind: "text", text: "hi" }, failed(raw)] } as Bot, "", t).at(-1)?.text ?? ""],
  ["an activity line", (raw) => localizeServerLine(`error: ${raw}`, t)],
  ["a routine's card", (raw) => seen(createElement(RoutineRunCard, { message: missed(raw) }))],
  ["the error bar", banner],
  ["a call", (raw) => failedText({ error: raw }, "ko")],
  ["the voice list", voiceList],
];

const NAMES = /\b(?:Atlas|Wink|Claude|Codex|Gemini|Grok|Muse|Jennova|Google|Antigravity|OpenAI|ChatGPT|Plus|Windows|Linux|WSL)\b/g;
/** A code, a JSON brace, a web address or an English word that is no product name. */
const leak = (shown: string) => /[{}[\]]|\b\d{3}\b|[A-Za-z][A-Za-z_]{2,}/.exec(shown.replace(NAMES, ""))?.[0];

beforeAll(() => {
  vi.stubGlobal("localStorage", window.localStorage);
  applyLocale("ko");
});
afterAll(() => {
  applyLocale("en");
  vi.unstubAllGlobals();
});

it("has errors from the recordings to walk", () => {
  expect(recorded).toEqual(expect.arrayContaining(["authentication failed or timed out", "Not logged in · Please run /login", "Method not found"]));
});

it.each(PLACES)("%s never shows the raw words of an error in the Korean app", async (_name, place) => {
  const leaks: string[] = [];
  for (const raw of RAW) {
    const shown = await place(raw);
    expect(shown, raw).toMatch(/[가-힣]/);
    if (leak(shown)) leaks.push(`${raw} -> ${shown}`);
  }
  expect(leaks).toEqual([]);
});

it("search finds no failed reply by its raw words", () => {
  expect(RAW.filter((raw) => searchHaystack(failed(raw)) || searchHaystack(failed(raw), true))).toEqual([]);
});
