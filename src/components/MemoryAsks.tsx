import { useRef, useState } from "react";
import { ChevronRight, ListChecks } from "lucide-react";
import type { Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { askCounts, botAsks, isClosed, type Ask, type AskStatus } from "@/lib/asks";
import { Fold } from "./Fold";
import { useShowAll } from "./MemoryGroups";

const FIRST = 3;

const TAGS = {
  open: "bot.askOpen",
  building: "bot.askBuilding",
  "waiting-for-user": "bot.askWaiting",
  done: "bot.askDone",
  declined: "bot.askDeclined",
} satisfies Record<AskStatus, MessageKey>;

function AskRows({ asks, className }: { asks: Ask[]; className: string }) {
  const { t } = useI18n();
  return (
    <ul className={cn("mm-asks-list", className)}>
      {asks.map((ask) => (
        <li key={`${ask.at}:${ask.text}:${ask.matchKey ?? ""}`} data-status={ask.status}>
          <span className="mm-asks-text" title={ask.text}>{ask.text}</span>
          <span className="mm-asks-tag">{t(ask.question && !isClosed(ask) ? "bot.askQuestion" : TAGS[ask.status])}</span>
        </li>
      ))}
    </ul>
  );
}

export function MemoryAsks({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  const [showAll, setShowAll] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const asks = botAsks(bot);
  const counts = askCounts(asks);
  const open = asks.filter((ask) => !isClosed(ask));
  const openRows = useShowAll(open);
  const doneRows = useShowAll(asks.filter(isClosed));
  return (
    <div className="mm-asks">
      <div className="mm-sec-head">
        <ListChecks size={16} aria-hidden="true" />
        <span className="mm-sec-name">{counts.open ? t("bot.memoryAsksOpen", { count: counts.open }) : t("bot.memoryAsks")}</span>
        <span className="mm-sec-hint">{t("bot.memoryAsksHint")}</span>
      </div>
      {asks.length ? (
        <div ref={box} className="mm-task mm-asks-box">
          {open.length ? <AskRows asks={open.slice(0, FIRST)} className="mm-asks-open" /> : <div className="mm-empty">{t("bot.memoryAsksAllDone")}</div>}
          {open.length > FIRST && (
            <>
              <Fold open={showAll}>
                <AskRows asks={openRows.shown.slice(FIRST)} className="mm-asks-open mm-asks-rest" />
                {openRows.more}
              </Fold>
              <button type="button" className="mm-asks-more" aria-expanded={showAll} onClick={() => { if (showAll) openRows.reset(); setShowAll(!showAll); }}>
                {showAll ? t("chat.showLess") : t("bot.memoryAsksShowAll", { count: open.length })}
              </button>
            </>
          )}
          {counts.closed > 0 && (
            <>
              <button type="button" className="mm-asks-done-toggle" aria-expanded={showDone} onClick={() => { if (showDone) doneRows.reset(); setShowDone(!showDone); }}>
                {t("bot.memoryAsksDone", { count: counts.closed })}
                <ChevronRight size={14} aria-hidden="true" />
              </button>
              <Fold open={showDone} onOpened={() => revealOnOpen(box.current?.querySelector<HTMLElement>(".mm-asks-closed > *") ?? null)}>
                <AskRows asks={doneRows.shown} className="mm-asks-closed" />
                {doneRows.more}
              </Fold>
            </>
          )}
        </div>
      ) : <div className="mm-empty">{t("bot.memoryAsksNone")}</div>}
    </div>
  );
}
