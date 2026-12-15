// Preloaded with --import into a harness boot: while UPDATE_GATES/hold exists a Claude update is pending, and
// UPDATE_GATES/held appears once a turn waits on it. ROOM_TURN_MS replaces the room turn budget.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ProviderUpdates } from "../provider-updates.ts";
import { RoomTurnDeadline } from "../room-turn-timeout.ts";

const gates = process.env.UPDATE_GATES!;
let held: Promise<void> | undefined;
const pending = ProviderUpdates.prototype.pending;
ProviderUpdates.prototype.pending = function (this: ProviderUpdates, kind: string) {
  if (kind !== "claudeAgent" || !existsSync(join(gates, "hold"))) return pending.call(this, kind);
  writeFileSync(join(gates, "held"), "");
  held ??= new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      if (existsSync(join(gates, "hold"))) return;
      clearInterval(timer);
      held = undefined;
      resolve();
    }, 20);
  });
  // SAFETY: callers only await the update before they continue.
  return held as unknown as ReturnType<typeof pending>;
};

const start = RoomTurnDeadline.prototype.start;
RoomTurnDeadline.prototype.start = function (this: RoomTurnDeadline) {
  writeFileSync(join(gates, "started"), "");
  // SAFETY: remainingMs is the budget start() arms; nothing has read it yet.
  (this as unknown as { remainingMs: number }).remainingMs = Number(process.env.ROOM_TURN_MS);
  start.call(this);
};

const stop = RoomTurnDeadline.prototype.stop;
RoomTurnDeadline.prototype.stop = function (this: RoomTurnDeadline) {
  stop.call(this);
  writeFileSync(join(gates, "stopped"), "");
};
