// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot } from "@/state/store-types";
import { dropCall, fallBack, placeCall, type ActiveCall } from "./active";
import { callAudio } from "./warm-audio";

// Android gives a dark phone's web page no microphone, so a call keeps the screen on.
class Lock extends EventTarget {
  released = false;
  release = vi.fn(async () => this.drop());
  drop() {
    this.released = true;
    this.dispatchEvent(new Event("release"));
  }
}

const bot: Bot = {
  id: "b1",
  threadId: "t1",
  name: "Wink",
  title: "",
  description: "",
  notifications: true,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "claude", model: "claude-opus-5-6" },
  messages: [],
};
let locks: Lock[];
let call: ActiveCall | null = null;
const on = () => locks.filter((lock) => !lock.released).length;
const settle = () => new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)));

function view(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
  // the browser drops the lock by itself when the page hides
  if (state === "hidden") for (const lock of locks) if (!lock.released) lock.drop();
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  class FakeAudio {
    state = "running";
    destination = {};
    resume = async () => {};
    close = async () => {};
  }
  vi.stubGlobal("AudioContext", FakeAudio);
  locks = [];
  Object.defineProperty(navigator, "wakeLock", {
    configurable: true,
    value: { request: vi.fn(async () => locks[locks.push(new Lock()) - 1]) },
  });
  view("visible");
});

afterEach(() => {
  if (call) dropCall(call);
  call = null;
  Reflect.deleteProperty(navigator, "wakeLock");
  Reflect.deleteProperty(document, "visibilityState");
  vi.unstubAllGlobals();
});

describe("the screen during a call", () => {
  it.each([["the OpenAI voice", true], ["the Gemini voice", undefined]] as const)("stays on with %s until the call ends", async (_name, openai) => {
    call = placeCall(bot, callAudio(), undefined, undefined, undefined, openai);
    await settle();
    expect(on()).toBe(1);
    dropCall(call);
    await settle();
    expect(on()).toBe(0);
  });

  it("is kept on again when the page comes back into view, and not after the call", async () => {
    call = placeCall(bot, callAudio());
    await settle();
    view("hidden");
    expect(on()).toBe(0);
    view("visible");
    await settle();
    expect(on()).toBe(1);
    dropCall(call);
    view("hidden");
    view("visible");
    await settle();
    expect(on()).toBe(0);
  });

  it("stays on with one lock when the other voice takes over the same call", async () => {
    const first = placeCall(bot, callAudio(), undefined, undefined, undefined, true);
    await settle();
    expect(fallBack(first, false, "key")).toBe(true);
    dropCall(first);
    await settle();
    expect(on()).toBe(1);
    expect(locks).toHaveLength(1);
    call = placeCall(bot, callAudio());
    await settle();
    expect(locks).toHaveLength(1);
    dropCall(call);
    await settle();
    expect(on()).toBe(0);
  });

  it("lets go of a lock that only arrives after the call ended", async () => {
    const late = new Lock();
    let give = () => {};
    const request = vi.fn(() => new Promise<Lock>((resolve) => (give = () => resolve(late))));
    Object.defineProperty(navigator, "wakeLock", { configurable: true, value: { request } });
    call = placeCall(bot, callAudio());
    dropCall(call);
    give();
    await settle();
    expect(late.release).toHaveBeenCalledTimes(1);
  });

  it("does not stop a call on a browser that cannot keep the screen on", async () => {
    Reflect.deleteProperty(navigator, "wakeLock");
    call = placeCall(bot, callAudio());
    expect(call.botId).toBe("b1");
    view("hidden");
    view("visible");
    expect(() => dropCall(call!)).not.toThrow();
  });
});
