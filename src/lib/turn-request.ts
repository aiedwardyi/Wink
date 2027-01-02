import type { Message } from "@/state/store";
import { wasTyped } from "../../shared/live-call";

/** The typed message a row's turn answers: null for an alarm's own turn, undefined while no page holds it. */
export function turnRequest(messages: readonly Message[], rowId: string | undefined): Message | null | undefined {
  const at = messages.findIndex((row) => row.id === rowId);
  if (at < 0) return undefined;
  const row = messages[at]!;
  if (row.tool?.safetyRefusal && row.turnStart !== "typed") return null;
  const above = messages.slice(0, at);
  if (row.turnStart === "alarm" || (row.turnStart !== "typed" && above.some((card) => rangFor(card, row, above)))) return null;
  return above.findLast(wasTyped);
}

/** Rows from before 1.0.357 name no start. An alarm is it if it ran then, on the PC the row names or after the last typed line had its answer. */
function rangFor({ origin, routineRun: run }: Message, row: Message, above: readonly Message[]): boolean {
  const rang = run?.startedAt;
  if (!rang || rang > row.at || (run.finishedAt ?? row.at) < row.at) return false;
  const typed = above.findLast(wasTyped);
  if (typed && typed.at > rang) return false;
  const pc = row.tool?.usageLimit?.ownerDeviceId;
  if (pc && pc === origin) return true;
  if (row.tool && run.status !== "failed") return false;
  const said = above.filter((line) => line.at <= rang && (line.kind === "text" || line.tool?.name.startsWith("error:")));
  return said.at(-1)?.role === "bot" && !said.some((line) => line.replyTurnId && line.replyTurnId === row.replyTurnId);
}
