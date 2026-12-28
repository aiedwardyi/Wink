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
  const size = vi.fn();
  let receive: (update: PointUpdate) => void;
  vi.stubGlobal("point", { submit, close, size, watch(fn: typeof receive) { receive = fn; return () => {}; } });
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
  const arrow = host.querySelector<HTMLButtonElement>(".point-entry button")!;
  return { host, type, key, update, input, arrow, submit, close };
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

it.each([["Enter", ""], ["Enter", " \n "], ["the arrow", ""]])("sends the screenshot alone once on %s with %j in the box, the arrow lit from the start", (via, text) => {
  const { type, key, arrow, submit } = mount();
  type(text);
  expect(arrow.disabled).toBe(false);
  key("Enter", { repeat: true });
  expect(submit).not.toHaveBeenCalled();
  if (via === "Enter") key();
  else flushSync(() => arrow.click());
  key();
  key("Enter", { repeat: true });
  flushSync(() => arrow.click());
  expect(submit).toHaveBeenCalledExactlyOnceWith(text);
});

it("keeps Enter from the empty box while a Korean letter is being put together", () => {
  const { input, key, submit } = mount();
  input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  key("Enter", { isComposing: true, keyCode: 229 });
  key();
  expect(submit).not.toHaveBeenCalled();
  input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
  key();
  expect(submit).toHaveBeenCalledExactlyOnceWith("");
});

it.each(["captureError", "sendError"] as const)("restores the exact question after %s", type => {
  const { host, input, update, arrow, key, submit } = mount();
  const draft = "  what\nchanged?";
  update({ type, draft });
  expect(input.value).toBe(draft);
  expect(host.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  expect(arrow.disabled).toBe(type === "captureError");
  key();
  if (type === "captureError") expect(submit).not.toHaveBeenCalled();
  else expect(submit).toHaveBeenCalledExactlyOnceWith(draft);
});

it("keeps the draft if the picture fails while typing", () => {
  const { input, type, update, arrow } = mount();
  type("Look");
  update({ type: "captureError" });
  expect(input.value).toBe("Look");
  expect(arrow.disabled).toBe(true);
});

it.each(["empty", "typing", "failed"])("Esc and a click beside the box close it while %s", phase => {
  const { key, type, update, close, input } = mount();
  if (phase === "typing") type("Why?");
  if (phase === "failed") update({ type: "sendError", draft: "" });
  input.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(close).not.toHaveBeenCalled();
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(close).toHaveBeenCalledOnce();
  key("Escape");
  expect(close).toHaveBeenCalledTimes(2);
});

it("leaves window blur to the window host so a handshake blur cannot close an empty box", () => {
  const { close } = mount();
  window.dispatchEvent(new Event("blur"));
  expect(close).not.toHaveBeenCalled();
});

it("Enter never grows an answer and a trailing Escape cannot dismiss a second window", () => {
  const { host, type, key, submit, close } = mount();
  type("  Where?\n");
  key();
  expect(host.querySelector('[role="log"]')).toBeNull();
  expect(host.querySelector("main")!.style.visibility).toBe("hidden");
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(submit).toHaveBeenCalledExactlyOnceWith("  Where?\n");
  expect(key("Escape").defaultPrevented).toBe(true);
  expect(close).not.toHaveBeenCalled();
});
