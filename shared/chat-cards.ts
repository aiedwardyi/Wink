import { isOpenSecret } from "./credential-request.ts";

type Card = { requestId?: string; tool?: string; routineRequest?: unknown; askUser?: boolean; answered?: string; dismissed?: boolean };
type Row = {
  kind: string; role: string; text?: string; card?: Card; tool?: { name: string; usageLimit?: unknown };
  routineRun?: { wake?: boolean };
  secret?: { provided?: boolean; retired?: boolean; dismissed?: boolean; resumed?: boolean; error?: string };
  connector?: { dismissed?: boolean; status?: string };
};

export function serviceRequest(card?: Card) {
  return !!card?.requestId && !!(card.routineRequest || card.tool === "ask_bot" || card.tool === "delegate_bot");
}

/** Agentic Mode's own lines say why it stands still. */
export function agenticLine(row: Row) {
  return row.kind === "activity" && !!row.tool?.name.startsWith("error: Agentic Mode ");
}

/** Messages posted by the app, including requests that still need an answer. */
export function postedCard(row: Row) {
  return row.role === "bot" && (agenticLine(row) || !!row.tool?.usageLimit || ["secret", "connector", "routine.run"].includes(row.kind) ||
    (row.kind === "options" && (row.card?.askUser || serviceRequest(row.card))));
}

/** A request joins the conversation at its original position when it settles. */
export function transcriptCard(row: Row) {
  if (row.role !== "bot") return false;
  const { card, secret, connector } = row;
  switch (row.kind) {
    case "activity": return !!row.tool?.usageLimit || agenticLine(row);
    case "routine.run": return !row.routineRun?.wake && !!(row.routineRun || row.text?.trim());
    case "connector": return connector?.status === "connected" && !connector.dismissed;
    case "secret": return !!secret && !isOpenSecret(secret) && (!secret.dismissed || !!secret.error && !secret.resumed);
    case "options": return card?.askUser ? !!(card.answered || card.dismissed)
      : !!(card?.requestId && card.tool && card.answered && !card.dismissed);
    default: return false;
  }
}
