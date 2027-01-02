// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, onTestFinished } from "vitest";

import { closeAllTabs, lastShown, linkedFileSrc } from "@/lib/show-pane";
import { pictureLanded } from "@/lib/use-picture-retry";
import { FileAttachmentRow } from "./FileAttachmentRow";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const row = (path: string, threadId?: string, preview?: string) =>
  renderToStaticMarkup(createElement(FileAttachmentRow, { file: { path, name: path.split("\\").pop()!, size: 13958958, preview }, threadId }));

describe("file attachment row", () => {
  it.each(["lake.csv", "lake.mp3", "lake.mp4"])("opens a sent %s from its row", async (name) => {
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const path = `C:\\docs\\${name}`;
    const threadId = "mine";
    onTestFinished(() => {
      act(() => root.unmount());
      closeAllTabs(threadId);
      host.remove();
    });
    await act(async () => root.render(createElement(FileAttachmentRow, { file: { name, path }, threadId })));
    const button = host.querySelector<HTMLButtonElement>("button[data-file-row]");
    expect(button).not.toBeNull();
    await act(async () => button!.click());
    if (name.endsWith(".csv")) expect(lastShown(threadId)).toEqual({ path, threadId, kind: "text" });
    else expect(document.querySelector(name.endsWith(".mp3") ? "audio" : "video")?.getAttribute("src")).toBe(linkedFileSrc(threadId, path));
  });

  it("shows a picture's thumbnail as a button that opens it", () => {
    const html = row("C:\\Users\\me\\Downloads\\Wink\\image (3).png", "t1");
    expect(html).toMatch(/^<button[^>]*data-file-row/);
    expect(html).toContain(`<img src="/api/threads/t1/linked-file?path=${encodeURIComponent("C:\\Users\\me\\Downloads\\Wink\\image (3).png")}"`);
    expect(html).toContain("13.3 MB");
  });

  it("prefers the saved smaller copy", () => {
    expect(row("C:\\pics\\big.png", "t1", "C:\\data\\attachments\\0f0e-small.webp")).toContain('<img src="/api/attachments/0f0e-small.webp"');
  });

  it("loads a picture saved in the attachment store from the store", () => {
    expect(row("C:\\Users\\me\\.orbit\\attachments\\0f0e0d0c-0b0a-4000-8000-000000000001.png", "t1")).toContain('<img src="/api/attachments/0f0e0d0c-0b0a-4000-8000-000000000001.png"');
  });

  it("shows a picture whose file reaches this PC after its message", () => {
    const name = "0f0e0d0c-0b0a-4000-8000-000000000001.png";
    const host = document.createElement("div");
    const root = createRoot(host);
    act(() => root.render(createElement(FileAttachmentRow, { file: { path: `C:\\Users\\me\\.orbit\\attachments\\${name}`, name: "cat.png", size: 10 }, threadId: "t1" })));
    act(() => void host.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(host.querySelector("img")).toBeNull();
    act(() => pictureLanded(name));
    expect(host.querySelector("img")?.getAttribute("src")).toContain(`/api/attachments/${name}`);
    expect(host.querySelector("button[data-file-row]")).not.toBeNull();
    act(() => root.unmount());
  });

  it("keeps the plain row for other files and without a chat", () => {
    for (const html of [row("C:\\docs\\plan.zip", "t1"), row("C:\\pics\\big.png"), row("C:\\docs\\plan.pdf")]) {
      expect(html).toMatch(/^<div[^>]*data-file-row/);
      expect(html).not.toContain("<img");
    }
  });

  it("shows a PDF as a button that opens it in the pane", () => {
    const html = row("C:\\docs\\plan.pdf", "t1");
    expect(html).toMatch(/^<button[^>]*data-file-row/);
    expect(html).not.toContain("<img");
  });
});
