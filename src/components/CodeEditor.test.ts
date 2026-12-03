// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as monaco from "monaco-editor-core/esm/vs/editor/editor.api.js";
import { fileText, loadTheirs, readDisk, saveDraft } from "@/lib/file-drafts";
import { DraftStoreHost } from "@/lib/file-drafts.test-host";
import CodeEditor from "./CodeEditor";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
let src = "";
let disk = "";
let count = 0;
// the module opens its store once, so one host serves every test
const store = new DraftStoreHost();

const lands = async (text: string) => { disk = text; await act(() => readDisk(src)); };
const show = async () => {
  const ready = vi.fn();
  await act(async () => root.render(createElement(CodeEditor, { src, path: "src/app.ts", onReady: ready })));
  await vi.waitFor(() => expect(ready).toHaveBeenCalled(), { timeout: 10_000 });
  return monaco.editor.getEditors()[0]!;
};
const open = async (text: string) => { await lands(text); return show(); };
// the draft reaches storage a few ticks after the keystroke
const unsaved = async () => { await act(async () => {}); return store.kept.has(src); };

beforeEach(() => {
  src = `/api/bots/bot/map/raw?worker=a&path=src%2Fapp${++count}.ts`;
  store.kept.clear();
  vi.stubGlobal("indexedDB", store.indexedDB);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(disk, { headers: { etag: `"${++count}"` } })));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("makes typed text the file's draft, until an undo takes it back", async () => {
  const editor = await open("one\n");
  editor.trigger("test", "type", { text: "// " });
  expect([fileText(src), await unsaved()]).toEqual(["// one\n", true]);
  await editor.getModel()!.undo();
  expect([fileText(src), await unsaved()]).toEqual(["one\n", false]);
});

it.each([
  ["a few lines", "one\ntwo\nthree\n", "one\nnew\nlines\nthree\n"],
  ["the last half of a character", "a\u{1f600}\n", "a\u{1f601}\n"],
  ["the first half of a character", "\u{1f600}b\n", "\u{1fa00}b\n"],
  ["all of it", "one\n", ""],
])("shows a newer version that differs in %s, and takes it back on undo", async (_what, old, now) => {
  const editor = await open(old);
  await lands(now);
  expect([editor.getValue(), fileText(src), await unsaved()]).toEqual([now, now, false]);
  await editor.getModel()!.undo();
  expect([editor.getValue(), fileText(src), await unsaved()]).toEqual([old, old, true]);
});

it("takes nothing it is shown for typed text, not even as a save is on its way", async () => {
  const editor = await open("one\n");
  editor.trigger("test", "type", { text: "// " });
  let land = () => {};
  vi.mocked(fetch).mockReturnValueOnce(new Promise((done) => { land = () => done(Response.json({ ok: true, revision: "r2" })); }));
  const saving = saveDraft(src);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  loadTheirs(src);
  expect([editor.getValue(), await unsaved()]).toEqual(["one\n", false]);
  land();
  await saving;
  expect([editor.getValue(), await unsaved()]).toEqual(["// one\n", false]);
});

it("keeps the cursor on its line as lines land above it", async () => {
  const editor = await open("one\ntwo\n");
  editor.setPosition({ lineNumber: 2, column: 3 });
  await lands("zero\none\ntwo\n");
  expect(editor.getPosition()).toMatchObject({ lineNumber: 3, column: 3 });
});

it("keeps a shut tab's undo and place, and shows what landed meanwhile", async () => {
  const editor = await open("one\ntwo\n");
  editor.setPosition({ lineNumber: 2, column: 3 });
  await act(async () => root.render(null));
  await lands("one\ntwo more\n");
  const again = await show();
  expect(again).not.toBe(editor);
  expect([again.getValue(), again.getPosition()]).toMatchObject(["one\ntwo more\n", { lineNumber: 2, column: 3 }]);
  await again.getModel()!.undo();
  expect([fileText(src), await unsaved()]).toEqual(["one\ntwo\n", true]);
});

it("comments a line the way its language does", async () => {
  const editor = await open("one\n");
  await editor.getAction("editor.action.commentLine")!.run();
  expect(editor.getValue()).toBe("// one\n");
});

it("keeps Escape from the pane around it", async () => {
  await open("one\n");
  const keys: string[] = [];
  host.addEventListener("keydown", (event) => keys.push(event.key));
  for (const key of ["Escape", "a"]) host.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  expect(keys).toEqual(["a"]);
});
