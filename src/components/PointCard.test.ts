// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { PointCard } from "./PointCard";

let unmount: () => void;
afterEach(() => { unmount(); vi.unstubAllGlobals(); });

function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const submit = vi.fn();
  const close = vi.fn();
  const open = vi.fn();
  const size = vi.fn();
  let receive: (update: PointUpdate) => void;
  vi.stubGlobal("point", { submit, close, open, size, watch(fn: typeof receive) { receive = fn; return () => {}; } });
  const target: PointTarget = {
    name: "봇", placeholder: "Message 봇", profile: { name: "봇", color: "blue" },
    botId: "one", threadId: "chat", locale: "en", skin: "wink", title: "Ask", untitled: "Untitled",
    face: "", accent: "#2266aa", font: "sans-serif", geometry: "soft",
  };
  unmount = () => { root.unmount(); host.remove(); };
  flushSync(() => root.render(createElement(PointCard, { target })));
  const input = host.querySelector("textarea")!;
  function type(text: string) {
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
  function key(key = "Enter", extra = {}) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra });
    flushSync(() => input.dispatchEvent(event));
    return event;
  }
  function update(event: PointUpdate) { flushSync(() => receive(event)); }
  return { host, type, key, update, input, submit, close, open, size };
}

it("composition and Shift+Enter do not send, a held Enter sends once", () => {
  const { input, type, key, submit } = mount();
  type("안녕");
  input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  key();
  key("Enter", { isComposing: true, keyCode: 229 });
  input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "녕" }));
  expect(key("Enter", { shiftKey: true }).defaultPrevented).toBe(false);
  expect(submit).not.toHaveBeenCalled();
  key();
  key("Enter", { repeat: true });
  key();
  expect(submit).toHaveBeenCalledExactlyOnceWith("안녕");
});

it("shows the app's icon beside the first question only", () => {
  const { host, type, key, update } = mount();
  update({ type: "icon", icon: "aWNvbg==" });
  type("First");
  key();
  const icons = () => [...host.querySelectorAll<HTMLImageElement>('[data-orbit-message="user"] > img')]
    .map(icon => [icon.getAttribute("src"), icon.parentElement!.textContent]);
  expect(icons()).toEqual([["data:image/png;base64,aWNvbg==", "First"]]);
  update({ type: "accepted", sendId: "one" });
  type("Next");
  key();
  expect(icons()).toEqual([["data:image/png;base64,aWNvbg==", "First"]]);
});

it.each(["captureError", "sendError"] as const)("returns the exact question after %s", (type) => {
  const card = mount();
  card.type("  what\nchanged?");
  card.key();
  card.update({ type, sendId: "one" });
  expect(card.input.value).toBe("  what\nchanged?");
  expect(card.host.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  expect(card.host.querySelector("header")).toBeNull();
});

it("renders markdown and a handoff, then accepts the next question", () => {
  const { host, type, key, update, submit, open, close } = mount();
  type("First");
  key();
  update({ type: "accepted", sendId: "one" });
  const text = "**Done**\n\n- [Review](https://example.com)\n- `change`";
  update({ type: "chat", rows: [{ id: "one", question: true, text: "First" }, { id: "answer", text }], needs: "approval" });
  expect(host.querySelector("strong")?.textContent).toBe("Done");
  expect(host.querySelectorAll("li")).toHaveLength(2);
  expect(host.querySelector("a")?.textContent).toBe("Review");
  expect(host.querySelector("code")?.textContent).toBe("change");
  expect(host.textContent).toContain("Open in Wink");
  host.querySelector<HTMLButtonElement>(".point-handoff")!.click();
  host.querySelector<HTMLButtonElement>("header button:last-child")!.click();
  host.querySelector<HTMLButtonElement>("header button:first-child")!.click();
  expect(open.mock.calls).toEqual([[], []]);
  expect(close.mock.calls).toEqual([[]]);
  type("Next");
  key();
  expect(submit.mock.calls).toEqual([["First"], ["Next"]]);
  update({ type: "sendError", sendId: "two" });
  expect(host.querySelector("textarea")!.value).toBe("Next");
  expect(host.textContent).toContain("Done");
});

it.each(["empty", "typing", "sending", "failed", "answer"])("Esc closes while %s", (phase) => {
  const { key, type, update, close } = mount();
  if (phase !== "empty") type("Why?");
  if (phase !== "typing" && phase !== "empty") key();
  if (phase === "failed") update({ type: "captureError" });
  if (phase === "answer") update({ type: "accepted", sendId: "q" });
  key("Escape");
  expect(close).toHaveBeenCalledOnce();
});

it.each([
  ["elsewhere", () => window.dispatchEvent(new Event("blur"))],
  ["right beside it", () => document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }))],
])("closes an empty box on a click %s, never words or a chat", (_place, away) => {
  const { host, type, key, update, close } = mount();
  host.querySelector("textarea")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  type("Half a question");
  away();
  key();
  away();
  update({ type: "accepted", sendId: "one" });
  away();
  expect(close).not.toHaveBeenCalled();
  unmount();
  const empty = mount();
  empty.type("  ");
  away();
  expect(empty.close).toHaveBeenCalledOnce();
});

it.each([["", false], [" without any motion when that is reduced", true]])("gives the window the card's size first, then grows%s", (_name, reduced) => {
  const steps: string[] = [];
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  const animate = vi.spyOn(HTMLElement.prototype, "animate").mockImplementation(() => { steps.push("grow"); return new Animation(); });
  const { type, key, size } = mount();
  size.mockImplementation(() => steps.push("size"));
  type("Grow");
  key();
  expect(steps).toEqual(reduced ? ["size"] : ["size", "grow", "grow"]);
  animate.mockRestore();
});
