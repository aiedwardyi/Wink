import "./ProfileFields.test-dom.ts";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// oxlint-disable-next-line anti-slop/no-module-mocking -- The real xterm is under test; only the store's live connection is left out.
vi.mock("@/state/store", async () => ({
  ...await vi.importActual<typeof import("@/state/store")>("@/state/store"),
  useStoreDispatch: () => vi.fn(),
  api: vi.fn(async () => ({})),
}));
import { TerminalWorkspace } from "./TerminalWorkspace";

type TerminalBridge = NonNullable<NonNullable<Window["ogb"]>["terminal"]>;
let root: ReturnType<typeof createRoot>;
let host: HTMLElement;
let area: HTMLTextAreaElement;
let wrote: string[];

beforeEach(async () => {
  wrote = [];
  before = null;
  vi.stubGlobal("localStorage", window.localStorage);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const bridge: TerminalBridge = {
    appearance: async () => null,
    open: async () => ({ id: "session-1", cwd: "C:\\work", shell: "pwsh.exe", output: "", seq: 0, exitCode: null }),
    write: async (_id, data) => { wrote.push(data); },
    resize: async () => {},
    onData: () => () => {},
    onExit: () => () => {},
  };
  Object.defineProperty(window, "ogb", { configurable: true, value: { platform: "win32", terminal: bridge } });
  vi.stubGlobal("navigator", { clipboard: { readText: async () => "PASTED" } });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(TerminalWorkspace, { bot: { id: "bot-1", name: "Desk", cwd: "C:\\work" }, visible: true, focusBlocked: false, onClose: vi.fn() })));
  area = host.querySelector<HTMLTextAreaElement>("textarea.xterm-helper-textarea")!;
  await vi.waitFor(() => {
    key("x", 88);
    expect(wrote.at(-1)).toBe("x");
  });
  wrote.length = 0;
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete window.ogb;
  vi.unstubAllGlobals();
});

function fire(type: string, init: Record<string, unknown> = {}) {
  const event = new (type === "input" ? InputEvent : Event)(type, { bubbles: type !== "blur", cancelable: true });
  for (const [name, value] of Object.entries(init)) Object.defineProperty(event, name, { value });
  return area.dispatchEvent(event);
}

const KEYDOWN = { ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, getModifierState: () => false };

// Chromium's order: keydown, keypress for text, then the text lands in the textarea unless one of them was canceled.
function key(name: string, keyCode: number, held: { ctrlKey?: boolean; shiftKey?: boolean } = {}) {
  const event = { ...KEYDOWN, key: name, code: name, keyCode, which: keyCode, charCode: 0, ...held };
  if (fire("keydown", event) && name.length === 1 && !held.ctrlKey) {
    const charCode = name.charCodeAt(0);
    if (fire("keypress", { ...event, keyCode: charCode, which: charCode, charCode })) {
      area.value += name;
      fire("input", { data: name, inputType: "insertText", composed: true });
    }
  }
  fire("keyup", event);
}

// Chromium's order for an IME: keydown 229, compositionupdate, the textarea changes, input.
let before: string | null = null;
function compose(...steps: string[]) {
  for (const text of steps) {
    fire("keydown", { ...KEYDOWN, key: "Process", keyCode: 229 });
    if (before === null) {
      before = area.value;
      fire("compositionstart", { data: "" });
    }
    fire("compositionupdate", { data: text });
    area.value = before + text;
    fire("input", { data: text, inputType: "insertCompositionText", composed: true, isComposing: true });
  }
}
// A mark, a digit or an emoji the IME puts in without composing it.
function insert(text: string) {
  fire("keydown", { ...KEYDOWN, key: "Process", keyCode: 229 });
  area.value += text;
  fire("input", { data: text, inputType: "insertText", composed: true });
}
function commit(text: string) {
  before = null;
  fire("compositionend", { data: text });
}
function hello() {
  compose("ㅇ", "아", "안");
  commit("안");
  compose("ㄴ", "녀", "녕");
}
// Chromium puts the pasted text in the textarea as well, unless the paste was canceled.
function paste(text: string) {
  if (!fire("paste", { clipboardData: { getData: () => text } })) return;
  area.value += text;
  fire("input", { data: null, inputType: "insertFromPaste", composed: true });
}
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const settled = async () => { await tick(); await tick(); return wrote.join(""); };

it.each([
  ["Enter", 13, {}, "\r"],
  ["Tab", 9, {}, "\t"],
  [" ", 32, {}, " "],
  ["ArrowLeft", 37, {}, "\x1b[D"],
  ["c", 67, { ctrlKey: true }, "\x03"],
  ["Enter", 13, { shiftKey: true }, "\r"],
])("writes the composed syllable before %j (%i, %j)", async (name, keyCode, held, bytes) => {
  hello();
  await tick();
  commit("녕");
  key(name, keyCode, held);
  expect(await settled()).toBe(`안녕${bytes}`);
});

it("keeps every syllable when no timer ran between the keys", async () => {
  hello();
  commit("녕");
  key(" ", 32);
  compose("ㅎ", "하");
  commit("하");
  key("Enter", 13);
  expect(await settled()).toBe("안녕 하\r");
});

it("writes a syllable that is still open when the key arrives", async () => {
  hello();
  key("Enter", 13);
  expect(await settled()).toBe("안녕\r");
});

it("writes what is left after Backspace inside a syllable", async () => {
  hello();
  compose("녀");
  commit("녀");
  key("Enter", 13);
  expect(await settled()).toBe("안녀\r");
});

it("keeps the syllable when the terminal loses focus", async () => {
  hello();
  commit("녕");
  fire("blur");
  expect(await settled()).toBe("안녕");
});

it("keeps the syllable when the pane closes", async () => {
  hello();
  commit("녕");
  await act(async () => root.render(null));
  expect(await settled()).toBe("안녕");
});

it("keeps an open syllable when the pane closes or loses focus", async () => {
  compose("ㅎ", "하");
  fire("blur");
  before = null;
  expect(await settled()).toBe("하");
  compose("ㄴ", "나");
  await act(async () => root.render(null));
  expect(await settled()).toBe("하나");
});

it("writes the syllable before a native paste", async () => {
  hello();
  commit("녕");
  key("v", 86, { ctrlKey: true });
  paste("PASTED");
  key("Enter", 13);
  expect(await settled()).toBe("안녕PASTED\r");
});

it("pastes once in the middle of a syllable", async () => {
  compose("ㅎ", "하", "한");
  paste("PASTED");
  before = null;
  expect(await settled()).toBe("한PASTED");
});

it.each([".", "?", "!", "1", "/"])("writes %j after a native paste", async (mark) => {
  paste("PASTED");
  insert(mark);
  expect(await settled()).toBe(`PASTED${mark}`);
  paste("PASTED");
  insert(mark);
  key("Enter", 13);
  expect(await settled()).toBe(`PASTED${mark}PASTED${mark}\r`);
});

it("writes the syllable before a Shift+Insert paste", async () => {
  hello();
  commit("녕");
  key("Insert", 45, { shiftKey: true });
  key("Enter", 13);
  await vi.waitFor(() => expect(wrote.join("")).toBe("안녕PASTED\r"));
});

it("leaves a syllable open when the terminal is clicked", async () => {
  compose("ㅎ", "하");
  fire("mousedown", { button: 0 });
  expect(await settled()).toBe("");
  compose("한");
  commit("한");
  expect(await settled()).toBe("한");
});

it("keeps a syllable begun while the clipboard is read whole and behind the paste", async () => {
  key("Insert", 45, { shiftKey: true });
  compose("ㅎ", "하");
  await vi.waitFor(() => expect(wrote.join("")).toBe("PASTED"));
  expect(area.value).toBe("하");
  compose("한");
  commit("한");
  expect(await settled()).toBe("PASTED한");
});

it.each([".", "?", "!", "1", "/"])("writes %j before the Enter that follows it", async (mark) => {
  insert(mark);
  key("Enter", 13);
  expect(await settled()).toBe(`${mark}\r`);
  compose("ㅇ", "요");
  commit("요");
  await tick();
  insert(mark);
  key("Enter", 13);
  expect(await settled()).toBe(`${mark}\r요${mark}\r`);
});

it.each([["Meta", 91], ["HanjaMode", 25], ["Convert", 28], ["AudioVolumeUp", 175]])("leaves a syllable open under %s", async (name, keyCode) => {
  compose("ㅎ", "하");
  key(name, keyCode);
  compose("韓");
  commit("韓");
  key("Enter", 13);
  expect(await settled()).toBe("韓\r");
});

it("writes an emoji once, behind the syllable before it", async () => {
  hello();
  commit("녕");
  insert("😀");
  expect(await settled()).toBe("안녕😀");
});

it("writes composed text once when nothing follows it", async () => {
  hello();
  commit("녕");
  expect(await settled()).toBe("안녕");
  key("Enter", 13);
  expect(await settled()).toBe("안녕\r");
});

it("writes Latin letter for letter", async () => {
  for (const char of "echo Hi 2") key(char, char.toUpperCase().charCodeAt(0));
  key("Enter", 13);
  expect(await settled()).toBe("echo Hi 2\r");
  expect(wrote).toHaveLength(10);
});
