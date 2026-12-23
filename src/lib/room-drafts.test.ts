// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import * as stats from "./usage-stats";

const sendToRoom = vi.fn(async (_base: string, _text: string, files: readonly File[], _sendId: string, _replyToId?: string, _mentionIds?: readonly string[], uploads?: { ready?: (ids: string[]) => boolean }) =>
  uploads?.ready && !uploads.ready(files.map((_, i) => `file-${i}`)) ? { key: "teamRoom.sendFailed" } : null);
vi.mock("./team-rooms", () => ({ sendToRoom }));

const { startRoomSend } = await import("./room-drafts");

afterEach(() => {
  vi.restoreAllMocks();
  sendToRoom.mockClear();
  localStorage.clear();
});

it("counts a failed room post followed by an unedited retry and a fresh message", async () => {
  const press = vi.spyOn(stats, "trackButton");
  const post = () => startRoomSend("room", "/api/rooms/local", "private", [], []);
  sendToRoom.mockResolvedValueOnce({ key: "teamRoom.sendFailed" });
  await post();
  await post();
  await post();
  expect(press.mock.calls.map(([name]) => name)).toEqual(["send", "retry", "send"]);
  expect(press.mock.calls[0]![1]).toBe(press.mock.calls[1]![1]);
  expect(press.mock.calls[2]![1]).not.toBe(press.mock.calls[1]![1]);
});

it.each([
  ["a line", []],
  ["a line with a file", [new File(["x"], "a.txt")]],
] as const)("sends %s to a joined room when the browser keeps no site data", async (_, files) => {
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("full", "QuotaExceededError");
  });
  const id = `joined:room-${files.length}`;
  const sent = startRoomSend(id, `/api/joined/rooms/room-${files.length}`, "hello", [...files], files.map((_, i) => `chip-${i}`));
  expect(sent).not.toBe(false);
  expect(await sent).toBeNull();
  expect(sendToRoom).toHaveBeenCalledTimes(1);
});
