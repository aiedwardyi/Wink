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
  expect([calls.taken("c-phone"), calls.taken("c-desktop")]).toEqual([expect.any(Number), undefined]);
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
