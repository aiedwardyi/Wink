import type { DatabaseSync } from "node:sqlite";
import { transcriptCard } from "../shared/chat-cards.ts";

// The timeline and a jump before it arrives must consider the same rows.
// The page still checks visibility, including hidden text and pictures.
export const historyRows = `CASE kind
  WHEN 'text' THEN 1
  WHEN 'screen' THEN 1
  WHEN 'activity' THEN activity_card(role, json_extract(json, '$.tool.name'), json_extract(json, '$.tool.usageLimit'))
    OR COALESCE(json_extract(json, '$.comm.peer') IN ('message', 'reply'), 0)
  ELSE transcript_card(json)
END`;

export function registerHistoryCards(db: DatabaseSync) {
  // Activity makes up most of a long chat. Pass only the fields its card uses.
  db.function("activity_card", (role, name, usageLimit) => Number(transcriptCard({
    role: String(role), kind: "activity", tool: { name: String(name), usageLimit },
  })));
  db.function("transcript_card", json => Number(transcriptCard(JSON.parse(String(json)))));
}
