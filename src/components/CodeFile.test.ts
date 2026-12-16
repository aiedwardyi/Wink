// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MapWorker } from "../../shared/map-pane";
import { editFile } from "@/lib/file-drafts";
import { closeShow, closeTab, paneTabs, showItem, tabKey, useShowItem, type ShowItem } from "@/lib/show-pane";
import "./CodeFile";
import { ShowPane } from "./ShowPane";

interface Crew { runs: { run: { sessionId: string }; state: string }[]; livePanes: null; waitForLive: true; editors: number }
const crew = vi.hoisted((): Crew => ({ runs: [], livePanes: null, waitForLive: true, editors: 0 }));
vi.mock("./WorkerRows", async original => ({ ...await original<typeof import("./WorkerRows")>(), useSharedWorkers: () => crew }));
vi.mock("./CodeEditor", async () => {
  const react = await import("react");
  const drafts = await import("@/lib/file-drafts");
  crew.editors++;
  function Editor({ src, onReady }: { src: string; onReady: () => void }) {
    const [text, setText] = react.useState(() => drafts.fileText(src));
    react.useEffect(() => drafts.watchFileText(src, () => setText(drafts.fileText(src))), [src]);
    react.useEffect(onReady, []);
    return react.createElement("textarea", { value: text, onChange: ({ target }: React.ChangeEvent<HTMLTextAreaElement>) => {
      setText(target.value);
      drafts.editFile(src, target.value);
    } });
  }
  return { default: Editor };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
let frames: FrameRequestCallback[] = [];
let width = 0;
let resized: (() => void)[] = [];
let count = 0;
class Live { onmessage?: (event: MessageEvent<string>) => void; onerror?: () => void; readyState = 1; close() {} }
let stream = new Live();
interface Disk { body: string | Uint8Array<ArrayBuffer>; rev?: string }
const disk = new Map<string, Disk>();
let sent: { text: string; baseRevision: string }[] = [];
const source = { threadId: "t1", messages: [], hasMore: false };
const helper = (files: string[] = [], id = "a", root = "D:/my work"): MapWorker => ({ id, nick: id === "a" ? "ALPHA" : "BETA", git: true, editedAt: 1, root, path: files[0] ?? null, files: files.map(path => ({ path, added: 1, removed: 0 })) });

function Pane({ busy = false }: { busy?: boolean }) {
  const item = useShowItem() ?? undefined;
  return createElement(ShowPane, { item, source, botId: "bot", botName: "Pixel", busy, tools: !item, hidden: false });
}
const settle = async () => {
  await act(async () => { await vi.dynamicImportSettled(); });
  await act(async () => {});
};
const frame = async () => { await act(async () => { for (const run of frames.splice(0)) run(0); }); };
const paint = async () => { await frame(); await frame(); await settle(); };
const emit = async (workers: MapWorker[] = [helper()]) => { await act(async () => { stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ workers }) })); }); await settle(); };
const render = async (busy = false) => { await act(async () => root.render(createElement(Pane, { busy }))); await settle(); };
const fileAt = (path: string): ShowItem => ({ threadId: "t1", path, kind: "text", src: `/api/bots/bot/map/raw?${new URLSearchParams({ worker: "a", path })}` });
// Each test has its own file: drafts outlive a closed tab.
const fresh = (body: Disk["body"] = "one\n", rev: string | undefined = "r1") => {
  const path = `src/f${++count}.ts`;
  disk.set(path, { body, rev });
  return path;
};
const open = async (path: string, workers?: MapWorker[]) => {
  await act(async () => showItem(fileAt(path)));
  await render();
  await emit(workers);
  await paint();
};
const editor = () => host.querySelector<HTMLTextAreaElement>("[data-kind]:not([data-kept]) textarea");
const type = (text: string) => act(async () => {
  const box = editor()!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
  box.dispatchEvent(new Event("input", { bubbles: true }));
});
const press = async (init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { code: "KeyS", key: "s", bubbles: true, cancelable: true, ...init });
  await act(async () => { editor()!.dispatchEvent(event); });
  await settle();
  return event.defaultPrevented;
};
const button = (text: string, at: ParentNode = document.body) => [...at.querySelectorAll<HTMLElement>("button")].find(el => (el.getAttribute("aria-label") ?? el.textContent) === text);
const click = async (el: HTMLElement | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { el?.click(); }); await settle(); };
const dot = () => host.querySelector<HTMLElement>("[data-tab-close][data-unsaved]");
const bar = () => host.querySelector("[data-code-changed]")?.textContent;
const note = () => host.querySelector(".code-clash")?.textContent;

beforeEach(() => {
  localStorage.clear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  [sent, frames, resized, width] = [[], [], [], 0];
  crew.runs = [];
  Object.assign(window, { ogb: { platform: "win32", hasVsCode: async () => false } });
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
  vi.stubGlobal("EventSource", vi.fn(function () { return stream = new Live(); }));
  vi.stubGlobal("ResizeObserver", class { constructor(hear: () => void) { resized.push(hear); } observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/repo?")) return Response.json({ name: "wink", paths: [...disk.keys()] });
    const file = disk.get(new URLSearchParams(url.split("?")[1]).get("path") ?? "");
    if (!file) return new Response(null, { status: 404 });
    if (init?.method === "PUT") {
      const save = JSON.parse(String(init.body));
      sent.push(save);
      if (save.baseRevision !== file.rev) return Response.json({ error: "conflict", text: file.body, revision: file.rev }, { status: 409 });
      Object.assign(file, { body: save.text, rev: `${file.rev}+` });
      return Response.json({ ok: true, revision: file.rev });
    }
    if (file.rev && new Headers(init?.headers).get("if-none-match") === `"${file.rev}"`) return new Response(null, { status: 304 });
    return new Response(file.body, { headers: { ...file.rev && { etag: `"${file.rev}"`, "x-file-path": encodeURIComponent("D:\\my work\\f.ts") } } });
  }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  closeShow();
  for (const tab of paneTabs("t1")) closeTab("t1", tabKey(tab), null);
  delete window.ogb;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("shows a helper's text file before its editor loads, then edits it in the same tab", async () => {
  const path = fresh();
  await act(async () => showItem(fileAt(path)));
  await render();
  await emit();
  expect(host.querySelector(".code-edit > pre")?.textContent).toBe("one\n");
  expect([crew.editors, editor()]).toEqual([0, null]);
  await frame();
  expect([crew.editors, editor()]).toEqual([0, null]);
  await frame();
  await settle();
  expect([crew.editors, editor()?.value]).toEqual([1, "one\n"]);
  expect(host.querySelector(".code-edit > pre")).toBeNull();
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(1);
});

it("Ctrl+S saves over the version it opened, Cmd+S too, and the dot goes with the save", async () => {
  const path = fresh();
  await open(path);
  expect(dot()).toBeNull();
  await type("two\n");
  expect(dot()).toBeTruthy();
  expect(await press({ ctrlKey: true, shiftKey: true })).toBe(false);
  expect(sent).toEqual([]);
  expect(await press({ ctrlKey: true })).toBe(true);
  expect(sent).toEqual([{ text: "two\n", baseRevision: "r1" }]);
  expect([dot(), disk.get(path)?.body]).toEqual([null, "two\n"]);
  await type("three\n");
  expect(await press({ metaKey: true })).toBe(true);
  expect(sent.at(-1)).toEqual({ text: "three\n", baseRevision: "r1+" });
});

it.each([["a Colemak S", "KeyD", "s", true], ["a Hangul layout's S", "KeyS", "ㄴ", true], ["a Dvorak O", "KeyS", "o", false]])("Ctrl with %s", async (_, code, key, saves) => {
  await open(fresh());
  await type("two\n");
  expect(await press({ ctrlKey: true, code, key })).toBe(saves);
  expect(sent).toHaveLength(saves ? 1 : 0);
});

it("follows the disk while untouched, and over typed text only says it changed", async () => {
  const path = fresh();
  await open(path);
  disk.set(path, { body: "bot\n", rev: "r2" });
  await emit();
  expect([editor()?.value, bar()]).toEqual(["bot\n", undefined]);
  await type("mine\n");
  disk.set(path, { body: "bot again\n", rev: "r3" });
  await emit();
  expect([editor()?.value, bar()]).toEqual(["mine\n", "Changed on disk" + "Use new version" + "Keep my edits"]);
  await click(button("Keep my edits"));
  expect([editor()?.value, bar()]).toEqual(["mine\n", undefined]);
  await press({ ctrlKey: true });
  expect(sent).toEqual([{ text: "mine\n", baseRevision: "r3" }]);
});

it("a save the disk moved under writes nothing and keeps the text until Use new version", async () => {
  const path = fresh();
  await open(path);
  await type("mine\n");
  disk.set(path, { body: "bot\n", rev: "r2" });
  await press({ ctrlKey: true });
  expect(disk.get(path)).toEqual({ body: "bot\n", rev: "r2" });
  expect([editor()?.value, bar()]).toEqual(["mine\n", "Changed on disk" + "Use new version" + "Keep my edits"]);
  await click(button("Use new version"));
  expect([editor()?.value, bar(), dot()]).toEqual(["bot\n", undefined, null]);
});

it("a newer file it cannot edit replaces the old choice, keeps the text, and Use new version shows it view-only", async () => {
  const path = fresh();
  await open(path);
  await type("mine\n");
  disk.set(path, { body: "intermediate\n", rev: "r2" });
  await emit();
  disk.set(path, { body: "x".repeat(1_000_001), rev: undefined });
  await emit();
  expect([editor()?.value, bar(), Boolean(dot())]).toEqual(["mine\n", "Changed on disk" + "Use new version" + "Keep my edits", true]);
  await press({ ctrlKey: true });
  expect(sent).toEqual([]);
  await click(button("Use new version"));
  expect([editor(), dot(), Boolean(host.querySelector(".show-stage")), host.textContent?.includes("intermediate")]).toEqual([null, null, true, false]);
});

it("keeps edits when the bot changes a project file without a helper", async () => {
  const path = fresh();
  await act(async () => showItem({ ...fileAt(path), src: `/api/bots/bot/map/raw?${new URLSearchParams({ threadId: "t1", path })}` }));
  await render();
  await emit([]);
  await paint();
  await type("mine");
  disk.set(path, { body: "theirs", rev: "r2" });
  await emit([]);
  expect(editor()?.value).toBe("mine");
  expect(button("Use Pixel's")).toBeTruthy();
  await click(button("Keep my edits"));
  await press({ ctrlKey: true });
  expect(sent).toEqual([{ text: "mine", baseRevision: "r2" }]);
});

it("names the one helper that changed the file on the take-theirs button", async () => {
  const path = fresh();
  await open(path, [helper([path])]);
  await type("mine\n");
  disk.set(path, { body: "bot\n", rev: "r2" });
  await emit([helper([path])]);
  expect(bar()).toBe("Changed on disk" + "Use ALPHA's" + "Keep my edits");
  await emit([helper([path]), helper([path], "b")]);
  expect(bar()).toBe("Changed on disk" + "Use new version" + "Keep my edits");
  await click(button("Use new version"));
  expect([editor()?.value, bar()]).toEqual(["bot\n", undefined]);
});

it("names no helper whose own checkout has a file by the same name", async () => {
  const path = fresh();
  await open(path, [helper()]);
  await type("mine\n");
  crew.runs = [{ run: { sessionId: "b" }, state: "working" }];
  disk.set(path, { body: "bot\n", rev: "r2" });
  await emit([helper(), helper([path], "b", "D:/other")]);
  expect([bar(), note()]).toEqual(["Changed on disk" + "Use new version" + "Keep my edits", undefined]);
});

it("names a running helper that changed the file, and not one that is done", async () => {
  const path = fresh();
  await open(path, [helper([path])]);
  expect(note()).toBeUndefined();
  crew.runs = [{ run: { sessionId: "a" }, state: "working" }];
  await emit([helper([path]), helper([], "b")]);
  expect(note()).toBe("also ALPHA");
  expect(host.querySelector(".code-clash")?.getAttribute("title")).toBe("ALPHA changed this file too");
  crew.runs = [{ run: { sessionId: "a" }, state: "done" }];
  await emit([helper([path])]);
  expect(note()).toBeUndefined();
});

it("a save from here names no running helper", async () => {
  const path = fresh();
  crew.runs = [{ run: { sessionId: "a" }, state: "working" }];
  await open(path, [helper()]);
  await type("two\n");
  await press({ ctrlKey: true });
  await emit([helper([path])]);
  expect(note()).toBeUndefined();
  disk.set(path, { body: "bot\n", rev: "r9" });
  await emit([helper([path])]);
  expect(note()).toBe("also ALPHA");
});

it("the bot's own checkout counts as running while the bot is busy", async () => {
  const path = fresh();
  const self = { ...helper([path]), id: "self-1", nick: "Wink" };
  await open(path, [helper(), self]);
  expect(note()).toBeUndefined();
  await render(true);
  expect(note()).toBe("also Wink");
});

it("opens on the file alone at any width; Files lists files beside it, or over it when narrow, keeping text, selection and place", async () => {
  const path = fresh();
  const other = fresh("other\n");
  await open(path);
  const resize = async (to: number) => { width = to; await act(async () => { for (const hear of resized) hear(); }); await settle(); };
  const shown = () => [Boolean(host.querySelector(".code-edit:not([inert])")), Boolean(host.querySelector(".code-rail"))];
  expect(shown()).toEqual([true, false]);
  await click(button("Files", host));
  expect(shown()).toEqual([true, true]);
  await click(button("Files", host));
  const box = editor()!;
  await type("draft text\n");
  box.setSelectionRange(2, 7);
  await resize(500);
  expect(shown()).toEqual([true, false]);
  await click(button("Files", host));
  expect(shown()).toEqual([false, true]);
  await click(host.querySelector<HTMLElement>(`.code-tree-row[title="${path}"]`));
  expect(shown()).toEqual([true, false]);
  await resize(1200);
  expect(shown()).toEqual([true, false]);
  await click(button("Files", host));
  expect(shown()).toEqual([true, true]);
  expect(editor()).toBe(box);
  expect([box.value, box.selectionStart, box.selectionEnd, Boolean(dot())]).toEqual(["draft text\n", 2, 7, true]);
  await click(host.querySelector<HTMLElement>(`.code-tree-row[title="${other}"]`));
  await paint();
  expect(editor()?.value).toBe("other\n");
  expect(host.querySelectorAll('[role="tab"]')).toHaveLength(2);
});

it("a file the server will not save, or a phone's, stays the read view", async () => {
  await open(fresh("too big", ""));
  expect(host.querySelector(".show-stage pre")?.textContent).toBe("too big");
  expect(editor()).toBeNull();
  await open("src/gone.ts");
  expect(host.querySelector(".show-frame:not([data-kept]) .verify-watch-banner")).toBeTruthy();
  delete window.ogb;
  await open(fresh());
  expect(host.querySelector(".show-frame:not([data-kept]) .show-stage pre")?.textContent).toBe("one\n");
  expect(editor()).toBeNull();
});

it("reads a file it can edit at each change the stream tells of, and one it cannot only as it opens", async () => {
  const reads = (path: string) => vi.mocked(fetch).mock.calls.filter(([url, init]) => init?.method !== "PUT" && new URLSearchParams(String(url).split("?")[1]).get("path") === path).length;
  for (const [path, more] of [[fresh(), 2], [fresh("too big", ""), 0]] as const) {
    await open(path);
    const opened = reads(path);
    await emit();
    await emit();
    expect(reads(path) - opened).toBe(more);
  }
});

it.each([["before", false], ["after", true]])("goes back to editing a file it caught half written %s its editor loaded", async (_when, loaded) => {
  const path = fresh();
  await act(async () => showItem(fileAt(path)));
  await render();
  await emit();
  if (loaded) await paint();
  disk.set(path, { body: "t", rev: "" });
  await emit();
  expect(host.querySelector(".show-stage pre")?.textContent).toBe("t");
  disk.set(path, { body: "two\n", rev: "r2" });
  await emit();
  await paint();
  expect(editor()?.value).toBe("two\n");
});

it("a commit's copy of a file stays the read view", async () => {
  const path = fresh();
  await act(async () => showItem({ ...fileAt(path), src: `${fileAt(path).src}&sha=abc1234` }));
  await render();
  await paint();
  expect(host.querySelector(".show-stage pre")?.textContent).toBe("one\n");
  expect(editor()).toBeNull();
});

it("closing an unsaved file's tab asks first, and only Discard drops the text", async () => {
  const path = fresh();
  await open(path);
  await type("mine\n");
  await click(dot());
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Discard Changes");
  await click(button("Cancel"));
  expect([editor()?.value, document.querySelector('[role="dialog"]')]).toEqual(["mine\n", null]);
  await click(dot());
  await click(button("Discard"));
  expect(paneTabs("t1")).toEqual([]);
  await open(path);
  expect([editor()?.value, dot()]).toEqual(["one\n", null]);
  await type("again\n");
  expect([Boolean(dot()), document.querySelector('[role="dialog"]')]).toEqual([true, null]);
});

it("a reopened file finds the text left unsaved in it", async () => {
  const path = fresh();
  await open(path);
  await type("mine\n");
  await act(async () => root.unmount());
  root = createRoot(host);
  await render();
  await emit();
  await paint();
  expect([editor()?.value, Boolean(dot())]).toEqual(["mine\n", true]);
});

it("keeps showing an unsaved file whose helper left, and says a save did not land", async () => {
  const path = fresh();
  await open(path);
  await type("mine\n");
  disk.delete(path);
  await emit([helper([], "b")]);
  expect([editor()?.value, host.querySelector(".code-rail"), button("Files", host)]).toEqual(["mine\n", null, undefined]);
  await press({ ctrlKey: true });
  expect(host.querySelector("[data-show-action-error]")?.textContent).toBe("Could not save this file");
  expect([editor()?.value, Boolean(dot())]).toEqual(["mine\n", true]);
});

it("offers VS Code only where it is installed, and hands it the file on this PC", async () => {
  await open(fresh());
  expect(button("Open in VS Code")).toBeUndefined();
  const openInVsCode = vi.fn(async () => { throw new Error("spawn EACCES"); });
  Object.assign(window, { ogb: { platform: "win32", hasVsCode: async () => true, openInVsCode } });
  await open(fresh());
  await click(button("Open in VS Code"));
  expect(openInVsCode.mock.calls).toEqual([["D:\\my work\\f.ts"]]);
  expect(host.querySelector("[data-show-action-error]")?.textContent).toBe("Could not open VS Code");
});

it("ignores a late failure after a second open succeeded", async () => {
  let fail!: (error: Error) => void;
  const first = new Promise<void>((_, reject) => { fail = reject; });
  const openInVsCode = vi.fn(async () => {}).mockReturnValueOnce(first);
  Object.assign(window, { ogb: { platform: "win32", hasVsCode: async () => true, openInVsCode } });
  await open(fresh());
  await click(button("Open in VS Code"));
  await click(button("Open in VS Code"));
  await act(async () => fail(new Error("late")));
  expect(host.querySelector("[data-show-action-error]")).toBeNull();
});

it("opens on the file alone in a pane first laid out narrow", async () => {
  width = 500;
  await open(fresh());
  expect([Boolean(host.querySelector(".code-edit:not([inert])")), host.querySelector(".code-rail"), button("Files", host)?.getAttribute("aria-pressed")]).toEqual([true, null, "false"]);
});

it("draws an unsaved dot on a tab behind the open one", async () => {
  const path = fresh();
  await open(path);
  await open(fresh());
  expect(dot()).toBeNull();
  await act(async () => editFile(fileAt(path).src!, "mine\n"));
  expect(dot()?.closest("[data-pane-tab]")?.querySelector('[role="tab"]')?.getAttribute("title")).toBe(`${path} - Unsaved changes`);
});
