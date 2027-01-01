import { LayoutGrid } from "lucide-react";

import { useI18n } from "@/lib/i18n";
import { closeShow } from "@/lib/show-pane";
import { patchStartFlow } from "@/lib/start-flow";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { useStoreDispatch, type Bot } from "@/state/store";
import { startWords } from "./start-words";

/** The way back to all six. `away`: a line opened this room, the six are in the bot's own chat. */
export default function StartMenu({ bot, away, className }: { bot: Pick<Bot, "id" | "threadId">; away?: boolean; className?: string }) {
  const { locale } = useI18n();
  const dispatch = useStoreDispatch();
  const narrow = useIsPhone();
  return (
    <button type="button" data-start-menu="" className={className} onClick={(event) => {
      patchStartFlow(bot.threadId, { open: true });
      // The pane would come along empty, on a phone it covers the six, in a small window it crushes them.
      if (away || narrow || event.currentTarget.closest("main")!.clientWidth < 480) closeShow();
      if (away) dispatch({ type: "select", id: bot.id });
    }}><LayoutGrid size={15} aria-hidden />{startWords(locale).menu}</button>
  );
}
