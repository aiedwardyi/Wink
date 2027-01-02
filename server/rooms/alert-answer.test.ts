// The alert other people get for a bot's answer in a group shared with them.
import { writeFileSync } from "node:fs";
import { afterAll, expect, it, vi } from "vitest";

import { alertAuthor, roomLineText, roomPing } from "./alerts.ts";
import { closeRoomsDb, recentRoomEntries } from "./db.ts";
import { boot, listed, seed, settled } from "../testing/start-recovery.ts";

const NOTES = [
  "I am going to look at the shop's three supplier lists first, because the order you mean could be on any of them.",
  "The first list has no price for the paint, so I am opening the second and the third one now.",
];
const ANSWER = "Order twelve big cans from Nordlack: 412 euros, here on Thursday.";

afterAll(() => closeRoomsDb());

it("the alert for a bot's answer in a shared group says the answer", async () => {
  const made = seed((store) => ({ bot: store.createBot({ name: "Blue" }, { seedMessages: false }).id }),
    { FAKE_CODEX_MESSAGES: JSON.stringify([...NOTES.map((text) => ({ text, phase: "commentary" })), { text: ANSWER, phase: "final_answer" }]) });
  for (const name of ["codex", "slower"]) writeFileSync(listed(name), "");
  const app = await boot();
  const created = await app.call("POST", "groups", { name: "Shop", memberIds: [made.bot], hosted: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const { id, threadId, hosted } = created.body.group;
  expect((await app.call("POST", `groups/${id}/messages`, { threadId, sendId: "send-shown-0003-shared", text: "@Blue Where do we order the green paint?" })).status).toBe(202);
  const said = () => recentRoomEntries(hosted.roomId, 200).filter((entry) => entry.author.kind === "bot");
  await vi.waitFor(() => expect(said().length).toBeGreaterThan(0), { timeout: 60_000, interval: 100 });
  await settled(app, id);

  // What server/rooms/guest-client.ts alertLine makes of the newest line on every other person's PC and phone.
  const entry = said().at(-1)!;
  expect(entry.text).toContain(ANSWER);
  const ping = roomPing({ chat: `joined:${hosted.roomId}`, threadId: `joined:${hosted.roomId}`, room: "Shop", ...alertAuthor(entry.author), text: roomLineText(entry.text, entry.files) });
  expect(ping.message).toBe(`Blue: ${ANSWER}`);
}, 240_000);
