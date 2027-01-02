import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

const host_ = vi.hoisted(() => ({ platform: "win32", dictation: false }));

vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  return {
    ...actual,
    api: vi.fn(async () => ({})),
    useStoreSelect: (select: (state: unknown) => unknown) => select({ bots: [], groups: [] }),
    useStore: () => ({
      state: { acceptedSends: {}, bots: [], composerFocusBotId: "", instances: [], pendingQueued: {} },
      dispatch: vi.fn(),
    }),
  };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./DesktopCapabilities")>();
  return { ...actual, useDesktopCapabilities: () => ({ capabilities: { host: { platform: host_.platform }, dictation: { available: host_.dictation } }, ready: true }) };
});

import * as usageStats from "@/lib/usage-stats";
import { Composer } from "./Composer";

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLElement | null = null;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.clearAllMocks();
});

async function mount() {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(Composer, { replyTo: null, focusBlocked: false, locked: false })));
}

const mic = () => host!.querySelector('button[aria-label="Dictate"], button[aria-label="Start dictation"]');

describe("composer dictate button", () => {
  it("shows no mic on Windows", async () => {
    Object.assign(host_, { platform: "win32", dictation: false });
    await mount();
    expect(mic()).toBeNull();
  });

  it("shows the mic where native dictation is available", async () => {
    Object.assign(host_, { platform: "darwin", dictation: true });
    await mount();
    expect(mic()).not.toBeNull();
  });

  it.each([
    ["speech-not-authorized", true],
    ["mic-not-authorized", true],
    ["recognizer-unavailable", false],
    ["mic-failed", false],
    ["recognition-error", false],
    ["helper-exited", false],
    [undefined, false],
  ])("blames permission only when permission is the reason (%s)", async (reason, permission) => {
    Object.assign(host_, { platform: "darwin", dictation: true });
    let end: (info: { code: number; reason?: string }) => void = () => {};
    Object.assign(window, { ogb: { onSpeechTranscript: () => () => {}, onSpeechEnd: (cb: typeof end) => { end = cb; return () => {}; }, speechStart: async () => {}, speechStop: async () => {} } });
    try {
      await mount();
      await act(async () => { mic()!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
      await act(async () => end({ code: 1, reason }));
      expect(host!.textContent!.includes("Dictation needs Microphone + Speech Recognition access")).toBe(permission);
      expect(host!.textContent!.includes("Wink couldn't finish that. Try again.")).toBe(!permission);
    } finally {
      Reflect.deleteProperty(window, "ogb");
    }
  });

  it("counts voice.dictate when dictation starts, not when it stops", async () => {
    Object.assign(host_, { platform: "darwin", dictation: true });
    const track = vi.spyOn(usageStats, "trackFeature").mockImplementation(() => {});
    Object.assign(window, { ogb: { onSpeechTranscript: () => () => {}, onSpeechEnd: () => () => {}, speechStart: async () => {}, speechStop: async () => {} } });
    try {
      await mount();
      await act(async () => (mic() as HTMLElement).click());
      expect(track.mock.calls).toEqual([["voice.dictate"]]);
      await act(async () => (host!.querySelector('button[aria-label="Stop dictation"]') as HTMLElement).click());
      expect(track).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(window, "ogb");
      track.mockRestore();
    }
  });
});
