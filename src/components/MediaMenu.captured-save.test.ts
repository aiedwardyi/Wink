// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { saveFile } from "@/lib/open-file";
import { FileMenu } from "./MediaMenu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/open-file", async (load) => ({ ...(await load<typeof import("@/lib/open-file")>()), saveFile: vi.fn() }));

describe("file menu for a captured picture", () => {
  let host: HTMLElement;
  let root: Root;
  const captured = "/api/attachments/abc123.png";

  beforeEach(() => {
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    vi.mocked(saveFile).mockClear();
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    document.body.innerHTML = "";
  });

  const open = async (localFile: string | null) => {
    Object.defineProperty(window, "ogb", { configurable: true, value: { saveFile: vi.fn(), localMediaFile: vi.fn(async () => localFile) } });
    const opener = document.body.appendChild(document.createElement("button"));
    await act(async () => root.render(createElement(FileMenu, { at: { x: 10, y: 10, opener }, path: "C:\\work\\logo.png", src: captured, onOpen: () => {}, onClose: () => {} })));
    await act(async () => {});
  };
  const saveItem = () => [...document.querySelectorAll<HTMLButtonElement>("[data-file-menu] [role=menuitem]")].find((b) => b.textContent?.match(/save/i));

  it("saves the posted picture, not the workspace file edited since", async () => {
    await open("C:\\work\\logo.png");
    await act(async () => saveItem()!.click());
    expect(saveFile).toHaveBeenCalledWith(captured, "logo.png");
  });

  it("offers Save as on a PC that never had the original file", async () => {
    await open(null);
    expect(saveItem()).toBeTruthy();
  });
});
