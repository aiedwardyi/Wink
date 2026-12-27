import "@/components/ProfileFields.test-dom.ts";
import { act, createElement, Fragment, type RefObject } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askJoinedAgain, forgetJoinedRoom, noteJoinedFrame, useJoinedRoom, useJoinedRooms } from "./joined-rooms";
import { openLiveEvents } from "./live-events";
import type { JoinedView } from "./team-rooms";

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
  forgetJoinedRoom("r1");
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

  it("a request that never answers holds up neither the room nor the list, and is cancelled once a newer one shows", async () => {
    const asked: { path: string; signal?: AbortSignal | null; answer: (body: { room: { roomId: string; entries: { seq: number }[] } } | { rooms: JoinedView[] }) => void }[] = [];
    vi.stubGlobal("fetch", vi.fn((path: string, init?: RequestInit) => new Promise<Response>((resolve) => {
      asked.push({ path, signal: init?.signal, answer: (body) => resolve(Response.json(body)) });
    })));
    const view = (name: string): JoinedView => ({ roomId: "r1", status: "joined", link: "live", me: { id: "me", name: "Me" }, state: { roomName: name, host: "Host", people: [] } });
    function Room() {
      return createElement("p", null, useJoinedRoom("r1")?.entries.at(-1)?.seq, " ", useJoinedRooms()[0]?.state?.roomName);
    }
    await act(async () => root.render(createElement(Room)));
    const hung = [...asked];
    expect(hung.map((each) => each.path).sort()).toEqual(["/api/joined/rooms", "/api/joined/rooms/r1"]);
    await act(async () => noteJoinedFrame("r1"));
    await act(async () => {
      for (const each of asked.slice(2)) each.answer(each.path.endsWith("/r1") ? { room: { roomId: "r1", entries: [{ seq: 7 }] } } : { rooms: [view("Team")] });
    });
    await vi.waitFor(() => expect(host.textContent).toBe("7 Team"));
    expect(hung.map((each) => each.signal?.aborted)).toEqual([true, true]);
  });

  it("asks again for a read that failed when the stream opens, and for a hanging one after a lost link", async () => {
    const asked: ((response: Response) => void)[] = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { asked.push(resolve); })));
    function Room() {
      return createElement("p", null, useJoinedRoom("r1")?.entries.at(-1)?.seq);
    }
    await act(async () => root.render(createElement(Room)));
    await act(async () => askJoinedAgain(false));
    expect(asked).toHaveLength(1);
    await act(async () => askJoinedAgain(true));
    expect(asked).toHaveLength(2);
    await act(async () => asked[1]!(Response.json({}, { status: 503 })));
    await act(async () => askJoinedAgain(false));
    expect(asked).toHaveLength(3);
    await act(async () => asked[2]!(Response.json({ room: { roomId: "r1", entries: [{ seq: 7 }] } })));
    await vi.waitFor(() => expect(host.textContent).toBe("7"));
    await act(async () => askJoinedAgain(true));
    expect(asked).toHaveLength(3);
  });

  it("asks for its longer page in a browser whose URLSearchParams has no size", async () => {
    vi.stubGlobal("URLSearchParams", class extends URLSearchParams { get size() { return undefined as never; } });
    function Room() {
      useJoinedRoom("r1", 400);
      return null;
    }
    await act(async () => root.render(createElement(Room)));
    expect(requests).toContain("/api/joined/rooms/r1?limit=400");
  });

  it("an older page is settled only by a read that asked for it", async () => {
    const asked: { path: string; answer: (seqs: number[]) => void }[] = [];
    vi.stubGlobal("fetch", vi.fn((path: string) => new Promise<Response>((resolve) => {
      if (path.startsWith("/api/joined/rooms/r1")) asked.push({ path, answer: (seqs) => resolve(Response.json({ room: { roomId: "r1", entries: seqs.map((seq) => ({ seq })), hasMore: true } })) });
    })));
    const landed: RefObject<(() => void) | null> = { current: null };
    const failed: RefObject<(() => void) | null> = { current: null };
    const atEnd = { current: false };
    function Room() {
      return createElement("p", null, useJoinedRoom("r1", undefined, landed, failed, atEnd)?.entries.map((entry) => entry.seq).join(" "));
    }
    await act(async () => root.render(createElement(Room)));
    await act(async () => asked[0]!.answer([301, 302]));
    await vi.waitFor(() => expect(host.textContent).toBe("301 302"));

    // A read for a new line is still out when the reader asks for the page before 301.
    await act(async () => noteJoinedFrame("r1"));
    const land = landed.current = vi.fn();
    const fail = failed.current = vi.fn();
    await act(async () => asked[1]!.answer([301, 302, 303]));
    await vi.waitFor(() => expect(host.textContent).toBe("301 302 303"));
    expect(fail).not.toHaveBeenCalled();

    await act(async () => noteJoinedFrame("r1"));
    expect(asked[2]!.path).toBe("/api/joined/rooms/r1?from=101");
    await act(async () => asked[2]!.answer([300, 301, 302, 303]));
    await vi.waitFor(() => expect(host.textContent).toBe("300 301 302 303"));
    expect([land.mock.calls.length, fail.mock.calls.length]).toEqual([1, 0]);
  });
});
