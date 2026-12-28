import { afterEach, expect, it } from "vitest";

import type { GroupRecord, Message } from "../store.ts";
import { appendRoomEntry, closeRoomsDb, createRoom } from "./db.ts";
import { barRoomPerson, closeInvitesDb, joinRoom, ownerRoomCode } from "./invites.ts";
import { addJoinedEntries, closeJoinedDb, endJoined, saveJoined, setJoinedState } from "./joined.ts";
import { roomPage } from "./live-page.ts";

afterEach(() => {
  closeInvitesDb();
  closeRoomsDb();
  closeJoinedDb();
});

it("checks the owner's device at both ends and only opens the host bot's posted words", () => {
  const device = "pc-desk-0123456789abcdef";
  const room = createRoom("Team").id;
  const code = ownerRoomCode(room, device);
  const joined = joinRoom(code.id, code.secret, ["Lee"], { device });
  if (!joined.ok) throw new Error(joined.error);
  const author = { kind: "bot" as const, id: "b1", name: "Harbor" };
  const line = appendRoomEntry(room, { author, text: "http://localhost:5173" });
  const other = appendRoomEntry(room, { author: { ...author, owner: "someone" }, text: line.text });
  const hook = appendRoomEntry(room, { author, text: line.text, unshared: true });
  const messages: Message[] = [line, other, hook].map(entry => ({
    id: entry.id, kind: "text", role: "bot", at: entry.at, roomEntryId: entry.id, text: "private draft",
  }));
  const host = roomPage({ groups: [{ hosted: { roomId: room } } as GroupRecord], findLast: (_, matches) => messages.findLast(matches) }, () => []);
  expect(host(room, line.id, device)?.line.text).toBe(line.text);
  expect(host(room, other.id, device)).toBeUndefined();
  expect(host(room, hook.id, device)).toBeUndefined();
  expect(host(room, line.id, "another")).toBeUndefined();
  barRoomPerson(room, joined.person.id);
  expect(host(room, line.id, device)).toBeUndefined();

  const relayHost = "studio.example.com";
  const desk = roomPage({ groups: [], findLast: () => undefined }, () => [{
    current: false, offline: false, name: "Studio", deviceId: "studio", host: "", relayHost, lastSeen: 1,
  }]);
  const me = { id: joined.person.id, name: "Lee", host: true as const };
  const read = (id: string) => {
    saveJoined(room, relayHost, me, joined.key, `wkr1:${relayHost}:${id}.code`);
    setJoinedState(room, { version: 1, me, host: "Lee", instructions: "", roomName: "Team", people: [], bots: [] });
    addJoinedEntries(room, [line, other]);
    return desk(room, line.id);
  };
  expect(read("invite")).toBeUndefined();
  expect(read(code.id)?.writer).toBe("studio");
  expect(desk(room, other.id)).toBeUndefined();
  endJoined(room, "removed");
  expect(desk(room, line.id)).toBeUndefined();
});
