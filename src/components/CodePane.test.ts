// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MapWorker } from "../../shared/map-pane";
import { CodePane } from "./CodePane";
import { applyLocale } from "@/lib/i18n";
import { closeShow, closeTab, paneTabs, tabKey } from "@/lib/show-pane";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let host: HTMLDivElement;
class Live { onmessage?: (event: MessageEvent<string>) => void; close() {} }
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
const emit = async (items: MapWorker[] = workers) => { await act(async () => { stream.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ workers: items }) })); }); await settle(); };
const click = async (el: HTMLElement | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { el?.click(); }); await settle(); };
const named = (selector: string, text: string) => [...host.querySelectorAll<HTMLElement>(selector)].find(el => el.textContent === text);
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
  vi.stubGlobal("EventSource", vi.fn(function () { stream = new Live(); return stream; }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("Worker", class { postMessage() {} terminate() {} });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const path = String(url);
    if (path.includes("/repo?")) return Response.json(repo);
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
  expect(host.textContent).toBe("No helpers yet");
  await emit([{ ...workers[0], files: [] }]);
  expect(host.querySelector(".code-stream")?.textContent).toBe("No changes yet");
  await emit([{ ...workers[0], git: false, files: [] }]);
  expect(host.querySelector(".code-stream")?.textContent).toBe("Not a git folder");
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => { applyLocale("ko"); root.render(createElement(CodePane, { botId: "bot", threadId: "t1" })); });
  await emit([]);
  expect(host.textContent).toBe("아직 작업자가 없어요");
  await emit([{ ...workers[0], files: [] }]);
  expect(host.querySelector(".code-stream")?.textContent).toBe("아직 바뀐 내용이 없어요");
  await emit([{ ...workers[0], git: false, files: [] }]);
  expect(host.querySelector(".code-stream")?.textContent).toBe("Git 폴더가 아니에요");
});

it("streams the latest helper's diffs beside its changed files, PR and commits", async () => {
  await show();
  expect(host.querySelector(".code-pick")?.textContent).toBe("ALPHA");
  expect([...host.querySelectorAll(".code-stream-file")].map(file => file.getAttribute("data-path"))).toEqual(["src/a.ts", "b.ts"]);
  expect(host.querySelector(".code-stream")?.textContent).toContain("const edited = true;");
  expect([...host.querySelectorAll(".code-rail-file .code-name")].map(name => name.textContent)).toEqual(["a.ts", "b.ts"]);
  expect(host.querySelector('.code-rail-file[title="b.ts"] .code-rail-clash')?.getAttribute("title")).toBe("BETA changed this file too");
  expect(host.querySelector(".code-pr")?.textContent).toBe("#7Passing");
  expect(host.querySelector(".code-commit-meta")?.textContent).toBe("abc1234 · 2m ago");
  await click(named(".code-commit", "Add the code view" + "abc1234 · 2m ago"));
  expect(asked()).toContain("/api/bots/bot/map/commit?worker=a&sha=abc1234def");
  expect([...host.querySelectorAll(".code-stream-file")].map(file => file.getAttribute("data-path"))).toEqual(["src/a.ts"]);
  expect(asked()).toContain("/api/bots/bot/map/file?worker=a&path=src/a.ts&sha=abc1234def");
  await click(host.querySelector<HTMLElement>(".code-toggle"));
  expect(host.querySelector(".code-rail")).toBeNull();
  expect(host.querySelector(".code-toggle")?.getAttribute("aria-pressed")).toBe("false");
});

it("switches the rail to All files, filters the tree and opens a tapped file as a file tab", async () => {
  await show();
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
