// The bots a close cut off at work side by side in one group, each with the line it answered.
// Kept beside the task record, which names only one of them, and good only for the save it was written with.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { TASK_STATE_DIR, type TaskResumePacket } from "./task-state.ts";

const cutOffSchema = z.object({ at: z.number(), bots: z.array(z.object({ botId: z.string(), lineId: z.string().optional() })) });
type CutOffBots = z.output<typeof cutOffSchema>["bots"];

const path = (packet: TaskResumePacket) => join(TASK_STATE_DIR, packet.threadId + ".cutoff.json");

export function saveCutOffBots(packet: TaskResumePacket, bots: CutOffBots): void {
  writeFileAtomic(path(packet), JSON.stringify({ at: packet.updatedAt, bots }), { mode: 0o600 });
}

/** Empty once the record was saved again: only the close that wrote them can name them. */
export function cutOffBots(packet: TaskResumePacket): CutOffBots {
  try {
    const saved = cutOffSchema.parse(JSON.parse(readFileSync(path(packet), "utf8")));
    return saved.at === packet.updatedAt ? saved.bots : [];
  } catch {
    return [];
  }
}
