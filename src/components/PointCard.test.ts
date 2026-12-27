// @vitest-environment happy-dom
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { activeLocale, applyLocale } from "@/lib/i18n";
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
  const grow = vi.fn(async (height: number) => Math.min(height, 799));
  let receive: (update: PointUpdate) => void;
  vi.stubGlobal("point", { submit, close, open, size, grow, watch(fn: typeof receive) { receive = fn; return () => {}; } });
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
  return { host, type, key, update, input, arrow, submit, close, open, size, grow };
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
  expect(submit).toHaveBeenCalledExactlyOnceWith("");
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

it.each([["en", "Screenshot"], ["ko", "스크린샷"]] as const)("names a screenshot sent alone in %s: %s beside the app's icon", (language, word) => {
  const before = activeLocale();
  onTestFinished(() => applyLocale(before));
  applyLocale(language);
  const { host, key, update } = mount();
  const questions = () => [...host.querySelectorAll('[data-orbit-message="user"]')]
    .map(row => [row.querySelector("img")?.getAttribute("src"), row.querySelector("[data-orbit-message-content]")?.textContent]);
  key();
  expect(questions()).toEqual([[undefined, word]]);
  update({ type: "icon", icon: "aWNvbg==" });
  expect(questions()).toEqual([["data:image/png;base64,aWNvbg==", word]]);
  update({ type: "accepted", sendId: "one" });
  expect(questions()).toEqual([["data:image/png;base64,aWNvbg==", word]]);
  update({ type: "chat", rows: [{ id: "one", question: true, text: "" }, { id: "answer", text: "A menu." }] });
  expect(questions()).toEqual([["data:image/png;base64,aWNvbg==", word]]);
});

it("an empty Enter after the first question does nothing and the arrow is gray, a typed one goes", () => {
  const { type, key, update, arrow, submit } = mount();
  key();
  update({ type: "accepted", sendId: "one" });
  expect(arrow.disabled).toBe(true);
  key();
  type("  ");
  key();
  expect(submit).toHaveBeenCalledExactlyOnceWith("");
  type("Next");
  expect(arrow.disabled).toBe(false);
  key();
  expect(submit.mock.calls).toEqual([[""], ["Next"]]);
});

it.each([["captureError", true, 1], ["sendError", false, 2]] as const)("after %s the box is empty again, and Enter sends only what still can go", (type, gray, sends) => {
  const { host, input, key, update, arrow, submit } = mount();
  key();
  update({ type, sendId: "one" });
  expect(input.value).toBe("");
  expect(host.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  expect(host.querySelector("header")).toBeNull();
  expect(arrow.disabled).toBe(gray);
  key();
  expect(submit.mock.calls).toEqual(Array(sends).fill([""]));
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

it.each(["empty", "typing", "sending", "answer"])("closes on a click right beside it while %s, never inside", (phase) => {
  const { host, type, key, update, close } = mount();
  if (phase !== "empty") type("Why?");
  if (phase !== "typing" && phase !== "empty") key();
  if (phase === "answer") update({ type: "accepted", sendId: "one" });
  host.querySelector("textarea")!.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  host.querySelector("header")?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(close).not.toHaveBeenCalled();
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(close).toHaveBeenCalledOnce();
});

it("leaves window blur to the window host so a handshake blur cannot close an empty box", () => {
  const { close } = mount();
  window.dispatchEvent(new Event("blur"));
  expect(close).not.toHaveBeenCalled();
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

it("asks the window for the answer's height, grows only to what it gives, and never back", async () => {
  const { host, type, key, update, grow } = mount();
  type("Why?");
  key();
  update({ type: "accepted", sendId: "q" });
  const box = host.querySelector("main")!;
  const list = host.querySelector<HTMLElement>('[role="log"]')!;
  const answer = (text: string, content: number) => {
    Object.defineProperty(box, "offsetHeight", { configurable: true, value: 384 });
    Object.defineProperties(list, { clientHeight: { configurable: true, value: 250 }, scrollHeight: { configurable: true, value: content } });
    update({ type: "chat", rows: [{ id: "q", question: true, text: "Why?" }, { id: "a", text }] });
  };
  answer("A long answer", 700);
  expect(grow).toHaveBeenCalledExactlyOnceWith(834);
  expect(box.style.getPropertyValue("--point-height")).toBe("");
  await vi.waitFor(() => expect(box.style.getPropertyValue("--point-height")).toBe("799px"));
  answer("Short", 250);
  expect(grow).toHaveBeenCalledOnce();
  expect(box.style.getPropertyValue("--point-height")).toBe("799px");
});
