// @vitest-environment happy-dom
import { createHash } from "node:crypto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const src = "/api/bots/bot/map/raw?worker=a&path=src%2Fapp.ts";
const revision = (text: string) => createHash("sha256").update(text).digest("hex");
// the one file the pane's server holds; null once it is gone
let disk: string | null;
let asked: string[];
let answer: (method: string) => Promise<Response> | Response | null;

// each import of a fresh module copy stands in for the app started again
const app = async () => {
  vi.resetModules();
  return import("./file-drafts");
};
type App = Awaited<ReturnType<typeof app>>;
const open = async (drafts: App) => {
  let state: ReturnType<App["useFileState"]> | undefined;
  const View = () => { state = drafts.useFileState(src); return null; };
  const root = createRoot(document.createElement("div"));
  await act(async () => { root.render(createElement(View)); });
  await act(() => drafts.readDisk(src));
  return { state: () => state!, close: () => act(async () => root.unmount()) };
};
// storage that never answers, as one held by another window: typed text lives only in memory, so nothing opens it
let storage: ReturnType<typeof vi.fn>;
// what the desktop app was last told about unsaved text
let setUnsaved: ReturnType<typeof vi.fn>;
const desktop = () => {
  setUnsaved = vi.fn();
  Object.assign(window, { ogb: { setUnsaved } });
};
// a reload or close of the page: true when the page asked to stay
const leaveAsks = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));

// each test starts the app again, so the page listeners an earlier copy left behind go with it
const spyOnListeners = () => vi.spyOn(window, "addEventListener");
let listening: ReturnType<typeof spyOnListeners>;

beforeEach(() => {
  listening = spyOnListeners();
  storage = vi.fn(() => ({}));
  vi.stubGlobal("indexedDB", { open: storage });
  disk = "const title = 1;\n";
  asked = [];
  answer = () => null;
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    asked.push(method);
    const forced = await answer(method);
    if (forced) return forced;
    if (disk === null) return Response.json({ error: "No such file" }, { status: 404 });
    if (method === "PUT") {
      const { text, baseRevision } = JSON.parse(String(init!.body));
      if (baseRevision !== revision(disk)) return Response.json({ error: "conflict", text: disk, revision: revision(disk) }, { status: 409 });
      disk = text;
      return Response.json({ ok: true, revision: revision(text) });
    }
    if (new Headers(init?.headers).get("if-none-match") === `"${revision(disk)}"`) return new Response(null, { status: 304 });
    return new Response(disk, { headers: { etag: `"${revision(disk)}"`, "x-file-path": encodeURIComponent("C:\\work\\src\\app.ts") } });
  }));
});
afterEach(() => {
  for (const [type, listener] of listening.mock.calls) window.removeEventListener(type, listener);
  listening.mockRestore();
  localStorage.clear();
  delete window.ogb;
  vi.unstubAllGlobals();
});

it("releases clean text after the last tab and editor close", async () => {
  const drafts = await app();
  const first = await open(drafts);
  const second = await open(drafts);
  const unwatch = drafts.watchFileText(src, () => {});
  await first.close();
  unwatch();
  expect(drafts.fileText(src)).toBe(disk);
  await second.close();
  expect(drafts.fileText(src)).toBe("");
  await open(drafts);
  expect(drafts.fileText(src)).toBe(disk);
});

it("drops closed files even when the editor leaves before the read finishes", async () => {
  const drafts = await app();
  disk = "x".repeat(128 * 1024);
  let retained = 0;
  for (let n = 0; n < 128; n++) {
    const path = src + n;
    const unwatch = drafts.watchFileText(path, () => {});
    const reading = drafts.readDisk(path);
    if (n % 2) await reading;
    unwatch();
    await reading;
    retained += drafts.fileText(path).length;
  }
  expect(retained).toBe(0);
});

it("keeps a closed draft through a failed save and releases it after success", async () => {
  const drafts = await app();
  const tab = await open(drafts);
  await act(async () => drafts.editFile(src, "unsaved"));
  await tab.close();
  answer = method => method === "PUT" ? Response.json({}, { status: 403 }) : null;
  await drafts.saveDraft(src);
  expect([drafts.fileText(src), leaveAsks()]).toEqual(["unsaved", true]);
  answer = () => null;
  await drafts.saveDraft(src);
  expect([disk, drafts.fileText(src), leaveAsks()]).toEqual(["unsaved", "", false]);
});

it("saves over the version it opened, and the next save over that one", async () => {
  const drafts = await app();
  const { state } = await open(drafts);
  expect(state()).toEqual({ kind: "text", dirty: false, changed: false, mine: false, path: "C:\\work\\src\\app.ts", error: null });
  expect(drafts.fileText(src)).toBe("const title = 1;\n");
  await act(async () => drafts.editFile(src, "const title = 2;\n"));
  expect(state().dirty).toBe(true);
  await act(() => drafts.saveDraft(src));
  expect(disk).toBe("const title = 2;\n");
  expect(state()).toMatchObject({ dirty: false, mine: true });
  await act(async () => drafts.editFile(src, "const title = 3;\n"));
  await act(() => drafts.saveDraft(src));
  expect(disk).toBe("const title = 3;\n");
  await act(() => drafts.saveDraft(src));
  expect(asked).toEqual(["GET", "PUT", "PUT"]);
});

it("shows newer text at once in a file with nothing typed", async () => {
  const drafts = await app();
  const { state } = await open(drafts);
  const shown: string[] = [];
  drafts.watchFileText(src, () => shown.push(drafts.fileText(src)));
  disk = "const title = 'bot';\n";
  await act(() => drafts.readDisk(src));
  expect(shown).toEqual(["const title = 'bot';\n"]);
  expect(state()).toMatchObject({ dirty: false, changed: false, mine: false });
  await act(() => drafts.readDisk(src));
  expect(shown).toHaveLength(1);
  expect((await vi.mocked(fetch).mock.results.at(-1)!.value).status).toBe(304);
});

it.each([
  ["a read finds it", (drafts: App) => drafts.readDisk(src)],
  ["a save is refused", (drafts: App) => drafts.saveDraft(src)],
])("keeps typed text when the file changed under it and %s, until Use theirs or Keep my edits", async (_how, meet) => {
  const drafts = await app();
  const { state } = await open(drafts);
  const shown = vi.fn();
  drafts.watchFileText(src, shown);
  await act(async () => drafts.editFile(src, "const title = 'mine';\n"));
  disk = "const title = 'bot';\n";
  await act(() => meet(drafts));
  expect(state()).toMatchObject({ dirty: true, changed: true });
  expect(drafts.fileText(src)).toBe("const title = 'mine';\n");
  // a save before the choice sends nothing
  const sent = asked.length;
  await act(() => drafts.saveDraft(src));
  expect(asked).toHaveLength(sent);
  expect(shown).not.toHaveBeenCalled();
  await act(async () => drafts.keepMine(src));
  expect(state()).toMatchObject({ dirty: true, changed: false });
  expect(disk).toBe("const title = 'bot';\n");
  await act(() => drafts.saveDraft(src));
  expect(disk).toBe("const title = 'mine';\n");
  expect(state()).toMatchObject({ dirty: false, changed: false });
});

it("loads theirs only when asked, and takes the typed text back on undo", async () => {
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "mine\n"));
  disk = "bot\n";
  await act(() => drafts.readDisk(src));
  const shown: string[] = [];
  drafts.watchFileText(src, () => shown.push(drafts.fileText(src)));
  await act(async () => drafts.loadTheirs(src));
  expect(shown).toEqual(["bot\n"]);
  expect(state()).toMatchObject({ dirty: false, changed: false });
  await act(async () => drafts.editFile(src, "mine\n"));
  expect(state()).toMatchObject({ dirty: true, changed: false });
  await act(() => drafts.saveDraft(src));
  expect(disk).toBe("mine\n");
});

it("drops the bar when the file goes back to the version typed over, or the typed text becomes theirs", async () => {
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "mine\n"));
  disk = "bot\n";
  await act(() => drafts.readDisk(src));
  expect(state().changed).toBe(true);
  disk = "const title = 1;\n";
  await act(() => drafts.readDisk(src));
  expect(state()).toMatchObject({ dirty: true, changed: false });
  disk = "bot\n";
  await act(() => drafts.readDisk(src));
  await act(async () => drafts.editFile(src, "const title = 1;\n"));
  expect(state()).toMatchObject({ dirty: true, changed: true });
  await act(async () => drafts.editFile(src, "bot\n"));
  expect(state()).toMatchObject({ dirty: false, changed: false });
});

it("stays unsaved when an undo beats its save's answer", async () => {
  const drafts = await app();
  const { state } = await open(drafts);
  let land = () => {};
  answer = (method) => method === "PUT" ? new Promise((done) => { land = () => { disk = "two\n"; done(Response.json({ ok: true, revision: revision("two\n") })); }; }) : null;
  await act(async () => drafts.editFile(src, "two\n"));
  const saving = drafts.saveDraft(src);
  await vi.waitFor(() => expect(asked).toContain("PUT"));
  await act(async () => drafts.editFile(src, "const title = 1;\n"));
  expect(state().dirty).toBe(true);
  land();
  await act(() => saving);
  expect(state().dirty).toBe(true);
  expect(drafts.fileText(src)).toBe("const title = 1;\n");
  answer = () => null;
  await act(() => drafts.saveDraft(src));
  expect(disk).toBe("const title = 1;\n");
  expect(state().dirty).toBe(false);
});

it("has nothing unsaved once text is dropped while its save is on its way", async () => {
  const drafts = await app();
  const { state } = await open(drafts);
  let land = () => {};
  answer = (method) => method === "PUT" ? new Promise((done) => { land = () => { disk = "two\n"; done(Response.json({ ok: true, revision: revision("two\n") })); }; }) : null;
  await act(async () => drafts.editFile(src, "two\n"));
  const saving = drafts.saveDraft(src);
  await vi.waitFor(() => expect(asked).toContain("PUT"));
  await act(async () => drafts.loadTheirs(src));
  const shown: string[] = [];
  drafts.watchFileText(src, () => shown.push(drafts.fileText(src)));
  land();
  await act(() => saving);
  expect(shown).toEqual(["two\n"]);
  expect(state()).toMatchObject({ dirty: false, changed: false });
});

const lost = () => { throw new TypeError("Load failed"); };
it.each([
  ["landed with its answer lost", "two\n", true, lost],
  ["did not land", "const title = 1;\n", false, lost],
  ["a bot's version beat", "bot\n", false, lost],
  ["was refused", "const title = 1;\n", false, () => Response.json({ error: "no" }, { status: 403 })],
])("after an undo, asks the disk about a save that %s", async (_how, now, dirty, put) => {
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "two\n"));
  answer = (method) => { if (method !== "PUT") return null; disk = now; return put(); };
  await act(() => drafts.saveDraft(src));
  // typed back to the text under the save: the read it sends tells whether the save landed
  await act(async () => {
    drafts.editFile(src, "const title = 1;\n");
    await drafts.readDisk(src);
  });
  expect(state()).toMatchObject({ dirty, changed: false, error: dirty ? expect.any(String) : null });
  expect(drafts.fileText(src)).toBe(dirty ? "const title = 1;\n" : now);
});

it("sends nothing more until it knows whether the last save landed", async () => {
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "two\n"));
  answer = (method) => { if (method === "PUT") disk = "two\n"; return lost(); };
  await act(() => drafts.saveDraft(src));
  await act(async () => drafts.editFile(src, "three\n"));
  await act(() => drafts.saveDraft(src));
  expect(asked).toEqual(["GET", "PUT", "GET"]);
  expect(state()).toMatchObject({ dirty: true, changed: false, error: "Can't reach Wink. Check your connection." });
  answer = () => null;
  await act(() => drafts.saveDraft(src));
  expect(disk).toBe("three\n");
  expect(state()).toMatchObject({ dirty: false, changed: false, error: null });
});

it.each([["landed", true], ["did not land", false]])("asks the disk about a save whose answer was lost and that %s", async (_how, landed) => {
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "two\n"));
  answer = (method) => { if (method !== "PUT") return null; if (landed) disk = "two\n"; throw new TypeError("Load failed"); };
  await act(() => drafts.saveDraft(src));
  expect(state()).toMatchObject({ dirty: true, changed: false, error: "Can't reach Wink. Check your connection." });
  await act(async () => drafts.editFile(src, "three\n"));
  answer = () => null;
  await act(() => drafts.saveDraft(src));
  expect(disk).toBe("three\n");
  expect(state()).toMatchObject({ dirty: false, changed: false, error: null });
});

it("sends a read asked for during a save after it, so older text never lands on a newer save", async () => {
  const drafts = await app();
  await open(drafts);
  let land = () => {};
  answer = (method) => method === "PUT" ? new Promise((done) => { land = () => { disk = "two\n"; done(Response.json({ ok: true, revision: revision("two\n") })); }; }) : null;
  await act(async () => drafts.editFile(src, "two\n"));
  const saving = drafts.saveDraft(src);
  const reads = [drafts.readDisk(src), drafts.readDisk(src)];
  await vi.waitFor(() => expect(asked).toEqual(["GET", "PUT"]));
  land();
  await act(async () => { await Promise.all([saving, ...reads]); });
  expect(asked).toEqual(["GET", "PUT", "GET"]);
  expect(drafts.fileText(src)).toBe("two\n");
});

it("starts clean after a restart: typed text lives only in the window, never in storage", async () => {
  const before = await app();
  await open(before);
  await act(async () => before.editFile(src, "mine\n"));
  const drafts = await app();
  const { state } = await open(drafts);
  expect([drafts.fileText(src), state().dirty, storage.mock.calls.length, localStorage.length]).toEqual(["const title = 1;\n", false, 0, 0]);
});

it("keeps typed text over a file that is gone, and says a save failed", async () => {
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "mine\n"));
  disk = null;
  await act(() => drafts.readDisk(src));
  expect(state()).toMatchObject({ kind: "text", dirty: true, error: null });
  await act(async () => drafts.editFile(src, "mine too\n"));
  await act(() => drafts.saveDraft(src));
  expect(state()).toMatchObject({ kind: "text", dirty: true, error: "Could not save this file" });
  expect(drafts.fileText(src)).toBe("mine too\n");
  expect(asked).not.toContain("PUT");
});

it.each([["gone", 404], ["locked", 403], ["no longer text", 415], ["the server's fault", 500]])("keeps typed text when the save is refused because the file is %s", async (_why, status) => {
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "mine\n"));
  answer = (method) => method === "PUT" ? Response.json({ error: "no" }, { status }) : null;
  await act(() => drafts.saveDraft(src));
  expect(state()).toMatchObject({ kind: "text", dirty: true, changed: false, error: "Could not save this file" });
  expect(drafts.fileText(src)).toBe("mine\n");
  answer = () => null;
  await act(() => drafts.saveDraft(src));
  expect(state()).toMatchObject({ dirty: false, error: null });
  expect(disk).toBe("mine\n");
});

it("takes back the newer version it offered once the file is gone, and keeps the typed text", async () => {
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "my draft\n"));
  disk = "intermediate\n";
  await act(() => drafts.readDisk(src));
  expect(state()).toMatchObject({ dirty: true, changed: true });
  disk = null;
  await act(() => drafts.readDisk(src));
  expect(state()).toMatchObject({ kind: "text", dirty: true, changed: false });
  expect(drafts.fileText(src)).toBe("my draft\n");
});

it("never shows a file that is gone as saved, even typed back to the text it had", async () => {
  disk = "one\n";
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "two\n"));
  disk = "intermediate\n";
  await act(() => drafts.readDisk(src));
  disk = null;
  await act(() => drafts.readDisk(src));
  await act(async () => drafts.editFile(src, "one\n"));
  expect(state()).toMatchObject({ kind: "text", dirty: true, changed: false });
  await act(() => drafts.saveDraft(src));
  expect(state()).toMatchObject({ dirty: true, error: "Could not save this file" });
  expect(asked).not.toContain("PUT");
});

it("stops showing the text of a file once it is gone", async () => {
  const drafts = await app();
  const { state } = await open(drafts);
  disk = null;
  await act(() => drafts.readDisk(src));
  expect(state()).toMatchObject({ kind: "failed", dirty: false });
});

it("never shows the old text as saved once Keep my edits goes over a file the tab cannot edit", async () => {
  disk = "one\n";
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "two\n"));
  disk = "intermediate\n";
  await act(() => drafts.readDisk(src));
  answer = () => new Response("\0\u0001");
  await act(() => drafts.readDisk(src));
  expect(state()).toMatchObject({ kind: "text", dirty: true, changed: true });
  await act(async () => drafts.keepMine(src));
  await act(async () => drafts.editFile(src, "one\n"));
  expect(state()).toMatchObject({ kind: "text", dirty: true, changed: false });
  await act(() => drafts.saveDraft(src));
  expect(state()).toMatchObject({ dirty: true, error: "Could not save this file" });
  expect(asked).not.toContain("PUT");
});

it("stays failed while it looks again for a file that is gone", async () => {
  disk = null;
  const drafts = await app();
  const { state } = await open(drafts);
  answer = () => new Promise(() => {});
  await act(async () => { void drafts.readDisk(src); });
  expect([asked, state().kind]).toEqual([["GET", "GET"], "failed"]);
});

it("has nothing to edit in a file without a revision, or one it cannot read", async () => {
  const drafts = await app();
  answer = () => new Response("\0\u0001");
  const { state } = await open(drafts);
  expect(state()).toMatchObject({ kind: "other", dirty: false });
  answer = () => Response.json({ error: "No such file" }, { status: 404 });
  await act(() => drafts.readDisk(src));
  expect(state().kind).toBe("other");
  answer = () => null;
  await act(() => drafts.readDisk(src));
  expect(state().kind).toBe("text");
  // it turned into something else under typed text: the text stays
  await act(async () => drafts.editFile(src, "mine\n"));
  answer = () => new Response("\0\u0001");
  await act(() => drafts.readDisk(src));
  expect(state()).toMatchObject({ kind: "text", dirty: true });
  expect(drafts.fileText(src)).toBe("mine\n");
});

it("asks before the desktop app reloads while a file has typed text, and Cancel keeps it", async () => {
  desktop();
  const drafts = await app();
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "last keystrokes\n"));
  // Ctrl+R in the desktop app: the page asks, the app shows Unsaved changes, and Cancel leaves the page as it is
  expect([leaveAsks(), setUnsaved.mock.calls]).toEqual([true, [[true]]]);
  expect([drafts.fileText(src), state().dirty]).toEqual(["last keystrokes\n", true]);
  await act(() => drafts.saveDraft(src));
  expect([disk, leaveAsks(), setUnsaved.mock.calls]).toEqual(["last keystrokes\n", false, [[true], [false]]]);
});

it("holds the update reload while a file has typed text, until it is saved", async () => {
  const drafts = await app();
  const { reloadOnceWhenSettled } = await import("./stale-build");
  const { reloadHeld } = await import("./reload-hold");
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "mine\n"));
  const reload = vi.fn(() => true);
  const stop = reloadOnceWhenSettled(vi.fn(), undefined, undefined, reload);
  onTestFinished(stop);
  expect([reloadHeld(), reload.mock.calls.length, leaveAsks()]).toEqual([true, 0, true]);
  await act(() => drafts.saveDraft(src));
  expect([state().dirty, reloadHeld(), reload.mock.calls.length, leaveAsks()]).toEqual([false, false, 1, false]);
});

it.each([
  ["typed back to the file's text", (drafts: App) => drafts.editFile(src, "const title = 1;\n")],
  ["dropped for the newer version", (drafts: App) => drafts.loadTheirs(src)],
])("asks nothing once the typed text is %s", async (_how, drop) => {
  desktop();
  const drafts = await app();
  const { reloadHeld } = await import("./reload-hold");
  const { state } = await open(drafts);
  await act(async () => drafts.editFile(src, "mine\n"));
  await act(async () => drop(drafts));
  expect([state().dirty, leaveAsks(), reloadHeld(), setUnsaved.mock.calls]).toEqual([false, false, false, [[true], [false]]]);
});

it("asks nothing and opens no storage for a file opened and left as it is", async () => {
  desktop();
  const drafts = await app();
  const { reloadHeld } = await import("./reload-hold");
  const { state } = await open(drafts);
  expect([state().dirty, leaveAsks(), reloadHeld(), setUnsaved.mock.calls, storage.mock.calls.length]).toEqual([false, false, false, [], 0]);
});

it("keeps the file's byte order mark and line ends", async () => {
  disk = "\ufeffone\r\ntwo\r\n";
  const drafts = await app();
  await open(drafts);
  expect(drafts.fileText(src)).toBe("one\ntwo\n");
  await act(async () => drafts.editFile(src, "one\nmore\ntwo\n"));
  await act(() => drafts.saveDraft(src));
  expect(disk).toBe("\ufeffone\r\nmore\r\ntwo\r\n");
});

it.each([
  ["plain line ends", "a\nb\n", "a\nc\n", "a\nc\n"],
  ["Windows line ends", "a\r\nb", "a\nb\nc", "a\r\nb\r\nc"],
  ["a mix, each line its own", "a\r\nb\nc\r\nd\n", "a\nB\nc\nd\n", "a\r\nB\nc\r\nd\n"],
  ["a mix, lines added", "a\r\nb\nc\r\n", "a\nb\nnew\nnew\nc\n", "a\r\nb\nnew\r\nnew\r\nc\r\n"],
  ["a mix, lines removed", "a\r\nb\nc\r\nd\n", "a\nd\n", "a\r\nd\n"],
  ["old Mac line ends", "a\rb\r", "a\nb\nc\n", "a\rb\rc\r"],
  ["a blank line between different line endings", "a\rb\n", "a\n\n", "a\r\r\n"],
  ["everything deleted", "a\r\nb\r\n", "", ""],
])("puts back %s", async (_what, raw, text, saved) => {
  expect((await app()).withEnds(raw, text)).toBe(saved);
});

it("lists the tabs with typed text, closed ones too", async () => {
  const drafts = await app();
  drafts.editFile(src, "mine\n");
  let seen: ReadonlySet<string> = new Set();
  const View = () => { seen = drafts.useDirtyFiles(["/api/bots/bot/map/raw?worker=a&path=b.ts", src]); return null; };
  const root = createRoot(document.createElement("div"));
  await act(async () => { root.render(createElement(View)); });
  expect([seen.has(src), seen.has("/api/bots/bot/map/raw?worker=a&path=b.ts")]).toEqual([true, false]);
  await act(async () => drafts.loadTheirs(src));
  expect(seen.size).toBe(0);
  await act(async () => root.unmount());
});
