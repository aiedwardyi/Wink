// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { AppState, Bot } from "@/state/store-types";


const contexts: Array<{ state: string; resume: ReturnType<typeof vi.fn> }> = [];
const voices: Array<{ play: ReturnType<typeof vi.fn> }> = [];
const bot = { id: "b1", name: "Scout" } as Bot;

beforeEach(() => {
  vi.resetModules();
  contexts.length = 0;
  voices.length = 0;
  vi.stubGlobal("Audio", class {
    play = vi.fn(async () => {});
    constructor() { voices.push(this); }
  });
  vi.stubGlobal("AudioContext", class {
    state = "suspended";
    resume = vi.fn(async () => {});
    constructor() { contexts.push(this); }
  });
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: async () => ({}) }, configurable: true });
});

afterEach(() => vi.unstubAllGlobals());

it.each([true, false])("uses the current voice at pickup after the thread switch (trial %s)", async openaiTrial => {
  const { answerFromStore } = await import("./active");
  // SAFETY: pickup reads only the two voice switches from the saved configuration.
  const data = { bots: [bot], hydrated: true, config: { features: { voiceCalls: true }, liveCall: { openaiTrial } } } as Pick<AppState, "bots" | "hydrated" | "config">;
  expect(answerFromStore(data, { botId: bot.id, threadId: "other", opener: "Sign in" })).toBeNull();
  const call = answerFromStore({ ...data, bots: [{ ...bot, threadId: "other" }] });
  expect(call?.openaiTrial).toBe(openaiTrial || undefined);
});

it("starts the voice call a tapped bot call opened, with its blocker as the opener", async () => {
  const { answerCall } = await import("./active");
  const { webPushCall } = await import("@/lib/web-push");
  const note = webPushCall(`?${new URLSearchParams({ bot: "b1", thread: "t1", call: "Sign in on Home.", t0: "5" })}`);
  expect(note).toBe("Sign in on Home.");
  const call = answerCall(bot, note, true);
  expect(call).toMatchObject({ botId: "b1", bot, opener: "Sign in on Home." });
  expect(contexts[0]!.resume).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event("pointerdown"));
  expect(contexts[0]!.resume).toHaveBeenCalledTimes(2);
  expect(voices[0]!.play).toHaveBeenCalledTimes(2);
  expect(answerCall(bot, note, true)).toBeNull();
});

it("leaves a plain alert's open alone", async () => {
  const { answerCall } = await import("./active");
  const { webPushCall } = await import("@/lib/web-push");
  expect(webPushCall("?bot=b1&thread=t1")).toBeNull();
  expect(answerCall(bot, webPushCall("?bot=b1&thread=t1"), true)).toBeNull();
  expect(answerCall(undefined, "Sign in", true)).toBeNull();
  expect(contexts).toEqual([]);
});

it("waits for the switch to the rung thread before it starts the call", async () => {
  const { answerOnThread } = await import("./active");
  const ring = { botId: "b1", threadId: "t2", opener: "Sign in on Home." };
  expect(answerOnThread([{ ...bot, threadId: "t1" }], true, ring)).toBeNull();
  expect(answerOnThread([{ ...bot, threadId: "t1" }], true)).toBeNull();
  expect(answerOnThread([{ ...bot, threadId: "t2" }], true)).toMatchObject({ botId: "b1", opener: "Sign in on Home." });
  expect(contexts).toHaveLength(1);
});

it("waits for the first bot snapshot before answering a notification", async () => {
  const { answerOnThread } = await import("./active");
  const ring = { botId: bot.id, threadId: "t1", opener: "Check the build" };
  expect(answerOnThread(undefined, true, ring)).toBeNull();
  expect(contexts).toEqual([]);
  expect(answerOnThread([{ ...bot, threadId: "t1" }], true)).toMatchObject({ botId: bot.id });
});

it.each(["bot", "access"])("does not ring later after losing the %s during a task switch", async loss => {
  const { answerOnThread } = await import("./active");
  const bots = [{ ...bot, threadId: "t1" }];
  answerOnThread(bots, true, { botId: bot.id, threadId: "t2", opener: "Check the build" });
  answerOnThread(loss === "bot" ? [] : bots, loss !== "access");
  expect(answerOnThread([{ ...bot, threadId: "t2" }], true)).toBeNull();
  expect(contexts).toEqual([]);
});

it("drops a rung call whose switch never lands", async () => {
  vi.useFakeTimers();
  const { answerOnThread } = await import("./active");
  answerOnThread([{ ...bot, threadId: "t1" }], true, { botId: "b1", threadId: "t2", opener: "Sign in on Home." });
  vi.advanceTimersByTime(31_000);
  expect(answerOnThread([{ ...bot, threadId: "t2" }], true)).toBeNull();
  expect(contexts).toEqual([]);
  vi.useRealTimers();
});
