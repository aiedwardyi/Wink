type Card = { requestId?: string; tool?: string; routineRequest?: unknown; askUser?: boolean };
type Row = { kind: string; role: string; card?: Card; tool?: { name: string } };

export function serviceRequest(card?: Card) {
  return !!card?.requestId && !!(card.routineRequest || card.tool === "ask_bot" || card.tool === "delegate_bot");
}

/** Agentic Mode's own lines say why it stands still. */
export function agenticLine(row: Row) {
  return row.kind === "activity" && !!row.tool?.name.startsWith("error: Agentic Mode ");
}

/** What Wink itself puts in a chat. The engine's page has no place for it. */
export function postedCard(row: Row) {
  return row.role === "bot" && (agenticLine(row) || ["secret", "connector", "routine.run"].includes(row.kind) ||
    (row.kind === "options" && (row.card?.askUser || serviceRequest(row.card))));
}
