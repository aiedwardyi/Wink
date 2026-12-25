import type { SyntheticEvent } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatImageBox, rememberChatImage, sentImageBox } from "./chat-image";
import { sendPicture } from "./chip-upload";
import { uploadAttachment } from "./composer-attachments";
import { sendToRoom } from "./team-rooms";

const load = (src: string, w = 100, h = 50) => rememberChatImage({
  currentTarget: { getAttribute: () => src, naturalWidth: w, naturalHeight: h, offsetWidth: 0, clientWidth: 0 },
} as unknown as SyntheticEvent<HTMLImageElement>);

class LoadedImage {
  naturalWidth = 1600;
  naturalHeight = 500;
  readable = true;
  complete = false;
  onload?: () => void;
  onerror?: () => void;
  set src(_url: string) {
    queueMicrotask(() => (this.readable ? this.onload : this.onerror)?.());
  }
}

const saved = new Map<string, string>();
const store = { getItem: (key: string) => saved.get(key) ?? null, setItem: (key: string, value: string) => void saved.set(key, value) };
const reload = async () => {
  vi.resetModules();
  return import("./chat-image");
};

afterEach(() => {
  vi.unstubAllGlobals();
  saved.clear();
});

describe("chat image sizes", () => {
  it("forgets the least recently used size past 300 images", () => {
    for (let i = 0; i < 300; i++) load(`/api/attachments/${i}.png`);
    chatImageBox("/api/attachments/0.png");
    load("/api/attachments/300.png");
    expect(chatImageBox("/api/attachments/0.png")?.width).toBe(100);
    expect(chatImageBox("/api/attachments/1.png")?.width).toBeUndefined();
    expect(chatImageBox("/api/attachments/300.png")?.width).toBe(100);
  });

  it("knows a sent picture's size from its file, in a chat and in a shared room", async () => {
    vi.stubGlobal("localStorage", store);
    const decoded = vi.fn(async () => ({ width: 1600, height: 500, close() {} }));
    vi.stubGlobal("createImageBitmap", decoded);
    vi.stubGlobal("Image", LoadedImage);
    vi.stubGlobal("fetch", async (url: string) => Response.json(url.startsWith("/api/attachments")
      ? { path: "C:\\att\\a1.png", mime: "image/png", bytes: 3 } : { file: { id: "f1" } }));
    const file = new File(["png"], "photo.png", { type: "image/png" });
    await sendPicture(file, { ...uploadAttachment(file), picture: "image" })!(new AbortController().signal);
    await sendToRoom("/api/rooms/r1", "look", [file], "send-0123456789abcdef");
    const again = await reload();
    for (const src of ["/api/attachments/a1.png", "/api/rooms/r1/files/f1/preview"]) {
      expect(sentImageBox(src)).toEqual({ width: 260, aspectRatio: "auto 1600 / 500" });
      expect(again.sentImageBox(src)).toEqual({ width: 260, aspectRatio: "auto 1600 / 500" });
      expect(chatImageBox(src).width).toBeUndefined();
    }
    expect(decoded).not.toHaveBeenCalled();
  });

  it("sends a file no browser can read, without a size, and gives its address back", async () => {
    const freed = vi.spyOn(URL, "revokeObjectURL");
    vi.stubGlobal("Image", class extends LoadedImage { override naturalWidth = 0; override readable = false; });
    vi.stubGlobal("fetch", async () => Response.json({ path: "C:\\att\\torn.png", mime: "image/png", bytes: 3 }));
    const file = new File(["torn"], "torn.png", { type: "image/png" });
    const sent = await sendPicture(file, { ...uploadAttachment(file), picture: "image" })!(new AbortController().signal);
    expect(sent.path).toBe("C:\\att\\torn.png");
    expect(sentImageBox("/api/attachments/torn.png")).toEqual({});
    expect(freed).toHaveBeenCalledOnce();
    freed.mockRestore();
  });

  it("keeps no size over a reload for a file that can change", async () => {
    vi.stubGlobal("localStorage", store);
    const linked = "/api/threads/t1/linked-file?path=C%3A%5Cplot.png";
    load(linked);
    load("/api/attachments/kept.png");
    const again = await reload();
    expect(again.chatImageBox(linked).width).toBeUndefined();
    expect(again.chatImageBox("/api/attachments/kept.png").width).toBe(100);
  });

  it("never keys a size on inline image data", () => {
    const src = `data:image/png;base64,${"A".repeat(4096)}`;
    load(src);
    expect(chatImageBox(src)?.width).toBeUndefined();
  });
});
