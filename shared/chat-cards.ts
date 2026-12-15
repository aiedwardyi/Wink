type Card = { requestId?: string; tool?: string; routineRequest?: unknown; askUser?: boolean };

export function serviceRequest(card?: Card) {
  return !!card?.requestId && !!(card.routineRequest || card.tool === "ask_bot" || card.tool === "delegate_bot");
}

export function postedCard(row: { kind: string; role: string; card?: Card }) {
  return row.role === "bot" && (["screen", "secret", "connector", "routine.run"].includes(row.kind) ||
    (row.kind === "options" && (row.card?.askUser || serviceRequest(row.card))));
}
