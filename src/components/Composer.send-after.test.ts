// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { setDraftAttachments } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { StoreProvider, useStore, type Bot } from "@/state/store";

import { Composer } from "./Composer";

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot = (instanceId: string): Bot => ({
  id: `bot-${instanceId}`, threadId: `thread-${instanceId}`, name: "Scout", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: true, activity: "working",
  modelSelection: { instanceId, model: "m" },
});

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount(subject: Bot, coarse = false, instancesReady = true) {
  const bodies: Array<{ text?: string; deliver?: string; sendId?: string }> = [];
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: coarse && query === "(pointer: coarse)", addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [subject, { ...bot("peer"), name: "Peer" }], groups: [], computerControl: {} });
    if (path === "/api/instances") {
      if (!instancesReady) return new Promise<Response>(() => {});
      return Response.json({ instances: [
        { instanceId: "steers", capabilities: { queueing: true } },
        { instanceId: "waits", capabilities: {} },
        { instanceId: "vision", capabilities: { queueing: true, images: true } },
      ] });
    }
    if (init?.method === "POST" && path.endsWith("/messages")) {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, queued: true, queueId: `q${bodies.length}`, threadId: subject.threadId }, { status: 202 });
    }
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  let instances = 0;
  let hydrated = false;
  function Probe() {
    const { state } = useStore();
    instances = state.instances.length;
    hydrated = state.hydrated;
    return createElement(Composer, { bot: subject });
  }
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Probe))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  await vi.waitFor(() => expect(hydrated).toBe(true));
  if (instancesReady) await vi.waitFor(() => expect(instances).toBe(3));
  const box = host.querySelector("textarea")!;
  const type = (value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
  await type("hello");
  const sendButton = () => {
    const button = host.querySelector<HTMLButtonElement>("button[aria-label^='Send'], button[aria-label^='Tap to send']");
    if (!button) throw new Error("send button did not render");
    return button;
  };
  const press = (init: KeyboardEventInit) =>
    act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true, ...init })));
  const touchSend = (kind: string, point = { clientX: 5, clientY: 5 }) =>
    act(async () => {
      const event = new Event(kind, { bubbles: true, cancelable: true });
      Object.defineProperty(event, "touches", { value: kind === "touchend" ? [] : [point] });
      sendButton().dispatchEvent(event);
    });
  return { bodies, box, host, type, sendButton, press, touch: touchSend };
}

describe("send after this turn", () => {
  it.each([{ ctrlKey: true }, { metaKey: true }])("sends after the turn while mentions are open: %s", async (mod) => {
    const ui = await mount(bot("steers"));
    await ui.type("@P");
    await act(async () => {
      ui.box.setSelectionRange(2, 2);
      ui.box.dispatchEvent(new KeyboardEvent("keyup", { key: "P", bubbles: true }));
    });
    expect(ui.host.textContent).toContain("Peer");
    await ui.press(mod);
    expect(ui.bodies).toEqual([expect.objectContaining({ text: "@P", deliver: "after" })]);
    await ui.type("@P");
    await act(async () => {
      ui.box.setSelectionRange(2, 2);
      ui.box.dispatchEvent(new KeyboardEvent("keyup", { key: "P", bubbles: true }));
    });
    await ui.press({});
    expect(ui.box.value).toBe("@Peer ");
    expect(ui.bodies).toHaveLength(1);
  });

  it("picks the mention on an Enter whose Ctrl is left over from a paste", async () => {
    const ui = await mount(bot("steers"));
    await act(async () => {
      ui.box.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", code: "ControlLeft", ctrlKey: true, bubbles: true }));
      ui.box.dispatchEvent(new KeyboardEvent("keydown", { key: "v", code: "KeyV", ctrlKey: true, bubbles: true }));
    });
    await ui.type("@P");
    await act(async () => {
      ui.box.setSelectionRange(2, 2);
      ui.box.dispatchEvent(new KeyboardEvent("keyup", { key: "v", code: "KeyV", ctrlKey: true, bubbles: true }));
    });
    await ui.press({ ctrlKey: true });
    expect(ui.box.value).toBe("@Peer ");
    expect(ui.bodies).toHaveLength(0);
  });

  it("still sends after the turn when Ctrl+Enter ends a Korean word", async () => {
    const ui = await mount(bot("steers"));
    await act(async () => {
      ui.box.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      ui.box.dispatchEvent(new KeyboardEvent("keydown", { key: "Control", code: "ControlLeft", ctrlKey: true, isComposing: true, bubbles: true }));
      ui.box.dispatchEvent(new KeyboardEvent("keydown", { key: "Process", code: "Enter", keyCode: 229, ctrlKey: true, isComposing: true, bubbles: true }));
      const end = new Event("compositionend", { bubbles: true });
      Object.defineProperty(end, "data", { value: "요" });
      ui.box.dispatchEvent(end);
    });
    await ui.press({ ctrlKey: true });
    await vi.waitFor(() => expect(ui.bodies).toEqual([expect.objectContaining({ text: "hello", deliver: "after" })]));
  });

  it("keeps a failed after-turn send retryable without a newer draft", async () => {
    const ui = await mount(bot("steers"));
    const served = globalThis.fetch;
    let fail = true;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).endsWith("/messages") && fail) {
        fail = false;
        ui.bodies.push(JSON.parse(String(init.body)));
        return Promise.resolve(Response.json({ error: "offline" }, { status: 500 }));
      }
      return served(url, init);
    }));
    await ui.press({ ctrlKey: true });
    const retry = () => Array.from(ui.host.querySelectorAll("button")).find((button) => button.textContent === "Retry");
    await vi.waitFor(() => expect(retry()).toBeDefined());
    await act(async () => retry()!.click());
    expect(ui.bodies).toHaveLength(2);
    expect(ui.bodies[1]).toMatchObject({ text: "hello", deliver: "after", sendId: ui.bodies[0]!.sendId });
  });

  it.each([
    { supported: true, after: false },
    { supported: false, after: false },
    { supported: true, after: true },
    { supported: false, after: true },
  ])("checks pictures against the pending model, supported=$supported after=$after", async ({ supported, after }) => {
    const subject = bot(supported ? "steers" : "vision");
    subject.pendingModelSelection = { instanceId: supported ? "vision" : "steers", model: "next" };
    setDraftAttachments(localStorage, `bot:${subject.id}:${subject.threadId}`, [{
      kind: "image", id: "image", path: "/tmp/image.png", name: "image.png", size: 3, mime: "image/png",
    }]);
    const ui = await mount(subject);
    if (after) await ui.press({ ctrlKey: true });
    else await act(async () => ui.sendButton().click());
    expect(ui.bodies).toHaveLength(supported ? 1 : 0);
    if (supported) {
      expect(ui.bodies[0]?.text).toContain("attached-image");
      if (after) expect(ui.bodies[0]).toMatchObject({ deliver: "after" });
    } else {
      expect(ui.box.value).toBe("hello");
      expect(ui.host.textContent).toContain(t("composer.imageUnsupported"));
    }
  });

  it.each([false, true])("keeps a large picture with an inline preview for a model that can see it, after=%s", async (after) => {
    const subject = bot("vision");
    subject.pendingModelSelection = { instanceId: "steers", model: "next" };
    setDraftAttachments(localStorage, `bot:${subject.id}:${subject.threadId}`, [{
      kind: "file", id: "photo", path: "/tmp/photo.png", name: "photo.png", size: 14_000_000, type: "image/png", preview: "/tmp/small.png",
    }]);
    const ui = await mount(subject);
    if (after) await ui.press({ ctrlKey: true });
    else await act(async () => ui.sendButton().click());
    expect(ui.bodies).toHaveLength(0);
    expect(ui.box.value).toBe("hello");
    expect(ui.host.textContent).toContain(t("composer.imageUnsupported"));
  });

  it.each([false, true])("sends after-turn intent before capabilities load, coarse=%s", async (coarse) => {
    const ui = await mount(bot("steers"), coarse, false);
    if (coarse) {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      await ui.touch("touchstart");
      await act(async () => vi.advanceTimersByTime(500));
      vi.useRealTimers();
      await act(async () => ui.box.dispatchEvent(new Event("touchstart", { bubbles: true })));
    } else {
      await ui.press({ ctrlKey: true });
    }
    await vi.waitFor(() => expect(ui.bodies).toHaveLength(1));
    expect(ui.bodies[0]).toMatchObject({ deliver: "after" });
  });

  it("preserves after-turn intent through repeated retries beside a newer draft", async () => {
    const ui = await mount(bot("steers"));
    const served = globalThis.fetch;
    let finish: (response: Response) => void = () => undefined;
    let failures = 2;
    vi.stubGlobal("fetch", vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST" && String(url).endsWith("/messages") && failures-- > 0) {
        ui.bodies.push(JSON.parse(String(init.body)));
        return new Promise<Response>((resolve) => { finish = resolve; });
      }
      return served(url, init);
    }));
    await ui.press({ ctrlKey: true });
    await ui.type("newer draft");
    for (let attempt = 0; attempt < 2; attempt++) {
      await act(async () => finish(Response.json({ error: "offline" }, { status: 500 })));
      const retry = () => Array.from(ui.host.querySelectorAll("button")).find((button) => button.textContent === "Retry");
      await vi.waitFor(() => expect(retry()).toBeDefined());
      await act(async () => retry()!.click());
      await vi.waitFor(() => expect(ui.bodies).toHaveLength(attempt + 2));
      expect(ui.bodies[attempt + 1]).toMatchObject({ text: "hello", deliver: "after" });
      expect(ui.box.value).toBe("newer draft");
    }
  });

  it("sends Enter into the turn and Ctrl+Enter or Cmd+Enter after it", async () => {
    const ui = await mount(bot("steers"));
    await ui.press({});
    for (const mod of [{ ctrlKey: true }, { metaKey: true }]) {
      await ui.type("again");
      await ui.press(mod);
    }
    await vi.waitFor(() => expect(ui.bodies).toHaveLength(3));
    expect(ui.bodies[0]).not.toHaveProperty("deliver");
    expect(ui.bodies.slice(1)).toEqual([
      expect.objectContaining({ text: "again", deliver: "after" }),
      expect.objectContaining({ text: "again", deliver: "after" }),
    ]);
  });

  it("lets the user type while an approval is pending and sends the line after the turn", async () => {
    const subject = bot("steers");
    subject.messages = [{
      id: "ask", role: "bot", kind: "options", at: 1,
      card: { title: "Approval needed", subtitle: "rm", options: ["Allow", "Deny"], requestId: "r1", tool: "Bash" },
    }];
    const ui = await mount(subject);
    expect(ui.host.querySelector("[data-pending-approval]")).not.toBeNull();
    const allow = ui.host.querySelector("[data-term-choices] button:last-child")!;
    const enter = (repeat: boolean) => allow.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true }));
    expect(enter(false)).toBe(true);
    expect(enter(true)).toBe(false);
    expect(ui.box.disabled).toBe(false);
    await ui.press({});
    await vi.waitFor(() => expect(ui.bodies).toEqual([expect.objectContaining({ text: "hello", deliver: "after" })]));
  });

  it("keeps Shift+Enter a newline and never sends mid-composition", async () => {
    const ui = await mount(bot("steers"));
    await ui.press({ shiftKey: true });
    await act(async () => ui.box.dispatchEvent(new Event("compositionstart", { bubbles: true })));
    await ui.press({ ctrlKey: true, isComposing: true });
    expect(ui.bodies).toHaveLength(0);
  });

  it("acts like Enter on an engine that cannot steer", async () => {
    const ui = await mount(bot("waits"));
    await ui.press({ ctrlKey: true });
    await vi.waitFor(() => expect(ui.bodies).toHaveLength(1));
    expect(ui.bodies[0]).toMatchObject({ deliver: "after" });
  });

  it("names the choice in the Send title", async () => {
    expect((await mount(bot("steers"))).sendButton().title).toBe("Send now. Ctrl+Enter sends after this turn");
    await unmount?.();
    expect((await mount(bot("steers"), true)).sendButton().getAttribute("aria-label")).toBe("Tap to send now. Hold to send after this turn");
  });

  it.each(["pointerup", "pointercancel"])("shows the press from touch down until %s, without sending", async (lift) => {
    const ui = await mount(bot("steers"), true);
    const button = ui.sendButton();
    const reverse = vi.fn();
    const animate = vi.fn((_frames: Keyframe[], _options: KeyframeAnimationOptions) => ({ reverse }));
    Object.defineProperty(button, "animate", { value: animate });
    const point = (type: string, pointerType = "touch") => act(async () => {
      button.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType, isPrimary: true }));
    });
    await point("pointerdown", "mouse");
    button.disabled = true;
    await point("pointerdown");
    expect(animate).not.toHaveBeenCalled();
    button.disabled = false;
    await point("pointerdown");
    expect(animate).toHaveBeenCalledOnce();
    const [frames, options] = animate.mock.calls[0]!;
    expect({ last: frames.at(-1), fill: options.fill }).toEqual({ last: { scale: "0.97" }, fill: "forwards" });
    expect(reverse).not.toHaveBeenCalled();
    await point(lift);
    await point(lift);
    expect(reverse).toHaveBeenCalledOnce();
    expect(ui.bodies).toHaveLength(0);
    await act(async () => button.click());
    expect(ui.bodies).toHaveLength(1);
  });

  it("sends after the turn on a long press, once, with no menu or stray click", async () => {
    const ui = await mount(bot("steers"), true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const early = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => ui.sendButton().dispatchEvent(early));
    expect(early.defaultPrevented).toBe(true);
    await ui.touch("touchstart");
    await act(async () => vi.advanceTimersByTime(499));
    expect(ui.bodies).toHaveLength(0);
    await act(async () => vi.advanceTimersByTime(1));
    vi.useRealTimers();
    await vi.waitFor(() => expect(ui.bodies).toEqual([expect.objectContaining({ text: "hello", deliver: "after" })]));
    // Send is gone now, so the hold's tail lands on whatever took its place
    const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => ui.box.dispatchEvent(menu));
    await act(async () => ui.box.dispatchEvent(click));
    expect(menu.defaultPrevented).toBe(true);
    expect(click.defaultPrevented).toBe(true);
    await act(async () => ui.box.dispatchEvent(new Event("touchstart", { bubbles: true })));
    const later = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => ui.box.dispatchEvent(later));
    expect(later.defaultPrevented).toBe(false);
    expect(ui.bodies).toHaveLength(1);
  });

  it("sends a tap now and lets a moved finger cancel the hold", async () => {
    const ui = await mount(bot("steers"), true);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    await ui.touch("touchstart");
    await ui.touch("touchmove", { clientX: 40, clientY: 5 });
    await act(async () => vi.advanceTimersByTime(600));
    expect(ui.bodies).toHaveLength(0);
    await ui.touch("touchstart");
    await act(async () => vi.advanceTimersByTime(100));
    await ui.touch("touchend");
    vi.useRealTimers();
    await act(async () => ui.sendButton().click());
    await vi.waitFor(() => expect(ui.bodies).toHaveLength(1));
    expect(ui.bodies[0]).toMatchObject({ text: "hello" });
    expect(ui.bodies[0]).not.toHaveProperty("deliver");
  });

  it("lets a second tap on the Send spot land without stopping the turn", async () => {
    const ui = await mount(bot("steers"), true);
    const stops = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/interrupt"));
    vi.useFakeTimers({ toFake: ["Date"] });
    await act(async () => ui.sendButton().click());
    await vi.waitFor(() => expect(ui.bodies).toHaveLength(1));
    const stop = ui.host.querySelector<HTMLButtonElement>("button[aria-label='Stop this turn']")!;
    await act(async () => stop.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 })));
    expect(stops()).toHaveLength(0);
    await act(async () => stop.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    expect(stops()).toHaveLength(1);
  });

  it("stops the turn on one Stop click right after Enter sends", async () => {
    const ui = await mount(bot("steers"));
    const stops = () => vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith("/interrupt"));
    await ui.press({});
    await vi.waitFor(() => expect(ui.bodies).toHaveLength(1));
    const stop = ui.host.querySelector<HTMLButtonElement>("button[aria-label='Stop this turn']")!;
    await act(async () => stop.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })));
    expect(stops()).toHaveLength(1);
  });
});
