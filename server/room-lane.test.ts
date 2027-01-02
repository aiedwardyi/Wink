import { describe, expect, it } from "vitest";

import { createRoomLanes, laneKey } from "./room-lane.ts";

describe("room lanes", () => {
  it("gives each bot one lane without a shared limit", () => {
    const lanes = createRoomLanes();
    expect(lanes.claim("a", "room-1")).toBe(true);
    expect(lanes.claim("a", "room-2")).toBe(false);
    expect(lanes.claim("b", "room-2")).toBe(true);
    expect(lanes.free("c")).toBe(true);
    expect(lanes.claim("c", "room-3")).toBe(true);
    lanes.release("a", "room-1");
    expect(lanes.thread("a")).toBeUndefined();
    expect(lanes.thread("c")).toBe("room-3");
  });

  it("holds live room transcripts through Stop until settlement", () => {
    const lanes = createRoomLanes();
    lanes.claim("a", "room-1");
    lanes.claim("b", "room-2");
    lanes.release("a", "room-1", true);
    expect([...lanes.threads()]).toEqual(["room-1", "room-2"]);
    lanes.settle("room-1");
    expect([...lanes.threads()]).toEqual(["room-2"]);
    lanes.release("b", "room-2");
    expect([...lanes.threads()]).toEqual([]);
  });

  it("forgets a released lane so a later turn on its room is not a lane turn", () => {
    const lanes = createRoomLanes();
    lanes.claim("a", "room-1");
    lanes.release("a", "room-1");
    expect(lanes.thread("a")).toBeUndefined();
    expect(lanes.free("a")).toBe(true);
  });

  it("keeps a stopped lane until its thread's terminal event is handled", () => {
    const lanes = createRoomLanes();
    lanes.claim("a", "room-1");
    lanes.release("a", "room-1", true);
    expect(lanes.thread("a")).toBe("room-1");
    lanes.settle("room-2");
    expect(lanes.thread("a")).toBe("room-1");
    lanes.settle("room-1");
    expect(lanes.thread("a")).toBeUndefined();
  });

  it("frees a stopped lane whose terminal event came first", () => {
    const lanes = createRoomLanes();
    lanes.claim("a", "room-1");
    lanes.settle("room-1");
    lanes.release("a", "room-1", true);
    lanes.release("a", "room-1");
    expect(lanes.thread("a")).toBeUndefined();
  });

  it("leaves a new turn on the same thread alone when a chain unwinds", () => {
    const lanes = createRoomLanes();
    lanes.claim("a", "room");
    const release = lanes.releaser("a", "room");
    release();
    lanes.claim("a", "room");
    release();
    expect(lanes.free("a")).toBe(false);
  });

  it("keys a lane apart from its bot", () => {
    expect(laneKey("a")).not.toBe("a");
  });
});
