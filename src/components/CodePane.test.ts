// @vitest-environment happy-dom
import { act, createElement } from "react";
import { readFileSync } from "node:fs";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { MapWorker } from "../../shared/map-pane";
import { CodePane } from "./CodePane";
import { paint, PLAYWRIGHT } from "./paint.test-dom";
import * as i18n from "@/lib/i18n";
import * as highlight from "@/lib/map-highlight";
import { closeShow, closeTab, paneTabs, tabKey } from "@/lib/show-pane";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
// The server knows a helper only while a stream that has sent a snapshot is open.
let streamed = false;
class Live { onmessage?: (event: MessageEvent<string>) => void; onerror?: () => void; close() { streamed = false; } }
let stream = new Live();
let near = (_node: Element) => true;
type Seen = (entries: { isIntersecting: boolean }[]) => void;
const workers: MapWorker[] = [
  { id: "a", nick: "ALPHA", git: true, editedAt: 2, path: "src/a.ts", files: [{ path: "src/a.ts", added: 2, removed: 1 }, { path: "b.ts", added: 1, removed: 0 }] },
  { id: "b", nick: "BETA", git: true, editedAt: 1, path: "b.ts", files: [{ path: "b.ts", added: 3, removed: 0 }] },
];
const repo = { name: "wink", paths: ["README.md", "b.ts", "src/a.ts", "src/lib/c.ts", "server/x.ts"] };
const flow = { branch: "feat", total: 1, pushed: 1, commits: [{ sha: "abc1234def", subject: "Add the code view", at: Date.now() - 120_000 }],
  pr: { number: 7, url: "https://github.com/o/r/pull/7", title: "Add the code view", into: "main", state: "open", checks: [{ name: "ci", state: "pass" }], reviews: [], decision: null, threads: 0 } };
const asked = () => vi.mocked(fetch).mock.calls.map(([url]) => decodeURIComponent(String(url)));
const settle = () => act(async () => { await new Promise(done => setTimeout(done, 0)); });
const emit = async (items: MapWorker[] = workers, reading?: true) => { streamed = true; await act(async () => { stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ workers: items, reading }) })); }); await settle(); };
const click = async (el: HTMLElement | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { el?.click(); }); await settle(); };
const named = (selector: string, text: string) => [...host.querySelectorAll<HTMLElement>(selector)].find(el => el.textContent === text);
const filesToggle = () => host.querySelector<HTMLElement>(".code-toggle");
const rows = () => [...host.querySelectorAll(".code-tree-row")].map(row => row.textContent);
const show = async () => { await act(async () => root.render(createElement(CodePane, { botId: "bot", threadId: "t1" }))); await emit(); };
const type = (text: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>(".code-filter input")!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal("EventSource", vi.fn(function () { stream = new Live(); streamed = false; return stream; }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  near = () => true;
  vi.stubGlobal("IntersectionObserver", class { call: Seen; constructor(call: Seen) { this.call = call; } observe(node: Element) { this.call([{ isIntersecting: near(node) }]); } disconnect() {} });
  vi.stubGlobal("Worker", class { postMessage() {} terminate() {} });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = String(url);
    if (path.includes("/prs?")) return Response.json(null);
    if (path.includes("/repo?")) return streamed ? Response.json(repo) : Response.json({ error: "No such worker" }, { status: 404 });
    if (path.includes("/raw?")) return new Response(path.includes(".bin") ? new Uint8Array([0x7f, 0x45, 0, 1]) : "FROM node:24\n");
    if (path.includes("/flow?")) return Response.json(path.includes("cached=1") ? null : flow);
    if (path.includes("/commit?")) return Response.json({ files: [{ path: "src/a.ts", added: 1, removed: 0 }] });
    return Response.json({ lines: [{ kind: "add", text: "const edited = true;", line: 1 }] });
  }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  closeShow();
  for (const tab of paneTabs("t1")) closeTab("t1", tabKey(tab), null);
  i18n.applyLocale("en");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("says in one plain line when there are no helpers, no changes or no git", async () => {
  await act(async () => root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })));
  expect(host.textContent).toBe("Loading changes");
  await emit([]);
  expect(host.textContent).toBe("No helpers yet" + "Files show here once a helper starts or the bot edits a file");
  await emit([{ ...workers[0], files: [] }]);
  await click(filesToggle());
  expect(host.querySelector(".code-stream")?.textContent).toBe("No changes yet");
  await emit([{ ...workers[0], git: false, files: [] }]);
  expect(host.querySelector(".code-stream")?.textContent).toBe("Not a git folder");
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => { i18n.applyLocale("ko"); root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })); });
  await emit([]);
  expect(host.textContent).toBe("아직 작업자가 없어요" + "작업자가 시작되거나 봇이 파일을 고치면 여기에 보여요");
  await emit([{ ...workers[0], files: [] }]);
  expect(host.querySelector(".code-stream")?.textContent).toBe("아직 바뀐 내용이 없어요");
  await emit([{ ...workers[0], git: false, files: [] }]);
  expect(host.querySelector(".code-stream")?.textContent).toBe("Git 폴더가 아니에요");
});

it("explains why changes are unavailable when Git is missing", async () => {
  await show();
  const helper = { ...workers[0], git: false, files: [], error: true, gitMissing: true };
  await emit([helper]);
  expect(host.querySelector(".code-stream")?.textContent).toContain("Git wasn't installed. Wink works without it.");
});

it("opens with the changed stream and shows the file list only when Files is pressed", async () => {
  await show();
  expect(filesToggle()?.getAttribute("aria-pressed")).toBe("false");
  expect(host.querySelector(".code-rail")).toBeNull();
  expect(host.querySelector(".code-stream")?.textContent).toContain("const edited = true;");
  await click(filesToggle());
  expect(filesToggle()?.getAttribute("aria-pressed")).toBe("true");
  expect(host.querySelectorAll(".code-rail-file")).toHaveLength(2);
  await click(filesToggle());
  expect(filesToggle()?.getAttribute("aria-pressed")).toBe("false");
  expect(host.querySelector(".code-rail")).toBeNull();
});

it("streams the latest helper's diffs beside its changed files, PR and commits", async () => {
  await show();
  await click(filesToggle());
  expect(host.querySelector(".code-pick")?.textContent).toBe("ALPHA");
  expect([...host.querySelectorAll(".code-stream-file")].map(file => file.getAttribute("data-path"))).toEqual(["src/a.ts", "b.ts"]);
  expect(host.querySelector(".code-stream")?.textContent).toContain("const edited = true;");
  expect([...host.querySelectorAll(".code-rail-file .code-name")].map(name => name.textContent)).toEqual(["a.ts", "b.ts"]);
  expect(host.querySelector('.code-rail-file[title="b.ts"] .code-rail-clash')?.getAttribute("title")).toBe("BETA changed this file too");
  expect(host.querySelector(".code-pr")?.textContent).toBe("#7Passing");
  expect(host.querySelector(".code-ci .lucide-check")).not.toBeNull();
  expect(host.querySelector(".code-commit-meta")?.textContent).toBe("abc1234 · 2m ago");
  await click(named(".code-commit", "Add the code view" + "abc1234 · 2m ago"));
  expect(asked()).toContain("/api/bots/bot/map/commit?worker=a&sha=abc1234def");
  expect([...host.querySelectorAll(".code-stream-file")].map(file => file.getAttribute("data-path"))).toEqual(["src/a.ts"]);
  expect(asked()).toContain("/api/bots/bot/map/file?worker=a&path=src/a.ts&sha=abc1234def");
});

it("switches the rail to All files, filters the tree and opens a tapped file as a file tab", async () => {
  await show();
  await click(filesToggle());
  await click(named('[role="radio"]', "All files"));
  expect(host.querySelector(".code-rail-files")).toBeNull();
  expect(rows()).toEqual(["server", "src", "b.ts", "README.md"]);
  expect([...named(".code-tree-row", "b.ts")!.querySelectorAll("i")].map(dot => dot.getAttribute("title"))).toEqual(["ALPHA", "BETA"]);
  await type("c.ts");
  expect(rows()).toEqual(["src", "lib", "c.ts"]);
  await click(named(".code-tree-row", "c.ts"));
  expect(paneTabs("t1")).toContainEqual({ threadId: "t1", path: "src/lib/c.ts", kind: "text", src: "/api/bots/bot/map/raw?worker=a&path=src%2Flib%2Fc.ts" });
  await type("nothing here");
  expect(rows()).toEqual([]);
  expect(host.querySelector(".code-tree")?.textContent).toBe("No files match");
  await click(named('[role="radio"]', "Changed"));
  expect(host.querySelector(".code-filter")).toBeNull();
  expect(host.querySelectorAll(".code-rail-file")).toHaveLength(2);
});

it("keeps the All files tree when Code comes back, reading it again only once the stream is open", async () => {
  await show();
  await click(filesToggle());
  await click(named('[role="radio"]', "All files"));
  expect(rows()).toEqual(["server", "src", "b.ts", "README.md"]);
  for (const away of [false, true]) {
    await act(async () => root.render(createElement(CodePane, { botId: "bot", threadId: "t1", active: away })));
  }
  await settle();
  expect(rows()).toEqual(["server", "src", "b.ts", "README.md"]);
  expect(host.querySelector(".code-tree")?.textContent).not.toContain("Could not load changes");
  const reads = asked().filter(url => url.includes("/repo?")).length;
  await emit();
  await settle();
  expect(rows()).toEqual(["server", "src", "b.ts", "README.md"]);
  expect(host.querySelector(".code-tree")?.textContent).not.toContain("Could not load changes");
  expect(asked().filter(url => url.includes("/repo?"))).toHaveLength(reads + 1);
});

it("opens a file from a picked commit at that commit", async () => {
  await show();
  await click(filesToggle());
  await click(named(".code-commit", "Add the code view" + "abc1234 · 2m ago"));
  await click(host.querySelector<HTMLElement>('.code-stream-file[data-path="src/a.ts"] [aria-label="Open the whole file"]'));
  expect(paneTabs("t1")).toContainEqual(expect.objectContaining({ path: "src/a.ts", src: "/api/bots/bot/map/raw?worker=a&path=src%2Fa.ts&sha=abc1234def" }));
});

it("says how many new files Changed left out, with a way to All files", async () => {
  await act(async () => root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })));
  await emit([{ ...workers[0], more: 3 }]);
  await click(filesToggle());
  const more = host.querySelector(".code-rail-files .code-empty");
  expect(more?.textContent).toBe("3 more files All files");
  await click(named(".code-rail-files .code-empty button", "All files"));
  expect(rows()).toEqual(["server", "src", "b.ts", "README.md"]);
});

it("adds and drops files in an open All files tree as the helper's changes land", async () => {
  await show();
  await click(filesToggle());
  await click(named('[role="radio"]', "All files"));
  await emit([{ ...workers[0], files: [...workers[0].files, { path: "src/fresh.ts", added: 1, removed: 0 }, { path: "README.md", added: 0, removed: 3, deleted: true }] }, workers[1]]);
  await type("fresh");
  expect(rows()).toEqual(["src", "fresh.ts"]);
  await type("readme");
  expect(rows()).toEqual([]);
});

it("finds a file whose name the disk keeps in decomposed form", async () => {
  await show();
  await click(filesToggle());
  await click(named('[role="radio"]', "All files"));
  const name = "회의록.md".normalize("NFD");
  await emit([{ ...workers[0], files: [...workers[0].files, { path: name, added: 1, removed: 0 }] }, workers[1]]);
  await type("회의록");
  expect(rows()).toEqual([name]);
});

it("updates an open bot tree for a new manual file without giving it a change marker", async () => {
  const bot = { ...workers[0], id: "self-project", path: "task.txt", files: [{ path: "task.txt", added: 1, removed: 0 }] };
  await act(async () => root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })));
  await emit([{ ...bot, revision: "one", repoRevision: "initial" }]);
  await click(filesToggle());
  await click(named('[role="radio"]', "All files"));
  expect(rows()).not.toContain("personal.txt");
  repo.paths.push("personal.txt");
  onTestFinished(() => void repo.paths.pop());
  await emit([{ ...bot, revision: "two", repoRevision: "added" }]);
  await emit([{ ...bot, revision: "three", repoRevision: "added" }]);
  await type("personal");
  expect(rows()).toEqual(["personal.txt"]);
  expect(asked().filter(url => url.includes("/repo?"))).toHaveLength(2);
  const manual = named(".code-tree-row", "personal.txt");
  expect(manual?.querySelector("i")).toBeNull();
  await click(manual);
  expect(paneTabs("t1")).toContainEqual(expect.objectContaining({ path: "personal.txt", src: "/api/bots/bot/map/raw?worker=self-project&path=personal.txt" }));
});

it("keeps the last diff up under a failed label with Retry once the stream drops", async () => {
  await show();
  await act(async () => { stream.onerror?.(); });
  expect(host.querySelector(".code-stream")?.textContent).toContain("const edited = true;");
  expect(host.querySelector(".code-pane [role=status]")?.textContent).toBe("Could not load changes Retry");
  const before = vi.mocked(EventSource).mock.calls.length;
  await click(named(".code-pane [role=status] button", "Retry"));
  expect(vi.mocked(EventSource).mock.calls.length).toBe(before + 1);
  await emit();
  expect(host.querySelector(".code-pane [role=status]")).toBeNull();
});

it("loads the queued All changes diffs when Code comes back", async () => {
  const files = [...Array.from({ length: 24 }, (_, i) => `file-${i}.ts`), "workspace.ts"].map(path => ({ path, added: 1, removed: 0 }));
  const snapshot = [{ ...workers[0], files }];
  let release!: () => void;
  const held = new Promise<void>(done => { release = done; });
  const reads: AbortSignal[] = [];
  const offline: string[] = [];
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const at = new URL(String(url), "http://x");
    if (at.pathname.endsWith("/flow")) return Response.json(flow);
    const path = at.searchParams.get("path")!;
    if (!streamed) {
      offline.push(path);
      return Response.json({ error: "No such changed file" }, { status: 404 });
    }
    reads.push(init!.signal!);
    await held;
    return Response.json({ lines: [{ kind: "add", text: `edited ${path}`, line: 1 }] });
  });
  const render = (active: boolean) => act(async () => root.render(createElement(CodePane, { botId: "queued", active })));
  await render(true);
  await emit(snapshot);
  await click(filesToggle());
  await click(named(".code-commit-subject", "All changes"));
  const pending = reads.slice();
  expect(pending.length).toBeGreaterThan(0);
  expect(pending.length).toBeLessThan(files.length);
  await render(false);
  await act(async () => release());
  await render(true);
  await emit(snapshot);
  const target = host.querySelector<HTMLElement>('.code-rail-file[title="workspace.ts"]');
  await click(target);
  expect(host.querySelector('.code-stream-file[data-path="workspace.ts"] .code-diff')?.textContent).toContain("edited workspace.ts");
  expect(offline).toEqual([]);
  expect(pending.every(signal => signal.aborted)).toBe(true);
});

it("keeps a failed diff available to retry", async () => {
  let down = true;
  vi.mocked(fetch).mockImplementation(async (url) => {
    if (String(url).includes("/flow?")) return Response.json(null);
    return down ? Response.json({ error: "Service unavailable" }, { status: 503 })
      : Response.json({ lines: [{ kind: "add", text: "changes after retry", line: 1 }] });
  });
  await act(async () => root.render(createElement(CodePane, { botId: "retry" })));
  await emit([{ ...workers[0], files: [{ path: "retry.ts", added: 1, removed: 0 }] }]);
  const diff = host.querySelector(".code-diff");
  expect(diff?.textContent).toBe("Could not load changes Retry");
  down = false;
  await click(named(".code-diff button", "Retry"));
  expect(diff?.textContent).toContain("changes after retry");
  expect(asked().filter(url => url.includes("/file?"))).toHaveLength(2);
});

it("says a failed worker list failed, not that there are no helpers", async () => {
  await act(async () => root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })));
  streamed = true;
  await act(async () => { stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ workers: [], error: true }) })); });
  expect(host.textContent).toBe("Could not load changes Retry");
});

it("shows why Changed is empty in the phone's file list", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  await act(async () => root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })));
  await emit([{ ...workers[0], git: false, files: [] }]);
  expect(host.querySelector(".code-stream")?.textContent).toBe("Not a git folder");
  await click(filesToggle());
  expect(host.querySelector(".code-stream")).toBeNull();
  expect(host.querySelector(".code-rail")?.textContent).toContain("Not a git folder");
  await emit([{ ...workers[0], files: [] }]);
  expect(host.querySelector(".code-rail")?.textContent).toContain("No changes yet");
});

it("says the All files list stops short in a large folder", async () => {
  await show();
  await click(filesToggle());
  vi.mocked(fetch).mockImplementation(async () => Response.json({ name: "big", paths: ["a.txt"], partial: true }));
  await click(named('[role="radio"]', "All files"));
  await type("zzz");
  expect(host.querySelector(".code-tree")?.textContent).toBe("No files match" + "Only the first 5,000 files are listed");
});

it("folds and unfolds a folder while filtering", async () => {
  await show();
  await click(filesToggle());
  await click(named('[role="radio"]', "All files"));
  await type(".ts");
  expect(rows()).toEqual(["server", "x.ts", "src", "lib", "c.ts", "a.ts", "b.ts"]);
  await click(named(".code-tree-row", "src"));
  expect(rows()).toEqual(["server", "x.ts", "src", "b.ts"]);
  expect(named(".code-tree-row", "src")?.getAttribute("aria-expanded")).toBe("false");
  await click(named(".code-tree-row", "src"));
  expect(rows()).toEqual(["server", "x.ts", "src", "lib", "c.ts", "a.ts", "b.ts"]);
});

it("mounts only the rows in view when a filter matches a huge tree", async () => {
  await show();
  await click(filesToggle());
  const paths = Array.from({ length: 20_000 }, (_, i) => `src/m${i % 50}/f${i}.ts`);
  vi.mocked(fetch).mockImplementation(async () => Response.json({ name: "big", paths }));
  await click(named('[role="radio"]', "All files"));
  await type("src/");
  expect(host.querySelectorAll(".code-tree-row").length).toBeLessThan(200);
  const tree = host.querySelector<HTMLElement>(".code-tree")!;
  await act(async () => { tree.scrollTop = 26 * 10_000; tree.dispatchEvent(new Event("scroll")); });
  expect(host.querySelectorAll(".code-tree-row").length).toBeLessThan(200);
  expect(rows()).not.toContain("src");
});

it("shows the matches at once when a filter narrows a tree scrolled deep", async () => {
  await show();
  await click(filesToggle());
  const paths = Array.from({ length: 20_000 }, (_, i) => `src/m${i % 50}/f${i}.ts`);
  vi.mocked(fetch).mockImplementation(async () => Response.json({ name: "big", paths }));
  await click(named('[role="radio"]', "All files"));
  await type("src/");
  const tree = host.querySelector<HTMLElement>(".code-tree")!;
  await act(async () => { tree.scrollTop = 26 * 10_000; tree.dispatchEvent(new Event("scroll")); });
  await type("f19999.ts");
  expect(rows()).toEqual(["src", "m49", "f19999.ts"]);
});

it("says a long diff was cut off and reads the next lines on Show more", async () => {
  const long = { lines: Array.from({ length: 500 }, (_, i) => ({ kind: "add", text: `row ${i}`, line: i + 1 })), capped: true };
  vi.mocked(fetch).mockImplementation(async (url: string | URL | Request) => String(url).includes("/file?") ? Response.json(String(url).includes("lines=1000") ? { ...long, lines: [...long.lines, { kind: "add", text: "row 500", line: 501 }], capped: false } : long) : Response.json(null));
  await act(async () => root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })));
  await emit([{ ...workers[0], files: [{ path: "long.ts", added: 600, removed: 0 }] }]);
  const gap = () => host.querySelector(".code-diff > .map-gap:last-child");
  expect(gap()?.textContent).toBe("Diff cut off here" + "Show more");
  await click(named(".code-diff button", "Show more"));
  expect(asked()).toContain("/api/bots/bot/map/file?worker=a&path=long.ts&lines=1000");
  expect(host.querySelector(".code-diff")?.textContent).toContain("row 500");
  expect(host.querySelector(".code-diff")?.textContent).not.toContain("Diff cut off here");
});

it("says when Code fills in and names the project folder while there are no helpers", async () => {
  await act(async () => root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })));
  streamed = true;
  await act(async () => { stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ workers: [], folder: "D:\\work\\app" }) })); });
  expect(host.querySelector(".code-empty")?.textContent).toBe("No helpers yet" + "Files show here once a helper starts or the bot edits a file" + "Folder: D:\\work\\app");
});

it("labels a deleted file, with nothing to open", async () => {
  await act(async () => root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })));
  await emit([{ ...workers[0], files: [{ path: "src/a.ts", added: 2, removed: 1 }, { path: "db.ts", added: 0, removed: 4, deleted: true }] }]);
  const head = (path: string) => host.querySelector(`.code-stream-file[data-path="${path}"] .code-stream-head`);
  expect(head("db.ts")?.textContent).toBe("db.tsdeleted-4");
  expect(head("db.ts")?.querySelector('[aria-label="Open the whole file"]')).toBeNull();
  expect(head("src/a.ts")?.querySelector('[aria-label="Open the whole file"]')).toBeTruthy();
});

it("opens a text file with no text ending as a file tab, and still downloads a binary one", async () => {
  const saved: HTMLAnchorElement[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push(this); });
  await show();
  await click(filesToggle());
  repo.paths.push("Dockerfile", "tool.bin");
  onTestFinished(() => void repo.paths.splice(-2));
  await click(named('[role="radio"]', "All files"));
  await click(named(".code-tree-row", "Dockerfile"));
  expect(paneTabs("t1")).toContainEqual({ threadId: "t1", path: "Dockerfile", kind: "text", src: "/api/bots/bot/map/raw?worker=a&path=Dockerfile" });
  await click(named(".code-tree-row", "tool.bin"));
  expect(paneTabs("t1").map(tab => typeof tab === "string" ? tab : tab.path)).not.toContain("tool.bin");
  expect(saved.map(link => link.getAttribute("href"))).toEqual(["/api/bots/bot/map/raw?worker=a&path=tool.bin"]);
});

it("keeps the new diff when a folder event restores the earlier edit time", async () => {
  let text = "version-A";
  vi.mocked(fetch).mockImplementation(async url => Response.json(String(url).includes("/file?")
    ? { lines: [{ kind: "add", text, line: 1 }] } : null));
  await act(async () => root.render(createElement(CodePane, { botId: "preserved", threadId: "t1" })));
  const snapshot = (revision: string, editedAt: number) => emit([{
    ...workers[0], revision, editedAt, files: ["a.txt", "latest.txt"].map(path => ({ path, added: 1, removed: 0 })),
  }]);
  const shown = () => host.querySelector('[data-path="a.txt"] code')?.textContent;
  await snapshot("initial", 1700000200000);
  expect(shown()).toBe("version-A");
  text = "version-B";
  await snapshot("copy", 1700000300000);
  expect(shown()).toBe("version-B");
  await snapshot("folder", 1700000200000);
  expect(shown()).toBe("version-B");
  expect(asked().filter(url => url.includes("path=a.txt"))).toHaveLength(3);
});

it("re-reads every file after a helper edit and keeps the last diff up while it loads", async () => {
  const disk: Record<string, string> = { "a.ts": "A-v1", "b.ts": "B-v1" };
  const gate: Array<() => void> = [];
  let hold = false;
  vi.mocked(fetch).mockImplementation((async (url: string) => {
    const u = new URL(String(url), "http://x");
    if (u.pathname.endsWith("/flow")) return Response.json(null);
    if (!u.pathname.endsWith("/file")) return Response.json({});
    const text = disk[u.searchParams.get("path")!];
    if (hold) await new Promise<void>(go => gate.push(go));
    return Response.json({ lines: [{ kind: "add", text, line: 1 }] });
  }) as typeof fetch);
  const at = (path: string, editedAt: number): MapWorker[] => [{ id: "a", nick: "ALPHA", git: true, editedAt, path, files: [{ path: "a.ts", added: 1, removed: 0 }, { path: "b.ts", added: 1, removed: 0 }] }];
  const text = (path: string) => host.querySelector(`.code-stream-file[data-path="${path}"] .code-diff`)?.textContent;
  await act(async () => root.render(createElement(CodePane, { botId: "edits", threadId: "t1" })));
  await emit(at("b.ts", 1));
  expect(text("a.ts")).toContain("A-v1");
  disk["a.ts"] = "A-v2";
  await emit(at("a.ts", 2));
  expect(text("a.ts")).toContain("A-v2");
  disk["b.ts"] = "B-v2";
  hold = true;
  await emit(at("b.ts", 3));
  expect(text("a.ts")).toContain("A-v2");
  hold = false;
  while (gate.length) { gate.shift()!(); await settle(); }
  expect(text("a.ts")).toContain("A-v2");
  expect(text("b.ts")).toContain("B-v2");
});

it("reads only the diffs near the view, not every changed file", async () => {
  const files = Array.from({ length: 40 }, (_, i) => ({ path: `f${i}.ts`, added: 1, removed: 0, stamp: "1" }));
  near = node => ["f0.ts", "f1.ts", "f2.ts"].includes(node.closest("[data-path]")?.getAttribute("data-path") ?? "");
  await act(async () => root.render(createElement(CodePane, { botId: "near", threadId: "t1" })));
  await emit([{ id: "a", nick: "ALPHA", git: true, editedAt: 1, files }]);
  expect(asked().flatMap(url => url.includes("/file?") ? [new URL(url, "http://x").searchParams.get("path")] : [])).toEqual(["f0.ts", "f1.ts", "f2.ts"]);
  expect(host.querySelectorAll(".map-code-row")).toHaveLength(3);
});

it("re-reads only the stamped file after a helper edit and keeps its last diff up while it loads", async () => {
  const disk = new Map([["a.ts", "A-v1"], ["b.ts", "B-v1"]]);
  const gate: Array<() => void> = [];
  let hold = false;
  vi.mocked(fetch).mockImplementation(async url => {
    const u = new URL(String(url), "http://x");
    if (!u.pathname.endsWith("/file")) return Response.json(u.pathname.endsWith("/flow") ? null : {});
    const text = disk.get(u.searchParams.get("path") ?? "");
    if (hold) await new Promise<void>(go => gate.push(go));
    return Response.json({ lines: [{ kind: "add", text, line: 1 }] });
  });
  let read = 0;
  const at = (a: string, b: string): MapWorker[] => [{ id: "a", nick: "ALPHA", git: true, editedAt: ++read, revision: `read-${read}`, files: [{ path: "a.ts", added: 1, removed: 0, stamp: a }, { path: "b.ts", added: 1, removed: 0, stamp: b }] }];
  const text = (path: string) => host.querySelector(`.code-stream-file[data-path="${path}"] .code-diff`)?.textContent;
  const reads = () => ["a.ts", "b.ts"].map(path => asked().filter(url => url.includes("/file?") && new URL(url, "http://x").searchParams.get("path") === path).length);
  await act(async () => root.render(createElement(CodePane, { botId: "stamps", threadId: "t1" })));
  await emit(at("a1", "b1"));
  expect(text("a.ts")).toContain("A-v1");
  disk.set("a.ts", "A-v2");
  await emit(at("a2", "b1"));
  expect(text("a.ts")).toContain("A-v2");
  expect(reads()).toEqual([2, 1]);
  disk.set("b.ts", "B-v2");
  hold = true;
  await emit(at("a2", "b2"));
  expect(text("b.ts")).toContain("B-v1");
  hold = false;
  while (gate.length) { gate.shift()!(); await settle(); }
  expect(text("a.ts")).toContain("A-v2");
  expect(text("b.ts")).toContain("B-v2");
  expect(reads()).toEqual([2, 2]);
});

// A layout for happy-dom: each section is its header plus its rows, or a Loading line until read; the stream clamps its scroll like a browser.
function fakeLayout(view = 700) {
  const ROW = 20, HEAD = 38, LOADING = 110;
  const diffHeight = (diff: Element | null) => !diff ? 0 : diff.querySelectorAll(".map-code-row").length * ROW || LOADING;
  const sections = () => [...host.querySelectorAll<HTMLElement>(".code-stream > [data-path]")];
  const height = (el: Element) => el.matches("[data-path]") ? HEAD + diffHeight(el.querySelector(".code-diff")) : el.matches(".code-diff") ? diffHeight(el) : 0;
  const top = (el: Element): number => {
    if (el.matches(".code-diff")) return top(el.closest("[data-path]")!) + HEAD;
    let at = 0;
    for (const section of sections()) { if (section === el) return at; at += height(section); }
    return 0;
  };
  const full = () => sections().reduce((sum, section) => sum + height(section), 0);
  const scrolls = new WeakMap<Element, number>();
  const clamp = (value: number) => Math.max(0, Math.min(value, full() - view));
  const proto = HTMLElement.prototype;
  const saved = ["offsetTop", "offsetHeight", "scrollTop", "clientHeight", "scrollHeight", "getBoundingClientRect"].map(name => [name, Object.getOwnPropertyDescriptor(proto, name)] as const);
  Object.defineProperty(proto, "offsetTop", { configurable: true, get(this: HTMLElement) { return this.matches("[data-path], .code-diff") ? top(this) : 0; } });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get(this: HTMLElement) { return height(this); } });
  Object.defineProperty(proto, "getBoundingClientRect", { configurable: true, value(this: HTMLElement) {
    const at = this.matches("[data-path], .code-diff") ? top(this) - (host.querySelector(".code-stream")?.scrollTop ?? 0) : 0;
    return { top: at, bottom: at + height(this), left: 0, right: 0, width: 0, height: height(this) };
  } });
  Object.defineProperty(proto, "clientHeight", { configurable: true, get(this: HTMLElement) { return this.matches(".code-stream") ? view : 0; } });
  Object.defineProperty(proto, "scrollHeight", { configurable: true, get(this: HTMLElement) { return this.matches(".code-stream") ? Math.max(view, full()) : 0; } });
  Object.defineProperty(proto, "scrollTop", { configurable: true,
    get(this: HTMLElement) { return scrolls.get(this) ?? 0; },
    set(this: HTMLElement, value: number) {
      const next = this.matches(".code-stream") ? clamp(value) : value;
      if (next === (scrolls.get(this) ?? 0)) return;
      scrolls.set(this, next);
      queueMicrotask(() => this.dispatchEvent(new Event("scroll")));
    } });
  const seen: Array<{ call: Seen; node: Element; last?: boolean }> = [];
  const sized: Array<{ call: () => void; nodes: Map<Element, number | undefined> }> = [];
  vi.stubGlobal("IntersectionObserver", class {
    call: Seen;
    constructor(call: Seen) { this.call = call; }
    observe(node: Element) { seen.push({ call: this.call, node }); }
    disconnect() { for (let i = seen.length - 1; i >= 0; i--) if (seen[i]!.call === this.call) seen.splice(i, 1); }
  });
  vi.stubGlobal("ResizeObserver", class {
    entry: { call: () => void; nodes: Map<Element, number | undefined> };
    constructor(call: () => void) { this.entry = { call, nodes: new Map() }; sized.push(this.entry); }
    observe(node: Element) { this.entry.nodes.set(node, undefined); }
    unobserve(node: Element) { this.entry.nodes.delete(node); }
    disconnect() { this.entry.nodes.clear(); sized.splice(sized.indexOf(this.entry), 1); }
  });
  // One frame: settle the scroll to the content, then tell the observers what changed.
  const frame = () => {
    let fired = false;
    const box = host.querySelector<HTMLElement>(".code-stream");
    if (box && scrolls.has(box)) scrolls.set(box, clamp(scrolls.get(box)!));
    const scrollTop = box ? box.scrollTop : 0;
    for (const entry of sized.slice()) {
      const changed = [...entry.nodes].filter(([node, last]) => node.isConnected && height(node) !== last).map(([node]) => node);
      if (!changed.length) continue;
      for (const node of changed) entry.nodes.set(node, height(node));
      fired = true;
      entry.call();
    }
    for (const entry of seen.slice()) {
      if (!entry.node.isConnected) continue;
      const at = top(entry.node) - (box ? box.scrollTop : scrollTop);
      const near = at < view * 2 && at + height(entry.node) > -view;
      if (near === entry.last) continue;
      entry.last = near;
      fired = true;
      entry.call([{ isIntersecting: near }]);
    }
    return fired;
  };
  const run = async () => {
    for (let quiet = 0, i = 0; quiet < 3 && i < 200; i++) {
      let fired = false;
      await act(async () => { fired = frame(); });
      await settle();
      quiet = fired ? 0 : quiet + 1;
    }
  };
  onTestFinished(() => { for (const [name, descriptor] of saved) { if (descriptor) Object.defineProperty(proto, name, descriptor); else Reflect.deleteProperty(proto, name); } });
  const place = (path: string) => {
    const box = host.querySelector<HTMLElement>(".code-stream")!;
    const section = host.querySelector<HTMLElement>(`.code-stream [data-path="${path}"]`)!;
    return { top: section.offsetTop - box.scrollTop, rows: section.querySelectorAll(".map-code-row").length };
  };
  return { run, place, view };
}

const rowsOf = async (url: string | URL | Request) => {
  const u = new URL(String(url), "http://x");
  if (!u.pathname.endsWith("/file")) return Response.json(u.pathname.endsWith("/flow") ? null : {});
  return Response.json({ lines: Array.from({ length: 25 }, (_, i) => ({ kind: "add", text: `${u.searchParams.get("path")} ${i}`, line: i + 1 })) });
};
const thirty = (): MapWorker[] => [{ id: "a", nick: "ALPHA", git: true, editedAt: 1, files: Array.from({ length: 30 }, (_, i) => ({ path: `f${String(i).padStart(2, "0")}.ts`, added: 25, removed: 0, stamp: "1" })) }];
const railFile = (path: string) => host.querySelector<HTMLElement>(`.code-rail-file[title="${path}"]`);

it("asks for the top file before the browser says what is in view, and only for that one", async () => {
  vi.mocked(fetch).mockImplementation(rowsOf);
  fakeLayout();
  await act(async () => root.render(createElement(CodePane, { botId: "first", threadId: "t1" })));
  await emit(thirty());
  for (let i = 0; i < 5; i++) await settle();
  expect(asked().flatMap(url => url.includes("/file?") ? [new URL(url, "http://x").searchParams.get("path")] : [])).toEqual(["f00.ts"]);
});

it("keeps a file picked in Files on top while the sections before it load", async () => {
  vi.mocked(fetch).mockImplementation(rowsOf);
  const layout = fakeLayout();
  await act(async () => root.render(createElement(CodePane, { botId: "pick", threadId: "t1" })));
  await emit(thirty());
  await layout.run();
  expect(layout.place("f15.ts").rows).toBe(0);
  await click(filesToggle());
  await click(railFile("f27.ts"));
  await layout.run();
  expect(layout.place("f27.ts")).toEqual({ top: 0, rows: 25 });
  expect(host.querySelector(".code-rail-file[aria-current]")?.getAttribute("title")).toBe("f27.ts");
  await click(railFile("f29.ts"));
  await layout.run();
  const last = layout.place("f29.ts");
  expect(last.rows).toBe(25);
  expect(last.top).toBeGreaterThanOrEqual(0);
  expect(last.top).toBeLessThan(layout.view - 38);
  // Once the person scrolls, the pick lets go: sections that load later do not pull the stream back.
  await click(railFile("f12.ts"));
  const box = host.querySelector<HTMLElement>(".code-stream")!;
  await act(async () => { box.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); box.scrollTop = 0; });
  await layout.run();
  expect(box.scrollTop).toBe(0);
});

it("scrolls back to the marked file when it is picked again, and lets go once the focus moves into the stream", async () => {
  vi.mocked(fetch).mockImplementation(rowsOf);
  const layout = fakeLayout();
  await act(async () => root.render(createElement(CodePane, { botId: "again", threadId: "t1" })));
  await emit(thirty());
  await click(filesToggle());
  await click(railFile("f05.ts"));
  await layout.run();
  const box = host.querySelector<HTMLElement>(".code-stream")!;
  await act(async () => { box.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); box.scrollTop += 200; });
  await layout.run();
  expect(layout.place("f05.ts").top).toBe(-200);
  expect(railFile("f05.ts")?.getAttribute("aria-current")).toBe("true");
  await click(railFile("f05.ts"));
  expect(layout.place("f05.ts").top).toBe(0);
  await act(async () => { box.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); box.scrollTop = 0; });
  await emit(thirty());
  expect(box.scrollTop).toBe(0);
});

it("keeps what is being read in place while the files above it load", async () => {
  vi.mocked(fetch).mockImplementation(rowsOf);
  vi.stubGlobal("CSS", { escape: CSS.escape, supports: () => false });
  const layout = fakeLayout();
  await act(async () => root.render(createElement(CodePane, { botId: "above", threadId: "t1" })));
  await emit(thirty());
  await click(filesToggle());
  await click(railFile("f20.ts"));
  // The file above is part in view when its diff lands, then the ones before it land out of view.
  const box = host.querySelector<HTMLElement>(".code-stream")!;
  await act(async () => { box.dispatchEvent(new WheelEvent("wheel", { bubbles: true })); box.scrollTop -= 100; });
  const before = layout.place("f20.ts").top;
  expect(before).toBe(100);
  await layout.run();
  expect(layout.place("f19.ts").rows).toBe(25);
  expect(layout.place("f18.ts").rows).toBe(25);
  expect(layout.place("f20.ts")).toEqual({ top: before, rows: 25 });
});

it("reads a file's diff again when the compared commit moves under it", async () => {
  let fork = "one";
  vi.mocked(fetch).mockImplementation(async url => {
    const u = new URL(String(url), "http://x");
    if (!u.pathname.endsWith("/file")) return Response.json(u.pathname.endsWith("/flow") ? null : {});
    return Response.json({ lines: [{ kind: "add", text: `against ${fork}`, line: 1 }] });
  });
  const at = (): MapWorker[] => [{ id: "a", nick: "ALPHA", git: true, editedAt: 1, files: [{ path: "a.ts", added: 1, removed: 0, stamp: fork }] }];
  await act(async () => root.render(createElement(CodePane, { botId: "fork", threadId: "t1" })));
  await emit(at());
  expect(host.querySelector(".code-diff")?.textContent).toContain("against one");
  fork = "two";
  await emit(at());
  expect(host.querySelector(".code-diff")?.textContent).toContain("against two");
});

it("lets Back close the helper picker without closing the pane", async () => {
  const layers: WindowEventMap["orbit:back-layer"][] = [];
  const record = (event: WindowEventMap["orbit:back-layer"]) => layers.push(event);
  window.addEventListener("orbit:back-layer", record);
  onTestFinished(() => window.removeEventListener("orbit:back-layer", record));
  await show();
  await click(host.querySelector<HTMLElement>(".code-pick"));
  const layer = layers.at(-1)?.detail;
  expect(layer?.close).toBeTypeOf("function");
  await act(async () => layer!.close!());
  expect(document.querySelector(".code-pop")).toBeNull();
  expect(document.activeElement).toBe(host.querySelector(".code-pick"));
});

it("scrolls a long helper picker inside the window", async () => {
  await show();
  await emit(Array.from({ length: 40 }, (_, i) => ({ ...workers[0], id: `w${i}`, nick: `HELPER-${i}` })));
  await click(host.querySelector<HTMLElement>(".code-pick"));
  const menu = document.querySelector<HTMLElement>(".code-pop")!;
  expect(menu.className).toContain("overflow-y-auto");
  expect(menu.style.maxHeight).toBe(`calc(100dvh - ${parseFloat(menu.style.top) + 8}px)`);
  if (!PLAYWRIGHT) return;
  const tab = await paint(`<style>${readFileSync("src/components/CodePane.css", "utf8")}</style>${menu.outerHTML}`, { viewport: { width: 900, height: 500 } });
  await tab.goto("http://wink.test/");
  const last = tab.locator("button").last();
  const seen = () => last.evaluate((row: Element) => row.getBoundingClientRect().bottom <= innerHeight - 8);
  expect(await seen()).toBe(false);
  await tab.locator("button").first().hover();
  await tab.mouse.wheel(0, 5_000);
  await expect.poll(seen).toBe(true);
});

it("keeps diff stat counts in the mono font", () => {
  expect(readFileSync("src/components/CodePane.css", "utf8")).toMatch(/\.code-add, \.code-remove \{[^}]*var\(--font-mono/);
});

const unread = ({ id, nick }: MapWorker): MapWorker => ({ id, nick, git: false, editedAt: 0, files: [], reading: true });

it("puts nobody on top until it is known who wrote last, and keeps the open list of names", async () => {
  const [alpha, beta] = workers as [MapWorker, MapWorker];
  await act(async () => root.render(createElement(CodePane, { botId: "names", threadId: "t1" })));
  await emit([unread(beta), unread(alpha)], true);
  await click(host.querySelector<HTMLElement>(".code-pick"));
  const names = () => [...document.querySelectorAll(".code-pick-row b")].map(({ textContent }) => textContent);
  for (const rows of [[unread(beta), alpha], [beta, alpha]]) {
    await emit(rows, true);
    expect(host.querySelector(".code-pick")?.textContent).toBe("Worker");
    expect(host.querySelector(".code-pick i")).toBeNull();
    expect(host.querySelector(".code-stream")?.textContent).toBe("Loading changes");
    expect(names()).toEqual(["BETA", "ALPHA"]);
  }
  expect(asked()).toEqual([]);
  await emit([beta, alpha]);
  expect(host.querySelector(".code-pick")?.textContent).toBe("ALPHA");
  expect(host.querySelector(".code-stream")?.textContent).toContain("const edited = true;");
  expect(names()).toEqual(["BETA", "ALPHA"]);
});

it("leaves a helper picked while the others are read on top, with its files", async () => {
  const [alpha, beta] = workers as [MapWorker, MapWorker];
  await act(async () => root.render(createElement(CodePane, { botId: "picks", threadId: "t1" })));
  await emit([unread(alpha), beta], true);
  await click(host.querySelector<HTMLElement>(".code-pick"));
  await click(document.querySelector<HTMLElement>('[data-list-press="b"]'));
  expect(host.querySelector(".code-stream")?.textContent).toContain("const edited = true;");
  await emit([alpha, beta]);
  expect(host.querySelector(".code-pick")?.textContent).toBe("BETA");
});

it("keeps a row as it last was while a restarted Wink reads it again", async () => {
  await show();
  await emit(workers.map(unread), true);
  expect(host.querySelector(".code-pick")?.textContent).toBe("ALPHA");
  expect(host.querySelector(".code-stream")?.textContent).toContain("const edited = true;");
});

it("keeps the last visit's changes on screen until the whole answer is there", async () => {
  const at = (active: boolean) => act(async () => root.render(createElement(CodePane, { botId: "back", threadId: "t1", active })));
  const [own, helper] = [{ ...workers[0]!, id: "back-own" }, { ...workers[1]!, id: "back-helper" }];
  await at(true);
  await emit([helper, own]);
  const file = host.querySelector('[data-path="src/a.ts"]')!;
  await at(false);
  await at(true);
  await emit([helper], true);
  expect(host.querySelector(".code-pick")?.textContent).toBe("ALPHA");
  expect(file.isConnected).toBe(true);
  await emit([helper, { ...own, editedAt: 3, files: [...own.files, { path: "new.ts", added: 1, removed: 0 }] }]);
  expect(file.isConnected).toBe(true);
  expect(host.querySelector('[data-path="new.ts"]')).not.toBeNull();
});

it("lets the first live answer choose the helper, and shows another project nothing from this one", async () => {
  const at = (project: string) => act(async () => root.render(createElement(CodePane, { botId: "live", threadId: "t1", project })));
  const leave = async () => { await act(async () => root.unmount()); root = createRoot(host); };
  const pane = () => host.querySelector(".code-pane")!;
  await at("C:/Lake");
  await emit([{ ...workers[0], id: "live-a" }]);
  expect(pane().getAttribute("aria-busy")).toBeNull();
  await leave();
  await at("C:/Hills");
  expect(host.querySelector(".code-stream")).toBeNull();
  await leave();
  await at("C:/Lake");
  expect(pane().textContent).toContain("ALPHA");
  expect(pane().getAttribute("aria-busy")).toBe("true");
  await emit([{ ...workers[0], id: "live-a" }, { ...workers[1], id: "live-b", editedAt: 9 }]);
  expect(host.querySelector(".code-bar")?.textContent).toContain("BETA");
  expect(pane().getAttribute("aria-busy")).toBeNull();
  await emit([{ ...workers[0], id: "live-a", editedAt: 10 }, { ...workers[1], id: "live-b", editedAt: 9 }]);
  expect(host.querySelector(".code-bar")?.textContent).toContain("BETA");
});

it.each(["merged", "closed"])("follows a new branch after the previous pull request was %s", async state => {
  const answer = vi.mocked(fetch).getMockImplementation()!;
  let next = false;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (!String(url).includes("/flow?")) return answer(url, init);
    return Response.json(next ? flow : { ...flow, branch: "first", commits: [], pr: { ...flow.pr, number: 6, state } });
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  await act(async () => root.render(createElement(CodePane, { botId: `next-${state}` })));
  await act(async () => { stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ workers }) })); });
  if (state === "closed") expect(host.querySelector(".code-pr")).toBeNull();
  else expect(host.querySelector(".code-pr")?.textContent).toContain("#6");
  next = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(host.querySelector(".code-pr")?.textContent).toContain("#7");
  await act(async () => { filesToggle()!.click(); });
  expect(host.querySelector(".code-commits")?.textContent).toContain("Add the code view");
});

it("drops the last visit's pull request when it can't be read any more", async () => {
  const at = () => act(async () => root.render(createElement(CodePane, { botId: "flows", threadId: "t1" })));
  const pr = () => host.querySelector(".code-pr")?.textContent ?? "";
  await at();
  await emit([{ ...workers[0], id: "flow-a" }]);
  expect(pr()).toBe("#7Passing");
  await act(async () => root.unmount());
  root = createRoot(host);
  vi.mocked(fetch).mockImplementation(async url => Response.json(null, { status: String(url).includes("/flow?") ? 503 : 200 }));
  await at();
  expect(pr()).toBe("#7");
  await emit([{ ...workers[0], id: "flow-a" }]);
  expect(pr()).toBe("");
});

it("says how the checks stood only from an answer of this visit, never from a kept one", async () => {
  const at = (active = true) => act(async () => root.render(createElement(CodePane, { botId: "unread", threadId: "t1", active })));
  const helper = [{ ...workers[0], id: "unread-a" }];
  const pr = () => { const badge = host.querySelector<HTMLElement>(".code-pr"); return [badge?.querySelector(".code-pr-number")?.textContent, badge?.dataset.ci]; };
  let answer!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation(async url => {
    if (!String(url).includes("/flow?")) return Response.json(null);
    return String(url).includes("cached=1") ? Response.json(flow) : new Promise<Response>(done => { answer = done; });
  });
  const say = async (response: Response) => { await act(async () => answer(response)); await settle(); };
  await at();
  await emit(helper);
  expect(pr(), "the server's saved answer").toEqual(["#7", undefined]);
  await say(Response.json(flow));
  expect(pr()).toEqual(["#7", "pass"]);
  await act(async () => stream.onerror?.());
  expect(pr(), "the link is down").toEqual(["#7", undefined]);
  await emit(helper);
  await say(Response.json({ error: "down" }, { status: 503 }));
  await act(async () => root.unmount());
  root = createRoot(host);
  await at();
  expect(pr(), "before the first connection").toEqual(["#7", undefined]);
  await emit(helper);
  expect(pr(), "while the read is on its way").toEqual(["#7", undefined]);
  await say(Response.json({ ...flow, pr: { ...flow.pr, checks: [{ name: "ci", state: "fail" }] } }));
  expect(pr()).toEqual(["#7", "fail"]);
  await at(false);
  await at();
  await emit(helper);
  expect(pr(), "back on the tab").toEqual(["#7", undefined]);
});

it("says no checks passed once they can't be read", async () => {
  const at = (active: boolean) => act(async () => root.render(createElement(CodePane, { botId: "checks", threadId: "t1", active })));
  const pr = () => host.querySelector(".code-pr")?.textContent ?? "";
  await at(true);
  await emit([{ ...workers[0], id: "check-a" }]);
  expect(pr()).toBe("#7Passing");
  await at(false);
  vi.mocked(fetch).mockImplementation(async url => Response.json(null, { status: String(url).includes("/flow?") ? 503 : 200 }));
  await at(true);
  await emit([{ ...workers[0], id: "check-a" }]);
  expect(pr()).toContain("#7");
  expect(pr()).not.toContain("Passing");
});

it("draws nothing again for the same props or the same answer, and no diff when the pane widens", async () => {
  const at = (maximized: boolean) => act(async () => root.render(createElement(CodePane, { botId: "still", threadId: "t1", maximized })));
  await at(false);
  await emit();
  // React draws a component once more before it sees that a state stayed the same
  await emit();
  const drawn = vi.spyOn(i18n, "useI18n");
  const diffs = vi.spyOn(highlight, "useMapTokens");
  await at(false);
  await emit();
  expect(drawn).not.toHaveBeenCalled();
  await at(true);
  expect(drawn).toHaveBeenCalled();
  expect(diffs).not.toHaveBeenCalled();
});

it("reopens on the helper shown last, and asks for files only once its stream has answered", async () => {
  const at = () => act(async () => root.render(createElement(CodePane, { botId: "reopen", threadId: "t1" })));
  await at();
  await emit();
  await act(async () => root.unmount());
  root = createRoot(host);
  vi.mocked(fetch).mockClear();
  await at();
  await settle();
  expect(host.querySelectorAll(".code-stream-file")).toHaveLength(2);
  expect(host.querySelector(".code-stream")?.textContent).toContain("const edited = true;");
  expect(asked()).toEqual([]);
  await emit();
  expect(asked().filter(url => url.includes("/file?"))).toEqual([]);
  expect(asked().filter(url => url.includes("/flow?"))).toHaveLength(2);
});
