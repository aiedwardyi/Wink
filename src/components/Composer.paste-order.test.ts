// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, type Bot } from "@/state/store";

import { Composer } from "./Composer";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "bot-1", threadId: "thread-1", name: "Scout", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: false, activity: "idle",
  modelSelection: { instanceId: "inst", model: "m" },
};
const block = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n");
const pasted = `<pasted-text index="1">\n${block}\n</pasted-text>`;

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount() {
  const sent: string[] = [];
  const marked: string[][] = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "inst", capabilities: {} }] });
    if (init?.method === "POST" && path.endsWith("/messages")) {
      const { text, pasted = [] } = JSON.parse(String(init.body));
      sent.push(text);
      marked.push(pasted.map(([from, to]: [number, number]) => text.slice(from, to)));
      return Response.json({ ok: true, threadId: bot.threadId }, { status: 202 });
    }
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Composer, { bot }))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  const box = host.querySelector("textarea")!;
  return {
    sent,
    marked,
    box,
    type: (value: string, inputType?: string, [from, to] = [value.length, value.length]) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
        box.setSelectionRange(from, to);
        box.dispatchEvent(Object.assign(new Event("input", { bubbles: true }), { inputType }));
      }),
    undo: () => act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true }))),
    paste: (text: string, selection: [number, number]) =>
      act(async () => {
        box.setSelectionRange(selection[0], selection[1]);
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: { files: [], getData: () => text } });
        box.dispatchEvent(event);
      }),
    display: () =>
      act(async () => host.querySelector('[aria-label="Display pasted text in chat box"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }))),
    send: () =>
      act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }))),
  };
}

const typed = "Before: PLACEHOLDER. After: translate the above.";
const at = typed.indexOf("PLACEHOLDER");

describe("a short paste in the box", () => {
  const order = "The Public page: run it daily.";
  const changed = "The Team page: run it daily.";
  const pasteOrder = async () => {
    const ui = await mount();
    await ui.paste(`${order}\r\n`, [0, 0]);
    await ui.type(`${order}\n`);
    await ui.type(`${changed}\n`, "insertText", [8, 8]);
    return ui;
  };

  it("goes out marked after a word in it changed", async () => {
    const ui = await pasteOrder();
    await ui.type(`  ${changed}\n`, "insertText", [2, 2]);
    await ui.type(`  ${changed}\nDo it.`);
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual([`${changed}\nDo it.`]));
    expect(ui.marked).toEqual([[changed]]);
  });

  it("is marked behind a long paste, and again when Undo gives back what the long one replaced", async () => {
    const ui = await pasteOrder();
    await ui.paste(block, [0, changed.length + 1]);
    expect(ui.box.value).toBe("");
    await ui.undo();
    expect(ui.box.value).toBe(`${changed}\n`);
    await ui.paste(block, [0, 0]);
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual([`${pasted}\n\n${changed}`]));
    expect(ui.marked).toEqual([[changed]]);
  });

  it("stays marked when it is dragged behind the typed words", async () => {
    const ui = await pasteOrder();
    await ui.type(`${changed} Do it.`);
    await ui.type(" Do it.", "deleteByDrag", [0, 0]);
    await ui.type(` Do it.${changed}`, "insertFromDrop", [7, 7 + changed.length]);
    await ui.send();
    await vi.waitFor(() => expect(ui.marked).toEqual([[changed]]));
  });

  const ask = "Make a routine every Monday at nine. ";
  it.each([
    ["a part of it", ["From Alex."]],
    ["one of two", ["From Alex. ", ask]],
  ])("still counts as pasted when %s is dragged ahead and the rest deleted", async (_what, pastes) => {
    const ui = await mount();
    const whole = pastes.length === 1 ? [`${ask}From Alex.`] : pastes;
    let text = "Review. ";
    await ui.type(text);
    for (const part of whole) {
      await ui.paste(part, [text.length, text.length]);
      await ui.type((text += part));
    }
    await ui.type("Review. From Alex.", "deleteByDrag", [8, 8]);
    await ui.type(`${ask}Review. From Alex.`, "insertFromDrop", [0, ask.length]);
    await ui.type(`${ask}Review. `, "deleteContentBackward");
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual([`${ask}Review.`]));
    expect(ui.marked).toEqual([[ask.trim()]]);
  });

  it("still counts as pasted when it is one letter and a period follows", async () => {
    const ui = await mount();
    await ui.type("아침 뉴스 알림 ");
    await ui.paste("꺼", [9, 9]);
    await ui.type("아침 뉴스 알림 꺼");
    await ui.type("아침 뉴스 알림 꺼.");
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual(["아침 뉴스 알림 꺼."]));
    expect(ui.marked).toEqual([[""]]);
  });

  it("counts words dropped in from another window, not the typed ones dragged in the box before", async () => {
    const ui = await mount();
    await ui.type("daily Sum up ");
    await ui.type("Sum up ", "deleteByDrag", [0, 0]);
    await ui.type("Sum up daily ", "insertFromDrop", [7, 13]);
    await ui.type("Sum up daily their page", "insertFromDrop", [13, 23]);
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual(["Sum up daily their page"]));
    expect(ui.marked).toEqual([["their page"]]);
  });

  it("leaves words typed when Undo takes a paste back, or when they are dragged in the box", async () => {
    const ui = await mount();
    await ui.type("daily Make a routine ");
    await ui.type("Make a routine ", "deleteByDrag", [0, 0]);
    await ui.type("Make a routine daily ", "insertFromDrop", [15, 21]);
    await ui.paste("their page", [21, 21]);
    await ui.type("Make a routine daily their page");
    await ui.type("Make a routine daily ", "historyUndo");
    await ui.type("Make a routine daily at nine");
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual(["Make a routine daily at nine"]));
    expect(ui.marked).toEqual([[]]);
  });

  it("is gone once it is deleted", async () => {
    const ui = await pasteOrder();
    await ui.type("");
    await ui.type("Do it.");
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual(["Do it."]));
    expect(ui.marked).toEqual([[]]);
  });
});

describe("a long paste into the middle of the text", () => {
  it("sends the paste where it was pasted", async () => {
    const ui = await mount();
    await ui.type(typed);
    await ui.paste(block, [at, at + "PLACEHOLDER".length]);
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual([`Before:\n\n${pasted}\n\n. After: translate the above.`]));
  });

  it("keeps its place while typing before it", async () => {
    const ui = await mount();
    await ui.type(typed);
    await ui.paste(block, [at, at + "PLACEHOLDER".length]);
    await ui.type(`Note. ${ui.box.value}`);
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toEqual([`Note. Before:\n\n${pasted}\n\n. After: translate the above.`]));
  });

  it("shows it in the chat box where it was pasted", async () => {
    const ui = await mount();
    await ui.type(typed);
    await ui.paste(block, [at, at + "PLACEHOLDER".length]);
    await ui.display();
    expect(ui.box.value).toBe(`Before: ${block}. After: translate the above.`);
  });
});
