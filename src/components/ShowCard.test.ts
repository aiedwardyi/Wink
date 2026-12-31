// @vitest-environment happy-dom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale, t } from "@/lib/i18n";
import { useThumb } from "@/lib/media-thumbs";
import { ChatMarkdown } from "./ChatMarkdown";
import { MediaViewerProvider } from "./MediaViewerProvider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("shiki", () => ({ codeToHtml: async (code: string) => `<pre><code>${code}</code></pre>` }));
vi.mock("@/lib/media-thumbs", () => ({ useThumb: vi.fn() }));

let frame: (src: string) => string = () => "blob:poster";
type See = (entries: { isIntersecting: boolean }[]) => void;
let observers: { see: See }[] = [];
const seeAll = () => act(async () => {
  for (const observer of observers) observer.see([{ isIntersecting: true }]);
});
const src = (path: string) => `/api/threads/t1/linked-file?path=${encodeURIComponent(path)}`;

describe("video cards", () => {
  let host: HTMLElement;
  let root: Root;
  const card = () => host.querySelector<HTMLButtonElement>("[data-show-card]")!;
  const mount = (path: string) => act(async () => root.render(createElement(StrictMode, null, createElement(MediaViewerProvider, { threadId: "t1", messages: [],
    children: createElement(ChatMarkdown, { text: `Here it is:\n[${path.split("\\").pop()}](<${path}>)`, threadId: "t1" }) }))));

  beforeEach(() => {
    frame = () => "blob:poster";
    observers = [];
    vi.mocked(useThumb).mockImplementation((src: string, clip?: boolean, wait?: boolean) => clip && !wait ? frame(src) : undefined);
    vi.stubGlobal("IntersectionObserver", class {
      constructor(public see: See) { observers.push(this); }
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([0]), { status: 206 })));
    Object.defineProperty(window, "ogb", { configurable: true, value: { openFile: vi.fn(async () => {}) } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    applyLocale("en");
    document.body.innerHTML = "";
    Reflect.deleteProperty(window, "ogb");
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it.each(["C:\\pokkey\\out\\ep2-p3-whole-5-sound-4.mp4", "C:\\w\\clip.webm", "C:\\w\\clip.mov"])("shows the first frame of %s with a play badge once on screen", async (path) => {
    await mount(path);
    expect(card().querySelector("img")).toBeNull();
    expect(vi.mocked(useThumb).mock.calls.every(([, , wait]) => wait)).toBe(true);
    await seeAll();
    expect(vi.mocked(useThumb)).toHaveBeenCalledWith(src(path), true, false);
    expect(card().querySelector("img")?.getAttribute("src")).toBe("blob:poster");
    expect(card().querySelector("[data-play-badge]")).not.toBeNull();
    expect(card().querySelector("video")).toBeNull();
    const ext = path.slice(path.lastIndexOf(".") + 1);
    expect(card().textContent).toBe(`${path.split("\\").pop()}${ext.toUpperCase()}`);
  });

  it.each([
    ["en", "show.open", "That file no longer exists", "chat.fileLink.missing"],
    ["ko", "show.open", "That file path is invalid", "chat.fileLink.invalidPath"],
    ["ko", "show.open", "Your PC is offline", "chat.fileLink.pcOffline"],
    ["ko", "show.showInFolder", "That folder could not be opened", "chat.fileLink.folderFailed"],
  ] as const)("shows the desktop reason in %s when %s fails and clears it on success", async (locale, action, message, reason) => {
    applyLocale(locale);
    const open = vi.fn().mockRejectedValueOnce(new Error(message)).mockResolvedValue(undefined);
    Object.assign(window.ogb!, { openFile: open, showInFolder: open });
    await mount("C:\\w\\clip.mp4");
    const choose = async () => {
      await act(async () => card().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      const items = document.querySelectorAll<HTMLButtonElement>("[data-file-menu]:not([data-closing]) button");
      await act(async () => [...items].find((item) => item.textContent === t(action))!.click());
    };
    await choose();
    expect(open).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(host.textContent).toContain(t(reason)));
    await choose();
    expect(open).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(Boolean(document.querySelector("[data-file-menu]"))).toBe(false));
    expect(host.textContent).not.toContain(t(reason));
  });

  describe("a file that will not open", () => {
    const reasons = () => [...host.querySelectorAll(".text-danger, [data-file-on-pc]")].map((line) => line.textContent);
    const gone = () => vi.fn(async () => { throw new Error("That file no longer exists"); });
    const menuOpen = async () => {
      await act(async () => card().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      await act(async () => document.querySelector<HTMLButtonElement>("[data-file-menu]:not([data-closing]) button")!.click());
    };

    it("says why once after a click and after Open, and stops once it opens", async () => {
      const openFile = gone();
      Object.assign(window.ogb!, { openFile });
      vi.mocked(fetch).mockImplementation(async () => Response.json({}, { status: 404 }));
      await mount("C:\\w\\clip.mp4");
      await act(async () => card().click());
      await vi.waitFor(() => expect(reasons()).toEqual(["That file no longer exists"]));
      await menuOpen();
      await vi.waitFor(() => expect(openFile).toHaveBeenCalledTimes(2));
      await vi.waitFor(() => expect(document.querySelector("[data-file-menu]")).toBeNull());
      expect(reasons()).toEqual(["That file no longer exists"]);
      openFile.mockImplementation(async () => undefined as never);
      await menuOpen();
      await vi.waitFor(() => expect(document.querySelector("[data-file-menu]")).toBeNull());
      expect(reasons()).toEqual([]);
    });

    it.each(["click", "Open"])("names the PC that has the file on %s, until it is here", async (way) => {
      const openFile = gone();
      Object.assign(window.ogb!, { openFile });
      vi.mocked(fetch).mockImplementation(async (url) => String(url).includes("/api/devices")
        ? Response.json({ devices: [{ deviceId: "pc2", name: "Work PC", host: "work.example", offline: true }] })
        : Response.json({ deviceId: "pc2" }, { status: 404 }));
      await mount("C:\\w\\clip.mp4");
      await (way === "click" ? act(async () => card().click()) : menuOpen());
      await vi.waitFor(() => expect(reasons()).toEqual(["This file is on Work PC."]));
      vi.mocked(fetch).mockImplementation(async () => new Response(new Uint8Array([0]), { status: 206 }));
      openFile.mockImplementation(async () => undefined as never);
      await act(async () => card().click());
      await vi.waitFor(() => expect(reasons()).toEqual([]));
    });

    it("keeps the card's Open and Save as for a file its folder only links to", async () => {
      const saveFile = vi.fn(async () => {});
      Object.assign(window.ogb!, { saveFile, localMediaFile: async () => "D:\\drive\\clip.mp4" });
      await act(async () => root.render(createElement(ChatMarkdown, { text: "Here it is:\n[clip.mp4](clip.mp4)", threadId: "t1", baseDir: "C:\\w\\bot" })));
      await menuOpen();
      expect(vi.mocked(window.ogb!.openFile!).mock.calls.map(([, base]) => base)).toEqual([undefined]);
      await act(async () => card().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
      expect([...document.querySelectorAll("[data-file-menu]:not([data-closing]) button")].map((item) => item.textContent)).toContain("Save as");
    });
  });

  it("says why Open failed under a picture linked in a sentence", async () => {
    vi.mocked(window.ogb!.openFile!).mockRejectedValue(new Error("That file no longer exists"));
    await act(async () => root.render(createElement(ChatMarkdown, { text: "Saved to [dog.png](C:\\w\\dog.png).", threadId: "t1" })));
    const picture = host.querySelector("[data-linked-picture] img")!;
    await act(async () => picture.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })));
    await act(async () => document.querySelector<HTMLButtonElement>("[data-file-menu] button")!.click());
    expect(window.ogb!.openFile).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(host.textContent).toContain("That file no longer exists"));
  });

  it("shows the first frame when one report says off screen and then on screen", async () => {
    await mount("C:\\w\\clip.webm");
    await act(async () => { for (const observer of observers) observer.see([{ isIntersecting: false }]); });
    expect(card().querySelector("img")).toBeNull();
    await act(async () => { for (const observer of observers) observer.see([{ isIntersecting: false }, { isIntersecting: true }]); });
    expect(card().querySelector("img")?.getAttribute("src")).toBe("blob:poster");
  });

  it("opens the clip in the viewer and plays it", async () => {
    const path = "C:\\pokkey\\out\\ep2-p3-whole-5-sound-4.mp4";
    await mount(path);
    await seeAll();
    await act(async () => card().click());
    const video = document.querySelector<HTMLVideoElement>("[data-media-viewer] video")!;
    expect(video.getAttribute("src")).toBe(src(path));
    expect(video.autoplay).toBe(true);
    expect(video.controls).toBe(true);
    expect(document.querySelector("[data-media-viewer] img")).toBeNull();
    expect(window.ogb!.openFile).not.toHaveBeenCalled();
    document.querySelector<HTMLElement>("[data-media-viewer] [data-viewer-download]")!.focus();
    await act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })));
    expect(document.activeElement).toBe(video);
  });

  it("keeps the file icon and opens the file the old way when no frame can be made", async () => {
    frame = (src) => src;
    const path = "C:\\w\\gone.mp4";
    await mount(path);
    await seeAll();
    expect(card().querySelector("img")).toBeNull();
    expect(card().querySelector("[data-play-badge]")).toBeNull();
    expect(card().querySelector("svg")).not.toBeNull();
    await act(async () => card().click());
    expect(document.querySelector("[data-media-viewer]")).toBeNull();
    expect(window.ogb!.openFile).toHaveBeenCalledWith(path, undefined);
  });
});
