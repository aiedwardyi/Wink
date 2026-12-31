// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Message } from "@/state/store";
import { OptionCard } from "./OptionCard";

const dispatch = vi.fn();
vi.mock("@/state/store", () => ({ useStoreDispatch: () => dispatch, useStoreSelect: () => undefined }));

let host: HTMLDivElement;
let root: Root;
const box = () => host.querySelector("input")!;
const leave = () => act(async () => root.render(null));
const show = (botId: string, id: string, answered?: string) => {
  const message: Message = {
    id, role: "bot", kind: "options", at: 1,
    card: { title: "Question", subtitle: "Which file?", options: ["main.ts"], requestId: "req", answered },
  };
  return act(async () => root.render(createElement(OptionCard, { botId, message })));
};
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(), text);
  box().dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  dispatch.mockClear();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("a question's own answer", () => {
  it("keeps the exact draft with its bot and question until Enter sends it", async () => {
    await show("sky", "q1");
    await type("  the other file ");
    expect(localStorage.length).toBe(0);
    await leave();
    await show("moon", "q1");
    expect(box().value).toBe("");
    await show("sky", "q2");
    expect(box().value).toBe("");
    await show("sky", "q1");
    expect(box().value).toBe("  the other file ");
    await act(async () => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(dispatch).toHaveBeenCalledWith({ type: "answerCard", botId: "sky", messageId: "q1", answer: "the other file" });
    await leave();
    await show("sky", "q1");
    expect(box().value).toBe("");
  });

  it.each([true, false])("drops an answer made elsewhere with the question on screen=%s", async (visible) => {
    await show("sky", "q3");
    await type("maybe index");
    await leave();
    await show("sky", "q3");
    expect(box().value).toBe("maybe index");
    if (!visible) await leave();
    await show("sky", "q3", "main.ts");
    expect(Boolean(box())).toBe(false);
    await leave();
    await show("sky", "q3");
    expect(box().value).toBe("");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps an unfinished syllable separate from the next question and clears it on a pick", async () => {
    await show("sky", "q4");
    await type("이 파");
    await act(async () => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true })));
    expect(dispatch).not.toHaveBeenCalled();
    await show("sky", "q5");
    expect(box().value).toBe("");
    await show("sky", "q4");
    expect(box().value).toBe("이 파");
    await act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("main.ts"))!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "answerCard", botId: "sky", messageId: "q4", answer: "main.ts" });
    await leave();
    await show("sky", "q4");
    expect(box().value).toBe("");
  });

  it("keeps what is in the box when the window closes, and an emptied box stays empty", async () => {
    const saved = () => Object.keys(localStorage).map((key) => JSON.parse(localStorage.getItem(key)!).text);
    const close = () => act(async () => void window.dispatchEvent(new Event("pagehide")));
    await show("sky", "q7");
    await type("half an answer");
    await close();
    expect(saved()).toEqual(["half an answer"]);
    await type("");
    await close();
    expect(saved()).toEqual([]);
    await leave();
    await close();
    await show("sky", "q7");
    expect(box().value).toBe("");
  });

  it("returns the words if a refused send reopens the question", async () => {
    await show("sky", "q6");
    await type("  index.ts ");
    await act(async () => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await show("sky", "q6", "index.ts");
    await show("sky", "q6");
    expect(box().value).toBe("  index.ts ");
    await show("moon", "q6");
    expect(box().value).toBe("");
  });
});
