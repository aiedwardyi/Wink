// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { liveActivityLabel } from "@/lib/live-activity";
import { isTerminalSkin, SKIN_IDS } from "@/lib/skins";
import { stepClock } from "@/lib/turn-origin";
import { turnPhase, turnStageLabel } from "@/lib/turn-stage";
import type { Message } from "@/state/store";
import { BotAvatar, RoomBotAvatar } from "./Avatar";
import { DockedPresence, TurnPresence } from "./TurnPresence";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("turn presence", () => {
  it("keeps the wait label while no text has arrived", () => {
    const markup = renderToStaticMarkup(createElement(TurnPresence, { avatar: null, visible: true, label: "Responding" }));
    expect(markup).toContain("turn-presence");
    expect(markup).toContain("Responding");
  });

  it("leaves at once when the mascot docks under live text", () => {
    expect(renderToStaticMarkup(createElement(TurnPresence, { avatar: null, visible: false, docked: true }))).toBe("");
  });

  it("docks with its activity label while the reply types out", () => {
    const markup = renderToStaticMarkup(createElement(DockedPresence, { avatar: null, label: "Responding", live: true }));
    expect(markup).toContain("data-turn-mascot");
    expect(markup).toContain("turn-mascot-in");
    expect(markup).toContain("Responding");
  });

  it.each([
    ["terminal", true, "(12s)"],
    ["terminal", false, null],
    ["tui", true, "(12s)"],
  ])("%s docked live=%s shows its elapsed time", (skin, live, shown) => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    document.documentElement.dataset.skin = skin;
    try {
      const markup = renderToStaticMarkup(createElement(DockedPresence, { avatar: null, label: "Responding", live, since: stepClock(() => 88_000, "t") }));
      if (shown) expect(markup).toContain(shown);
      else expect(markup).not.toMatch(/\(\d+s\)/);
    } finally {
      delete document.documentElement.dataset.skin;
      vi.useRealTimers();
    }
  });

  it.each(["precision", "terminal", "community"])("%s shows the elapsed time during a live turn, focused or not", async (skin) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    document.documentElement.dataset.skin = skin;
    const host = document.createElement("div");
    const root = createRoot(host);
    const timer = () => host.textContent?.match(/\(\d+s\)/)?.[0];
    try {
      await act(async () => root.render(createElement(TurnPresence, { avatar: null, visible: true, label: "Thinking", since: stepClock(() => 88_000, "t") })));
      expect(timer()).toBe("(12s)");
      await act(async () => {
        document.documentElement.setAttribute("data-orbit-idle", "blur");
        window.dispatchEvent(new Event("blur"));
        vi.advanceTimersByTime(1_000);
      });
      expect(timer()).toBe("(13s)");
      await act(async () => {
        document.documentElement.removeAttribute("data-orbit-idle");
        window.dispatchEvent(new Event("focus"));
        vi.advanceTimersByTime(1_000);
      });
      expect(timer()).toBe("(14s)");
      await act(async () => root.render(createElement(TurnPresence, { avatar: null, visible: false, label: "Thinking", since: stepClock(() => 88_000, "t") })));
      expect(timer()).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
      document.documentElement.removeAttribute("data-orbit-idle");
      delete document.documentElement.dataset.skin;
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("shows no number for the first 3 seconds, and the line keeps its place for it", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const host = document.createElement("div");
    const root = createRoot(host);
    const number = () => host.querySelector("[data-turn-mascot] > .tabular-nums");
    try {
      for (const view of [
        createElement(TurnPresence, { avatar: null, visible: true, label: "Thinking", since: stepClock(() => 100_000, "t") }),
        createElement(DockedPresence, { avatar: null, live: true, label: "Responding", since: stepClock(() => 100_000, "t") }),
      ]) {
        vi.setSystemTime(100_000);
        await act(async () => root.render(view));
        const place = number();
        expect(place?.className).toContain("min-w-[4ch]");
        expect(place?.textContent).toBe("");
        await act(async () => { vi.advanceTimersByTime(2_999); });
        expect(place?.textContent).toBe("");
        await act(async () => { vi.advanceTimersByTime(1_001); });
        expect(number()).toBe(place);
        expect(place?.textContent).toMatch(/^\([34]s\)$/);
      }
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("turns each number as the step's own second turns, whenever the line came on screen", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const host = document.createElement("div");
    const root = createRoot(host);
    const number = () => host.querySelector("[data-turn-mascot] > .tabular-nums")?.textContent;
    try {
      await act(async () => root.render(createElement(TurnPresence, { avatar: null, visible: true, label: "Thinking", since: stepClock(() => 99_400, "t") })));
      await act(async () => { vi.advanceTimersByTime(2_399); });
      expect(number()).toBe("");
      for (const shown of ["(3s)", "(4s)", "(5s)"]) {
        await act(async () => { vi.advanceTimersByTime(1); });
        expect(number()).toBe(shown);
        await act(async () => { vi.advanceTimersByTime(999); });
        expect(number()).toBe(shown);
      }
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("skips the elapsed tick while the document is hidden", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const host = document.createElement("div");
    const root = createRoot(host);
    const timer = () => host.textContent?.match(/\(\d+s\)/)?.[0];
    try {
      await act(async () => root.render(createElement(DockedPresence, { avatar: null, label: "Responding", live: true, since: stepClock(() => 88_000, "t") })));
      await act(async () => { vi.advanceTimersByTime(5_000); });
      expect(timer()).toBe("(12s)");
      visibility.mockReturnValue("visible");
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(timer()).toBe("(17s)");
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ["wait", "max-w-full", () => createElement(TurnPresence, { avatar: null, visible: true, label: "답변 쓰는 중" })],
    ["docked", "w-max", () => createElement(DockedPresence, { avatar: null, label: "답변 쓰는 중", live: true })],
  ])("keeps the %s label on one line and ends it with an ellipsis", (_name, boxClass, view) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(view());
    const label = host.querySelector(".thinking-shimmer");
    expect(host.querySelector("[data-turn-mascot]")?.className).toContain(boxClass);
    expect(label?.className).toContain("whitespace-nowrap");
    expect(label?.className).toContain("text-ellipsis");
    expect(label?.className).toContain("min-w-0");
    expect(host.querySelector(".thinking-sheen > span")?.className).toContain("text-ellipsis");
  });

  it.each([
    ["wait", () => createElement(TurnPresence, { avatar: null, visible: true, label: "Thinking" })],
    ["docked", () => createElement(DockedPresence, { avatar: null, label: "Responding", live: true })],
  ])("hides the %s sheen in the background, where a paused glare reads as a hung turn", (_name, view) => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(view());
    expect(host.querySelector(".thinking-sheen")?.hasAttribute("data-idle-hide")).toBe(true);
  });

  it("keeps the terminal timer from shrinking beside the label", () => {
    document.documentElement.dataset.skin = "terminal";
    try {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(createElement(DockedPresence, { avatar: null, label: "Responding", live: true, since: stepClock(() => Date.now() - 3000, "t") }));
      const timer = [...host.querySelectorAll("span")].find((el) => /^\(\d+s\)$/.test(el.textContent ?? ""));
      expect(timer?.className).toContain("shrink-0");
    } finally {
      delete document.documentElement.dataset.skin;
    }
  });

  it("fades out in place at turn end, then leaves", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    const root = createRoot(host);
    const render = (live: boolean) => act(async () => root.render(createElement(DockedPresence, { avatar: null, label: "Responding", live })));
    try {
      await render(true);
      await render(false);
      const mascot = host.querySelector("[data-turn-mascot]");
      expect(mascot?.className).toContain("turn-mascot-out");
      expect(mascot?.getAttribute("aria-hidden")).toBe("true");
      expect(host.textContent).not.toContain("Responding");
      await act(async () => { await sleep(320); });
      expect(host.innerHTML).toBe("");
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});

describe("the stage label in a fast tool loop", () => {
  const HOLD = 1_000;
  const running: Message = { id: "a1", at: 2, role: "bot", kind: "activity", tool: { name: "Bash: ls" } };
  const done: Message = { ...running, tool: { name: "Bash: ls", ok: true } };
  let host: HTMLDivElement;
  let root: Root;
  const render = (lastMessage: Message, streaming?: string, visible = true) => {
    const phase = turnPhase({ signal: "started", lastMessage, streaming });
    const label = turnStageLabel(phase, liveActivityLabel(lastMessage));
    return act(async () => root.render(createElement(TurnPresence, { avatar: null, visible, since: stepClock(() => 34_000, "t"), label, instant: phase === "responding" })));
  };
  const advance = (ms: number) => act(async () => vi.advanceTimersByTime(ms));
  const label = () => host.querySelector(".thinking-shimmer")?.firstChild?.textContent;
  const seconds = () => {
    const [, m, s] = host.textContent?.match(/\((?:(\d+)m )?(\d+)s\)/) ?? [];
    return Number(m ?? 0) * 60 + Number(s);
  };

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    host = document.createElement("div");
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("keeps each label up for the hold while the turn timer counts on", async () => {
    await render(done);
    expect(host.textContent).toContain("Waiting for the model(1m 6s)");
    const spans: number[] = [];
    let shown = label();
    let since = Date.now();
    let clock = seconds();
    for (let step = 0; step < 200; step++) {
      if (step % 5 === 0) await render(step % 10 === 0 ? running : done);
      if (label() !== shown) {
        spans.push(Date.now() - since);
        shown = label();
        since = Date.now();
      }
      expect(seconds() - clock).toBeGreaterThanOrEqual(0);
      expect(seconds() - clock).toBeLessThanOrEqual(1);
      clock = seconds();
      await advance(50);
    }
    expect(spans.length).toBeGreaterThan(0);
    expect(Math.min(...spans)).toBeGreaterThanOrEqual(HOLD);
    expect(seconds()).toBe(76);
  });

  it("drops a stage that ends inside the hold and lands one that outlasts it", async () => {
    await render(done);
    const idle = vi.getTimerCount();
    await advance(500);
    await render(running);
    await advance(30);
    await render(done);
    expect(label()).toBe("Waiting for the model");
    expect(vi.getTimerCount()).toBe(idle);
    await render(running);
    await advance(HOLD - 531);
    expect(label()).toBe("Waiting for the model");
    await advance(1);
    expect(label()).toBe("Thinking");
    expect(vi.getTimerCount()).toBe(idle);
  });

  it("drops a hint at once when its label turned into one during the hold", async () => {
    const show = (text: string, wrap = false) => act(async () => root.render(createElement(TurnPresence, { avatar: null, visible: true, label: text, wrap })));
    await show("Thinking");
    await advance(500);
    await show("Claude hasn't replied in 2 min");
    await show("Claude hasn't replied in 2 min", true);
    await advance(500);
    expect(label()).toBe("Claude hasn't replied in 2 min");
    await show("Waiting for the model");
    expect(label()).toBe("Waiting for the model");
  });

  it("shows Responding at once", async () => {
    await render(done);
    await advance(100);
    await render(done, "");
    expect(label()).toBe("Responding");
  });

  it("starts the hold over when the label comes back on screen", async () => {
    await render(done);
    await advance(100);
    await render(done, undefined, false);
    await advance(5_000);
    await render(running);
    expect(label()).toBe("Thinking");
    await render(done);
    expect(label()).toBe("Thinking");
    await advance(HOLD);
    expect(label()).toBe("Waiting for the model");
  });
});

describe("working ring", () => {
  it("keeps the terminal glyph until the model is known", () => {
    document.documentElement.dataset.skin = "terminal";
    try {
      expect(renderToStaticMarkup(createElement(TurnPresence, { avatar: null, visible: true }))).toContain("✽");
    } finally {
      delete document.documentElement.dataset.skin;
    }
  });

  it("keeps the provider initial in the same slot as a logo", () => {
    document.documentElement.dataset.skin = "terminal";
    try {
      const row = document.createElement("div");
      for (const driverKind of ["codex", "customAgent"]) {
        row.innerHTML = renderToStaticMarkup(createElement(TurnPresence, { avatar: null, driverKind, visible: true }));
        const slot = row.querySelector(".term-blink");
        expect(slot?.classList.contains("size-[15px]")).toBe(true);
        expect(slot?.textContent).toBe(driverKind === "codex" ? "" : "C");
      }
    } finally {
      delete document.documentElement.dataset.skin;
    }
  });

  it.each(SKIN_IDS.filter(isTerminalSkin))("shows the model icon in the %s working row and reply", (skin) => {
    document.documentElement.dataset.skin = skin;
    try {
      for (const driverKind of ["claudeAgent", "codex", "geminiAgent", "grokAgent", "museAgent"]) {
        const props = { avatar: null, driverKind, label: "Thinking" };
        expect(renderToStaticMarkup(createElement(TurnPresence, { ...props, visible: true }))).toContain("<svg");
        expect(renderToStaticMarkup(createElement(DockedPresence, { ...props, live: true }))).toContain("<svg");
      }
    } finally {
      delete document.documentElement.dataset.skin;
    }
  });

  const rows = {
    row: (avatar: ReactNode) => renderToStaticMarkup(createElement(TurnPresence, { avatar, visible: true, label: "Thinking" })),
    docked: (avatar: ReactNode) => renderToStaticMarkup(createElement(DockedPresence, { avatar, label: "Thinking", live: true })),
  };

  it.each([
    ["row", { name: "Marketing", color: "white", mascotStyle: "icon-11" }],
    ["row", { name: "Marketing", color: "white" }],
    ["docked", { name: "Marketing", color: "white", mascotStyle: "icon-11" }],
  ] as const)("%s: a room bot's ring hugs its face like a 1:1 bot's", (spot, bot) => {
    const room = rows[spot](createElement(RoomBotAvatar, { bot, size: 36 }));
    expect(room).toContain("data-orbit-ring");
    expect(room).not.toContain("orbit-ring--hole");
    expect(room).toBe(rows[spot](createElement(BotAvatar, { bot, size: 36 })));
  });
});
