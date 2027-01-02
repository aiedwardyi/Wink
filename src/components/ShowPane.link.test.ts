// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { closeShow, closeTab, linkedFileSrc, paneTabs, showItem, tabKey, type ShowItem } from "@/lib/show-pane";
import { notePageIn } from "@/lib/use-when-back";
import { ChatMarkdown } from "./ChatMarkdown";
import { ShowPane } from "./ShowPane";

const link = {
  up: true,
  set(up: boolean) { link.up = up; notePageIn(up); },
};
vi.mock("./ShowPdf", async () => {
  const { useEffect } = await import("react");
  return { default: ({ src, onReady, onFail }: { src: string; onReady: () => void; onFail: () => void }) => {
    useEffect(() => void fetch(src).then(onReady, onFail), []);
    return createElement("div", { className: "show-pdf" });
  } };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
let answers: Array<() => void>;
let reads: number;

beforeEach(() => {
  answers = [];
  reads = 0;
  vi.stubGlobal("EventSource", class { close() {} });
  vi.stubGlobal("fetch", vi.fn((url: string) => {
    if (!url.includes("linked-file")) return Promise.resolve(Response.json([]));
    reads++;
    return link.up ? Promise.resolve(Object.defineProperty(new Response("words", { headers: { "x-file-mark": "1-5" } }), "url", { value: "about:blank" })) : new Promise((_, fail) => answers.push(() => fail(new TypeError("offline"))));
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  closeShow();
  for (const tab of paneTabs("t1")) closeTab("t1", tabKey(tab), null);
  link.set(true);
  vi.unstubAllGlobals();
});

const banner = () => host.querySelector(".show-stage .verify-watch-banner")?.textContent ?? "";
const fail = () => act(async () => { for (const answer of answers.splice(0)) answer(); });
const open = async (path: string, kind: ShowItem["kind"]) => {
  const item = { threadId: "t1", path, kind };
  await act(async () => showItem(item));
  await act(async () => root.render(createElement(ShowPane, { item, source: { threadId: "t1", messages: [], hasMore: false }, hidden: false })));
};
const shows: Array<[ShowItem["kind"], string, string]> = [["text", "C:\\w\\plan.md", "pre"], ["page", "C:\\w\\site.html", "iframe"], ["pdf", "C:\\w\\bill.pdf", ".show-pdf"], ["image", "C:\\w\\a.png", "img"]];

it.each(shows)("shows a %s opened while the link was down once it is back", async (kind, path, part) => {
  link.set(false);
  await open(path, kind);
  if (kind === "image") await act(async () => host.querySelector("img")!.dispatchEvent(new Event("error")));
  else await fail();
  expect(banner()).toContain("Could not show this file");
  await act(async () => link.set(true));
  expect(banner()).toBe("");
  expect(host.querySelector(`.show-stage ${part}`)).not.toBeNull();
});

it("shows it also when the old question fails only after the link is back, and asks once", async () => {
  link.set(false);
  await open("C:\\w\\plan.md", "text");
  await act(async () => link.set(true));
  await fail();
  expect(host.querySelector(".show-stage pre")?.textContent).toBe("words");
  expect(reads).toBe(2);
});

it("leaves a file that shows alone when the link comes back", async () => {
  await open("C:\\w\\plan.md", "text");
  const pre = host.querySelector(".show-stage pre");
  await act(async () => link.set(false));
  await act(async () => link.set(true));
  expect(host.querySelector(".show-stage pre")).toBe(pre);
  expect(reads).toBe(1);
});

it("opens the last of two links tapped on a phone while the PC was away, once it is back", async () => {
  link.set(false);
  await act(async () => root.render(createElement(ChatMarkdown, { text: "[a](C:\\w\\a.md) and [b](C:\\w\\b.md)", baseDir: "C:\\w", threadId: "t1", row: "m1" })));
  await fail();
  for (const button of host.querySelectorAll("button")) await act(async () => button.click());
  await act(async () => link.set(true));
  expect(paneTabs("t1").map((tab) => (tab as ShowItem).path)).toEqual(["C:\\w\\b.md"]);
});

it("asks no second time for a file it could not show with the link up", async () => {
  vi.mocked(fetch).mockImplementation(async () => { reads++; return new Response(null, { status: 403 }); });
  await open("C:\\w\\plan.md", "text");
  expect(banner()).toContain("Could not show this file");
  const asked = reads;
  await act(async () => {});
  expect(reads).toBe(asked);
});

it.each(["its tab closed", "the pane shut"])("a link to a line leaves nothing for the next link without one: %s before it loaded", async (how) => {
  const item = { threadId: "t1", path: "C:\\w\\long.md", kind: "text" } as const;
  const text = "line\n".repeat(200);
  let up = false;
  vi.mocked(fetch).mockImplementation(async (url) => !String(url).includes("linked-file") ? Response.json([]) : up ? new Response(text) : new Promise<Response>(() => {}));
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
    return new DOMRect(0, (text.slice(0, this.startOffset).split("\n").length - 1) * 20, 0, 20);
  });
  const show = async (next: ShowItem) => {
    await act(async () => showItem(next));
    await act(async () => root.render(createElement(ShowPane, { item: next, source: { threadId: "t1", messages: [], hasMore: false }, hidden: false })));
  };
  await show({ ...item, src: linkedFileSrc("t1", `${item.path}:120`) });
  await act(async () => {
    if (how === "the pane shut") closeShow();
    else closeTab("t1", tabKey(item), null);
    root.render(null);
  });
  up = true;
  await show(item);
  expect(host.querySelector(".show-stage pre")!.textContent).toBe(text);
  expect(host.querySelector(".show-stage pre")!.scrollTop).toBe(0);
});
