// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { request } from "./api-request";
import { useRoomFilesState } from "./room-files-state";

vi.mock("./api-request", () => ({ request: vi.fn() }));

let root: Root;
let state: ReturnType<typeof useRoomFilesState>;

function View({ room }: { room: string }) {
  state = useRoomFilesState(`/api/rooms/${room}`);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const show = (room: string) => act(async () => root.render(createElement(View, { room })));
const poll = () => act(async () => { await vi.advanceTimersByTimeAsync(3_000); });

it("adds new deletions once, keeps unchanged rows and replaces the list when a room starts over", async () => {
  vi.mocked(request)
    .mockResolvedValueOnce({ deleted: ["a"], count: 1, error: null })
    .mockResolvedValueOnce({ deleted: ["b"], count: 2, error: null })
    .mockResolvedValueOnce({ deleted: [], count: 2, error: "unavailable" })
    .mockResolvedValueOnce({ deleted: ["c"], count: 1, error: null });
  await show("one");
  await poll();
  expect(request).toHaveBeenLastCalledWith("/api/rooms/one/files-state?seen=1");
  expect(state.deleted).toEqual(["a", "b"]);
  const kept = state.deleted;
  await poll();
  expect(state.deleted).toBe(kept);
  expect(state.error).toBe("unavailable");
  await poll();
  expect(state).toEqual({ deleted: ["c"], error: null });
});

it("accepts full lists from an older host and ignores late polls", async () => {
  let late!: (result: unknown) => void;
  vi.mocked(request)
    .mockResolvedValueOnce({ deleted: ["a"], error: null })
    .mockReturnValueOnce(new Promise(resolve => { late = resolve; }))
    .mockResolvedValueOnce({ deleted: ["a", "b"], error: null })
    .mockResolvedValueOnce({ deleted: ["c"], count: 1, error: null });
  await show("one");
  await poll();
  await poll();
  await act(async () => late({ deleted: ["a"], error: null }));
  expect(state.deleted).toEqual(["a", "b"]);
  await show("two");
  expect(request).toHaveBeenLastCalledWith("/api/rooms/two/files-state?seen=0");
  expect(state.deleted).toEqual(["c"]);
});
