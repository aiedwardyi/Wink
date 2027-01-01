// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ChatPreviewContext } from "@/lib/chat-preview";
import { I18nProvider, t } from "@/lib/i18n";
import { StoreProvider } from "@/state/store";

import { Composer } from "./Composer";

class FakeEventSource {
  onmessage: (() => void) | null = null;
  close = vi.fn();
}

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mountComposer({ hold = false, neighbor = false } = {}) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const bodies: number[] = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (!String(url).includes("/api/attachments")) return Response.json({ error: "not in this test" }, { status: 404 });
    const bytes = (await new Response(init?.body).arrayBuffer()).byteLength;
    bodies.push(bytes);
    if (!bytes) return Response.json({ error: "empty image" }, { status: 400 });
    if (hold) await held;
    return Response.json({ path: "/tmp/shot.png", mime: "image/png", bytes });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(I18nProvider, null,
    createElement(StoreProvider, null, createElement(Composer, {}),
      neighbor && createElement(ChatPreviewContext.Provider, { value: true }, createElement(Composer, {}))),
  )));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  return {
    host,
    bodies,
    release,
    notice: () => host.querySelector(".bg-warning\\/10 > span")?.textContent ?? null,
    chips: () => host.querySelectorAll('[aria-label="Remove image"]').length,
  };
}

const image = () => new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
const emptyImage = () => new File([], "image.png", { type: "image/png" });

const paste = (host: HTMLElement, file: File) => {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { files: [file], getData: () => "" } });
  host.querySelector("textarea")!.dispatchEvent(event);
};

const intakes: Array<[string, (host: HTMLElement) => void]> = [
  ["paste", (host) => paste(host, image())],
  ["pick", (host) => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { value: [image()], configurable: true });
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }],
  ["drop", () => {
    const event = new Event("drop", { cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files: [image()] } });
    window.dispatchEvent(event);
  }],
];

describe("0-byte image paste", () => {
  it("keeps the words in the box while the desktop reads the picture", async () => {
    let finish!: (image: Uint8Array) => void;
    vi.stubGlobal("ogb", { readClipboardImage: () => new Promise<Uint8Array>((resolve) => (finish = resolve)) });
    const composer = await mountComposer();
    const box = composer.host.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "describe");
      box.dispatchEvent(new Event("input", { bubbles: true }));
      paste(composer.host, emptyImage());
    });
    const send = () => act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    await send();
    expect(box.value).toBe("describe");
    await act(async () => finish(new Uint8Array([137, 80, 78, 71])));
    await vi.waitFor(() => expect(composer.chips()).toBe(1));
    await send();
    expect(box.value).toBe("");
    expect(composer.chips()).toBe(0);
  });

  it("reads the image again through the desktop bridge and attaches it", async () => {
    const readClipboardImage = vi.fn(async () => new Uint8Array([137, 80, 78, 71]));
    vi.stubGlobal("ogb", { readClipboardImage });
    const composer = await mountComposer();
    await act(async () => paste(composer.host, emptyImage()));
    await vi.waitFor(() => expect(composer.chips()).toBe(1));
    expect(readClipboardImage).toHaveBeenCalledTimes(1);
    expect(composer.bodies).toEqual([4]);
    expect(composer.notice()).toBeNull();
  });

  it.each([
    ["the desktop bridge", { readClipboardImage: async () => null }],
    ["phone and web", undefined],
  ])("shows the plain notice and uploads nothing when %s has no image left", async (_name, ogb) => {
    if (ogb) vi.stubGlobal("ogb", ogb);
    const composer = await mountComposer();
    await act(async () => paste(composer.host, emptyImage()));
    await vi.waitFor(() => expect(composer.notice()).toBe(t("composer.pasteImageFailed")));
    expect(composer.bodies).toEqual([]);
    expect(composer.chips()).toBe(0);
  });
});

it("a drop while a swipe shows the neighbor chat goes only to the open one", async () => {
  const composer = await mountComposer({ neighbor: true });
  expect(composer.host.querySelectorAll("textarea")).toHaveLength(2);
  await act(async () => intakes.find(([name]) => name === "drop")![1](composer.host));
  await vi.waitFor(() => expect(composer.chips()).toBeGreaterThan(0));
  expect(composer.bodies).toEqual([3]);
});

describe("many files", () => {
  it("attaches every picked file past five", async () => {
    const composer = await mountComposer();
    const input = composer.host.querySelector<HTMLInputElement>('input[type="file"]')!;
    const files = Array.from({ length: 7 }, (_, index) => new File([new Uint8Array([index])], `data-${index}.bin`, { type: "application/octet-stream" }));
    Object.defineProperty(input, "files", { value: files, configurable: true });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    await vi.waitFor(() => expect(composer.host.querySelectorAll('[aria-label="Cancel upload"]')).toHaveLength(7));
    expect(composer.notice() ?? "").not.toContain("Up to 5 files");
  });
});

describe("attachment notice", () => {
  it.each(intakes)("clears once a later %s attaches", async (_name, intake) => {
    const composer = await mountComposer();
    await act(async () => paste(composer.host, emptyImage()));
    await vi.waitFor(() => expect(composer.notice()).not.toBeNull());
    await act(async () => intake(composer.host));
    await vi.waitFor(() => expect(composer.chips()).toBe(1));
    expect(composer.notice()).toBeNull();
  });

  it.each(intakes)("stays when a %s started before it attaches", async (_name, intake) => {
    const composer = await mountComposer({ hold: true });
    await act(async () => intake(composer.host));
    await vi.waitFor(() => expect(composer.bodies).toEqual([3]));
    await act(async () => paste(composer.host, emptyImage()));
    await vi.waitFor(() => expect(composer.notice()).toBe(t("composer.pasteImageFailed")));
    await act(async () => composer.release());
    await vi.waitFor(() => expect(composer.chips()).toBe(1));
    expect(composer.notice()).toBe(t("composer.pasteImageFailed"));
  });

  it("clears when the draft is sent", async () => {
    const composer = await mountComposer();
    const box = composer.host.querySelector("textarea")!;
    await act(async () => paste(composer.host, emptyImage()));
    await vi.waitFor(() => expect(composer.notice()).not.toBeNull());
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "hi");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true })));
    expect(box.value).toBe("");
    expect(composer.notice()).toBeNull();
  });
});
