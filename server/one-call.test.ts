import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { OneCall } from "./one-call.ts";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const taken = (callId: string) => ({ kind: "voice.taken", callId });

it("ends the person's call when they place another, once that one has opened", () => {
  const broadcast = vi.fn();
  const calls = new OneCall(broadcast);
  const hangUp = vi.fn();
  expect(calls.place()("c-phone", hangUp)).toBe(true);
  // One that is refused never opens.
  calls.place();
  expect(broadcast).not.toHaveBeenCalled();
  expect(calls.place()("c-desktop")).toBe(true);
  expect(broadcast.mock.calls).toEqual([[taken("c-phone")]]);
  expect([calls.taken("c-phone"), calls.taken("c-desktop")]).toEqual(["c-desktop", undefined]);
  expect(calls.replay()).toEqual([taken("c-phone")]);
  // The page has its moment for the last words, then a sleeping one is hung up.
  expect(hangUp).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(hangUp).toHaveBeenCalledOnce();
});

it("ends the call that hung while the person went on to another device", () => {
  const broadcast = vi.fn();
  const calls = new OneCall(broadcast);
  const phone = calls.place();
  const desktop = calls.place();
  const hangUp = vi.fn();
  expect(desktop("c-desktop")).toBe(true);
  expect(phone("c-phone", hangUp)).toBe(false);
  expect(broadcast.mock.calls).toEqual([[taken("c-phone")]]);
  vi.runAllTimers();
  expect(hangUp).toHaveBeenCalledOnce();
  expect(calls.place()("c-next")).toBe(true);
  expect(broadcast).toHaveBeenLastCalledWith(taken("c-desktop"));
});

it("ends a start that hung also after the newer call is over", () => {
  const broadcast = vi.fn();
  const calls = new OneCall(broadcast);
  const phone = calls.place();
  calls.place()("c-desktop");
  calls.ended("c-desktop");
  expect(phone("c-phone")).toBe(false);
  expect(broadcast.mock.calls).toEqual([[taken("c-phone")]]);
  expect(calls.place()("c-next")).toBe(true);
  expect(broadcast).toHaveBeenCalledOnce();
});

it("hands what was asked on only when a call takes over, not after the person hung up", () => {
  const broadcast = vi.fn();
  const movedOn = vi.fn();
  const calls = new OneCall(broadcast, movedOn);
  calls.place()("c-phone");
  calls.place()("c-desktop");
  // The page that lost its call says its goodbye late.
  calls.ended("c-phone");
  calls.place()("c-tablet");
  expect(movedOn.mock.calls).toEqual([["c-phone", "c-desktop"], ["c-desktop", "c-tablet"]]);
  calls.ended("c-tablet");
  expect(calls.place()("c-later")).toBe(true);
  expect(movedOn).toHaveBeenCalledTimes(2);
  expect(broadcast).toHaveBeenLastCalledWith(taken("c-desktop"));
});

it("tells a call from before a restart that the one that is on took it over, but none the person hung up", () => {
  const calls = new OneCall(vi.fn());
  expect(calls.taken("c-before")).toBeUndefined();
  calls.place()("c-now");
  expect([calls.taken("c-before"), calls.taken("c-now")]).toEqual(["c-now", undefined]);
  calls.place("c-before");
  expect(calls.taken("c-before")).toBeUndefined();
  expect(calls.replay()).toEqual([]);
});

it("hands on a call whose page went away, whichever comes first, its end or the next call", () => {
  const movedOn = vi.fn();
  const calls = new OneCall(vi.fn(), movedOn);
  calls.place()("c-first");
  calls.ended("c-first", false);
  calls.place()("c-second");
  calls.place()("c-third");
  calls.ended("c-second", false);
  expect(movedOn.mock.calls).toEqual([["c-first", "c-second"], ["c-second", "c-third"]]);
  calls.ended("c-third", true);
  calls.place()("c-later");
  expect(movedOn).toHaveBeenCalledTimes(2);
  movedOn.mockClear();
  // The page is still there and names the call it ended.
  calls.ended("c-later", false);
  calls.place("c-later")("c-fourth");
  calls.ended("c-fourth", true);
  calls.place()("c-fifth");
  // A page on 1.0.356 does not say how its call ended.
  calls.ended("c-fifth");
  calls.place()("c-sixth");
  expect(movedOn.mock.calls.filter(([, to]) => to)).toEqual([]);
});

it.each(["its End", "the next call"])("a call hung up before it opened takes nothing over and keeps its line for the last words (known from %s)", from => {
  const broadcast = vi.fn();
  const movedOn = vi.fn();
  const calls = new OneCall(broadcast, movedOn);
  const hangUp = vi.fn();
  calls.place()("c-phone");
  const early = calls.place();
  if (from === "its End") calls.ended("c-early", true);
  const next = calls.place(from === "its End" ? undefined : "c-early");
  expect(early("c-early", hangUp)).toBe(true);
  expect(broadcast).not.toHaveBeenCalled();
  expect(next("c-next")).toBe(true);
  vi.runAllTimers();
  expect(broadcast.mock.calls).toEqual([[taken("c-phone")]]);
  expect(movedOn.mock.calls.filter(([, to]) => to)).toEqual([["c-phone", "c-next"]]);
  expect(hangUp).not.toHaveBeenCalled();
});

it("takes nothing over from a call the person hung up, though its end comes late or never", () => {
  const movedOn = vi.fn();
  const calls = new OneCall(vi.fn(), movedOn);
  calls.place()("c-first");
  // The page names the call it ended, and that one's own end never came.
  calls.place("c-first")("c-second");
  expect(movedOn).not.toHaveBeenCalled();
  // On another device the next call opens before the end of this one is known.
  calls.place()("c-desktop");
  calls.ended("c-second", true);
  expect(movedOn.mock.calls).toEqual([["c-second", "c-desktop"], ["c-second"]]);
});
