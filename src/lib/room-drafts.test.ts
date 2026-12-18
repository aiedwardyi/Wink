// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";

const sendToRoom = vi.fn(async (_base: string, _text: string, files: readonly File[], _sendId: string, _replyToId?: string, _mentionIds?: readonly string[], uploads?: { ready?: (ids: string[]) => boolean }) =>
  uploads?.ready && !uploads.ready(files.map((_, i) => `file-${i}`)) ? { key: "teamRoom.sendFailed" } : null);
vi.mock("./team-rooms", () => ({ sendToRoom }));

const { startRoomSend } = await import("./room-drafts");

afterEach(() => {
  vi.restoreAllMocks();
  sendToRoom.mockClear();
  localStorage.clear();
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
