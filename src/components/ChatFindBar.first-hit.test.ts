// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Page {
  hits: ReturnType<typeof hit>[];
  more: boolean;
}

const mock = vi.hoisted(() => ({ landed: new Array<string>(), asked: new Array<string>(), answers: new Array<(body: Page | Promise<Page>) => void>(), dispatch: vi.fn(), chatChoice: { current: 0 } }));

const hit = (messageId: string, row = 7) => ({ threadId: "t", messageId, at: 1, row, role: "bot", kind: "text", snippet: "q", matchStart: 0, matchLength: 1, matches: 1 });

// oxlint-disable-next-line anti-slop/no-module-mocking -- the bar talks to the API and the store; this test answers each request by hand.
vi.mock("@/state/store", () => ({
  // the store's dispatch is stable, as useReducer's is
  useStore: () => ({ state: {}, dispatch: mock.dispatch, chatChoice: mock.chatChoice }),
  api: (path: string) => {
    mock.asked.push(path);
    return new Promise<Page>((resolve) => { mock.answers.push(resolve); });
  },
}));
// oxlint-disable-next-line anti-slop/no-module-mocking -- landing scrolls the real transcript; only the call is recorded.
vi.mock("@/lib/focus-message", () => ({
  landOnSearchHit: async (found: { messageId: string }) => { mock.landed.push(found.messageId); },
  restoreChatChrome: () => {},
}));
// oxlint-disable-next-line anti-slop/no-module-mocking -- pins the default (chips) skin.
vi.mock("@/lib/skins", () => ({ useSkin: () => "precision", isTerminalSkin: () => false }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- keys and their values stand in for strings.
vi.mock("@/lib/i18n", () => ({ useI18n: () => ({ t: (key: string, values?: { current: number; total: number | string }) => (values ? `${key} ${values.current}/${values.total}` : key) }) }));

import { ChatFindBar } from "./ChatFindBar";

let root: ReturnType<typeof createRoot> | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await act(async () => root?.unmount());
  root = null;
  mock.landed.length = 0;
  mock.asked.length = 0;
  mock.answers.length = 0;
  mock.dispatch.mockClear();
  document.body.innerHTML = "";
});

async function open(initialMessageId: string | null = null) {
  const host = document.body.appendChild(document.createElement("main"));
  root = createRoot(host);
  await act(async () => root!.render(createElement(ChatFindBar, { threadId: "t", initialQuery: "q", initialMessageId, onClose: () => {} })));
  // the bar asks after its debounce
  await act(async () => vi.waitFor(() => expect(mock.asked).not.toHaveLength(0)));
  const label = () => host.querySelector("[data-chat-find] span")?.textContent;
  const answer = async (body: Page) => act(async () => mock.answers.shift()!(body));
  return { label, answer };
}

const rest = Array.from({ length: 99 }, (_, i) => hit(`m${i + 1}`));

describe("ChatFindBar first hit", () => {
  it.each([false, true])("reports a failed read and keeps any hit already found (landed: %s)", async (landed) => {
    const { label, answer } = await open();
    if (landed) await answer({ hits: [hit("m0")], more: true });
    await act(async () => mock.answers.shift()!(Promise.reject(new Error("offline"))));
    expect(mock.dispatch).toHaveBeenCalledWith({ type: "error", message: "offline" });
    expect(label()).toBe(landed ? "find.of 1/1+" : "search.error");
    expect(mock.landed).toEqual(landed ? ["m0"] : []);
    if (!landed) return;
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="find.older"]')!.click());
    await answer({ hits: [hit("m1")], more: false });
    expect(label()).toBe("find.of 2/2");
    expect(mock.landed).toEqual(["m0", "m1"]);
  });

  it("lands on the newest hit before the rest of the page, then counts the whole page", async () => {
    const { label, answer } = await open();
    expect(mock.asked).toEqual(["/api/search?q=q&limit=1&threadId=t&view=chips"]);
    await answer({ hits: [hit("m0")], more: true });
    expect(mock.landed).toEqual(["m0"]);
    expect(label()).toBe("find.searching");
    // the rest goes on from just past the hit's place, the hit included: a sync can edit or remove that row in between
    expect(mock.asked[1]).toBe("/api/search?q=q&limit=100&threadId=t&view=chips&before=m0&at=1&row=8");
    await answer({ hits: [hit("m0"), ...rest], more: true });
    expect(mock.landed).toEqual(["m0"]);
    expect(label()).toBe("find.of 1/100+");
  });

  it("asks once when the chat has one hit", async () => {
    const { label, answer } = await open();
    await answer({ hits: [hit("m0")], more: false });
    expect(mock.asked).toHaveLength(1);
    expect(mock.landed).toEqual(["m0"]);
    expect(label()).toBe("find.of 1/1");
  });

  it("lands on the clicked message without taking focus from a new sidebar search", async () => {
    const sidebar = document.body.appendChild(document.createElement("div"));
    sidebar.dataset.sidebarSearch = "";
    const search = sidebar.appendChild(document.createElement("input"));
    const blur = vi.fn();
    search.addEventListener("blur", blur);
    search.focus();
    const type = (text: string) => act(async () => {
      for (const letter of text) {
        const input = document.activeElement as HTMLInputElement;
        input.setRangeText(letter, input.selectionStart!, input.selectionEnd!, "end");
        input.dispatchEvent(new InputEvent("input", { bubbles: true, data: letter, inputType: "insertText" }));
      }
    });
    await type("bask");
    expect(search.value).toBe("bask");
    const { answer } = await open("m5");
    await answer({ hits: [hit("m5")], more: false });
    expect(mock.landed).toEqual(["m5"]);
    await type("et");
    expect({ query: search.value, focused: document.activeElement === search, blurs: blur.mock.calls.length })
      .toEqual({ query: "basket", focused: true, blurs: 0 });
  });

  it("waits for the rest of the page when the clicked row is further back", async () => {
    const { answer } = await open("m5");
    expect(document.activeElement).toBe(document.querySelector("[data-chat-find] input"));
    await answer({ hits: [hit("m0")], more: true });
    expect(mock.landed).toEqual([]);
    await answer({ hits: [hit("m0"), ...rest], more: false });
    expect(mock.landed).toEqual(["m5"]);
  });

  it("does not land again after a second sidebar hit starts opening", async () => {
    const { answer } = await open("m5");
    await answer({ hits: [hit("m0")], more: true });
    mock.chatChoice.current++;
    await answer({ hits: [hit("m0"), ...rest], more: false });
    expect(mock.landed).toEqual([]);
  });

  it("moves to the next hit when a sync took the newest one before the rest came", async () => {
    const { label, answer } = await open();
    await answer({ hits: [hit("m0")], more: true });
    expect(mock.landed).toEqual(["m0"]);
    // m0 was edited so it no longer matches: the rest, read from just past it, leaves it out
    await answer({ hits: rest, more: false });
    expect(mock.landed).toEqual(["m0", "m1"]);
    expect(label()).toBe("find.of 1/99");
  });

  it("counts only the real Enter after confirming a Korean syllable", async () => {
    const { answer } = await open();
    await answer({ hits: [hit("m0"), hit("m1"), hit("m2")], more: false });
    const input = document.querySelector<HTMLInputElement>("[data-chat-find] input")!;
    const enter = (isComposing: boolean, keyCode: number, shiftKey = false) => act(async () => {
      const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, shiftKey, isComposing });
      Object.defineProperty(event, "keyCode", { value: keyCode });
      input.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(!isComposing && keyCode !== 229);
    });
    await enter(true, 13);
    await enter(false, 229);
    expect(mock.landed).toEqual(["m0"]);
    await enter(false, 13);
    await enter(false, 13, true);
    expect(mock.landed).toEqual(["m0", "m1", "m0"]);
  });

  it("does not step through the last query's hits while a new query is read", async () => {
    const { answer } = await open();
    await answer({ hits: [hit("m0"), hit("m1")], more: false });
    expect(mock.landed).toEqual(["m0"]);
    const input = document.querySelector<HTMLInputElement>("[data-chat-find] input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "other");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(mock.landed).toEqual(["m0"]);
  });

  it("stays on the newest hit when the rest has it again", async () => {
    const { answer } = await open();
    await answer({ hits: [hit("m0")], more: true });
    await answer({ hits: [hit("m0"), ...rest], more: false });
    expect(mock.landed).toEqual(["m0"]);
  });
});
