// @vitest-environment happy-dom
import { readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, join } from "node:path";
import type { Window as DomWindow } from "happy-dom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";

import { openLocalFile } from "../../electron/open-file.mjs";
import { serveLinkedFile, type LinkAsker, type ServeLinkedFileOptions } from "../../server/linked-files";
import type { LiveSyncAuth, LiveSyncPeerClient } from "../../server/live-sync/auth";
import { answerLink, askLink } from "../../server/live-sync/links";
import { listenLocal } from "../../server/phone-relay/testing/net";
import { botFiles, linkedFetch } from "../../server/testing/linked-fetch";
import { closeAllTabs, closeShow, lastShown, linkedFileSrc, PANE_TAB_KEY, PANE_TABS_KEY, paneTabs, showItem, showPane, takeLine, useShowItem } from "@/lib/show-pane";
import { ChatMarkdown } from "./ChatMarkdown";
import { ShowPane } from "./ShowPane";

// The PCs of one person speak https, which the made-up one here does not. vi.mock leaves a built-in as it is for the server's files in happy-dom.
vi.hoisted(() => {
  const { request } = process.getBuiltinModule("node:http");
  Object.assign(process.getBuiltinModule("node:https"), { request: (options: object, answered: () => void) => request({ ...options }, answered) });
  process.getBuiltinModule("node:module").syncBuiltinESMExports();
});

// SAFETY: React reads this flag off globalThis at act() time; the DOM lib does not declare it.
const flags = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
flags.IS_REACT_ACT_ENVIRONMENT = true;
// SAFETY: the DOM of these tests is happy-dom. A page's frame would ask this PC's real port 80 for it.
Object.assign((window as unknown as DomWindow).happyDOM.settings, { disableIframePageLoading: true, handleDisabledFileLoadingAsSuccess: true });

const MAC = "/Users/me/proj";
const STUDIO = "https://studio.example";
const PHONE = { who: { from: "phone", id: "p1" } satisfies LinkAsker, bearerOk: false, phoneSession: true };
// SAFETY: links.ts takes these steps of the handshake and nothing else.
const client = { createChallengeRequest: () => ({}), parseChallengeResponse: () => ({}), completeChallenge: () => ({ header: "proof" }) } as unknown as LiveSyncPeerClient;
const auth = { verifyHandshake: async () => ({ ok: true, session: { peerDeviceId: "desk" } }), isSessionEligible: () => true } as unknown as LiveSyncAuth;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal("EventSource", class { close() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => { closeAllTabs("t1"); closeShow(); });
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(window, "ogb");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Chat({ text, baseDir }: { text: string; baseDir: string }) {
  const item = useShowItem();
  return createElement("div", null, createElement("main", null, createElement(ChatMarkdown, { text, baseDir, threadId: "t1", row: "m1" })), item && createElement(ShowPane, { item, hidden: false }));
}

const until = async (done: () => unknown) => {
  // Answers come from other servers here, so React draws them when they land.
  flags.IS_REACT_ACT_ENVIRONMENT = false;
  await vi.waitFor(() => { if (!done()) throw new Error(`still ${host.textContent}`); }, { timeout: 5000 }).finally(() => { flags.IS_REACT_ACT_ENVIRONMENT = true; });
};

type Place = "desktop" | "phone";

/** A chat whose bot wrote `text`. `far`: its files lie on the studio PC alone, in the same folder. `mac`: this PC is a Mac. */
async function chat(place: Place, text: string, files: Record<string, string>, { far = false, mac = false } = {}) {
  // Windows holds no name with a colon, so the Mac's disk keeps it under another one.
  const dir = botFiles(Object.fromEntries(Object.entries(files).map(([name, body]) => [name.replaceAll(":", "%3A"), body])));
  const base = mac ? MAC : dir;
  if (mac) vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
  /** Which PC's disk is read; every read of it is over before another PC is asked. */
  let reads: "desk" | "studio" = "desk";
  const native = realpathSync.native;
  vi.spyOn(realpathSync, "native").mockImplementation(((path: string) => {
    const at = mac && path.replaceAll("\\", "/").startsWith(MAC) ? join(dir, path.slice(MAC.length).replaceAll(":", "%3A")) : path;
    if (far && reads === "desk" && at !== dir && at.startsWith(dir)) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    return native(at);
  }) as typeof native);
  const studio: ServeLinkedFileOptions = {
    bearerOk: true, remoteKey: undefined, who: { from: "app" }, threadId: "t1", deviceId: "studio", own: true,
    messages: () => [{ id: "m1", role: "bot", text }], writerDeviceId: () => "studio", rootsFor: () => [base],
  };
  const server = createServer((req, res) => {
    if (req.method === "POST") return void res.end("{}");
    void answerLink(auth, req, res, () => {}, (asked, answer, ask) => {
      reads = "studio";
      serveLinkedFile(asked, answer, { ...studio, who: { from: "pc", ask } });
    });
  });
  const url = `https://127.0.0.1:${await listenLocal(server)}`;
  onTestFinished(() => { server.closeAllConnections(); server.close(); });

  const desk = linkedFetch(base, text, (req, res) => {
    reads = "desk";
    return { own: true, deviceId: "desk", writerDeviceId: () => far ? "studio" : "desk", ...(place === "phone" && PHONE), elsewhere: (_pc, ask, redirect) => askLink(client, url, req, res, ask, redirect) };
  });
  const there = linkedFetch(base, text, () => { reads = "studio"; return { ...studio, ...PHONE }; });
  const get: typeof fetch = async (input, init) => {
    const asked = String(input);
    if (asked === "/api/devices") return Response.json({ devices: [{ deviceId: "studio", name: "Studio", host: "studio.example" }] });
    if (!asked.includes("/linked-file")) return Response.json({ error: "not found" }, { status: 404 });
    return (asked.startsWith(STUDIO) ? there : desk)(input, init);
  };
  vi.stubGlobal("fetch", get);

  const opened: string[] = [];
  const shell = { openPath: async (path: string) => { opened.push(path); return ""; }, showItemInFolder: (path: string) => void opened.push(path) };
  const fsp = { realpath: async (path: string) => { reads = "desk"; return realpathSync.native(path); }, stat: async (path: string) => statSync(path) };
  if (place === "desktop") Object.defineProperty(window, "ogb", { configurable: true, value: { openFile: (path: string, from?: string) => openLocalFile(path, { base: from, shell, fsp }) } });
  vi.spyOn(window, "open").mockReturnValue(null);
  const followed: { href: string; download?: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { followed.push({ href: this.getAttribute("href")!, download: this.download }); });
  host.addEventListener("click", (event) => {
    const link = (event.target as Element).closest("a");
    if (!link || event.defaultPrevented) return;
    event.preventDefault();
    followed.push({ href: link.href });
  });

  await act(async () => root.render(createElement(Chat, { text, baseDir: base })));
  const row = () => host.querySelector<HTMLElement>("main :is([data-file-link], [data-show-card], [data-open-on-pc])");
  await until(row);
  const shown = () => host.querySelector(".show-frame-name")?.textContent;
  /** What a click or tap on the link brings: where the file opens, under which name, with which text. */
  const tap = async () => {
    opened.length = followed.length = 0;
    await act(async () => void row()!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    await until(() => opened.length || followed.length || host.querySelector(".show-stage[data-ready] pre, .show-stage iframe[src]"));
    if (opened.length) return ["app", basename(opened[0]!).replaceAll("%3A", ":"), readFileSync(opened[0]!, "utf8")];
    if (followed.length) {
      const { href, download } = followed[0]!;
      const res = await get(href);
      const name = decodeURIComponent(res.headers.get("content-disposition")?.split("filename*=UTF-8''")[1] ?? "").replaceAll("%3A", ":");
      return [download === undefined ? "studio" : "saved", download || name, await res.text()];
    }
    const page = host.querySelector(".show-stage iframe")?.getAttribute("src");
    return ["pane", shown(), page ? await (await get(page)).text() : host.querySelector(".show-stage pre")!.textContent];
  };
  return { tap, row, dir };
}

it("a click on app.ts:120 opens app.ts from the other PC that has it", async () => {
  const { tap } = await chat("desktop", "[the code](app.ts:120)", { "app.ts": "its text" }, { far: true });
  expect(await tap()).toEqual(["pane", "app.ts", "its text"]);
});

it("a tap on app.ts:120 opens app.ts from the other PC that has it", async () => {
  const { tap } = await chat("phone", "[the code](app.ts:120)", { "app.ts": "its text" }, { far: true });
  expect(await tap()).toEqual(["studio", "app.ts", "its text"]);
});

it.each([["phone", ""], ["desktop", " as before"]] as const)("app.ts:120 shows app.ts in the pane on the %s%s, and again in the same tab", async (place, _was) => {
  const { tap, dir } = await chat(place, "[the code](app.ts:120)", { "app.ts": "its text" });
  expect(await tap()).toEqual(["pane", "app.ts", "its text"]);
  writeFileSync(join(dir, "app.ts"), "its newer text");
  await tap();
  await until(() => host.querySelector(".show-stage pre")?.textContent === "its newer text");
  expect(paneTabs("t1")).toHaveLength(1);
});

it("notes.txt:12 is a file row named notes.txt on the phone", async () => {
  const { tap, row } = await chat("phone", "[notes](notes.txt:12)", { "notes.txt": "its text" });
  expect(row()!.textContent).toContain("notes.txt");
  expect(row()!.textContent).not.toContain(":12");
  expect(await tap()).toEqual(["pane", "notes.txt", "its text"]);
  expect(row()!.hasAttribute("data-showing")).toBe(true);
});

it.each([["phone", ""], ["desktop", " as before"]] as const)("on a Mac, app.ts:120 opens app.ts on the %s%s", async (place, _was) => {
  const { tap } = await chat(place, `[the code](${MAC}/app.ts:120)`, { "app.ts": "its text" }, { mac: true });
  expect(await tap()).toEqual(["pane", "app.ts", "its text"]);
});

it.each([["desktop", "app"], ["phone", "saved"]] as const)("on a Mac, a file really named app.ts:12 opens itself on the %s", async (place, where) => {
  const { tap } = await chat(place, `[the code](${MAC}/app.ts:12)`, { "app.ts": "another file", "app.ts:12": "its text" }, { mac: true });
  expect(await tap()).toEqual([where, "app.ts:12", "its text"]);
});

it.each([["desktop", "app"], ["phone", "saved"]] as const)("v1.0#draft opens itself on the %s", async (place, where) => {
  const { tap } = await chat(place, "[the draft](v1.0#draft)", { "v1.0#draft": "its text" });
  expect(await tap()).toEqual([where, "v1.0#draft", "its text"]);
});

it("C#/app.cs:12 opens app.cs on the phone", async () => {
  const { tap } = await chat("phone", "[it](C#/app.cs:12)", { "C#/app.cs": "its text" });
  expect(await tap()).toEqual(["pane", "app.cs", "its text"]);
});

it.each([
  ["app#2.ts:120:7", "app#2.ts", "desktop", "pane"],
  ["보고서 #2.md:120", "보고서 #2.md", "desktop", "pane"],
  ["app#2.ts:120:7", "app#2.ts", "phone", "studio"],
  ["보고서 #2.md:120", "보고서 #2.md", "phone", "studio"],
] as const)("%s opens %s on the %s", async (link, name, place, where) => {
  const { tap } = await chat(place, `[it](${link})`, { [name]: "its text" }, { far: place === "phone" });
  expect(await tap()).toEqual([where, name, "its text"]);
});

it.each([
  ["guide.html#install", "guide.html", "desktop", "pane"],
  ["guide.html#install", "guide.html", "phone", "pane"],
  ["C#/app.cs:12", "C#/app.cs", "desktop", "pane"],
  ["report.docx", "report.docx", "desktop", "app"],
  ["report.docx", "report.docx", "phone", "saved"],
] as const)("%s opens %s on the %s as before", async (link, name, place, where) => {
  const { tap } = await chat(place, `[it](${link})`, { [name]: "its text" });
  expect(await tap()).toEqual([where, basename(name), "its text"]);
});

const CODE = Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join("\n");
/** Lays the pane's text out: every line 20 high in a box that scrolls. */
function layOut() {
  vi.spyOn(Range.prototype, "getBoundingClientRect").mockImplementation(function (this: Range) {
    const line = this.startContainer.textContent!.slice(0, this.startOffset).split("\n").length - 1;
    return new DOMRect(0, line * 20 - host.querySelector(".show-stage pre")!.scrollTop, 0, 20);
  });
}
const topLine = () => CODE.split("\n")[host.querySelector(".show-stage pre")!.scrollTop / 20];
const pressLink = (name: string) => act(async () => [...host.querySelectorAll<HTMLElement>("main [data-file-link]")].find((link) => link.textContent === name)!.click());

it.each(["desktop", "phone"] as const)("three lines of one file stay one tab on the %s, and each press brings its line", async (place) => {
  layOut();
  await chat(place, "[a](lines.ts:100) [b](lines.ts:450:7) [c](lines.ts:800) [whole](lines.ts)", { "lines.ts": CODE });
  await until(() => host.querySelectorAll("main [data-file-link]").length === 4);
  for (const [name, line] of [["a", 100], ["b", 450], ["c", 800], ["a", 100]] as const) {
    await pressLink(name);
    await until(() => host.querySelector(".show-stage pre") && topLine() === `line ${line}`);
    expect(paneTabs("t1")).toHaveLength(1);
  }
  host.querySelector(".show-stage pre")!.scrollTop = 4000;
  await pressLink("a");
  await until(() => topLine() === "line 100");
  await pressLink("whole");
  await until(() => lastShown("t1") && !lastShown("t1")!.src);
  expect([paneTabs("t1").length, topLine()]).toEqual([1, "line 100"]);
});

it("opens the current line link after the earlier answer was replaced", async () => {
  Object.defineProperty(window, "ogb", { configurable: true, value: { openFile: vi.fn() } });
  const baseDir = botFiles({ "plan.ts": "first" });
  const press = async (line: number, body: string) => {
    const text = "[plan](plan.ts:" + line + ")";
    const read = linkedFetch(baseDir, text, { own: true });
    const answers: [string | null, number][] = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!url.includes("/linked-file")) return Response.json([]);
      const res = await read(url, init);
      if (!init?.headers) answers.push([new URL(url, "http://127.0.0.1").searchParams.get("path"), res.status]);
      return res;
    });
    await act(async () => root.render(createElement(Chat, { text, baseDir })));
    const button = () => host.querySelector<HTMLElement>("main [data-file-link]");
    await until(button);
    await act(async () => button()!.click());
    await until(() => answers.length);
    const content = () => host.querySelector(".show-frame:not([data-kept]) .show-stage")?.textContent;
    await until(() => content() === body || host.querySelector(".show-frame:not([data-kept]) .verify-watch-banner"));
    expect({ read: answers.at(-1), screen: content() }).toEqual({ read: [join(baseDir, "plan.ts:") + line, 200], screen: body });
  };
  await press(1, "first");
  writeFileSync(join(baseDir, "plan.ts"), "first\nsecond");
  await press(2, "first\nsecond");
  expect(paneTabs("t1")).toEqual([lastShown("t1")]);
  expect(JSON.parse(localStorage.getItem(PANE_TABS_KEY)!).t1).toEqual([lastShown("t1")]);
});

it("a line past the end of a file brings its last line", async () => {
  layOut();
  await chat("desktop", "[a](lines.ts:5000)", { "lines.ts": CODE });
  await pressLink("a");
  await until(() => host.querySelector(".show-stage pre") && topLine() === "line 900");
});

it("lines of a file on another PC stay one tab", async () => {
  layOut();
  await chat("desktop", "[a](lines.ts:100) [b](lines.ts:450)", { "lines.ts": CODE }, { far: true });
  for (const [name, line] of [["a", 100], ["b", 450]] as const) {
    await pressLink(name);
    await until(() => host.querySelector(".show-stage pre") && topLine() === `line ${line}`);
  }
  expect(paneTabs("t1")).toHaveLength(1);
});

it("a plain link replaces a pending jump to a line", () => {
  const item = { threadId: "t1", path: "/w/plan.ts", kind: "text" as const };
  showItem({ ...item, src: linkedFileSrc("t1", item.path + ":180") });
  closeAllTabs("t1");
  showItem(item);
  expect(takeLine(item)).toBeUndefined();
});

it("keeps the newer link to an inactive file after an upgrade", () => {
  const threadId = "inactive";
  const tab = { threadId, path: "/w/plan.ts", kind: "text" };
  const links = [1, 2].map(line => ({ ...tab, src: linkedFileSrc(threadId, tab.path + ":" + line) }));
  const notes = { ...tab, path: "/w/notes.ts" };
  localStorage.setItem(PANE_TABS_KEY, JSON.stringify({ [threadId]: [...links, notes] }));
  localStorage.setItem(PANE_TAB_KEY, JSON.stringify({ [threadId]: notes }));
  expect(paneTabs(threadId)).toEqual([links[1], notes]);
});

it("tabs saved one for each line come back as one", () => {
  const tab = (line: number) => ({ threadId: "t-old", path: "/w/lines.ts", kind: "text", src: `/api/threads/t-old/linked-file?path=${encodeURIComponent(`/w/lines.ts:${line}`)}` });
  localStorage.setItem(PANE_TABS_KEY, JSON.stringify({ "t-old": [tab(100), tab(450)] }));
  expect(paneTabs("t-old")).toHaveLength(1);
});

const priorTabs = [
  ["first active", ":1", ":2", 0], ["last active", ":1", ":2", 1],
  ["plain active", ":1", "", 1], ["number active", "", ":2", 1],
] as const;
for (const device of ["desktop", "phone"]) it.each(priorTabs)(device + " reopens the selected file link after an upgrade, %s", async (label, first, last, selected) => {
  (window as unknown as DomWindow).happyDOM.setViewport({ width: device === "phone" ? 390 : 1320, height: 800 });
  if (device === "desktop") Object.defineProperty(window, "ogb", { configurable: true, value: { openFile: vi.fn() } });
  const threadId = "upgrade-" + device + "-" + label.replace(" ", "-");
  onTestFinished(() => { closeAllTabs(threadId); localStorage.clear(); });
  const dir = botFiles({ "plan.ts": "a\nb" });
  const path = join(dir, "plan.ts");
  const tabs = [first, last].map(suffix => ({ threadId, path, kind: "text" as const, ...(suffix && { src: linkedFileSrc(threadId, path + suffix) }) }));
  localStorage.setItem(PANE_TABS_KEY, JSON.stringify({ [threadId]: tabs }));
  localStorage.setItem(PANE_TAB_KEY, JSON.stringify({ [threadId]: tabs[selected] }));
  const suffix = [first, last][selected];
  const get = linkedFetch(dir, "[new](plan.ts" + suffix + ")", { threadId, own: true, ...(device === "phone" && PHONE) });
  const reads: [string, number][] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (!url.includes("/linked-file")) return Response.json([]);
    const res = await get(url, init);
    reads.push([new URL(url, "http://test").searchParams.get("path")!.slice(dir.length + 1), res.status]);
    return res;
  });
  showPane(threadId);
  const picked = lastShown(threadId)!;
  await act(async () => root.render(createElement(ShowPane, { item: picked, hidden: false })));
  const active = () => document.querySelector(".show-frame:not([data-kept]) .show-stage pre");
  await until(() => active() || document.querySelector(".show-frame:not([data-kept]) .verify-watch-banner"));
  expect(paneTabs(threadId)).toEqual([tabs[selected]]);
  const actual = { file: active()?.textContent, request: reads.find(([asked]) => asked === "plan.ts" + suffix), selected: picked.src === tabs[selected]!.src };
  expect(actual, JSON.stringify(reads)).toEqual({ file: "a\nb", request: ["plan.ts" + suffix, 200], selected: true });
});
