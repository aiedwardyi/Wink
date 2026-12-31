// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { StoreProvider } from "@/state/store";

import { Composer } from "./Composer";

class FakeEventSource {
  onmessage: (() => void) | null = null;
  close = vi.fn();
}

const block = Array.from({ length: 131 }, (_, i) => `line ${i + 1}`).join("\n");

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mountComposer() {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    String(url).includes("/api/attachments")
      ? new Response(JSON.stringify({ path: "/tmp/shot.png", mime: "image/png", bytes: 3 }), { status: 200 })
      : new Response(JSON.stringify({ error: "not in this test" }), { status: 404 })));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Composer, {}))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  const box = host.querySelector("textarea")!;
  const card = () => host.querySelector('[aria-label="Display pasted text in chat box"]');
  const fileChip = () => host.querySelector('[aria-label="Remove image"]');
  return {
    box,
    card,
    fileChip,
    pasteImage: () =>
      act(async () => {
        const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: { files: [file], getData: () => "" } });
        box.dispatchEvent(event);
      }),
    type: (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    paste: (text: string, selection?: [number, number]) =>
      act(async () => {
        if (selection) box.setSelectionRange(selection[0], selection[1]);
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: { files: [], getData: () => text } });
        box.dispatchEvent(event);
      }),
    display: () => act(async () => card()!.dispatchEvent(new MouseEvent("click", { bubbles: true }))),
    undo: async () => {
      const event = new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true, cancelable: true });
      await act(async () => box.dispatchEvent(event));
      return event;
    },
  };
}

describe("Composer paste undo", () => {
  it("puts the paste card back on Korean Cmd+Z", async () => {
    const composer = await mountComposer();
    await composer.paste(block);
    await composer.display();
    const undo = new KeyboardEvent("keydown", { key: "ㅋ", code: "KeyZ", metaKey: true, bubbles: true, cancelable: true });
    await act(async () => composer.box.dispatchEvent(undo));
    expect(undo.defaultPrevented).toBe(true);
    expect(Boolean(composer.card())).toBe(true);
    expect(composer.box.value).toBe("");
  });

  it("puts the text and the paste card back on Ctrl+Z right after display", async () => {
    const composer = await mountComposer();
    await composer.type("hello");
    await composer.paste(block);
    await composer.display();
    expect(composer.box.value).toBe(`hello\n\n${block}`);
    expect(composer.card()).toBeNull();

    const undo = await composer.undo();
    expect(undo.defaultPrevented).toBe(true);
    expect(composer.box.value).toBe("hello");
    expect(composer.card()).not.toBeNull();
    expect(Object.values(JSON.parse(localStorage.getItem("omb-drafts") ?? "{}"))).toEqual(["hello"]);
    expect(localStorage.getItem("omb-draft-attachments")).toContain("line 131");
  });

  it("leaves native undo alone once the text changes after display", async () => {
    const composer = await mountComposer();
    await composer.paste(block);
    await composer.display();
    await composer.type(`${block}!`);
    await composer.type(block);

    const undo = await composer.undo();
    expect(undo.defaultPrevented).toBe(false);
    expect(composer.box.value).toBe(block);
    expect(composer.card()).toBeNull();
  });

  it("puts a selection the paste swallowed back on Ctrl+Z", async () => {
    const composer = await mountComposer();
    await composer.type("keep this");
    await composer.paste(block, [5, 9]);
    expect(composer.box.value).toBe("keep ");
    expect(composer.card()).not.toBeNull();

    const undo = await composer.undo();
    expect(undo.defaultPrevented).toBe(true);
    expect(composer.box.value).toBe("keep this");
    expect(composer.card()).toBeNull();
  });

  it("takes the paste card back off on Ctrl+Z when nothing was selected", async () => {
    const composer = await mountComposer();
    await composer.type("hello");
    await composer.paste(block);
    expect(composer.card()).not.toBeNull();

    const undo = await composer.undo();
    expect(undo.defaultPrevented).toBe(true);
    expect(composer.box.value).toBe("hello");
    expect(composer.card()).toBeNull();
  });

  it("keeps a chip added after the paste when Ctrl+Z takes the paste card off", async () => {
    const composer = await mountComposer();
    await composer.paste(block);
    await composer.pasteImage();
    expect(composer.card()).not.toBeNull();
    expect(composer.fileChip()).not.toBeNull();

    const undo = await composer.undo();
    expect(undo.defaultPrevented).toBe(true);
    expect(composer.card()).toBeNull();
    expect(composer.fileChip()).not.toBeNull();
  });

  it("keeps a chip added after \"Display in chat box\" when Ctrl+Z undoes it", async () => {
    const composer = await mountComposer();
    await composer.paste(block);
    await composer.display();
    await composer.pasteImage();
    expect(composer.box.value).toBe(block);
    expect(composer.card()).toBeNull();
    expect(composer.fileChip()).not.toBeNull();

    const undo = await composer.undo();
    expect(undo.defaultPrevented).toBe(true);
    expect(composer.box.value).toBe("");
    expect(composer.card()).not.toBeNull();
    expect(composer.fileChip()).not.toBeNull();
  });
});
