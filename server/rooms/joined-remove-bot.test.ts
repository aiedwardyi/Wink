import { mkdirSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";

import { DATA_DIR } from "../config.ts";
import * as transport from "../phone-relay/https.ts";
import { GuestClient } from "./guest-client.ts";
import { joinedRoute } from "./joined-routes.ts";
import { closeJoinedDb, myRoomBots, saveJoined, saveMyRoomBot, setJoinedState } from "./joined.ts";

let client: GuestClient;
const bots = [{ id: "home-rag", name: "RAG", color: "blue" }];

afterEach(() => {
  client.stop();
  vi.restoreAllMocks();
  closeJoinedDb();
});

function olderHost() {
  mkdirSync(DATA_DIR, { recursive: true });
  const me = { id: "other-pc", name: "Edward", host: true as const };
  saveJoined("tk", "abcdefghijklmnop.wink.test", me, "fixture");
  setJoinedState("tk", {
    version: 1, roomName: "TK", instructions: "", me, host: me.name, hostSeats: [me.id],
    people: [], bots, teamBots: [],
  });
  client = new GuestClient({ bases: () => ["wink.test"], joiner: () => ({ name: me.name, device: "other" }) });
  vi.spyOn(client, "start").mockImplementation(() => {});
  return vi.spyOn(transport, "httpsRequest").mockResolvedValue({
    status: 404, contentType: "application/json", body: Buffer.from('{"error":"not found"}'),
  });
}

it("does not report the host's bot removed when an older host still lists it", async () => {
  const post = olderHost();
  const result = await joinedRoute("DELETE", "/api/joined/rooms/tk/bots/home-rag", client, async () => ({}));
  expect(post).toHaveBeenCalledTimes(1);
  expect(post.mock.calls[0]![0].url).toMatch(/\/rooms\/tk\/bots\/home-rag\/remove$/);
  expect(client.room("tk")?.state?.bots).toEqual(bots);
  expect(result?.status).toBeGreaterThanOrEqual(400);
});

it("forgets a team bot already removed on the host", async () => {
  olderHost();
  saveMyRoomBot("tk", "tb-scout", "scout");
  const result = await joinedRoute("DELETE", "/api/joined/rooms/tk/bots/tb-scout", client, async () => ({}));
  expect(result).toEqual({ status: 200, body: { removed: true } });
  expect(myRoomBots("tk")).toEqual([]);
});
