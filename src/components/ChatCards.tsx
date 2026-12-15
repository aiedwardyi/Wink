import { useMemo, useState } from "react";
import { X } from "lucide-react";
import { CHAT_COLUMN_CLASS } from "@/lib/chat-column";
import { useI18n } from "@/lib/i18n";
import { askUserStatus } from "@/lib/open-question";
import { useStoreDispatch, visibleMessages, type Bot, type Message } from "@/state/store";
import { isOpenSecret } from "../../shared/credential-request";
import { postedCard } from "../../shared/chat-cards";
import { T3PostedCard } from "./T3PostedCard";

function waiting(rows: Message[], row: Message) {
  const { card, connector } = row;
  if (row.kind === "options") {
    return card?.askUser ? askUserStatus(rows, row).state === "waiting" : !card?.answered && !card?.dismissed;
  }
  if (row.kind === "secret") return !!row.secret && isOpenSecret(row.secret);
  return row.kind === "connector" && !connector?.dismissed && connector?.status !== "connected";
}

/** What still needs the person, plus what the bot posted since their last message. */
export function shownCards(rows: Message[]) {
  const last = rows.findLastIndex(row => row.role === "user" && row.kind === "text");
  return rows.filter((row, index) => postedCard(row) && (index > last || waiting(rows, row)));
}

// The chat frame draws only messages. Wink's own cards sit above it.
export function ChatCards({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const rows = visibleMessages(bot);
  const [closed, setClosed] = useState<string[]>([]);
  const cards = useMemo(() => shownCards(rows).filter(row => !closed.includes(row.id)), [rows, closed]);
  if (!cards.length) return null;
  return <div data-chat-cards className="relative z-10 col-start-1 row-start-2 max-h-[45vh] overflow-y-auto pb-3">
    <div className={`${CHAT_COLUMN_CLASS} flex flex-col gap-3 px-5 pt-3 max-md:px-3`}>
      {cards.map(row => <div key={row.id} className="relative">
        <T3PostedCard bot={bot} message={row} rows={rows}
          onAnswer={answer => dispatch({ type: "answerCard", botId: bot.id, messageId: row.id, answer })} />
        {!waiting(rows, row) && <button type="button" aria-label={t("show.close")} onClick={() => setClosed(ids => [...ids, row.id])}
          className="absolute right-2 top-2 grid size-7 place-items-center rounded-full bg-app/80 text-ink-secondary hover:text-ink">
          <X size={14} />
        </button>}
      </div>)}
    </div>
  </div>;
}
