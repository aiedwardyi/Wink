// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, type Bot, type Message } from "@/state/store";
import { composeMessage, pasteAttachment } from "@/lib/composer-attachments";
import { I18nProvider } from "@/lib/i18n";

import { ChatView } from "./ChatView";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const right = '<attached-file path="C:\\docs\\right.pdf" name="right.pdf" size="10" type="application/pdf" />';
const wrong = '<attached-file path="C:\\docs\\wrong.pdf" name="wrong.pdf" size="20" type="application/pdf" />';
const sent: Message = { id: "u1", at: 1, role: "user", kind: "text", text: `compare these\n\n${right}\n\n${wrong}` };
const helper: Bot = {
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

async function mount(text = sent.text) {
  const bot = { ...helper, messages: [{ ...sent, text }] };
  const edits: string[] = [];
  const marks: unknown[] = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (url.endsWith("/messages/u1/edit")) {
      const { text, pasted } = JSON.parse(String(init?.body));
      edits.push(text);
      marks.push(pasted);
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
    FakeEventSource.last?.onopen?.();
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "e:1" }), lastEventId: "e:1" });
  });
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return { host, edits, marks };
}

const type = (editor: HTMLTextAreaElement, value: string, caret = value.length) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, value);
  editor.setSelectionRange(caret, caret);
  editor.dispatchEvent(new Event("input", { bubbles: true }));
});

const click = (element: Element) => act(async () => element.dispatchEvent(new MouseEvent("click", { bubbles: true })));

describe("editing a message with files", () => {
  it("opens the editor on a double click and sends nothing", async () => {
    const { host, edits } = await mount();
    const press = (element: Element, detail: number) => act(async () => element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail })));
    const send = () => [...host.querySelectorAll('[data-mid="u1"] button')].find((button) => button.textContent === "Send")!;
    await press(host.querySelector('[data-mid="u1"] button[aria-label="Edit message"]')!, 1);
    await press(send(), 2);
    expect(edits).toEqual([]);
    await press(send(), 1);
    expect(edits).toHaveLength(1);
  });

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

  it("marks what was pasted into the editor", async () => {
    const { host, edits, marks } = await mount();
    await click(host.querySelector('[data-mid="u1"] button[aria-label="Edit message"]')!);
    const editor = host.querySelector<HTMLTextAreaElement>('[data-mid="u1"] textarea')!;
    await act(async () => {
      editor.dispatchEvent(Object.assign(new Event("paste", { bubbles: true }), { clipboardData: { getData: () => "their page\r\n" } }));
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "compare their page");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click([...host.querySelectorAll('[data-mid="u1"] button')].find((button) => button.textContent === "Send")!);
    expect(edits[0]!.slice(8, 18)).toBe("their page");
    expect(marks).toEqual([[[8, 18]]]);
  });

  it("marks what was dropped into the editor from another window", async () => {
    const { host, marks } = await mount();
    await click(host.querySelector('[data-mid="u1"] button[aria-label="Edit message"]')!);
    const editor = host.querySelector<HTMLTextAreaElement>('[data-mid="u1"] textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(editor, "compare their page");
      editor.setSelectionRange(8, 18);
      editor.dispatchEvent(Object.assign(new Event("input", { bubbles: true }), { inputType: "insertFromDrop" }));
    });
    await click([...host.querySelectorAll('[data-mid="u1"] button')].find((button) => button.textContent === "Send")!);
    expect(marks).toEqual([[[8, 18]]]);
  });

  it("keeps the mark when a pasted word changes in the editor", async () => {
    const { host, edits, marks } = await mount();
    await click(host.querySelector('[data-mid="u1"] button[aria-label="Edit message"]')!);
    const editor = host.querySelector<HTMLTextAreaElement>('[data-mid="u1"] textarea')!;
    await act(async () => editor.dispatchEvent(Object.assign(new Event("paste", { bubbles: true }), { clipboardData: { getData: () => "The Public page" } })));
    await type(editor, "read The Public page");
    await type(editor, "read The Team page", 13);
    await click([...host.querySelectorAll('[data-mid="u1"] button')].find((button) => button.textContent === "Send")!);
    expect(edits[0]!.slice(5, 18)).toBe("The Team page");
    expect(marks).toEqual([[[5, 18]]]);
  });

  it("marks a long paste once a word in it changes, and says it was there else", async () => {
    const page = Array.from({ length: 20 }, (_, i) => `<line ${i + 1}>`).join("\n");
    const text = composeMessage("Sum up", [pasteAttachment(page)]);
    const edited = async (change: (draft: string) => string) => {
      const { host, edits, marks } = await mount(text);
      await click(host.querySelector('[data-mid="u1"] button[aria-label="Edit message"]')!);
      const editor = host.querySelector<HTMLTextAreaElement>('[data-mid="u1"] textarea')!;
      await type(editor, change(editor.value));
      await click([...host.querySelectorAll('[data-mid="u1"] button')].find((button) => button.textContent === "Send")!);
      await unmount!();
      unmount = null;
      return [edits[0]!, marks[0]] as const;
    };
    expect(await edited((draft) => draft.replace("Sum", "Add"))).toEqual([text.replace("Sum", "Add"), [[0, 0]]]);
    const changed = `Sum up\n\n${page.replace("line 7", "row 7")}`;
    expect(await edited((draft) => draft.replace("line 7", "row 7"))).toEqual([changed, [[8, changed.length]]]);
    expect(await edited(() => "Sum it up")).toEqual(["Sum it up", [[0, 0]]]);
  });
});
