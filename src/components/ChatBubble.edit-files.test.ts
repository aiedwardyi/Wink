// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, type Bot, type Message } from "@/state/store";
import { I18nProvider } from "@/lib/i18n";

import { ChatView } from "./ChatView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const right = '<attached-file path="C:\\docs\\right.pdf" name="right.pdf" size="10" type="application/pdf" />';
const wrong = '<attached-file path="C:\\docs\\wrong.pdf" name="wrong.pdf" size="20" type="application/pdf" />';
const sent: Message = { id: "u1", at: 1, role: "user", kind: "text", text: `compare these\n\n${right}\n\n${wrong}` };
const bot: Bot = {
  id: "helper", threadId: "thread-helper", name: "Helper", title: "", description: "",
  notifications: false, color: "blue", unread: false, busy: false, activity: "idle",
  modelSelection: { instanceId: "inst", model: "m" }, messages: [sent],
};

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  FakeEventSource.last = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount() {
  const edits: string[] = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (url.endsWith("/messages/u1/edit")) {
      edits.push(JSON.parse(String(init?.body)).text);
      return Response.json({ ok: true });
    }
    return new Response("{}", { status: 404 });
  }));
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, createElement(ChatView, { bot })))));
  await act(async () => {
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "e:1" }), lastEventId: "e:1" });
  });
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return { host, edits };
}

const click = (element: Element) => act(async () => element.dispatchEvent(new MouseEvent("click", { bubbles: true })));

describe("editing a message with files", () => {
  it("sends only the files left in the editor", async () => {
    const { host, edits } = await mount();
    await click(host.querySelector('[data-mid="u1"] button[aria-label="Edit message"]')!);
    const editor = host.querySelector<HTMLTextAreaElement>('[data-mid="u1"] textarea')!;
    expect(editor.value).toBe("compare these");
    const chips = [...host.querySelectorAll('[data-mid="u1"] [title]')].filter((chip) => chip.querySelector('button[aria-label="Remove file"]'));
    expect(chips.map((chip) => chip.textContent)).toEqual(["right.pdf", "wrong.pdf"]);
    await click(chips[1]!.querySelector('button[aria-label="Remove file"]')!);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "compare this one");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click([...host.querySelectorAll('[data-mid="u1"] button')].find((button) => button.textContent === "Send")!);
    expect(edits).toEqual([`compare this one\n\n${right}`]);
  });
});
