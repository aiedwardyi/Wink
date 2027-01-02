import { expect, it, vi } from "vitest";

import { boot, expectHeld } from "./testing/sync-hold.ts";

/** The hold gets the same two answers as in server/index.ts: from the real Google sync, here without a Google account (Settings > Sync > a plain folder). */
async function plainFolder() {
  const h = await boot();
  const { createGoogleSync } = await import("./google-sync.ts");
  const { GoogleAccount } = await import("./google-account.ts");
  const { syncHold } = await import("./sync-hold.ts");
  const google = createGoogleSync({
    dataDir: h.dataDir, account: new GoogleAccount({ id: "test", secret: "test" }, null, { fetch: async () => new Response(null, { status: 500 }), log: () => {} }),
    folder: () => h.folder, prepare: () => {}, unusedBots: () => [], activate: () => "workspace",
    ownIds: () => ({ profileDeviceId: "local", writerId: h.own, memoryDeviceId: "a".repeat(12) }), fetch: async () => new Response(null, { status: 500 }), pull: async () => {}, log: () => {},
  } as never) as any;
  (syncHold.initialize as any)(h.drain, () => google.canWait?.(h.folder) ?? true, (folder: string, threadId: string) => google.arriving(folder, threadId));
  return h;
}

it("a plain folder: a typed line goes though the other PC was closed before its lines were in the folder", async () => {
  const h = await plainFolder();
  // The other PC's head.json is here, the file with its first lines is not, and never comes.
  h.deliverHead();
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  expectHeld(await h.send());
  let after = -1;
  for (let second = 5; second <= 8 * 3600 && after < 0; second += 5) {
    await vi.advanceTimersByTimeAsync(5_000);
    if (h.run.mock.calls.length) after = second;
  }
  console.log(`goes out after ${after} seconds`);
  expect(after).toBeGreaterThan(0);
});

it("a plain folder: the bot's morning alarm may ring though a line typed last night still waits for the other PC", async () => {
  const h = await plainFolder();
  h.deliverHead();
  vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
  expectHeld(await h.send());
  for (let minute = 0; minute < 8 * 60; minute++) await vi.advanceTimersByTimeAsync(60_000);
  // the turn of that line, if it had one, is long over
  h.store.patchBot(h.bot.id, { busy: false });
  // server/index.ts botState: what the alarm clock asks before it lets an alarm of this bot begin
  const { routineBotState } = await import("./routines.ts");
  expect(routineBotState({ exists: true, activeTurn: false, queuedSends: h.queue.hasQueuedPrivateSends(h.bot.id) })).toBe("ready");
});
