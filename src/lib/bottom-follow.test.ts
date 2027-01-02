// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";

import { BOTTOM_FOLLOW_THRESHOLD, readerLeavesBottom, scrollToFollowBottom, shouldResumeBottomFollow } from "./bottom-follow";

describe("shouldResumeBottomFollow", () => {
  it("does not re-pin a small upward scroll inside the near-bottom zone", () => {
    expect(
      shouldResumeBottomFollow({
        following: false,
        previousScrollTop: 1_000,
        scrollTop: 992,
        distanceFromBottom: 8,
      }),
    ).toBe(false);
  });

  it("re-pins after scrolling downward to the end", () => {
    expect(
      shouldResumeBottomFollow({
        following: false,
        previousScrollTop: 992,
        scrollTop: 1_000,
        distanceFromBottom: 0,
      }),
    ).toBe(true);
  });

  it("stays detached while downward movement remains away from the end", () => {
    expect(
      shouldResumeBottomFollow({
        following: false,
        previousScrollTop: 500,
        scrollTop: 600,
        distanceFromBottom: BOTTOM_FOLLOW_THRESHOLD,
      }),
    ).toBe(false);
  });

  it("does not re-pin in the old 48px magnet zone", () => {
    expect(
      shouldResumeBottomFollow({
        following: false,
        previousScrollTop: 952,
        scrollTop: 960,
        distanceFromBottom: 40,
      }),
    ).toBe(false);
  });

  it("does nothing when bottom-follow is already active", () => {
    expect(
      shouldResumeBottomFollow({
        following: true,
        previousScrollTop: 992,
        scrollTop: 1_000,
        distanceFromBottom: 0,
      }),
    ).toBe(false);
  });
});

describe("readerLeavesBottom", () => {
  const makeBox = (dims: { scrollTop: number; scrollHeight: number; clientHeight: number; clientWidth: number }) => {
    const state = { ...dims };
    const el = {
      get scrollTop() { return state.scrollTop; },
      set scrollTop(v: number) { state.scrollTop = v; },
      get scrollHeight() { return state.scrollHeight; },
      get clientHeight() { return state.clientHeight; },
      get clientWidth() { return state.clientWidth; },
      scrollTo(to?: ScrollToOptions) { state.scrollTop = Math.min(Number(to?.top ?? 0), state.scrollHeight - state.clientHeight); },
    } as unknown as HTMLElement;
    return { el, state };
  };

  it("ignores an upward scrollTop shift caused by the chat widening", () => {
    const { el, state } = makeBox({ scrollTop: 2_400, scrollHeight: 3_000, clientHeight: 600, clientWidth: 560 });
    scrollToFollowBottom(el);
    state.clientWidth = 920;
    state.scrollHeight = 3_115;
    state.scrollTop = 2_340;
    expect(readerLeavesBottom({ currentTarget: el, nativeEvent: { target: el }, timeStamp: 100 } as unknown as React.UIEvent<HTMLElement>)).toBe(false);
  });

  it("still detects a real upward scroll when width did not change", () => {
    const { el, state } = makeBox({ scrollTop: 2_400, scrollHeight: 3_000, clientHeight: 600, clientWidth: 560 });
    scrollToFollowBottom(el);
    state.scrollTop = 2_200;
    expect(readerLeavesBottom({ currentTarget: el, nativeEvent: { target: el }, timeStamp: 100 } as unknown as React.UIEvent<HTMLElement>)).toBe(true);
  });
});
