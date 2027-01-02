// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement, Fragment, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi, onTestFinished } from "vitest";
import type { FolderEntry, FolderNews } from "../../shared/folders-pane";
import { useFileDrop } from "@/lib/use-file-drop";
import { folderRowDrop } from "@/lib/folder-row-drop";
import * as i18n from "@/lib/i18n";
import { PHONE_QUERY } from "@/lib/phone-swipe";
import * as folders from "@/lib/folders-pane";
import * as files from "@/lib/open-file";
import * as pane from "@/lib/verify-watch";
import { EditDialog } from "./FoldersDialogs";
import { FoldersPane } from "./FoldersPane";

const link = vi.hoisted(() => {
  let up = true;
  const all = new Set<() => void>();
  return { get: () => up, set: (next: boolean) => { up = next; for (const each of all) each(); }, watch: (each: () => void) => { all.add(each); return () => void all.delete(each); } };
});
vi.mock("@/state/store", async (original) => ({ ...await original<object>(), useConnected: () => useSyncExternalStore(link.watch, link.get) }));

const DAY = Date.UTC(2026, 11, 1);
const entry = (name: string, dir: boolean, size = 1000): FolderEntry => dir ? { name, dir, modified: DAY } : { name, dir, size, modified: DAY };
const TOP = [entry("10_기타", true), entry("사건 총람.xlsx", false, 48_000), entry("2_제출서류", true), entry("요약.xlsx", false), entry("Brief.pdf", false, 286_000), entry("1_원본 자료", true)];
const INSIDE: Record<string, FolderEntry[]> = { "": TOP, "2_제출서류": [entry("BRIEF.pdf", false)] };

let host: HTMLDivElement;
let slot: HTMLSpanElement;
let root: Root;
let pin: string | null;
let posts: { route: string; body: unknown }[];

class News {
  static open: News[] = [];
  onopen?: () => void;
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) { News.open.push(this); }
  close() { News.open = News.open.filter((stream) => stream !== this); }
  static start = () => act(async () => { for (const stream of News.open) stream.onopen?.(); });
  static tell = (news: FolderNews | null) => act(async () => { for (const stream of News.open) stream.onmessage?.({ data: JSON.stringify(news) }); });
}

beforeEach(() => {
  News.open = [];
  vi.stubGlobal("EventSource", News);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  pin = "5_작업공간/받은 자료";
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const route = decodeURIComponent(url.slice(url.indexOf("/folders/") + "/folders/".length));
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (route.startsWith("list?path=")) return reply({ entries: INSIDE[route.slice("list?path=".length)] ?? [], more: false, pin, bin: 2 });
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    posts.push({ route, body });
    if (route.startsWith("copy?")) return reply({ path: "1_원본 자료/brief.pdf" }, 201);
    if (route === "rename") return reply({ from: body.path, path: body.name });
    if (route === "delete") return reply({ id: "bin-1" });
    return reply({ error: "missing" }, 404);
  }));
  host = document.body.appendChild(document.createElement("div"));
  slot = document.body.appendChild(document.createElement("span"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  slot.remove();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const frame = () => act(async () => { await new Promise((done) => requestAnimationFrame(() => done(null))); });

async function show(chat = vi.fn()) {
  function Chat() {
    return createElement("p", { className: "chat" }, useFileDrop(chat) ? "dragging" : "idle");
  }
  const pane = createElement(FoldersPane, { botId: "b1", botName: "도담", threadId: "t1", active: true, binSlot: slot });
  await act(async () => root.render(createElement(Fragment, null, createElement(Chat), createElement("aside", { "data-own-drop": "", className: "show-pane" }, pane))));
  await flush();
  return chat;
}

const paths = () => [...host.querySelectorAll<HTMLElement>(".folders-entry")].map((row) => row.dataset.path);
function measureRows(height: number) {
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(Math.round(height));
  vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) { return Math.round(paths().indexOf(this.dataset.path) * height); });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.matches(".folders-entry") ? paths().indexOf(this.dataset.path) * height - tree.scrollTop : 0, 400, height);
  });
  onTestFinished(() => void vi.restoreAllMocks());
  const tree = part<HTMLElement>(host, ".folders-tree");
  return tree;
}
function row(path: string) {
  const found = [...host.querySelectorAll<HTMLElement>(".folders-entry")].find((entry) => entry.dataset.path === path);
  if (!found) throw new Error(`no row ${path}`);
  return found;
}
const part = <T extends Element>(scope: ParentNode, selector: string) => {
  const found = scope.querySelector<T>(selector);
  if (!found) throw new Error(`no ${selector}`);
  return found;
};
function button(text: string) {
  const found = [...document.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text);
  if (!found) throw new Error(`no button ${text}`);
  return found;
}
const click = (target: Element) => act(async () => { target.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const key = (target: Element, name: string, composing = false) => act(async () => {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  Object.defineProperty(event, "isComposing", { value: composing });
  target.dispatchEvent(event);
});
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
async function dropFile(target: Element, file: File) {
  const items = [{ kind: "file", getAsFile: () => file, webkitGetAsEntry: () => ({ isFile: true, isDirectory: false, name: file.name, file: (done: (file: File) => void) => done(file) }) }];
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [file], items, dropEffect: "none" } });
  await act(async () => { target.dispatchEvent(event); });
  await flush();
  return event;
}

describe("Folders tab", () => {
  it.each([["en", "Add to chat"], ["ko", "채팅에 추가"]] as const)("adds only files through this chat's drop handler on phones (%s)", async (locale, label) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_QUERY }));
    i18n.applyLocale(locale);
    const close = vi.spyOn(pane, "closePane");
    const accept = vi.fn(() => true);
    const other = vi.fn(() => true);
    const discard = folderRowDrop(host, "other", vi.fn(), other);
    const stop = folderRowDrop(host, "b1", vi.fn(), accept);
    try {
      await show();
      expect(host.querySelectorAll(".folders-add")).toHaveLength(3);
      expect(row("2_제출서류").querySelector(".folders-add")).toBeNull();
      await click(part(row("2_제출서류"), ".folders-expander"));
      await flush();
      const add = part<HTMLButtonElement>(row("2_제출서류/BRIEF.pdf"), ".folders-add");
      expect(add.title).toBe(label);
      expect(add.getAttribute("aria-label")).toContain("BRIEF.pdf");
      expect(add.nextElementSibling?.matches(".folders-more")).toBe(true);
      accept.mockReturnValueOnce(false);
      await click(add);
      expect(close).not.toHaveBeenCalled();
      expect(part(host, ".folders-notice").textContent).toBeTruthy();
      await click(add);
      expect(accept).toHaveBeenCalledWith(expect.objectContaining({ path: "2_제출서류/BRIEF.pdf" }));
      expect(close).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
      expect(posts).toEqual([]);

      stop();
      await click(part(row("요약.xlsx"), ".folders-add"));
      expect(close).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
      expect(part(host, ".folders-notice").textContent).toBeTruthy();
    } finally {
      stop();
      discard();
      close.mockRestore();
      i18n.applyLocale("en");
    }
  });

  it("reopens on what it listed last and draws only the row that changed, none when it closes", async () => {
    const at = (active: boolean) => act(async () => root.render(createElement(FoldersPane, { botId: "again", botName: "도담", active, binSlot: active ? slot : null })));
    await at(true);
    await flush();
    const drawn = vi.spyOn(folders, "dateText");
    const words = vi.spyOn(i18n, "useI18n");
    await at(true);
    expect(words).not.toHaveBeenCalled();
    await at(false);
    expect(drawn).toHaveBeenCalledTimes(0);
    await act(async () => root.unmount());
    root = createRoot(host);
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => { answer = done; })));
    await at(true);
    expect(paths()).toHaveLength(TOP.length);
    expect(slot.textContent).toContain("2");
    drawn.mockClear();
    await act(async () => answer(Response.json({ entries: TOP.map((each) => each.name === "Brief.pdf" ? { ...each, size: 9 } : each), more: false, pin, bin: 2 })));
    await flush();
    expect(drawn).toHaveBeenCalledTimes(1);
    drawn.mockRestore();
    words.mockRestore();
  });

  it("marks the last visit's rows as being read, and drops the ones that can't be read any more", async () => {
    const at = (project: string) => act(async () => root.render(createElement(FoldersPane, { key: project, botId: "gone", botName: "도담", project, active: true, binSlot: slot })));
    const leave = async () => { await act(async () => root.unmount()); root = createRoot(host); };
    const busy = () => host.querySelector(".folders-pane")?.getAttribute("aria-busy");
    const expand = () => act(async () => part<HTMLElement>(row("2_제출서류"), ".folders-expander").click());
    await at("C:/Lake");
    await flush();
    await expand();
    await flush();
    const whole = paths();
    expect(whole.length).toBeGreaterThan(TOP.length);
    expect(busy()).toBeNull();
    await leave();

    const answers = new Map<string, (response: Response) => void>();
    vi.stubGlobal("fetch", vi.fn((url: string) => new Promise<Response>((done) => { answers.set(decodeURIComponent(url.slice(url.indexOf("path=") + 5)), done); })));
    const gone = async (path: string) => { await act(async () => answers.get(path)!(Response.json({ error: "missing" }, { status: 404 }))); await flush(); };
    await at("C:/Hills");
    expect(paths()).toEqual([]);
    expect(host.querySelector(".folders-pins")).toBeNull();
    await leave();

    await at("C:/Lake");
    expect(paths()).toHaveLength(TOP.length);
    expect(busy()).toBe("true");
    await act(async () => answers.get("")!(Response.json({ entries: TOP, more: false, pin, bin: 2 })));
    await flush();
    expect(busy()).toBeNull();
    await expand();
    expect(paths()).toEqual(whole);
    expect(busy()).toBe("true");
    await gone("2_제출서류");
    expect(paths()).toHaveLength(TOP.length);
    expect(busy()).toBeNull();
    await leave();

    await at("C:/Lake");
    await gone("");
    expect(paths()).toEqual([]);
    expect(host.querySelector(".folders-pins")).toBeNull();
    expect(host.querySelector(".folders-empty")?.textContent).toBe("This folder can't be opened right now.");
    expect(busy()).toBeNull();
  });

  it("starts nothing from the last visit's rows, and closes the box of a file that is gone", async () => {
    const at = (active = true) => act(async () => root.render(createElement(FoldersPane, { botId: "former", botName: "도담", active, binSlot: slot })));
    await at();
    await flush();
    await act(async () => root.unmount());
    root = createRoot(host);
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => { answer = done; })));
    const list = async (entries: FolderEntry[]) => { await act(async () => answer(Response.json({ entries, more: false, pin, bin: 2 }))); await flush(); };
    const boxes = () => document.querySelectorAll('[role="dialog"], [role="menu"]').length;
    const drag = async () => {
      const event = Object.assign(new Event("dragstart", { bubbles: true, cancelable: true }), { dataTransfer: { setData: () => {}, setDragImage: () => {}, types: [] } });
      await act(async () => { part(row("Brief.pdf"), ".folders-name").dispatchEvent(event); });
      return event.defaultPrevented;
    };
    const name = () => part(row("Brief.pdf"), ".folders-name");
    await at();
    for (const pressed of ["F2", "Delete"]) await key(name(), pressed);
    await click(part(row("Brief.pdf"), ".folders-more"));
    await dropFile(row("2_제출서류"), new File(["x"], "new.pdf"));
    await dropFile(part(host, ".folders-incoming"), new File(["x"], "new.pdf"));
    expect(boxes()).toBe(0);
    expect(await drag()).toBe(true);

    await list(TOP);
    expect(boxes()).toBe(0);
    expect(await drag()).toBe(false);
    await key(name(), "F2");
    expect(boxes()).toBe(1);
    await at(false);
    await at();
    await list(TOP.filter((each) => each.name !== "Brief.pdf"));
    expect(boxes()).toBe(0);
    await at(false);
    await at();
    await list(TOP);
    expect(boxes()).toBe(0);
  });

  it("starts nothing from a folder that is gone since the pane was left", async () => {
    const at = (active = true) => act(async () => root.render(createElement(FoldersPane, { botId: "unlinked", botName: "도담", active, binSlot: slot })));
    await at();
    await flush();
    await act(async () => part<HTMLElement>(row("2_제출서류"), ".folders-expander").click());
    await flush();
    const inside = paths().find((path) => path!.startsWith("2_제출서류/"))!;
    await at(false);
    const answers = new Map<string, (response: Response) => void>();
    vi.stubGlobal("fetch", vi.fn((url: string) => new Promise<Response>((done) => { answers.set(decodeURIComponent(url.slice(url.indexOf("path=") + 5)), done); })));
    await at();
    const boxes = () => document.querySelectorAll('[role="dialog"], [role="menu"]').length;
    for (const path of ["Brief.pdf", inside]) await key(part(row(path), ".folders-name"), "F2");
    expect(boxes()).toBe(0);
    await act(async () => answers.get("2_제출서류")!(Response.json({ error: "missing" }, { status: 404 })));
    await flush();
    expect(paths()).toHaveLength(TOP.length);
    await act(async () => answers.get("")!(Response.json({ error: "missing" }, { status: 404 })));
    await flush();
    expect(paths()).toEqual([]);
    expect(host.querySelector(".folders-pins")).toBeNull();
    expect(host.querySelector(".folders-empty")?.textContent).toBe("This folder can't be opened right now.");
  });

  it("adds no file to the chat, and deletes none, until its folder has been read again", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_QUERY }));
    const accept = vi.fn(() => true);
    const stop = folderRowDrop(host, "again", vi.fn(), accept);
    const at = (active = true) => act(async () => root.render(createElement(FoldersPane, { botId: "again", botName: "도담", active, binSlot: slot })));
    try {
      await at();
      await flush();
      await at(false);
      let answer!: (response: Response) => void;
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => { answer = done; })));
      await at();
      const add = () => click(part(row("Brief.pdf"), ".folders-add"));
      await add();
      await key(part(row("Brief.pdf"), ".folders-name"), "Delete");
      expect(accept).not.toHaveBeenCalled();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      await act(async () => answer(Response.json({ entries: TOP, more: false, pin, bin: 2 })));
      await flush();
      await add();
      expect(accept).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it.each(["link", "window"])("keeps the rows of a list one failed read left behind, locked, and asks for it again once the %s is back", async (back) => {
    const at = (active = true) => act(async () => root.render(createElement(FoldersPane, { botId: `back-${back}`, botName: "도담", active, binSlot: slot })));
    const comeBack = async () => {
      if (back === "link") for (const up of [false, true]) await act(async () => link.set(up));
      else await act(async () => { window.dispatchEvent(new Event("focus")); });
      await flush();
    };
    const boxes = () => document.querySelectorAll('[role="dialog"], [role="menu"]').length;
    const busy = () => host.querySelector(".folders-pane")?.getAttribute("aria-busy");
    let asks: string[] = [];
    let down: string | null = null;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const path = decodeURIComponent(url.slice(url.indexOf("=") + 1));
      asks.push(path);
      if (path === down) return Response.json({ error: "down" }, { status: 503 });
      return Response.json(url.includes("/search?") ? { results: [{ ...entry("Brief.pdf", false), path: "Brief.pdf" }], more: false } : { entries: INSIDE[path] ?? [], more: false, pin, bin: 2 });
    }));
    await at();
    await flush();
    expect(asks).toEqual([""]);
    await click(part(row("2_제출서류"), ".folders-expander"));
    await flush();
    const whole = paths();
    await at(false);
    down = "";
    asks = [];
    await at();
    await flush();
    expect(asks).toEqual(["", "2_제출서류"]);
    expect(paths()).toEqual(whole);
    expect(busy()).toBe("true");
    await key(part(row("Brief.pdf"), ".folders-name"), "F2");
    await click(part(row("Brief.pdf"), ".folders-more"));
    expect(boxes()).toBe(0);
    down = null;
    asks = [];
    await comeBack();
    expect(asks, "only the list that failed").toEqual([""]);
    expect(paths()).toEqual(whole);
    expect(busy()).toBeNull();
    await comeBack();
    expect(asks).toEqual([""]);
    await key(part(row("Brief.pdf"), ".folders-name"), "F2");
    expect(boxes()).toBe(1);
    await click(button("Cancel"));

    down = "Brief";
    await type(part<HTMLInputElement>(host, ".folders-search input"), "Brief");
    await flush();
    expect(paths()).toEqual([]);
    down = null;
    await comeBack();
    expect(paths()).toEqual(["Brief.pdf"]);
  });

  it("shows a hit only for the words that are typed now, and starts nothing from it while they are asked again", async () => {
    const at = (active = true) => act(async () => root.render(createElement(FoldersPane, { botId: "finds", botName: "도담", active, binSlot: slot })));
    const type = async (words: string) => {
      const input = part<HTMLInputElement>(host, ".folders-search input");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, words);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await at();
    await flush();
    const asks: ((response: Response) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn((url: string) => url.includes("/list?") ? Promise.resolve(Response.json({ entries: TOP, more: false, pin, bin: 2 })) : new Promise<Response>((done) => { asks.push(done); })));
    const answer = async (response: Response) => { await act(async () => asks.at(-1)!(response)); await flush(); };
    const found = () => Response.json({ results: [{ ...entry("Brief.pdf", false), path: "Brief.pdf" }], more: false });
    const boxes = () => document.querySelectorAll('[role="dialog"], [role="menu"]').length;
    await type("Bri");
    await answer(found());
    expect(paths()).toEqual(["Brief.pdf"]);
    await type("Lake");
    expect(paths()).toEqual([]);
    expect(host.querySelector(".folders-empty")).toBeNull();
    await answer(Response.json({ error: "missing" }, { status: 503 }));
    expect(paths()).toEqual([]);
    expect(host.querySelector(".folders-empty")?.textContent).toBe("This folder can't be opened right now.");
    await type("Bri");
    await answer(found());
    await at(false);
    await at();
    expect(paths()).toEqual(["Brief.pdf"]);
    await key(part(row("Brief.pdf"), ".folders-name"), "F2");
    expect(boxes()).toBe(0);
    await answer(found());
    await key(part(row("Brief.pdf"), ".folders-name"), "F2");
    expect(boxes()).toBe(1);
  });

  it("keeps the newest answer for a folder when an older one comes late", async () => {
    const answers: ((response: Response) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => { answers.push(done); })));
    const at = (active = true) => act(async () => root.render(createElement(FoldersPane, { botId: "late", botName: "도담", active, binSlot: slot })));
    const list = async (ask: number, name: string) => { await act(async () => answers[ask](Response.json({ entries: [entry(name, false)], more: false, pin, bin: 2 }))); await flush(); };
    const leave = async () => { await act(async () => root.unmount()); root = createRoot(host); };
    await at();
    await at(false);
    await at();
    await list(1, "New.txt");
    await list(0, "Earlier.txt");
    expect(paths()).toEqual(["New.txt"]);
    await leave();
    await at();
    await leave();
    await at();
    await list(3, "Newest.txt");
    await list(2, "Earlier.txt");
    await leave();
    await at();
    expect(paths()).toEqual(["Newest.txt"]);
  });

  it.each(["mouse", "touch"])("opens the adjacent file on a quick second %s press", async (pointerType) => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: pointerType === "touch" && query === PHONE_QUERY }));
    vi.stubGlobal("fetch", async () => Response.json({ entries: [entry("a.txt", false), entry("b.txt", false)], more: false, pin, bin: 0 }));
    await show();
    const press = async (path: string, clientY: number, at: number, detail = 1) => {
      const event = new PointerEvent("click", { bubbles: true, pointerType, isPrimary: true, detail, clientX: 90, clientY });
      Object.defineProperty(event, "timeStamp", { value: at });
      await act(async () => { part(row(path), ".folders-name").dispatchEvent(event); });
      expect(part(host, ".folders-details .folders-clip").textContent).toBe(path);
    };
    await press("a.txt", 191, 1000);
    await press("b.txt", 209, 1430);
    await press("a.txt", 199, 1500, 2);
  });

  it.each(["mouse", "touch"])("opens a file on a double %s press and on Enter, not on one press or Space", async (pointerType) => {
    const open = vi.spyOn(files, "openProjectFile").mockImplementation(() => {});
    onTestFinished(() => open.mockRestore());
    await show();
    const name = () => part(row("요약.xlsx"), ".folders-name");
    const press = (at: number, detail: number) => act(async () => {
      const event = new PointerEvent("click", { bubbles: true, pointerType, detail, clientX: 90, clientY: 190 });
      Object.defineProperty(event, "timeStamp", { value: at });
      name().dispatchEvent(event);
    });
    await press(1000, 1);
    await press(1600, 1);
    await press(1700, 0);
    expect(open).not.toHaveBeenCalled();
    await press(3000, 1);
    await press(3200, pointerType === "touch" ? 1 : 2);
    await press(3300, 3);
    expect(open.mock.calls).toEqual([[{ threadId: "t1", path: "요약.xlsx", src: `/api/bots/b1/folders/raw?path=${encodeURIComponent("요약.xlsx")}` }]]);
    await key(name(), "Enter");
    expect(open).toHaveBeenCalledTimes(2);
    await key(part(row("2_제출서류"), ".folders-name"), "Enter");
    await key(part(row("요약.xlsx"), ".folders-more"), "Enter");
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("takes a second quick press close to the first as its double click, and one elsewhere as a step", async () => {
    INSIDE["1_원본 자료"] = [entry("old", true), entry("other", true)];
    INSIDE["1_원본 자료/old"] = [entry("deep", true)];
    onTestFinished(() => { delete INSIDE["1_원본 자료"]; delete INSIDE["1_원본 자료/old"]; });
    await show();
    let at = 0;
    const press = async (path: string, wait: number, clientX: number, clientY: number, detail = 1) => {
      const event = new MouseEvent("click", { bubbles: true, detail, clientX, clientY });
      Object.defineProperty(event, "timeStamp", { value: at += wait });
      await act(async () => { part(row(path), ".folders-name").dispatchEvent(event); });
      await flush();
    };
    const inside = ["1_원본 자료/old", "1_원본 자료/other"];
    for (const [path, x, y, detail, shown] of [
      ["1_원본 자료/old", 20, 118, 2, inside],
      ["1_원본 자료/old", 28, 121, 1, inside],
      ["1_원본 자료/other", 23, 126, 1, inside],
      ["1_원본 자료/old", 120, 118, 1, ["1_원본 자료/old/deep"]],
      ["1_원본 자료/old", 120, 118, 2, ["1_원본 자료/old/deep"]],
      ["1_원본 자료/other", 20, 154, 1, []],
    ] as const) {
      await press("1_원본 자료", 1000, 20, 118);
      await press(path, 200, x, y, detail);
      expect(paths(), `${x} ${y} ${detail}`).toEqual(shown);
      if (shown !== inside) await click(part(host, '[aria-label="Back"]'));
      await click(part(host, '[aria-label="Back"]'));
    }
    await press("1_원본 자료", 1000, 20, 118);
    await press("1_원본 자료/old", 600, 20, 118);
    expect(paths()).toEqual(["1_원본 자료/old/deep"]);
  });

  describe("in a folder of 200 files", () => {
    beforeEach(() => { INSIDE[""] = Array.from({ length: 200 }, (_, n) => entry(`f${String(n).padStart(3, "0")}.txt`, false, 1000 - n)); });
    afterEach(() => { INSIDE[""] = TOP; });
    const answered = async <T,>(press: () => void, read: () => T) => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
      press();
      for (let step = 0; step < 5; step++) await Promise.resolve();
      const first = read();
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      await frame();
      await flush();
      return first;
    };
    const search = (value: string) => {
      const input = part<HTMLInputElement>(host, ".folders-search input");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    };

    it("reopens with the first rows, then draws the rest", async () => {
      await show();
      await act(async () => root.unmount());
      root = createRoot(host);
      const first = await answered(() => flushSync(() => root.render(createElement(FoldersPane, { botId: "b1", botName: "도담", threadId: "t1", active: true, binSlot: slot }))), paths);
      expect([first.length, first[0]]).toEqual([60, "f000.txt"]);
      expect(paths()).toHaveLength(200);
    });

    it("draws only the new row when a file comes above the others", async () => {
      await show();
      await frame();
      await frame();
      expect(paths()).toHaveLength(200);
      const drawn = vi.spyOn(folders, "dateText");
      onTestFinished(() => drawn.mockRestore());
      INSIDE[""] = [entry("0.txt", false), ...INSIDE[""]!];
      await News.tell({ folders: [""], rows: [] });
      expect(paths()[0]).toBe("0.txt");
      expect(drawn).toHaveBeenCalledTimes(1);
    });

    it("keeps the scroll position of a sort when a listing lands in the same frame", async () => {
      await show();
      await frame();
      await frame();
      const tree = measureRows(36);
      tree.scrollTop = 1080;
      const frames: FrameRequestCallback[] = [];
      vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
      await click(part(host, '[data-order="size"]'));
      frames.shift()!(0);
      const listing = Promise.resolve({ platform: "win32", entries: [...INSIDE[""]!, entry("z.txt", false, 1)], more: false, pin, bin: 2 });
      vi.spyOn(folders, "listFolder").mockReturnValueOnce(listing);
      await act(async () => {
        News.open[0]!.onmessage?.({ data: JSON.stringify({ folders: [""], rows: [] }) });
        await listing;
        frames.shift()!(0);
      });
      expect(paths()[0]).toBe("z.txt");
      expect(tree.scrollTop).toBe(1080);
    });

    it("answers a sort before it moves a row", async () => {
      await show();
      const size = part<HTMLElement>(host, '[data-order="size"]');
      const seen = () => [size.getAttribute("aria-pressed"), paths()[0]];
      expect(await answered(() => size.click(), seen)).toEqual(["true", "f000.txt"]);
      expect(seen()).toEqual(["true", "f199.txt"]);
    });

    it("clears a search with the first rows, then draws the rest, all at once where the list is scrolled", async () => {
      await show();
      for (const [top, drawn] of [[0, 60], [900, 200]]) {
        await act(async () => search("f"));
        await frame();
        part<HTMLElement>(host, ".folders-tree").scrollTop = top;
        expect(await answered(() => search(""), () => paths().length)).toBe(drawn);
        expect(paths()).toHaveLength(200);
      }
    });
  });

  it("skips what is inside a row's buttons out of view, never the buttons or their names", async () => {
    const css = readFileSync("src/components/FoldersPane.css", "utf8");
    expect(css).toMatch(/^\.folders-entry \{[^}]*contain: strict;/m);
    expect(css.match(/^.*content-visibility.*$/gm)).toEqual([".folders-name, .folders-action { content-visibility: auto; }"]);
    await show();
    const buttons = [...host.querySelectorAll(".folders-name, .folders-action")];
    expect(buttons.length).toBeGreaterThan(TOP.length);
    expect(buttons.filter((button) => !button.getAttribute("aria-label"))).toEqual([]);
    expect(row("Brief.pdf").querySelector(".folders-name")?.getAttribute("aria-label")).toBe("Brief.pdf");
  });

  it("makes one date tool and one name order for all rows", async () => {
    const Real = Intl.DateTimeFormat;
    const made = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (...args) { return new Real(...args); });
    for (let day = 1; day < 29; day++) folders.dateText(Date.UTC(2019, 1, day), "fr");
    expect(made).toHaveBeenCalledTimes(1);
    made.mockRestore();
    const compared = vi.spyOn(String.prototype, "localeCompare");
    folders.sorted(TOP, { key: "name", dir: 1 });
    expect(compared).not.toHaveBeenCalled();
    compared.mockRestore();
  });

  it("empties the search on Escape and leaves the next one to the pane", async () => {
    await show();
    const input = part<HTMLInputElement>(host, 'input[type="search"], input');
    const taken = vi.fn();
    const listen = (event: KeyboardEvent) => taken(event.key, event.defaultPrevented);
    window.addEventListener("keydown", listen);
    onTestFinished(() => window.removeEventListener("keydown", listen));
    await type(input, "brief");
    await key(input, "Escape", true);
    expect(input.value).toBe("brief");
    await key(input, "Escape");
    expect(input.value).toBe("");
    await key(input, "Escape");
    expect(taken.mock.calls).toEqual([["Escape", false], ["Escape", true], ["Escape", false]]);
  });

  it("searches on each letter and drops an answer that comes late", async () => {
    await show();
    const answers: ((response: Response) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((done) => answers.push(done))));
    const box = part<HTMLInputElement>(host, ".folders-search input");
    await type(box, "a");
    await type(box, "ab");
    expect(answers).toHaveLength(2);
    const found = (name: string) => Response.json({ results: [{ ...entry(name, false), path: name }], more: false });
    await act(async () => answers[1](found("ab.txt")));
    await flush();
    await act(async () => answers[0](found("a.txt")));
    await flush();
    expect(paths()).toEqual(["ab.txt"]);
  });

  it("keeps drag and the original options button on desktop", async () => {
    await show();
    expect(host.querySelector(".folders-add")).toBeNull();
    expect(part(row("Brief.pdf"), ".folders-name").getAttribute("draggable")).toBe("true");
    expect(row("Brief.pdf").querySelectorAll(".folders-more")).toHaveLength(1);
  });

  it("lists folders first in number order, sorts by column, and shows the pin, the row menu and the Recycle Bin count", async () => {
    await show();
    expect(paths().slice(0, 3)).toEqual(["1_원본 자료", "2_제출서류", "10_기타"]);
    expect(paths()).toHaveLength(6);
    await click(button("Name"));
    expect(paths().slice(0, 3)).toEqual(["10_기타", "2_제출서류", "1_원본 자료"]);
    expect(part(host, ".folders-incoming").textContent).toContain("Incoming Documents");
    expect(part(host, ".folders-status").textContent).toContain("6 items");
    expect(part(slot, ".folders-bin").textContent).toBe("Recycle Bin2");
    await click(part(row("2_제출서류"), ".folders-more"));
    expect([...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(["Move to…", "RenameF2"]);
    await click(part(row("Brief.pdf"), ".folders-more"));
    expect([...document.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual(["Move to…", "RenameF2", "DeleteDel"]);
    await act(async () => root.render(null));
    pin = null;
    await show();
    expect(host.querySelector(".folders-pins")).toBeNull();
  });

  it.each([
    ["the server says no", async () => Response.json({ error: "missing" }, { status: 404 }), "That didn't work. Nothing was changed."],
    ["another app holds it", async () => Response.json({ error: "busy" }, { status: 409 }), "A file is open in another app. Close it and try again."],
    ["the line is down", async () => { throw new TypeError("Failed to fetch"); }, "That didn't work. Nothing was changed."],
  ])("does not call the Recycle Bin empty when %s, and reads it on the next opening", async (_, bin, words) => {
    await show();
    const answer = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(bin);
    await click(part(slot, ".folders-bin"));
    await flush();
    expect(part(document, ".folders-bin-list").textContent).toBe(words);
    await click(button("Close"));
    vi.mocked(fetch).mockImplementation(async (url, init) => String(url).endsWith("/bin") ? Response.json({ items: [] }) : answer(url, init));
    await click(part(slot, ".folders-bin"));
    await flush();
    expect(part(document, ".folders-bin-list").textContent).toBe("Your Recycle Bin is empty.");
  });

  it("copies an OS drop on a folder row after the confirm sheet, never into the chat, and stops a name already there", async () => {
    const chat = await show();
    const file = new File(["%PDF-1.7 brief"], "brief.pdf", { lastModified: DAY });
    const enter = new Event("dragenter", { bubbles: true, cancelable: true });
    Object.defineProperty(enter, "dataTransfer", { value: { types: ["Files"], files: [] } });
    await act(async () => { row("1_원본 자료").dispatchEvent(enter); });
    expect(part(host, ".chat").textContent).toBe("idle");
    expect(part(host, ".show-pane").hasAttribute("data-file-drag")).toBe(true);
    const drop = await dropFile(row("1_원본 자료"), file);
    expect(drop.defaultPrevented).toBe(true);
    expect(part(host, ".show-pane").hasAttribute("data-file-drag")).toBe(false);
    expect(document.body.textContent).toContain("Copy to 1_원본 자료?");
    expect(part(document.body, ".folders-message").textContent).toBe("The original stays where it is.");
    await click(button("Copy here"));
    await flush();
    const head = Number(/&head=(\d+)$/.exec(posts[0].route)?.[1]);
    expect(posts[0].route).toBe(`copy?path=1_원본 자료&head=${head}`);
    expect(posts[0].body instanceof Blob && posts[0].body.size).toBe(head + file.size);
    expect(part(host, ".folders-status").textContent).toBe("Copied도담 › 1_원본 자료");
    await click(part(host, '[aria-label="Back"]'));
    await flush();
    await click(part(row("2_제출서류"), ".folders-expander"));
    await flush();
    await dropFile(row("2_제출서류"), file);
    expect(document.body.textContent).toContain("Already in this folder");
    expect(button("Copy here").disabled).toBe(true);
    await click(button("Close"));
    expect(posts).toHaveLength(1);
    expect(chat).not.toHaveBeenCalled();
  });

  it("accepts a question mark when renaming in a folder on a Mac from another computer", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ entries: TOP, more: false, pin, bin: 0, platform: "darwin" }));
    await show();
    await key(part(row("Brief.pdf"), ".folders-name"), "F2");
    const input = part<HTMLInputElement>(document, ".folders-newbox input");
    await type(input, "What next?");
    await key(input, "Enter");
    await vi.waitFor(() => expect(posts).toEqual([{ route: "rename", body: { path: "Brief.pdf", name: "What next?.pdf" } }]));
  });

  it.each(["rename", "move"] as const)("can %s again once a name taken on the server is free", async (kind) => {
    const edit = { kind, path: "old.txt", dir: false, to: "folder" };
    const path = kind === "rename" ? "new.txt" : "folder/old.txt";
    const submit = vi.spyOn(folders, kind === "rename" ? "renameEntry" : "moveEntry")
      .mockRejectedValueOnce(new Error("exists")).mockResolvedValueOnce({ from: edit.path, path });
    onTestFinished(() => { submit.mockRestore(); });
    const onDone = vi.fn();
    const draw = () => act(async () => root.render(createElement(EditDialog, {
      edit, botId: "b1", botName: "Bee", names: () => [], onDone, onCancel: vi.fn(),
    })));
    await draw();
    if (kind === "rename") await type(part(document, ".folders-newbox input"), "new");
    const confirm = () => [...document.querySelectorAll("button")].at(-1)!;
    await click(confirm());
    expect(part(document, "[role=alert]").textContent).toBe(i18n.t("folders.inUse"));
    await draw();
    expect(confirm().disabled).toBe(false);
    await click(confirm());
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
    expect(onDone.mock.calls[0]?.[0]).toBe(path);
  });

  it("renames with F2, leaves Enter to the IME while it composes, and sends only files to the Recycle Bin with Del", async () => {
    await show();
    await key(part(row("사건 총람.xlsx"), ".folders-name"), "F2");
    await frame();
    const input = part<HTMLInputElement>(document, ".folders-newbox input");
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe("사건 총람");
    expect(part(document, ".folders-ext").textContent).toBe(".xlsx");
    await type(input, "사건:총람");
    expect(document.body.textContent).toContain("Enter a valid Windows name.");
    await type(input, "요약");
    expect(document.body.textContent).toContain("That name is already in use here. Choose another name or folder.");
    await type(input, "사건 요약");
    await key(input, "Enter", true);
    expect(posts).toEqual([]);
    await key(input, "Enter");
    await flush();
    expect(posts).toEqual([{ route: "rename", body: { path: "사건 총람.xlsx", name: "사건 요약.xlsx" } }]);
    expect(part(host, ".folders-status").textContent).toContain("Renamed");

    await key(part(row("Brief.pdf"), ".folders-name"), "F2");
    await type(part<HTMLInputElement>(document, ".folders-newbox input"), "brief");
    expect(document.querySelector(".folders-warning")).toBeNull();
    expect(button("Rename").disabled).toBe(false);
    await click(button("Cancel"));

    await key(part(row("2_제출서류"), ".folders-name"), "Delete");
    expect(document.body.textContent).not.toContain("Move to Recycle Bin?");
    await key(part(row("요약.xlsx"), ".folders-name"), "Delete");
    expect(document.body.textContent).toContain("Move to Recycle Bin?");
    await click(button("Delete"));
    await flush();
    expect(posts.at(-1)).toEqual({ route: "delete", body: { path: "요약.xlsx" } });
    expect(part(host, ".folders-status").textContent).toContain("Moved to Recycle Bin");
  });

  describe("a change by the bot or another program", () => {
    const lists = () => vi.mocked(fetch).mock.calls.map(([url]) => decodeURIComponent(String(url))).filter((url) => url.includes("/list?")).map((url) => url.split("path=")[1]);
    const names = [...TOP];
    afterEach(() => { INSIDE[""] = TOP; });

    it("keeps the rename draft and marked row when returning to a changed folder", async () => {
      await show();
      const name = part<HTMLElement>(row("Brief.pdf"), ".folders-name");
      await click(name);
      await key(name, "F2");
      await type(part<HTMLInputElement>(document, ".folders-newbox input"), "Part");
      INSIDE[""] = [...names.filter((item) => item.name !== "요약.xlsx"), entry("added.txt", false)];
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await flush();
      expect(paths()).toContain("added.txt");
      expect(paths()).not.toContain("요약.xlsx");
      expect(row("Brief.pdf").dataset.chosen).toBe("true");
      expect(part<HTMLInputElement>(document, ".folders-newbox input").value).toBe("Part");
    });

    it("shows a file that came, got another name or went, with the picked file still picked and every row usable", async () => {
      await show();
      await click(part(row("Brief.pdf"), ".folders-name"));
      INSIDE[""] = [...names, entry("new.txt", false)];
      await News.tell({ folders: [""], rows: [] });
      expect(paths()).toContain("new.txt");
      expect(row("Brief.pdf").dataset.chosen).toBe("true");
      INSIDE[""] = [...names, entry("newer.txt", false)];
      await News.tell({ folders: [""], rows: [] });
      expect(paths()).toContain("newer.txt");
      expect(paths()).not.toContain("new.txt");
      INSIDE[""] = names;
      await News.tell({ folders: ["", "elsewhere"], rows: [] });
      expect(paths()).not.toContain("newer.txt");
      expect(lists()).toEqual(["", "", "", ""]);
    });

    it("shows it among the hits of a search too, with one question out at a time and the hits kept when one fails", async () => {
      const answer = vi.mocked(fetch).getMockImplementation()!;
      let hits = ["old.txt", "gone.txt"], down = false, gate = Promise.resolve(), asks = 0;
      vi.mocked(fetch).mockImplementation(async (...ask) => {
        if (!String(ask[0]).includes("/search?")) return answer(...ask);
        asks++;
        const results = hits.map((name) => ({ ...entry(name, false), path: `deep/${name}` }));
        await gate;
        return down ? Response.json({ error: "down" }, { status: 503 }) : Response.json({ results, more: false });
      });
      await show();
      await type(part<HTMLInputElement>(host, ".folders-search input"), "txt");
      await flush();
      expect(paths()).toEqual(["deep/gone.txt", "deep/old.txt"]);
      hits = ["old.txt", "new.txt"];
      await News.tell({ folders: ["deep"], rows: [] });
      await flush();
      expect(paths()).toEqual(["deep/new.txt", "deep/old.txt"]);
      await News.tell({ folders: [], rows: [{ folder: "deep", entry: entry("old.txt", false, 9) }] });
      expect(asks).toBe(2);

      let release = () => {};
      gate = new Promise<void>((done) => { release = done; });
      await News.tell({ folders: ["deep"], rows: [] });
      hits = ["late.txt"];
      for (let n = 0; n < 5; n++) await News.tell({ folders: ["deep"], rows: [] });
      expect(asks).toBe(3);
      await click(part(row("deep/new.txt"), ".folders-more"));
      expect(document.querySelector(".folders-menu")).not.toBeNull();
      release();
      await flush();
      expect(paths()).toEqual(["deep/late.txt"]);
      expect(asks).toBe(4);

      down = true;
      await News.tell({ folders: ["deep"], rows: [] });
      await flush();
      expect(paths()).toEqual(["deep/late.txt"]);
      expect(asks).toBe(5);
    });

    it("draws a file that only grew without reading its folder again", async () => {
      await show();
      await News.tell({ folders: [], rows: [{ folder: "", entry: entry("Brief.pdf", false, 5_000_000) }] });
      expect(row("Brief.pdf").querySelector(".folders-size")!.textContent).toBe("4.8 MB");
      expect(lists()).toEqual([""]);
    });

    it("reads a folder once more for all that changed while it was being read", async () => {
      await show();
      const answer = vi.mocked(fetch).getMockImplementation()!;
      let release = () => {};
      const gate = new Promise<void>((done) => { release = done; });
      vi.mocked(fetch).mockImplementation(async (...ask) => { const got = await answer(...ask); await gate; return got; });
      await News.tell({ folders: [""], rows: [] });
      INSIDE[""] = [...names, entry("late.txt", false)];
      for (let n = 0; n < 5; n++) await News.tell({ folders: [""], rows: [] });
      expect(lists()).toHaveLength(2);
      // The menu opens on a row that is confirmed, also while its folder is read again.
      await click(part(row("Brief.pdf"), ".folders-more"));
      expect(document.querySelector(".folders-menu")).not.toBeNull();
      release();
      await flush();
      expect(paths()).toContain("late.txt");
      expect(lists()).toHaveLength(3);
    });

    it("stays on the same line at 110 percent zoom when a file arrives below it", async () => {
      INSIDE[""] = Array.from({ length: 2400 }, (_, n) => entry("f" + n, false));
      await show();
      await frame();
      await frame();
      const tree = measureRows(35.987);
      tree.scrollTop = 36_000;
      const drawn = vi.spyOn(folders, "dateText");
      INSIDE[""] = [...INSIDE[""]!, entry("z.txt", false)];
      await News.tell({ folders: [""], rows: [] });
      expect(paths().at(-1)).toBe("z.txt");
      expect(drawn).toHaveBeenCalledTimes(1);
      expect(tree.scrollTop).toBe(36_000);
    });

    it("keeps the first row in view where it was, also when that row goes", async () => {
      INSIDE[""] = Array.from({ length: 200 }, (_, n) => entry(`f${String(n).padStart(3, "0")}.txt`, false));
      const many = INSIDE[""];
      await show();
      const tree = measureRows(36);
      tree.scrollTop = 3610;
      INSIDE[""] = [entry("0.txt", false), ...many];
      await News.tell({ folders: [""], rows: [] });
      expect(tree.scrollTop).toBe(3646);
      INSIDE[""] = [entry("0.txt", false), ...many.filter(({ name }) => name !== "f100.txt")];
      await News.tell({ folders: [""], rows: [] });
      expect(tree.scrollTop).toBe(3610);
      tree.scrollTop = 0;
      INSIDE[""] = [entry("00.txt", false), ...many];
      await News.tell({ folders: [""], rows: [] });
      expect(tree.scrollTop).toBe(0);
    });

    it("watches only while it is in front, and reads what it missed", async () => {
      await show();
      expect(News.open.map(({ url }) => url)).toEqual(["/api/bots/b1/folders/live"]);
      INSIDE[""] = [...names, entry("missed.txt", false)];
      await News.start();
      expect(paths()).toContain("missed.txt");
      await act(async () => root.render(createElement(FoldersPane, { botId: "b1", botName: "도담", active: false, binSlot: slot })));
      expect(News.open).toEqual([]);
    });
  });
});
