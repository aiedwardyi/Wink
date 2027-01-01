// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import App from "./App";
import "@/components/ShowPane";
import { backDepth } from "@/lib/back-navigation";
import { closeShow, closeTab, paneTabs, tabKey, takeTurn } from "@/lib/show-pane";
import { closeVerifyWatch } from "@/lib/verify-watch";
import { SNAPSHOT_CACHE_KEY } from "@/state/snapshot-cache";

vi.mock("pdfjs-dist", () => ({ GlobalWorkerOptions: {}, getDocument: () => ({ promise: new Promise(() => {}), destroy() {} }) }));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.min.mjs" }));

class Events {
  static last: Events;
  onopen?: () => void;
  onmessage?: (event: MessageEvent) => void;
  constructor(url: string) { if (url.startsWith("/api/events")) Events.last = this; }
  close() {}
}

const SLOW = { timeout: 5_000 };

let host: HTMLDivElement;
let root: Root;
let sent = 0;
let leaf: Record<string, string>;

const live = { v: 1, runId: "run", owner: "b1", site: "localhost:5173/pricing", status: "completed", mode: "auto", decisionNonce: "nonce", offeredAt: Date.now(), replay: ["run"] };
const bots = ["Scout", "Juno", "Maple"].map((name, at) => ({
  id: `b${at + 1}`, threadId: `t${at + 1}`, name, busy: false, activity: "idle", modelSelection: { instanceId: "inst", model: "m" },
  messages: [{ id: `m${at + 1}`, role: "bot", kind: "note", text: "", at: 1, verify: { ...live, owner: `b${at + 1}` } }], activeLeafId: `m${at + 1}`,
}));

const steps = () => backDepth(history.state);
const layer = () => (history.state as { orbitBack?: string } | null)?.orbitBack;
const find = async <T extends Element = HTMLElement>(selector: string) => {
  await vi.waitFor(() => act(async () => expect(Boolean(document.querySelector(selector)), selector).toBe(true)), SLOW);
  return document.querySelector<T>(selector)!;
};
const press = async (selector: string) => { const at = await find(selector); await act(async () => at.click()); };
const key = (init: KeyboardEventInit) => act(async () => void window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
const tell = (type: string, detail?: unknown) => act(async () => void window.dispatchEvent(new CustomEvent(type, { detail })));
const pick = (id: string) => press(`[data-sidebar-row-id="${id}"] [role=button]`);
/** Lets a rewind land. */
const land = () => act(() => new Promise<void>((done) => setTimeout(done)));
const back = async () => { await act(async () => history.back()); await land(); };
const frame = (data: object) => act(async () => Events.last.onmessage?.(new MessageEvent("message", { data: JSON.stringify(data) })));
const say = (text: string, more: object = {}, threadId = "t1") => {
  const id = `new${++sent}`, parentId = leaf[threadId];
  leaf[threadId] = id;
  return frame({ kind: "message", threadId, message: { id, parentId, role: "bot", kind: "text", text, at: Date.now() + sent, ...more } });
};
const pdf = async (name = "deck") => {
  await say(`Done: [${name}.pdf](C:\\work\\${name}.pdf)`);
  await vi.waitFor(() => act(async () => expect(layer()).toBe("pane")), SLOW);
};

async function mount() {
  await act(async () => root.render(createElement(App)));
  await act(async () => Events.last.onopen?.());
  await frame({ kind: "hello", resumed: false, cursor: "stream00:1" });
  await find('[data-sidebar-row-id="b1"]');
  await land();
}

beforeEach(() => {
  leaf = Object.fromEntries(bots.map((bot) => [bot.threadId, bot.activeLeafId]));
  history.replaceState(null, "");
  // A browser lands a rewind later, never inside the call.
  const go = history.go.bind(history);
  vi.spyOn(history, "go").mockImplementation((by) => void setTimeout(() => go(by)));
  localStorage.setItem("omb-onboarding-done", "true");
  localStorage.setItem(SNAPSHOT_CACHE_KEY, JSON.stringify({ bots, groups: [], selectedId: "b1" }));
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", Events);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => String(url).startsWith("/api/bots?") ? Response.json({ bots, groups: [], cursor: "stream00:1" })
    : String(url).includes("/linked-file?") ? new Response(null, { status: 206 })
    : new Promise<Response>(() => {})));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  closeVerifyWatch();
  closeShow();
  for (const { threadId } of bots) for (const tab of paneTabs(threadId)) closeTab(threadId, tabKey(tab), null);
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** An open menu, as useBackLayer reports it. */
const menu = (key: string) => {
  const shut = () => void window.dispatchEvent(new CustomEvent("orbit:back-layer", { detail: { key } }));
  return { shut, open: () => tell("orbit:back-layer", { key, close: shut }) };
};
const check = async () => { await press("button[data-verify-watch]"); expect(layer()).toBe("pane"); };

describe("a tap still waiting for its answer", () => {
  it.each<[string, (here: () => boolean) => Promise<unknown>]>([
    ["a PDF opens by itself", async () => { await pdf(); expect(steps()).toBe(1); }],
    ["a second PDF opens beside it", async () => { await pdf(); await pdf("memo"); expect(paneTabs("t1")).toHaveLength(2); }],
    ["a bot sends anything else", async (here) => {
      for (const file of ["dog.png", "page.html", "notes.txt", "deck.pptx", "drawings"]) {
        await say(`[${file}](C:\\work\\${file})`);
        await land();
        expect(here(), file).toBe(true);
      }
      await say("", { kind: "note", verify: { ...live, runId: "next", owner: "b1" } });
    }],
    ["the connection comes back", () => frame({ kind: "hello", resumed: false, cursor: "stream01:1" })],
  ])("stays when %s", async (_, happens) => {
    await mount();
    const here = takeTurn();
    await happens(here);
    await land();
    expect(here()).toBe(true);
  });

  it("stays when the live checker shuts itself after its run", async () => {
    await mount();
    await check();
    const here = takeTurn();
    await act(async () => closeVerifyWatch());
    await land();
    expect([layer(), here()]).toEqual([undefined, true]);
  });

  it("stays when a chat behind this one is deleted elsewhere", async () => {
    await mount();
    await pick("b2");
    await pick("b3");
    expect(steps()).toBe(2);
    const here = takeTurn();
    await frame({ kind: "bot.deleted", botId: "b2" });
    await land();
    expect([steps(), here()]).toEqual([1, true]);
  });

  it("stays when its own press shut a menu whose Back step is still on its way out", async () => {
    await mount();
    const { open, shut } = menu("popup:menu");
    await open();
    await act(async () => shut());
    const here = takeTurn();
    await land();
    expect([steps(), here()]).toEqual([0, true]);
  });

  it.each<[string, () => unknown, string?]>([
    ["shuts the pane", () => press("button[data-show-pane-button]")],
    ["taps another file", () => press("[data-file-link]")],
    ["presses Back", back],
    ["goes to another chat", () => pick("b2")],
    ["opens the Forum", () => press("[data-board-button]")],
    ["opens Bot Details", () => press('button[aria-label="Open Scout\'s profile"]'), "settings"],
    ["opens Settings", () => key({ key: "i", code: "KeyI", altKey: true }), "app-settings"],
    ["opens the palette", () => key({ key: "k", code: "KeyK", ctrlKey: true }), "palette"],
    ["opens the model picker", () => key({ key: "m", code: "KeyM", altKey: true })],
    ["opens a message's menu", () => tell("orbit:message-menu", true), "message-menu"],
    ["opens a menu over it", async () => { const tab = await find("[data-pane-tab] [role=tab]"); await act(async () => void tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))); }],
  ])("ends when the person %s beside a PDF that opened by itself", async (_, goOn, on) => {
    await mount();
    const here = takeTurn();
    await pdf();
    expect(here()).toBe(true);
    await goOn();
    await land();
    if (on) expect(layer()).toBe(on);
    expect(here()).toBe(false);
  });

  it("ends with a Back press in the very moment a PDF opens by itself", async () => {
    await mount();
    await menu("popup:menu").open();
    let answer!: (res: Response) => void;
    vi.mocked(fetch).mockImplementation((url) => new Promise((done) => { if (!String(url).includes("&row=")) answer = done; }));
    await say("Done: [deck.pdf](C:\\work\\deck.pdf)");
    const here = takeTurn();
    await act(async () => {
      answer(new Response(null, { status: 206 }));
      // One microtask at a time: open in the store, not yet drawn.
      for (let turns = 0; turns < 50 && !paneTabs("t1").length; turns++) await Promise.resolve();
      expect([paneTabs("t1").length, layer()]).toEqual([1, "popup:menu"]);
      history.back();
    });
    await land();
    expect([layer(), steps(), here()]).toEqual(["pane", 1, false]);
  });

  it("ends when the person shuts the checker, or opens it where its tab is still picked", async () => {
    await mount();
    await check();
    for (const on of [undefined, "pane"]) {
      const here = takeTurn();
      await press("[data-verify-watch-icon]");
      await land();
      expect([layer(), here()]).toEqual([on, false]);
    }
  });

  it.each(["pick", "back", "marked"])("reads only the chat revealed from the phone menu via %s", async (way) => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("max-width") || query.includes("reduce"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await mount();
    await press("[data-phone-menu]");
    const reads = () => vi.mocked(fetch).mock.calls.filter(([path, init]) => path === "/api/bots/b1" && init?.method === "PATCH");
    if (way === "marked") {
      await frame({ kind: "bot", bot: { ...bots[1], unread: true, unreadAfterId: "m2" } });
      await pick("b2");
      expect(vi.mocked(fetch).mock.calls.some(([path, init]) => path === "/api/bots/b2" && init?.method === "PATCH")).toBe(true);
      return;
    }
    await say("The tickets are ready.");
    const { messages, ...bot } = bots[0]!;
    await frame({ kind: "bot", bot: { ...bot, activeLeafId: leaf.t1, unread: true } });
    expect(reads()).toHaveLength(0);
    if (way === "pick") {
      await pick("b2");
      await find("[data-phone-menu] [data-menu-unread]");
      expect(reads()).toHaveLength(0);
    } else {
      await back();
      await vi.waitFor(() => expect(reads()).toHaveLength(1));
    }
  });

  it("ends when the person opens the list on a phone", async () => {
    vi.spyOn(window, "matchMedia").mockImplementation((query) => ({ matches: query.includes("max-width") || query.includes("reduce"), media: query, addEventListener: vi.fn(), removeEventListener: vi.fn() }) as unknown as MediaQueryList);
    await mount();
    const here = takeTurn();
    await press("[data-phone-menu]");
    expect([layer(), here()]).toEqual(["drawer", false]);
  });
});
