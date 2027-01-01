// @vitest-environment happy-dom
import type { Window as DomWindow } from "happy-dom";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { MediaViewer } from "./MediaViewer";
import { MediaViewerProvider, ReadableImage } from "./MediaViewerProvider";
import { ChatMarkdown } from "./ChatMarkdown";
import { AttachedImageGallery } from "./AttachmentPreview";
import { composeMessage, fileAttachment, splitAttachedImages } from "@/lib/composer-attachments";
import { linkedFileSrc } from "@/lib/chat-media";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("mdast-util-from-markdown", async (original) => {
  const module = await original<typeof import("mdast-util-from-markdown")>();
  return { ...module, fromMarkdown: vi.fn(module.fromMarkdown) };
});

const image = { src: "/api/attachments/collage.png", name: "collage.png" };
const large = { ...image, original: linkedFileSrc("chat", "/pics/collage.png"), retryPicture: true };
const slowPhoto = () => {
  let answer!: (res: Response) => void;
  const pending = new Promise<Response>((resolve) => { answer = resolve; });
  const read = vi.fn((url: string, _init: RequestInit) => url === "/next" ? new Promise<Response>(() => {}) : pending);
  vi.stubGlobal("fetch", read);
  vi.stubGlobal("Image", class { src = ""; decode = async () => {}; });
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:whole");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  return { read, create, revoke, arrive: (status = 200) => act(async () => answer(new Response("photo", { status }))) };
};
const roots: Root[] = [];
const render = async (element: React.ReactNode) => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(element));
  return { host, root };
};
const stage = () => document.querySelector<HTMLElement>("[data-image-stage]")!;
const pointer = (type: string, x: number, y: number, pointerId = 1) => stage().dispatchEvent(new PointerEvent(type, {
  bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, pointerId, pointerType: "touch",
}));
const frame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
const load = async (w = 3216, h = 4974) => {
  Object.defineProperties(stage(), { clientWidth: { value: 390, configurable: true }, clientHeight: { value: 788, configurable: true } });
  const img = stage().querySelector("img")!;
  Object.defineProperties(img, { naturalWidth: { value: w, configurable: true }, naturalHeight: { value: h, configurable: true } });
  await act(async () => img.dispatchEvent(new Event("load")));
  return img;
};

afterEach(async () => {
  for (const root of roots.splice(0)) await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("media reader regressions", () => {
  it("can reopen an inline picture after a transient error and retry in the viewer", async () => {
    const text = "![Lake](C:\\photos\\lake.png)";
    const { host } = await render(createElement(ChatMarkdown, { text, threadId: "t1" }));
    const image = host.querySelector("img")!;
    const src = image.getAttribute("src");
    await act(async () => image.dispatchEvent(new Event("error")));
    await act(async () => window.dispatchEvent(new Event("online")));
    const opener = host.querySelector<HTMLImageElement>("img")?.closest<HTMLButtonElement>("button:not(.hidden)");
    await act(async () => opener?.click());
    expect(Boolean(stage())).toBe(true);
    await act(async () => stage().querySelector("img")!.dispatchEvent(new Event("error")));
    await act(async () => stage().querySelector("button")!.click());
    expect(stage().querySelector("img")?.getAttribute("src")).toContain(src + "&retry=1");
    await act(async () => stage().querySelector("img")!.dispatchEvent(new Event("load")));
    expect(Boolean(stage().querySelector("[data-viewer-loading]"))).toBe(false);
  });

  for (const device of ["desktop", "phone"]) it.each(["viewer retry", "restored picture"])(device + " clears the failure after %s", async route => {
    (window as unknown as DomWindow).happyDOM.setViewport({ width: device === "phone" ? 390 : 1320, height: 800 });
    const { host, root } = await render(null);
    const draw = (name: string) => act(async () => root.render(createElement(ChatMarkdown, { text: "![Lake](C:\\photos\\" + name + ".png)", threadId: "t1" })));
    await draw("lake");
    const inline = () => host.querySelector("img")!;
    const src = inline().getAttribute("src");
    await act(async () => inline().dispatchEvent(new Event("error")));
    if (route === "viewer retry") {
      await act(async () => inline().closest("button")!.click());
      await act(async () => stage().querySelector("img")!.dispatchEvent(new Event("error")));
      await act(async () => stage().querySelector("button")!.click());
      expect(stage().querySelector("img")!.getAttribute("src")).toBe(src + "&retry=1");
      await act(async () => stage().querySelector("img")!.dispatchEvent(new Event("load")));
      expect(Boolean(stage().querySelector("[data-viewer-loading]"))).toBe(false);
      await act(async () => document.querySelector<HTMLElement>("[data-viewer-close]")!.click());
      await vi.waitFor(() => expect(Boolean(stage())).toBe(false));
      expect(inline().getAttribute("src")).toBe(src + "&retry=1");
    } else {
      await draw("bridge");
      expect(inline().getAttribute("src")).not.toBe(src);
      await draw("lake");
      expect(inline().getAttribute("src")).toBe(src);
      await act(async () => inline().dispatchEvent(new Event("load")));
    }
    expect(host.querySelector('[role="status"]')?.textContent ?? "").toBe("");
  });

  it("shows the small picture immediately and saves the original while it is on its way", async () => {
    const photo = slowPhoto();
    const path = "/pics/lake.png";
    const text = composeMessage("", [{ ...fileAttachment("lake.png", path, 12 * 1024 ** 2), preview: "/att/small.webp" }]);
    const messages = [{ id: "m1", role: "user", kind: "text", text }];
    const children = createElement(AttachedImageGallery, { sent: splitAttachedImages(text) });
    const { host } = await render(createElement(MediaViewerProvider, { threadId: "chat", messages, children }));
    const saved: Array<string | null> = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.getAttribute("href")); });
    try {
      expect(host.querySelector("img")?.getAttribute("src")).toBe("/api/attachments/small.webp");
      await act(async () => host.querySelector("button")!.click());
      const picture = await load();
      expect(picture.getAttribute("src")).toBe("/api/attachments/small.webp");
      expect(stage().querySelector("[data-viewer-loading]")).toBeNull();
      expect(photo.read.mock.calls[0]?.[0]).toBe(linkedFileSrc("chat", path));
      document.querySelector<HTMLButtonElement>("[data-viewer-download]")!.click();
      expect(saved).toEqual([linkedFileSrc("chat", path)]);
      await photo.arrive(404);
      expect(stage().querySelector("img")?.getAttribute("src")).toBe("/api/attachments/small.webp");
      expect(stage().textContent).toBe("");
      expect(photo.read).toHaveBeenCalledTimes(1);
    } finally {
      click.mockRestore();
    }
  });

  it("can retry a failed preview while the original is still loading", async () => {
    const photo = slowPhoto();
    await render(createElement(MediaViewer, { image: large, onClose: vi.fn() }));
    await act(async () => { stage().querySelector("img")!.dispatchEvent(new Event("error")); });
    expect(stage().querySelector("button")).not.toBeNull();
    await act(async () => stage().querySelector("button")!.click());
    expect(stage().querySelector("img")?.getAttribute("src")).toContain("retry=1");
    await photo.arrive();
    expect(stage().querySelector("img")?.getAttribute("src")).toBe("blob:whole");
  });

  it("still swipes at fit when the preview was rounded to a whole pixel", async () => {
    const photo = slowPhoto();
    const onNavigate = vi.fn();
    await render(createElement(MediaViewer, { image: large, next: true, onNavigate, onClose: vi.fn() }));
    await load(533, 1600);
    await photo.arrive();
    await load(1600, 4800);
    await act(async () => { pointer("pointerdown", 300, 200); pointer("pointermove", 100, 200); pointer("pointerup", 100, 200); });
    expect(onNavigate).toHaveBeenCalledWith(1);
  });

  it.each(["drag", "pinch"])("keeps the same spot under a moving finger during a %s as the original replaces the zoomed preview", async (gesture) => {
    const photo = slowPhoto();
    const { root } = await render(createElement(MediaViewer, { image: large, onClose: vi.fn() }));
    const preview = await load(1200, 1600);
    await act(async () => {
      pointer("pointerdown", 150, 350); pointer("pointerdown", 220, 350, 2);
      pointer("pointermove", 340, 350, 2);
      if (gesture === "drag") pointer("pointerup", 340, 350, 2);
      pointer("pointermove", 170, 350);
    });
    await frame();
    const spot = (img: HTMLImageElement, x: number, y: number) => {
      const [left, top, scale] = /translate3d\(([-\d.]+)px, ([-\d.]+)px, 0\) scale\(([\d.]+)\)/.exec(img.style.transform)!.slice(1).map(Number);
      return [(x - left) / (scale * parseFloat(img.style.width)), (y - top) / (scale * parseFloat(img.style.height))];
    };
    const before = spot(preview, 170, 350);
    const width = parseFloat(preview.style.width) * Number(stage().dataset.zoom);
    expect(stage().dataset.fit).toBe("false");
    await photo.arrive();
    const full = await load(3600, 4800);
    expect(full.getAttribute("src")).toBe("blob:whole");
    expect(stage().querySelectorAll("img")).toHaveLength(1);
    expect(parseFloat(full.style.width) * Number(stage().dataset.zoom)).toBeCloseTo(width, 6);
    expect(spot(full, 170, 350)).toEqual(before.map(n => expect.closeTo(n, 6)));
    await act(async () => pointer("pointermove", 180, 350));
    await frame();
    expect(spot(full, 180, 350)).toEqual(before.map(n => expect.closeTo(n, 6)));
    await act(async () => root.render(null));
    expect(photo.revoke).toHaveBeenCalledWith("blob:whole");
  });

  it.each(["close", "swipe"])("stops the original on %s and ignores a late answer", async (action) => {
    const photo = slowPhoto();
    const next = { ...image, src: "/api/attachments/next.png", original: "/next" };
    const { root } = await render(createElement(MediaViewer, {
      image: large, next: true,
      onClose: () => root.render(null),
      onNavigate: () => root.render(createElement(MediaViewer, { image: next, onClose: vi.fn() })),
    }));
    await load();
    await act(async () => {
      if (action === "close") document.querySelector<HTMLButtonElement>("[data-viewer-close]")!.click();
      else { pointer("pointerdown", 300, 200); pointer("pointermove", 100, 200); pointer("pointerup", 100, 200); }
    });
    expect(photo.read.mock.calls[0]?.[1].signal?.aborted).toBe(true);
    await photo.arrive();
    expect(photo.create).not.toHaveBeenCalled();
    if (action === "close") expect(stage()).toBeNull();
    else expect(stage().querySelector("img")?.getAttribute("src")).toBe(next.src);
  });

  it.each(["precision", "wink-day"])("keeps the viewer black with light controls in %s", async (skin) => {
    document.documentElement.dataset.skin = skin;
    try {
      await render(createElement(MediaViewer, { image, onClose: vi.fn(), previous: true, next: true }));
      const reader = document.querySelector<HTMLElement>("[data-media-viewer]")!;
      expect(reader.classList.contains("bg-black")).toBe(true);
      expect(reader.classList.contains("text-white")).toBe(true);
      expect(stage().classList.contains("bg-black")).toBe(true);
      expect(reader.querySelector("[data-viewer-loading]")?.classList.contains("text-white/70")).toBe(true);
      await load();
      expect(reader.querySelector("[data-viewer-loading]")).toBeNull();
      await act(async () => stage().querySelector("img")!.dispatchEvent(new Event("error")));
      expect(stage().firstElementChild?.classList.contains("text-white/70")).toBe(true);
      expect(stage().querySelector("button")?.classList.contains("text-white")).toBe(true);
      await act(async () => stage().querySelector("button")!.click());
      expect(reader.querySelector("[data-viewer-loading]")).not.toBeNull();
    } finally {
      delete document.documentElement.dataset.skin;
    }
  });

  it("opens the desktop file when its link contains an image", async () => {
    const bridge = window.ogb;
    const openFile = vi.fn(async () => undefined);
    window.ogb = { openFile } as unknown as NonNullable<typeof window.ogb>;
    try {
      const { host } = await render(createElement(ChatMarkdown, { text: "[![Report](/api/attachments/preview.png)](/tmp/report.pdf)" }));
      const link = host.querySelector("[data-file-link]")!;
      await act(async () => (link.querySelector("img") as HTMLElement).click());
      expect(openFile).toHaveBeenCalledExactlyOnceWith("/tmp/report.pdf", undefined);
      expect(link.querySelector("button")).toBeNull();
      expect(document.querySelector("[data-media-viewer]")).toBeNull();
    } finally {
      window.ogb = bridge;
    }
  });

  it.each([
    "[First](/tmp/first.png)\n\n![Second](/api/attachments/second.png)",
    "![Second](/api/attachments/second.png)\n\n[First](/tmp/first.png)",
    "[First][file]\n\n![Second](/api/attachments/second.png)\n\n[file]: /tmp/first.png",
  ])("navigates validated phone files and markdown images in displayed order: %s", async (text) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 200 })));
    const messages = [{ id: "m1", role: "bot", kind: "text", text }];
    const children = createElement("div", { "data-mid": "m1" }, createElement(ChatMarkdown, { text, threadId: "chat" }));
    const { host } = await render(createElement(MediaViewerProvider, { threadId: "chat", messages, children }));
    const displayed = [...host.querySelectorAll("img")].map((img) => img.getAttribute("src"));
    expect(displayed).toHaveLength(2);
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    expect(document.querySelector("[data-viewer-previous]")).toBeNull();
    await act(async () => document.querySelector<HTMLButtonElement>("[data-viewer-next]")!.click());
    expect(stage().querySelector("img")!.getAttribute("src")).toBe(displayed[1]);
  });

  it.each(["https://other.example/a.png", "//other.example/a.png", "/\\other.example/a.png", "https://["])("does not preload a cross-origin or invalid neighbor: %s", async (src) => {
    const preloaded: string[] = [];
    vi.stubGlobal("Image", class { set src(value: string) { preloaded.push(value); } });
    const messages = [image.src, src].map((src, i) => ({ id: `m${i}`, role: "bot", kind: "text", text: `![Image](${src})` }));
    const { host } = await render(createElement(MediaViewerProvider, { threadId: "chat", messages, children: createElement(ReadableImage, image) }));
    await act(async () => host.querySelector("button")!.click());
    expect(preloaded).toEqual([]);
    expect(document.querySelector("[data-viewer-next]")).not.toBeNull();
  });

  it.each(["/api/attachments/next.png", new URL("/api/attachments/next.png", window.location.href).href])("preloads a same-origin neighbor: %s", async (src) => {
    const preloaded: string[] = [];
    vi.stubGlobal("Image", class { set src(value: string) { preloaded.push(value); } });
    const messages = [image.src, src].map((src, i) => ({ id: `m${i}`, role: "bot", kind: "text", text: `![Image](${src})` }));
    const { host } = await render(createElement(MediaViewerProvider, { threadId: "chat", messages, children: createElement(ReadableImage, image) }));
    await act(async () => host.querySelector("button")!.click());
    expect(preloaded).toEqual([src]);
  });

  it("does no media parsing for 30 patches of 300 messages while closed, then parses only the replies with a picture on open", async () => {
    let messages = Array.from({ length: 300 }, (_, i) => ({ id: `m${i}`, role: i % 2 ? "bot" : "user", kind: "text", text: i % 100 === 99 ? `![Shot](/api/attachments/${i}.png)` : "A reply." }));
    const child = createElement(ReadableImage, image);
    const element = () => createElement(MediaViewerProvider, { threadId: "chat", messages, children: child });
    const { root, host } = await render(element());
    vi.mocked(fromMarkdown).mockClear();
    for (let i = 0; i < 30; i++) {
      messages = messages.map((message, index) => index === 299 ? { ...message, text: `Patch ${i}` } : message);
      await act(async () => root.render(element()));
    }
    expect(vi.mocked(fromMarkdown).mock.calls.length).toBe(0);
    await act(async () => host.querySelector("button")!.click());
    expect(fromMarkdown).toHaveBeenCalledTimes(2);
    expect(document.querySelector("[data-media-viewer]")).not.toBeNull();
  });

  it("leaves a linked markdown image as the link's plain image", async () => {
    const { host } = await render(createElement(ChatMarkdown, { text: "[![Badge](/api/attachments/badge.png)](https://example.com/docs)" }));
    const link = host.querySelector("a")!;
    expect(link.querySelector("img")).not.toBeNull();
    expect(link.querySelector("button")).toBeNull();
    const event = new MouseEvent("click", { bubbles: true, cancelable: true });
    await act(async () => link.querySelector("img")!.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(document.querySelector("[data-media-viewer]")).toBeNull();
  });

  it.each([false, true])("taps and swipes a loading or broken image (failed %s)", async (failed) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const onClose = vi.fn();
    const onNavigate = vi.fn();
    await render(createElement(MediaViewer, { image, onClose, onNavigate, previous: true, next: true }));
    if (failed) await act(async () => stage().querySelector("img")!.dispatchEvent(new Event("error")));
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    const reader = document.querySelector<HTMLElement>("[data-media-viewer]")!;
    await act(async () => { pointer("pointerdown", 190, 300); pointer("pointerup", 190, 300); });
    await act(async () => vi.advanceTimersByTimeAsync(350));
    expect(reader.dataset.controls).toBe("visible");
    await act(async () => { pointer("pointerdown", 280, 300); pointer("pointermove", 100, 300); pointer("pointerup", 100, 300); });
    expect(onNavigate).toHaveBeenCalledWith(1);
    await act(async () => { pointer("pointerdown", 190, 200); pointer("pointermove", 190, 360); pointer("pointerup", 190, 360); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the download and explains a broken video as a file", async () => {
    await render(createElement(MediaViewer, { image: { src: "/walk.mp4", name: "walk.mp4", video: true }, onClose: vi.fn() }));
    await act(async () => stage().querySelector("video")!.dispatchEvent(new Event("error")));
    expect(stage().textContent).toContain("Could not show this file");
    expect(document.querySelector("[data-viewer-download]")?.getAttribute("aria-label")).toContain("walk.mp4");
  });

  it("hands Space back to a video after a seek or its full screen button", async () => {
    await render(createElement(MediaViewer, { image: { src: "/api/attachments/walk.mp4", name: "walk.mp4", video: true }, onClose: vi.fn() }));
    const video = document.querySelector<HTMLVideoElement>("[data-viewer-video]")!;
    const blurred = vi.fn();
    video.addEventListener("blur", blurred);
    video.setAttribute("tabindex", "0");
    video.focus();
    await act(async () => { video.dispatchEvent(new Event("seeked")); document.dispatchEvent(new Event("fullscreenchange")); });
    expect(blurred).toHaveBeenCalledTimes(2);
    expect(document.activeElement).toBe(video);
  });

  it("keeps the arrows on a phone for a video, which can't be swiped past, but not for a picture", async () => {
    const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "styles.css"), "utf8");
    const phone = css.slice(css.indexOf("{", css.indexOf("@media (max-width: 767px)")) + 1).split(/\n\}/)[0].replace(/\/\*[^]*?\*\//g, "");
    const selector = (declaration: string) => phone.match(new RegExp(`([^{}]+)\\{[^}]*${declaration}`))![1].trim();
    const [hidden, shown] = [selector("display: none"), selector("opacity: 1")];
    const arrows = () => [...document.querySelectorAll("[data-viewer-previous], [data-viewer-next]")];
    const onNavigate = vi.fn();
    const { root } = await render(createElement(MediaViewer, { image: { src: "/api/attachments/walk.mp4", name: "walk.mp4", video: true }, onClose: vi.fn(), onNavigate, previous: true, next: true }));
    document.querySelector<HTMLElement>("[data-media-viewer]")!.dataset.controls = "hidden";
    expect(arrows()).toHaveLength(2);
    for (const arrow of arrows()) expect([arrow.matches(hidden), arrow.matches(shown)]).toEqual([false, true]);
    await act(async () => document.querySelector<HTMLElement>("[data-viewer-next]")!.click());
    expect(onNavigate).toHaveBeenCalledWith(1);
    await act(async () => root.render(createElement(MediaViewer, { image, onClose: vi.fn(), onNavigate, previous: true, next: true })));
    for (const arrow of arrows()) expect(arrow.matches(hidden)).toBe(true);
  });

  it("pans with the finger left after a pinch without dismissing or navigating", async () => {
    const onClose = vi.fn();
    const onNavigate = vi.fn();
    await render(createElement(MediaViewer, { image, onClose, onNavigate, next: true }));
    const img = await load();
    await act(async () => {
      pointer("pointerdown", 145, 400, 1); pointer("pointerdown", 245, 400, 2);
      pointer("pointermove", 45, 400, 1); pointer("pointermove", 345, 400, 2);
      pointer("pointerup", 345, 400, 2);
    });
    await frame();
    const before = img.style.transform;
    await act(async () => pointer("pointermove", 100, 480, 1));
    await frame();
    expect(img.style.transform).not.toBe(before);
    await act(async () => pointer("pointerup", 100, 480, 1));
    expect(onClose).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("opens the later duplicate at its own place in the chat", async () => {
    const messages = ["collage", "middle", "collage", "last"].map((name, i) => ({ id: `m${i}`, role: "bot", kind: "text", text: `![Image](/api/attachments/${name}.png)` }));
    const children = messages.map((message, i) => createElement("div", { key: message.id, "data-mid": message.id }, createElement(ReadableImage, { src: `/api/attachments/${i === 1 ? "middle" : i === 3 ? "last" : "collage"}.png` })));
    const { host } = await render(createElement(MediaViewerProvider, { threadId: "chat", messages, children }));
    await act(async () => host.querySelectorAll("button")[2].click());
    expect(document.querySelector("[data-viewer-previous]")).not.toBeNull();
    await act(async () => (document.querySelector("[data-viewer-next]") as HTMLElement).click());
    expect(stage().querySelector("img")!.getAttribute("src")).toBe("/api/attachments/last.png");
  });

  it.each([
    ["a saved reply picture", { text: "![Chart](/work/q4-chart.png)", savedPictures: { "/work/q4-chart.png": "02b44399-f228-4eb1-af33-ed1310421b8e.png" } }, "q4-chart.png"],
    ["a group's shared picture", { text: "![Plan](plan.png)", threadId: "t1", roomBase: "/api/rooms/r1", roomLinks: { "plan.png": { id: "f".repeat(24), name: "plan.png", type: "image/png", bytes: 1 } } }, "plan.png"],
  ])("opens and downloads %s under its own name", async (_kind, props, name) => {
    const { host } = await render(createElement(ChatMarkdown, props));
    await act(async () => host.querySelector("button")!.click());
    expect(document.querySelector("[data-viewer-controls] > div")!.textContent).toBe(name);
    expect(document.querySelector("[data-viewer-download]")!.getAttribute("aria-label")).toBe(`Download ${name}`);
  });

  it.each(["02b44399-f228-4eb1-af33-ed1310421b8e.png", "9f86d081884c7d659a2feaa0c55ad015a3bf.png"])("titles a picture saved under a random id as a picture, and keeps a real name", async (name) => {
    const stored = { src: `/api/attachments/${name}`, name };
    await render(createElement(MediaViewer, { image: stored, onClose: vi.fn() }));
    expect(document.querySelector("[data-viewer-controls] > div")!.textContent).toBe("Picture.png");
    expect(document.querySelector("[data-viewer-download]")!.getAttribute("aria-label")).toBe("Download Picture.png");
    expect(document.querySelector("[data-media-viewer]")!.getAttribute("aria-label")).toBe("Preview Picture.png");
    await act(async () => { roots.pop()!.unmount(); });
    document.body.innerHTML = "";
    await render(createElement(MediaViewer, { image, onClose: vi.fn() }));
    expect(document.querySelector("[data-viewer-controls] > div")!.textContent).toBe("collage.png");
  });

  it("keeps a small picture at its real size from the 100% button, and double tap still zooms it 2x", async () => {
    await render(createElement(MediaViewer, { image, onClose: vi.fn() }));
    await load(96, 64);
    const buttons = [...document.querySelectorAll<HTMLButtonElement>(".media-viewer-zoom button")];
    for (let tap = 0; tap < 2; tap++) {
      await act(async () => buttons[1].click());
      await frame();
      expect(Number(stage().dataset.zoom)).toBe(1);
    }
    await act(async () => buttons[0].click());
    await act(async () => {
      pointer("pointerdown", 195, 394); pointer("pointerup", 195, 394);
      pointer("pointerdown", 195, 394); pointer("pointerup", 195, 394);
    });
    await frame();
    expect(Number(stage().dataset.zoom)).toBe(2);
  });
});
