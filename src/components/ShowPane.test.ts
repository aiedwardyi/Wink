// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Window as DomWindow } from "happy-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { VerifyCardData } from "../../shared/live-verify";
import { applyLocale, translate } from "@/lib/i18n";
import { noteMemoryFrame } from "@/lib/memory-clean-events";
import { SWIPE_MOTION_MS, SWIPE_SPRING } from "@/lib/phone-swipe";
import { useRightSlot, type SlotPanel } from "@/lib/right-slot";
import { closeShow, closeTab, onTab, paneTabs, showCheck, showFolders, showItem, showMap, showMedia, showTimeline, showWorkers, tabKey, togglePane, useCheckThread, useShowItem, useTimelineThread, type ShowItem } from "@/lib/show-pane";
import { LIGHT_SKIN_IDS, SKIN_IDS } from "@/lib/skins";
import { closeVerifyWatch, openVerifyWatch, togglePaneTool, toggleVerifyWatch, useVerifyWatch } from "@/lib/verify-watch";
import { linkedFileGrant, PC_HOLDER } from "../../server/linked-files";
import { applyPicks, parseTimeline } from "../../server/picks";
import { botFiles, linkedFetch } from "../../server/testing/linked-fetch";
import { setTestTime } from "../../server/testing/test-time";
import { ShowPane, warmPaneTools } from "./ShowPane";
import { paint, PLAYWRIGHT } from "./paint.test-dom";
import { buildPeopleRoster, useShareWorkers, type PeopleRoster, type WorkerSource } from "./WorkerRows";
import type { Translate } from "@/lib/i18n";

// Track the roster identity handed to the memoized People page.
const seenRosters = vi.hoisted<unknown[]>(() => []);
vi.mock("./WorkerRows", async (importOriginal) => {
  const mod = await importOriginal<typeof import("./WorkerRows")>();
  const React = await import("react");
  const Seen = (props: { roster: PeopleRoster; maximized: boolean }) => {
    seenRosters.push(props.roster);
    return React.createElement(mod.PeoplePage, props);
  };
  return { ...mod, PeoplePage: Seen };
});
const fakeT: Translate = (key) => key;

const pdf = vi.hoisted(() => ({ pages: [] as number[], broken: [] as number[], params: undefined as unknown, gate: Promise.resolve() }));
vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: (params: unknown) => (pdf.params = params, {
    promise: pdf.gate.then(() => ({
      numPages: 8,
      getPage: async (n: number) => {
        pdf.pages.push(n);
        if (pdf.broken.includes(n)) throw new Error("bad page");
        return { getViewport: ({ scale }: { scale: number }) => ({ width: 960 * scale, height: 540 * scale }), render: () => ({ promise: Promise.resolve(), cancel() {} }) };
      },
      destroy() {},
    })),
    destroy() {},
  }),
}));
vi.mock("pdfjs-dist/build/pdf.worker.min.mjs?url", () => ({ default: "/pdf.worker.min.mjs" }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card: VerifyCardData = { v: 1, runId: "run-1", owner: "bot", site: "luna/index.html", status: "completed", mode: "auto", decisionNonce: "n", offeredAt: Date.now(), startedAt: Date.now(), live: true, replay: [] };
const item = (path: string, kind: ShowItem["kind"]): ShowItem => ({ threadId: "t1", path, kind });
const src = (path: string) => `/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`;
let root: Root;
let host: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("EventSource", class { close() {} });
  pdf.pages = [];
  pdf.broken = [];
  pdf.gate = Promise.resolve();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const response = new Response(null, { status: url.includes("linked-file") ? 206 : 404 });
    Object.defineProperty(response, "url", { value: url });
    return response;
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); closeShow(); closeVerifyWatch(); for (const tab of paneTabs("t1")) closeTab("t1", tabKey(tab), null); applyLocale("en"); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const render = (props: Parameters<typeof ShowPane>[0]) => act(async () => root.render(createElement(ShowPane, props)));
const until = async (done: () => boolean | undefined) => {
  for (let i = 0; i < 200 && !done(); i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); });
};
/** Answers the pane's next ask for a page; the end of the address before it goes by. */
const answerPage = (response: Response) => vi.mocked(fetch).mockImplementation(async (url) => String(url).includes("wink-end") ? new Response(null, { status: 204 }) : response);
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);

it("puts the desktop pane toggle after Maximize in the pane header", async () => {
  const shown = item("C:\\w\\a.png", "image");
  await act(async () => showItem(shown));
  await render({ item: shown, source: { threadId: "t1", messages: [] }, hidden: false });
  const head = host.querySelector(".show-pane-head")!;
  const toggle = head.querySelector<HTMLButtonElement>("[data-show-pane-button]");
  expect(toggle).not.toBeNull();
  expect(toggle?.previousElementSibling?.getAttribute("aria-label")).toBe("Maximize");
  expect(toggle?.getAttribute("aria-pressed")).toBe("true");
  await act(async () => toggle?.click());
  expect(host.querySelector("[data-show-pane-button]")?.getAttribute("aria-pressed")).toBe("false");
});

it("keeps the page in place with its pictures, scripts and next page for hours, only while its pane is open", async () => {
  // happy-dom can load a frame without going through the window's fetch.
  const settings = (window as unknown as DomWindow).happyDOM.settings;
  const disabled = settings.disableIframePageLoading;
  settings.disableIframePageLoading = true;
  const start = Date.UTC(2030, 0, 1);
  vi.useFakeTimers({ now: start, toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  onTestFinished(() => { vi.useRealTimers(); settings.disableIframePageLoading = disabled; });
  setTestTime(start);

  const assets = { "logo.png": "pixels", "app.js": "window.ready = true;", "next.html": "<p>next</p>" };
  const dir = botFiles({
    "index.html": "<img src=\"logo.png\"><script src=\"app.js\"></script><a href=\"next.html\">Next</a>",
    "idle.html": "<p>idle</p>",
    ...assets,
  });
  const file = join(dir, "index.html");
  const idle = join(dir, "idle.html");
  const text = `[page](<${file}>) [idle](<${idle}>)`;
  const app = linkedFetch(dir, text);
  const page = linkedFetch(dir, text, { bearerOk: false, who: { from: "page" } });
  const valid = (url: string) => linkedFileGrant("GET", new URL(url).pathname, (holder) => holder === PC_HOLDER);
  const load = async (url: string) => {
    const res = await page(url, { headers: { "sec-fetch-dest": "iframe" } });
    expect([res.status, valid(url)]).toEqual([200, true]);
  };
  const dead = async (url: string) => {
    expect([valid(url), (await page(url)).status]).toEqual([false, 404]);
  };
  const old = (await app(src(idle), { headers: { Range: "bytes=0-0" } })).url;
  await load(old);

  const pending: Promise<Response>[] = [];
  vi.mocked(fetch).mockImplementation((url, init) => {
    const reply = app(url, init);
    pending.push(reply);
    return reply;
  });
  const drain = async () => {
    while (pending.length) await Promise.all(pending.splice(0));
  };
  await render({ item: item(file, "page"), hidden: false });
  await act(drain);
  const frame = host.querySelector("iframe")!;
  expect(frame).not.toBeNull();
  const address = frame.src;
  await load(address);
  await act(async () => { frame.dispatchEvent(new Event("load")); await drain(); });
  const changed = vi.fn();
  const watch = new MutationObserver(changed);
  watch.observe(frame, { attributes: true, attributeFilter: ["src"] });
  onTestFinished(() => watch.disconnect());

  for (let minute = 1; minute <= 121; minute++) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
      setTestTime(start + minute * 60_000);
      await drain();
    });
    if (minute === 61) await dead(old);
  }

  expect(host.querySelector("iframe")).toBe(frame);
  expect(frame.src).toBe(address);
  expect(changed).not.toHaveBeenCalled();
  for (const [name, body] of Object.entries(assets)) {
    const url = new URL(name, address).href;
    const allowed = valid(url);
    const res = await page(url);
    expect.soft([allowed, res.status, await res.text()], name).toEqual([true, 200, expect.stringContaining(body)]);
  }

  await act(async () => root.render(null));
  await drain();
  await dead(address);
  await dead(new URL("logo.png", address).href);
});

it("fits an image in the pane", async () => {
  await render({ item: item("C:\\w\\signups.png", "image"), hidden: false });
  const img = host.querySelector("img")!;
  expect(img.getAttribute("src")).toBe(src("C:\\w\\signups.png"));
  expect(host.querySelector(".show-frame-name")?.textContent).toBe("signups.png");
});

it.each(["", "&sha=0123456"])("refreshes a reopened drawing only for a live file (%s)", async (pin) => {
  const file = { ...item("lake.svg", "image"), src: "/api/bots/b/map/raw?worker=w&path=lake.svg" + pin };
  await act(async () => showItem(file));
  await render({ item: file, hidden: false });
  const image = () => host.querySelector(".show-stage img")!.getAttribute("src");
  const before = image();
  await act(async () => showItem(file));
  expect(image() === before).toBe(Boolean(pin));
  if (pin) expect(image()).toBe(file.src);
});

it("shows a text file as text", async () => {
  vi.mocked(fetch).mockResolvedValue(new Response("test4\n<b>line two</b>", { status: 200 }));
  await render({ item: item("C:\\w\\test.txt", "text"), hidden: false });
  await until(() => Boolean(host.querySelector(".show-stage[data-ready] pre")));
  const pre = host.querySelector(".show-stage[data-ready] pre")!;
  expect(pre.textContent).toBe("test4\n<b>line two</b>");
  expect(pre.children).toHaveLength(0);
  expect(fetch).toHaveBeenCalledWith(src("C:\\w\\test.txt"));
  expect(host.querySelector(".show-frame")!.getAttribute("data-kind")).toBe("text");
  expect(host.querySelector(".show-frame-name")?.textContent).toBe("test.txt");
});

it("shows a text file saved by Korean Excel with the right letters", async () => {
  vi.mocked(fetch).mockResolvedValue(new Response(new Uint8Array([0xc0, 0xcc, 0xb8, 0xa7, 0x2c, 0xb1, 0xdd, 0xbe, 0xd7]), { status: 200 }));
  await render({ item: item("C:\\w\\sales.csv", "text"), hidden: false });
  await until(() => Boolean(host.querySelector(".show-stage[data-ready] pre")));
  expect(host.querySelector(".show-stage[data-ready] pre")!.textContent).toBe("이름,금액");
});

it.each([undefined, "/api/bots/b/map/raw?worker=w&path=plan.txt"])("refreshes a text file on explicit reopen, while tab selection keeps its view (%s)", async (url) => {
  const file = { ...item("plan.txt", "text"), src: url };
  const view = { item: file, source, hidden: false };
  let disk = "first version";
  const read = vi.fn(() => new Response(disk));
  vi.mocked(fetch).mockImplementation(async path => path === (url ?? src(file.path)) ? read() : Response.json([]));
  await act(async () => showItem(file));
  await render(view);
  const pre = host.querySelector("pre")!;
  expect(pre.textContent).toBe("first version");
  disk = "second version";
  await act(async () => showMedia("t1"));
  await render({ ...view, media: true });
  await act(async () => tab("plan.txt").click());
  await render(view);
  expect(host.querySelector("pre")).toBe(pre);
  expect(read).toHaveBeenCalledTimes(1);
  if (url) {
    await act(async () => showMedia("t1"));
    await render({ ...view, media: true });
  }
  await act(async () => showItem(file));
  await render(view);
  expect(host.querySelector("pre")?.textContent).toBe("second version");
  expect(read).toHaveBeenCalledTimes(2);
  expect(paneTabs("t1")).toHaveLength(2);
});

/** The pane's open lines, which a test speaks through. */
class Line {
  static open: Line[] = [];
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  readyState = 1;
  constructor(readonly url: string) { Line.open.push(this); }
  close() { Line.open = Line.open.filter((line) => line !== this); }
  static tell = (mark: string | null) => act(async () => { for (const line of Line.open) line.onmessage?.({ data: JSON.stringify(mark) }); });
}

/** A text file on the PC, open in the pane. */
async function openText(first: string, file: ShowItem = item("C:\\w\\plan.md", "text")) {
  Line.open = [];
  vi.stubGlobal("EventSource", Line);
  const disk = { text: first as string | null, mark: "1-1", reads: 0 };
  vi.mocked(fetch).mockImplementation(async (url) => {
    if (String(url) !== (file.src ?? src(file.path))) return Response.json([]);
    disk.reads++;
    return disk.text === null ? Response.json({ error: "not found" }, { status: 404, headers: { "x-file-gone": "1" } }) : new Response(disk.text, { headers: { "x-file-mark": disk.mark } });
  });
  await act(async () => showItem(file));
  await render({ item: file, source, hidden: false });
  await until(() => Boolean(host.querySelector("pre")));
  const change = async (text: string | null, mark: string | null) => {
    Object.assign(disk, { text, mark });
    await Line.tell(mark);
  };
  return { disk, change };
}

it.each([undefined, "/api/bots/b/map/raw?worker=w&path=plan.md"])("shows the new text of an open file by itself, with what was marked still marked (%s)", async (url) => {
  const { disk, change } = await openText("one\ntwo\nthree\n", { ...item("C:\\w\\plan.md", "text"), src: url });
  expect(Line.open.map((line) => line.url)).toEqual([url ?? src("C:\\w\\plan.md")]);
  await Line.tell("1-1");
  expect(disk.reads).toBe(1);
  const pre = host.querySelector("pre")!;
  onTestFinished(() => getSelection()!.removeAllRanges());
  getSelection()!.setBaseAndExtent(pre.firstChild!, 4, pre.firstChild!, 7);
  expect(String(getSelection())).toBe("two");
  await change("zero\none\ntwo\nthree\nfour\n", "2-2");
  expect(pre.textContent).toBe("zero\none\ntwo\nthree\nfour\n");
  expect(String(getSelection())).toBe("two");
  expect(disk.reads).toBe(2);
  expect(host.querySelector("pre")).toBe(pre);
});

it.each([["en", "plan.md is empty."], ["ko", "plan.md 파일이 비어 있어요."]] as const)("names an empty text file in %s and shows new content when it arrives", async (locale, message) => {
  applyLocale(locale);
  const { change } = await openText("one");
  await change("", "2-0");
  expect(host.querySelector(".show-frame-name")?.textContent).toBe("plan.md");
  expect(host.querySelector(".show-stage [role=status]")?.textContent).toContain(message);
  expect(host.querySelector("[data-show-fallback]")?.textContent).toBe(translate(locale, "show.open"));
  await change("two", "3-3");
  expect(host.querySelector("pre")?.textContent).toBe("two");
});

it("says that an open file was deleted, and shows it again once it is back", async () => {
  const { change } = await openText("one");
  await change(null, null);
  expect(host.querySelector(".show-stage")!.textContent).toBe("That file no longer exists");
  await change("one, again", "3-3");
  expect(host.querySelector(".show-stage")!.textContent).toBe("one, again");
});

it("reads once more for a change that came while it was reading, and never twice for one", async () => {
  const { disk, change } = await openText("one");
  const answer = vi.mocked(fetch).getMockImplementation()!;
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  vi.mocked(fetch).mockImplementation(async (...ask) => {
    const got = await answer(...ask);
    await gate;
    return got;
  });
  await change("two", "2-2");
  await change("three", "3-3");
  await change("four", "4-4");
  expect(disk.reads).toBe(2);
  await act(async () => release());
  await until(() => host.querySelector("pre")!.textContent === "four");
  expect(disk.reads).toBe(3);
});

it("asks for changes only in the tab in front, never for a commit's text or a file of another PC", async () => {
  await openText("one");
  await act(async () => showMedia("t1"));
  await render({ item: item("C:\\w\\plan.md", "text"), source, hidden: false, media: true });
  expect(Line.open).toEqual([]);
  for (const url of ["/api/bots/b/map/raw?worker=w&path=plan.md&sha=0123456", `${src("C:\\w\\plan.md")}&elsewhere=laptop`]) {
    await openText("one", { ...item("C:\\w\\plan.md", "text"), src: url });
    expect(Line.open).toEqual([]);
  }
});

it("keeps the text it has when a read that came by itself gets no answer", async () => {
  await openText("one");
  vi.mocked(fetch).mockRejectedValue(new TypeError("offline"));
  await Line.tell("2-2");
  expect(host.querySelector(".show-stage")!.textContent).toBe("one");
});

it("loads an open page again on a click on its link once its file changed, else keeps its place", async () => {
  const file = item("C:\\w\\roadmap.html", "page");
  const view = { item: file, source, hidden: false };
  let grants = 0;
  let mark = "1-10";
  vi.mocked(fetch).mockImplementation(async path => path === src(file.path)
    ? Object.defineProperty(new Response(null, { status: 206, headers: { "x-file-mark": mark } }), "url", { value: `/page/grant-${++grants}/` })
    : Response.json([]));
  await act(async () => showItem(file));
  await render(view);
  const frame = host.querySelector("iframe")!;
  await act(async () => showItem(file));
  await render(view);
  expect(host.querySelector("iframe")).toBe(frame);
  mark = "2-12";
  await act(async () => showMedia("t1"));
  await render({ ...view, media: true });
  await act(async () => tab("roadmap.html").click());
  await render(view);
  expect(host.querySelector("iframe")).toBe(frame);
  await act(async () => showItem(file));
  await render(view);
  const fresh = host.querySelector("iframe")!;
  expect(fresh).not.toBe(frame);
  expect(fresh.getAttribute("src")).toBe(`/page/grant-${grants}/`);
  await act(async () => showItem(file));
  await render(view);
  expect(host.querySelector("iframe")).toBe(fresh);
  expect(paneTabs("t1")).toHaveLength(2);
});

const pageAnswer = (mark: string, url = "/page/grant/") => Object.defineProperty(new Response(null, { status: 206, headers: { "x-file-mark": mark } }), "url", { value: url });
it.each<[string, Array<() => Response>]>([
  ["it was gone", [() => new Response(null, { status: 404 }), () => new Response(null, { status: 404 })]],
  ["it changed and could not be read", [() => pageAnswer("2-12"), () => { throw new TypeError("offline"); }]],
])("loads a page again on a click on its link once its file is back as it was, after %s", async (_, answers) => {
  const file = item("C:\\w\\roadmap.html", "page");
  const next: Array<() => Response> = [];
  vi.mocked(fetch).mockImplementation(async path => path === src(file.path) ? (next.shift() ?? (() => pageAnswer("1-10")))() : Response.json([]));
  const click = async () => {
    await act(async () => showItem(file));
    await render({ item: file, source, hidden: false });
    return [Boolean(host.querySelector("iframe")), Boolean(host.querySelector(".show-stage [role=status]"))];
  };
  expect(await click()).toEqual([true, false]);
  next.push(...answers);
  expect(await click()).toEqual([false, true]);
  expect(await click()).toEqual([true, false]);
});

it("asks again for a group's shared page and a PDF that could not be shown, on the next click", async () => {
  const offline = Promise.reject(new TypeError("offline"));
  offline.catch(() => {});
  const failed = () => Boolean(host.querySelector(".show-stage [role=status]"));
  const click = async (file: ShowItem) => {
    await act(async () => showItem(file));
    await render({ item: file, source, hidden: false });
  };
  const page = { ...item("roadmap.html", "page"), src: "/api/rooms/r1/files/abcdefghijklmnopqrstuvwx/page" };
  vi.mocked(fetch).mockImplementation(async path => path === page.src ? offline : Response.json([]));
  await click(page);
  expect(failed()).toBe(true);
  vi.mocked(fetch).mockImplementation(async path => String(path).includes("wink-end") ? Response.json([]) : pageAnswer("1-10"));
  await click(page);
  expect([failed(), Boolean(host.querySelector("iframe"))]).toEqual([false, true]);

  const offer = item("C:\\w\\offer.pdf", "pdf");
  pdf.gate = offline;
  await click(offer);
  await until(failed);
  expect(failed()).toBe(true);
  pdf.gate = Promise.resolve();
  await click(offer);
  await until(() => pdf.pages.length === 1);
  expect([failed(), pdf.pages]).toEqual([false, [1]]);
});

it("never asks again for a group's shared page, which never changes", async () => {
  const file = { ...item("roadmap.html", "page"), src: "/api/rooms/r1/files/abcdefghijklmnopqrstuvwx/page" };
  const read = vi.fn(() => Object.defineProperty(new Response(null, { status: 206 }), "url", { value: "/page/grant/" }));
  vi.mocked(fetch).mockImplementation(async path => path === file.src ? read() : Response.json([]));
  await act(async () => showItem(file));
  await render({ item: file, source, hidden: false });
  const frame = host.querySelector("iframe");
  await act(async () => showItem(file));
  await render({ item: file, source, hidden: false });
  expect(host.querySelector("iframe")).toBe(frame);
  expect(read).toHaveBeenCalledTimes(1);
});

it("loads an open PDF again on a click on its link once its file changed, else keeps its page", async () => {
  const file = item("C:\\w\\offer.pdf", "pdf");
  const view = { item: file, source, hidden: false };
  let mark = "1-10";
  vi.mocked(fetch).mockImplementation(async () => new Response(null, { status: 206, headers: { "x-file-mark": mark } }));
  await act(async () => showItem(file));
  await render(view);
  await until(() => Boolean(host.querySelector(".show-stage[data-ready]")));
  await act(async () => button("Next page")!.click());
  await until(() => pdf.pages.length === 2);
  await act(async () => showItem(file));
  await render(view);
  expect(pdf.pages).toEqual([1, 2]);
  mark = "2-12";
  await act(async () => showItem(file));
  await render(view);
  await until(() => pdf.pages.length === 3);
  expect(pdf.pages).toEqual([1, 2, 1]);
});

it("shows a failed text refresh and recovers on the next open", async () => {
  const file = item("plan.txt", "text");
  vi.mocked(fetch).mockResolvedValueOnce(new Response("old")).mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(new Response("new"));
  await act(async () => showItem(file));
  await render({ item: file, hidden: false });
  await act(async () => showItem(file));
  expect(host.querySelector(".show-stage [role=status]")).not.toBeNull();
  expect(host.querySelector("pre")).toBeNull();
  await act(async () => showItem(file));
  expect(host.querySelector("pre")?.textContent).toBe("new");
});

it("keeps a commit's text pinned on explicit reopen", async () => {
  const file = { ...item("plan.txt", "text"), src: "/api/bots/b/map/raw?worker=w&path=plan.txt&sha=abcdef1" };
  vi.mocked(fetch).mockResolvedValueOnce(new Response("committed"));
  await act(async () => showItem(file));
  await render({ item: file, hidden: false });
  await act(async () => showItem(file));
  expect(host.querySelector("pre")?.textContent).toBe("committed");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  ["an announced size", () => new Response("x", { status: 200, headers: { "content-length": "1000001" } })],
  ["no announced size", () => new Response("x".repeat(1_000_001), { status: 200 })],
])("offers Open for a text file too big for the pane, with %s", async (_, reply) => {
  vi.mocked(fetch).mockResolvedValue(reply());
  await render({ item: item("C:\\w\\huge.txt", "text"), hidden: false });
  await until(() => Boolean(host.querySelector("[data-show-fallback]")));
  expect(host.querySelector("[data-show-fallback]")).not.toBeNull();
  expect(host.querySelector("pre")).toBeNull();
});

it("pages a PDF one page at a time", async () => {
  await render({ item: item("C:\\w\\launch-deck.pdf", "pdf"), hidden: false });
  await until(() => host.querySelector("[data-show-pager]")?.textContent?.includes("1 / 8"));
  expect(host.querySelector("[data-show-pager]")?.textContent).toContain("1 / 8");
  expect(button("Previous page")!.disabled).toBe(true);
  await act(async () => button("Next page")!.click());
  await until(() => host.querySelector("[data-show-pager]")?.textContent?.includes("2 / 8"));
  expect(host.querySelector("[data-show-pager]")?.textContent).toContain("2 / 8");
  expect(pdf.pages).toEqual([1, 2]);
});

it("says a page it could not draw could not be shown, not a blank or stale page", async () => {
  pdf.broken = [2];
  await render({ item: item("C:\\w\\launch-deck.pdf", "pdf"), hidden: false });
  await until(() => host.querySelector("[data-show-pager]")?.textContent?.includes("1 / 8"));
  await act(async () => button("Next page")!.click());
  await until(() => host.textContent?.includes("Could not show this file"));
  expect(host.textContent).toContain("Could not show this file");
  expect(host.querySelector("canvas.show-pdf")).toBeNull();
});

let clock = 0;
const touch = (type: string, points: [number, number][], target: Element = host.querySelector("canvas.show-pdf")!, dt = 40) => {
  clock += dt;
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { touches: { value: type === "touchend" || type === "touchcancel" ? [] : points.map(([clientX, clientY]) => ({ clientX, clientY })) }, timeStamp: { value: clock } });
  return act(async () => { target.dispatchEvent(event); });
};
const swipe = async (from: [number, number], to: [number, number]) => {
  await touch("touchstart", [from], undefined, 400);
  await touch("touchmove", [[(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]]);
  await touch("touchmove", [to]);
  await touch("touchend", []);
};
const counter = () => host.querySelector("[data-show-pager]")?.textContent;

it("turns the PDF page with a horizontal swipe, and stops at either end", async () => {
  await render({ item: item("C:\\w\\launch-deck.pdf", "pdf"), hidden: false });
  await until(() => counter()?.includes("1 / 8"));
  await swipe([100, 300], [300, 300]);
  expect(counter()).toContain("1 / 8");
  await swipe([300, 300], [100, 300]);
  await until(() => counter()?.includes("2 / 8"));
  expect(counter()).toContain("2 / 8");
  await swipe([100, 300], [300, 300]);
  await until(() => counter()?.includes("1 / 8"));
  expect(counter()).toContain("1 / 8");
  expect(pdf.pages).toEqual([1, 2, 1]);
  for (let n = 0; n < 9; n++) await swipe([300, 300], [100, 300]);
  await until(() => counter()?.includes("8 / 8"));
  expect(counter()).toContain("8 / 8");
});

it("ignores a swipe while the PDF is still loading", async () => {
  let open = () => {};
  pdf.gate = new Promise<void>((resolve) => { open = resolve; });
  await render({ item: item("C:\\w\\launch-deck.pdf", "pdf"), hidden: false });
  await swipe([300, 300], [100, 300]);
  await swipe([100, 300], [300, 300]);
  await act(async () => open());
  await until(() => counter()?.includes("1 / 8"));
  expect(counter()).toContain("1 / 8");
  expect(pdf.pages).toEqual([1]);
});

it("leaves a vertical drag and a two finger pinch to the browser", async () => {
  await render({ item: item("C:\\w\\launch-deck.pdf", "pdf"), hidden: false });
  await until(() => counter()?.includes("1 / 8"));
  await swipe([200, 100], [220, 500]);
  await touch("touchstart", [[100, 300], [300, 300]], undefined, 400);
  await touch("touchmove", [[20, 300], [380, 300]]);
  await touch("touchend", []);
  expect(counter()).toContain("1 / 8");
  expect(pdf.pages).toEqual([1]);
});

it("keeps the chat swipe off the PDF page", async () => {
  await render({ item: item("C:\\w\\launch-deck.pdf", "pdf"), hidden: false });
  expect(host.querySelector("canvas.show-pdf")!.closest("[data-no-swipe]")).not.toBeNull();
});

it("loads a PDF with the shipped CMaps, so fonts that are not embedded still draw Korean", async () => {
  await render({ item: item("C:\\w\\견적서.pdf", "pdf"), hidden: false });
  await until(() => Boolean(pdf.params));
  expect(pdf.params).toMatchObject({ cMapUrl: "/pdfjs/cmaps/", cMapPacked: true });
});

it("shows a web page sandboxed, and Reload loads it again", async () => {
  await render({ item: item("C:\\w\\sync-flow.html", "page"), hidden: false });
  const frame = host.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("src")).toBe(src("C:\\w\\sync-flow.html"));
  await act(async () => button("Reload")!.click());
  expect(host.querySelector("iframe")).not.toBe(frame);
});

it("loads the page grant resolved by the authenticated app, without giving its frame a token", async () => {
  const granted = "http://localhost:8799/api/threads/t1/linked-file/page/grant/";
  const response = new Response(null, { status: 206 });
  Object.defineProperty(response, "url", { value: granted });
  vi.mocked(fetch).mockResolvedValue(response);
  await render({ item: item("C:\\w\\diffmap.html", "page"), hidden: false });
  expect(fetch).toHaveBeenCalledWith(src("C:\\w\\diffmap.html"), { headers: { Range: "bytes=0-0" } });
  expect(host.querySelector("iframe")?.getAttribute("src")).toBe(granted);
  expect(host.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
});

it("holds page frames to Wink's own addresses", () => {
  expect(readFileSync("index.html", "utf8")).toContain(`<meta http-equiv="Content-Security-Policy" content="frame-src 'self'" />`);
});

it("opens a link only for its own page, a tap and the word of Wink's script in it, and ends the page's address with the pane", async () => {
  const granted = "http://localhost:8799/api/threads/t1/linked-file/page/grant/";
  vi.mocked(fetch).mockResolvedValue(Object.defineProperty(new Response(null, { status: 206, headers: { "x-page-word": "made-up" } }), "url", { value: granted }));
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  await render({ item: item("C:\\w\\week.html", "page"), hidden: false });
  const say = (source: unknown, isActive: boolean, word: unknown) => {
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { userActivation: { isActive } }));
    window.dispatchEvent(Object.assign(new Event("message"), { source, data: { winkLink: "https://example.com/?a=1", word } }));
  };
  const page = host.querySelector("iframe")!.contentWindow;
  say(window, true, "made-up");
  say(page, false, "made-up");
  for (const word of [undefined, null, "", "guess"]) say(page, true, word);
  expect(opened).not.toHaveBeenCalled();
  say(page, true, "made-up");
  expect(opened.mock.calls).toEqual([[`${granted}?wink-to=https%3A%2F%2Fexample.com%2F%3Fa%3D1`, "_blank", "noopener,noreferrer"]]);
  expect(fetch).toHaveBeenCalledTimes(1);
  await act(async () => root.render(null));
  expect(fetch).toHaveBeenLastCalledWith(`${granted}?wink-end=1`, { keepalive: true });
});

it("takes an Escape only from its own page with the word of Wink's script in it, and typing goes on in the chat", async () => {
  vi.mocked(fetch).mockResolvedValue(Object.defineProperty(new Response(null, { status: 206, headers: { "x-page-word": "made-up" } }), "url", { value: "http://localhost:8799/api/threads/t1/linked-file/page/grant/" }));
  const composer = document.body.appendChild(Object.assign(document.createElement("textarea"), { value: "draft" }));
  composer.setAttribute("data-orbit-composer", "");
  const heard: KeyboardEvent[] = [];
  const hear = (event: KeyboardEvent) => heard.push(event);
  window.addEventListener("keydown", hear);
  onTestFinished(() => { composer.remove(); window.removeEventListener("keydown", hear); });
  await render({ item: item("C:\\w\\week.html", "page"), hidden: false });
  // Escape gives a page no tap, so none is asked for.
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { userActivation: { isActive: false } }));
  const say = (source: unknown, word: unknown) => act(async () => { window.dispatchEvent(Object.assign(new Event("message"), { source, data: { winkEscape: true, word } })); });
  const page = host.querySelector("iframe")!.contentWindow;
  await say(window, "made-up");
  for (const word of [undefined, null, "", "guess"]) await say(page, word);
  expect(heard).toEqual([]);
  await act(async () => button("Maximize")!.click());
  await say(page, "made-up");
  expect([heard.length, Boolean(button("Maximize")), document.activeElement === composer]).toEqual([1, true, false]);
  await say(page, "made-up");
  expect([heard.length, heard[1]!.key, heard[1]!.defaultPrevented, document.activeElement === composer]).toEqual([2, "Escape", true, true]);
});

it("opens no link for a page that came without a word", async () => {
  vi.mocked(fetch).mockResolvedValue(Object.defineProperty(new Response(null, { status: 206 }), "url", { value: "http://localhost:8799/api/threads/t1/linked-file/page/grant/" }));
  const opened = vi.spyOn(window, "open").mockReturnValue(null);
  await render({ item: item("C:\\w\\week.html", "page"), hidden: false });
  vi.stubGlobal("navigator", Object.assign(Object.create(navigator), { userActivation: { isActive: true } }));
  for (const word of [undefined, null, ""]) window.dispatchEvent(Object.assign(new Event("message"), { source: host.querySelector("iframe")!.contentWindow, data: { winkLink: "https://example.com/", word } }));
  expect(opened).not.toHaveBeenCalled();
});

it("hands a page the active skin's colors in its frame URL, so the page kit matches the app", async () => {
  const granted = "http://localhost:8799/api/threads/t1/linked-file/page/grant/";
  const response = new Response(null, { status: 206 });
  Object.defineProperty(response, "url", { value: granted });
  vi.mocked(fetch).mockResolvedValue(response);
  const skin = document.documentElement.style;
  skin.setProperty("--color-app", "#f8f9fb");
  skin.setProperty("--color-ink", "#1b1d22");
  skin.setProperty("color-scheme", "light");
  try {
    await render({ item: item("C:\\w\\week.html", "page"), hidden: false });
    const frame = new URL(host.querySelector("iframe")!.getAttribute("src")!);
    expect(frame.origin + frame.pathname).toBe(granted);
    expect(Object.fromEntries(frame.searchParams)).toMatchObject({ bg: "#f8f9fb", ink: "#1b1d22", scheme: "light" });
  } finally {
    skin.cssText = "";
  }
});

it("waits for a page grant before navigating the sandboxed frame", async () => {
  vi.mocked(fetch).mockReturnValue(new Promise(() => {}));
  await render({ item: item("C:\\w\\diffmap.html", "page"), hidden: false });
  expect(host.querySelector("iframe")).toBeNull();
});

it("renews the page grant on Reload", async () => {
  const response = (url: string) => Object.defineProperty(new Response(null, { status: 200 }), "url", { value: url });
  vi.mocked(fetch).mockResolvedValueOnce(response("/api/threads/t1/linked-file/page/first/"));
  await render({ item: item("C:\\w\\diffmap.html", "page"), hidden: false });
  answerPage(response("/api/threads/t1/linked-file/page/renewed/"));
  await act(async () => button("Reload")!.click());
  expect(host.querySelector("iframe")?.getAttribute("src")).toBe("/api/threads/t1/linked-file/page/renewed/");
});

it.each(["missing", "offline"])("offers Open instead of navigating a %s page", async (failure) => {
  if (failure === "missing") vi.mocked(fetch).mockResolvedValue(new Response(null, { status: 404 }));
  else vi.mocked(fetch).mockRejectedValue(new Error("offline"));
  await render({ item: item("C:\\w\\diffmap.html", "page"), hidden: false });
  expect(host.querySelector("iframe")).toBeNull();
  expect(host.querySelector("[data-show-fallback]")).not.toBeNull();
});

it("hosts the checker with its Maximize and pane toggle in the header", async () => {
  await render({ watch: { card, threadId: "t1", live: false }, hidden: false });
  expect(host.querySelector(".verify-watch-frame .verify-watch-bar")).not.toBeNull();
  expect(host.querySelectorAll(".show-pane-head [data-show-pane-button]")).toHaveLength(1);
  expect(host.querySelectorAll('button[aria-label="Maximize"]')).toHaveLength(1);
  expect(host.querySelector(".verify-watch-bar button[aria-label='Close']")).toBeNull();
  expect(host.querySelector("aside")!.hasAttribute("data-wide")).toBe(true);
  await act(async () => button("Maximize")!.click());
  expect(host.querySelector(".verify-watch-frame")!.hasAttribute("data-maximized")).toBe(true);
});

it.each([false, true])("names two same-named file tabs by their folders; the rail titles each with its name, a phone with its full path, phone %s", async (phone) => {
  vi.stubGlobal("matchMedia", () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }));
  await act(async () => { showItem(item("C:\\w\\src\\config.json", "text")); showItem(item("C:\\w\\tests\\config.json", "text")); showItem(item("C:\\w\\notes.md", "text")); });
  await render({ item: item("C:\\w\\notes.md", "text"), hidden: false });
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  expect(tabs.map((tab) => tab.textContent)).toEqual(["src/config.json", "tests/config.json", "notes.md"]);
  expect(tabs.map((tab) => tab.title)).toEqual(phone ? ["C:\\w\\src\\config.json", "C:\\w\\tests\\config.json", "C:\\w\\notes.md"] : ["src/config.json", "tests/config.json", "notes.md"]);
});

it("docks files wide and closes from the header", async () => {
  await act(async () => showItem(item("C:\\w\\a.png", "image")));
  await render({ item: item("C:\\w\\a.png", "image"), hidden: false });
  const aside = host.querySelector("aside")!;
  expect(aside.hasAttribute("data-wide")).toBe(true);
  expect(aside.classList.contains("md:animate-panel-slide")).toBe(true);
  expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe("a.png");
  await act(async () => host.querySelector<HTMLButtonElement>(".show-pane-head [data-show-pane-button]")!.click());
  let shown: ShowItem | null = item("x", "image");
  function Probe() { shown = useShowItem(); return null; }
  await act(async () => root.render(createElement(Probe)));
  expect(shown).toBeNull();
});

it.each([false, true])("closes from the far right of the header, phone %s", async (phone) => {
  vi.stubGlobal("matchMedia", () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }));
  await act(async () => showItem(item("C:\\w\\a.png", "image")));
  await render({ item: item("C:\\w\\a.png", "image"), hidden: false });
  const head = document.querySelector(".show-pane-head")!;
  const buttons = [...head.querySelectorAll<HTMLButtonElement>(":scope > button, :scope > .show-pane-holder > button")];
  expect(buttons.map((each) => each.getAttribute("aria-label"))).toEqual(phone ? ["Open a tool", "Close"] : ["Maximize", "Side pane"]);
  expect(Boolean(document.querySelector(".pane-rail [data-pane-add]"))).toBe(!phone);
  expect(head.lastElementChild!.lastElementChild).toBe(buttons.at(-1));
  expect(head.querySelector(".lucide-chevron-right")).toBeNull();
  await act(async () => buttons.at(-1)!.click());
  let shown: ShowItem | null = item("x", "image");
  function Probe() { shown = useShowItem(); return null; }
  await act(async () => root.render(createElement(Probe)));
  expect(shown).toBeNull();
});

const phoneMotion = (reduced = false) => vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("max-width") || reduced && query.includes("reduced-motion"), addEventListener() {}, removeEventListener() {} })));

function PhoneFiles() {
  return createElement(ShowPane, { item: useShowItem() ?? undefined, source, hidden: false });
}

const page = () => document.querySelector<HTMLElement>(".show-pane > .verify-watch-frame:not([data-kept])")!;
const land = () => act(async () => {
  for (const frame of document.querySelectorAll("[data-swiping]")) for (const animation of frame.getAnimations()) animation.finish();
});
const dragPage = async (from: number, to: number, target: Element = page()) => {
  await touch("touchstart", [[from, 300]], target);
  await touch("touchmove", [[to, 300]], target);
  await touch("touchend", [], target);
};

it("moves the file and the next one together on a left swipe, settles on the phone spring and ticks once", async () => {
  phoneMotion();
  const vibrate = vi.fn();
  Object.defineProperty(navigator, "vibrate", { configurable: true, value: vibrate });
  onTestFinished(() => { Reflect.deleteProperty(navigator, "vibrate"); });
  const first = item("a.txt", "text"), second = item("b.txt", "text");
  showItem(first);
  showItem(second);
  showItem(first);
  await act(async () => root.render(createElement(PhoneFiles)));
  const current = page();
  const animate = vi.spyOn(current, "animate");
  await touch("touchstart", [[220, 300]], current);
  await touch("touchmove", [[60, 302]], current);
  expect(current.style.transform).toContain("-160px");
  expect(document.querySelector<HTMLElement>(".show-frame[data-kept]")!.style.transform).toContain(`${window.innerWidth - 160}px`);
  expect(document.querySelector<HTMLElement>(".show-pane")!.style.transform).toBe("");
  expect(onTab("t1")).toBe(tabKey(first));
  await touch("touchend", [], current);
  expect(animate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ duration: SWIPE_MOTION_MS, easing: SWIPE_SPRING }));
  await land();
  expect(onTab("t1")).toBe(tabKey(second));
  expect(vibrate).toHaveBeenCalledExactlyOnceWith(10);
  expect(page().style.transform).toBe("");
});

it.skipIf(!PLAYWRIGHT)("skips painting the covered chat only while the phone pages move", async () => {
  phoneMotion();
  showItem(item("one.txt", "text"));
  showItem(item("two.txt", "text"));
  showItem(item("one.txt", "text"));
  await act(async () => root.render(createElement(PhoneFiles)));
  await dragPage(240, 40);
  const moving = page().parentElement!.outerHTML;
  await land();
  const tab = await paint(`<div data-phone-chat-page="t1"></div>${moving}`, { viewport: { width: 390, height: 844 } });
  await tab.goto("http://wink.test/");
  const opacity = () => tab.$eval("[data-phone-chat-page]", (chat: HTMLElement) => getComputedStyle(chat).opacity);
  expect(await opacity()).toBe("0");
  await tab.setViewportSize({ width: 768, height: 844 });
  expect(await opacity()).toBe("1");
  await tab.locator(".show-pane").evaluate((pane: HTMLElement, html: string) => { pane.outerHTML = html; }, page().parentElement!.outerHTML);
  await tab.setViewportSize({ width: 390, height: 844 });
  expect(await opacity()).toBe("1");
});

it("only prepares the next file in the phone row, skipping unavailable tools", async () => {
  phoneMotion(true);
  const files = ["one", "two", "three", "four"].map(name => item(name + ".txt", "text"));
  for (const file of files.slice(0, 2)) showItem(file);
  showTimeline("t1");
  for (const file of files.slice(2)) showItem(file);
  showItem(files[1]);
  await act(async () => root.render(createElement(PhoneFiles)));
  const loaded = () => files.filter(file => vi.mocked(fetch).mock.calls.some(([url]) => url === src(file.path)));
  expect(loaded()).toEqual(files.slice(1, 3));
  const next = document.querySelector('[title="three.txt"].show-frame-name')!.closest(".show-frame");
  await dragPage(300, 60);
  expect(page()).toBe(next);
  expect(onTab("t1")).toBe(tabKey(files[2]));
  expect(loaded()).toEqual(files.slice(1));
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => url === src(files[2].path))).toHaveLength(1);
});

it("leaves the file open when a neighbouring Workers page hears the menu close", async () => {
  phoneMotion();
  const file = item("notes.txt", "text");
  showItem(file);
  togglePaneTool("workers", "t1", undefined);
  showItem(file);
  await showWithCrew(crew(), { item: file, source, hidden: false });
  expect(document.querySelector("[data-worker-list][data-kept]")).not.toBeNull();
  await act(async () => { window.dispatchEvent(new Event("orbit:close-worker-menu")); });
  expect(onTab("t1")).toBe(tabKey(file));
});

it("springs back on touchcancel and drops both transforms if another tab opens mid-drag", async () => {
  phoneMotion();
  const first = item("one.txt", "text"), second = item("two.txt", "text");
  showItem(first);
  showItem(second);
  showItem(first);
  await act(async () => root.render(createElement(PhoneFiles)));
  const current = page();
  for (const cancel of [true, false]) {
    await touch("touchstart", [[260, 300]], current);
    await touch("touchmove", [[50, 300]], current);
    expect(document.querySelectorAll("[data-swiping]")).toHaveLength(2);
    if (cancel) {
      await touch("touchcancel", [], current);
      await land();
    } else await act(async () => showItem(second));
    expect(onTab("t1")).toBe(tabKey(cancel ? first : second));
    expect(document.querySelector("[data-swiping]")).toBeNull();
    for (const frame of document.querySelectorAll<HTMLElement>(".show-frame")) expect(frame.style.transform).toBe("");
  }
});

it.each([false, true])("pulls back on a left swipe past the last tab, reduced motion %s", async (reduced) => {
  phoneMotion(reduced);
  const only = item("notes.txt", "text");
  showItem(only);
  await act(async () => root.render(createElement(PhoneFiles)));
  const current = page();
  await touch("touchstart", [[200, 300]], current);
  await touch("touchmove", [[20, 300]], current);
  if (reduced) expect(current.style.transform).toBe("");
  else expect(current.style.transform).toContain("-60px");
  await touch("touchend", [], current);
  await land();
  expect(onTab("t1")).toBe(tabKey(only));
  expect(current.style.transform).toBe("");
});

it.each([false, true])("closes the whole pane from the second tab and reopens on it, reduced motion %s", async (reduced) => {
  phoneMotion(reduced);
  const first = item("one.txt", "text"), second = item("two.txt", "text");
  showItem(first);
  showItem(second);
  await act(async () => root.render(createElement(PhoneFiles)));
  const pane = document.querySelector<HTMLElement>(".show-pane")!;
  await touch("touchstart", [[60, 300]], page());
  await touch("touchmove", [[75, 300]], page());
  if (!reduced) expect(pane.style.transform).toContain("15px");
  await touch("touchend", [], page());
  await land();
  expect([onTab("t1"), pane.style.transform]).toEqual([tabKey(second), ""]);
  await dragPage(60, 300);
  await land();
  expect(onTab("t1")).toBeNull();
  expect([pane.style.transform, pane.style.animation]).toEqual(["translateX(100%)", "none"]);
  await act(async () => togglePane("t1"));
  expect(onTab("t1")).toBe(tabKey(second));
});

it("closes from Bot details on a right swipe", async () => {
  phoneMotion(true);
  const toggle = vi.fn();
  const file = item("notes.txt", "text");
  showItem(file);
  await render({ details: { open: true, toggle, content: createElement("div", { className: "details-body" }) }, item: file, source: { threadId: "t1", messages: [] }, hidden: false });
  await dragPage(60, 300, document.querySelector(".details-body")!);
  expect(toggle).toHaveBeenCalledExactlyOnceWith(false);
  expect(onTab("t1")).toBeNull();
});

it("closes from the list of tools on a right swipe, and stands in place when it opens again before it is gone", async () => {
  phoneMotion();
  togglePaneTool("media", "t1", undefined);
  await render({ tools: true, source, hidden: false });
  await dragPage(60, 300, document.querySelector(".show-pane-tools")!);
  await land();
  const pane = document.querySelector<HTMLElement>(".show-pane")!;
  expect(pane.style.transform).toBe("translateX(100%)");
  await render({ tools: true, source, hidden: false, closing: true });
  expect(pane.style.transform).toBe("translateX(100%)");
  await render({ tools: true, source, hidden: false });
  expect([pane.style.transform, pane.style.animation]).toEqual(["", ""]);
});

it("swipes left through Activity and Members and closes from Members", async () => {
  phoneMotion(true);
  const file = item("plan.txt", "text");
  showItem(file);
  await showWithCrew(crew({ readRoster: readCrew }), { item: file, source, hidden: false });
  const picked = () => document.querySelector(".show-pane-tabs [aria-selected=true]")?.textContent;
  expect(document.querySelectorAll(".show-pane-tabs [role=tab]")).toHaveLength(3);
  expect(document.querySelector(".show-workers[data-kept]")?.getAttribute("data-kept")).toBe("1");
  for (const name of ["Activity", "Members", "Members"]) {
    await dragPage(300, 60);
    expect(picked()).toBe(name);
  }
  expect(onTab("t1")).toBe("workers");
  await dragPage(60, 300);
  expect(onTab("t1")).toBeNull();
  await act(async () => togglePane("t1", undefined, "activity"));
  expect(picked()).toBe("Members");
});

it.each([false, true])("swipes left to advance and right to close from a picture on the phone, Media %s", async (media) => {
  phoneMotion(true);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  const first = item("a.txt", "text"), picture = item("b.png", "image"), last = item("c.txt", "text");
  showItem(first);
  if (media) showMedia("t1");
  else showItem(picture);
  showItem(last);
  for (const left of [true, false]) {
    await act(async () => { if (media) showMedia("t1"); else showItem(picture); });
    await render({ media, item: media ? undefined : picture, hidden: false, source: {
      threadId: "t1", messages: [{ id: "b", role: "bot", kind: "text", at: 1, text: "[b.png](C:\\w\\b.png)" }],
    } });
    const image = page().querySelector("img")!;
    expect(image).not.toBeNull();
    await dragPage(left ? 300 : 60, left ? 60 : 300, image);
    expect(onTab("t1")).toBe(left ? tabKey(last) : null);
  }
});

it("closes the phone pane when a right swipe starts on a picture outside Media or a file", async () => {
  phoneMotion(true);
  await act(async () => showWorkers("t1"));
  await render({ workers: true, source: { threadId: "t1", messages: [] }, hidden: false });
  const shot = document.createElement("img");
  page().append(shot);
  await dragPage(60, 300, shot);
  expect(onTab("t1")).toBeNull();
});

it("leaves scrolling, two fingers, the tab row, video, sliders and text selection alone", async () => {
  phoneMotion(true);
  showItem(item("a.txt", "text"));
  const current = item("b.png", "image");
  showItem(current);
  await act(async () => root.render(createElement(PhoneFiles)));
  const slider = document.createElement("div");
  slider.setAttribute("role", "slider");
  const wide = document.createElement("pre");
  wide.style.overflowX = "auto";
  Object.defineProperties(wide, { scrollWidth: { value: 900 }, clientWidth: { value: 300 } });
  const video = document.createElement("video");
  page().append(slider, wide, video);
  for (const target of [slider, wide, video, document.querySelector(".show-pane-tabs")!]) {
    await dragPage(60, 300, target);
    expect(onTab("t1")).toBe(tabKey(current));
  }
  const viewport = Object.getOwnPropertyDescriptor(window, "visualViewport");
  Object.defineProperty(window, "visualViewport", { configurable: true, value: { scale: 2 } });
  try {
    await dragPage(60, 300, page());
    expect(onTab("t1")).toBe(tabKey(current));
  } finally {
    if (viewport) Object.defineProperty(window, "visualViewport", viewport);
    else delete (window as { visualViewport?: unknown }).visualViewport;
  }
  const paths: [number, number][][] = [[[66, 311]], [[160, 300], [230, 300]]];
  for (const points of paths) {
    await touch("touchstart", [[60, 300]], page());
    await touch("touchmove", points, page());
    await touch("touchmove", [[300, 300]], page());
    await touch("touchend", [], page());
    expect(onTab("t1")).toBe(tabKey(current));
  }
  await touch("touchstart", [[60, 300]], page());
  const range = document.createRange();
  range.selectNodeContents(page().querySelector(".show-frame-name")!);
  window.getSelection()!.addRange(range);
  onTestFinished(() => window.getSelection()?.removeAllRanges());
  await touch("touchmove", [[300, 300]], page());
  await touch("touchend", [], page());
  expect(onTab("t1")).toBe(tabKey(current));
});

it("a right swipe on the desktop pane does nothing", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  await act(async () => showItem(item("C:\\w\\a.png", "image")));
  await render({ item: item("C:\\w\\a.png", "image"), hidden: false });
  const aside = host.querySelector<HTMLElement>("aside.show-pane")!;
  const stage = aside.querySelector(".show-stage")!;
  await touch("touchstart", [[100, 300]], stage, 400);
  await touch("touchmove", [[300, 300]], stage);
  expect(aside.style.transform).toBe("");
  await touch("touchend", [], stage);
  let shown: ShowItem | null = null;
  function Probe() { shown = useShowItem(); return null; }
  await act(async () => root.render(createElement(Probe)));
  expect(shown).not.toBeNull();
});

it("speaks Korean", async () => {
  applyLocale("ko");
  await render({ item: item("C:\\w\\sync-flow.html", "page"), hidden: false });
  expect(button("도구 열기")).not.toBeNull();
  expect(button("새로고침")).not.toBeNull();
  expect(button("사이드 패널")).not.toBeNull();
  expect(host.querySelectorAll(".show-pane-head > button, .show-pane-holder > button")).toHaveLength(2);
});

it("shares one pane with the checker, and Bot Details still takes the spot", async () => {
  const seen: Array<[boolean, boolean]> = [];
  let details = false;
  function Slot() {
    const watch = useVerifyWatch();
    const show = useShowItem();
    const panels: SlotPanel[] = [...(watch || show ? ["show" as const] : []), ...(details ? ["details" as const] : [])];
    useRightSlot(panels, (panel) => { if (panel === "show") { closeVerifyWatch(); closeShow(); } else details = false; });
    seen.push([Boolean(watch), Boolean(show)]);
    return null;
  }
  await act(async () => root.render(createElement(Slot)));
  await act(async () => showItem(item("C:\\w\\a.png", "image")));
  await act(async () => openVerifyWatch({ threadId: "t1", owner: "bot", live: false }));
  expect(seen.at(-1)).toEqual([true, true]);
  details = true;
  await act(async () => root.render(createElement(Slot)));
  expect(seen.at(-1)).toEqual([false, false]);
  const app = readFileSync("src/App.tsx", "utf8");
  expect(app).toContain("const paneThreads = [watch?.threadId, show?.threadId, media, mapping, crewThread, timelineThread, foldersThread, toolsThread, terminalThread];");
  expect(app).toContain('...(paneThreads.some(Boolean) ? ["show" as const] : [])');
});

const tabs = () => [...document.querySelectorAll("[data-pane-tab] [role='tab']")].map((tab) => tab.textContent);
const selected = () => host.querySelector("[data-pane-tab] [aria-selected='true']")?.textContent;
const tab = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("[data-pane-tab] [role='tab']")].find((el) => el.textContent === name)!;
const source = { threadId: "t1", messages: [], hasMore: false };
const openTabs = () => act(async () => { showItem(item("C:\\w\\a.png", "image")); for (const open of [showMedia, showCheck, showMap, showTimeline]) open("t1"); closeShow(); });
const probe = async (read: () => void) => {
  const box = createRoot(document.createElement("div"));
  function Probe() { read(); return null; }
  await act(async () => box.render(createElement(Probe)));
  act(() => box.unmount());
};

it("has no Check tab without a check", async () => {
  await openTabs();
  await render({ item: item("C:\\w\\a.png", "image"), source, botId: "b1", hidden: false });
  expect(tabs()).toEqual(["a.png", "Media", "Code", "Timeline"]);
});

it("asks for Code's changes in the same step its tab opens", async () => {
  const live = vi.fn(function () { return { close() {} }; });
  vi.stubGlobal("EventSource", live);
  await warmPaneTools();
  await act(async () => showMap("t1"));
  act(() => root.render(createElement(ShowPane, { map: true, source, botId: "b1", hidden: false })));
  expect(live).toHaveBeenCalledTimes(1);
});

it("asks for Folders' list in the same step its tab opens", async () => {
  const asked = vi.fn(() => new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", asked);
  await warmPaneTools();
  await act(async () => showFolders("t1"));
  act(() => root.render(createElement(ShowPane, { folders: true, source, botId: "asks", hidden: false })));
  expect(asked).toHaveBeenCalledWith("/api/bots/asks/folders/list?path=", expect.anything());
});

it("starts Folders new in another project", async () => {
  const asked = vi.fn(async () => Response.json({ entries: [{ name: "lake.md", dir: false, size: 1, modified: 1 }], pin: null, bin: 0, more: false }));
  vi.stubGlobal("fetch", asked);
  await warmPaneTools();
  await act(async () => showFolders("t1"));
  const at = (folder: string) => act(async () => root.render(createElement(ShowPane, { folders: true, source, botId: "moves", folder, hidden: false })));
  await at("C:/Lake");
  await until(() => host.querySelector(".folders-name") !== null);
  asked.mockImplementation(() => new Promise(() => {}));
  await at("C:/Hills");
  expect(host.querySelector(".folders-pane")).toBeTruthy();
  expect(host.querySelector(".folders-name")).toBeNull();
});

it("opens the Code pane in Map's old slot", async () => {
  const live = vi.fn(function () { return { close() {} }; });
  vi.stubGlobal("EventSource", live);
  await act(async () => showMap("t1"));
  await render({ map: true, source, botId: "b1", hidden: false });
  await until(() => host.querySelector(".code-pane") !== null);
  expect(host.querySelector(".code-pane")?.textContent).toBe("Loading changes");
  expect(selected()).toBe("Code");
  expect(live).toHaveBeenCalledWith("/api/bots/b1/map/live?thread=t1");
});

it("renders the Code tab in Korean with the surrounding labels", async () => {
  await act(async () => applyLocale("ko"));
  await openTabs();
  await render({ item: item("C:\\w\\a.png", "image"), source, botId: "b1", hidden: false });
  expect(tabs()).toEqual(["a.png", "미디어", "코드", "타임라인"]);
});

it("the checker opens on Check, and Show keeps its file", async () => {
  const shown = item("C:\\w\\a.png", "image");
  await openTabs();
  await act(async () => showItem(shown));
  await render({ item: shown, source, botId: "b1", hidden: false });
  await act(async () => openVerifyWatch({ threadId: "t1", owner: "bot", live: false }));
  let check: string | null = null;
  await probe(() => { check = useCheckThread(); });
  expect(check).toBe("t1");
  await render({ item: shown, watch: { card, threadId: "t1", live: false }, check: true, source, botId: "b1", hidden: false });
  expect(tabs()).toEqual(["a.png", "Media", "Check", "Code", "Timeline"]);
  expect(selected()).toBe("Check");
  const aside = host.querySelector("aside")!;
  expect(aside.dataset.tab).toBe("check");
  expect(host.querySelector(".verify-watch-frame:not(.show-frame)")).not.toBeNull();
  expect(host.querySelector("img")?.getAttribute("src")).toBe(src("C:\\w\\a.png"));
});

it("switching tabs keeps the check alive and never reloads Show's file", async () => {
  const shown = item("C:\\w\\a.png", "image");
  await act(async () => showItem(shown));
  await render({ item: shown, source, botId: "b1", hidden: false });
  await act(async () => openVerifyWatch({ threadId: "t1", owner: "bot", live: false }));
  await render({ item: shown, watch: { card, threadId: "t1", live: false }, check: true, source, botId: "b1", hidden: false });
  const img = host.querySelector("img")!;
  const checker = host.querySelector(".verify-watch-frame:not(.show-frame)")!;
  await act(async () => tab("a.png").click());
  let check: string | null = "x";
  let watching = false;
  await probe(() => { check = useCheckThread(); watching = Boolean(useVerifyWatch()); });
  expect(check).toBeNull();
  expect(watching).toBe(true);
  await render({ item: shown, watch: { card, threadId: "t1", live: false }, source, botId: "b1", hidden: false });
  expect(selected()).toBe("a.png");
  expect(host.querySelector("aside")!.dataset.tab).toBe("show");
  expect(host.querySelector("img")).toBe(img);
  expect(host.querySelector(".verify-watch-frame:not(.show-frame)")).toBe(checker);
  await act(async () => tab("Check").click());
  await render({ item: shown, watch: { card, threadId: "t1", live: false }, check: true, source, botId: "b1", hidden: false });
  expect(selected()).toBe("Check");
  expect(host.querySelector("img")).toBe(img);
  expect(host.querySelector(".verify-watch-frame:not(.show-frame)")).toBe(checker);
});

it("the Check tab opens the chat's finished check", async () => {
  const done = { ...card, live: undefined, replay: ["run-0"] };
  await openTabs();
  await render({ item: item("C:\\w\\a.png", "image"), card: done, source, botId: "b1", hidden: false });
  expect(tabs()).toEqual(["a.png", "Media", "Check", "Code", "Timeline"]);
  await act(async () => tab("Check").click());
  let watching: unknown = null;
  await probe(() => { watching = useVerifyWatch(); });
  expect(watching).toEqual({ threadId: "t1", owner: "bot", live: false });
});

it("the header checker button fronts Check, then closes it from there", async () => {
  await act(async () => showItem(item("C:\\w\\a.png", "image")));
  await act(async () => openVerifyWatch({ threadId: "t1", owner: "bot", live: false }));
  await act(async () => showItem(item("C:\\w\\a.png", "image")));
  let state: unknown[] = [];
  function Probe() { state = [useCheckThread(), Boolean(useVerifyWatch()), useShowItem()?.path]; return null; }
  await act(async () => root.render(createElement(Probe)));
  expect(state).toEqual([null, true, "C:\\w\\a.png"]);
  await act(async () => toggleVerifyWatch({ threadId: "t1", owner: "bot", live: false }));
  expect(state).toEqual(["t1", true, "C:\\w\\a.png"]);
  await act(async () => toggleVerifyWatch({ threadId: "t1", owner: "bot", live: false }));
  expect(state.slice(1)).toEqual([false, "C:\\w\\a.png"]);
});

it("speaks Korean on the Check tab", async () => {
  applyLocale("ko");
  await render({ watch: { card, threadId: "t1", live: false }, check: true, hidden: false });
  expect(selected()).toBe("검사");
});

it("keeps Check behind the other tabs like any kept tab, never display: none, which replays the pane's fade-in", async () => {
  const shown = item("C:\\w\\a.png", "image");
  await act(async () => showItem(shown));
  await act(async () => openVerifyWatch({ threadId: "t1", owner: "bot", live: false }));
  await render({ item: shown, watch: { card, threadId: "t1", live: false }, check: true, source, botId: "b1", hidden: false });
  const open = () => [...host.querySelectorAll("aside > .verify-watch-frame:not([data-kept])")].map((body) => body.matches(".show-frame") ? "a.png" : "Check");
  expect(open()).toEqual(["Check"]);
  await act(async () => tab("a.png").click());
  await render({ item: shown, watch: { card, threadId: "t1", live: false }, source, botId: "b1", hidden: false });
  expect(open()).toEqual(["a.png"]);
  for (const css of ["ShowPane", "PaneTray"]) expect(readFileSync(`src/components/${css}.css`, "utf8")).not.toMatch(/\.show-pane\s*>[^{}]*\{[^}]*display:\s*none/);
});

it("a kept site check stops drawing until its tab is open again", async () => {
  const shown = item("C:\\w\\a.png", "image");
  await act(async () => showItem(shown));
  await act(async () => openVerifyWatch({ threadId: "t1", owner: "bot", live: false }));
  await render({ item: shown, watch: { card, threadId: "t1", live: false }, check: true, source, botId: "b1", hidden: false });
  await act(async () => tab("a.png").click());
  await render({ item: shown, watch: { card, threadId: "t1", live: false }, source, botId: "b1", hidden: false });
  const frames = vi.spyOn(globalThis, "requestAnimationFrame");
  await act(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  expect(frames).toHaveBeenCalledTimes(2);
  await render({ item: shown, watch: { card, threadId: "t1", live: false }, check: true, source, botId: "b1", hidden: false });
  await until(() => frames.mock.calls.length > 2);
});

it("a phone tap near an unselected tab's x opens the tab: its x takes no tap and no room, and the label fills the tab", () => {
  const phone = readFileSync("src/components/ShowPane.css", "utf8").split("@media (max-width: 767px)")[1]!;
  expect(phone).toMatch(/\.show-pane-tab:not\(\[data-selected\]\) > \.show-pane-tab-close \{[^}]*position: absolute;[^}]*pointer-events: none;/);
  expect(phone).toMatch(/\.show-pane-tab > \[role="tab"\] \{[^}]*flex: 1;/);
});

it("every button in the phone's tab row takes a tap 44px high, and the row does not cut that room off", () => {
  const phone = readFileSync("src/components/ShowPane.css", "utf8").split("@media (max-width: 767px)")[1]!;
  const px = (rule: RegExp) => Number(phone.match(rule)![1]);
  const head = px(/\.show-pane-head \{[^}]*padding: (\d+)px/);
  // The x is a small box in the tab's middle; its room fills the tab above and below it too.
  const foot = px(/\.show-pane-tab-close::after \{[^}]*inset: -\d+px -\d+px -(\d+)px/);
  for (const [height, above] of [
    [px(/\.show-pane-tab \{[^}]*height: (\d+)px/), px(/\[role="tab"\]::after \{[^}]*inset: -(\d+)px 0 0/)],
    [px(/\.show-pane-tab > \.show-pane-tab-close \{[^}]*height: (\d+)px/) + 2 * foot, px(/\.show-pane-tab-close::after \{[^}]*inset: -(\d+)px/) - foot],
    [px(/\.show-pane-head \.verify-watch-icon \{[^}]*height: (\d+)px/), px(/\.verify-watch-icon::after \{[^}]*inset: -(\d+)px 0 0/)],
  ] as const) {
    expect(height + above).toBeGreaterThanOrEqual(44);
    expect(above).toBeLessThanOrEqual(head);
    expect(px(/\.show-pane-tabs \{[^}]*padding: (\d+)px/)).toBeGreaterThanOrEqual(above);
  }
});

it("phone tabs show full names on one line at a fixed height", () => {
  const phone = readFileSync("src/components/ShowPane.css", "utf8").split("@media (max-width: 767px)")[1]!;
  expect(phone).toMatch(/\.show-pane-tab \{[^}]*; height: 36px;/);
  // A name too long for the row scrolls inside its tab, so it is never cut to dots.
  expect(phone).toMatch(/\[role="tab"\] > span \{[^}]*overflow: auto hidden[^}]*text-overflow: clip/);
  expect(phone).not.toMatch(/white-space: normal/);
  expect(readFileSync("src/components/ShowPane.css", "utf8")).toMatch(/^\.show-pane-tab \{[^}]*white-space: nowrap/m);
  expect(phone).not.toMatch(/\[role="tab"\][^{}]*> span \{[^}]*display:\s*none/);
  expect(phone).toMatch(/\[role="tab"\] > svg \{ display: none; \}/);
  expect(phone).toMatch(/\.show-pane-tab\[data-selected\] \{ --tab-close-visible: 1; \}/);
});

it("the open tab's x takes taps from the word's end on: its room lies over the name's side room, never under the name", () => {
  const phone = readFileSync("src/components/ShowPane.css", "utf8").split("@media (max-width: 767px)")[1]!;
  const close = phone.match(/\.show-pane-tab > \.show-pane-tab-close \{[^}]*\}/)![0];
  const name = phone.match(/\[role="tab"\] > span \{[^}]*\}/)![0];
  const layer = (rule: string) => Number(rule.match(/z-index: (\d+)/)![1]);
  expect(close).toMatch(/position: relative/);
  expect(layer(close)).toBeGreaterThanOrEqual(layer(name));
  const reach = phone.match(/\.show-pane-tab-close::after \{[^}]*inset: -\d+px -(\d+)px/)![1];
  expect(Number(close.match(/margin: 0 \d+px 0 -(\d+)px/)![1]) + Number(reach)).toBe(Number(name.match(/padding-right: (\d+)px/)![1]));
});

it("the pane head's buttons point and take focus like the chat header's", () => {
  const css = readFileSync("src/components/ShowPane.css", "utf8");
  expect(css).toMatch(/:is\(\.show-pane-head, \.pane-rail-add\) \.verify-watch-icon \{[^}]*cursor: default/);
  expect(css).toMatch(/:is\(\.show-pane-head, \.pane-rail-add\) \.verify-watch-icon:focus-visible \{[^}]*color: var\(--color-ink-secondary\)/);
});

it("keeps Maximize and Close in the pane: tabs scroll instead of growing the row, and the sheet starts under the Windows caption", () => {
  const css = readFileSync("src/components/ShowPane.css", "utf8");
  const row = css.match(/^\.show-pane-tabs \{[^}]*\}/m)![0];
  expect(row).toContain("min-width: 0");
  expect(row).toContain("overflow-x: auto");
  expect(css).toMatch(/\.show-pane-tab \{[^}]*flex-shrink: 0[^}]*white-space: nowrap/);
  expect(css).toMatch(/\.show-pane-tab > \[role="tab"\] \{[^}]*outline-offset: -2px/);
  expect(css).toContain('html[data-orbit-caption="win32"] .verify-watch.show-pane { top: var(--orbit-caption-height); }');
});

it("the tab row never scrolls up and down: the phone tap area hangs past the buttons and would lift the selected pill off center", () => {
  const css = readFileSync("src/components/ShowPane.css", "utf8");
  expect(css).toMatch(/^\.show-pane-tabs \{[^}]*overflow-y: (hidden|clip)/m);
});

it("a phone gets the Check tab for a running doc check, not a running site check", async () => {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} })));
  const running = { ...card, status: "running" as const, live: true as const, replay: [] };
  await openTabs();
  await render({ item: item("C:\\w\\a.png", "image"), card: running, source, botId: "b1", hidden: false });
  expect(tabs()).toEqual(["a.png", "Media", "Code", "Timeline"]);
  await render({ item: item("C:\\w\\a.png", "image"), card: { ...running, doc: { pages: 2, lines: 40, chunks: [0, 2] } }, source, botId: "b1", hidden: false });
  expect(tabs()).toEqual(["a.png", "Media", "Check", "Code", "Timeline"]);
});

it.each([["en", "Save a copy"], ["ko", "사본 저장"]] as const)("saves the shown file through the desktop dialog in %s", async (locale, label) => {
  applyLocale(locale);
  const saveFile = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, "ogb", { configurable: true, value: { saveFile } });
  try {
    await render({ item: item("C:\\w\\cert.pdf", "pdf"), hidden: false });
    await act(async () => button(label)!.click());
    expect(saveFile).toHaveBeenCalledWith("C:\\w\\cert.pdf");
  } finally {
    Reflect.deleteProperty(window, "ogb");
  }
});

const kitPage = (headers: HeadersInit) => {
  const granted = "http://localhost:8799/api/threads/t1/linked-file/page/grant/";
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    const probe = new Headers(init?.headers).has("range");
    const response = new Response(probe ? null : "<style data-wink-kit></style>", { status: probe ? 206 : 200, headers });
    Object.defineProperty(response, "url", { value: String(url).startsWith(granted) ? String(url) : granted });
    return response;
  });
};
const written = (bytes?: Uint8Array) => (bytes ? new TextDecoder().decode(bytes) : "");

it("saves a kit page with its kit styles through the desktop dialog, and a plain page as the file", async () => {
  const saveFile = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, "ogb", { configurable: true, value: { saveFile } });
  try {
    kitPage({ "x-page-kit": "1" });
    await render({ item: item("C:\\w\\week.html", "page"), hidden: false });
    await act(async () => button("Save original HTML")!.click());
    expect(saveFile).toHaveBeenCalledTimes(1);
    expect(saveFile.mock.calls[0][0]).toBe("C:\\w\\week.html");
    expect(written(saveFile.mock.calls[0][1])).toBe("<style data-wink-kit></style>");
    saveFile.mockClear();
    kitPage({});
    await render({ item: item("C:\\w\\plain.html", "page"), hidden: false });
    const before = vi.mocked(fetch).mock.calls.length;
    await act(async () => button("Save original HTML")!.click());
    expect(saveFile).toHaveBeenCalledWith("C:\\w\\plain.html");
    expect(vi.mocked(fetch).mock.calls).toHaveLength(before);
  } finally {
    Reflect.deleteProperty(window, "ogb");
  }
});

it("names the page save for what it copies, and keeps Save a copy for other files", async () => {
  await render({ item: item("C:\\w\\week.html", "page"), hidden: false });
  expect(button("Save original HTML")).toBeTruthy();
  expect(button("Save a copy")).toBeFalsy();
  await render({ item: item("C:\\w\\notes.txt", "text"), hidden: false });
  expect(button("Save a copy")).toBeTruthy();
  expect(button("Save original HTML")).toBeFalsy();
});

it("opens a kit page's styled copy on the desktop, and its themed address in a browser", async () => {
  const openFile = vi.fn().mockResolvedValue(undefined);
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  Object.defineProperty(window, "ogb", { configurable: true, value: { openFile } });
  try {
    kitPage({ "x-page-kit": "1" });
    await render({ item: item("C:\\w\\week.html", "page"), hidden: false });
    await act(async () => button("Open")!.click());
    expect(openFile.mock.calls[0].slice(0, 2)).toEqual(["C:\\w\\week.html", undefined]);
    expect(written(openFile.mock.calls[0][2])).toBe("<style data-wink-kit></style>");
  } finally {
    Reflect.deleteProperty(window, "ogb");
  }
  const skin = document.documentElement.style;
  skin.setProperty("--color-app", "#f8f9fb");
  try {
    await render({ item: item("C:\\w\\month.html", "page"), hidden: false });
    await act(async () => button("Open")!.click());
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/^http:\/\/localhost:8799\/api\/threads\/t1\/linked-file\/page\/grant\/\?.*bg=%23f8f9fb/), "_blank", "noopener,noreferrer");
  } finally {
    skin.cssText = "";
  }
});

it("opens a plain page with no extra request, on the desktop and in a browser", async () => {
  const openFile = vi.fn().mockResolvedValue(undefined);
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  kitPage({});
  Object.defineProperty(window, "ogb", { configurable: true, value: { openFile } });
  try {
    await render({ item: item("C:\\w\\plain.html", "page"), hidden: false });
    const before = vi.mocked(fetch).mock.calls.length;
    await act(async () => button("Open")!.click());
    expect(openFile).toHaveBeenCalledWith("C:\\w\\plain.html");
    expect(vi.mocked(fetch).mock.calls).toHaveLength(before);
  } finally {
    Reflect.deleteProperty(window, "ogb");
  }
  await render({ item: item("C:\\w\\plain2.html", "page"), hidden: false });
  const before = vi.mocked(fetch).mock.calls.length;
  await act(async () => button("Open")!.click());
  expect(open).toHaveBeenCalledWith(src("C:\\w\\plain2.html"), "_blank", "noopener,noreferrer");
  expect(vi.mocked(fetch).mock.calls).toHaveLength(before);
});

it("downloads the shown file in a browser", async () => {
  const saved: [string | null, string | null][] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push([this.getAttribute("href"), this.getAttribute("download")]); });
  await render({ item: item("C:\\w\\cert.pdf", "pdf"), hidden: false });
  await act(async () => button("Save a copy")!.click());
  expect(saved).toEqual([[src("C:\\w\\cert.pdf"), "cert.pdf"]]);
});

it("offers Open when the file can't be shown", async () => {
  const openFile = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, "ogb", { configurable: true, value: { openFile } });
  try {
    await render({ item: item("C:\\w\\broken.png", "image"), hidden: false });
    await act(async () => { host.querySelector("img")!.dispatchEvent(new Event("error")); });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Could not show this file");
    await act(async () => host.querySelector<HTMLButtonElement>("[data-show-fallback]")!.click());
    expect(openFile).toHaveBeenCalledWith("C:\\w\\broken.png");
  } finally {
    Reflect.deleteProperty(window, "ogb");
  }
});

it("drops Open from a Code file on the desktop, where the browser can't sign in, and keeps it in a browser", async () => {
  const code: ShowItem = { threadId: "t1", path: ".github/workflows/ci.yml", kind: "text", src: "/api/bots/b1/map/raw?worker=w1&path=.github%2Fworkflows%2Fci.yml" };
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  const saved: (string | null)[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.getAttribute("href")); });
  Object.defineProperty(window, "ogb", { configurable: true, value: { openFile: vi.fn() } });
  try {
    await render({ item: code, hidden: false });
    await until(() => Boolean(host.querySelector('[role="status"]')));
    expect(button("Open")).toBeNull();
    expect(host.querySelector("[data-show-fallback]")).toBeNull();
    await act(async () => button("Save a copy")!.click());
    expect(saved).toEqual([code.src]);
  } finally {
    Reflect.deleteProperty(window, "ogb");
  }
  await render({ item: { ...code }, hidden: false });
  await act(async () => button("Open")!.click());
  expect(open).toHaveBeenCalledWith(code.src, "_blank", "noopener,noreferrer");
});

it("drops Open from a Code file in a desktop window on another PC, and keeps it on that PC's linked file", async () => {
  const code: ShowItem = { threadId: "t1", path: "src/a.ts", kind: "text", src: "/api/bots/b1/map/raw?worker=w1&path=src%2Fa.ts" };
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Wink/1.0.0 Chrome/138.0.0.0 Electron/37.2.0 Safari/537.36");
  await render({ item: code, hidden: false });
  await until(() => Boolean(host.querySelector('[role="status"]')));
  expect(button("Open")).toBeNull();
  expect(host.querySelector("[data-show-fallback]")).toBeNull();
  await render({ item: item("C:\\w\\notes.pdf", "pdf"), hidden: false });
  await act(async () => button("Open")!.click());
  expect(open).toHaveBeenCalledWith(src("C:\\w\\notes.pdf"), "_blank", "noopener,noreferrer");
});

it("drops Open from a hosted room's file on the desktop and keeps it in a browser", async () => {
  const file: ShowItem = { threadId: "t1", path: "brief.txt", kind: "text", src: "/api/rooms/r1/files/f1" };
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  Object.defineProperty(window, "ogb", { configurable: true, value: { openFile: vi.fn() } });
  try {
    await render({ item: file, hidden: false });
    await until(() => Boolean(host.querySelector('[role="status"]')));
    expect(button("Open")).toBeNull();
    expect(host.querySelector("[data-show-fallback]")).toBeNull();
  } finally {
    Reflect.deleteProperty(window, "ogb");
  }
  await render({ item: { ...file }, hidden: false });
  await act(async () => button("Open")!.click());
  expect(open).toHaveBeenCalledWith(file.src, "_blank", "noopener,noreferrer");
});

const settle = (name: string) => act(async () => { host.querySelector("aside")!.dispatchEvent(Object.assign(new Event("animationend", { bubbles: true }), { animationName: name })); });
const lit = () => host.querySelector("aside")!.classList.contains("arrival-glow");

it("pulses the pane once when its file is clicked again, and not when a click only switches to it", async () => {
  const shown = item("C:\\w\\timeline-mock.html", "page");
  await render({ item: shown, hidden: false });
  await act(async () => showItem(shown));
  expect(lit()).toBe(false);
  await act(async () => showItem(shown));
  expect(lit()).toBe(true);
  expect(host.querySelectorAll("iframe")).toHaveLength(1);
  await settle("panel-slide");
  expect(lit()).toBe(true);
  await settle("arrival-glow-once");
  expect(lit()).toBe(false);
  await act(async () => showMap("t1"));
  await act(async () => showItem(shown));
  expect(lit()).toBe(false);
});

it.each([false, true])("never pulses the pane from its own tabs, active or not, phone %s", async (phone) => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: phone && query.includes("max-width"), addEventListener() {}, removeEventListener() {} }));
  const shown = item("C:\\w\\a.png", "image");
  await act(async () => { showItem(shown); showMedia("t1"); });
  await render({ item: shown, source, botId: "b1", hidden: false });
  expect(Boolean(host.querySelector(".pane-rail"))).toBe(!phone);
  const fileTab = () => [...document.querySelectorAll<HTMLElement>("[data-pane-tab]")].find((each) => each.dataset.paneTab === tabKey(shown))!.querySelector<HTMLButtonElement>("[role=tab]")!;
  await act(async () => fileTab().click());
  expect(fileTab().getAttribute("aria-selected")).toBe("true");
  await act(async () => fileTab().click());
  expect(document.querySelector(".show-pane")!.classList.contains("arrival-glow")).toBe(false);
});

const timeline = readFileSync("test/fixtures/decision-timeline/decisions.md", "utf8");
const picks = (reply: () => Response | Promise<Response>) => vi.mocked(fetch).mockImplementation(async (url) => (String(url).includes("/memory/topics/decisions.md") ? reply() : new Response(null, { status: 404 })));
// each test names its own bot: a replaced pick's fold and the search are kept for the session, per bot
const openTimeline = (botId = "b1", closing = false) => render({ timeline: true, profileName: "Edward", botId, source: { threadId: "t1", messages: [] }, hidden: false, closing });
const picked = () => [...host.querySelectorAll<HTMLElement>(".timeline-pane:not([data-sample]) [data-timeline-pick]:not([data-old])")];
const sampled = () => [...host.querySelectorAll<HTMLElement>(".timeline-pane[data-sample] [data-timeline-pick]")];
const named = (key: string) => picked().find((pick) => pick.querySelector(".timeline-key")?.textContent === key)!;
const strokes = (kind: string) => host.querySelectorAll(`.timeline-ink path[data-ink="${kind}"]`).length;
const pickList = () => picks(() => new Response(JSON.stringify({ name: "decisions.md", text: timeline, entries: parseTimeline(timeline).entries }), { status: 200 }));
const type = (input: HTMLInputElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});

it("draws the bot's picks on the Timeline canvas, oldest day first, each pick circled and the rest struck, a replaced pick folded under the newer one", async () => {
  pickList();
  await openTimeline("b-canvas");
  const tab = [...host.querySelectorAll("[data-pane-tab] [role=tab]")].find((each) => each.textContent === "Timeline");
  expect(tab?.getAttribute("aria-selected")).toBe("true");
  await until(() => picked().length > 0);
  expect([...host.querySelectorAll("[data-timeline-day]")].map((day) => day.getAttribute("data-timeline-day"))).toEqual(["2026-11-14", "2026-11-17"]);
  expect(picked().map((pick) => pick.querySelector(".timeline-key")?.textContent)).toEqual(["Speed board look", "Map on phone", "Forum look", "Model Index on phone", "Timeline place"]);
  const forum = named("Forum look");
  expect(forum.querySelector("[data-won] .timeline-caption")?.textContent).toBe("Reddit-style list (mock 2)");
  expect([...forum.querySelectorAll("[data-timeline-out]")].map((out) => out.textContent)).toEqual(["A - Needs you header", "B - Needs you chip"]);
  expect(named("Timeline place").querySelector("[data-won] .timeline-pic")?.textContent).toBe("Tab in the side pane");
  const outs = host.querySelectorAll("[data-timeline-out]").length;
  expect(outs).toBe(10);
  expect(strokes("ring")).toBe(2 * 5);
  expect(strokes("strike")).toBe(2 * outs);
  expect(strokes("tick")).toBe(0);
  expect(strokes("link")).toBe(4);
  expect(strokes("replaced")).toBe(0);
  const fold = forum.querySelector<HTMLButtonElement>("[data-timeline-replaced]")!;
  expect(fold.textContent).toBe("Replaced pick · 11:05 · Bot to bot, like Reddit");
  expect(host.textContent).not.toContain("i thot this is bot to bot forum");
  await act(async () => fold.click());
  const old = host.querySelector<HTMLElement>("[data-timeline-pick][data-old]")!;
  expect(old.querySelector(".timeline-key")?.textContent).toBe("Bot to bot, like Reddit");
  expect(old.textContent).toContain("i thot this is bot to bot forum, not me?");
  expect(old.querySelector(".timeline-said span")?.textContent).toMatch(/^Edward · /);
  expect(old.querySelector(".timeline-label time")?.textContent).toMatch(/^replaced · (?:2026-)?11-17 11:18$/);
  expect(strokes("replaced")).toBe(1);
  expect(strokes("route")).toBe(1);
  expect([...forum.querySelectorAll(".timeline-tweaks q")].map((tweak) => tweak.textContent)).toEqual(["im wondering if it should have a small title up top so ppl know what it is", "humans can reply too if they want, but its made for the bots"]);
  expect(host.querySelector(".timeline-hint")?.textContent).toMatch(/^Scroll to move · Ctrl\+scroll to zoom\d+%$/);
  const search = host.querySelector<HTMLInputElement>(".timeline-search input")!;
  expect(search.placeholder).toBe("Search picks and your words");
  await type(search, "reddit");
  expect(picked().map((pick) => pick.querySelector(".timeline-key")?.textContent)).toEqual(["Forum look"]);
});

it("pairs a crossed picture by its caption, and an uncaptioned one only with the option left over", async () => {
  const text = "# Decision timeline\n\n## 2026-11-17 10:00 | Header look | current\n- Picked: C - big title\n- Over: A - no title; B - small title\n- Over pictures: C:\\Users\\me\\.orbit\\attachments\\b.png (B - small title); C:\\Users\\me\\.orbit\\attachments\\a.png\n";
  picks(() => new Response(JSON.stringify({ name: "decisions.md", text, entries: parseTimeline(text).entries }), { status: 200 }));
  await openTimeline("b-pair");
  await until(() => picked().length > 0);
  expect([...picked()[0]!.querySelectorAll("[data-timeline-out]")].map((out) => [out.textContent, out.querySelector("img")?.getAttribute("src")?.split("/").pop()])).toEqual([["A - no title", "a.png"], ["B - small title", "b.png"]]);
});

it("loads a room pick's own file through the room it was picked in", async () => {
  const text = "# Decision timeline\n\n## 2026-11-17 10:00 | Header look | current\n- Picked: C - big title\n- Picture: C:\\w\\c.png (C - big title)\n- Over: A - no title\n- Over pictures: C:\\w\\a.png (A - no title)\n- Files: C:\\w\\shot.png\n- Thread: room1\n";
  picks(() => new Response(JSON.stringify({ name: "decisions.md", text, entries: parseTimeline(text).entries }), { status: 200 }));
  await openTimeline("b-room");
  await until(() => picked().length > 0);
  expect([...picked()[0]!.querySelectorAll("img")].map((img) => img.getAttribute("src"))).toEqual(
    ["C:\\w\\a.png", "C:\\w\\c.png", "C:\\w\\shot.png"].map((path) => `/api/threads/room1/linked-file?path=${encodeURIComponent(path)}`),
  );
});

it("keeps the search text and an open replaced pick after a tab switch and back", async () => {
  pickList();
  await openTimeline("b-switch");
  await until(() => host.querySelector(".timeline-search input") !== null);
  await type(host.querySelector<HTMLInputElement>(".timeline-search input")!, "forum");
  await act(async () => host.querySelector<HTMLButtonElement>("[data-timeline-replaced]")!.click());
  await render({ item: item("C:\\w\\a.png", "image"), hidden: false });
  expect(host.querySelector(".timeline-pane")).toBeNull();
  await openTimeline("b-switch");
  await until(() => host.querySelector(".timeline-search input") !== null);
  expect(host.querySelector<HTMLInputElement>(".timeline-search input")!.value).toBe("forum");
  expect(host.querySelector("[data-timeline-replaced]")?.getAttribute("aria-expanded")).toBe("true");
});

it("opens on the newest pick again after panning, reopening, and clearing search", async () => {
  pickList();
  const newestAtStart = () => {
    expect(picked().at(-1)?.querySelector(".timeline-key")?.textContent).toBe("Timeline place");
    expect(host.querySelector<HTMLElement>(".timeline-sheet")?.style.transform).toBe("translate(4px, 0px) scale(0.86)");
  };
  await openTimeline("b-reopen");
  await until(() => picked().length > 0);
  newestAtStart();
  await act(async () => {
    host.querySelector(".timeline-canvas")!.dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 500 }), { ctrlKey: { value: false } }));
  });
  expect(host.querySelector<HTMLElement>(".timeline-sheet")?.style.transform).toBe("translate(4px, -500px) scale(0.86)");
  await render({ item: item("C:\\w\\a.png", "image"), hidden: false });
  expect(host.querySelector(".timeline-canvas")).toBeNull();
  await openTimeline("b-reopen");
  await until(() => picked().length > 0);
  newestAtStart();

  const search = host.querySelector<HTMLInputElement>(".timeline-search input")!;
  await type(search, "speed board");
  expect(picked()[0]?.querySelector(".timeline-key")?.textContent).toBe("Speed board look");
  await act(async () => {
    host.querySelector(".timeline-canvas")!.dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -100 }), { ctrlKey: { value: true }, clientX: { value: 0 }, clientY: { value: 0 } }));
  });
  expect(host.querySelector(".timeline-hint b")?.textContent).toBe("110%");
  await type(search, "");
  newestAtStart();
});

it("returns to the newest pick if reopened before the pane finishes closing", async () => {
  pickList();
  await openTimeline("b-reopen-during-exit");
  await until(() => picked().length > 0);
  const sheet = host.querySelector<HTMLElement>(".timeline-sheet")!;
  await act(async () => {
    host.querySelector(".timeline-canvas")!.dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 500 }), { ctrlKey: { value: false } }));
  });
  await openTimeline("b-reopen-during-exit", true);
  expect(sheet.style.transform).toBe("translate(4px, -500px) scale(0.86)");
  await openTimeline("b-reopen-during-exit");
  expect(sheet.style.transform).toBe("translate(4px, 0px) scale(0.86)");
});

it("opens at the newest pick at the bottom, and keeps it there as picks land unless scrolled up", async () => {
  // happy-dom lays nothing out: the canvas is 600px tall and each pick 300px
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-canvas") ? 600 : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-sheet") ? 100 + 300 * this.querySelectorAll("[data-timeline-pick]").length : 0; });
  let text = timeline;
  picks(() => new Response(JSON.stringify({ entries: parseTimeline(text).entries }), { status: 200 }));
  const y = () => Number(/translate\(4px, (-?[\d.]+)px\) scale\(0\.86\)/.exec(host.querySelector<HTMLElement>(".timeline-sheet")!.style.transform)![1]);
  const bottom = (count: number) => 600 - (100 + 300 * count) * 0.86;
  const newest = () => picked().at(-1)?.querySelector(".timeline-key")?.textContent;
  const wheel = (deltaY: number) => act(async () => {
    host.querySelector(".timeline-canvas")!.dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY }), { ctrlKey: { value: false }, clientX: { value: 0 }, clientY: { value: 0 } }));
  });
  const land = async (key: string, at: string, count: number) => {
    text += `\n## 2026-11-18 ${at} | ${key} | current\n- Picked: A\n`;
    await act(async () => noteMemoryFrame({ kind: "memory.changed", botId: "b-bottom" }, { hydrated: true, bots: [{ id: "b-bottom", threadId: "t1" }] }));
    await until(() => picked().length === count);
    expect(newest()).toBe(key);
  };

  await openTimeline("b-bottom");
  await until(() => picked().length === 5);
  expect(newest()).toBe("Timeline place");
  expect(y()).toBeCloseTo(bottom(5));
  await wheel(-300);
  expect(y()).toBeCloseTo(bottom(5) + 300);
  await render({ item: item("C:\\w\\a.png", "image"), hidden: false });
  await openTimeline("b-bottom");
  await until(() => picked().length === 5);
  expect(y()).toBeCloseTo(bottom(5));

  const search = host.querySelector<HTMLInputElement>(".timeline-search input")!;
  await type(search, "forum");
  // the one result opens the replaced pick its words came from, so both rest at the bottom
  expect(y()).toBeCloseTo(bottom(2));
  await type(search, "");
  expect(y()).toBeCloseTo(bottom(5));

  await land("New look", "09:00", 6);
  expect(y()).toBeCloseTo(bottom(6));
  await wheel(-200);
  await land("Newer look", "10:00", 7);
  expect(y()).toBeCloseTo(bottom(6) + 200);

  await openTimeline("b-bottom-2");
  await until(() => picked().length === 7);
  expect(y()).toBeCloseTo(bottom(7));
});

it("follows the newest pick down when a tweak grows it, unless scrolled up", async () => {
  let extra = 0;
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-canvas") ? 600 : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-sheet") ? 100 + 300 * this.querySelectorAll("[data-timeline-pick]").length + extra : 0; });
  let text = timeline;
  picks(() => new Response(JSON.stringify({ entries: parseTimeline(text).entries }), { status: 200 }));
  const y = () => Number(/translate\(4px, (-?[\d.]+)px\) scale\(0\.86\)/.exec(host.querySelector<HTMLElement>(".timeline-sheet")!.style.transform)![1]);
  const bottom = (count: number) => 600 - (100 + 300 * count + extra) * 0.86;
  const tweak = async (said: string, grew: number) => {
    extra += grew;
    text += `\n- Tweak 2026-11-17 12:3${extra / 100}: "${said}"`;
    await act(async () => noteMemoryFrame({ kind: "memory.changed", botId: "b-tweak" }, { hydrated: true, bots: [{ id: "b-tweak", threadId: "t1" }] }));
    await until(() => host.querySelectorAll(".timeline-tweaks q").length > 0 && picked().at(-1)?.textContent?.includes(said) === true);
  };

  await openTimeline("b-tweak");
  await until(() => picked().length === 5);
  expect(y()).toBeCloseTo(bottom(5));
  await tweak("one more thing", 100);
  expect(y()).toBeCloseTo(bottom(5));
  await tweak("and another", 100);
  expect(y()).toBeCloseTo(bottom(5));

  await act(async () => {
    host.querySelector(".timeline-canvas")!.dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -300 }), { ctrlKey: { value: false }, clientX: { value: 0 }, clientY: { value: 0 } }));
  });
  const up = y();
  await tweak("a third", 100);
  expect(y()).toBe(up);
});

it("keeps the newest pick at the bottom when the pane resizes, unless scrolled up", async () => {
  let tall = 600;
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-canvas") ? tall : 0; });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-sheet") ? 100 + 300 * this.querySelectorAll("[data-timeline-pick]").length : 0; });
  const watchers: (() => void)[] = [];
  vi.stubGlobal("ResizeObserver", class { constructor(run: () => void) { watchers.push(run); } observe() {} disconnect() {} });
  picks(() => new Response(JSON.stringify({ entries: parseTimeline(timeline).entries }), { status: 200 }));
  const y = () => Number(/translate\(4px, (-?[\d.]+)px\) scale\(0\.86\)/.exec(host.querySelector<HTMLElement>(".timeline-sheet")!.style.transform)![1]);
  const bottom = (count: number) => tall - (100 + 300 * count) * 0.86;
  const resize = (to: number) => act(async () => { tall = to; for (const run of watchers) run(); });

  await openTimeline("b-resize");
  await until(() => picked().length === 5);
  await resize(400);
  expect(y()).toBeCloseTo(bottom(5));
  await resize(800);
  expect(y()).toBeCloseTo(bottom(5));

  await act(async () => {
    host.querySelector(".timeline-canvas")!.dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -300 }), { ctrlKey: { value: false }, clientX: { value: 0 }, clientY: { value: 0 } }));
  });
  const up = y();
  await resize(500);
  expect(y()).toBe(up);
});

it("orders days and picks by the current pick, even when a newer tap lost to it", async () => {
  const text = `# Decision timeline

## 2026-11-14 10:00 | Old choice | current
- Picked: A

## 2026-11-17 09:00 | Morning choice | current
- Picked: A

## 2026-11-17 10:00 | Latest choice | current
- Picked: B
- At: ${new Date(2026, 10, 17, 10, 0, 35).getTime()}

## 2026-11-17 10:00 (2) | Earlier choice | current
- Picked: A
- At: ${new Date(2026, 10, 17, 10, 0, 15).getTime()}

## 2026-11-18 10:00 | Old choice | replaced by 2026-11-14 10:00
- Picked: B
- Tapped: yes
`;
  picks(() => new Response(JSON.stringify({ entries: parseTimeline(text).entries }), { status: 200 }));
  await openTimeline("b-order");
  await until(() => picked().length > 0);
  expect([...host.querySelectorAll("[data-timeline-day]")].map((day) => day.getAttribute("data-timeline-day"))).toEqual(["2026-11-14", "2026-11-17"]);
  expect(picked().map((pick) => pick.querySelector(".timeline-key")?.textContent)).toEqual(["Old choice", "Morning choice", "Earlier choice", "Latest choice"]);
});

it("opens with the retyped pick at its latest action time even when its heading still dates the tap", async () => {
  for (const day of [17, 18]) {
    const pick = (key: string, messageId: string, date: number, hour: number, tapped = false) => ({
      kind: "pick" as const, key, messageId, questionId: `${key}-question`, thread: "t1", at: new Date(2026, 10, date, hour).getTime(),
      picked: "B - blue cards", said: "I choose B", tapped,
    });
    const text = applyPicks("", [pick("Forum", "m1", 17, 10, true), pick("Settings", "m2", 17, 11), pick("Forum", "m3", day, 12)])!.text;
    expect(text).toContain("## 2026-11-17 10:00 | Forum | current");
    picks(() => new Response(JSON.stringify({ entries: parseTimeline(text).entries }), { status: 200 }));
    await openTimeline(`b-retyped-${day}`);
    await until(() => named("Forum")?.querySelector("q")?.textContent === "I choose B" && picked().length === 2);
    expect(picked().map((row) => row.querySelector(".timeline-key")?.textContent)).toEqual(["Settings", "Forum"]);
    expect(named("Forum").closest("section")?.querySelector("[data-timeline-day]")?.getAttribute("data-timeline-day")).toBe(`2026-11-${day}`);
    expect(named("Forum").querySelector("time")?.textContent).toContain("12:00");
    expect(named("Forum").querySelector(".timeline-said span")?.textContent).toContain("12:00");
    await render({ hidden: true });
  }
});

it("shows the text of an unbound pick without printing its heading time", async () => {
  const text = '# Decision timeline\n\n## 2026-11-17 10:00 | Forum | current\n- Picked: B - blue cards\n- Said: "I choose B"\n- Binding: unbound\n';
  picks(() => new Response(JSON.stringify({ entries: parseTimeline(text).entries }), { status: 200 }));
  await openTimeline("b-unbound");
  await until(() => picked().length === 1);
  expect(named("Forum").querySelector("[data-won]")?.textContent).toBe("B - blue cards");
  expect(named("Forum").querySelector(".timeline-said span")?.textContent).toBe("Edward");
  expect(named("Forum").querySelector("time, img")).toBeNull();
  expect([...host.querySelectorAll("[data-timeline-day]")].map((day) => day.getAttribute("data-timeline-day"))).toEqual(["2026-11-17"]);
});

it("sorts a text-only pick by its day, below an older day's timed pick", async () => {
  const text = '# Decision timeline\n\n## 2026-11-14 10:00 | Header | current\n- Picked: A - small\n\n## 2026-11-17 | Forum | current\n- Picked: B - blue cards\n- Said: "I choose B"\n- Binding: unbound\n';
  picks(() => new Response(JSON.stringify({ entries: parseTimeline(text).entries }), { status: 200 }));
  await openTimeline("b-unbound-day");
  await until(() => picked().length === 2);
  expect(picked().map((pick) => pick.querySelector(".timeline-key")?.textContent)).toEqual(["Header", "Forum"]);
  expect([...host.querySelectorAll("[data-timeline-day]")].map((day) => day.getAttribute("data-timeline-day"))).toEqual(["2026-11-14", "2026-11-17"]);
  expect(named("Forum").querySelector("time")).toBeNull();
});

it("a right drag on a phone that starts on the tab strip or the Timeline canvas stays theirs: the pane neither moves nor closes", async () => {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} })));
  pickList();
  await act(async () => showTimeline("t1"));
  await openTimeline("b-phone-swipe");
  await until(() => Boolean(document.querySelector(".timeline-canvas")));
  const aside = document.querySelector<HTMLElement>("aside.show-pane")!;
  for (const from of [document.querySelector(".show-pane-tabs [role='tab']")!, document.querySelector(".timeline-canvas")!]) {
    await touch("touchstart", [[100, 300]], from, 400);
    await touch("touchmove", [[200, 300]], from);
    expect(aside.style.transform).toBe("");
    await touch("touchmove", [[300, 300]], from);
    await touch("touchend", [], from);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
    expect(aside.style.transform).toBe("");
  }
  let thread: string | null = null;
  function Probe() { thread = useTimelineThread(); return null; }
  await act(async () => root.render(createElement(Probe)));
  expect(thread).toBe("t1");
});

it("moves with scroll and a drag, zooms with Ctrl+scroll and a pinch, and shows the zoom in the corner", async () => {
  pickList();
  await openTimeline("b-move");
  await until(() => picked().length > 0);
  const canvas = host.querySelector<HTMLElement>(".timeline-canvas")!;
  const sheet = () => host.querySelector<HTMLElement>(".timeline-sheet")!.style.transform;
  const zoom = () => host.querySelector(".timeline-hint b")?.textContent;
  expect(sheet()).toBe("translate(4px, 0px) scale(0.86)");
  expect(zoom()).toBe("86%");
  // happy-dom's WheelEvent drops its modifier keys and point
  const wheel = (init: WheelEventInit) => act(async () => {
    canvas.dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init }), { ctrlKey: { value: init.ctrlKey ?? false }, clientX: { value: 0 }, clientY: { value: 0 } }));
  });
  await wheel({ deltaY: 100 });
  expect(sheet()).toBe("translate(4px, -100px) scale(0.86)");
  await wheel({ deltaY: -100, ctrlKey: true });
  expect(zoom()).toBe("110%");
  const pointer = (kind: string, x: number, y: number, pointerId = 1) => canvas.dispatchEvent(new PointerEvent(kind, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, pointerId, pointerType: "touch" }));
  const scale = () => Number(/scale\(([\d.]+)\)/.exec(sheet())![1]);
  const before = scale();
  await act(async () => { pointer("pointerdown", 100, 100); pointer("pointermove", 102, 101); });
  expect(scale()).toBe(before);
  const still = sheet();
  await act(async () => { pointer("pointermove", 160, 140); pointer("pointerup", 160, 140); });
  expect(sheet()).not.toBe(still);
  await act(async () => { pointer("pointerdown", 100, 200, 1); pointer("pointerdown", 200, 200, 2); pointer("pointermove", 50, 200, 1); pointer("pointermove", 250, 200, 2); pointer("pointerup", 50, 200, 1); pointer("pointerup", 250, 200, 2); });
  expect(scale()).toBeGreaterThan(before * 1.5);
  const open = named("Map on phone").querySelector<HTMLButtonElement>("[data-won] button")!;
  await act(async () => { pointer("pointerdown", 10, 10); pointer("pointermove", 80, 80); pointer("pointerup", 80, 80); open.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
  expect(document.querySelector("[data-media-viewer]")).toBeNull();
});

it("keeps a pinch's move at the canvas edge, and moves the canvas with the arrow keys", async () => {
  pickList();
  await openTimeline("b-edge");
  await until(() => picked().length > 0);
  const canvas = host.querySelector<HTMLElement>(".timeline-canvas")!;
  const sheet = host.querySelector<HTMLElement>(".timeline-sheet")!;
  Object.defineProperties(canvas, { clientWidth: { value: 400 }, clientHeight: { value: 600 } });
  Object.defineProperties(sheet, { offsetWidth: { value: 1000 }, offsetHeight: { value: 2000 } });
  const view = () => /translate\((-?[\d.]+)px, (-?[\d.]+)px\) scale\(([\d.]+)\)/.exec(sheet.style.transform)!.slice(1).map(Number);
  expect(view()).toEqual([4, 0, 0.86]);
  const pointer = (kind: string, x: number, pointerId: number) => canvas.dispatchEvent(new PointerEvent(kind, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: 200, pointerId, pointerType: "touch" }));
  await act(async () => { pointer("pointerdown", 100, 1); pointer("pointerdown", 200, 2); pointer("pointermove", 260, 2); pointer("pointerup", 100, 1); pointer("pointerup", 260, 2); });
  const [x, y, scale] = view();
  expect(scale).toBeCloseTo(1.376);
  expect(x).toBeCloseTo(180 - (180 - 34) * 1.6);
  expect(y).toBeCloseTo(200 - 200 * 1.6);
  const label = named("Forum look").querySelector<HTMLElement>("[data-label]")!;
  await act(async () => { label.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
  expect(view()[0]).toBeCloseTo(x - 40);
  await act(async () => { label.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })); });
  expect(view()[1]).toBeCloseTo(y - 40);
});

const glideSetup = async (botId: string, mounting = false) => {
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((frame) => (frames.set(++next, frame), next));
  vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => void frames.delete(id));
  if (mounting) {
    const many = "# Decision timeline\n\n" + Array.from({ length: 40 }, (_, i) => `## 2026-10-${String(1 + (i % 28)).padStart(2, "0")} ${10 + Math.floor(i / 28)}:00 | Question ${i} | current\n- Picked: A${i}\n- Over: B${i}\n`).join("\n");
    picks(() => new Response(JSON.stringify({ name: "decisions.md", text: many, entries: parseTimeline(many).entries }), { status: 200 }));
  } else pickList();
  await openTimeline(botId);
  await until(() => picked().length > 0);
  const canvas = host.querySelector<HTMLElement>(".timeline-canvas")!;
  const sheet = host.querySelector<HTMLElement>(".timeline-sheet")!;
  Object.defineProperties(canvas, { clientWidth: { value: 400 }, clientHeight: { value: 600 } });
  // a sheet that grows with the rows mounted, so older rows landing above can move the view
  Object.defineProperties(sheet, { offsetWidth: { value: 1000 }, offsetHeight: mounting ? { get: () => 100 * picked().length } : { value: 2000 } });
  const y = () => Number(/translate\(-?[\d.]+px, (-?[\d.]+)px\)/.exec(sheet.style.transform)![1]);
  const chip = (end: string) => host.querySelector<HTMLElement>(`.timeline-canvas > [data-end="${end}"]`)!;
  const tap = (end: string) => act(async () => { chip(end).dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
  const play = async (ms: number) => {
    const seen: number[] = [];
    for (let at = 0; at <= ms; at += 40) {
      const due = [...frames.values()];
      frames.clear();
      await act(async () => { due.forEach((frame) => frame(at)); });
      seen.push(y());
    }
    return seen;
  };
  return { canvas, frames, y, tap, play };
};

it("glides from the top to the newest pick and back to the oldest, through the positions between", async () => {
  const { y, tap, play } = await glideSetup("b-glide");
  expect(y()).toBe(0);
  await tap("newest");
  const down = await play(600);
  expect(down.at(-1)).toBe(-1120);
  expect(down.filter((at) => at < 0 && at > -1120).length).toBeGreaterThan(3);
  expect(down).toEqual(down.toSorted((a, b) => b - a));
  await tap("oldest");
  const up = await play(600);
  expect(up.at(-1)).toBe(44);
  expect(up.filter((at) => at > -1120 && at < 44).length).toBeGreaterThan(3);
});

it("stops the glide at once when a wheel or a drag takes over", async () => {
  const { canvas, frames, y, tap, play } = await glideSetup("b-glide-stop");
  await tap("newest");
  await play(120);
  const held = y();
  expect(held).toBeLessThan(0);
  expect(held).toBeGreaterThan(-1120);
  await act(async () => {
    canvas.dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 10 }), { ctrlKey: { value: false }, clientX: { value: 0 }, clientY: { value: 0 } }));
  });
  expect(frames.size).toBe(0);
  expect(y()).toBe(held - 10);
  await tap("oldest");
  await play(80);
  await act(async () => { canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, clientX: 100, clientY: 100, pointerId: 1, pointerType: "touch" })); });
  expect(frames.size).toBe(0);
});

it("jumps instead under reduced motion", async () => {
  const { frames, y, tap } = await glideSetup("b-glide-still");
  const media = window.matchMedia;
  // SAFETY: reducedMotion() reads only .matches.
  vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : media.call(window, query));
  await tap("newest");
  expect(y()).toBe(-1120);
  expect(frames.size).toBe(0);
});

it("jumps onto the oldest pick under reduced motion when older rows are still to mount", async () => {
  const { y, tap } = await glideSetup("b-glide-mount-still", true);
  expect(picked().length).toBe(8);
  const media = window.matchMedia;
  // SAFETY: reducedMotion() reads only .matches.
  vi.spyOn(window, "matchMedia").mockImplementation((query) => query === "(prefers-reduced-motion: reduce)" ? { matches: true } as MediaQueryList : media.call(window, query));
  await tap("oldest");
  expect(picked().length).toBe(40);
  expect(picked()[0]?.querySelector(".timeline-key")?.textContent).toBe("Question 0");
  expect(y()).toBe(44);
});

it("glides onto the oldest pick when older rows are still to mount", async () => {
  const { y, tap, play } = await glideSetup("b-glide-mount", true);
  await tap("oldest");
  expect(picked().length).toBe(40);
  expect((await play(600)).at(-1)).toBe(44);
  expect(y()).toBe(44);
});

it("draws the newest picks first and the rest a batch a frame", async () => {
  const many = "# Decision timeline\n\n" + Array.from({ length: 40 }, (_, i) => `## 2026-10-${String(1 + (i % 28)).padStart(2, "0")} ${10 + Math.floor(i / 28)}:00 | Question ${i} | current\n- Picked: A${i}\n- Over: B${i}\n`).join("\n");
  picks(() => new Response(JSON.stringify({ name: "decisions.md", text: many, entries: parseTimeline(many).entries }), { status: 200 }));
  const frames: FrameRequestCallback[] = [];
  const raf = vi.spyOn(window, "requestAnimationFrame").mockImplementation((frame) => frames.push(frame));
  await openTimeline("b-many");
  await until(() => picked().length > 0);
  expect(picked().length).toBe(8);
  expect(picked().at(-1)?.querySelector(".timeline-key")?.textContent).toBe("Question 27");
  // the ends wear the hint bar's own class, pinned to the pane, not drawn on the sheet
  const ends = () => [...host.querySelectorAll(".timeline-canvas > button.timeline-hint[data-end]")].map((label) => [label.getAttribute("data-end"), label.textContent]);
  expect(ends()).toEqual([["oldest", "Oldest"], ["newest", "Newest"]]);
  expect(host.querySelector(".timeline-sheet .timeline-hint")).toBeNull();
  while (frames.length) await act(async () => frames.shift()!(0));
  expect(picked().length).toBe(40);
  expect(picked()[0]?.querySelector(".timeline-key")?.textContent).toBe("Question 0");
  expect(ends()).toEqual([["oldest", "Oldest"], ["newest", "Newest"]]);
  raf.mockRestore();
});

it("starts a new search at the newest end, even after one with no results", async () => {
  pickList();
  await openTimeline("b-stale");
  await until(() => picked().length > 0);
  const canvas = host.querySelector<HTMLElement>(".timeline-canvas")!;
  await act(async () => {
    canvas.dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 100 }), { ctrlKey: { value: false }, clientX: { value: 0 }, clientY: { value: 0 } }));
  });
  expect(host.querySelector<HTMLElement>(".timeline-sheet")!.style.transform).toBe("translate(4px, -100px) scale(0.86)");
  const search = host.querySelector<HTMLInputElement>(".timeline-pane input")!;
  await type(search, "zzzz");
  expect(host.querySelector(".timeline-canvas")).toBeNull();
  await type(search, "reddit");
  await until(() => picked().length > 0);
  expect(host.querySelector<HTMLElement>(".timeline-sheet")!.style.transform).toBe("translate(4px, 0px) scale(0.86)");
});

it("gives every pick a keyboard stop, and a mouse let go outside the canvas does not drag on its way back", async () => {
  pickList();
  await openTimeline("b-keys");
  await until(() => picked().length > 0);
  expect(picked().map((pick) => pick.querySelector<HTMLElement>("[data-label]")!.tabIndex)).toEqual(picked().map(() => 0));
  const canvas = host.querySelector<HTMLElement>(".timeline-canvas")!;
  const sheet = () => host.querySelector<HTMLElement>(".timeline-sheet")!.style.transform;
  const before = sheet();
  await act(async () => {
    canvas.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, buttons: 1, clientX: 100, clientY: 100, pointerId: 1, pointerType: "mouse" }));
    canvas.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: -1, buttons: 0, clientX: 180, clientY: 160, pointerId: 1, pointerType: "mouse" }));
    canvas.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, button: -1, buttons: 0, clientX: 220, clientY: 200, pointerId: 1, pointerType: "mouse" }));
  });
  expect(sheet()).toBe(before);
});

it("stops a fling at the sheet's edges", async () => {
  pickList();
  await openTimeline("b-edge");
  await until(() => picked().length > 0);
  const canvas = host.querySelector<HTMLElement>(".timeline-canvas")!;
  const sheet = host.querySelector<HTMLElement>(".timeline-sheet")!;
  Object.defineProperties(canvas, { clientWidth: { value: 300 }, clientHeight: { value: 600 } });
  Object.defineProperties(sheet, { offsetWidth: { value: 500 }, offsetHeight: { value: 1000 } });
  const wheel = (deltaY: number) => act(async () => {
    canvas.dispatchEvent(Object.defineProperties(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY }), { ctrlKey: { value: false }, clientX: { value: 0 }, clientY: { value: 0 } }));
  });
  await wheel(5000);
  expect(sheet.style.transform).toBe("translate(4px, -260px) scale(0.86)");
  await wheel(-9000);
  expect(sheet.style.transform).toBe("translate(4px, 44px) scale(0.86)");
});

it("opens a screenshot, or a picked or crossed picture, in the viewer on one click", async () => {
  pickList();
  await openTimeline("b-viewer");
  await until(() => picked().length > 0);
  const opener = (selector: string) => named("Map on phone").querySelector<HTMLButtonElement>(selector)!;
  expect(document.querySelector("[data-media-viewer]")).toBeNull();
  for (const [selector, name] of [[".timeline-shots button", "map-shot1.png"], ["[data-won] button", "map-pick.png"], ["[data-timeline-out] button", "map-a2.png"]] as const) {
    expect(opener(selector).getAttribute("aria-label")).toBe(`Open Image ${name}`);
    await act(async () => opener(selector).click());
    expect(document.querySelector("[data-media-viewer] img")?.getAttribute("src")).toContain(name);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await until(() => !document.querySelector("[data-media-viewer]"));
    expect(document.querySelector("[data-media-viewer]")).toBeNull();
  }
});

it("consumes Escape when it closes the Timeline, so a card behind it stays", async () => {
  pickList();
  await openTimeline("b-esc");
  await until(() => picked().length > 0);
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  await act(async () => { window.dispatchEvent(escape); });
  expect(escape.defaultPrevented).toBe(true);
});

const press = (key: string) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const viewed = () => document.querySelector("[data-media-viewer] img")?.getAttribute("src") ?? "";
const thumb = (button?: HTMLElement) => button!.querySelector("img")!.getAttribute("src")!;

it("moves to the next and previous picture of the same pick with the arrow keys", async () => {
  pickList();
  await openTimeline("b-arrows");
  await until(() => picked().length > 0);
  const [first, second] = [...named("Map on phone").querySelectorAll<HTMLButtonElement>("button.timeline-open")];
  await act(async () => first!.click());
  expect(viewed()).toBe(thumb(first));
  await press("ArrowLeft");
  expect(viewed()).toBe(thumb(first));
  await press("ArrowRight");
  expect(viewed()).toBe(thumb(second));
  await press("ArrowLeft");
  expect(viewed()).toBe(thumb(first));
});

it("steps through the same attachment in the winner and the screenshots", async () => {
  const entries = [{ id: "2026-11-18", key: "Mock layout", picked: "A", picture: { path: "/attachments/A.png" }, over: [], overPictures: [], files: ["/attachments/A.png", "/attachments/B.png"], tweaks: [] }];
  picks(() => new Response(JSON.stringify({ entries }), { status: 200 }));
  await openTimeline("b-duplicate-pictures");
  await until(() => picked().length > 0);
  const [winner, screenshot] = [...picked()[0]!.querySelectorAll<HTMLButtonElement>("button.timeline-open")];
  await act(async () => winner!.click());
  await press("ArrowRight");
  expect(viewed()).toContain("A.png");
  await press("ArrowRight");
  expect(viewed()).toContain("B.png");
  await press("ArrowLeft");
  expect(viewed()).toContain("A.png");
  await act(async () => screenshot!.click());
  await press("ArrowRight");
  expect(viewed()).toContain("B.png");
});

it("leaves right-click on a picture to the image's own menu, with nothing drawn over it", async () => {
  pickList();
  await openTimeline("b-menu");
  await until(() => picked().length > 0);
  const images = [...named("Map on phone").querySelectorAll("img")];
  expect(images.length).toBeGreaterThan(5);
  for (const img of images) {
    const click = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => { img.dispatchEvent(click); });
    expect(click.defaultPrevented).toBe(false);
  }
  const css = readFileSync("src/components/TimelinePane.css", "utf8");
  expect(css).toMatch(/\.timeline-ink \{[^}]*pointer-events: none/);
  expect(css).not.toMatch(/\.timeline-canvas\[data-grabbing\] \{/);
});

it("pairs a crossed picture whose caption drops its option's letter", async () => {
  const text = "# Decision timeline\n\n## 2026-11-17 10:00 | Forum | current\n- Picked: B - blue cards\n- Over: A - red cards\n- Over pictures: C:\\Users\\me\\.orbit\\attachments\\red.png (red cards)\n";
  picks(() => new Response(JSON.stringify({ name: "decisions.md", text, entries: parseTimeline(text).entries }), { status: 200 }));
  await openTimeline("b-pair-bare");
  await until(() => picked().length > 0);
  expect([...picked()[0]!.querySelectorAll("[data-timeline-out]")].map((out) => [out.textContent, out.querySelector("img")?.getAttribute("src")?.split("/").pop()])).toEqual([["A - red cards", "red.png"]]);
});

it("shows a pick Auto Notes saves while the pane is open", async () => {
  picks(() => new Response(JSON.stringify({ error: "no such topic file" }), { status: 404 }));
  await openTimeline("b-live");
  await until(() => host.querySelector(".timeline-pane .show-media-empty") !== null);
  expect(picked()).toHaveLength(0);
  pickList();
  const saved = { id: "save-1", tool: { name: "memory.save", ok: true } };
  await act(async () => noteMemoryFrame({ kind: "message", threadId: "t1", message: saved }, { hydrated: true, bots: [{ id: "b-live", threadId: "t1" }] }));
  await until(() => picked().length === 5);
  expect(picked()).toHaveLength(5);
});

it.each([
  ["a room save for this bot", "room", false, "b-refresh"],
  ["a save on an earlier task", "earlier", false, undefined],
  ["a save replayed after reconnect", "t1", true, undefined],
] as const)("refreshes the open Timeline after %s", async (_label, threadId, replayed, memoryBotId) => {
  const botId = "b-refresh";
  const bots = [{ id: botId, threadId: "t1", tasks: [{ threadId: "earlier" }] }];
  picks(() => new Response(null, { status: 404 }));
  await openTimeline(botId);
  await until(() => host.querySelector(".timeline-pane .show-media-empty") !== null);
  pickList();
  const save = (id: string, owner?: string) => ({ id, tool: { name: "memory.save", ok: true, memoryBotId: owner } });
  await act(async () => noteMemoryFrame({ kind: "message", threadId, replayed, message: save("other-save", "other-bot") }, { hydrated: true, bots }));
  expect(picked()).toHaveLength(0);
  await act(async () => noteMemoryFrame({ kind: "message", threadId, replayed, message: save("bot-save", memoryBotId) }, { hydrated: true, bots }));
  await until(() => picked().length === 5);
  expect(picked()).toHaveLength(5);
});

it("refreshes the open Timeline when its bot receives a synced pick", async () => {
  const botId = "b-peer-sync";
  const bots = [{ id: botId, threadId: "t1" }];
  const sync = (id: string) => act(async () => noteMemoryFrame({ kind: "memory.changed", botId: id }, { hydrated: true, bots }));
  picks(() => new Response(null, { status: 404 }));
  await openTimeline(botId);
  await until(() => host.querySelector(".timeline-pane .show-media-empty") !== null);
  pickList();
  await sync("other-bot");
  expect(picked()).toHaveLength(0);
  await sync(botId);
  await until(() => picked().length === 5);
  expect(picked()).toHaveLength(5);
});

it.each([503, 404])("shows no Timeline rows that a save refresh could not read again, on %i", async (status) => {
  const botId = `b-failed-refresh-${status}`;
  pickList();
  await openTimeline(botId);
  await until(() => picked().length === 5);
  const refresh = vi.fn(() => new Response(null, { status }));
  picks(refresh);
  const message = { id: "fact-save", tool: { name: "memory.save", ok: true } };
  await act(async () => noteMemoryFrame({ kind: "message", threadId: "t1", message }, { hydrated: true, bots: [{ id: botId, threadId: "t1" }] }));
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(picked()).toHaveLength(0);
});

it("keeps the demo on yesterday and today when opened just after midnight", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 10, 19, 0, 45));
  try {
    picks(() => new Response(JSON.stringify({ name: "decisions.md", text: "", entries: [] }), { status: 200 }));
    await openTimeline("b-sample-midnight");
    await until(() => sampled().length > 0);
    const days = [...host.querySelectorAll<HTMLElement>(".timeline-pane[data-sample] section")];
    expect(days.map((day) => [day.querySelector("[data-timeline-day]")?.getAttribute("data-timeline-day"), day.querySelectorAll("[data-timeline-pick]").length])).toEqual([["2026-11-18", 3], ["2026-11-19", 3]]);
  } finally {
    vi.useRealTimers();
  }
});

it("keeps just one folder pane behind Media after opening Timeline on a phone", async () => {
  phoneMotion();
  await act(async () => { showTimeline("t1"); showFolders("t1"); });
  const props = { source, botId: "b-tabs", hidden: false };
  await render({ ...props, folders: true });
  await until(() => !!document.querySelector(".folders-pane"));
  const folder = document.querySelector(".folders-pane");
  await act(async () => showMedia("t1"));
  await render({ ...props, media: true });
  expect(document.querySelectorAll(".folders-pane")).toHaveLength(1);
  expect(folder?.hasAttribute("data-kept")).toBe(true);
});

it("starts loading a saved Timeline tab only when it follows the open phone tab", async () => {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} })));
  const response = vi.fn(() => new Response(JSON.stringify({ entries: parseTimeline(timeline).entries })));
  picks(response);
  const file = item("last.txt", "text");
  await act(async () => { showItem(file); showMedia("t1"); showTimeline("t1"); showItem(file); });
  const props = { source: { threadId: "t1", messages: [] }, botId: "b-saved-timeline", hidden: false };
  await render({ ...props, item: file });
  expect(response).not.toHaveBeenCalled();
  await act(async () => showMedia("t1"));
  await render({ ...props, media: true });
  expect(response).toHaveBeenCalledTimes(1);
  expect(document.body.querySelector(".timeline-pane[data-kept] .timeline-canvas")).not.toBeNull();
  await render({ ...props, timeline: true });
  expect(document.body.querySelectorAll(".timeline-pane:not([data-kept]) [data-timeline-pick]")).toHaveLength(5);
  expect(response).toHaveBeenCalledTimes(1);
});

it("loads Timeline again on first activation after a failed phone preload", async () => {
  phoneMotion();
  const response = vi.fn()
    .mockReturnValueOnce(new Response(null, { status: 503 }))
    .mockImplementation(() => new Response(JSON.stringify({ entries: parseTimeline(timeline).entries })));
  picks(response);
  await act(async () => { showMedia("t1"); showTimeline("t1"); showMedia("t1"); });
  const props = { source, botId: "b-failed-preload", hidden: false };
  await render({ ...props, media: true });
  expect(response).toHaveBeenCalledTimes(1);
  await render({ ...props, timeline: true });
  expect(response).toHaveBeenCalledTimes(2);
  expect(document.body.querySelectorAll(".timeline-pane:not([data-kept]) [data-timeline-pick]")).toHaveLength(5);
});

it("keeps the pending phone Timeline preload when first activated", async () => {
  phoneMotion();
  let reply!: (response: Response) => void;
  const load = vi.fn(() => new Promise<Response>((resolve) => { reply = resolve; }));
  vi.mocked(fetch).mockImplementation((url) => String(url).includes("/memory/topics/decisions.md") ? load() : Promise.resolve(new Response(null, { status: 404 })));
  await act(async () => { showMedia("t1"); showTimeline("t1"); showMedia("t1"); });
  const props = { source, botId: "b-pending-preload", hidden: false };
  await render({ ...props, media: true });
  expect(load).toHaveBeenCalledTimes(1);
  await render({ ...props, timeline: true });
  expect(document.body.querySelector(".timeline-pane")?.getAttribute("aria-busy")).toBe("true");
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => reply(new Response(JSON.stringify({ entries: parseTimeline(timeline).entries }))));
  expect(document.body.querySelectorAll(".timeline-pane:not([data-kept]) [data-timeline-pick]")).toHaveLength(5);
  expect(load).toHaveBeenCalledTimes(1);
});

it.each([200, 503])("reads Timeline once in the foreground after a late preload failure (%i)", async (status) => {
  phoneMotion();
  let reply!: (response: Response) => void;
  const load = vi.fn<() => Response | Promise<Response>>(() => new Response(JSON.stringify({ entries: parseTimeline(timeline).entries }), { status }))
    .mockImplementationOnce(() => new Promise<Response>((resolve) => { reply = resolve; }));
  picks(load);
  await act(async () => { showMedia("t1"); showTimeline("t1"); showMedia("t1"); });
  const props = { source, botId: `b-late-preload-${status}`, hidden: false };
  await render({ ...props, media: true });
  expect(load).toHaveBeenCalledTimes(1);
  await render({ ...props, timeline: true });
  expect(document.body.querySelector(".timeline-pane")?.getAttribute("aria-busy")).toBe("true");
  expect(load).toHaveBeenCalledTimes(1);
  await act(async () => reply(new Response(null, { status: 503 })));
  expect(load).toHaveBeenCalledTimes(2);
  await render({ ...props, media: true });
  await render({ ...props, timeline: true });
  expect(load, "coming back asks again only for a read that failed").toHaveBeenCalledTimes(status === 503 ? 3 : 2);
  const pane = document.body.querySelector(".timeline-pane:not([data-kept])");
  expect(pane?.querySelectorAll("[data-timeline-pick]")).toHaveLength(status === 200 ? 5 : 0);
  expect(pane?.querySelector("[role=status]")?.textContent).toBe(status === 503 ? "Wink couldn't finish that. Try again." : undefined);
});

it("shows a loading status without flashing the demo while a bot's picks are loading", async () => {
  let reply!: (response: Response) => void;
  vi.mocked(fetch).mockImplementation((url) => (String(url).includes("/memory/topics/decisions.md") ? new Promise<Response>((resolve) => { reply = resolve; }) : Promise.resolve(new Response(null, { status: 404 }))));
  let flashed = false;
  const watch = new MutationObserver(() => { flashed ||= host.querySelector(".timeline-sample") !== null; });
  watch.observe(host, { childList: true, subtree: true });
  await openTimeline("b-no-flash");
  expect(host.querySelector(".timeline-pane")?.getAttribute("aria-busy")).toBe("true");
  expect(host.querySelector(".timeline-pane [role=status]")?.textContent).toBeTruthy();
  await act(async () => reply(new Response(JSON.stringify({ name: "decisions.md", text: timeline, entries: parseTimeline(timeline).entries }), { status: 200 })));
  await until(() => picked().length === 5);
  watch.disconnect();
  expect(flashed).toBe(false);
});

it.each([
  ["en", "Demo. Your picks replace this.", "When you pick an option in a chat, it lands here.", [["Pick a name for the app", "Wink"], ["Where should Settings live?", "Side panel"], ["Font size for chats", "Medium"], ["Dark or light theme?", "Dark"], ["Onboarding: tour or skip?", "Short tour"], ["Ship today or tomorrow?", "Today"]]],
  ["ko", "데모예요. 내 선택이 생기면 바뀌어요.", "채팅에서 고른 선택이 여기에 쌓여요.", [["앱 이름 정하기", "Wink"], ["설정은 어디에 둘까요?", "사이드 패널"], ["채팅 글자 크기", "보통"], ["다크 테마, 라이트 테마?", "다크"], ["온보딩: 둘러보기, 건너뛰기?", "짧은 둘러보기"], ["오늘 출시할까요, 내일 출시할까요?", "오늘"]]],
] as const)("draws a labeled demo Timeline in %s until the first real pick replaces it", async (locale, label, line, rows) => {
  applyLocale(locale);
  const botId = `b-sample-${locale}`;
  picks(() => new Response(JSON.stringify({ name: "decisions.md", text: "", entries: [] }), { status: 200 }));
  await openTimeline(botId);
  await until(() => sampled().length > 0);
  expect(host.querySelector(".timeline-sample small")?.textContent).toBe(label);
  expect(host.querySelector(".timeline-sample .show-media-empty")?.textContent).toBe(line);
  expect(sampled().map((pick) => [pick.querySelector(".timeline-key")?.textContent, pick.querySelector("[data-won]")?.textContent])).toEqual(rows);
  expect(host.querySelectorAll(".timeline-pane[data-sample] [data-timeline-day]")).toHaveLength(2);
  expect(host.querySelectorAll(".timeline-pane[data-sample] .timeline-ink [data-ink=ring]").length).toBe(2 * rows.length);
  const outs = host.querySelectorAll(".timeline-pane[data-sample] [data-timeline-out]").length;
  expect(outs).toBeGreaterThan(0);
  expect(host.querySelectorAll(".timeline-pane[data-sample] .timeline-ink [data-ink=strike]").length).toBe(2 * outs);
  expect(host.querySelectorAll(".timeline-pane[data-sample] .timeline-ink [data-ink=tick]")).toHaveLength(0);
  expect(host.querySelector(".timeline-pane[data-sample] .timeline-canvas")?.closest("[inert]")).toBeNull();
  expect(picked()).toHaveLength(0);
  expect(host.querySelector(".timeline-search")).toBeNull();
  expect(host.querySelectorAll(".timeline-sheet button, .timeline-sheet a")).toHaveLength(0);
  expect(vi.mocked(fetch).mock.calls.every(([, init]) => !init?.method || init.method === "GET")).toBe(true);
  const text = "# Decision timeline\n\n## 2026-11-17 10:00 | Header look | current\n- Picked: C - big title\n- Over: A - no title\n";
  picks(() => new Response(JSON.stringify({ name: "decisions.md", text, entries: parseTimeline(text).entries }), { status: 200 }));
  await act(async () => noteMemoryFrame({ kind: "memory.changed", botId }, { hydrated: true, bots: [{ id: botId, threadId: "t1" }] }));
  await until(() => picked().length === 1);
  expect(sampled()).toHaveLength(0);
  expect(host.querySelector(".timeline-sample")).toBeNull();
  expect(host.querySelector(".timeline-search")).not.toBeNull();
});

it("shows the native error under the filename when Open, Save original HTML, or fallback Open fails", async () => {
  const openFile = vi.fn(async () => { throw new Error("That file no longer exists"); });
  const saveFile = vi.fn(async () => { throw new Error("That file could not be saved"); });
  window.ogb = { openFile, saveFile } as unknown as typeof window.ogb;
  try {
    await render({ item: item("C:\\w\\moved.html", "page"), hidden: false });
    await act(async () => button("Open")!.click());
    await until(() => Boolean(host.querySelector('[role="alert"]')));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("That file no longer exists");

    await act(async () => button("Save original HTML")!.click());
    await until(() => host.querySelector('[role="alert"]')?.textContent === "That file could not be saved");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("That file could not be saved");

    // Failed preview's fallback Open button also surfaces the native error
    answerPage(new Response(null, { status: 404 }));
    await act(async () => button("Reload")!.click());
    await until(() => Boolean(host.querySelector("[data-show-fallback]")));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-show-fallback]")!.click());
    await until(() => Boolean(host.querySelector('[role="alert"]')));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("That file no longer exists");
  } finally {
    Reflect.deleteProperty(window, "ogb");
  }
});

// The tab row laid out as Chromium does: 100 px tabs from 2 px in, each a 78 px name, an 18 px x and a 4 px margin.
const layTabs = (width: number, scrollWidth = 404) => {
  const style = Object.assign(document.createElement("style"), { textContent: readFileSync("src/components/ShowPane.css", "utf8") });
  document.head.append(style);
  onTestFinished(() => style.remove());
  const row = document.querySelector<HTMLElement>(".show-pane-tabs")!;
  Object.defineProperties(row, { scrollWidth: { value: scrollWidth, configurable: true }, clientWidth: { value: width, configurable: true } });
  const left = (el: Element) => 2 + 100 * [...row.querySelectorAll("[data-pane-tab]")].indexOf(el.closest("[data-pane-tab]")!) - row.scrollLeft;
  const box = (el: Element) => el === row ? new DOMRect(0, 0, width, 30)
    : el.matches("[data-tab-close]") ? new DOMRect(left(el) + 78, 6, 18, 18)
    : el.matches('[role="tab"]') ? new DOMRect(left(el), 2, 78, 26)
    : el.matches("[data-pane-tab]") ? new DOMRect(left(el), 2, 100, 26) : new DOMRect();
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) { return box(this); });
  // What a pointer at x lands on: the topmost box there that takes pointer events.
  const under = (x: number) => [...row.querySelectorAll("[data-tab-close]"), ...row.querySelectorAll('[role="tab"]'), ...row.querySelectorAll("[data-pane-tab]"), row]
    .find((el) => { const b = box(el); return x >= b.left && x < b.right && getComputedStyle(el).pointerEvents !== "none"; }) ?? null;
  vi.spyOn(document, "elementFromPoint").mockImplementation((x) => under(x));
  const fire = (x: number, ...types: string[]) => act(async () => { for (const type of types) under(x)!.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 15, pointerType: types.includes("pointerover") ? "mouse" : "touch", button: 0, buttons: type === "pointerdown" ? 1 : 0, detail: type === "click" ? 1 : 0 })); });
  const scrolled = (to: number) => act(async () => { row.scrollLeft = to; row.dispatchEvent(new Event("scroll")); });
  return { row, under, scrolled, move: (x: number) => fire(x, "pointerover", "pointermove"), click: (x: number) => fire(x, "pointerover", "pointermove", "pointerdown", "pointerup", "click"), tap: (x: number) => fire(x, "pointerdown", "pointerup", "click") };
};
it("a phone strip that swipes fades only the ends with more tabs behind them, and rounds the page's corner once the first tab leaves it", async () => {
  vi.stubGlobal("matchMedia", vi.fn((query: string) => ({ matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {} })));
  await openTabs();
  await render({ item: item("C:\\w\\a.png", "image"), source, botId: "b1", hidden: false });
  const row = document.querySelector<HTMLElement>(".show-pane-tabs")!;
  Object.defineProperties(row, { scrollWidth: { value: 600, configurable: true }, clientWidth: { value: 200, configurable: true } });
  const at = (left: number) => act(async () => { row.scrollLeft = left; row.dispatchEvent(new Event("scroll")); });
  const ends = () => [row.style.maskImage.includes("to right, transparent"), row.style.maskImage.endsWith(", transparent)"), row.hasAttribute("data-scrolled")];
  await at(0);
  expect(ends()).toEqual([false, true, false]);
  await at(200);
  expect(ends()).toEqual([true, true, true]);
  await at(400);
  expect(ends()).toEqual([true, false, true]);
  Object.defineProperty(row, "scrollWidth", { value: 200, configurable: true });
  await at(0);
  expect(row.style.maskImage).toBe("");
  expect(document.querySelector("[data-tab-edge]")).toBeNull();
  expect(readFileSync("src/components/PaneTray.css", "utf8")).toMatch(/\.show-pane-tabs:not\(\[data-scrolled\]\) \.show-pane-tab\) > \.verify-watch-frame \{ border-top-left-radius: 0; \}/);
});

it("scrolls the whole selected phone tab into view, including its x", async () => {
  phoneMotion();
  await openTabs();
  await render({ item: item("C:\\w\\a.png", "image"), source, botId: "b1", hidden: false });
  const lay = layTabs(200);
  const scroll = vi.spyOn(lay.row, "scrollBy");
  await lay.scrolled(186);
  await render({ timeline: true, source, botId: "b1", hidden: false });
  expect(scroll).toHaveBeenCalledWith({ left: 66, behavior: "instant" });
});

it("keeps the selected phone tab clear of the soft edge where more tabs wait", async () => {
  phoneMotion();
  await openTabs();
  await render({ item: item("C:\\w\\a.png", "image"), source, botId: "b1", hidden: false });
  const lay = layTabs(410, 500);
  const scroll = vi.spyOn(lay.row, "scrollBy");
  await lay.scrolled(0);
  await render({ timeline: true, source, botId: "b1", hidden: false });
  expect(scroll).toHaveBeenCalledWith({ left: 147, behavior: "instant" });
});

it.each([true, false])("keeps observing the same tab list when selection changes (phone: %s)", async (phone) => {
  if (phone) phoneMotion();
  const observe = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe = observe; disconnect() {} });
  await openTabs();
  await render({ media: true, source, botId: "b1", hidden: false });
  const list = document.querySelector('[role="tablist"]');
  expect(list).not.toBeNull();
  expect(observe.mock.calls.filter(([element]) => element === list)).toHaveLength(1);
  await render({ timeline: true, source, botId: "b1", hidden: false });
  expect(observe.mock.calls.filter(([element]) => element === list)).toHaveLength(1);
});

it("starts at the beginning of a selected phone tab wider than the strip", async () => {
  phoneMotion();
  await openTabs();
  await render({ media: true, source, botId: "b1", hidden: false });
  const lay = layTabs(80);
  const scroll = vi.spyOn(lay.row, "scrollBy");
  await lay.scrolled(186);
  await render({ timeline: true, source, botId: "b1", hidden: false });
  expect(scroll).toHaveBeenCalledWith({ left: 116, behavior: "instant" });
});

it("keeps the selected phone tab's close button on screen: the widest tab fits the row beside + and the pane's x", () => {
  const phone = readFileSync("src/components/ShowPane.css", "utf8").split("@media (max-width: 767px)")[1]!;
  const spare = Number(phone.match(/\.show-pane-tab \{[^}]*max-width: calc\(100vw - (\d+)px\)/)![1]);
  // 4px on the left, two 44px buttons, and a soft edge on each side.
  expect(spare).toBeGreaterThanOrEqual(4 + 2 * 44 + 2 * 24);
  expect(readFileSync("src/components/ShowPane.css", "utf8")).toMatch(/^\.show-pane-tab > \[role="tab"\] \{[^}]*min-width: 0/m);
});

it("keeps the selected phone tab's close button inside the tab border, with the tab's own face behind it", () => {
  const phone = readFileSync("src/components/ShowPane.css", "utf8").split("@media (max-width: 767px)")[1]!;
  const tray = readFileSync("src/components/PaneTray.css", "utf8");
  const close = phone.match(/\.show-pane-tab > \.show-pane-tab-close \{([^}]*)\}/)![1]!;
  const [, inset, border] = tray.match(/\.show-pane \.show-pane-tab::before \{[^}]*inset:\s*(\d+);[^}]*border:\s*([\d.]+)px/)!;
  // The 12px x sits in the middle of its box, clear of the border.
  expect((Number(close.match(/width:\s*(\d+)px/)![1]) - 12) / 2).toBeGreaterThan(Number(inset) + Number(border));
  expect(close).not.toMatch(/background/);
  expect(tray).toMatch(/\.show-pane \.show-pane-tab\[data-selected\]::before \{[^}]*background: var\(--tray-face\)/);
});

it("grays out a tool in the + menu while its tab is open, and offers it again once the tab closes", async () => {
  await openTabs();
  await render({ item: item("C:\\w\\a.png", "image"), source, botId: "b1", hidden: false });
  const add = () => act(async () => host.querySelector<HTMLButtonElement>("[data-pane-add]")!.click());
  const row = (tool: string) => document.querySelector<HTMLButtonElement>(`[data-pane-tools-menu] [data-pane-tool="${tool}"]`)!;
  await add();
  expect(row("media").getAttribute("aria-disabled")).toBe("true");
  expect(row("media").className).toContain("opacity-45");
  await act(async () => row("media").click());
  expect(document.querySelector("[data-pane-tools-menu]")).not.toBeNull();
  await add();
  await act(async () => host.querySelector<HTMLButtonElement>('[data-pane-tab="media"] [data-tab-close]')!.click());
  expect(tabs()).not.toContain("Media");
  await add();
  expect(row("media").hasAttribute("aria-disabled")).toBe(false);
  expect(row("media").className).not.toContain("opacity-45");
  await act(async () => row("media").click());
  expect(tabs()).toContain("Media");
});

function Crew({ team }: { team: WorkerSource }) {
  useShareWorkers("t1", team);
  return null;
}
const crew = (extra: Partial<WorkerSource> = {}): WorkerSource => ({ name: "Crew", runs: [], jobs: { read: () => ({ lines: [], bots: [], people: [], host: "", me: { id: "host", host: true }, working: [] }), onJump() {} }, ...extra });
const rosterRoom = { bots: [], people: [], host: "", me: { id: "host", host: true }, working: [] };
const readCrew = () => buildPeopleRoster({ name: "Crew", room: rosterRoom, directory: [], instances: [], t: fakeT });

it("lists the same tabs in the same order down the desktop rail as across the phone strip", async () => {
  await openTabs();
  const names = async (phone: boolean) => {
    vi.stubGlobal("matchMedia", () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }));
    await act(async () => root.unmount());
    root = createRoot(host);
    await render({ item: item("C:\\w\\a.png", "image"), source, botId: "b1", hidden: false });
    expect(Boolean(document.querySelector(".pane-rail"))).toBe(!phone);
    return tabs();
  };
  const strip = await names(true);
  expect(strip.length).toBeGreaterThan(3);
  expect(await names(false)).toEqual(strip);
});

it("names each rail tab on hover, closes one from its x, and shows the open tab's icon and name in the head", async () => {
  await openTabs();
  await render({ item: item("C:\\w\\a.png", "image"), source, botId: "b1", hidden: false });
  const rail = host.querySelector<HTMLElement>(".pane-rail")!;
  expect([rail.getAttribute("role"), rail.getAttribute("aria-orientation")]).toEqual(["tablist", "vertical"]);
  const items = [...rail.querySelectorAll<HTMLButtonElement>("[data-pane-tab] > [role=tab]")];
  expect(items.map((each) => each.title)).toEqual(tabs());
  expect(items.every((each) => each.querySelector("svg"))).toBe(true);
  const head = () => host.querySelector(".pane-rail-title")!;
  expect(head().textContent).toBe(selected());
  expect(head().querySelector("svg")).not.toBeNull();
  await act(async () => rail.querySelector<HTMLButtonElement>('[data-pane-tab="media"] [data-tab-close]')!.click());
  expect(tabs()).not.toContain("Media");
  await act(async () => openVerifyWatch({ threadId: "t1", owner: "bot", live: false }));
  await render({ item: item("C:\\w\\a.png", "image"), watch: { card, threadId: "t1", live: false }, check: true, source, botId: "b1", hidden: false });
  expect([selected(), head().textContent]).toEqual(["Check", "Check"]);
});

it("shows a rail tab's x on hover or focus, and rings a focused tab inside its box", () => {
  const css = readFileSync("src/components/PaneTray.css", "utf8");
  expect(css).toMatch(/\.pane-rail-item:hover \{ --tab-close-visible: 1; \}/);
  expect(css).toMatch(/\.pane-rail-item:focus-within \{ --tab-close-visible: 1; \}/);
  expect(css).toMatch(/\.pane-rail-item > \[role="tab"\] \{[^}]*outline-offset: -2px/);
});

it("keeps the rail's rule clear of the fillet an open item under it grows, so it never reads as part of the cut", () => {
  const css = readFileSync("src/components/PaneTray.css", "utf8");
  const fillet = Number(css.match(/\.pane-rail-item\[data-selected\]::after \{ --l: (\d+)px;/)![1]);
  const gap = Number(css.match(/^\.pane-rail \{[^}]*gap: (\d+)px;/m)![1]);
  const margin = Number(css.match(/^\.pane-rail-rule \{[^}]*margin: (\d+)px /m)![1]);
  expect(gap + margin - fillet).toBeGreaterThanOrEqual(4);
});

it("lights the open rail item on its outer edge, as the top tab is lit on top, so no highlight runs into the cut", () => {
  const css = readFileSync("src/components/PaneTray.css", "utf8");
  const face = css.match(/\.pane-rail-item\[data-selected\]::before \{([^}]*)\}/)![1];
  expect(face).toContain("box-shadow: inset -1px 0 0 var(--tray-hi);");
});

it("looks through the whole pane only for the tabs a pane without the rail has, so a row that moves restyles nothing", () => {
  const css = ["VerifyWatch", "ShowPane", "PaneTray"].map((name) => readFileSync(`src/components/${name}.css`, "utf8")).join("\n");
  const deep = css.match(/^\s*[^\s{}]*\.(?:show-pane|verify-watch)(?![\w-])[^\s{}]*:has\((?!>)[^{}]*(?=\{)/gm)!;
  expect(deep.map((selector) => selector.trim().split(":has(")[0])).toEqual([".show-pane:not([data-rail])"]);
});

it("names no plain button under a :has(), since then every :has() in the app restyles all buttons below it", () => {
  const sheets = globSync("src/**/*.css").map((file) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, ""));
  expect(sheets.flatMap((css) => css.match(/[^{}]*:has\([^{}~+]*\)[^{}~+,]*[ >]\s*(?::is\()?button(?:\[type[^{}]*)?(?=[\s{,)])[^{}]*(?=\{)/g) ?? []).map((rule) => rule.trim())).toEqual([]);
});

const cssRule = (css: string, selector: string) => Object.fromEntries(css.match(new RegExp(`^${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "m"))![1]!.split(";").map((d) => d.trim().split(/:\s*/)).filter(([k]) => k));

it("draws the open rail item's cut lines as borders on the card border's pixels, mirrored top and bottom", () => {
  const css = readFileSync("src/components/PaneTray.css", "utf8");
  const rule = (selector: string) => cssRule(css, selector);
  const item = ".show-pane .pane-rail-item[data-selected]";
  const fill = rule(`${item}::after`);
  expect(fill.background).not.toContain("var(--tray-edge)");
  const line = rule(`${item} > [role="tab"]::before, ${item} > [role="tab"]::after`);
  const [top, bottom] = [rule(`${item} > [role="tab"]::before`), rule(`${item} > [role="tab"]::after`)];
  expect([line["--l"], line.right, line["box-sizing"], line.width, line.border, line["border-left-width"]]).toEqual([fill["--l"], "calc(100% - var(--l))", "content-box", "var(--l)", "0 solid var(--tray-edge)", "1px"]);
  expect([top.top, top["border-bottom-width"], top["border-bottom-left-radius"]]).toEqual([bottom.bottom, bottom["border-top-width"], bottom["border-top-left-radius"]]);
});

it("holds a pressed rail tab still, since the open item's cut lines ride on it, and dips its icon instead", () => {
  const css = readFileSync("src/components/PaneTray.css", "utf8");
  const dip = readFileSync("src/motion.css", "utf8").match(/:where\(button, \[role="button"\]\):not\(:disabled\):active \{\s*scale: ([\d.]+);/)![1];
  expect(cssRule(css, '.pane-rail-item > [role="tab"]').scale).toBe("none");
  expect(cssRule(css, '.pane-rail-item > [role="tab"]:active > svg').scale).toBe(dip);
});

it.each<[string, boolean, boolean, WorkerSource]>([
  ["a group's chat", true, false, crew({ readRoster: readCrew })],
  ["a bot-to-bot channel", false, false, crew({ jobs: undefined })],
  ["a 1:1 chat", false, false, { name: "Atlas", runs: [] }],
  ["a group's chat on a phone", true, true, crew({ readRoster: readCrew })],
])("%s gets People: %s", async (_, shown, phone, team) => {
  vi.stubGlobal("matchMedia", () => ({ matches: phone, addEventListener() {}, removeEventListener() {} }));
  await openTabs();
  await act(async () => root.render(createElement(Fragment, null, createElement(Crew, { team }), createElement(ShowPane, { item: item("C:\\w\\a.png", "image"), source, botId: "b1", hidden: false }))));
  const people = document.querySelector<HTMLButtonElement>("[data-pane-people] > [role=tab]");
  expect(Boolean(people)).toBe(shown);
  const activity = document.querySelector<HTMLButtonElement>("[data-pane-activity] > [role=tab]");
  expect(Boolean(activity)).toBe(Boolean(team.jobs));
  if (people) {
    expect([people.title, people.getAttribute("aria-selected")]).toEqual(["Members", "false"]);
    expect(people.parentElement!.previousElementSibling).toBe(activity?.parentElement);
    if (!phone) expect(activity?.parentElement?.previousElementSibling?.className).toBe("pane-rail-rule");
  }
  if (phone) {
    expect(activity?.closest(".show-pane-tabs")).toBeTruthy();
    if (people) expect(people.closest(".show-pane-tabs")).toBeTruthy();
  }
});

// Tray colors as the browser resolves them: light-dark() by the skin's scheme, color-mix() in oklab, a gradient by its first stop.
const linear = (c: number) => (c /= 255) <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const oklab = (rgb: number[]) => {
  const [l, m, s] = [[0.4122214708, 0.5363325363, 0.0514459929], [0.2119034982, 0.6806995451, 0.1073969566], [0.0883024619, 0.2817188376, 0.6299787005]].map((row) => Math.cbrt(row.reduce((sum, k, i) => sum + k * linear(rgb[i]!), 0)));
  return [[0.2104542553, 0.793617785, -0.0040720468], [1.9779984951, -2.428592205, 0.4505937099], [0.0259040371, 0.7827717662, -0.808675766]].map((row) => row[0]! * l! + row[1]! * m! + row[2]! * s!);
};
const srgb = ([L, a, b]: number[]) => {
  const [l, m, s] = [[1, 0.3963377774, 0.2158037573], [1, -0.1055613458, -0.0638541728], [1, -0.0894841775, -1.291485548]].map((row) => (row[0]! * L! + row[1]! * a! + row[2]! * b!) ** 3);
  return [[4.0767416621, -3.3077115913, 0.2309699292], [-1.2684380046, 2.6097574011, -0.3413193965], [-0.0041960863, -0.7034186147, 1.707614701]].map((row) => {
    const c = Math.max(0, row[0]! * l! + row[1]! * m! + row[2]! * s!);
    return Math.min(255, 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
  });
};
const split = (args: string) => {
  const out = [""];
  let depth = 0;
  for (const ch of args) {
    if (ch === "," && !depth) out.push("");
    else { depth += ch === "(" ? 1 : ch === ")" ? -1 : 0; out[out.length - 1] += ch; }
  }
  return out.map((each) => each.trim());
};
const tone = (expr: string, vars: Record<string, string>, light: boolean): number[] => {
  const [, fn, args = ""] = expr.trim().match(/^([\w-]+)\((.*)\)$/s) ?? [];
  if (fn === "var") return tone(vars[args.trim()]!, vars, light);
  if (fn === "light-dark") return tone(split(args)[light ? 0 : 1]!, vars, light);
  if (fn === "linear-gradient") return tone(split(args)[1]!, vars, light);
  if (fn === "rgb") return args.split(/[\s/]+/).filter(Boolean).map(Number);
  if (fn === "color-mix") {
    const [, first, second] = split(args);
    const [, color, share] = first!.match(/^(.*\S)\s+([\d.]+)%$/)!;
    const [x, y] = [tone(color!, vars, light), tone(second!, vars, light)].map(oklab);
    return srgb(x!.map((v, i) => v * Number(share) / 100 + y![i]! * (1 - Number(share) / 100)));
  }
  const hex = expr.trim().slice(1);
  return [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16)).concat(hex.length === 8 ? parseInt(hex.slice(6), 16) / 255 : []);
};
const over = (top: number[], bottom: number[], alpha = 1) => bottom.slice(0, 3).map((c, i) => c + (top[i]! - c) * (top[3] ?? 1) * alpha);
const ratio = (a: number[], b: number[]) => {
  const [hi, lo] = [a, b].map((rgb) => rgb.slice(0, 3).reduce((sum, c, i) => sum + linear(c) * [0.2126, 0.7152, 0.0722][i]!, 0)).sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};

it("keeps the rail's icons at 3:1 on the rail and on the open item's face, and People's text at 4.5:1, in every skin", () => {
  const skins = ["src/styles.css", "src/skins/fresh-dark.css", "src/skins/tool-skins.css", "src/skins/mono-hud.css"].map((file) => readFileSync(file, "utf8")).join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
  const tray = readFileSync("src/components/PaneTray.css", "utf8");
  const declared = (body: string) => Object.fromEntries([...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map(([, name, value]) => [name!, value!.trim()]));
  const blocks = [...skins.matchAll(/([^{}]*)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector!.replace(/@[\w-]+[^;{}]*;/g, "").trim(), body: body! }));
  const root = Object.assign({}, ...blocks.filter((block) => /^(:root|@theme)\b/.test(block.selector)).map((block) => declared(block.body)));
  const own = (id: string) => Object.assign({}, ...blocks.filter((block) => block.selector.split(",").some((each) => each.trim() === `[data-skin="${id}"]`)).map((block) => declared(block.body)));
  const shades = declared(tray.match(/^\.show-pane \{([^}]*)\}/m)![1]!);
  const idle = tray.match(/^\.pane-rail-item \{[^}]*?[;\s]color: ([^;]+);/m)![1]!;
  const dim = Number(tray.match(/^\.pane-rail-item > \[role="tab"\] > svg \{[^}]*opacity: ([\d.]+);/m)![1]);
  const open = tray.match(/\.pane-rail-item\[data-selected\] > \[role="tab"\] > svg \{[^}]*color: ([^;]+);/)![1]!;
  const faces = [...tray.matchAll(/--rail-face(?:-end)?: ([^;]+);/g)].map(([, face]) => face!);
  expect(faces.length).toBeGreaterThanOrEqual(6);
  for (const id of SKIN_IDS) {
    const vars = { ...root, ...own(id), ...shades };
    const color = (expr: string) => tone(expr, vars, LIGHT_SKIN_IDS.has(id));
    for (const bay of [color("var(--tray-bay-top)"), color("var(--tray-bay)")]) expect(ratio(over(over(color(idle), bay), bay, dim), bay), `${id} idle`).toBeGreaterThanOrEqual(3);
    for (const face of faces.map(color)) expect(ratio(over(color(open), face), face), `${id} open`).toBeGreaterThanOrEqual(3);
    const well = color("var(--tray-well)");
    // A name can sit in the list's top recess; a row's second line starts below it.
    for (const ground of [well, over(color("var(--tray-recess)"), well)]) expect(ratio(over(color("var(--color-ink)"), ground), ground), `${id} name`).toBeGreaterThanOrEqual(4.5);
    expect(ratio(over(color("var(--color-ink-secondary)"), well), well), `${id} second line`).toBeGreaterThanOrEqual(4.5);
  }
});

// A crowded rail laid out as Chromium does: 34 px items with a 4 px gap from 18 px in.
const layRail = (height: number) => {
  const rail = host.querySelector<HTMLElement>(".pane-rail")!;
  const rows = [...rail.querySelectorAll<HTMLElement>("[data-pane-tab], [data-pane-people], .pane-rail-add")];
  Object.defineProperties(rail, { scrollHeight: { value: rows.length * 38 + 18, configurable: true }, clientHeight: { value: height, configurable: true } });
  const y = (el: Element) => 118 + 38 * rows.indexOf(el.closest("[data-pane-tab], [data-pane-people], .pane-rail-add")!) - rail.scrollTop;
  const box = (el: Element) => el === rail ? new DOMRect(0, 100, 42, height)
    : new DOMRect(3, y(el), 35, el.closest(".pane-rail-add") ? 28 : 34);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) { return box(this); });
  const scroll = vi.spyOn(rail, "scrollBy");
  // What a pointer at y lands on: the topmost row there that takes pointer events.
  vi.spyOn(document, "elementFromPoint").mockImplementation((x, yAt) => {
    if (x < 3 || x > 38) return null;
    const hit = rows.find((row) => { const b = box(row); return yAt >= b.top && yAt < b.top + b.height; });
    return hit?.querySelector('[role="tab"], [data-pane-add]') ?? null;
  });
  return { rail, rows, scroll, box };
};

it("scrolls a clipped rail tab into view and keeps the add button reachable", async () => {
  seenRosters.length = 0;
  const css = readFileSync("src/components/PaneTray.css", "utf8");
  expect(css).toMatch(/\.pane-rail \{[^}]*overflow-y: auto/);
  await openTabs();
  await act(async () => { for (let i = 0; i < 26; i++) showItem(item(`C:\\w\\file${i}.txt`, "text")); });
  await render({ item: item("C:\\w\\file0.txt", "text"), source, botId: "b1", hidden: false });
  const lay = layRail(400);
  expect(lay.rows.length).toBeGreaterThan(10);
  await render({ item: item("C:\\w\\file25.txt", "text"), source, botId: "b1", hidden: false });
  expect(lay.scroll).toHaveBeenCalled();
  expect(lay.scroll.mock.calls[0]?.[0]).toMatchObject({ behavior: "instant" });
  // SAFETY: the rail effect always calls scrollBy with the options object.
  const top = (lay.scroll.mock.calls[0]?.[0] as ScrollToOptions)?.top ?? 0;
  expect(top).toBeGreaterThan(0);
  // the newly selected tab takes a real pointer hit once scrolled into view
  lay.rail.scrollTop = top;
  const tab25 = host.querySelector<HTMLElement>("[data-pane-tab][data-selected]")!;
  const center = lay.box(tab25);
  expect(document.elementFromPoint(center.x + 4, center.y + center.height / 2)?.closest("[data-pane-tab]")).toBe(tab25);
  // and the add button is one scroll away at the bottom
  lay.rail.scrollTop = lay.rail.scrollHeight - 400;
  const add = host.querySelector<HTMLElement>(".pane-rail-add")!;
  const addBox = lay.box(add);
  expect(addBox.top).toBeGreaterThanOrEqual(100);
  expect(addBox.top + addBox.height).toBeLessThanOrEqual(500);
  expect(document.elementFromPoint(addBox.x + 4, addBox.y + 4)?.closest(".pane-rail-add")).toBe(add);
});

it("leaves room inside the scroller for the selected tab to overlap the frame", () => {
  const css = readFileSync("src/components/PaneTray.css", "utf8");
  const rail = css.match(/\.pane-rail \{[^}]*\}/)![0];
  expect(rail).toContain("width: calc(var(--rail) + 1px)");
  expect(rail).toContain("padding-left: 1px");
});

it("opens the add menu above its button when below space runs out", async () => {
  await openTabs();
  await render({ item: item("C:\\w\\a.png", "image"), source, botId: "b1", hidden: false });
  const opener = host.querySelector<HTMLButtonElement>("[data-pane-add]")!;
  const openerBox = new DOMRect(980, 640, 28, 28);
  const height = 220;
  const prevH = window.innerHeight;
  Object.defineProperty(window, "innerHeight", { value: 700, configurable: true });
  const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === opener) return openerBox;
    if (this instanceof HTMLElement && this.hasAttribute("data-pane-tools-menu")) {
      const top = Number(this.style.top.replace("px", "")) || openerBox.bottom + 6;
      return new DOMRect(792, top, 224, height);
    }
    return new DOMRect();
  });
  try {
    await act(async () => opener.click());
    const menu = document.querySelector<HTMLElement>("[data-pane-tools-menu]")!;
    expect(document.querySelectorAll("[data-pane-tools-menu]")).toHaveLength(1);
    const top = Number(menu.style.top.replace("px", ""));
    expect(top).toBe(640 - height - 6);
    expect(top).toBeGreaterThanOrEqual(8);
    expect(top + height).toBeLessThanOrEqual(700 - 8);
  } finally {
    rect.mockRestore();
    Object.defineProperty(window, "innerHeight", { value: prevH, configurable: true });
  }
});

const showWithCrew = (team: WorkerSource, props: Parameters<typeof ShowPane>[0]) => act(async () => root.render(createElement(Fragment, null, createElement(Crew, { team }), createElement(ShowPane, props))));

it("opens Members from Activity with Alt+W, and shuts the pane from Members with Alt+W", async () => {
  seenRosters.length = 0;
  await openTabs();
  await showWithCrew(crew({ readRoster: readCrew }), { workers: true, source, hidden: false });
  await act(async () => host.querySelector<HTMLButtonElement>("[data-pane-activity] > [role=tab]")!.click());
  expect(host.querySelector("[data-people-list]")).toBeNull();
  await act(async () => togglePaneTool("workers", "t1", undefined));
  expect(onTab("t1")).toBe("workers");
  expect(host.querySelector("[data-side-panel]")).not.toBeNull();
  expect(host.querySelector("[data-people-list]")).not.toBeNull();
  await act(async () => togglePaneTool("workers", "t1", undefined));
  expect(onTab("t1")).toBeNull();
});

it("switches between Media and Members with Alt+P and Alt+W in a group", async () => {
  seenRosters.length = 0;
  await openTabs();
  const team = crew({ readRoster: readCrew });
  await showWithCrew(team, { workers: true, source, hidden: false });
  expect(host.querySelector("[data-people-list]")).not.toBeNull();
  await act(async () => togglePaneTool("media", "t1", undefined));
  await showWithCrew(team, { media: true, source, hidden: false });
  expect(host.querySelector("[data-people-list]")).toBeNull();
  await act(async () => togglePaneTool("workers", "t1", undefined));
  await showWithCrew(team, { workers: true, source, hidden: false });
  expect(onTab("t1")).toBe("workers");
  expect(host.querySelector("[data-people-list]")).not.toBeNull();
  expect(host.querySelector("[data-worker-list]")).toBeNull();
});

it("lists archived members in People exactly like Group Details", async () => {
  seenRosters.length = 0;
  await openTabs();
  const team = crew({
    readRoster: () => buildPeopleRoster({
      name: "Crew", directory: [], instances: [], t: (key, vars) => translate("en", key, vars),
      room: { ...rosterRoom, bots: [{ id: "b1", name: "Juno" }, { id: "b2", name: "Scout" }, { id: "b9", name: "Archive", hidden: true }] },
    }),
  });
  await showWithCrew(team, { workers: true, source, hidden: false });
  await act(async () => host.querySelector<HTMLButtonElement>("[data-pane-people] > [role=tab]")!.click());
  const names = [...host.querySelectorAll("[data-member]")].map((row) => row.querySelector(".member-name, .truncate.font-medium")?.textContent);
  expect(names).toEqual(["You", "Juno", "Scout", "Archive"]);
});

it("lists a bot in People with its model, without a line from its instructions", async () => {
  seenRosters.length = 0;
  await openTabs();
  const juno = { id: "b1", name: "Juno", color: "blue" as const, title: "You are Dana's private money coach", modelSelection: { instanceId: "claude", model: "opus" } };
  const instances = [{ instanceId: "claude", displayName: "Claude", driverKind: "claude", models: { options: [{ id: "opus", label: "Claude Opus" }] } }];
  const team = crew({ readRoster: () => buildPeopleRoster({ name: "Crew", directory: [juno], instances, t: fakeT, room: { ...rosterRoom, bots: [{ id: "b1", name: "Juno" }] } }) });
  await showWithCrew(team, { workers: true, source, hidden: false });
  await act(async () => host.querySelector<HTMLButtonElement>("[data-pane-people] > [role=tab]")!.click());
  const row = host.querySelector('[data-member="bot"]')!;
  expect(row.querySelector(".member-name")?.textContent).toBe("Juno");
  expect(row.querySelector("[data-bot-model-line]")?.textContent).toContain("Opus");
  expect(host.querySelector("[data-people-list]")!.textContent).not.toContain("money coach");
});

it("draws a teammate's bot in People with its own picture, and the new one once it arrives", async () => {
  seenRosters.length = 0;
  await openTabs();
  const portrait = "data:image/webp;base64,UklGRk4AAABXRUJQVlA4IEIAAADQAwCdASpAAEAAPm02mEkkIyKhIggAgA2JaQB2AAAgbqagCvELcgAA/vkd2//+QH/+QH/+QH/8gP/+IXeyAwAAAAA=";
  const team = (bot: { id: string; name: string; owner: string; portrait?: string }) => {
    const identity = { name: "Crew", directory: [], instances: [], t: fakeT, teamBots: [bot] };
    return crew({ rosterIdentity: identity, readRoster: () => buildPeopleRoster({ ...identity, room: { ...rosterRoom, bots: [bot] } }) });
  };
  const pete = { id: "tb-1", name: "Pete-Coder", owner: "p1" };
  const picture = () => host.querySelector('[data-member="bot"] img')?.getAttribute("src");
  await showWithCrew(team(pete), { workers: true, source, hidden: false });
  await act(async () => host.querySelector<HTMLButtonElement>("[data-pane-people] > [role=tab]")!.click());
  expect(picture()).not.toBe(portrait);
  await showWithCrew(team({ ...pete, portrait }), { workers: true, source, hidden: false });
  expect(picture()).toBe(portrait);
});

it("reads People only on open and refreshes its roster on reopen", async () => {
  seenRosters.length = 0;
  await openTabs();
  const readFirst = vi.fn(readCrew);
  const readLatest = vi.fn(() => buildPeopleRoster({ name: "Crew", room: { ...rosterRoom, bots: [{ id: "b1", name: "Juno" }] }, directory: [], instances: [], t: fakeT }));
  const openPeople = () => act(async () => host.querySelector<HTMLButtonElement>("[data-pane-people] > [role=tab]")!.click());
  await showWithCrew(crew({ readRoster: readFirst }), { media: true, source, hidden: false });
  expect(readFirst).not.toHaveBeenCalled();
  await openPeople();
  expect(host.querySelector("[data-people-list]")).not.toBeNull();
  expect(readFirst).toHaveBeenCalledTimes(1);
  await showWithCrew(crew({ readRoster: readLatest }), { media: true, source, hidden: false });
  await showWithCrew(crew({ readRoster: readLatest }), { media: true, source, hidden: false });
  expect(host.querySelector("[data-people-list]")).not.toBeNull();
  expect(readLatest).not.toHaveBeenCalled();
  expect(seenRosters.length).toBeGreaterThan(1);
  expect(new Set(seenRosters).size).toBe(1);
  await act(async () => togglePaneTool("media", "t1", undefined));
  await openPeople();
  expect(readLatest).toHaveBeenCalledTimes(1);
  expect(host.querySelector('[data-member="bot"]')?.textContent).toContain("Juno");
});

it.each([false, true])("keeps Media and the same tools beside Activity and Members in a joined group (phone %s)", async (phone) => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: phone && query.includes("max-width"), addEventListener() {}, removeEventListener() {} }));
  const team = crew({ readRoster: readCrew });
  const file = item("report.txt", "text");
  await act(async () => { showMedia("t1"); showItem(file); });
  const pane = async (joined?: true) => {
    await showWithCrew(team, { item: file, source: { ...source, joined }, hidden: false });
    const tabs = [...document.querySelectorAll(".show-pane [role=tablist] > div > [role=tab]")].map(tab => tab.textContent);
    const add = document.querySelector<HTMLButtonElement>("[data-pane-add]");
    await act(async () => add?.click());
    const tools = [...document.querySelectorAll("[data-pane-tools-menu] [data-pane-tool]")].map(row => row.getAttribute("data-pane-tool"));
    await act(async () => add?.click());
    return { tabs, tools };
  };
  const own = await pane();
  expect(own.tools).toEqual(["media", "check"]);
  expect(await pane(true)).toEqual(own);
});

it("keeps each file opened in a joined group as its own tab, and closing one goes back to the one before", async () => {
  const threadId = "joined:r1";
  const file = (path: string, kind: ShowItem["kind"]): ShowItem => ({ threadId, path, kind, src: "/api/joined/rooms/r1/files/" + path });
  const Joined = () => {
    const open = useShowItem();
    return createElement(ShowPane, { item: open ?? undefined, tools: !open, source: { threadId, messages: [], joined: true }, hidden: false });
  };
  const tabs = () => [...host.querySelectorAll("[data-pane-tab]")].map((tab) => tab.textContent?.trim());
  onTestFinished(() => { for (const tab of paneTabs(threadId)) closeTab(threadId, tabKey(tab), null); });
  act(() => showItem(file("report.html", "page")));
  await act(async () => root.render(createElement(Joined)));
  await act(async () => showItem(file("data.csv", "text")));
  expect(tabs()).toEqual(["report.html", "data.csv"]);
  const open = [...host.querySelectorAll("[data-pane-tab]")].find((tab) => tab.textContent?.trim() === "data.csv")!;
  await act(async () => open.querySelector<HTMLButtonElement>('button[aria-label*="Close"]')!.click());
  expect(tabs()).toEqual(["report.html"]);
  expect(host.querySelector(".show-frame-name")?.textContent).toBe("report.html");
});
