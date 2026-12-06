import { t } from "@/lib/i18n";
import { api } from "@/state/store";
import type { Action } from "@/state/store-types";

/** Copies one group line into the owner's own bot's notes chat for that group, then opens that chat. The server reads the line itself; the group gets nothing. */
export async function takeNoteHome(dispatch: (action: Action) => void, groupId: string, messageId: string): Promise<void> {
  try {
    const saved = await api("/api/notes-home", { method: "POST", body: JSON.stringify({ groupId, messageId }) });
    if (!saved.open) {
      const message = t("chat.takenHome", { bot: saved.bot, group: saved.group });
      dispatch({ type: "error", message });
      setTimeout(() => dispatch({ type: "error", message: null }), 6000);
      return;
    }
    dispatch({ type: "select", id: saved.botId });
    dispatch({ type: "switchTask", botId: saved.botId, threadId: saved.threadId });
  } catch (cause) {
    dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) });
  }
}
