// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { VisitorFile, VisitorLine, VisitorState } from "../../shared/visitors";
import { groupMedia } from "@/lib/media-grid";
import { Door } from "./door";
import { NO_FEED, takeFrame } from "./feed";
import { filesFor } from "./GuestMedia";
import { Room } from "./room";
import { locale, pickLanguage, say, times } from "./words";

const file = (id: string, type = "image/png"): VisitorFile => ({ id, type, name: id, bytes: 100 });
const line = (seq: number, ...files: VisitorFile[]): VisitorLine & { files: VisitorFile[] } => ({
  id: String(seq), seq, at: new Date(2026, seq, 1).getTime(), text: "", files, author: { kind: "host", id: "h", name: "Kim" },
});

it("keeps each file once, newest first, with clips under Photos", () => {
  const first = file("menu.png");
  const rows = [line(1, first, file("a.pdf", "application/pdf")), line(2, file("b.mp4", "video/mp4"))];
  const live = takeFrame(NO_FEED, { kind: "line", line: line(3, first) });
  const photos = filesFor(rows, live, "photos");
  expect(photos.map((each) => each.id)).toEqual(["menu.png", "b.mp4"]);
  expect(groupMedia(photos, "en").map((month) => month.label)).toEqual(["April 2026", "March 2026"]);
  expect(filesFor(rows, live, "files").map((each) => each.id)).toEqual(["a.pdf"]);
});

it("does not bring back an older file deleted while the list was on its way", () => {
  const rows = [line(1, file("a")), line(2, file("b")), line(3, { ...file("c"), deleted: true })];
  const changed = takeFrame(NO_FEED, { kind: "line", line: line(2) });
  const removed = takeFrame(changed, { kind: "deleted", files: ["a"] });
  expect(filesFor(rows, removed, "photos")).toEqual([]);
});

async function phonePane(tab: string) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: /max-width|reduced-motion/.test(query), addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(720);
  const door = new Door("guest");
  vi.spyOn(door, "media").mockResolvedValue({ rows: [], more: false });
  vi.spyOn(door, "page").mockResolvedValue("about:blank");
  vi.spyOn(door, "picture").mockResolvedValue(new Blob(["photo"], { type: "image/png" }));
  const site = { line: "1", href: "http://localhost:3000/" };
  const at = new Date(2026, 5, 21, 13, 14).getTime();
  const state: VisitorState = { group: "Menu", host: "Kim", me: { id: "visitor-1", name: "Sol" }, people: [], bots: [], working: [], media: true, previews: [{ ...site, at, id: "copy-menu" }] };
  const feed = { ...NO_FEED, state, lines: [line(1, file("menu.png"))] };
  const room = new Room(door, state.me.id);
  const select = vi.fn();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    host.remove();
    room.pictures.drop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  const { default: GuestPane } = await import("./GuestPane");
  const show = () => act(async () => root.render(createElement(GuestPane, {
    room, door, feed, state, tab, pages: [{ id: "menu", name: "menu.html", site }],
    select, onShow: vi.fn(), remove: vi.fn(), close: vi.fn(), closing: false, closed: vi.fn(),
  })));
  await show();
  return { host, show, select, at };
}

it("uses the new language for the time on a preview when a guest comes back", async () => {
  const original = locale;
  onTestFinished(() => pickLanguage(original));
  pickLanguage("en");
  const { host, show, at } = await phonePane("menu");
  const stamp = times({ month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const text = () => host.querySelector(".show-stage time")?.textContent;
  expect(text()).toBe(say("updated", { time: stamp.format(at) }));
  pickLanguage("ko");
  await show();
  expect(text()).toBe(say("updated", { time: stamp.format(at) }));
});

it("turns to the next phone tab when a swipe starts on a thumbnail", async () => {
  const { host, select } = await phonePane("media");
  const photo = host.querySelector(".guest-tile img")!;
  const touch = (type: string, x?: number) => photo.dispatchEvent(Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    touches: x === undefined ? [] : [{ clientX: x, clientY: 300 }],
  }));
  await act(async () => {
    touch("touchstart", 310);
    touch("touchmove", 70);
    touch("touchend");
  });
  expect(select).toHaveBeenCalledWith("menu");
});
