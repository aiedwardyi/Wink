// Joined room "+ Add bot" action and inline picker, reused in the side pane People tab.
import { useEffect, useState } from "react";
import { Plus } from "lucide-react";

import { cn } from "@/lib/cn";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { serverWords } from "@/lib/server-error-text";
import { addMyBot, type JoinedView } from "@/lib/team-rooms";
import { useStore } from "@/state/store";

import { DETAILS_BOX } from "./BotDetailsRows";
import { AddBotPicker } from "./BotPickerList";
import { useBotsDraft, type BotsDraft } from "./RoomDetailsBots";

/** Only shown for a joined room whose host accepts teammates' bots (`state.teamBots` present). */
export function JoinedAddBot({ room, draft, className }: { room: JoinedView; draft?: BotsDraft; className?: string }) {
  const { t } = useI18n();
  const { state } = useStore();
  const ownDraft = useBotsDraft();
  const activeDraft = draft ?? ownDraft;
  const { adding: picking, setAdding: setPicking } = activeDraft;
  const [problem, setProblem] = useState<MessageKey | null>(null);

  useEffect(() => {
    if (!picking) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.target instanceof Element && event.target.closest('[role="dialog"][aria-modal="true"], [role="menu"]')) return;
      event.preventDefault();
      setPicking(false);
    };
    document.addEventListener("keydown", closeOnEscape);
    return () => document.removeEventListener("keydown", closeOnEscape);
  }, [picking, setPicking]);

  if (room.status !== "joined" || !room.state?.teamBots) return null;
  const mine = room.myBots ?? [];
  const choices = state.bots.filter((bot) => !bot.hidden && !room.syncedBotIds?.includes(bot.id) && !mine.some((added) => added.botId === bot.id));
  const onProblem = (cause?: unknown) =>
    setProblem(serverWords(cause) === "someone in this room already has that name" ? "teamRoom.botNameTaken" : "errors.request");
  // one at a time, so a failure keeps only the bots not yet in ticked for Add again
  const add = async (ids: string[]) => {
    setProblem(null);
    for (const id of ids) {
      try {
        await addMyBot(room.roomId, id);
      } catch (cause) {
        onProblem(cause);
        return false;
      }
      activeDraft.setPicked((old) => old.filter((each) => each !== id));
    }
    return true;
  };

  return (
    <div className={className}>
      <button
        type="button"
        data-add-my-bot
        aria-expanded={picking}
        onClick={() => setPicking(!picking)}
        className="flex min-h-[36px] w-full items-center gap-2 px-3 py-1 text-left text-[13.5px] font-medium text-accent-text hover:bg-raised/50"
      >
        <Plus size={15} aria-hidden className="shrink-0" />
        <span>{t("groupWizard.addBot")}</span>
      </button>
      {picking && (
        <div ref={revealOnOpen} className={cn(DETAILS_BOX, "mx-3 my-2 p-2")}>
          <AddBotPicker bots={choices} draft={activeDraft} save={add} emptyHint={t("teamRoom.noBotsToAdd")} />
        </div>
      )}
      {problem && <p role="alert" className="mt-1 px-3 text-[12.5px] text-danger">{t(problem)}</p>}
    </div>
  );
}
