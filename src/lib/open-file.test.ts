// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fileOpen, openFile, openOutside, paneKind, saveFile } from "./open-file";
import { closeShow, lastShown, linkedFileSrc } from "./show-pane";

const W = "C:\\w\\";
let saved: HTMLAnchorElement[] = [];

beforeEach(() => {
  saved = [];
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push(this); });
});
afterEach(() => {
  closeShow();
  Reflect.deleteProperty(window, "ogb");
  vi.restoreAllMocks();
});

it.each([
  ["a.png", "picture"], ["B.JPG", "picture"], ["c.webp", "picture"],
  ["clip.mp4", "video"], ["clip.MOV", "video"], ["clip.webm", "video"],
  ["song.mp3", "audio"], ["memo.m4a", "audio"], ["take.wav", "audio"],
  ["deck.pdf", "pdf"],
  ["notes.txt", "text"], ["README.md", "text"], ["data.csv", "text"], ["data.json", "text"], ["run.log", "text"], ["ci.yaml", "text"], ["ci.yml", "text"], ["app.ts", "text"], ["main.py", "text"],
  ["site.html", "page"], ["logo.svg", "picture"],
  ["report.docx", "download"], ["data.zip", "download"], [".txt", "download"], ["Makefile", "download"],
])("%s opens as %s", (name, open) => {
  expect(fileOpen(`${W}${name}`)).toBe(open);
});

it("marks what the pane shows on a card, and a picture as before", () => {
  expect(["notes.md", "a.png", "deck.pdf", "site.html", "song.mp3", "clip.mp4", "b.docx"].map(paneKind)).toEqual(["text", "image", "pdf", "page", null, null, null]);
});

it("hands pictures and clips to the viewer and audio to the player", () => {
  const view = vi.fn();
  const play = vi.fn();
  for (const name of ["a.png", "clip.mp4", "song.mp3"]) openFile({ threadId: "t1", path: `${W}${name}` }, { view, play });
  expect(view.mock.calls).toEqual([
    [{ src: linkedFileSrc("t1", `${W}a.png`), name: "a.png", video: undefined }],
    [{ src: linkedFileSrc("t1", `${W}clip.mp4`), name: "clip.mp4", video: true }],
  ]);
  expect(play.mock.calls).toEqual([[linkedFileSrc("t1", `${W}song.mp3`)]]);
});

it.each([["deck.pdf", "pdf"], ["notes.md", "text"], ["site.html", "page"], ["a.png", "image"]])("shows %s in the pane as %s", (name, kind) => {
  openFile({ threadId: "t1", path: `${W}${name}` });
  expect(lastShown("t1")).toStrictEqual({ threadId: "t1", path: `${W}${name}`, kind });
});

it("downloads the rest in a browser and opens it in its app on the desktop", () => {
  openFile({ threadId: "t1", path: `${W}report.docx` });
  expect(saved.map((link) => [link.getAttribute("href"), link.download, link.target])).toEqual([[linkedFileSrc("t1", `${W}report.docx`), "report.docx", "_blank"]]);
  const open = vi.fn(async () => {});
  window.ogb = { openFile: open } as unknown as typeof window.ogb;
  openFile({ threadId: "t1", path: `${W}report.docx` });
  expect(open).toHaveBeenCalledWith(`${W}report.docx`);
  const rest = vi.fn();
  openFile({ threadId: "t1", path: `${W}report.docx` }, { rest });
  expect(rest).toHaveBeenCalledTimes(1);
  expect(open).toHaveBeenCalledTimes(1);
  expect(saved).toHaveLength(1);
});

it("shows a room's PDF, text and page from the room's own URL, and downloads its whole media", () => {
  const src = "/api/rooms/r1/files/1";
  window.ogb = { openFile: vi.fn(async () => {}) } as unknown as typeof window.ogb;
  for (const path of ["clip.mp4", "song.mp3"]) openFile({ threadId: "r1", path, src });
  expect(saved.map((link) => link.getAttribute("href"))).toEqual([src, src]);
  openFile({ threadId: "r1", path: "plan.pdf", src });
  expect(lastShown("r1")).toStrictEqual({ threadId: "r1", path: "plan.pdf", kind: "pdf", src });
  openFile({ threadId: "r1", path: "notes.md", src });
  expect(lastShown("r1")).toStrictEqual({ threadId: "r1", path: "notes.md", kind: "text", src });
  expect(window.ogb!.openFile).not.toHaveBeenCalled();
});

it("downloads a room's file whose bytes are not the picture or text its name says", () => {
  const src = "/api/rooms/r3/files/1";
  for (const path of ["photo.jpg", "trace.log"]) openFile({ threadId: "r3", path, src, type: "application/zip" });
  expect(lastShown("r3")).toBeUndefined();
  expect(saved.map((link) => link.getAttribute("href"))).toEqual([src, src]);
});

it("downloads what the pane would show when no chat holds it", () => {
  openFile({ path: "plan.pdf", src: "/api/joined/rooms/r9/files/1" });
  expect(saved.map((link) => link.getAttribute("href"))).toEqual(["/api/joined/rooms/r9/files/1"]);
});

describe("a themed page in a browser", () => {
  const SRC = "/api/threads/t1/linked-file?path=C%3A%5Cw%5Cweek.html";
  const EXPIRED = "http://localhost:8799/api/threads/t1/linked-file/page/old/?bg=%23f8f9fb&scheme=light";
  const FRESH = "http://localhost:8799/api/threads/t1/linked-file/page/new/";
  const grant = (url: string) => vi.stubGlobal("fetch", vi.fn(async () => Object.defineProperty(new Response(null, { status: 206 }), "url", { value: url })));
  afterEach(() => vi.unstubAllGlobals());

  it("saves from a fresh grant with the theme, not the page address kept an hour ago", async () => {
    grant(FRESH);
    saveFile(SRC, "week.html", undefined, EXPIRED);
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].getAttribute("href")).toBe(`${FRESH}?bg=%23f8f9fb&scheme=light`);
    expect(saved[0].getAttribute("download")).toBe("week.html");
  });

  it("opens a fresh grant with the theme when the tab was refused", async () => {
    grant(FRESH);
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    openOutside(SRC, undefined, EXPIRED);
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith(`${FRESH}?bg=%23f8f9fb&scheme=light`, "_blank", "noopener,noreferrer"));
  });

  it("opens the tab inside the tap, then points it at the fresh grant", async () => {
    let answer!: (res: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
    const tab = { opener: window, location: { href: "" } };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    openOutside(SRC, undefined, EXPIRED);
    expect(open).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    expect(tab.location.href).toBe("");
    answer(Object.defineProperty(new Response(null, { status: 206 }), "url", { value: FRESH }));
    await vi.waitFor(() => expect(tab.location.href).toBe(`${FRESH}?bg=%23f8f9fb&scheme=light`));
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("points the reserved tab at the themed address when no grant comes back", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    const tab = { opener: window, location: { href: "" } };
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    openOutside(SRC, undefined, EXPIRED);
    await vi.waitFor(() => expect(tab.location.href).toBe(EXPIRED));
  });

  it("falls back to the themed address when no grant comes back", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    saveFile(SRC, "week.html", undefined, EXPIRED);
    await vi.waitFor(() => expect(saved).toHaveLength(1));
    expect(saved[0].getAttribute("href")).toBe(EXPIRED);
  });
});

it("downloads nothing, not this page, when a save has no link", () => {
  saveFile("", "notes.md", `${W}notes.md`);
  expect(saved).toEqual([]);
});

it("shows a page from the group's copy", () => {
  const src = "/api/joined/rooms/r1/files/f1";
  openFile({ threadId: "joined:r1", path: "plan.html", src: src + "/page", type: "text/plain" });
  expect(lastShown("joined:r1")).toStrictEqual({ threadId: "joined:r1", path: "plan.html", kind: "page", src: src + "/page" });
  expect(saved).toEqual([]);
});
