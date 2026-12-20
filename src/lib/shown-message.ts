import { isWakeCard } from "../../shared/routine-run.ts";

/** Internal wake cards, engine summaries and room echoes stay out of chat. */
export function isShownMessage(message: { role?: string; kind?: string; summarized?: boolean; roomEcho?: unknown; routineRun?: { wake?: boolean } }): boolean {
  return !isWakeCard(message) && !(message.role === "bot" && (message.summarized || message.roomEcho));
}
