import { hasSeat } from "../../shared/council";
import type { Message } from "@/state/store-types";

export type CouncilRows = {
  /** every answer row by the question it answers */
  answers: ReadonlyMap<string, Message[]>;
  /** answers that show inside their question's card, by the question's id */
  folded: ReadonlyMap<string, string>;
};

const NONE: CouncilRows = { answers: new Map(), folded: new Map() };

/** An answer folds only when its question is in the same list: on a page without it, it stays a plain message. */
export function councilRows(rows: readonly Message[]): CouncilRows {
  const answers = new Map<string, Message[]>(rows.flatMap((row) => row.council ? [[row.id, []]] : []));
  if (!answers.size) return NONE;
  const asked = new Map(rows.flatMap((row) => row.council ? [[row.id, row.council]] : []));
  const folded = new Map<string, string>();
  for (const row of rows) {
    const own = row.vote && row.turnLineId ? answers.get(row.turnLineId) : undefined;
    if (!own || !row.from || !hasSeat(asked.get(row.turnLineId!)!, row.from.botId) || own.some((other) => other.from!.botId === row.from!.botId)) continue;
    own.push(row);
    if (!row.vote!.full) folded.set(row.id, row.turnLineId!);
  }
  return { answers, folded };
}
