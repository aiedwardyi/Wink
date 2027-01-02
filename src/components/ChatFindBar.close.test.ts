// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/state/store";

interface Page {
  hits: ReturnType<typeof hit>[];
  more: boolean;
}

const mock = vi.hoisted(() => ({ landed: new Array<string>(), pages: new Array<(body: Page) => void>(), dispatch: () => {}, chatChoice: { current: 0 } }));

const hit = (messageId: string) => ({ threadId: "t", messageId, at: 1, row: 1, role: "bot", kind: "text", snippet: "q", matchStart: 0, matchLength: 1, matches: 1 });
const page = Array.from({ length: 100 }, (_, i) => hit(`m${i}`));

// oxlint-disable-next-line anti-slop/no-module-mocking -- the bar talks to the API and the store; this test releases one page by hand.
vi.mock("@/state/store", () => ({
  // the store's dispatch is stable, as useReducer's is
  useStore: () => ({ state: {}, dispatch: mock.dispatch, chatChoice: mock.chatChoice }),
  // the newest hit, then the first page again from just past it; any later page waits for the test
  api: vi.fn((path: string) => (path.includes("&before=m0&") ? Promise.resolve({ hits: page, more: true })
    : path.includes("&before=") ? new Promise<Page>((resolve) => { mock.pages.push(resolve); })
      : Promise.resolve({ hits: page.slice(0, 1), more: true }))),
}));
// oxlint-disable-next-line anti-slop/no-module-mocking -- landing scrolls the real transcript; only the call is recorded.
vi.mock("@/lib/focus-message", () => ({
  landOnSearchHit: async (found: { messageId: string }) => { mock.landed.push(found.messageId); },
  restoreChatChrome: () => {},
}));
// oxlint-disable-next-line anti-slop/no-module-mocking -- pins the default (chips) skin.
vi.mock("@/lib/skins", () => ({ useSkin: () => "precision", isTerminalSkin: () => false }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- keys stand in for strings.
vi.mock("@/lib/i18n", () => ({ useI18n: () => ({ t: (key: string) => key }) }));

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
  mock.pages.length = 0;
  vi.mocked(api).mockClear();
  document.body.innerHTML = "";
});

async function mount(threadId: string) {
  const host = document.body.appendChild(document.createElement("main"));
  root = createRoot(host);
  const show = (id: string) => root!.render(createElement(ChatFindBar, { threadId: id, initialQuery: "q", initialMessageId: "m99", onClose: () => {} }));
  await act(async () => show(threadId));
  await act(async () => {
    await vi.waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    await vi.mocked(api).mock.results[1]!.value;
  });
  expect(mock.landed).toEqual(["m99"]);
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="find.older"]')!.click());
  return show;
}

it("is what the phone's Back closes first", async () => {
  const layers: { key: string; close?: () => void }[] = [];
  const record = (event: WindowEventMap["orbit:back-layer"]) => layers.push(event.detail);
  window.addEventListener("orbit:back-layer", record);
  const onClose = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement("main")));
  try {
    await act(async () => root!.render(createElement(ChatFindBar, { threadId: "t", onClose })));
    expect(layers).toHaveLength(1);
    layers[0]!.close!();
    expect(onClose).toHaveBeenCalledOnce();
    await act(async () => root!.unmount());
    root = null;
    expect(layers.slice(1)).toEqual([{ key: layers[0]!.key }]);
  } finally {
    window.removeEventListener("orbit:back-layer", record);
  }
});

describe("ChatFindBar late older page", () => {
  const step = (way: "newer" | "older") => act(async () => document.querySelector<HTMLButtonElement>(`button[aria-label="find.${way}"]`)!.click());

  it("keeps the newer hit and uses the late page on the next trip back", async () => {
    await mount("t");
    await step("newer");
    expect(mock.landed.at(-1)).toBe("m98");
    await act(async () => mock.pages[0]!({ hits: [hit("older")], more: false }));
    expect(mock.landed).toEqual(["m99", "m98"]);
    await step("older");
    await step("older");
    expect(mock.landed.slice(-2)).toEqual(["m99", "older"]);
    expect(mock.pages).toHaveLength(1);
  });

  it.each([false, true])("after returning to the edge, steps onto the older page only on request (%s)", async (again) => {
    await mount("t");
    await step("newer");
    await step("older");
    if (again) await step("older");
    await act(async () => mock.pages[0]!({ hits: [hit("older")], more: false }));
    expect(mock.landed).toEqual(again ? ["m99", "m98", "m99", "older"] : ["m99", "m98", "m99"]);
    expect(mock.pages).toHaveLength(1);
  });

  it("does not land after the bar unmounts", async () => {
    await mount("t");
    expect(mock.landed).toEqual(["m99"]);
    await act(async () => root!.unmount());
    root = null;
    await act(async () => mock.pages[0]!({ hits: [hit("older")], more: false }));
    expect(mock.landed).toEqual(["m99"]);
  });

  it("does not land after the chat changes", async () => {
    const show = await mount("t");
    await act(async () => show("other"));
    await act(async () => mock.pages[0]!({ hits: [hit("older")], more: false }));
    expect(mock.landed).not.toContain("older");
  });
});
