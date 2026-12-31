// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { I18nProvider, persistPreference } from "@/lib/i18n";
import { intakeFiles, pasteAttachment } from "@/lib/composer-attachments";
import { forgetTrayMedia, trayMedia } from "@/lib/tray-media";

import { ComposerAttachments } from "./ComposerAttachments";

describe("ComposerAttachments remove button", () => {
  const markup = renderToStaticMarkup(
    createElement(ComposerAttachments, {
      items: [{ kind: "file", id: "f1", name: "a.txt", path: "C:/a.txt", size: 3 }],
      onAdd: () => {},
      onRemove: () => {},
      onDisplayInChatBox: () => {},
      onNotice: () => {},
    }),
  );
  const classes = /<button[^>]*aria-label="Remove file"[^>]*class="([^"]*)"|<button[^>]*class="([^"]*)"[^>]*aria-label="Remove file"/.exec(markup);
  const className = classes?.[1] ?? classes?.[2] ?? "";

  it("stays hover-only on a mouse and shows on touch with a 24px target", () => {
    expect(className).toContain("opacity-0");
    expect(className).toContain("group-hover:opacity-100");
    expect(className).toContain("pointer-coarse:opacity-100");
    expect(className).toContain("pointer-coarse:size-6");
  });

  it("gets room in the scrolling row for its corner offset", () => {
    const row = /<div class="([^"]*overflow-x-auto[^"]*)"/.exec(markup)?.[1] ?? "";
    expect(className).toContain("-top-1.5");
    expect(className).toContain("-right-1.5");
    expect(row).toContain("pt-1.5");
    expect(row).toContain("pr-1.5");
    expect(row).not.toContain("-mt-");
  });
});

describe("ComposerAttachments upload chip", () => {
  it("shows name and percent, no size, and the x cancels the upload", async () => {
    const onCancelUpload = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const size = 1717986918;
    await act(async () =>
      root.render(
        createElement(ComposerAttachments, {
          items: [{ kind: "upload", id: "u1", name: "meeting.mp4", size, type: "video/mp4", lastModified: 7, sent: Math.ceil(size * 0.37), state: "uploading" }],
          onAdd: () => {},
          onRemove: () => {},
          onCancelUpload,
          onDisplayInChatBox: () => {},
          onNotice: () => {},
        }),
      ),
    );
    expect(host.textContent).toContain("meeting.mp4");
    expect(host.textContent).toContain("37%");
    expect(host.textContent).not.toContain("GB");
    host.querySelector<HTMLButtonElement>('button[aria-label="Cancel upload"]')!.click();
    expect(onCancelUpload).toHaveBeenCalledWith("u1");
    await act(async () => root.unmount());
    host.remove();
  });

  it("keeps the name clear of the touch x when the chip has an action line", () => {
    const nameClass = (state: "uploading" | "failed" | "repick") => {
      const markup = renderToStaticMarkup(
        createElement(ComposerAttachments, {
          items: [{ kind: "upload", id: "u1", name: "meeting.mp4", size: 10, type: "video/mp4", lastModified: 7, sent: 4, state }],
          onAdd: () => {},
          onRemove: () => {},
          onDisplayInChatBox: () => {},
          onNotice: () => {},
        }),
      );
      return /<div class="([^"]*)">meeting\.mp4<\/div>/.exec(markup)?.[1] ?? "";
    };
    expect(nameClass("uploading")).toContain("truncate");
    expect(nameClass("uploading")).not.toContain("pointer-coarse:pr-5");
    expect(nameClass("failed")).toContain("pointer-coarse:pr-5");
    expect(nameClass("repick")).toContain("pointer-coarse:pr-5");
  });
});

describe("ComposerAttachments media previews", () => {
  it("opens a picture in the box under its own file name", async () => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    await act(async () => root.render(createElement(ComposerAttachments, {
      items: [{ kind: "image", id: "i1", name: "shop.png", path: "C:\\data\\attachments\\5d09c0d0-2844-43b0-982e-88305df70570.png", size: 3, mime: "image/png" }],
      onAdd: () => {}, onRemove: () => {}, onDisplayInChatBox: () => {}, onNotice: () => {},
    })));
    await act(async () => host.querySelector<HTMLElement>('[aria-label="Preview shop.png"]')!.click());
    expect(document.querySelector("[data-media-viewer]")!.getAttribute("aria-label")).toBe("Preview shop.png");
    expect(document.querySelector("[data-viewer-download]")!.getAttribute("aria-label")).toBe("Download shop.png");
    await act(async () => root.unmount());
    host.remove();
  });

  it("names the picture preview in Korean", () => {
    persistPreference("ko");
    try {
      const html = renderToStaticMarkup(createElement(I18nProvider, null, createElement(ComposerAttachments, {
        items: [{ id: "img-1", kind: "image", name: "leaf.png", path: "/tmp/leaf.png", size: 3, mime: "image/png" }],
        onAdd: () => {}, onRemove: () => {}, onDisplayInChatBox: () => {}, onNotice: () => {}, onCancelUpload: () => {},
      })));
      expect.soft(html).toContain('aria-label="leaf.png 미리보기"');
      expect.soft(html).not.toContain('aria-label="Preview leaf.png"');
    } finally {
      persistPreference("en");
    }
  });

  it("previews a picked picture and clip from memory, not a FILE tile", async () => {
    const shot = new File([new Uint8Array(3)], "shot.png", { type: "image/png" });
    const clip = new File([new Uint8Array(3)], "clip.mp4", { type: "video/mp4" });
    const notes = new File(["x"], "notes.pdf", { type: "application/pdf" });
    const { attachments } = await intakeFiles([shot, clip, notes], { allowImages: false, getPath: (file) => `C:/w/${file.name}`, t: (key) => key });
    expect(attachments.map((a) => trayMedia(a.id) !== undefined)).toEqual([true, true, false]);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
      root.render(createElement(ComposerAttachments, { items: attachments, onAdd: () => {}, onRemove: () => {}, onDisplayInChatBox: () => {}, onNotice: () => {} })),
    );
    expect(host.querySelector('img[alt="shot.png"]')?.getAttribute("src")).toMatch(/^blob:/);
    expect(host.querySelectorAll('[class*="size-(--thumb"]')).toHaveLength(2);
    forgetTrayMedia(attachments[0]!.id);
    expect(trayMedia(attachments[0]!.id)).toBeUndefined();
    await act(async () => root.unmount());
    host.remove();
  });

  it("shows a picked picture the browser can't draw as a plain file chip with its name", async () => {
    const photo = new File([new Uint8Array(3)], "IMG_0001.HEIC", { type: "image/heic" });
    for (const path of ["C:/w/IMG_0001.HEIC", ""]) {
      const { attachments } = await intakeFiles([photo], { allowImages: true, getPath: () => path, t: (key) => key });
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      await act(async () =>
        root.render(createElement(ComposerAttachments, { items: attachments, onAdd: () => {}, onRemove: () => {}, onDisplayInChatBox: () => {}, onNotice: () => {} })),
      );
      await act(async () => host.querySelector("img")!.dispatchEvent(new Event("error")));
      expect(host.querySelector("img")).toBeNull();
      expect(host.textContent).toContain("IMG_0001.HEIC");
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it("shows a pending picture as a bare thumb and a file as icon and name, with no size or kind tag", async () => {
    const shot = new File([new Uint8Array(44_646)], "shot.png", { type: "image/png" });
    const notes = new File(["x".repeat(2048)], "notes.pdf", { type: "application/pdf" });
    const { attachments } = await intakeFiles([shot, notes], { allowImages: false, getPath: (file) => `C:/w/${file.name}`, t: (key) => key });
    const markup = renderToStaticMarkup(
      createElement(ComposerAttachments, { items: attachments, onAdd: () => {}, onRemove: () => {}, onDisplayInChatBox: () => {}, onNotice: () => {} }),
    );
    expect(markup).toContain("notes.pdf");
    expect(markup).not.toMatch(/\d KB|IMAGE|>FILE</);
    expect(markup).toContain("w-(--thumb,76px)");
    expect(markup).not.toContain("w-[172px] px-2.5 py-2");
  });
});

describe("ComposerAttachments paste chip language", () => {
  const chip = (locale: "en" | "ko", lines: number) => {
    persistPreference(locale);
    try {
      const text = Array.from({ length: lines }, (_, n) => `line ${n}`).join("\n");
      return renderToStaticMarkup(createElement(I18nProvider, null, createElement(ComposerAttachments, {
        items: [pasteAttachment(text)], onAdd: () => {}, onRemove: () => {}, onDisplayInChatBox: () => {}, onNotice: () => {},
      })));
    } finally {
      persistPreference("en");
    }
  };

  it("counts lines and names the display button in Korean", () => {
    const html = chip("ko", 12);
    expect(html).toContain("12줄");
    expect(html).not.toMatch(/12 lines|Display in chat box|Display pasted text/);
  });

  it("keeps the English words, with one line singular", () => {
    expect(chip("en", 12)).toContain("12 lines");
    expect(chip("en", 1)).toContain("1 line,");
    expect(chip("en", 12)).toContain("Display in chat box");
  });

  it("keeps the drop hint out of the component source", () => {
    const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "ComposerAttachments.tsx"), "utf8");
    expect(source).not.toContain("Drop to attach");
  });
});
