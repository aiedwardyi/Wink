// @vitest-environment happy-dom
import { act, createElement } from "react";
import { readFileSync } from "node:fs";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { MapWorker } from "../../shared/map-pane";
import { CodePane } from "./CodePane";
import { applyLocale } from "@/lib/i18n";
import { closeShow, closeTab, paneTabs, tabKey } from "@/lib/show-pane";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
// The server knows a helper only while a stream that has sent a snapshot is open.
let streamed = false;
class Live { onmessage?: (event: MessageEvent<string>) => void; onerror?: () => void; close() { streamed = false; } }
let stream = new Live();
const workers: MapWorker[] = [
  { id: "a", nick: "ALPHA", git: true, editedAt: 2, path: "src/a.ts", files: [{ path: "src/a.ts", added: 2, removed: 1 }, { path: "b.ts", added: 1, removed: 0 }] },
  { id: "b", nick: "BETA", git: true, editedAt: 1, path: "b.ts", files: [{ path: "b.ts", added: 3, removed: 0 }] },
];
const repo = { name: "wink", paths: ["README.md", "b.ts", "src/a.ts", "src/lib/c.ts", "server/x.ts"] };
const flow = { branch: "feat", total: 1, pushed: 1, commits: [{ sha: "abc1234def", subject: "Add the code view", at: Date.now() - 120_000 }],
  pr: { number: 7, url: "https://github.com/o/r/pull/7", title: "Add the code view", into: "main", state: "open", checks: [{ name: "ci", state: "pass" }], reviews: [], decision: null, threads: 0 } };
const asked = () => vi.mocked(fetch).mock.calls.map(([url]) => decodeURIComponent(String(url)));
const settle = () => act(async () => { await new Promise(done => setTimeout(done, 0)); });
const emit = async (items: MapWorker[] = workers) => { streamed = true; await act(async () => { stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ workers: items }) })); }); await settle(); };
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
  vi.stubGlobal("Worker", class { postMessage() {} terminate() {} });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = String(url);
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
  applyLocale("en");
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
  await act(async () => { applyLocale("ko"); root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })); });
  await emit([]);
  expect(host.textContent).toBe("아직 작업자가 없어요" + "작업자가 시작되거나 봇이 파일을 고치면 여기에 보여요");
  await emit([{ ...workers[0], files: [] }]);
  expect(host.querySelector(".code-stream")?.textContent).toBe("아직 바뀐 내용이 없어요");
  await emit([{ ...workers[0], git: false, files: [] }]);
  expect(host.querySelector(".code-stream")?.textContent).toBe("Git 폴더가 아니에요");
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

it("keeps diff stat counts in the mono font", () => {
  expect(readFileSync("src/components/CodePane.css", "utf8")).toMatch(/\.code-add, \.code-remove \{[^}]*var\(--font-mono/);
});
