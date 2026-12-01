// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { dropUpload, uploadJobs } from "@/lib/big-upload";
import { StoreProvider, type Bot } from "@/state/store";

import { Composer } from "./Composer";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

class FakeEventSource {
  static last: FakeEventSource | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  close = vi.fn();
  constructor() {
    FakeEventSource.last = this;
  }
}

const bot: Bot = {
  id: "bot-1", threadId: "thread-1", name: "Scout", title: "", description: "",
  notifications: false, color: "blue", unread: false, messages: [], busy: false, activity: "idle",
  modelSelection: { instanceId: "inst", model: "m" },
};

let unmount: (() => Promise<void>) | null = null;

afterEach(async () => {
  await unmount?.();
  unmount = null;
  for (const id of uploadJobs().keys()) dropUpload(id);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

async function mount() {
  const sent: string[] = [];
  const uploads: string[] = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path === "/api/bots?messages=200") return Response.json({ bots: [bot], groups: [], computerControl: {} });
    if (path === "/api/attachments") {
      const name = decodeURIComponent(new Headers(init?.headers).get("x-attachment-name") ?? "");
      uploads.push(name);
      return Response.json({ path: `C:\\att\\${name}`, name, mime: "text/plain", bytes: 1 });
    }
    if (path === "/api/instances") return Response.json({ instances: [{ instanceId: "inst", capabilities: {} }] });
    if (init?.method === "POST" && path.endsWith("/messages")) {
      sent.push(JSON.parse(String(init.body)).text);
      return Response.json({ ok: true, threadId: bot.threadId }, { status: 202 });
    }
    return Response.json({ error: "not in this test" }, { status: 404 });
  }));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(createElement(StoreProvider, null, createElement(Composer, { bot }))));
  unmount = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => {
    FakeEventSource.last!.onmessage!({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "c1" }), lastEventId: "" });
  });
  const box = host.querySelector("textarea")!;
  return {
    sent,
    uploads,
    host,
    box,
    type: (value: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, value);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      }),
    paste: (text: string, selection: [number, number]) =>
      act(async () => {
        box.setSelectionRange(selection[0], selection[1]);
        const event = new Event("paste", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "clipboardData", { value: { files: [], getData: () => text } });
        box.dispatchEvent(event);
      }),
    display: () =>
      act(async () => host.querySelector('[aria-label="Display pasted text in chat box"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true }))),
    send: () =>
      act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }))),
  };
}

const card = (host: HTMLElement) => host.querySelector('[aria-label="Display pasted text in chat box"]');
const storedChips = () => localStorage.getItem("omb-draft-attachments") ?? "";

describe("a paste too big for a chip", () => {
  it("attaches a paste over the send limit as a file", async () => {
    const ui = await mount();
    await ui.paste("a".repeat(1_100_000), [0, 0]);
    await vi.waitFor(() => expect(ui.uploads).toEqual(["pasted.txt"]));
    expect(card(ui.host)).toBeNull();
    await vi.waitFor(() => expect(storedChips()).toContain("pasted.txt"));
  });

  it("attaches a paste the saved draft cannot hold as a file", async () => {
    const ui = await mount();
    const real = localStorage.setItem.bind(localStorage);
    const full = vi.spyOn(localStorage, "setItem").mockImplementation((key, value) => {
      if (value.length > 50_000) throw new DOMException("full", "QuotaExceededError");
      real(key, value);
    });
    onTestFinished(() => full.mockRestore());
    await ui.type("short note");
    await ui.paste("b".repeat(60_000), [10, 10]);
    await vi.waitFor(() => expect(ui.uploads).toEqual(["pasted.txt"]));
    expect(card(ui.host)).toBeNull();
    await vi.waitFor(() => expect(storedChips()).toContain("pasted.txt"));
  });

  it("keeps a paste that fits as a chip", async () => {
    const ui = await mount();
    await ui.paste("d".repeat(600_000), [0, 0]);
    expect(card(ui.host)).not.toBeNull();
    expect(ui.uploads).toEqual([]);
  });

  it("attaches a second paste as a file when both together are over the send limit", async () => {
    const ui = await mount();
    await ui.paste("e".repeat(600_000), [0, 0]);
    expect(card(ui.host)).not.toBeNull();
    await ui.paste("f".repeat(600_000), [0, 0]);
    await vi.waitFor(() => expect(ui.uploads).toEqual(["pasted.txt"]));
    expect(ui.host.querySelectorAll('[aria-label="Display pasted text in chat box"]').length).toBe(1);
  });

  it("keeps a message over the send limit in the box", async () => {
    const ui = await mount();
    await ui.type("c".repeat(1_100_000));
    await ui.send();
    expect(ui.sent.length).toBe(0);
    expect(ui.box.value.length).toBe(1_100_000);
    expect(ui.host.textContent).toContain("Too long to send. Attach it as a file instead.");
  });
});
