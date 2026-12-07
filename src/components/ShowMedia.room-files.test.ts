// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { forgetMedia, type MediaWire } from "@/lib/media-index";
import type { Message } from "@/state/store";

import { ShowMedia } from "./ShowMedia";

const mock = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/lib/api-request", () => ({ request: mock.request }));
vi.mock("@/lib/media-thumbs", () => ({ useThumb: (src: string) => (src ? "blob:poster" : null) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const AT = 1_790_000_000;
const PLAN = "/api/rooms/room-1/files/d1";
const CLIP = "/api/rooms/room-1/files/v1";
const plan = { id: "d1", name: "plan.pdf", type: "application/pdf", bytes: 2048 };
const clip = { id: "v1", name: "recording.bin", type: "video/mp4", bytes: 4096 };
const posted = (files: NonNullable<Message["roomFiles"]>): Message[] => [{ id: "m1", at: AT * 1000, role: "user", kind: "text", text: "", roomFiles: files }];
/** The server's index of the group's chat, as it holds the room files now. */
const indexOf = (v: string, files: NonNullable<Message["roomFiles"]>): MediaWire & { type: string[] } => {
  const shown = files.filter((file) => !file.deleted);
  return { v, ids: shown.map(() => "m1"), at: shown.map(() => AT), kind: "r".repeat(shown.length), name: shown.map((file) => file.name),
    ref: shown.map((file) => `/api/rooms/room-1/files/${file.id}`), size: shown.map((file) => file.bytes), type: shown.map((file) => file.type) };
};

let root: Root;
let host: HTMLElement;
const sizes = ["clientWidth", "clientHeight"].map((name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)!] as const);

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([0]), { status: 206 })));
  // happy-dom has no layout; the media scroller reads as a 412 x 600 pane
  for (const [name, size] of [["clientWidth", 412], ["clientHeight", 600]] as const) {
    Object.defineProperty(HTMLElement.prototype, name, { configurable: true, get() { return (this as HTMLElement).classList.contains("show-media-scroll") ? size : 0; } });
  }
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  forgetMedia();
  mock.request.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const [name, descriptor] of sizes) Object.defineProperty(HTMLElement.prototype, name, descriptor);
});

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); });
const show = async (messages: Message[]) => {
  await act(async () => root.render(createElement(ShowMedia, { source: { threadId: "t1", messages, hostedRoomId: "room-1" }, maximized: false })));
  await settle();
};
const listed = () => [...host.querySelectorAll("[data-media-key]")].map((el) => el.getAttribute("data-media-key"));

describe("a hosted group's room files in Media", () => {
  it("opens a clip whose name says nothing in the video viewer", async () => {
    mock.request.mockImplementation(async () => indexOf("1", [clip]));
    await show(posted([clip]));
    await act(async () => (host.querySelector(`[data-media-key="${CLIP}"]`) as HTMLElement).click());
    await settle();
    expect(document.querySelector("[data-media-viewer] video")?.getAttribute("src")).toBe(CLIP);
  });

  it("drops a file someone deletes while the tab is open", async () => {
    let files: NonNullable<Message["roomFiles"]> = [plan];
    mock.request.mockImplementation(async () => indexOf(files.some((file) => file.deleted) ? "2" : "1", files));
    await show(posted(files));
    expect(listed()).toEqual([PLAN]);

    // the room's deleted patch reaches the chat, and the server's index already left it out
    files = [{ ...plan, deleted: true }];
    await show(posted(files));
    expect(listed()).toEqual([]);
  });
});
