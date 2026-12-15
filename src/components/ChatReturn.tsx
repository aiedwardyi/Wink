import { Clock, NotebookPen } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { useStore, type Bot } from "@/state/store";
import { notesThreadReturn, routineThreadReturn } from "../../shared/working-thread";

export function ChatReturn({ bot }: { bot: Bot }) {
  const { state, dispatch } = useStore();
  const { t } = useI18n();
  const runReturn = routineThreadReturn({
    botId: bot.id,
    viewedThreadId: bot.threadId,
    tasks: bot.tasks,
    runs: state.routineRuns ?? [],
    groups: state.groups ?? [],
  }) ?? notesThreadReturn({ viewedThreadId: bot.threadId, tasks: bot.tasks, runs: state.routineRuns ?? [] });
  if (!runReturn) return null;
  return (
    <div className="w-full px-5">
      <div
        role="status"
        className="mb-2 flex items-center gap-2 rounded-lg border border-accent/25 bg-accent/[0.07] px-3 py-1.5"
      >
        {"notes" in runReturn ? <NotebookPen size={13} className="shrink-0 text-accent" /> : <Clock size={13} className="shrink-0 text-accent" />}
        <p className="min-w-0 flex-1 truncate text-[12.5px] text-ink">
          {t("notes" in runReturn ? "chat.notesFromThread" : "chat.routineRunThread", { name: runReturn.name })}
        </p>
        {(runReturn.group || runReturn.botThreadId) && (
          <button
            type="button"
            onClick={() => {
              // a live run holds the bot on its thread; the room needs no bot switch
              if (runReturn.botThreadId && !(runReturn.group && runReturn.live)) {
                dispatch({ type: "switchTask", botId: bot.id, threadId: runReturn.botThreadId });
              }
              if (runReturn.group) {
                const group = state.groups.find((candidate) => candidate.id === runReturn.group?.id);
                dispatch({ type: "select", id: runReturn.group.id });
                if (group && group.threadId !== runReturn.group.threadId) {
                  dispatch({ type: "switchGroupTask", groupId: runReturn.group.id, threadId: runReturn.group.threadId });
                }
              }
            }}
            className="shrink-0 rounded-md px-2 py-1 text-[12px] font-medium text-accent hover:bg-accent/10"
          >
            {t("chat.backToChat")}
          </button>
        )}
      </div>
    </div>
  );
}
