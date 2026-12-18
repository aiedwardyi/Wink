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
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "inst", capabilities: {} }] });
    if (init?.method === "POST" && path.endsWith("/messages")) {
      sent.push(JSON.parse(String(init.body)).text);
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
