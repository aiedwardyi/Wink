import "@/components/ProfileFields.test-dom.ts";
import { act, createElement, Fragment } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteJoinedFrame, useJoinedRoom, useJoinedRooms } from "./joined-rooms";
import { openLiveEvents } from "./live-events";

vi.mock("./live-events", () => ({ openLiveEvents: vi.fn(() => () => {}) }));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let requests: string[];

function Rooms() {
  useJoinedRooms();
  return null;
}

beforeEach(() => {
  requests = [];
  vi.mocked(openLiveEvents).mockClear();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    requests.push(String(url));
    return Response.json({ rooms: [] });
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("joined room list", () => {
  it("loads once for every view that shows it and opens no stream of its own", async () => {
    await act(async () => {
      root.render(createElement(Fragment, null, ...[1, 2, 3, 4].map((key) => createElement(Rooms, { key }))));
    });
    expect(requests.filter((url) => url.includes("/api/joined/rooms"))).toHaveLength(1);
    expect(openLiveEvents).not.toHaveBeenCalled();
  });

  it("reloads once per frame from the page's stream", async () => {
    await act(async () => {
      root.render(createElement(Fragment, null, createElement(Rooms, { key: 1 }), createElement(Rooms, { key: 2 })));
    });
    await act(async () => noteJoinedFrame(null));
    expect(requests.filter((url) => url.includes("/api/joined/rooms"))).toHaveLength(2);
  });
});

describe("an open joined room", () => {
  it("shows each reply it reads while newer changes keep arriving", async () => {
    const replies: ((seq: number) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => {
      replies.push((seq) => resolve(Response.json({ room: { roomId: "r1", entries: [{ seq }] } })));
    })));
    function Room() {
      return createElement("p", null, useJoinedRoom("r1")?.entries.at(-1)?.seq);
    }
    await act(async () => root.render(createElement(Room)));
    for (let seq = 1; seq <= 3; seq++) {
      await act(async () => {
        noteJoinedFrame("r1");
        noteJoinedFrame("r1");
        replies[seq - 1](seq);
      });
      await vi.waitFor(() => expect(host.textContent).toBe(String(seq)));
    }
    await act(async () => replies.at(-1)!(9));
    await vi.waitFor(() => expect(host.textContent).toBe("9"));
    await act(async () => replies[4](4));
    expect(host.textContent).toBe("9");
  });
});
