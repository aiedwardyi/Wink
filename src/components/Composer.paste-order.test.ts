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
  const marks: unknown[] = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "inst", capabilities: {} }] });
    if (init?.method === "POST" && path.endsWith("/messages")) {
      const body = JSON.parse(String(init.body));
      sent.push(body.text);
      marks.push(body.pasted);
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
    marks,
    box,
    type: (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      }),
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

describe("a long paste into the middle of the text", () => {
  it("sends one pasted comma beside a CSV chip without marking its 72,000 commas", async () => {
    const ui = await mount();
    await ui.type("Split on ");
    await ui.paste(",", [9, 9]);
    await ui.type("Split on ,");
    await ui.paste("0,1,2,3,4,5,6,7,8,9\n".repeat(8000), [10, 10]);
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toHaveLength(1));
    expect(ui.sent[0]).toContain("<pasted-text");
    expect(ui.marks[0]).toHaveLength(1);
    expect(ui.marks[0]).toEqual([[9, 10]]);
  });

  it("moves adjacent inline pastes past a chip and leaves identical typing alone", async () => {
    const ui = await mount();
    await ui.type("ab ");
    await ui.paste("a", [3, 3]);
    await ui.type("ab a");
    await ui.paste("b", [4, 4]);
    await ui.type("ab ab");
    await ui.paste(block, [2, 3]);
    await ui.send();
    await vi.waitFor(() => expect(ui.sent).toHaveLength(1));
    expect(ui.sent[0]).toBe("ab\n\n" + pasted + "\n\nab");
    const end = ui.sent[0].length;
    expect(ui.marks[0]).toEqual([[end - 2, end]]);
  });

  it("normalizes Windows line breaks at the selection without marking a typed copy", async () => {
    const ui = await mount();
    await ui.type("a\nb ");
    await ui.paste("a\r\nb", [4, 4]);
    await ui.type("a\nb a\nb");
    await ui.send();
    await vi.waitFor(() => expect(ui.marks).toEqual([[[4, 7]]]));
  });

  it("marks inline text after reopening a draft and leaves a new typed copy unmarked", async () => {
    const message = "Please remember the contract renews in March.";
    const first = await mount();
    await first.paste(message, [0, 0]);
    await first.type(message);
    await unmount!();
    const reopened = await mount();
    expect(reopened.box.value).toBe(message);
    await reopened.send();
    await vi.waitFor(() => expect(reopened.marks).toEqual([[[0, message.length]]]));
    await reopened.type(message);
    await reopened.send();
    await vi.waitFor(() => expect(reopened.marks).toEqual([[[0, message.length]], undefined]));
  });

  it("keeps a paste marked after displaying its chip as text", async () => {
    const ui = await mount();
    await ui.paste(block, [0, 0]);
    await ui.display();
    await ui.send();
    await vi.waitFor(() => expect(ui.marks).toEqual([[[0, block.length]]]));
  });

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
