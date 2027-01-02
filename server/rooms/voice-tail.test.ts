import { mkdirSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { estimateContextTokens } from "../context-compaction.ts";
import { addPerson, appendRoomEntry, closeRoomsDb, createRoom, recentRoomEntries } from "./db.ts";
import { addJoinedEntries, closeJoinedDb, endJoined, joinedEntries, saveJoined, setJoinedState } from "./joined.ts";
import { GUESTS_READ, GUESTS_WROTE } from "./visitor-prompt.ts";
import { makeVisitorLink } from "./visitors.ts";
import { roomTail } from "./voice-tail.ts";

beforeAll(() => mkdirSync(DATA_DIR, { recursive: true }));
afterEach(() => { closeRoomsDb(); closeJoinedDb(); });

describe("room voice tail", () => {
  it.each(["host", "joined"] as const)("keeps partial Korean context when the newest %s entry exceeds the budget", (kind) => {
    const room = createRoom(`Long ${kind}`);
    const text = "가나다라".repeat(1_000);
    const author = { kind: "host" as const, id: "host", name: "Edward" };
    if (kind === "host") appendRoomEntry(room.id, { author, text });
    else {
      const me = { id: "minji", name: "민지" };
      saveJoined(room.id, "fixture.invalid", me, "fixture-key");
      setJoinedState(room.id, { version: 1, roomName: room.name, instructions: "", host: "Edward", me, people: [me], bots: [] });
      addJoinedEntries(room.id, [{ seq: 1, id: "long", at: Date.now(), author, text }]);
    }
    const tail = roomTail({ id: room.id, kind }, "Edward")!.tail;
    expect(tail).toMatch(/^Edward: 가나다라/);
    expect(text.startsWith(tail.slice("Edward: ".length))).toBe(true);
    expect(estimateContextTokens([{ text: tail }])).toBeLessThanOrEqual(2_000);
  });

  it("reads the host room newest first with people and file names only", () => {
    const room = createRoom("Launch");
    addPerson(room.id, "Minji", ["Edward"]);
    appendRoomEntry(room.id, { author: { kind: "person", id: "minji", name: "Minji" }, text: "Safari login breaks" });
    appendRoomEntry(room.id, { author: { kind: "host", id: "host", name: "Edward" }, text: "Checking", files: [{ id: "private-file-id", name: "safari.png", type: "image/png", bytes: 100, sha256: "private-hash" }] });
    const before = recentRoomEntries(room.id, 10);
    expect(roomTail({ id: room.id, kind: "host" }, "Edward")).toEqual({ name: "Launch", caller: "Edward", people: ["Edward", "Minji"], tail: "Edward: Checking safari.png\nMinji: Safari login breaks" });
    expect(recentRoomEntries(room.id, 10)).toEqual(before);
  });

  it("reads the joined room using the caller's room name", () => {
    const me = { id: "minji", name: "민지" };
    saveJoined("joined-launch", "fixture.invalid", me, "fixture-key");
    setJoinedState("joined-launch", { version: 1, roomName: "Launch", instructions: "not room chat", host: "Edward", me, people: [me], bots: [] });
    addJoinedEntries("joined-launch", [{ seq: 1, id: "e1", at: 1, author: { kind: "host", id: "host", name: "Edward" }, text: "Check before 4pm" }]);
    expect(roomTail({ id: "joined-launch", kind: "joined" }, "Other profile name")).toEqual({ name: "Launch", caller: "민지", people: ["Edward", "민지"], tail: "Edward: Check before 4pm" });
    expect(joinedEntries("joined-launch", 10)).toHaveLength(1);
    endJoined("joined-launch", "removed");
    expect(roomTail({ id: "joined-launch", kind: "joined" }, "민지")).toBeUndefined();
  });

  it.each(["host", "joined"] as const)("keeps the team's lines of a %s room behind any number of guests', and says guests are here", (kind) => {
    const { id } = createRoom("Guests");
    const team = { author: { kind: "host" as const, id: "host", name: "Edward" }, text: "Checking" };
    const guest = { author: { kind: "person" as const, id: `visitor-${"k".repeat(22)}`, name: "Kim (guest)" }, text: "qorvex", typed: "" };
    const lines = [team, ...Array.from({ length: 2_000 }, () => guest)];
    if (kind === "host") {
      makeVisitorLink(id);
      for (const line of lines) appendRoomEntry(id, line);
    } else {
      const me = { id: "minji", name: "Minji" };
      saveJoined(id, "fixture.invalid", me, "fixture-key");
      setJoinedState(id, { version: 1, roomName: "Guests", instructions: "", host: "Edward", me, people: [me], bots: [], visitors: { since: 1, here: 0 } });
      addJoinedEntries(id, lines.map((line, at) => ({ seq: at + 1, id: `g${at}`, at: 1, ...line })));
    }
    expect(roomTail({ id, kind }, "Edward")!.tail).toBe(`${GUESTS_WROTE}\n${GUESTS_READ}\nEdward: Checking`);
  });

  it("caps the room tail at 2,000 tokens, keeping newest lines", () => {
    const room = createRoom("Budget");
    for (let i = 0; i < 120; i++) appendRoomEntry(room.id, { author: { kind: "host", id: "host", name: "Edward" }, text: `line ${i} ${"word ".repeat(30)}` });
    const tail = roomTail({ id: room.id, kind: "host" }, "Edward")!.tail;
    expect(tail).toMatch(/^Edward: line 119 /);
    expect(tail).not.toContain("line 0 ");
    expect(estimateContextTokens([{ text: tail }])).toBeLessThanOrEqual(2_000);
  });

  it("has no brief for a missing room", () => {
    expect(roomTail({ id: "missing", kind: "host" }, "Edward")).toBeUndefined();
    expect(roomTail({ id: "missing", kind: "joined" }, "Edward")).toBeUndefined();
  });
});