import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openLiveEvents, type LiveEventSourceLike, type LiveEventsPlatform } from "./live-events";

class Line implements LiveEventSourceLike {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {}
  say(frame: object, lastEventId = "") { this.onmessage?.({ data: JSON.stringify(frame), lastEventId }); }
}

function phone() {
  const lines: Line[] = [];
  const platform: LiveEventsPlatform = {
    createEventSource: (url) => { const line = new Line(url); lines.push(line); return line; },
    windowTarget: new EventTarget(), documentTarget: new EventTarget(),
    isOnline: () => true,
    isVisible: () => true,
    now: () => Date.now(),
  };
  return { lines, platform };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("the phone's live line", () => {
  it("keeps the lines that came before a catch-up broke, and asks only for the rest", () => {
    const test = phone();
    const shown: unknown[] = [];
    const stop = openLiveEvents({ onFrame: (frame) => shown.push((frame as { seq?: number }).seq), onSnapshotRequired: async () => true, batchReplayFrom: () => true }, test.platform);
    test.lines[0].onopen!();
    test.lines[0].say({ kind: "message", seq: 4 }, "s:4");
    test.lines[0].onerror!();
    vi.advanceTimersByTime(500);
    test.lines[1].onopen!();
    test.lines[1].say({ kind: "hello", resumed: true, cursor: "s:7" });
    test.lines[1].say({ kind: "message", seq: 5 }, "s:5");
    test.lines[1].say({ kind: "message", seq: 6 }, "s:6");
    test.lines[1].onerror!();
    vi.advanceTimersByTime(1_000);
    expect(shown).toEqual([4, 5, 6]);
    expect(test.lines[2].url).toContain("since=s%3A6");
    stop();
  });
});
