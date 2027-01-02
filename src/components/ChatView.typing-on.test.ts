// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider, type Bot, type Group, type Message } from "@/state/store";
import { requestFind } from "@/lib/chat-find";
import { I18nProvider } from "@/lib/i18n";

import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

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

const sent: Message = { id: "u1", at: 1, role: "user", kind: "text", text: "first wording" };
const bot: Bot = {
  id: "helper", threadId: "thread-helper", name: "Helper", title: "", description: "",
  notifications: false, color: "blue", unread: false, busy: false, activity: "idle",
  modelSelection: { instanceId: "inst", model: "m" }, messages: [sent],
};

const group: Group = {
  id: "room", threadId: "thread-room", name: "Room", memberIds: [bot.id], defaultResponder: { kind: "everyone" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: 1, messages: [{ ...sent, id: "g1" }],
};

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  FakeEventSource.last = null;
  document.getSelection()?.removeAllRanges();
  document.body.innerHTML = "";
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mount({ phone = false, inGroup = false } = {}) {
  const posts: string[] = [];
  let answer = () => {};
  const down = { pc: false };
  const media = (query: string) => ({ matches: phone && query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
  vi.stubGlobal("matchMedia", media);
  vi.spyOn(document.defaultView!, "matchMedia").mockImplementation(media);
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [group], computerControl: {} });
    if (init?.method === "POST" && /\/messages(\/u1\/edit)?$/.test(url)) {
      posts.push(JSON.parse(String(init.body)).text);
      const refused = down.pc;
      if (refused || url.endsWith("/edit")) await new Promise<void>((resolve) => { answer = resolve; });
      return refused ? Response.json({ error: "offline" }, { status: 500 }) : Response.json({ ok: true }, { status: 202 });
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
  await act(async () => root.render(createElement(I18nProvider, null, createElement(StoreProvider, null, inGroup ? createElement(GroupView, { group }) : createElement(ChatView, { bot })))));
  await act(async () => {
    FakeEventSource.last!.onopen!();
    FakeEventSource.last?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "e:1" }), lastEventId: "e:1" });
  });
  unmount = async () => {
    // one still on its way would be open in the next test
    await act(async () => answer());
    await act(async () => root.unmount());
    host.remove();
  };
  const box = host.querySelector<HTMLTextAreaElement>("[data-orbit-composer]")!;
  const editor = () => host.querySelector<HTMLTextAreaElement>('[data-mid="u1"] textarea');
  const cursor = () => {
    const at = document.activeElement!;
    return at === box ? "message box" : at === editor() ? "editor" : at.tagName.toLowerCase();
  };
  const sendButton = () => host.querySelector("[data-orbit-composer-frame] button[aria-label^='Send']")!;
  const editorButton = (name: string) => [...host.querySelectorAll('[data-mid="u1"] button')].find((button) => button.textContent === name)!;
  return {
    host, box, posts, editor, cursor, down,
    settle: () => act(async () => answer()),
    sendButton,
    send: () => press(sendButton()),
    correct: async (words: string) => {
      await press(host.querySelector('[data-mid="u1"] button[aria-label="Edit message"]')!);
      await type(editor()!, words);
    },
    sendCorrection: () => press(editorButton("Send")),
    giveUp: () => press(editorButton("Cancel")),
    quoted: () => host.querySelector("[data-orbit-composer-frame]")!.textContent!.includes("first wording"),
    pressLabel: (name: string) => press(host.querySelector(`button[aria-label="${name}"]`)!),
  };
}

// A mouse press moves the cursor to the button before it clicks.
const press = (button: Element) => act(async () => {
  (button as HTMLElement).focus();
  button.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
});
const type = (field: HTMLTextAreaElement, words: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, words);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const keyDown = (target: Element, key: string, init: KeyboardEventInit = {}) => act(async () => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
});
const enter = (target: Element, init: KeyboardEventInit = {}) => keyDown(target, "Enter", { code: "Enter", keyCode: 13, ...init });
const escape = (target: Element, repeat = false) => keyDown(target, "Escape", { repeat });

describe("typing goes on after a send", () => {
  it("has the cursor in the message box after a click on Send", async () => {
    const ui = await mount();
    ui.box.focus();
    await type(ui.box, "hello");
    await ui.send();
    expect(ui.posts).toEqual(["hello"]);
    expect(ui.cursor()).toBe("message box");
  });

  it("has it there after a click on Retry", async () => {
    const ui = await mount();
    await type(ui.box, "hello");
    ui.down.pc = true;
    await ui.send();
    await type(ui.box, "next thought");
    ui.down.pc = false;
    await ui.settle();
    const retry = await vi.waitFor(() => {
      const button = [...ui.host.querySelectorAll("button")].find((each) => each.textContent === "Retry");
      expect(button).toBeDefined();
      return button!;
    });
    await press(retry);
    expect(ui.posts).toEqual(["hello", "hello"]);
    expect(ui.box.value).toBe("next thought");
    expect(ui.cursor()).toBe("message box");
  });

  it.each(["Send", "Enter"])("has it there before a correction sent with %s is answered, and after", async (way) => {
    const ui = await mount();
    await ui.correct("better wording");
    if (way === "Send") await ui.sendCorrection();
    else await enter(ui.editor()!);
    expect(ui.posts).toEqual(["better wording"]);
    expect(ui.cursor()).toBe("message box");
    await ui.settle();
    expect(ui.editor()).toBeNull();
    expect(ui.cursor()).toBe("message box");
  });

  it.each(["Escape", "Cancel"])("has it there after a correction given up with %s", async (way) => {
    const ui = await mount();
    await ui.correct("better wording");
    if (way === "Cancel") await ui.giveUp();
    else await escape(ui.editor()!);
    expect(ui.editor()).toBeNull();
    expect(ui.cursor()).toBe("message box");
  });

  it("leaves Find closed under Settings", async () => {
    const ui = await mount();
    const settings = document.body.appendChild(document.createElement("div"));
    settings.setAttribute("aria-modal", "true");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true })); });
    expect(ui.host.querySelector("[data-chat-find]")).toBeNull();
  });

  it.each([["Escape", false], ["the X", false], ["Escape", true]])("has it there after the find bar was closed with %s (in a group %s)", async (way, inGroup) => {
    const ui = await mount({ inGroup });
    await act(async () => requestFind());
    const find = ui.host.querySelector<HTMLInputElement>("[data-chat-find] input")!;
    find.focus();
    if (way === "Escape") await escape(find);
    else await ui.pressLabel("Close find");
    expect(ui.host.querySelector("[data-chat-find]")).toBeNull();
    expect(ui.cursor()).toBe("message box");
  });

  it.each([["Escape", false], ["the X", false], ["Escape", true], ["the X", true]])("goes back to the sidebar's search after the find bar was closed with %s (in a group %s)", async (way, inGroup) => {
    const ui = await mount({ inGroup });
    const search = document.body.appendChild(document.createElement("input"));
    search.focus();
    await act(async () => requestFind());
    if (way === "Escape") await escape(document.activeElement!);
    else await ui.pressLabel("Close find");
    expect(Boolean(ui.host.querySelector("[data-chat-find]"))).toBe(false);
    expect(document.activeElement === search).toBe(true);
  });

  it.each([
    ["a message picked for a reply", "Cancel reply"],
    ["a pasted text", "Remove pasted text"],
    ["the line about a file that failed", "Dismiss"],
    ["a message that did not go out", "Dismiss failed message"],
  ])("has it there after the X on %s", async (what, x) => {
    const ui = await mount();
    if (x === "Cancel reply") await ui.pressLabel("Reply to message");
    if (x === "Remove pasted text") {
      const paste = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { files: [], getData: () => "a line\n".repeat(40) } });
      await act(async () => ui.box.dispatchEvent(paste));
    }
    if (x === "Dismiss") {
      const input = ui.host.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(input, "files", { value: [new File(["plan"], "plan.txt", { type: "text/plain" })] });
      await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    }
    if (x === "Dismiss failed message") {
      await type(ui.box, "hello");
      ui.down.pc = true;
      await ui.send();
      // into an empty box the words themselves would come back
      await type(ui.box, "next words");
      await ui.settle();
    }
    const button = () => ui.host.querySelector(`button[aria-label="${x}"]`);
    await vi.waitFor(() => expect(button(), what).not.toBeNull());
    await ui.pressLabel(x);
    expect(button()).toBeNull();
    expect(ui.cursor()).toBe("message box");
  });

  it("leaves the cursor in the field the person went to while the correction was on its way", async () => {
    const ui = await mount();
    await ui.correct("better wording");
    await enter(ui.editor()!);
    const elsewhere = document.body.appendChild(document.createElement("input"));
    elsewhere.focus();
    await ui.settle();
    expect(ui.editor()).toBeNull();
    expect(ui.cursor()).toBe("input");
  });

  it.each([["nowhere", "message box"], ["in another field", "input"]])("has the cursor, %s when a long press sends, in the %s", async (where, after) => {
    const ui = await mount();
    await type(ui.box, "hello");
    const touch = Object.assign(new Event("touchstart", { bubbles: true }), { touches: [{ clientX: 1, clientY: 1 }] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => ui.sendButton().dispatchEvent(touch));
      if (where === "in another field") document.body.appendChild(document.createElement("input")).focus();
      await act(async () => vi.advanceTimersByTimeAsync(500));
    } finally {
      vi.useRealTimers();
      document.dispatchEvent(new Event("touchstart"));
    }
    expect(ui.posts).toEqual(["hello"]);
    expect(ui.cursor()).toBe(after);
  });

  it("leaves words marked in the chat marked", async () => {
    const ui = await mount();
    await type(ui.box, "hello");
    document.getSelection()!.selectAllChildren(ui.host.querySelector('[data-mid="u1"]')!);
    await ui.send();
    expect(ui.posts).toHaveLength(1);
    expect(ui.cursor()).not.toBe("message box");
    expect(document.getSelection()!.isCollapsed).toBe(false);
  });

  it("brings up no phone keyboard", async () => {
    const ui = await mount({ phone: true });
    await type(ui.box, "hello");
    await ui.send();
    expect(ui.posts).toHaveLength(1);
    expect(ui.cursor()).not.toBe("message box");
    await ui.correct("better wording");
    await ui.sendCorrection();
    await ui.settle();
    expect(ui.posts).toHaveLength(2);
    expect(ui.cursor()).not.toBe("message box");
    await ui.correct("another wording");
    await ui.giveUp();
    expect(ui.editor()).toBeNull();
    expect(ui.cursor()).not.toBe("message box");
  });

  it.each(["nothing", "Ctrl", "a letter"])("keeps the box's own draft while the Enter that sent a correction is still down and %s comes in between", async (between) => {
    const ui = await mount();
    ui.box.focus();
    await type(ui.box, "hello");
    await enter(ui.box);
    await type(ui.box, "own draft");
    await ui.correct("better wording");
    await enter(ui.editor()!);
    expect(ui.cursor()).toBe("message box");
    if (between === "Ctrl") await keyDown(ui.box, "Control", { ctrlKey: true });
    if (between === "a letter") await keyDown(ui.box, "a");
    await enter(ui.box, { repeat: true, ctrlKey: between === "Ctrl" });
    expect(ui.posts).toEqual(["hello", "better wording"]);
    expect(ui.box.value).toBe("own draft");
    await enter(ui.box);
    expect(ui.posts).toEqual(["hello", "better wording"]);
    await ui.settle();
    expect(ui.posts).toEqual(["hello", "better wording", "own draft"]);
  });

  it("keeps the message picked for a reply while the Escape that gave up a correction is still down", async () => {
    const ui = await mount();
    await press(ui.host.querySelector('[data-mid="u1"] button[aria-label="Reply to message"]')!);
    await ui.correct("better wording");
    await escape(ui.editor()!);
    await escape(document.activeElement!, true);
    expect(ui.cursor()).toBe("message box");
    expect(ui.quoted()).toBe(true);
    await escape(document.activeElement!);
    expect(ui.quoted()).toBe(false);
  });
});
