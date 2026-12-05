import { api } from "@/state/store";
import type { Action } from "@/state/store-types";

/** Copies one group line, under its real author, into the owner's own bot's notes chat for that group, then opens that chat. The group gets nothing. */
export async function takeNoteHome(dispatch: (action: Action) => void, group: { id: string; name: string }, author: string, text: string): Promise<void> {
  try {
    const saved = await api("/api/notes-home", { method: "POST", body: JSON.stringify({ group: { id: group.id, name: group.name }, author, text }) });
    dispatch({ type: "select", id: saved.botId });
    dispatch({ type: "switchTask", botId: saved.botId, threadId: saved.threadId });
  } catch (cause) {
    dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) });
  }
}
