// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { syncChatLanguage } from "./chat-language";
import * as files from "./open-file";
import { setWorkSteps, stayInThread } from "./t3-screen";

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function conversation() {
  document.body.innerHTML = '<main><div data-chat-start><div>Welcome</div><button>Import</button></div><iframe data-t3-screen="one"></iframe></main>';
  const frame = document.querySelector("iframe")!;
  const doc = frame.contentDocument!;
  Object.defineProperty(doc.defaultView!, "frameElement", { value: frame });
  doc.body.innerHTML = `<div data-chat-canvas><div data-workspace-area="conversation">
    <div class="messages-timeline-scroll" tabindex="0">
      <div data-message-role="user" tabindex="-1"><div data-user-message-bubble>Words</div></div>
      <div data-assistant-citation-source>Reply</div>
      <button></button><a></a><img><pre><code>Code</code></pre><div role="menu"></div>
    </div></div><div data-workspace-area="composer"><div data-chat-composer-main-surface>
      <div data-testid="composer-editor" contenteditable="true" tabindex="0"><p>Draft</p></div>
    </div></div></div>`;
  const stop = stayInThread(doc, "one");
  const editor = doc.querySelector<HTMLElement>('[data-testid="composer-editor"]')!;
  const click = (selector: string, init: MouseEventInit = {}) => {
    const target = (doc.querySelector(selector) ?? document.querySelector(selector))!;
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1, ...init }));
  };
  return { frame, doc, editor, click, stop };
}

it("shows a fold for earlier messages with work steps off and leaves tool-only folds hidden", async () => {
  const { doc, stop } = conversation();
  try {
    setWorkSteps(doc, false);
    doc.winkRows = new Map([["turn-fold:reply", { progress: true }]]);
    const list = doc.querySelector(".messages-timeline-scroll")!;
    const fold = (id: string) => `<div data-timeline-row-kind="turn-fold" data-timeline-row-id="turn-fold:${id}">
      <button aria-expanded="false">Worked for 6s</button></div>`;
    list.innerHTML = fold("tools") + fold("reply");
    await vi.waitFor(() => expect(list.lastElementChild?.hasAttribute("data-progress-messages")).toBe(true));
    expect(list.firstElementChild?.hasAttribute("data-progress-messages")).toBe(false);
    list.lastElementChild?.setAttribute("data-timeline-row-id", "turn-fold:another");
    await vi.waitFor(() => expect(list.lastElementChild?.hasAttribute("data-progress-messages")).toBe(false));
    doc.winkRows.set("turn-fold:another", { progress: true });
    doc.dispatchEvent(new Event("wink:rows"));
    expect(list.lastElementChild?.hasAttribute("data-progress-messages")).toBe(true);
    expect(list.querySelector("button")?.textContent).toBe("Worked for 6s");
  } finally { stop(); }
});

it("keeps a selected passage in an earlier message when the answer finishes", async () => {
  const { doc, stop } = conversation();
  try {
    const list = doc.querySelector(".messages-timeline-scroll")!;
    const note = '<div data-message-role="assistant" data-message-id="note"><p>Read these words</p></div>';
    list.innerHTML = '<div data-timeline-row-kind="working"></div>' + note;
    doc.winkRows = new Map([["turn-fold:run", { progress: true }]]);
    const words = list.querySelector("p")!.firstChild!;
    const selection = doc.getSelection()!;
    selection.setBaseAndExtent(words, 5, words, 10);
    doc.dispatchEvent(new Event("selectionchange"));
    list.innerHTML = '<div data-timeline-row-kind="turn-fold" data-timeline-row-id="turn-fold:run">' +
      '<button aria-expanded="false">Worked for 3s</button></div>';
    selection.removeAllRanges();
    list.querySelector("button")!.onclick = () => {
      list.querySelector("button")!.setAttribute("aria-expanded", "true");
      list.insertAdjacentHTML("beforeend", note);
    };
    await vi.waitFor(() => expect(selection.toString()).toBe("these"));
    expect(list.querySelector("button")?.getAttribute("aria-expanded")).toBe("true");
  } finally { stop(); }
});

it("uses the bot name for the document title even after a page update", async () => {
  const { doc, stop } = conversation();
  stop();
  doc.title = "Notes - T3 Code (Beta)";
  const release = stayInThread(doc, "one", "봄 노트");
  try {
    expect(doc.title).toBe("봄 노트");
    doc.title = "New chat - T3 Code (Beta)";
    await vi.waitFor(() => expect(doc.title).toBe("봄 노트"));
  } finally { release(); }
  doc.title = "Done";
  const rename = stayInThread(doc, "one", "Notebook");
  expect(doc.title).toBe("Notebook");
  rename();
  doc.title = "Closed";
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(doc.title).toBe("Closed");
});

it("drops the sidebar wordmark label on arrival and replacement without changing message labels", async () => {
  const { doc, stop } = conversation();
  stop();
  const mark = '<svg aria-label="T3"></svg>';
  doc.body.innerHTML = '<aside>' + mark + '</aside><div data-user-message-body>' + mark + '</div>';
  const release = stayInThread(doc, "one", "Notebook");
  try {
    const label = () => doc.querySelector("aside svg")?.getAttribute("aria-label");
    expect(label()).toBeNull();
    doc.querySelector("aside")!.innerHTML = mark;
    await vi.waitFor(() => expect(label()).toBeNull());
    expect(doc.querySelector("[data-user-message-body] svg")?.getAttribute("aria-label")).toBe("T3");
  } finally { release(); }
});

it.each(["[data-chat-start] > div", "main", ".messages-timeline-scroll", "[data-message-role]", '[data-workspace-area="composer"]'])(
  "places the caret at the draft end from %s", selector => {
    const { doc, editor, click, stop } = conversation();
    try {
      click(selector);
      expect(doc.activeElement === editor).toBe(true);
      const selection = doc.getSelection()!;
      expect(selection.anchorNode).toBe(editor.querySelector("p")!.firstChild);
      expect(selection.anchorOffset).toBe(5);
    } finally { stop(); }
  },
);

it.each(["[data-chat-start] > div", ".messages-timeline-scroll"])("opens the collapsed message box from %s", selector => {
  const { doc, editor, click, stop } = conversation();
  const prompt = doc.createElement("button");
  prompt.dataset.chatComposerTransitionPrompt = "";
  editor.before(prompt);
  editor.hidden = true;
  prompt.onclick = () => { editor.hidden = false; };
  try {
    click(selector);
    expect(editor.hidden).toBe(false);
    expect(doc.activeElement === editor).toBe(true);
  } finally { stop(); }
});

it("leaves controls, selections, drags, phone taps and hidden chats alone", () => {
  const { doc, editor, frame, click, stop } = conversation();
  const moved = vi.spyOn(editor, "focus");
  const lane = ".messages-timeline-scroll";
  try {
    for (const target of ["[data-chat-start] button", "button", "a", "img", "pre", "code", '[role="menu"]',
      "[data-user-message-bubble]", "[data-assistant-citation-source]", "[data-chat-composer-main-surface]"]) click(target);
    for (const init of [{ detail: 2 }, { button: 2 }, { shiftKey: true }]) click(lane, init);
    doc.querySelector(lane)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 20 }));
    click(lane, { clientX: 120 });
    doc.getSelection()!.selectAllChildren(doc.querySelector("[data-user-message-bubble]")!);
    click(lane);
    doc.getSelection()!.removeAllRanges();
    frame.inert = true;
    click("[data-chat-start] > div");
    frame.inert = false;
    vi.spyOn(window, "matchMedia").mockReturnValue({ matches: true } as MediaQueryList);
    click(lane);
    click("[data-chat-start] > div");
    expect(moved).not.toHaveBeenCalled();
  } finally { stop(); }
});

function page() {
  const frame = document.body.appendChild(document.createElement("iframe"));
  const doc = frame.contentDocument!;
  const navigation = new EventTarget();
  Object.defineProperties(doc.defaultView!, { navigation: { value: navigation }, frameElement: { value: frame } });
  stayInThread(doc, "saved-thread");
  const input = doc.body.appendChild(doc.createElement("textarea"));
  const key = (init: KeyboardEventInit) => {
    const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return event;
  };
  const click = (href: string, download = false) => {
    const link = doc.body.appendChild(doc.createElement("a"));
    link.setAttribute("href", href);
    if (download) link.setAttribute("download", "");
    const child = link.appendChild(doc.createElement("span"));
    let allowed = false;
    link.addEventListener("click", event => {
      allowed = !event.defaultPrevented;
      event.preventDefault();
    });
    child.dispatchEvent(new MouseEvent("click", { cancelable: true, bubbles: true }));
    return allowed;
  };
  return { frame, navigation, input, key, click };
}

it.each(["reload", "error screen", "separate footer"])("restores the same row and offset for this bot only after a %s", async reason => {
  const open = (bot: string, origin: number) => {
    const frame = document.body.appendChild(document.createElement("iframe"));
    const doc = frame.contentDocument!;
    Object.defineProperty(doc, "location", { value: new URL("/lab/thread", location.href) });
    doc.documentElement.dataset.winkScreen = "/api/t3/screen/" + bot + "/thread/";
    stayInThread(doc, "thread");
    const list = doc.createElement("div");
    list.className = "messages-timeline-scroll";
    Object.defineProperties(list, { clientHeight: { value: 100 }, scrollHeight: { value: 900 } });
    list.scrollTop = 300;
    const add = (id: string, top: number, height: number, role?: string) => {
      const row = list.appendChild(doc.createElement("div"));
      row.dataset.messageId = id;
      if (role) row.dataset.messageRole = role;
      row.getBoundingClientRect = () => DOMRect.fromRect({ y: top - list.scrollTop, height });
    };
    if (reason === "separate footer") {
      add("saved-reply", origin - 200, 180, "assistant");
      add("saved-reply", origin, 24);
      add("saved-match", origin + 24, 50, "user");
    } else add("saved-match", origin, 50, "user");
    doc.body.append(list);
    return list;
  };
  const list = open(reason, 284);
  if (reason === "error screen") {
    list.dispatchEvent(new Event("scrollend"));
    list.remove();
  }
  list.ownerDocument.defaultView!.dispatchEvent(new Event("pagehide"));
  const other = open("two", 410);
  const replacement = open(reason, 410);
  await vi.waitFor(() => expect(replacement.scrollTop).toBe(426));
  expect(other.scrollTop).toBe(300);
  sessionStorage.removeItem("wink:position:/api/t3/screen/" + reason + "/thread/");
});

it("lets the window handle shortcuts from the message box before the page does", () => {
  const { frame, input, key } = page();
  const handled = vi.fn((event: KeyboardEvent) => event.preventDefault());
  const typed = vi.fn();
  input.addEventListener("keydown", typed);
  window.addEventListener("keydown", handled, true);
  try {
    for (const init of [
      { key: "T", code: "KeyT", shiftKey: true, altKey: true, repeat: true },
      { key: "1", code: "Digit1", ctrlKey: true },
      { key: "k", code: "KeyK", metaKey: true },
      { key: "F12", code: "F12" },
    ]) {
      const event = key(init);
      expect(event.defaultPrevented).toBe(true);
      const copy = handled.mock.calls.at(-1)![0];
      expect(copy).not.toBe(event);
      expect(copy.target).toBe(frame);
      expect(copy).toMatchObject({ ...init, bubbles: true, cancelable: true });
    }
    expect(handled).toHaveBeenCalledTimes(4);
    expect(typed).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener("keydown", handled, true);
  }
});

it("offers find and the model shortcut only from the visible page", () => {
  const { frame, input, key } = page();
  const offered = vi.fn();
  frame.addEventListener("keydown", offered);
  for (const inert of [true, false]) {
    input.ownerDocument.documentElement.inert = inert;
    key({ key: "f", code: "KeyF", ctrlKey: true });
    key({ key: "m", code: "KeyM", altKey: true });
    expect(offered).toHaveBeenCalledTimes(inert ? 0 : 2);
  }
});

it("leaves unclaimed keys, text editing, Escape and Korean composition with the page", () => {
  const { frame, input, key } = page();
  const offered = vi.fn();
  const typed = vi.fn();
  frame.addEventListener("keydown", offered);
  input.addEventListener("keydown", typed);
  expect(key({ key: "F8", code: "F8" }).defaultPrevented).toBe(false);
  expect(typed).toHaveBeenCalledOnce();
  for (const letter of ["C", "V", "Z", "B"]) {
    key({ code: "Key" + letter, key: letter.toLowerCase(), ctrlKey: true });
    key({ code: "Key" + letter, key: letter.toLowerCase(), metaKey: true });
  }
  key({ key: "Enter", code: "Enter", ctrlKey: true });
  key({ key: "m", code: "KeyM" });
  key({ key: "Escape", code: "Escape", altKey: true });
  key({ key: "Process", code: "KeyM", altKey: true, isComposing: true });
  input.dispatchEvent(new Event("compositionstart", { bubbles: true }));
  key({ key: "ㅁ", code: "KeyA", altKey: true });
  input.dispatchEvent(new Event("compositionend", { bubbles: true }));
  expect(offered).toHaveBeenCalledOnce();
  expect(typed).toHaveBeenCalledTimes(14);
  key({ key: "m", code: "KeyM", altKey: true });
  expect(offered).toHaveBeenCalledTimes(2);
});

it("closes the window's open menus on a press in the page", () => {
  const { frame, input } = page();
  const pressed = vi.fn((event: Event) => [event.type, event.target, (event as PointerEvent).pointerType]);
  for (const type of ["pointerdown", "mousedown"]) document.addEventListener(type, pressed, { capture: true });
  try {
    input.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    input.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(pressed.mock.results.map(result => result.value)).toEqual([["pointerdown", frame, "touch"], ["mousedown", frame, undefined]]);
  } finally {
    for (const type of ["pointerdown", "mousedown"]) document.removeEventListener(type, pressed, { capture: true });
  }
});

it.each(["C:/work/a b.ts", "/home/me/notes.md", "\\\\server\\share\\보고서.pdf"])("opens a reply's raw file path %s in the saved chat", path => {
  const { click } = page();
  const open = vi.spyOn(files, "openFile").mockImplementation(() => {});
  for (const href of [path, path + ":42"]) {
    expect(click(href)).toBe(false);
    expect(open).toHaveBeenLastCalledWith({ threadId: "saved-thread", path });
  }
  expect(open).toHaveBeenCalledTimes(2);
});

it("allows download links and download navigation while keeping the page on its thread", () => {
  const { click, navigation } = page();
  const open = vi.spyOn(files, "openFile").mockImplementation(() => {});
  const navigate = (downloadRequest: string | null) => navigation.dispatchEvent(Object.assign(
    new Event("navigate", { cancelable: true }), { destination: { url: "/export" }, downloadRequest },
  ));
  expect(click("/export", true)).toBe(true);
  expect(open).not.toHaveBeenCalled();
  expect(navigate("")).toBe(true);
  expect(navigate("report.pdf")).toBe(true);
  expect(navigate(null)).toBe(false);
});

it.each(["ControlLeft", "ControlRight", "AltLeft", "AltRight"])("releases a held shortcut from the composer on %s", code => {
  const { frame, input } = page();
  const release = vi.fn((event: KeyboardEvent) => event.preventDefault());
  frame.addEventListener("keyup", release);
  const up = (code: string) => {
    const event = new KeyboardEvent("keyup", { code, bubbles: true, cancelable: true });
    input.dispatchEvent(event);
    return event.defaultPrevented;
  };
  expect(up("KeyA")).toBe(false);
  expect(up(code)).toBe(true);
  expect(release).toHaveBeenCalledOnce();
  expect(release.mock.calls[0]![0]).toMatchObject({ code, ctrlKey: false, altKey: false });
  input.ownerDocument.documentElement.inert = true;
  expect(up(code)).toBe(false);
});

it("keeps picker shortcuts available when resizing the page refocuses the editor", () => {
  const { input } = page();
  input.dataset.testid = "composer-editor";
  const picker = document.body.appendChild(document.createElement("div"));
  picker.setAttribute("data-model-picker-content", "");
  picker.tabIndex = -1;
  picker.focus();
  const focus = vi.spyOn(picker, "focus");
  input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(focus).toHaveBeenCalledOnce();
  picker.removeAttribute("data-model-picker-content");
  input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(focus).toHaveBeenCalledOnce();
});

it("holds the visible message through remeasurement and yields to scrolling", () => {
  const doc = page().frame.contentDocument!;
  const list = doc.body.appendChild(doc.createElement("div"));
  list.className = "messages-timeline-scroll";
  list.innerHTML = '<div data-message-role="user"></div><div data-message-role="assistant"></div>';
  const [first, second] = list.children;
  Object.defineProperty(list, "scrollHeight", { value: 1000 });
  list.scrollTop = 400;
  let y = 380;
  const bounds = (start: number) => new DOMRect(0, start - list.scrollTop, 300, 120);
  vi.spyOn(first!, "getBoundingClientRect").mockImplementation(() => bounds(610));
  vi.spyOn(second!, "getBoundingClientRect").mockImplementation(() => bounds(y));
  const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
  const cancel = vi.spyOn(window, "cancelAnimationFrame");
  const tick = () => frames.mock.calls.at(-1)![0](0);
  const cleanup = setWorkSteps(doc, false);
  y -= 40;
  tick();
  expect(list.scrollTop).toBe(360);
  y -= 10;
  tick();
  expect(list.scrollTop).toBe(350);
  doc.dispatchEvent(new WheelEvent("wheel"));
  expect(cancel).toHaveBeenCalledWith(1);
  cleanup?.();
});

it("keeps following the end as hidden rows regain height", () => {
  const doc = page().frame.contentDocument!;
  const list = doc.body.appendChild(doc.createElement("div"));
  list.className = "messages-timeline-scroll";
  let height = 800;
  Object.defineProperty(list, "scrollHeight", { get: () => height });
  list.scrollTop = height;
  doc.documentElement.toggleAttribute("data-hide-work-steps", true);
  const frames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
  const cleanup = setWorkSteps(doc, true);
  height += 105;
  frames.mock.calls.at(-1)![0](0);
  expect(list.scrollTop).toBe(height);
  cleanup?.();
});

it("translates work headings on arrival and language change without touching the conversation", async () => {
  syncChatLanguage("ko");
  const { doc, stop } = conversation();
  try {
    doc.body.insertAdjacentHTML("beforeend", `
      <div data-v2-item-type="notification"><p><span>Resumed thread</span></p></div>
      <div data-v2-item-type="error"><span class="text-destructive">Provider error</span><pre>Provider error</pre></div>
      <div data-user-message-body><span>Resumed thread</span></div>`);
    const text = (kind: string) => doc.querySelector(`[data-v2-item-type="${kind}"] span`)?.textContent;
    await vi.waitFor(() => expect(text("notification")).toBe("대화 재개"));
    expect(text("error")).toBe("엔진 오류");
    expect(doc.querySelector('[data-v2-item-type="error"] pre')?.textContent).toBe("Provider error");
    expect(doc.querySelector("[data-user-message-body]")?.textContent).toBe("Resumed thread");
    syncChatLanguage("en");
    expect(text("notification")).toBe("Resumed conversation");
    expect(text("error")).toBe("Engine error");
  } finally {
    stop();
    syncChatLanguage("en");
  }
});
