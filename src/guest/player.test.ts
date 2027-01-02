// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Player } from "./Player";
import type { Room } from "./room";

const openFile = vi.fn();
let host: HTMLElement;
let unmount: () => Promise<void>;
const file = (id: string, type: string, more = {}) => ({ id, name: `${id}.x`, type, bytes: 5, ...more });
const shows = (...files: ReturnType<typeof file>[]) => act(async () => root.render(files.map((each) => createElement(Player, { key: each.id, file: each, room: { openFile } as unknown as Room, size: "5 MB", children: createElement("p", null, `card of ${each.id}`) }))));
const tap = (at = 0) => act(async () => host.querySelectorAll<HTMLButtonElement>(".media-play")[at]!.click());
const happens = (what: string, code?: number, width = 0) => act(async () => {
  const player = host.querySelector<HTMLVideoElement>("video, audio")!;
  Object.defineProperties(player, { error: { value: code && { code } }, videoWidth: { value: width } });
  player.dispatchEvent(new Event(what));
});
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("MediaError", { MEDIA_ERR_NETWORK: 2 });
  openFile.mockReset().mockImplementation(async (id: string, how: string) => `https://pc/${how}/${id}`);
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  unmount = () => act(async () => root.unmount());
});
afterEach(async () => {
  await unmount();
  host.remove();
  vi.unstubAllGlobals();
});

it("loads nothing before the tap, then plays in the browser's own player", async () => {
  await shows(file("v", "video/quicktime"));
  expect([openFile.mock.calls, host.querySelector("video"), host.textContent]).toEqual([[], null, "v.x5 MB"]);
  await tap();
  const video = host.querySelector("video")!;
  expect([openFile.mock.calls, video.getAttribute("src"), video.hasAttribute("controls"), video.hasAttribute("playsinline")]).toEqual([[["v", "play"]], "https://pc/play/v", true, true]);
  await happens("loadedmetadata", undefined, 1920);
  expect(host.querySelector("video")).not.toBeNull();
});

it("turns into the card with the download when the browser cannot play it", async () => {
  await shows(file("v", "video/quicktime"));
  await tap();
  await happens("error", 4);
  expect(host.innerHTML).toBe("<p>card of v</p>");
  await shows(file("w", "video/mp4"));
  await tap();
  await happens("loadedmetadata");
  expect(host.innerHTML).toBe("<p>card of w</p>");
  await shows(file("gone", "audio/mpeg", { deleted: true }));
  expect(host.innerHTML).toBe("<p>card of gone</p>");
});

it("offers another try when the PC did not answer", async () => {
  openFile.mockRejectedValueOnce(new Error("away"));
  await shows(file("s", "audio/mpeg"));
  await tap();
  expect(host.textContent).toBe("s.xIt did not start. Tap again.");
  await tap();
  expect(host.querySelector("audio")).not.toBeNull();
  await happens("error", 2);
  expect(host.textContent).toBe("s.xIt did not start. Tap again.");
});

it("keeps one player open, so the chat never waits behind paused ones", async () => {
  await shows(file("a", "video/mp4"), file("b", "audio/mpeg"));
  await tap(0);
  await tap(0);
  expect([host.querySelectorAll("video").length, host.querySelectorAll("audio").length]).toEqual([0, 1]);
});
